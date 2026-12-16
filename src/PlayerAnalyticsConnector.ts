import {
  getMediaEventFilter,
  FilteredMediaEvent,
  TMediaEventFilter,
} from "@eyevinn/media-event-filter";
import { PlayerAnalytics } from "./PlayerAnalytics";
import { TOnSendError } from "./utils/Reporter";
import {
  QosTracker,
  TLiveLatencyProvider,
  TQosHeartbeatPayload,
} from "./utils/qos";
import {
  TAudioTrackChangedEventPayload,
  TBaseEvent,
  TBitrateChangedEventPayload,
  TErrorEventPayload,
  TEventType,
  THeartbeatEvent,
  TMetadataEventPayload,
  TTextTrackChangedEventPayload,
  TWarningEventPayload,
  UUID,
} from "@eyevinn/player-analytics-specification";

// The stopped event's QoS-enriched payload: the spec's `{ reason }` plus the
// optional frame counts. Structurally assignable to TStoppedEvent["payload"],
// so an event built with it stays a valid TStoppedEvent.
type TStoppedQosPayload = {
  reason: string;
  droppedFrames?: number;
  totalFrames?: number;
};

// Minimal shape of the non-standard HTMLMediaElement.audioTracks API (present
// on Safari / native HLS, absent on most MSE setups). Not in the DOM lib
// typings, so declare only what the SDK reads. The selected track is the one
// whose `enabled` is true.
interface AudioTrackLike {
  enabled: boolean;
  language?: string;
  label?: string;
}

interface AudioTrackListLike {
  readonly length: number;
  [index: number]: AudioTrackLike;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

export interface IPlayerAnalyticsConnectorInitOptions {
  sessionId?: string;
  heartbeatInterval?: number;
  shardId?: string;
}

export class PlayerAnalyticsConnector {
  private eventsinkUrl: string;
  private sessionId: UUID;
  private player: HTMLVideoElement;

  private playerAnalytics: PlayerAnalytics;
  private analyticsInitiated = false;
  private initCalled = false;
  private initGeneration = 0;

  private videoEventFilter: TMediaEventFilter;
  private videoEventListener: unknown;

  // Direct DOM fallback for terminal/seek events on an element that was already
  // playing when load() ran (autoplay started during a slow init() handshake).
  // The media-event-filter attaches in its "loading" state and, never having
  // observed the initial playing/canplaythrough transitions, stays stuck there
  // and suppresses ENDED/SEEKING/SEEKED. These listeners drive that path
  // directly. They self-disable the moment the filter proves it is live (emits
  // any event), so a seek is never reported twice across the two sources.
  private autoplayFallbackActive = false;

  private heartbeatInterval: number;
  private heartbeatIntervalTimer: ReturnType<typeof setInterval>;
  private pendingHeartbeatStart = false;

  // Tracks whether a stopped event has already been reported for the current
  // session, so the page-unload path does not emit a duplicate after an
  // `ended`, reportStop(), or reportError() has already stopped the session.
  private stoppedReported = false;
  private unloadListenersRegistered = false;

  // Last playhead observed while the element was NOT seeking. EPAS requires the
  // `seeking` event to carry the PRE-seek playhead, but by the time the DOM
  // "seeking" event fires `player.currentTime` already holds the seek TARGET.
  // We therefore track the most recent non-seeking currentTime and report THAT
  // for `seeking`. -1 is the "nothing valid recorded yet" sentinel, matching the
  // one playbackState() uses.
  private lastPlayhead = -1;

  // Samples dropped/total frames and live latency for heartbeat/stopped events.
  // Only consulted when the eventsink has opted into the QoS payload (EPAS
  // >= MIN_QOS_EPAS_VERSION); see PlayerAnalytics.isQosMode().
  private qos = new QosTracker();

