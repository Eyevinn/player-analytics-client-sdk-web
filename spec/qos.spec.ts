import { QosTracker } from "../src/utils/qos";

describe("QosTracker", () => {
  describe("frames()", () => {
    it("returns {} when the element lacks getVideoPlaybackQuality", () => {
      const tracker = new QosTracker();
      expect(tracker.frames({} as any)).toEqual({});
      expect(tracker.frames(null)).toEqual({});
      expect(tracker.frames(undefined)).toEqual({});
    });

    it("maps droppedVideoFrames/totalVideoFrames to droppedFrames/totalFrames", () => {
      const tracker = new QosTracker();
      const player = {
        getVideoPlaybackQuality: () => ({
          droppedVideoFrames: 3,
          totalVideoFrames: 100,
        }),
      };
      expect(tracker.frames(player as any)).toEqual({
        droppedFrames: 3,
        totalFrames: 100,
      });
    });

    it("omits both fields when either count is non-numeric", () => {
      const tracker = new QosTracker();
      const nan = {
        getVideoPlaybackQuality: () => ({
          droppedVideoFrames: NaN,
          totalVideoFrames: 100,
        }),
      };
      const missing = {
        getVideoPlaybackQuality: () => ({
          droppedVideoFrames: 1,
          totalVideoFrames: undefined,
        }),
      };
      expect(tracker.frames(nan as any)).toEqual({});
      expect(tracker.frames(missing as any)).toEqual({});
    });

    it("does not throw when getVideoPlaybackQuality itself throws", () => {
      const tracker = new QosTracker();
      const player = {
        getVideoPlaybackQuality: () => {
          throw new Error("boom");
        },
      };
      expect(() => tracker.frames(player as any)).not.toThrow();
      expect(tracker.frames(player as any)).toEqual({});
    });

    it("keeps running totals monotonic across a counter reset (source change)", () => {
      const tracker = new QosTracker();
      const quality = { droppedVideoFrames: 5, totalVideoFrames: 50 };
      const player = { getVideoPlaybackQuality: () => quality };

      expect(tracker.frames(player as any)).toEqual({
        droppedFrames: 5,
        totalFrames: 50,
      });

      quality.droppedVideoFrames = 10;
      quality.totalVideoFrames = 80;
      expect(tracker.frames(player as any)).toEqual({
        droppedFrames: 10,
        totalFrames: 80,
      });

      // Counters drop below the last reading (e.g. a new source) — the session
      // totals must not decrease; the prior peak is added on top.
      quality.droppedVideoFrames = 2;
      quality.totalVideoFrames = 5;
      expect(tracker.frames(player as any)).toEqual({
        droppedFrames: 12,
        totalFrames: 85,
      });

      quality.droppedVideoFrames = 4;
      quality.totalVideoFrames = 9;
      expect(tracker.frames(player as any)).toEqual({
        droppedFrames: 14,
        totalFrames: 89,
      });
    });

    it("reset() clears the running totals", () => {
      const tracker = new QosTracker();
      const quality = { droppedVideoFrames: 10, totalVideoFrames: 80 };
      const player = { getVideoPlaybackQuality: () => quality };
      tracker.frames(player as any);

      tracker.reset();

      quality.droppedVideoFrames = 1;
      quality.totalVideoFrames = 4;
      // Without the carried-over base, a lower raw reading reports as-is.
      expect(tracker.frames(player as any)).toEqual({
        droppedFrames: 1,
        totalFrames: 4,
      });
    });
  });

  describe("liveLatencyMs() via provider", () => {
    it("rounds a finite, non-negative provider value", () => {
      const tracker = new QosTracker();
      tracker.setLiveLatencyProvider(() => 1234.6);
      expect(tracker.liveLatencyMs(null)).toBe(1235);
    });

    it("accepts exactly 0", () => {
      const tracker = new QosTracker();
      tracker.setLiveLatencyProvider(() => 0);
      expect(tracker.liveLatencyMs(null)).toBe(0);
    });

    it("omits when the provider returns undefined, negative, or non-finite", () => {
      const tracker = new QosTracker();
      tracker.setLiveLatencyProvider(() => undefined);
      expect(tracker.liveLatencyMs(null)).toBeUndefined();
      tracker.setLiveLatencyProvider(() => -5);
      expect(tracker.liveLatencyMs(null)).toBeUndefined();
      tracker.setLiveLatencyProvider(() => Infinity);
      expect(tracker.liveLatencyMs(null)).toBeUndefined();
    });

    it("omits (does not throw) when the provider throws", () => {
      const tracker = new QosTracker();
      tracker.setLiveLatencyProvider(() => {
        throw new Error("boom");
      });
      expect(() => tracker.liveLatencyMs(null)).not.toThrow();
      expect(tracker.liveLatencyMs(null)).toBeUndefined();
    });

    it("does NOT fall back to Safari when a provider is set but returns invalid", () => {
      const tracker = new QosTracker();
      const player = {
        getStartDate: () => new Date(Date.now() - 60000),
        duration: Infinity,
        currentTime: 10,
      };
      tracker.setLiveLatencyProvider(() => undefined);
      // Provider present (even if it yields nothing) means the fallback is not used.
      expect(tracker.liveLatencyMs(player as any)).toBeUndefined();
    });

    it("clearing the provider with null re-enables the Safari fallback", () => {
      const tracker = new QosTracker();
      const now = 1_000_000_000_000;
      spyOn(Date, "now").and.returnValue(now);
      const player = {
        getStartDate: () => new Date(now - 60000),
        duration: Infinity,
        currentTime: 55,
      };
      tracker.setLiveLatencyProvider(() => 999);
      expect(tracker.liveLatencyMs(player as any)).toBe(999);
      tracker.setLiveLatencyProvider(null);
      expect(tracker.liveLatencyMs(player as any)).toBe(5000);
    });
  });

  describe("liveLatencyMs() Safari native-HLS fallback", () => {
    const now = 1_000_000_000_000;

    beforeEach(() => {
      spyOn(Date, "now").and.returnValue(now);
    });

    it("computes now - (startDate + currentTime) for a live stream", () => {
      const tracker = new QosTracker();
      const player = {
        getStartDate: () => new Date(now - 60000), // stream started 60s ago
        duration: Infinity,
        currentTime: 55, // playing 55s in -> ~5s behind the live edge
      };
      expect(tracker.liveLatencyMs(player as any)).toBe(5000);
    });

    it("omits when the stream is not live (duration !== Infinity)", () => {
      const tracker = new QosTracker();
      const player = {
        getStartDate: () => new Date(now - 60000),
        duration: 120,
        currentTime: 55,
      };
      expect(tracker.liveLatencyMs(player as any)).toBeUndefined();
    });

    it("omits when getStartDate is missing", () => {
      const tracker = new QosTracker();
      const player = { duration: Infinity, currentTime: 10 };
      expect(tracker.liveLatencyMs(player as any)).toBeUndefined();
    });

    it("omits when getStartDate returns an invalid Date", () => {
      const tracker = new QosTracker();
      const player = {
        getStartDate: () => new Date(NaN),
        duration: Infinity,
        currentTime: 10,
      };
      expect(tracker.liveLatencyMs(player as any)).toBeUndefined();
    });

    it("omits when the computed latency would be negative", () => {
      const tracker = new QosTracker();
      const player = {
        getStartDate: () => new Date(now + 5000), // start in the future
        duration: Infinity,
        currentTime: 0,
      };
      expect(tracker.liveLatencyMs(player as any)).toBeUndefined();
    });

    it("omits when there is no provider and no element", () => {
      const tracker = new QosTracker();
      expect(tracker.liveLatencyMs(null)).toBeUndefined();
    });
  });
});
