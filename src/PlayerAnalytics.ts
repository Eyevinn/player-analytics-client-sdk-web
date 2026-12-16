import {
  PlayerAnalyticsClientModule,
  TAudioTrackChangedEvent,
  TBitrateChangedEvent,
  TBufferedEvent,
  TBufferingEvent,
  TErrorEvent,
  THeartbeatEvent,
  TInitEvent,
  TLoadedEvent,
  TLoadingEvent,
  TMetadataEvent,
  TPausedEvent,
  TPlayingEvent,
  TSeekedEvent,
  TSeekingEvent,
  TStoppedEvent,
  TTextTrackChangedEvent,
  TWarningEvent,
} from "@eyevinn/player-analytics-specification";
import { HEARTBEAT_INTERVAL } from "./utils/constants";
import { Reporter, TOnSendError } from "./utils/Reporter";

export interface IPlayerAnalyticsInitOptions {
  sessionId?: string;
  shardId?: string;
  heartbeatInterval?: number;
}

export class PlayerAnalytics implements PlayerAnalyticsClientModule {
  private debug = false;
  private eventsinkUrl: string;
  private analyticsReporter: Reporter;
  private onError?: TOnSendError;
  constructor(eventsinkUrl: string, debug?: boolean, onError?: TOnSendError) {
    this.debug = debug ?? false;
    this.eventsinkUrl = eventsinkUrl;
    this.onError = onError;
  }

  public async initiateAnalyticsReporter({
    sessionId,
    shardId,
    heartbeatInterval = HEARTBEAT_INTERVAL,
  }: IPlayerAnalyticsInitOptions) {
    this.analyticsReporter = new Reporter({
      sessionId,
      eventsinkUrl: this.eventsinkUrl,
      debug: this.debug,
      heartbeatInterval,
      shardId,
      onError: this.onError,
    });

    const { sessionId: generatedSessionId, isInitiated } =
      await this.analyticsReporter.init(sessionId);

    return { sessionId: generatedSessionId, heartbeatInterval, isInitiated };
  }

  /**
   * Whether the eventsink advertised an EPAS version that understands the QoS
   * heartbeat/stopped payload (>= MIN_QOS_EPAS_VERSION). The connector reads
   * this to decide whether to sample and attach QoS data. False before init
   * resolves and after destroy().
   */
  public isQosMode(): boolean {
    return this.analyticsReporter ? this.analyticsReporter.isQosMode : false;
  }

  /**
   * Whether the eventsink advertised an EPAS version that understands the
   * audio_track_changed / text_track_changed events (>= MIN_TRACKS_EPAS_VERSION).
   * The connector reads this to decide whether to emit track events at all.
   * False before init resolves and after destroy().
   */
  public isTracksMode(): boolean {
    return this.analyticsReporter ? this.analyticsReporter.isTracksMode : false;
  }

  private ensureReporter(): boolean {
    if (!this.analyticsReporter) {
      console.warn(
        "[PlayerAnalytics] Not initialized. Call initiateAnalyticsReporter() first."
      );
      return false;
    }
    return true;
  }

  public init(data: TInitEvent): void {
    if (!this.ensureReporter()) return;
    this.analyticsReporter.send(data);
  }

  public metadata(data: TMetadataEvent): void {
    if (!this.ensureReporter()) return;
    this.analyticsReporter.send(data);
  }

  public heartbeat(data: THeartbeatEvent): void {
    if (!this.ensureReporter()) return;
    this.analyticsReporter.send(data);
  }

  public loading(data: TLoadingEvent): void {
    if (!this.ensureReporter()) return;
    this.analyticsReporter.send(data);
  }

  public loaded(data: TLoadedEvent): void {
    if (!this.ensureReporter()) return;
    this.analyticsReporter.send(data);
  }

  public playing(data: TPlayingEvent): void {
    if (!this.ensureReporter()) return;
    this.analyticsReporter.send(data);
  }

  public pause(data: TPausedEvent): void {
    if (!this.ensureReporter()) return;
    this.analyticsReporter.send(data);
  }

  public buffering(data: TBufferingEvent): void {
    if (!this.ensureReporter()) return;
    this.analyticsReporter.send(data);
  }

  public buffered(data: TBufferedEvent): void {
    if (!this.ensureReporter()) return;
    this.analyticsReporter.send(data);
  }

  public seeking(data: TSeekingEvent): void {
    if (!this.ensureReporter()) return;
    this.analyticsReporter.send(data);
  }

  public seeked(data: TSeekedEvent): void {
    if (!this.ensureReporter()) return;
    this.analyticsReporter.send(data);
  }

  public bitrateChanged(data: TBitrateChangedEvent): void {
    if (!this.ensureReporter()) return;
    this.analyticsReporter.send(data);
  }

  public audioTrackChanged(data: TAudioTrackChangedEvent): void {
    if (!this.ensureReporter()) return;
    this.analyticsReporter.send(data);
  }

  public textTrackChanged(data: TTextTrackChangedEvent): void {
    if (!this.ensureReporter()) return;
    this.analyticsReporter.send(data);
  }

  public error(data: TErrorEvent): void {
    if (!this.ensureReporter()) return;
    this.analyticsReporter.send(data);
  }

  public warning(data: TWarningEvent): void {
    if (!this.ensureReporter()) return;
    this.analyticsReporter.send(data);
  }

  public stopped(data: TStoppedEvent): void {
    if (!this.ensureReporter()) return;
    this.analyticsReporter.send(data);
  }

  /**
   * Send a stopped event over the reporter's unload-safe beacon transport
   * (navigator.sendBeacon with a fetch keepalive fallback). Used to deliver the
   * stopped event when the page is closed or reloaded mid-playback, where a
   * normal CORS fetch would be dropped during unload. Returns true when the
   * event was handed off to a transport.
   */
  public stoppedViaBeacon(data: TStoppedEvent): boolean {
    if (!this.ensureReporter()) return false;
    return this.analyticsReporter.sendBeacon(data);
  }

  public destroy() {
    // Cascade destroy to the reporter so any in-flight init is aborted
    // and queued events are discarded rather than flushed.
    if (this.analyticsReporter) {
      this.analyticsReporter.destroy();
    }
    this.analyticsReporter = null;
  }
}