  // Track-change detection (EPAS 0.9.0). The SDK watches the <video> element's
  // textTracks (always) and audioTracks (where present — Safari/native HLS) and
  // emits text_track_changed / audio_track_changed. Everything here only
  // reaches the wire once the eventsink has opted in (EPAS >= 0.9.0); see
  // PlayerAnalytics.isTracksMode(). All of it resets per session in load().
  //
  // Initial selection is reported once, right after `loaded`; after that only a
  // real change is sent. These hold the last payload emitted per kind so a
  // repeat of the same selection is de-duplicated (compared by value).
  private lastTextTrackPayload: TTextTrackChangedEventPayload | null = null;
  private lastAudioTrackPayload: TAudioTrackChangedEventPayload | null = null;
  // Set true once the first manual report*TrackChange() call is made for a
  // kind, which turns OFF automatic detection for that kind for the rest of the
  // session so the two sources never double-count.
  private manualTextTrackMode = false;
  private manualAudioTrackMode = false;
  // Automatic detection only starts responding to change/addtrack events after
  // `loaded` (the initial selection is reported then); before that the handlers
  // are inert so nothing is emitted during loading.
  private tracksLoaded = false;
  // The track lists the change/addtrack listeners are attached to, kept so they
  // can be removed again (the element's own list objects, not this.player).
  private textTrackList: TextTrackList | null = null;
  private audioTrackList: AudioTrackListLike | null = null;

  constructor(eventsinkUrl: string, debug?: boolean, onError?: TOnSendError) {
    this.eventsinkUrl = eventsinkUrl;
    this.playerAnalytics = new PlayerAnalytics(
      this.eventsinkUrl,
      debug,
      onError
    );
  }

  public async init(options: IPlayerAnalyticsConnectorInitOptions) {
    this.sessionId = options.sessionId;
    this.initCalled = true;
    this.stoppedReported = false;
    this.qos.reset();
    const currentGeneration = ++this.initGeneration;

    const initPromise = this.playerAnalytics.initiateAnalyticsReporter({
      ...options,
      sessionId: this.sessionId,
    });

    initPromise
      .then((result) => {
        // Ignore stale init completions (e.g., if destroy() was called during init)
        if (currentGeneration !== this.initGeneration) return;

        this.analyticsInitiated = result.isInitiated === true;
        this.heartbeatInterval =
          Number(result.heartbeatInterval) || this.heartbeatInterval;
        if (typeof result.sessionId === "string" && result.sessionId) {
          this.sessionId = result.sessionId;
        }
        if (this.pendingHeartbeatStart) {
          this.pendingHeartbeatStart = false;
          this.startInterval();
        }
      })
      .catch((err: unknown) => {
        if (currentGeneration !== this.initGeneration) return;
        // Reset pendingHeartbeatStart so a retry doesn't fire heartbeats
        // from a stale flag without a new PLAYING event.
        this.pendingHeartbeatStart = false;
        const message = err instanceof Error ? err.message : String(err);
        console.warn("[PlayerAnalyticsConnector] Init failed:", message);
      });

    return initPromise;
  }

  public load(player: HTMLVideoElement) {
    this.player = player;
    // Start a fresh session with no carried-over pre-seek playhead or QoS
    // running totals.
    this.lastPlayhead = -1;
    this.qos.reset();
    // Start a fresh track-detection session: drop any listeners from a previous
    // load(), clear the last-sent payloads and the manual/loaded flags, then
    // (re)attach to this element's track lists.
    this.resetTrackDetection();
    this.playerAnalytics.loading({
      event: "loading",
      ...this.playbackState(),
    });
    this.initiateVideoEventFilter();
    this.attachTrackListeners();
    this.registerUnloadListeners();

    // If the element is already playing by the time load() is called (e.g.
    // autoplay started during a slow init() handshake, before listeners were
    // attached), the media-event-filter won't emit a fresh PLAYING for the
    // DOM "playing" event that already fired. Emit it ourselves and start the
    // heartbeat so the session isn't lost. While init() is still in-flight the
    // event is queued by the Reporter and the heartbeat start is deferred via
    // pendingHeartbeatStart, flushing once the handshake completes.
    if (this.isPlayerAlreadyPlaying()) {
      this.playerAnalytics.playing({
        event: "playing",
        ...this.playbackState(),
      });
      this.startInterval();
      // The filter won't emit terminal/seek events for this already-playing
      // element (see isPlayerAlreadyPlaying / initiateVideoEventFilter notes),
      // so drive ended/seeking/seeked from the element's own DOM events.
      this.attachAutoplayTerminalFallback();
    }
  }

