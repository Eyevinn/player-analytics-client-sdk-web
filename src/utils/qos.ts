/**
 * Quality-of-service (QoS) sampling for the heartbeat and stopped events,
 * gated on the eventsink advertising EPAS >= MIN_QOS_EPAS_VERSION (see
 * Reporter.qosMode). The connector owns a single QosTracker per session.
 *
 * Two independent signals are produced:
 *   - dropped/total frame counts, read from the element's
 *     `getVideoPlaybackQuality()` and accumulated into session running totals
 *     that never decrease (see MonotonicCounter);
 *   - live latency in milliseconds, from an integrator-supplied provider or,
 *     when none is set, a Safari native-HLS fallback derived from
 *     `getStartDate()`.
 */

/** Fields added to the heartbeat `payload`. All optional; an empty payload is omitted. */
export type TQosHeartbeatPayload = {
  droppedFrames?: number;
  totalFrames?: number;
  liveLatencyMs?: number;
};

/** Frame-count fields added to the stopped `payload` (no latency on stopped). */
export type TQosFrames = {
  droppedFrames?: number;
  totalFrames?: number;
};

/**
 * Returns the current live latency in milliseconds, or undefined when it cannot
 * be determined. Set via PlayerAnalyticsConnector.setLiveLatencyProvider(); pass
 * null to clear it and fall back to the Safari native-HLS heuristic.
 */
export type TLiveLatencyProvider = (() => number | undefined) | null;

// The subset of a video element QoS sampling touches. Kept loose so the
// non-standard `getStartDate` (a WebKit extension absent from lib.dom) is usable
// without casting at every call site.
interface QosMediaElement {
  getVideoPlaybackQuality?: () => {
    droppedVideoFrames: number;
    totalVideoFrames: number;
  };
  getStartDate?: () => Date;
  duration?: number;
  currentTime?: number;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Accumulates a monotonically non-decreasing session total from a raw counter
 * that may reset to a lower value mid-session (e.g. a source change resets
 * `getVideoPlaybackQuality()`). When a reading drops below the previous one the
 * last segment's peak is locked into the base, so the reported total never goes
 * backwards.
 */
class MonotonicCounter {
  private base = 0;
  private last = 0;

  reset(): void {
    this.base = 0;
    this.last = 0;
  }

  update(raw: number): number {
    if (raw < this.last) {
      // Counter reset: lock in the frames counted before the reset.
      this.base += this.last;
    }
    this.last = raw;
    return this.base + raw;
  }
}

export class QosTracker {
  private dropped = new MonotonicCounter();
  private total = new MonotonicCounter();
  private liveLatencyProvider: TLiveLatencyProvider = null;

  /** Reset the frame running totals. Called on each new session / load / init. */
  public reset(): void {
    this.dropped.reset();
    this.total.reset();
  }

  public setLiveLatencyProvider(provider: TLiveLatencyProvider): void {
    this.liveLatencyProvider = provider ?? null;
  }

  /**
   * Read dropped/total frames from `getVideoPlaybackQuality()` and fold them
   * into the session running totals. Returns an empty object (fields omitted)
   * when the API is missing or reports non-numeric values.
   */
  public frames(player: QosMediaElement | null | undefined): TQosFrames {
    if (!player || typeof player.getVideoPlaybackQuality !== "function") {
      return {};
    }
    let quality: { droppedVideoFrames: number; totalVideoFrames: number };
    try {
      quality = player.getVideoPlaybackQuality();
    } catch {
      return {};
    }
    if (
      !quality ||
      !isFiniteNumber(quality.droppedVideoFrames) ||
      !isFiniteNumber(quality.totalVideoFrames)
    ) {
      return {};
    }
    return {
      droppedFrames: this.dropped.update(quality.droppedVideoFrames),
      totalFrames: this.total.update(quality.totalVideoFrames),
    };
  }

  /**
   * Current live latency in milliseconds, or undefined to omit the field.
   *
   * Prefers the integrator-supplied provider (hls.js / dash.js / Shaka). When no
   * provider is set, falls back to the Safari native-HLS heuristic derived from
   * `getStartDate()`. A provider that throws or returns a non-finite / negative
   * value yields undefined (no fallback — the integrator opted in explicitly).
   */
  public liveLatencyMs(
    player: QosMediaElement | null | undefined
  ): number | undefined {
    if (this.liveLatencyProvider) {
      let value: number | undefined;
      try {
        value = this.liveLatencyProvider();
      } catch {
        return undefined;
      }
      if (isFiniteNumber(value) && value >= 0) {
        return Math.round(value);
      }
      return undefined;
    }
    return this.safariNativeHlsLatencyMs(player);
  }

  // Safari plays HLS natively (no hls.js), so no provider is available. For a
  // live stream (`duration === Infinity`) exposing the WebKit-only
  // `getStartDate()`, latency = now - (streamStart + currentTime). Omitted when
  // the API is missing, the date is invalid, the stream is not live, or the
  // result is negative.
  private safariNativeHlsLatencyMs(
    player: QosMediaElement | null | undefined
  ): number | undefined {
    if (!player || typeof player.getStartDate !== "function") {
      return undefined;
    }
    if (player.duration !== Infinity) {
      return undefined;
    }
    let startDate: Date;
    try {
      startDate = player.getStartDate();
    } catch {
      return undefined;
    }
    if (!(startDate instanceof Date)) {
      return undefined;
    }
    const startMs = startDate.getTime();
    if (!Number.isFinite(startMs)) {
      return undefined; // Invalid Date -> NaN
    }
    if (!isFiniteNumber(player.currentTime)) {
      return undefined;
    }
    const latency = Date.now() - (startMs + player.currentTime * 1000);
    return latency >= 0 ? Math.round(latency) : undefined;
  }
}
