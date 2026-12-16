import {
  TInitEvent,
  TPlayerAnalyticsEvent,
} from "@eyevinn/player-analytics-specification";
import {
  EPAS_VERSION,
  HEARTBEAT_INTERVAL,
  MIN_QOS_EPAS_VERSION,
  MIN_SDK_EPAS_VERSION,
  MIN_TRACKS_EPAS_VERSION,
  SDK_NAME,
  SDK_VERSION,
} from "./constants";
import { isEpasVersionAtLeast } from "./version";

export type TAnalyticsSendError = {
  status?: number;
  statusText?: string;
  message: string;
};

export type TOnSendError = (
  error: TAnalyticsSendError,
  event: TPlayerAnalyticsEvent
) => void;

type ReporterState = "idle" | "initializing" | "ready" | "failed" | "destroyed";

const MAX_QUEUE_SIZE = 100;

export interface IReporterOptions {
  eventsinkUrl: string;
  heartbeatInterval?: number;
  sessionId?: string;
  shardId?: string;
  debug?: boolean;
  onError?: TOnSendError;
}

export interface IReporterPostOptions {
  event: string;
  timestamp: number;
  playhead: number;
  duration: number;
}

export class Reporter {
  private debug: boolean;
  private eventsinkUrl: string;
  private sessionId?: string;
  private shardId?: string;
  private heartbeatInterval?: number;
  private state: ReporterState = "idle";
  private eventQueue: TPlayerAnalyticsEvent[] = [];
  private initPromise: Promise<Record<string, unknown>> | null = null;
  private onError?: TOnSendError;
  // "Modern" mode: the eventsink advertised an EPAS version >= 0.7.0 in its
  // init response, so every subsequent event carries the `sdk` field and sends
  // playhead/duration as integer milliseconds. Stays false (legacy: seconds, no
  // `sdk`) when the eventsink advertises an older version, omits `epasVersion`,
  // or init runs in debug mode — see doInit(). Applies to both the normal
  // dispatch path and the unload beacon, since both go through buildPayload().
  private modernMode = false;
  // "QoS" mode: the eventsink advertised an EPAS version >= MIN_QOS_EPAS_VERSION
  // (0.8.0) in its init response, so heartbeat/stopped events may carry the QoS
  // payload (droppedFrames/totalFrames, plus liveLatencyMs on heartbeat). Stays
  // false (byte-identical heartbeat/stopped) when the eventsink advertises an
  // older version, omits `epasVersion`, or init runs in debug mode. The
  // connector reads this via PlayerAnalytics.isQosMode() to decide whether to
  // sample and attach QoS data — see doInit().
  private qosMode = false;
  // "Tracks" mode: the eventsink advertised an EPAS version >=
  // MIN_TRACKS_EPAS_VERSION (0.9.0) in its init response, so the SDK may emit
  // the audio_track_changed / text_track_changed events. Stays false (the gate
  // is closed, nothing new on the wire) when the eventsink advertises an older
  // version, omits `epasVersion`, or init runs in debug mode. The connector
  // reads this via PlayerAnalytics.isTracksMode() — see doInit().
  private tracksMode = false;

  constructor(options: IReporterOptions) {
    this.debug = options.debug ?? false;
    this.shardId = options.shardId;
    this.eventsinkUrl = options.eventsinkUrl;
    this.sessionId = options.sessionId;
    this.heartbeatInterval = options.heartbeatInterval || HEARTBEAT_INTERVAL;
    this.onError = options.onError;

    if (this.debug) {
      console.log("[AnalyticsReporter] Initiated AnalyticsReporter", options);
    }
  }

  public get isInitiated(): boolean {
    return this.state === "ready";
  }

  // True once the eventsink has advertised EPAS >= MIN_QOS_EPAS_VERSION in its
  // init response. The connector gates QoS sampling on this so that older sinks
  // (and debug mode) keep heartbeat/stopped byte-identical to pre-QoS behaviour.
  public get isQosMode(): boolean {
    return this.qosMode;
  }

  // True once the eventsink has advertised EPAS >= MIN_TRACKS_EPAS_VERSION in
  // its init response. The connector gates audio_track_changed /
  // text_track_changed emission on this so that older sinks (and debug mode)
  // keep the wire byte-identical to pre-0.9.0 behaviour.
  public get isTracksMode(): boolean {
    return this.tracksMode;
  }