  private isPlayerAlreadyPlaying(): boolean {
    // HAVE_FUTURE_DATA (readyState 3) mirrors the media-event-filter's own
    // "ready" threshold. Use the numeric literal rather than
    // HTMLMediaElement.HAVE_FUTURE_DATA so this works in non-DOM test envs.
    return !!(
      this.player &&
      !this.player.paused &&
      !this.player.ended &&
      this.player.readyState >= 3
    );
  }

  private initiateVideoEventFilter() {
    if (!this.player) return;
    this.videoEventFilter = getMediaEventFilter({
      mediaElement: this.player,
      mp4Mode: false,
      callback: (event: FilteredMediaEvent) => {
        // The filter emitting anything means it has left its initial "loading"
        // state and is now the authoritative source for terminal/seek events;
        // retire the autoplay DOM fallback so a single seek/ended is not
        // reported twice.
        this.detachAutoplayTerminalFallback();

        let eventType: TEventType;
        const extraData = {};
        switch (event) {
          case FilteredMediaEvent.LOADED:
            eventType = "loaded";
            // Report the initial track selection once playback is ready, then
            // let change/addtrack listeners report real changes after this.
            this.initializeTrackReporting();
            break;
          case FilteredMediaEvent.PLAYING:
            eventType = "playing";
            this.startInterval();
            break;
          case FilteredMediaEvent.PAUSE:
            eventType = "paused";
            break;
          case FilteredMediaEvent.SEEKING:
            eventType = "seeking";
            break;
          case FilteredMediaEvent.SEEKED:
            eventType = "seeked";
            break;
          case FilteredMediaEvent.BUFFERING:
            eventType = "buffering";
            break;
          case FilteredMediaEvent.BUFFERED:
            eventType = "buffered";
            break;
          case FilteredMediaEvent.ENDED:
            // Guard against a duplicate stopped(ended) if the autoplay fallback
            // (or reportStop/reportError) already ended the session.
            if (this.stoppedReported) return;
            eventType = "stopped";
            extraData["reason"] = "ended";
            this.stoppedReported = true;
            this.stopInterval();
            break;
          case FilteredMediaEvent.TIME_UPDATE:
            // Not an EPAS event of its own, but record the current (pre-seek)
            // playhead so a later `seeking` can report where the user seeked
            // FROM rather than the target (see lastPlayhead).
            this.recordPlayhead();
            break;
          default:
            break;
        }
        this.sendFilteredEvent(eventType, extraData);
      },
    });
  }

  // Shared emit path for events sourced from the media-event-filter and from
  // the autoplay DOM fallback, so both behave identically (init guard, the
  // paused→pause method-name mapping, optional payload, error swallowing).
  private sendFilteredEvent(
    eventType: TEventType,
    extraData: Record<string, unknown> = {}
  ) {
    try {
      if (!this.initCalled) {
        console.warn("[PlayerAnalyticsConnector] Analytics not initiated");
        return;
      }
      if (eventType) {
        const state = this.playbackState();
        // EPAS: the `seeking` event MUST carry the current (pre-seek) playhead,
        // NOT the target playhead that currentTime already holds once seeking
        // has begun. Every other event keeps the live currentTime.
        if (eventType === "seeking") {
          state.playhead = this.lastPlayhead;
        }
        this.playerAnalytics[eventType == "paused" ? "pause" : eventType]({
          event: eventType,
          ...state,
          ...(Object.keys(extraData).length > 0 && { payload: extraData }),
        });
      }
    } catch (err) {
      console.error(err);
    }
  }

  private handleAutoplayEnded = () => {
    // Mirror the filter's ENDED branch: exactly one stopped(ended), stop
    // heartbeats, and respect the stoppedReported guard so reportStop/
    // reportError/unload can't produce a duplicate.
    if (this.stoppedReported) return;
    this.stoppedReported = true;
    this.stopInterval();
    this.sendFilteredEvent("stopped", { reason: "ended" });
  };

  private handleAutoplaySeeking = () => {
    this.sendFilteredEvent("seeking");
  };

  private handleAutoplaySeeked = () => {
    this.sendFilteredEvent("seeked");
  };

