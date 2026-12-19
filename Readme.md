[![Badge OSC](https://img.shields.io/badge/Evaluate-24243B?style=for-the-badge&logo=data:image/svg+xml;base64,PHN2ZyB3aWR0aD0iMjQiIGhlaWdodD0iMjQiIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0ibm9uZSIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj4KPGNpcmNsZSBjeD0iMTIiIGN5PSIxMiIgcj0iMTIiIGZpbGw9InVybCgjcGFpbnQwX2xpbmVhcl8yODIxXzMxNjcyKSIvPgo8Y2lyY2xlIGN4PSIxMiIgY3k9IjEyIiByPSI3IiBzdHJva2U9ImJsYWNrIiBzdHJva2Utd2lkdGg9IjIiLz4KPGRlZnM%2BCjxsaW5lYXJHcmFkaWVudCBpZD0icGFpbnQwX2xpbmVhcl8yODIxXzMxNjcyIiB4MT0iMTIiIHkxPSIwIiB4Mj0iMTIiIHkyPSIyNCIgZ3JhZGllbnRVbml0cz0idXNlclNwYWNlT25Vc2UiPgo8c3RvcCBzdG9wLWNvbG9yPSIjQzE4M0ZGIi8%2BCjxzdG9wIG9mZnNldD0iMSIgc3RvcC1jb2xvcj0iIzREQzlGRiIvPgo8L2xpbmVhckdyYWRpZW50Pgo8L2RlZnM%2BCjwvc3ZnPgo%3D)](https://www.liivo.ai/service/eyevinn-player-analytics-eventsink.html)

# Player Analytics Client SDK Web

Part of [Eyevinn Player Analytics Specification (EPAS)](https://github.com/Eyevinn/player-analytics-specification). To be used together with [Eyevinn Player Analytics Eventsink](https://github.com/Eyevinn/player-analytics-eventsink)

```
npm install @eyevinn/player-analytics-client-sdk-web
```

## EPAS backend in Open Source Cloud

> The quickest way: [Open Analytics](https://analytics.apps.osaas.io/?utm_source=github&utm_medium=readme&utm_campaign=analytics&utm_content=sdk-web) creates the whole pipeline (eventsink, worker, ClickHouse, Grafana) for you. Try this SDK first without an account in the [SDK playground](https://analytics.apps.osaas.io/demo?utm_source=github&utm_medium=readme&utm_campaign=analytics&utm_content=sdk-web#try-the-sdk).

To set it up yourself in [Eyevinn Open Source Cloud](https://www.liivo.ai/):

![EPAS pipeline in OSC](pipeline.png)

1. Setup an Eventsink in OSC as described in the [documentation](https://docs.osaas.io/osaas.wiki/Service%3A-Player-Analytics-Eventsink.html).
2. Setup an Analytics Worker and Clickhouse Database by following the instructions in the [documentation](https://docs.osaas.io/osaas.wiki/Service%3A-Player-Analytics-Worker.html)
3. Add Clickhouse as datasource in Grafana and start visualizing the metrics

## Usage

### Automatic Event Listening

```js
import { PlayerAnalyticsConnector } from "@eyevinn/player-analytics-client-sdk-web";

// Create your instance and set the analytics eventsink endpoint
const analytics = new PlayerAnalyticsConnector(
  "https://your-eventsink-url.io"
);

// Initiate the analytics with the base data needed
// This will create your session in the backend
try {
  await analytics.init({
    sessionId: "generated-unique-uuid-session-id",
  });

  // Get your video element from the site, or your video player of choice
  const videoElement = document.querySelector("video");
  // Load the analytics library with the video element to fetch the events
  analytics.load(videoElement);
} catch (err) {
  console.error(err);
  // Remove event listeners and heartbeat timers if init fails.
  analytics.deinit();
}
```

#### Non-blocking `init()` and autoplay

`load()` does **not** have to wait for `init()` to resolve. You may call `load()`
immediately after `init()` starts (without awaiting it) — any events produced
before the handshake completes are queued and flushed, in order, once the session
is established:

```js
const analytics = new PlayerAnalyticsConnector("https://your-eventsink-url.io");

// Start the handshake but don't await it...
analytics.init({ sessionId: "generated-unique-uuid-session-id" });
// ...attach the player right away so no early events are missed.
analytics.load(videoElement);
```

This matters for **autoplay**: if the video starts playing while `init()` is still
in flight, the `playing` event fires before the SDK's listeners are attached. To
avoid losing it, `load()` inspects the element and, if it is already playing,
emits a `playing` event itself and starts the heartbeat (queued/deferred until the
handshake completes). Attaching with `load()` as early as possible ensures the
`playing` event and heartbeats are captured even for autoplaying content.

Due to bitrate changes not being reported, and errors not being reported in any descriptive way, there is a possibility to do separate calls for these events - which you may trigger based on your video player of choice following these examples.

```js
analytics.reportBitrateChange({
  bitrate: 246.440, // bitrate in Kbps
  width: 320, // optional, video width in pixels
  height: 136, // optional, video height in pixels
  videoBitrate: 0, // optional, if available provide the bitrate for the video track
  audioBitrate: 0, // optional, if available provide the bitrate for the audio track
});
```

```js
// error is fatal, i.e. sends a stopped event as well
analytics.reportError({
  category: "", // optional, eg. NETWORK, DECODER, etc.
  code: "",
  message: "", // optional
  data: {}, // optional
});

// warning is not fatal
analytics.reportWarning({
  category: "", // optional, eg. NETWORK, DECODER, etc.
  code: "",
  message: "", // optional
  data: {}, // optional
});
```

```js
// when leaving the player, to stop the analytics in a correct manner
analytics.reportStop();
analytics.destroy();
```

### Manual Event Triggering

Use the `PlayerAnalytics` class directly for full control over when events are sent.

```js
import { PlayerAnalytics } from "@eyevinn/player-analytics-client-sdk-web";

// Create your instance and set the analytics eventsink endpoint
const playerAnalytics = new PlayerAnalytics("https://your-eventsink-url.io");
await playerAnalytics.initiateAnalyticsReporter({
  sessionId: "generated-unique-uuid-session-id",
});

// then trigger the method calls accordingly, e.g.
const videoElement = document.querySelector("video");
videoElement.addEventListener("play", () => {
  playerAnalytics.playing({
    event: "playing",
    timestamp: Date.now(),
    playhead: videoElement.currentTime,
    duration: videoElement.duration,
    sessionId: "generated-unique-uuid-session-id",
  });
});
```

### Report Metadata

You can report metadata at a later stage in your code and tailor the callbacks for your tech stack, for example when you have parsed your manifest.
In this example we're using hls.js with the `PlayerAnalyticsConnector`:

```js
import Hls from "hls.js";
import { PlayerAnalyticsConnector } from "@eyevinn/player-analytics-client-sdk-web";

const analytics = new PlayerAnalyticsConnector("https://your-eventsink-url.io");
await analytics.init({
  sessionId: "generated-unique-uuid-session-id",
});

const hls = new Hls();
const videoElement = document.querySelector("video");

analytics.load(videoElement);
hls.attachMedia(videoElement);
hls.loadSource(src);
hls.on(Hls.Events.LEVEL_LOADED, (event, data) => {
  analytics.reportMetadata({
    live: data?.details?.live,
    contentTitle: "My Video",
    contentUrl: src,
  });
});
```

These are the available keys for metadata, which can be sent anytime between an `init` and a `stopped` call.

```ts
export type TMetadataEventPayload = {
  live?: boolean;
  contentTitle?: string;
  contentId?: string;
  contentUrl?: string;
  drmType?: string;
  userId?: string;
  deviceId?: string;
  deviceModel?: string;
  deviceType?: string;
  timeZone?: string; // device IANA time zone, added automatically (see below)
  [key: string]: string | boolean; // additional custom metadata
}
```

#### Automatic `timeZone`

`reportMetadata` automatically adds a `timeZone` key holding the device's IANA
time zone (e.g. `"Europe/Stockholm"`), resolved from the built-in
`Intl.DateTimeFormat().resolvedOptions().timeZone`. Hosted Open Analytics
pipelines use it to derive the viewer's country when it cannot be resolved from
the request IP.

- If you pass your own `timeZone`, it is sent unchanged and overrides the
  automatic value.
- In environments without a working `Intl`, the key is simply omitted (nothing
  is thrown).

### Events Tracked

When you call `analytics.load(videoElement)` on `PlayerAnalyticsConnector`, the SDK attaches listeners via [`@eyevinn/media-event-filter`](https://github.com/Eyevinn/media-event-filter) and emits the following EPAS events automatically:

| Native trigger | EPAS event |
|----------------|------------|
| Media element load | `loading` (sent on `load()`) |
| First playable state | `loaded` |
| `playing` (or already playing at `load()`) | `playing` (also starts the heartbeat) |
| `pause` | `paused` |
| `seeking` | `seeking` |
| `seeked` | `seeked` |
| Buffer stall | `buffering` |
| Buffer recovery | `buffered` |
| `ended` | `stopped` (`reason: "ended"`) |
| Page close / reload (`pagehide` / page unload) | `stopped` (`reason: "aborted"`) |
| `textTracks` change (showing subtitles/captions) | `text_track_changed` (EPAS >= 0.9.0) |
| `audioTracks` change (Safari / native HLS) | `audio_track_changed` (EPAS >= 0.9.0) |

Hiding the tab (`visibilitychange` → hidden) does **not** end a playing session — since 0.4.0 ([#44](https://github.com/Eyevinn/player-analytics-client-sdk-web/pull/44)) a still-playing session survives a tab switch, so only `pagehide` / page unload triggers the auto `stopped` (`reason: "aborted"`).

`bitrate_changed`, `error`, `warning`, `metadata`, and manual `stopped` (`reason: "aborted"`) are **not** auto-detected — call the corresponding `report*` methods when you have the data. A `heartbeat` event is sent every `heartbeatInterval` ms while the player is in the `playing` state (see [Init Parameters](#init-parameters) below).

### Playhead & duration units (EPAS version handshake)

EPAS defines `playhead` and `duration` as **integer milliseconds** (`-1` when unknown). To stay compatible with eventsinks that predate this, the SDK negotiates the unit from the version the eventsink advertises as `epasVersion` in its init response:

- **EPAS >= 0.7.0:** the SDK sends `playhead`/`duration` as integer milliseconds and adds an `sdk` field (`{ "name": "web", "version": "<this package's version>" }`) to every event. The `sdk` field tells the eventsink the values are already in milliseconds, matching the Android and iOS/Swift SDKs.
- **EPAS < 0.7.0, `epasVersion` missing or `"n/a"`, or a failed init:** the SDK keeps the legacy wire format — `playhead`/`duration` in **seconds** and **no** `sdk` field — so nothing changes for an eventsink validating against spec <= 0.6.0 (which rejects the `sdk` field with a 400).

The `-1` "unknown" sentinel is always sent as `-1` and is never converted. The version comparison is numeric semver (so `0.10.0` is correctly newer than `0.7.0`). The same mode is used on the unload beacon path.

### Quality-of-service metrics (dropped frames & live latency)

When the eventsink advertises **EPAS >= 0.8.0** as `epasVersion` in its init response, the SDK enriches `heartbeat` and `stopped` events with a `payload` carrying quality-of-service data:

| Field | Events | Source |
|-------|--------|--------|
| `droppedFrames` | `heartbeat`, `stopped` | `HTMLVideoElement.getVideoPlaybackQuality().droppedVideoFrames` |
| `totalFrames` | `heartbeat`, `stopped` | `HTMLVideoElement.getVideoPlaybackQuality().totalVideoFrames` |
| `liveLatencyMs` | `heartbeat` only | live-latency provider (see below), or a Safari native-HLS fallback |

Behaviour:

- **Gated on the 0.8.0 handshake.** When the eventsink advertises an older `epasVersion` (or omits it, or init fails), `heartbeat` and `stopped` stay **byte-for-byte identical** to pre-0.8.0 — no `payload` is added to heartbeats and `stopped` keeps just `{ "reason": ... }`. The comparison is numeric semver, same as the units handshake above.
- **Dropped/total frames** are read from [`getVideoPlaybackQuality()`](https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/getVideoPlaybackQuality) when the element exposes it, and reported as **session running totals that never decrease** — if the underlying counters reset (e.g. a source change), the previous peak is carried over. They reset on each new session / `load()`. The fields are omitted when the API is unavailable or reports non-numeric values.
- **`liveLatencyMs`** is only added to heartbeats, never to `stopped`.
- The heartbeat `payload` is **omitted entirely** when there is nothing to report.

#### Live latency provider

Latency figures live in your streaming library, not on the `<video>` element, so provide a function returning the current live-edge latency in **milliseconds**. It is called (inside a `try/catch`) on every heartbeat; a value is sent as `liveLatencyMs` only when it is finite and `>= 0` (rounded to an integer). Pass `null` to clear it.

```ts
// hls.js — `hls.latency` is the current latency in SECONDS, so convert to ms:
analytics.setLiveLatencyProvider(() => hls.latency * 1000);

// dash.js — `getCurrentLiveLatency()` returns SECONDS:
analytics.setLiveLatencyProvider(() => player.getCurrentLiveLatency() * 1000);

// Shaka Player — `getStats().liveLatency` is in SECONDS:
analytics.setLiveLatencyProvider(() => player.getStats().liveLatency * 1000);

// Clear the provider:
analytics.setLiveLatencyProvider(null);
```

When **no** provider is set, the SDK falls back to a heuristic for **Safari's native HLS** playback: if the element exposes the WebKit-only [`getStartDate()`](https://developer.apple.com/documentation/webkitjs/htmlmediaelement/1632491-getstartdate) and the stream is live (`duration === Infinity`), latency is computed as `Date.now() - (startDate + currentTime * 1000)` (omitted when negative). This covers Safari, where no JS streaming library — and therefore no provider — is involved.

### Audio & subtitle track changes

When the eventsink advertises **EPAS >= 0.9.0** as `epasVersion` in its init response, the SDK reports which audio and subtitle/caption track is selected, via two events:

| Event | Payload fields |
|-------|----------------|
| `text_track_changed` | `enabled` (required `boolean`); when `enabled`, optional `language` (BCP 47), `label`, `kind` (`"subtitles"` \| `"captions"`) |
| `audio_track_changed` | `enabled` (required `boolean`); when `enabled`, optional `language` (BCP 47), `label` |

Behaviour:

- **Gated on the 0.9.0 handshake.** When the eventsink advertises an older `epasVersion` (or omits it, or init fails), the SDK sends **nothing new** — the wire stays byte-for-byte identical to pre-0.9.0. The comparison is numeric semver, same as the handshakes above.
- **`enabled: false`** means no track is selected (subtitles off / no audio track). When `false`, **no other field** is sent. No payload ever carries a `null` or empty-string field.
- **Initial selection** is reported once, right after `loaded`; after that, only a real change is reported (a repeat of the same selection is de-duplicated).

#### Automatic detection (from the `<video>` element)

The SDK watches the element passed to `load(player)`:

- **Subtitles/captions** — from `player.textTracks`. The selected track is the one with `mode === "showing"` (only `kind` `subtitles`/`captions`; `chapters`/`metadata` are ignored). This works for both native tracks and `<track>`-based subtitles added by MSE players.
- **Audio** — from `player.audioTracks` where it exists (Safari / native HLS). The selected track is the one whose `enabled` is `true`. Where `audioTracks` is not exposed (most MSE setups), **no audio event is sent automatically** — use the manual API below.

#### Manual API (for players that manage their own tracks)

MSE players (hls.js, Shaka, …) switch audio/text off their own track lists, which are not reflected on the `<video>` element. Report those changes yourself:

```ts
// hls.js
hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, (_e, data) => {
  const track = hls.audioTracks[data.id];
  analytics.reportAudioTrackChange({
    enabled: true,
    language: track.lang,
    label: track.name,
  });
});
hls.on(Hls.Events.SUBTITLE_TRACK_SWITCH, (_e, data) => {
  if (data.id === -1) {
    analytics.reportTextTrackChange({ enabled: false });
    return;
  }
  const track = hls.subtitleTracks[data.id];
  analytics.reportTextTrackChange({
    enabled: true,
    language: track.lang,
    label: track.name,
    kind: "subtitles",
  });
});

// Shaka Player
player.addEventListener("variantchanged", () => {
  const audio = player.getVariantTracks().find((t) => t.active);
  if (audio) {
    analytics.reportAudioTrackChange({
      enabled: true,
      language: audio.language,
      label: audio.label,
    });
  }
});
player.addEventListener("textchanged", () => {
  const text = player.getTextTracks().find((t) => t.active);
  analytics.reportTextTrackChange(
    text
      ? { enabled: true, language: text.language, label: text.label, kind: "subtitles" }
      : { enabled: false }
  );
});
```

The **first** manual call for a kind turns **off** automatic detection for that kind for the rest of the session, so the two sources never double-count. The same de-duplication applies to manual calls. Omit any field you don't have rather than sending an empty string.

### Unload-time delivery (page close / reload)

When the page is closed or reloaded mid-session, the SDK delivers the final `stopped` event (`reason: "aborted"`) over [`navigator.sendBeacon`](https://developer.mozilla.org/en-US/docs/Web/API/Navigator/sendBeacon) instead of a normal fetch. The beacon is sent as a `text/plain` JSON body with **no `X-EPAS-*` headers**, which keeps it a CORS "simple request" so the browser does not issue a preflight — a preflight is dropped while the page unloads, which is why the `stopped` event was previously lost. The eventsink reads the event from the JSON body (`body.event`), so this is a fully supported way to send unload-time events.

Where `navigator.sendBeacon` is unavailable, the SDK falls back to `fetch(..., { keepalive: true })` with the same `text/plain` JSON body.

The unload listeners are attached automatically on `load()` and removed on `deinit()` / `destroy()`. The `stopped` event is only sent once per session, so an explicit `reportStop()`, a `reportError()`, or an `ended` event already reported for the session suppresses the unload beacon.

### Constructor Parameters

Both `PlayerAnalyticsConnector` and `PlayerAnalytics` share the same constructor signature `(eventsinkUrl, debug?, onError?)`:

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `eventsinkUrl` | `string` | (required) | URL to your eventsink endpoint |
| `debug` | `boolean` | `false` | When true, logs events to console instead of sending HTTP requests |
| `onError` | `TOnSendError` | `undefined` | Optional callback invoked when a send fails. Falls back to `console.warn` if not provided |

### Init Parameters

```ts
export interface IPlayerAnalyticsConnectorInitOptions {
  sessionId?: string;    // Generated by the backend if not provided
  shardId?: string;      // Optional grouping key for sharding events in the pipeline
  heartbeatInterval?: number; // Defaults to HEARTBEAT_INTERVAL (see src/utils/constants.ts)
}
```

Example:

```ts
const analytics = new PlayerAnalyticsConnector(
  "https://eyevinnlab-epasdev.eyevinn-player-analytics-eventsink.auto.prod.osaas.io/"
);
await analytics.init({
  sessionId: `demo-page-${Date.now()}`,
  shardId: "myshard1",
  heartbeatInterval: 10000,
});
```

### Error Handling

By default, send failures are logged to `console.warn`. You can provide an optional `onError` callback (see [Constructor Parameters](#constructor-parameters) above) to handle errors programmatically:

```ts
import {
  PlayerAnalyticsConnector,
  TAnalyticsSendError,
  TPlayerAnalyticsEvent,
} from "@eyevinn/player-analytics-client-sdk-web";

const analytics = new PlayerAnalyticsConnector(
  "https://your-eventsink-url.io",
  false, // debug
  (error: TAnalyticsSendError, event: TPlayerAnalyticsEvent) => {
    // error.status - HTTP status code (e.g. 404), undefined for network errors
    // error.statusText - HTTP status text (e.g. "Not Found")
    // error.message - Human-readable error description
    // event - the analytics event that failed to send
    console.error(`Analytics send failed: ${error.message}`, event.event);
  }
);
```

### API Reference

#### PlayerAnalyticsConnector

High-level API that automatically listens to `HTMLVideoElement` events.

| Method | Description |
|--------|-------------|
| `init(options)` | Connect to eventsink and create a session |
| `load(videoElement)` | Attach to a video element and start listening for events |
| `reportBitrateChange(payload)` | Report a bitrate change event |
| `reportAudioTrackChange(payload)` | Manually report an audio-track change (EPAS >= 0.9.0). Turns off automatic audio detection for the session. See [Audio & subtitle track changes](#audio--subtitle-track-changes). |
| `reportTextTrackChange(payload)` | Manually report a text-track change (EPAS >= 0.9.0). Turns off automatic text detection for the session. See [Audio & subtitle track changes](#audio--subtitle-track-changes). |
| `reportError(payload)` | Report a fatal error (also sends a stopped event) |
| `reportWarning(payload)` | Report a non-fatal warning |
| `reportMetadata(payload)` | Report metadata (content info, device info, etc.) |
| `reportStop()` | Report that playback was stopped by the user |
| `setLiveLatencyProvider(fn)` | Supply a `() => number \| undefined` returning live-edge latency in ms, sent as `liveLatencyMs` on heartbeats (EPAS >= 0.8.0). Pass `null` to clear it. See [QoS metrics](#quality-of-service-metrics-dropped-frames--live-latency). |
| `deinit()` | Stop heartbeat and remove event listeners (keeps instance reusable) |
| `destroy()` | Fully tear down the instance |

#### PlayerAnalytics

Low-level API implementing the [EPAS PlayerAnalyticsClientModule](https://github.com/Eyevinn/player-analytics-specification) interface. `initiateAnalyticsReporter()` must be called before any event method — other calls no-op with a warning until then.

**Lifecycle**

| Method | Description |
|--------|-------------|
| `initiateAnalyticsReporter(options)` | Connect to eventsink and create a session (required first call). Accepts `IPlayerAnalyticsInitOptions`. |
| `destroy()` | Tear down the reporter and discard queued events. |

**EPAS event methods**

Each accepts a full EPAS event object.

| Method | Event Type |
|--------|------------|
| `init(data)` | `TInitEvent` |
| `heartbeat(data)` | `THeartbeatEvent` |
| `loading(data)` | `TLoadingEvent` |
| `loaded(data)` | `TLoadedEvent` |
| `playing(data)` | `TPlayingEvent` |
| `pause(data)` | `TPausedEvent` |
| `buffering(data)` | `TBufferingEvent` |
| `buffered(data)` | `TBufferedEvent` |
| `seeking(data)` | `TSeekingEvent` |
| `seeked(data)` | `TSeekedEvent` |
| `bitrateChanged(data)` | `TBitrateChangedEvent` |
| `audioTrackChanged(data)` | `TAudioTrackChangedEvent` |
| `textTrackChanged(data)` | `TTextTrackChangedEvent` |
| `error(data)` | `TErrorEvent` |
| `warning(data)` | `TWarningEvent` |
| `stopped(data)` | `TStoppedEvent` |
| `metadata(data)` | `TMetadataEvent` |

#### Exports

**Classes**

| Class | Description |
|-------|-------------|
| `PlayerAnalyticsConnector` | High-level, auto-listening API (see above) |
| `PlayerAnalytics` | Low-level, EPAS-compliant API (see above) |

**Types**

```ts
import type {
  IPlayerAnalyticsConnectorInitOptions,
  IPlayerAnalyticsInitOptions,
  TAnalyticsSendError,
  TLiveLatencyProvider,
  TOnSendError,
  TPlayerAnalyticsEvent,
  TQosFrames,
  TQosHeartbeatPayload,
  TAudioTrackChangedEventPayload,
  TTextTrackChangedEventPayload,
} from "@eyevinn/player-analytics-client-sdk-web";
```

| Type | Description |
|------|-------------|
| `IPlayerAnalyticsConnectorInitOptions` | Options passed to `PlayerAnalyticsConnector.init()` — `{ sessionId?, shardId?, heartbeatInterval? }` |
| `IPlayerAnalyticsInitOptions` | Options passed to `PlayerAnalytics.initiateAnalyticsReporter()` — same shape as above |
| `TAnalyticsSendError` | `{ status?: number; statusText?: string; message: string }` — `status`/`statusText` are set on HTTP errors, absent on network errors |
| `TLiveLatencyProvider` | `(() => number \| undefined) \| null` — argument to `setLiveLatencyProvider()` (see [QoS metrics](#quality-of-service-metrics-dropped-frames--live-latency)) |
| `TOnSendError` | `(error: TAnalyticsSendError, event: TPlayerAnalyticsEvent) => void` |
| `TPlayerAnalyticsEvent` | Union of all EPAS event types — re-exported from [`@eyevinn/player-analytics-specification`](https://github.com/Eyevinn/player-analytics-specification) |
| `TQosFrames` | `{ droppedFrames?: number; totalFrames?: number }` — the QoS frame counts added to `heartbeat`/`stopped` payloads (EPAS >= 0.8.0) |
| `TQosHeartbeatPayload` | `TQosFrames & { liveLatencyMs?: number }` — the full QoS `heartbeat` payload |
| `TAudioTrackChangedEventPayload` | `{ enabled: boolean; language?: string; label?: string }` — payload for `reportAudioTrackChange()` (EPAS >= 0.9.0) |
| `TTextTrackChangedEventPayload` | `{ enabled: boolean; language?: string; label?: string; kind?: "subtitles" \| "captions" }` — payload for `reportTextTrackChange()` (EPAS >= 0.9.0) |

## Development

Run the demo page by `npm start`

## Release

- Pull latest master
- `npm version patch | minor | major`
- This triggers an update of the version in package.json + creates a tag with that version number
- This will automatically be pushed to Github upon success.
- At github.com go to releases (far right)
  - click "Draft a new release"
  - choose your tag
  - give it a name (preferably your version number, e.g. `v0.0.1`)
  - click "Auto-generate release notes"
  - click "Publish release"
- A Github Action is triggered to do the releases towards the npmjs and github packages repositories.
<br/>
<br/>

# About Eyevinn
We are [Eyevinn Technology](https://www.eyevinntechnology.se/), and we help companies in the TV, media, and entertainment sectors optimize costs and boost profitability through enhanced media solutions. We are independent in a way that we are not commercially tied to any platform or technology vendor. As our way to innovate and push the industry forward, we develop proof-of-concepts and tools. We share things we have learn and code as open-source.

With Eyevinn Open Source Cloud we enable to build solutions and applications based on Open Web Services and avoid being locked in with a single web service vendor. Our open-source solutions offer full flexibility with a revenue share model that supports the creators.

Read our blogs and articles here:

- [Developer blogs](https://dev.to/video)
- [Medium](https://eyevinntechnology.medium.com/)
- [OSC](https://www.liivo.ai/news.html)
- [LinkedIn](https://www.linkedin.com/company/eyevinn/)

Want to know more about Eyevinn, contact us at [info@eyevinn.se](mailto:info@eyevinn.se)!

