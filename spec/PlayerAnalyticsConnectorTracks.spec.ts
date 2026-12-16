import { PlayerAnalyticsConnector } from "../src/PlayerAnalyticsConnector";

// Audio/text track-change events (#67): the connector emits
// text_track_changed / audio_track_changed from the <video> element passed to
// load() (and via the manual report*TrackChange APIs), but ONLY once the
// eventsink advertises EPAS >= 0.9.0 in its init response. Below that the gate
// is closed and the wire stays byte-identical to pre-0.9.0.
describe("PlayerAnalyticsConnector track-change events (#67)", () => {
  let mockFetch: jasmine.Spy;
  let originalFetch: any;
  let sendBeaconSpy: jasmine.Spy;
  let navigatorDescriptor: PropertyDescriptor | undefined;
  let windowListeners: Record<string, (...args: any[]) => void>;

  // A track list whose add/removeEventListener actually store callbacks, so a
  // test can fire a "change"/"addtrack" the way the real list would.
  function makeTrackList(tracks: any[]) {
    const listeners: Record<string, Array<() => void>> = {};
    const list: any = {
      length: tracks.length,
      addEventListener: (type: string, cb: () => void) => {
        (listeners[type] ||= []).push(cb);
      },
      removeEventListener: (type: string, cb: () => void) => {
        listeners[type] = (listeners[type] || []).filter((f) => f !== cb);
      },
      _fire: (type: string) =>
        (listeners[type] || []).slice().forEach((f) => f()),
    };
    tracks.forEach((t, i) => {
      list[i] = t;
    });
    return list;
  }

  function makeElement(overrides: Record<string, any> = {}) {
    return {
      currentTime: 10,
      duration: 100,
      addEventListener: jasmine.createSpy("addEventListener"),
      removeEventListener: jasmine.createSpy("removeEventListener"),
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

  // All request bodies sent through the normal (non-beacon) dispatch path.
  const bodies = () =>
    mockFetch.calls.all().map((c: any) => JSON.parse(c.args[1].body));

  const textEvents = () =>
    bodies().filter((b) => b.event === "text_track_changed");
  const audioEvents = () =>
    bodies().filter((b) => b.event === "audio_track_changed");

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    mockFetch = jasmine.createSpy("fetch");
    mockInit("0.9.0");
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
    await connector.init({ sessionId: "test-session" });
    await flushMicrotasks();
    return connector;
  }

  // Simulate the media-event-filter's LOADED event firing (the connector hooks
  // the initial track-selection report there).
  function fireLoaded(connector: PlayerAnalyticsConnector) {
    (connector as any).initializeTrackReporting();
  }

  describe("gate (EPAS version handshake)", () => {
    it("sends NO track event when the sink advertises 0.8.2", async () => {
      const connector = await newConnector("0.8.2");
      const textTracks = makeTrackList([
        { kind: "subtitles", mode: "showing", language: "sv" },
      ]);
      connector.load(makeElement({ textTracks }));

      mockFetch.calls.reset();
      fireLoaded(connector);
      textTracks._fire("change");

      expect(textEvents()).toEqual([]);
    });

    it("gates manual calls too when the sink omits epasVersion", async () => {
      mockInit(); // init response with NO epasVersion -> gate closed
      const connector = new PlayerAnalyticsConnector(
        "https://example.com/analytics"
      );
      await connector.init({ sessionId: "s" });
      await flushMicrotasks();

      const textTracks = makeTrackList([
        { kind: "subtitles", mode: "showing", language: "sv" },
      ]);
      connector.load(makeElement({ textTracks }));
      mockFetch.calls.reset();

      fireLoaded(connector);
      expect(textEvents()).toEqual([]);

      // Manual calls are gated too.
      connector.reportTextTrackChange({ enabled: true, language: "en" });
      expect(textEvents()).toEqual([]);
    });
  });

  describe("automatic text tracks (EPAS 0.9.0)", () => {
    it("reports the showing subtitles track once after loaded", async () => {
      const connector = await newConnector();
      const textTracks = makeTrackList([
        { kind: "subtitles", mode: "showing", language: "sv", label: "" },
      ]);
      connector.load(makeElement({ textTracks }));

      mockFetch.calls.reset();
      // Nothing before loaded, even if a change fires.
      textTracks._fire("change");
      expect(textEvents()).toEqual([]);

      // Initial selection, exactly once, after loaded.
      fireLoaded(connector);
      const evts = textEvents();
      expect(evts.length).toBe(1);
      // label is empty-string -> omitted; no null/empty fields.
      expect(evts[0].payload).toEqual({
        enabled: true,
        kind: "subtitles",
        language: "sv",
      });
    });

    it("sends {enabled:false} with no other keys when subtitles are turned off", async () => {
      const connector = await newConnector();
      const track = {
        kind: "subtitles",
        mode: "showing",
        language: "sv",
      };
      const textTracks = makeTrackList([track]);
      connector.load(makeElement({ textTracks }));
      fireLoaded(connector);

      mockFetch.calls.reset();
      track.mode = "disabled";
      textTracks._fire("change");

      const evts = textEvents();
      expect(evts.length).toBe(1);
      expect(evts[0].payload).toEqual({ enabled: false });
    });

    it("does not re-send the same selection", async () => {
      const connector = await newConnector();
      const textTracks = makeTrackList([
        { kind: "subtitles", mode: "showing", language: "sv" },
      ]);
      connector.load(makeElement({ textTracks }));
      fireLoaded(connector);

      mockFetch.calls.reset();
      textTracks._fire("change"); // identical selection
      expect(textEvents()).toEqual([]);
    });

    it("ignores chapters/metadata text tracks (reports disabled)", async () => {
      const connector = await newConnector();
      const textTracks = makeTrackList([
        { kind: "chapters", mode: "showing", language: "sv" },
        { kind: "metadata", mode: "showing" },
      ]);
      connector.load(makeElement({ textTracks }));

      mockFetch.calls.reset();
      fireLoaded(connector);
      const evts = textEvents();
      expect(evts.length).toBe(1);
      expect(evts[0].payload).toEqual({ enabled: false });
    });
  });

  describe("automatic audio tracks", () => {
    it("reports the enabled audio track after loaded where audioTracks exists", async () => {
      const connector = await newConnector();
      const audioTracks = makeTrackList([
        { enabled: true, language: "sv", label: "Svenska" },
        { enabled: false, language: "en" },
      ]);
      connector.load(makeElement({ audioTracks }));

      mockFetch.calls.reset();
      fireLoaded(connector);
      const evts = audioEvents();
      expect(evts.length).toBe(1);
      expect(evts[0].payload).toEqual({
        enabled: true,
        language: "sv",
        label: "Svenska",
      });
    });

    it("sends NOTHING automatic for audio where audioTracks does not exist", async () => {
      const connector = await newConnector();
      const textTracks = makeTrackList([]);
      connector.load(makeElement({ textTracks })); // no audioTracks

      mockFetch.calls.reset();
      fireLoaded(connector);
      expect(audioEvents()).toEqual([]);
    });
  });

  describe("manual API", () => {
    it("sends a manual audio change and then suppresses automatic audio for the session", async () => {
      const connector = await newConnector();
      const audioTracks = makeTrackList([
        { enabled: true, language: "sv" },
        { enabled: false, language: "en" },
      ]);
      connector.load(makeElement({ audioTracks }));
      fireLoaded(connector); // initial automatic audio = sv

      mockFetch.calls.reset();
      connector.reportAudioTrackChange({ enabled: true, language: "en" });
      let evts = audioEvents();
      expect(evts.length).toBe(1);
      expect(evts[0].payload).toEqual({ enabled: true, language: "en" });

      // Automatic detection is now off for audio this session.
      mockFetch.calls.reset();
      audioTracks[0].enabled = false;
      audioTracks[1].enabled = true;
      audioTracks._fire("change");
      expect(audioEvents()).toEqual([]);
    });

    it("sends a manual text change and then suppresses automatic text for the session", async () => {
      const connector = await newConnector();
      const textTracks = makeTrackList([
        { kind: "subtitles", mode: "disabled", language: "sv" },
      ]);
      connector.load(makeElement({ textTracks }));
      fireLoaded(connector);

      mockFetch.calls.reset();
      connector.reportTextTrackChange({
        enabled: true,
        language: "en",
        kind: "captions",
      });
      const evts = textEvents();
      expect(evts.length).toBe(1);
      expect(evts[0].payload).toEqual({
        enabled: true,
        language: "en",
        kind: "captions",
      });

      // Automatic text detection is now off this session.
      mockFetch.calls.reset();
      textTracks[0].mode = "showing";
      textTracks._fire("change");
      expect(textEvents()).toEqual([]);
    });
  });

  describe("session reset", () => {
    it("reports the initial selection again after a fresh load()", async () => {
      const connector = await newConnector();
      const textTracks = makeTrackList([
        { kind: "subtitles", mode: "showing", language: "sv" },
      ]);
      connector.load(makeElement({ textTracks }));
      fireLoaded(connector);

      // New session on a new element: initial selection is reported afresh.
      const textTracks2 = makeTrackList([
        { kind: "subtitles", mode: "showing", language: "en" },
      ]);
      connector.load(makeElement({ textTracks: textTracks2 }));
      mockFetch.calls.reset();
      fireLoaded(connector);
      const evts = textEvents();
      expect(evts.length).toBe(1);
      expect(evts[0].payload).toEqual({
        enabled: true,
        kind: "subtitles",
        language: "en",
      });
    });
  });
});