  private handleAutoplayTimeupdate = () => {
    // The media-event-filter may not forward TIME_UPDATE while the fallback is
    // active, so track the pre-seek playhead directly from the element's own
    // "timeupdate" so handleAutoplaySeeking can report it.
    this.recordPlayhead();
  };

  private attachAutoplayTerminalFallback() {
    if (this.autoplayFallbackActive) return;
    if (!this.player || typeof this.player.addEventListener !== "function") {
      return;
    }
    this.autoplayFallbackActive = true;
    this.player.addEventListener("ended", this.handleAutoplayEnded);
    this.player.addEventListener("seeking", this.handleAutoplaySeeking);
    this.player.addEventListener("seeked", this.handleAutoplaySeeked);
    this.player.addEventListener("timeupdate", this.handleAutoplayTimeupdate);
  }

  private detachAutoplayTerminalFallback() {
    if (!this.autoplayFallbackActive) return;
    this.autoplayFallbackActive = false;
    if (this.player && typeof this.player.removeEventListener === "function") {
      this.player.removeEventListener("ended", this.handleAutoplayEnded);
      this.player.removeEventListener("seeking", this.handleAutoplaySeeking);
      this.player.removeEventListener("seeked", this.handleAutoplaySeeked);
      this.player.removeEventListener(
        "timeupdate",
        this.handleAutoplayTimeupdate
      );
    }
  }

  private startInterval() {
    if (this.heartbeatIntervalTimer) return;
    if (!this.heartbeatInterval) {
      this.pendingHeartbeatStart = true;
      return;
    }
    this.heartbeatIntervalTimer = setInterval(() => {
      // Build as a typed variable (not an object literal passed inline) so the
      // optional QoS `payload`, which THeartbeatEvent does not declare, is not
      // rejected by excess-property checking. The object stays assignable to
      // THeartbeatEvent, so the wire contract is unchanged.
      const heartbeat: THeartbeatEvent & { payload?: TQosHeartbeatPayload } = {
        event: "heartbeat",
        ...this.playbackState(),
      };
      const payload = this.buildHeartbeatQosPayload();
      if (payload) {
        heartbeat.payload = payload;
      }
      this.playerAnalytics.heartbeat(heartbeat);
    }, this.heartbeatInterval);
  }

  /**
   * Assemble the QoS payload for a heartbeat, or undefined when there is nothing
   * to report (so the `payload` key is omitted entirely). Returns undefined
   * whenever the eventsink has not opted into the QoS payload, keeping heartbeats
   * byte-identical to pre-QoS behaviour.
   */
  private buildHeartbeatQosPayload(): TQosHeartbeatPayload | undefined {
    if (!this.playerAnalytics.isQosMode()) {
      return undefined;
    }
    const payload: TQosHeartbeatPayload = {};
    const frames = this.qos.frames(this.player);
    if (frames.droppedFrames !== undefined) {
      payload.droppedFrames = frames.droppedFrames;
    }
    if (frames.totalFrames !== undefined) {
      payload.totalFrames = frames.totalFrames;
    }
    const liveLatencyMs = this.qos.liveLatencyMs(this.player);
    if (liveLatencyMs !== undefined) {
      payload.liveLatencyMs = liveLatencyMs;
    }
    return Object.keys(payload).length > 0 ? payload : undefined;
  }

  /**
   * Build a stopped-event payload for the given reason, enriched with QoS frame
   * counts when the eventsink has opted in (no live latency on stopped). When
   * QoS is off this returns just `{ reason }`, keeping stopped byte-identical to
   * pre-QoS behaviour.
   */
  private buildStoppedPayload(reason: string): TStoppedQosPayload {
    const payload: TStoppedQosPayload = { reason };
    if (this.playerAnalytics.isQosMode()) {
      const frames = this.qos.frames(this.player);
      if (frames.droppedFrames !== undefined) {
        payload.droppedFrames = frames.droppedFrames;
      }
      if (frames.totalFrames !== undefined) {
        payload.totalFrames = frames.totalFrames;
      }
    }
    return payload;
  }

