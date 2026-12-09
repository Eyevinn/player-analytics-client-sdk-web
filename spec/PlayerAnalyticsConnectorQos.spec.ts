import { PlayerAnalyticsConnector } from "../src/PlayerAnalyticsConnector";

// QoS enrichment (#63): heartbeat/stopped events carry dropped/total frame
// counts, and heartbeats carry live latency, but ONLY once the eventsink
// advertises EPAS >= 0.8.0 in its init response. Below that the wire format is
// byte-identical to pre-QoS behaviour.
describe("PlayerAnalyticsConnector QoS enrichment (#63)", () => {
  let mockFetch: jasmine.Spy;
  let originalFetch: any;
  let sendBeaconSpy: jasmine.Spy;
  let navigatorDescriptor: PropertyDescriptor | undefined;
  let windowListeners: Record<string, (...args: any[]) => void>;

  // A mock video element with a controllable getVideoPlaybackQuality.
  function makeElement(overrides: Record<string, any> = {}) {
    return {
      currentTime: 10,
      duration: 100,
      addEventListener: jasmine.createSpy("addEventListener"),
      removeEventListener: jasmine.createSpy("removeEventListener"),
      getVideoPlaybackQuality: () => ({
        droppedVideoFrames: 7,
        totalVideoFrames: 300,
      }),
      ...overrides,
    } as any;
  }

  function mockInit(epasVersion?: string) {
    mockFetch.and.returnValue(
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            sessionId: "test-session-id",
            ...(epasVersion ? { epasVersion } : {}),
          }),
        statusText: "OK",
      } as Response)
    );
  }

  async function flushMicrotasks() {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  }

  const bodies = () =>
    mockFetch.calls.all().map((c: any) => JSON.parse(c.args[1].body));

  async function readBeaconBody(): Promise<any> {
    const blob = sendBeaconSpy.calls.mostRecent().args[1] as Blob;
    return JSON.parse(await blob.text());
  }

  beforeEach(() => {
    jasmine.clock().install();

    originalFetch = globalThis.fetch;
    mockFetch = jasmine.createSpy("fetch");
    mockInit("0.8.0");
    globalThis.fetch = mockFetch;

    windowListeners = {};
    (globalThis as any).window = {
      addEventListener: (type: string, cb: (...a: any[]) => void) => {
        windowListeners[type] = cb;
      },
      removeEventListener: (type: string) => {
        delete windowListeners[type];
      },
    };

    sendBeaconSpy = jasmine.createSpy("sendBeacon").and.returnValue(true);
    navigatorDescriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      "navigator"
    );
    Object.defineProperty(globalThis, "navigator", {
      value: { sendBeacon: sendBeaconSpy },
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    jasmine.clock().uninstall();
    globalThis.fetch = originalFetch;
    delete (globalThis as any).window;
    if (navigatorDescriptor) {
      Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
    } else {
      delete (globalThis as any).navigator;
    }
  });

  async function newConnector(epasVersion?: string) {
    if (epasVersion !== undefined) mockInit(epasVersion);
    const connector = new PlayerAnalyticsConnector(
      "https://example.com/analytics"
    );
    await connector.init({
      sessionId: "test-session",
      heartbeatInterval: 5000,
    });
    await flushMicrotasks();
    return connector;
  }

  describe("heartbeat", () => {
    it("includes droppedFrames/totalFrames when the sink opts in (EPAS 0.8.0)", async () => {
      const connector = await newConnector();
      connector.load(makeElement());
      (connector as any).startInterval();

      mockFetch.calls.reset();
      jasmine.clock().tick(5000);

      const heartbeat = bodies().find((b) => b.event === "heartbeat");
      expect(heartbeat).toBeDefined();
      expect(heartbeat.payload.droppedFrames).toBe(7);
      expect(heartbeat.payload.totalFrames).toBe(300);

      (connector as any).stopInterval();
    });

    it("includes liveLatencyMs from the provider (rounded), no latency without one", async () => {
      const connector = await newConnector();
      connector.setLiveLatencyProvider(() => 2499.6);
      connector.load(makeElement());
      (connector as any).startInterval();

      mockFetch.calls.reset();
      jasmine.clock().tick(5000);

      const heartbeat = bodies().find((b) => b.event === "heartbeat");
      expect(heartbeat.payload.liveLatencyMs).toBe(2500);

      (connector as any).stopInterval();
    });

    it("omits the payload entirely when there is no QoS data", async () => {
      const connector = await newConnector();
      // Element exposes no getVideoPlaybackQuality and no latency source.
      connector.load(makeElement({ getVideoPlaybackQuality: undefined }));
      (connector as any).startInterval();

      mockFetch.calls.reset();
      jasmine.clock().tick(5000);

      const heartbeat = bodies().find((b) => b.event === "heartbeat");
      expect(heartbeat).toBeDefined();
      expect("payload" in heartbeat).toBe(false);

      (connector as any).stopInterval();
    });

    it("sends NO payload at all when the sink has not opted in (EPAS 0.7.0)", async () => {
      const connector = await newConnector("0.7.0");
      connector.setLiveLatencyProvider(() => 1000);
      connector.load(makeElement());
      (connector as any).startInterval();

      mockFetch.calls.reset();
      jasmine.clock().tick(5000);

      const heartbeat = bodies().find((b) => b.event === "heartbeat");
      expect(heartbeat).toBeDefined();
      expect("payload" in heartbeat).toBe(false);

      (connector as any).stopInterval();
    });
  });

  describe("stopped paths carry frame counts (no latency)", () => {
    it("reportStop() adds droppedFrames/totalFrames to the aborted beacon", async () => {
      const connector = await newConnector();
      connector.load(makeElement());

      connector.reportStop();

      const body = await readBeaconBody();
      expect(body.event).toBe("stopped");
      expect(body.payload.reason).toBe("aborted");
      expect(body.payload.droppedFrames).toBe(7);
      expect(body.payload.totalFrames).toBe(300);
      // Latency is never attached to stopped events.
      expect("liveLatencyMs" in body.payload).toBe(false);
    });

    it("reportError() adds frame counts to the stopped event", async () => {
      const connector = await newConnector();
      connector.load(makeElement());

      mockFetch.calls.reset();
      connector.reportError({
        category: "network",
        code: "MEDIA_ERR_NETWORK",
        message: "Network error",
      });

      const stopped = bodies().find((b) => b.event === "stopped");
      expect(stopped.payload.reason).toBe("error");
      expect(stopped.payload.droppedFrames).toBe(7);
      expect(stopped.payload.totalFrames).toBe(300);
    });

    it("flushStoppedOnUnload (pagehide) adds frame counts to the beacon", async () => {
      const connector = await newConnector();
      connector.load(makeElement());

      windowListeners["pagehide"]();

      const body = await readBeaconBody();
      expect(body.event).toBe("stopped");
      expect(body.payload.droppedFrames).toBe(7);
      expect(body.payload.totalFrames).toBe(300);
    });

    it("keeps stopped payload as just { reason } when the sink has not opted in", async () => {
      const connector = await newConnector("0.7.0");
      connector.load(makeElement());

      connector.reportStop();

      const body = await readBeaconBody();
      expect(body.payload).toEqual({ reason: "aborted" });
    });
  });

  describe("running totals reset per session", () => {
    it("re-reading accumulates, and a new load() resets the running totals", async () => {
      const connector = await newConnector();
      const quality = { droppedVideoFrames: 5, totalVideoFrames: 50 };
      const el = makeElement({ getVideoPlaybackQuality: () => quality });
      connector.load(el);
      (connector as any).startInterval();

      mockFetch.calls.reset();
      jasmine.clock().tick(5000); // reads 5 / 50
      quality.droppedVideoFrames = 2; // counter reset mid-session
      quality.totalVideoFrames = 10;
      jasmine.clock().tick(5000); // reads 7 / 60 (monotonic)

      let hbs = bodies().filter((b) => b.event === "heartbeat");
      expect(hbs[0].payload.droppedFrames).toBe(5);
      expect(hbs[1].payload.droppedFrames).toBe(7);
      expect(hbs[1].payload.totalFrames).toBe(60);

      (connector as any).stopInterval();

      // A fresh load() starts a new session: totals reset to the raw reading.
      quality.droppedVideoFrames = 1;
      quality.totalVideoFrames = 4;
      connector.load(el);
      (connector as any).startInterval();

      mockFetch.calls.reset();
      jasmine.clock().tick(5000);
      hbs = bodies().filter((b) => b.event === "heartbeat");
      expect(hbs[0].payload.droppedFrames).toBe(1);
      expect(hbs[0].payload.totalFrames).toBe(4);

      (connector as any).stopInterval();
    });
  });
});