  public async init(sessionId?: string): Promise<Record<string, unknown>> {
    if (this.state !== "idle") {
      return this.initPromise!;
    }

    this.sessionId = sessionId || this.sessionId;
    this.state = "initializing";

    const data: TInitEvent = {
      event: "init",
      sessionId: this.sessionId,
      shardId: this.shardId,
      timestamp: Date.now(),
      playhead: -1,
      duration: -1,
    };

    if (this.debug) {
      console.log("[AnalyticsReporter] Init session:", data);
      this.state = "ready";
      this.flushQueue();
      const result = {
        sessionId: this.sessionId,
        heartbeatInterval: this.heartbeatInterval,
        isInitiated: true,
      };
      this.initPromise = Promise.resolve(result);
      return this.initPromise;
    }

    this.initPromise = this.doInit(data);
    return this.initPromise;
  }

  private async doInit(data: TInitEvent): Promise<Record<string, unknown>> {
    try {
      const initResponse = await fetch(`${this.eventsinkUrl}`, {
        method: "POST",
        mode: "cors",
        cache: "no-cache",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "X-EPAS-Event": data.event,
          "X-EPAS-Version": EPAS_VERSION,
        },
        body: JSON.stringify(data),
      });

      // Abort if destroy() was called during the await
      if ((this.state as ReporterState) === "destroyed") {
        throw new Error(
          "[AnalyticsReporter] init aborted: reporter was destroyed"
        );
      }

      if (!initResponse.ok) {
        throw new Error(
          `[AnalyticsReporter] init failed: ${initResponse.statusText}`
        );
      }

      const initResponseJson = await initResponse.json();

      // Decide the wire format for this session from the version the eventsink
      // advertises. Only switch to ms/`sdk` when it validates against EPAS
      // >= 0.7.0; older sinks (incl. today's prod) reject `sdk` with a 400.
      this.modernMode = isEpasVersionAtLeast(
        initResponseJson.epasVersion,
        MIN_SDK_EPAS_VERSION
      );
      // Enable QoS enrichment only for sinks that understand the 0.8.0 payload.
      this.qosMode = isEpasVersionAtLeast(
        initResponseJson.epasVersion,
        MIN_QOS_EPAS_VERSION
      );
      // Enable the track-changed events only for sinks that understand the
      // 0.9.0 events; otherwise the gate stays closed (nothing new on the wire).
      this.tracksMode = isEpasVersionAtLeast(
        initResponseJson.epasVersion,
        MIN_TRACKS_EPAS_VERSION
      );

      if ((this.state as ReporterState) === "destroyed") {
        throw new Error(
          "[AnalyticsReporter] init aborted: reporter was destroyed"
        );
      }

      if (!this.sessionId && !initResponseJson.sessionId) {
        throw new Error(`[AnalyticsReporter] init failed: no sessionId`);
      }
      if (initResponseJson.sessionId) {
        this.sessionId = initResponseJson.sessionId;
      }

      // Stay in 'initializing' while flushing so that any new send() calls
      // during flush continue to enqueue (and get flushed in the next loop
      // iteration). This prevents new events from interleaving with the
      // queued chain on the wire.
      while (this.eventQueue.length > 0) {
        if ((this.state as ReporterState) === "destroyed") {
          throw new Error(
            "[AnalyticsReporter] init aborted: reporter was destroyed"
          );
        }
        await this.flushQueue();
      }

      // Don't transition to ready if destroyed during flush
      if ((this.state as ReporterState) !== "destroyed") {
        this.state = "ready";
      }

      return {
        heartbeatInterval: this.heartbeatInterval,
        sessionId: this.sessionId,
        isInitiated: true,
      };
    } catch (err) {
      // Don't overwrite 'destroyed' state with 'failed'
      if ((this.state as ReporterState) !== "destroyed") {
        this.state = "failed";
      }
      this.eventQueue = [];
      throw err;
    }
  }

  public send(data: TPlayerAnalyticsEvent): void {
    switch (this.state) {
      case "ready":
        this.dispatch(data);
        break;
      case "initializing":
        if (this.eventQueue.length >= MAX_QUEUE_SIZE) {
          console.warn(
            "[AnalyticsReporter] Event queue full, dropping newest event"
          );
          break;
        }
        this.eventQueue.push(data);
        break;
      case "idle":
        console.warn(
          "[AnalyticsReporter] Cannot report before initiation:",
          data
        );
        break;
      case "failed":
        console.warn("[AnalyticsReporter] Init failed, cannot send:", data);
        break;
      case "destroyed":
        // Silently drop — consumer has torn down, no need to warn
        break;
    }
  }

  // Convert a seconds figure to the integer milliseconds EPAS expects. The
  // sentinel -1 ("unknown") is passed through exactly, never multiplied.
  private toMilliseconds(value: number): number {
    return value === -1 ? -1 : Math.round(value * 1000);
  }

  private buildPayload(data: TPlayerAnalyticsEvent) {
    const payload = {
      ...data,
      sessionId: this.sessionId,
      shardId: this.shardId,
    };

    // Legacy mode: byte-for-byte the pre-0.7.0 wire format — seconds, no `sdk`.
    if (!this.modernMode) {
      return payload;
    }

    // Modern mode: stamp the SDK identity and emit playhead/duration as the
    // integer milliseconds EPAS >= 0.7.0 expects (the Swift/Android SDKs
    // already do). The connector still produces these in seconds.
    return {
      ...payload,
      playhead: this.toMilliseconds(payload.playhead),
      duration: this.toMilliseconds(payload.duration),
      sdk: { name: SDK_NAME, version: SDK_VERSION },
    };
  }

  /**
   * Deliver an event using a transport that survives page unload (tab close
   * or reload).
   *
   * Uses `navigator.sendBeacon` with a `text/plain` JSON body. A plain-text
   * body with no `X-EPAS-*` headers is a CORS "simple request", so the browser
   * does not issue a preflight — the preflight is what gets dropped while the
   * page is unloading, losing the event (notably the `stopped` event). The
   * eventsink reads the event from the JSON body (`body.event`), not from
   * headers, so the beacon is accepted.
   *
   * Falls back to `fetch(..., { keepalive: true })` when `sendBeacon` is
   * unavailable or refuses the payload. Returns true when the event was handed
   * off to a transport.
   */
  public sendBeacon(data: TPlayerAnalyticsEvent): boolean {
    if (this.state === "destroyed") {
      return false;
    }

    const payload = this.buildPayload(data);

    if (this.debug) {
      console.log("[AnalyticsReporter] Send beacon payload:", payload);
      return true;
    }

    const body = JSON.stringify(payload);

    if (
      typeof navigator !== "undefined" &&
      typeof navigator.sendBeacon === "function"
    ) {
      try {
        const blob = new Blob([body], { type: "text/plain; charset=utf-8" });
        if (navigator.sendBeacon(this.eventsinkUrl, blob)) {
          return true;
        }
      } catch {
        // Fall through to the keepalive fetch fallback below.
      }
    }

    if (typeof fetch === "function") {
      try {
        fetch(`${this.eventsinkUrl}`, {
          method: "POST",
          mode: "cors",
          cache: "no-cache",
          keepalive: true,
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
          },
          body,
        }).catch(() => {
          // Best-effort during unload — nothing actionable to do on failure.
        });
        return true;
      } catch {
        return false;
      }
    }

    return false;
  }

  private dispatch(data: TPlayerAnalyticsEvent): Promise<void> {
    const payload = this.buildPayload(data);
    if (this.debug) {
      console.log("[AnalyticsReporter] Send payload:", payload);
      return Promise.resolve();
    }
    return fetch(`${this.eventsinkUrl}`, {
      method: "POST",
      mode: "cors",
      cache: "no-cache",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "X-EPAS-Event": data.event,
        "X-EPAS-Version": EPAS_VERSION,
      },
      body: JSON.stringify(payload),
    })
      .then((res) => {
        if (res && !res.ok) {
          const error: TAnalyticsSendError = {
            status: res.status,
            statusText: res.statusText,
            message: `Send failed: ${res.status} ${res.statusText}`,
          };
          if (this.onError) {
            this.onError(error, data);
          } else {
            console.warn(`[AnalyticsReporter] ${error.message}`);
          }
        }
      })
      .catch((err) => {
        const error: TAnalyticsSendError = {
          message: err instanceof Error ? err.message : String(err),
        };
        if (this.onError) {
          this.onError(error, data);
        } else {
          console.warn("[AnalyticsReporter] Send failed:", error.message);
        }
      });
  }

  private async flushQueue(): Promise<void> {
    const queued = this.eventQueue;
    this.eventQueue = [];
    // Serialize sends to preserve event order on the wire
    for (const event of queued) {
      // Abort if destroy() was called mid-flush
      if (this.state === "destroyed") return;
      await this.dispatch(event);
    }
  }

  /**
   * Tear down the reporter. Aborts any in-flight init, discards queued
   * events without flushing, and prevents future send() calls from
   * dispatching. Called by PlayerAnalytics.destroy().
   */
  public destroy(): void {
    this.state = "destroyed";
    this.eventQueue = [];
  }
}