  /**
   * Supply a function returning the current live-stream latency in
   * milliseconds, sent as `liveLatencyMs` on each heartbeat once the eventsink
   * opts into the QoS payload. Wire your streaming library's latency metric, e.g.
   * `setLiveLatencyProvider(() => hls.latency * 1000)`. Pass null to clear it;
   * with no provider the SDK falls back to a Safari native-HLS heuristic.
   */
  public setLiveLatencyProvider(provider: TLiveLatencyProvider): void {
    this.qos.setLiveLatencyProvider(provider);
  }

  private stopInterval() {
    clearInterval(this.heartbeatIntervalTimer);
    this.heartbeatIntervalTimer = null;
    this.pendingHeartbeatStart = false;
  }

  public reportBitrateChange(payload: TBitrateChangedEventPayload) {
    if (!this.initCalled) {
      console.warn("[PlayerAnalyticsConnector] Analytics not initiated");
      return;
    }
    this.playerAnalytics.bitrateChanged({
      event: "bitrate_changed",
      ...this.playbackState(),
      payload,
    });
  }

  /**
   * Manually report an audio-track change, for MSE players (hls.js, Shaka, …)
   * that manage their own audio tracks off a non-native track list the SDK
   * cannot observe. The first call turns OFF automatic audio detection for the
   * rest of the session so the two sources never double-count. The same dedupe
   * as automatic detection applies (a repeat of the last payload is dropped),
   * and nothing is sent until the eventsink has opted in (EPAS >= 0.9.0).
   */
  public reportAudioTrackChange(payload: TAudioTrackChangedEventPayload) {
    if (!this.initCalled) {
      console.warn("[PlayerAnalyticsConnector] Analytics not initiated");
      return;
    }
    // First manual call disables automatic audio detection for the session.
    this.manualAudioTrackMode = true;
    this.emitAudioTrackChange(payload);
  }

  /**
   * Manually report a text-track (subtitle/caption) change, for MSE players
   * that manage their own text tracks. Same semantics as
   * reportAudioTrackChange: first call disables automatic text detection for
   * the session, the same dedupe applies, and nothing is sent until the
   * eventsink has opted in (EPAS >= 0.9.0).
   */
  public reportTextTrackChange(payload: TTextTrackChangedEventPayload) {
    if (!this.initCalled) {
      console.warn("[PlayerAnalyticsConnector] Analytics not initiated");
      return;
    }
    // First manual call disables automatic text detection for the session.
    this.manualTextTrackMode = true;
    this.emitTextTrackChange(payload);
  }

  public reportStop() {
    if (!this.initCalled) {
      console.warn("[PlayerAnalyticsConnector] Analytics not initiated");
      return;
    }
    // Already stopped this session (an `ended`, reportError(), or a prior
    // unload beacon) — don't emit a duplicate stopped.
    if (this.stoppedReported) {
      return;
    }
    this.stoppedReported = true;
    this.stopInterval();
    // Deliver over the unload-safe beacon transport (sendBeacon / keepalive
    // fetch), not the normal CORS fetch. Integrators call reportStop() from
    // pagehide/unload handlers, where the browser drops the preflighted CORS
    // fetch and the event is lost. Routing through the same beacon the SDK's
    // own unload path uses means setting `stoppedReported` here lets
    // flushStoppedOnUnload() short-circuit without losing the event, so
    // exactly one stopped is delivered.
    const payload = this.buildStoppedPayload("aborted");
    this.playerAnalytics.stoppedViaBeacon({
      event: "stopped",
      ...this.playbackState(),
      payload,
    });
  }

  public reportError(error: TErrorEventPayload) {
    if (!this.initCalled) {
      console.warn("[PlayerAnalyticsConnector] Analytics not initiated");
      return;
    }
    this.playerAnalytics.error({
      event: "error",
      ...this.playbackState(),
      payload: error,
    });
    const payload = this.buildStoppedPayload("error");
    this.playerAnalytics.stopped({
      event: "stopped",
      ...this.playbackState(),
      payload,
    });
    this.stoppedReported = true;
    this.stopInterval();
  }

  public reportMetadata(payload: TMetadataEventPayload) {
    if (!this.initCalled) {
      console.warn("[PlayerAnalyticsConnector] Analytics not initiated");
      return;
    }
    // Stamp the device IANA time zone so hosted OA pipelines can derive the
    // viewer's country when it cannot be resolved from the request IP. It is a
    // pass-through metadata key (allowed by TMetadataEventPayload's index
    // signature). A caller-supplied timeZone always wins and is sent unchanged;
    // in environments without a working Intl the key is omitted rather than
    // throwing.
    let metadataPayload = payload;
    if (metadataPayload.timeZone === undefined) {
      const timeZone = this.resolveTimeZone();
      if (timeZone !== undefined) {
        metadataPayload = { ...payload, timeZone };
      }
    }
    this.playerAnalytics.metadata({
      event: "metadata",
      ...this.playbackState(),
      payload: metadataPayload,
    });
  }

  // Resolve the device's IANA time zone (e.g. "Europe/Stockholm") via the
  // built-in Intl API — no extra dependency. Returns undefined when Intl is
  // unavailable or throws, so the caller can omit the key entirely.
  private resolveTimeZone(): string | undefined {
    try {
      if (
        typeof Intl === "undefined" ||
        typeof Intl.DateTimeFormat !== "function"
      ) {
        return undefined;
      }
      return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
    } catch {
      return undefined;
    }
  }

  public reportWarning(payload: TWarningEventPayload) {
    if (!this.initCalled) {
      console.warn("[PlayerAnalyticsConnector] Analytics not initiated");
      return;
    }
    this.playerAnalytics.warning({
      event: "warning",
      ...this.playbackState(),
      payload,
    });
  }

  // Capture the current playhead as the last known PRE-seek position, but ONLY
  // while the element is not seeking (once a seek starts, currentTime is the
  // target, not where the user seeked FROM). Uses the SAME validity rule as
  // playbackState() — a valid currentTime with NO dependency on duration (do
  // not reintroduce the duration coupling fixed in #34/#35).
  private recordPlayhead() {
    if (!this.player || this.player.seeking) return;
    const currentTime = this.player.currentTime;
    if (currentTime != null && currentTime >= 0) {
      this.lastPlayhead = currentTime;
    }
  }

  // --- Track-change detection (EPAS 0.9.0) -------------------------------

  private handleTextTracksChange = () => {
    this.reportAutomaticTextTrack();
  };

  private handleAudioTracksChange = () => {
    this.reportAutomaticAudioTrack();
  };

  /**
   * Clear all per-session track state and drop any listeners left over from a
   * previous load(). Called at the start of each load() so a reused connector
   * reports the next session's initial selection afresh.
   */
  private resetTrackDetection() {
    this.detachTrackListeners();
    this.lastTextTrackPayload = null;
    this.lastAudioTrackPayload = null;
    this.manualTextTrackMode = false;
    this.manualAudioTrackMode = false;
    this.tracksLoaded = false;
  }

  /**
   * Attach change/addtrack listeners to the element's track lists. Text tracks
   * are watched on every element; audio tracks only where the non-standard
   * `audioTracks` list exists (Safari / native HLS). The listeners are inert
   * until `loaded` (see tracksLoaded) so nothing is emitted during loading.
   */
  private attachTrackListeners() {
    if (!this.player) return;

    const textTracks = this.player.textTracks;
    if (
      textTracks &&
      typeof textTracks.addEventListener === "function" &&
      this.textTrackList !== textTracks
    ) {
      textTracks.addEventListener("change", this.handleTextTracksChange);
      textTracks.addEventListener("addtrack", this.handleTextTracksChange);
      this.textTrackList = textTracks;
    }

    const audioTracks = (
      this.player as HTMLVideoElement & { audioTracks?: AudioTrackListLike }
    ).audioTracks;
    if (
      audioTracks &&
      typeof audioTracks.addEventListener === "function" &&
      this.audioTrackList !== audioTracks
    ) {
      audioTracks.addEventListener("change", this.handleAudioTracksChange);
      audioTracks.addEventListener("addtrack", this.handleAudioTracksChange);
      this.audioTrackList = audioTracks;
    }
  }

  private detachTrackListeners() {
    if (
      this.textTrackList &&
      typeof this.textTrackList.removeEventListener === "function"
    ) {
      this.textTrackList.removeEventListener(
        "change",
        this.handleTextTracksChange
      );
      this.textTrackList.removeEventListener(
        "addtrack",
        this.handleTextTracksChange
      );
    }
    this.textTrackList = null;

    if (
      this.audioTrackList &&
      typeof this.audioTrackList.removeEventListener === "function"
    ) {
      this.audioTrackList.removeEventListener(
        "change",
        this.handleAudioTracksChange
      );
      this.audioTrackList.removeEventListener(
        "addtrack",
        this.handleAudioTracksChange
      );
    }
    this.audioTrackList = null;
  }

  /**
   * Report the initial selection for each kind, once, right after `loaded`.
   * From here on the change/addtrack listeners report real changes (deduped
   * against the payloads sent here).
   */
  private initializeTrackReporting() {
    this.tracksLoaded = true;
    this.reportAutomaticTextTrack();
    this.reportAutomaticAudioTrack();
  }

  private reportAutomaticTextTrack() {
    // Inert until `loaded`, and once a manual call has taken over this kind.
    if (!this.tracksLoaded || this.manualTextTrackMode) return;
    this.emitTextTrackChange(this.computeTextTrackPayload());
  }

  private reportAutomaticAudioTrack() {
    if (!this.tracksLoaded || this.manualAudioTrackMode) return;
    const payload = this.computeAudioTrackPayload();
    // No native audioTracks list -> nothing automatic for audio.
    if (payload === null) return;
    this.emitAudioTrackChange(payload);
  }

  /**
   * The currently selected text track as an EPAS payload. The selected track is
   * the subtitles/captions track with mode === "showing" (chapters/metadata are
   * ignored). Optional fields are included only when non-empty, so no payload
   * ever carries a null or empty-string field. No showing track -> {enabled:false}.
   */
  private computeTextTrackPayload(): TTextTrackChangedEventPayload {
    const textTracks = this.player?.textTracks;
    if (textTracks) {
      const length = textTracks.length || 0;
      for (let i = 0; i < length; i++) {
        const track = textTracks[i];
        if (!track) continue;
        const kind = track.kind;
        if (kind !== "subtitles" && kind !== "captions") continue;
        if (track.mode === "showing") {
          const payload: TTextTrackChangedEventPayload = {
            enabled: true,
            kind,
          };
          if (track.language) payload.language = track.language;
          if (track.label) payload.label = track.label;
          return payload;
        }
      }
    }
    return { enabled: false };
  }

  /**
   * The currently selected audio track as an EPAS payload, or null when the
   * element has no native `audioTracks` list (so the caller emits nothing). The
   * selected track is the one whose `enabled` is true. Optional fields are
   * included only when non-empty. No enabled track -> {enabled:false}.
   */
  private computeAudioTrackPayload(): TAudioTrackChangedEventPayload | null {
    const audioTracks = (
      this.player as HTMLVideoElement & { audioTracks?: AudioTrackListLike }
    )?.audioTracks;
    if (!audioTracks) return null;
    const length = audioTracks.length || 0;
    for (let i = 0; i < length; i++) {
      const track = audioTracks[i];
      if (track && track.enabled) {
        const payload: TAudioTrackChangedEventPayload = { enabled: true };
        if (track.language) payload.language = track.language;
        if (track.label) payload.label = track.label;
        return payload;
      }
    }
    return { enabled: false };
  }

  /**
   * Emit a text_track_changed event, gated on the 0.9.0 handshake and deduped
   * against the last payload sent for this kind. When the gate is closed nothing
   * is sent and no state changes, keeping the wire byte-identical to pre-0.9.0.
   */
  private emitTextTrackChange(payload: TTextTrackChangedEventPayload) {
    if (!this.initCalled) return;
    if (!this.playerAnalytics.isTracksMode()) return;
    if (this.samePayload(this.lastTextTrackPayload, payload)) return;
    this.lastTextTrackPayload = payload;
    this.playerAnalytics.textTrackChanged({
      event: "text_track_changed",
      ...this.playbackState(),
      payload,
    });
  }

  private emitAudioTrackChange(payload: TAudioTrackChangedEventPayload) {
    if (!this.initCalled) return;
    if (!this.playerAnalytics.isTracksMode()) return;
    if (this.samePayload(this.lastAudioTrackPayload, payload)) return;
    this.lastAudioTrackPayload = payload;
    this.playerAnalytics.audioTrackChanged({
      event: "audio_track_changed",
      ...this.playbackState(),
      payload,
    });
  }

  // Structural equality for small flat track payloads, used to suppress a
  // repeat of the same selection. Key order is stable (payloads are always
  // built the same way), so a JSON compare is sufficient and cheap.
  private samePayload(a: unknown, b: unknown): boolean {
    if (a === null) return false;
    return JSON.stringify(a) === JSON.stringify(b);
  }

  private playbackState(): TBaseEvent {
    // Recording here keeps lastPlayhead current for every non-seeking event the
    // connector emits, so a subsequent `seeking` reports the pre-seek playhead.
    this.recordPlayhead();
    const duration =
      this.player?.duration &&
      this.player?.duration !== Infinity &&
      this.player?.duration > 0
        ? this.player.duration
        : -1;
    const playhead =
      this.player?.currentTime != null && this.player.currentTime >= 0
        ? this.player?.currentTime
        : -1;
    return {
      sessionId: this.sessionId,
      timestamp: Date.now(),
      playhead,
      duration,
    };
  }

  private handlePageHide = () => {
    this.flushStoppedOnUnload();
  };

  /**
   * Deliver a stopped event when the page is being unloaded (tab closed or
   * reloaded) mid-session. Driven by `pagehide`, which fires on genuine
   * discard (close/reload/navigate-away) but NOT on an ordinary tab switch —
   * the browser drops the normal CORS fetch (it needs a preflight) during
   * unload, losing the event, so the stopped event goes out over the
   * reporter's beacon transport instead. It is sent only once per session (a
   * later `ended`, reportStop(), or reportError() will already have reported
   * stopped). `visibilitychange→hidden` is deliberately NOT used here: a tab
   * switch / backgrounding is not an unload and must not end a still-playing
   * session (see #44).
   */
  private flushStoppedOnUnload() {
    if (!this.initCalled || this.stoppedReported || !this.player) {
      return;
    }
    this.stoppedReported = true;
    this.stopInterval();
    const payload = this.buildStoppedPayload("aborted");
    this.playerAnalytics.stoppedViaBeacon({
      event: "stopped",
      ...this.playbackState(),
      payload,
    });
  }

  private registerUnloadListeners() {
    if (this.unloadListenersRegistered) return;
    if (
      typeof window !== "undefined" &&
      typeof window.addEventListener === "function"
    ) {
      window.addEventListener("pagehide", this.handlePageHide);
    }
    this.unloadListenersRegistered = true;
  }

  private removeUnloadListeners() {
    if (!this.unloadListenersRegistered) return;
    if (
      typeof window !== "undefined" &&
      typeof window.removeEventListener === "function"
    ) {
      window.removeEventListener("pagehide", this.handlePageHide);
    }
    this.unloadListenersRegistered = false;
  }

  public deinit() {
    if (!this.initCalled) {
      console.warn("[PlayerAnalyticsConnector] Analytics not initiated");
      return;
    }
    this.initGeneration++; // Invalidate any pending init callbacks
    // Abort any in-flight init so queued events don't flush after teardown.
    // The next init() call creates a fresh Reporter, so destroying the
    // current one is safe even though deinit is meant to be reusable.
    this.playerAnalytics.destroy();
    this.stopInterval();
    this.removeUnloadListeners();
    this.detachAutoplayTerminalFallback();
    this.detachTrackListeners();
    this.heartbeatInterval = null;
    this.lastPlayhead = -1;
    this.videoEventFilter && this.videoEventFilter.teardown();
    this.videoEventFilter = null;
    this.analyticsInitiated = false;
    this.initCalled = false;
  }

  public destroy() {
    if (!this.initCalled) {
      console.warn("[PlayerAnalyticsConnector] Analytics not initiated");
      return;
    }
    this.initGeneration++; // Invalidate any pending init callbacks
    this.stopInterval();
    this.playerAnalytics.destroy();
    this.removeUnloadListeners();
    this.detachAutoplayTerminalFallback();
    this.detachTrackListeners();
    this.heartbeatInterval = null;
    this.lastPlayhead = -1;
    this.videoEventFilter && this.videoEventFilter.teardown();
    this.videoEventFilter = null;
    this.analyticsInitiated = false;
    this.initCalled = false;
  }
}
