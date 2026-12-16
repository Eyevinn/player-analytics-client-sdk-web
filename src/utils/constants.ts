export const HEARTBEAT_INTERVAL = 30000;

import packageJson from "@eyevinn/player-analytics-specification/package.json";
export const EPAS_VERSION = packageJson.version;

import sdkPackageJson from "../../package.json";
// Identifies this SDK on every event once the eventsink advertises an EPAS
// version that understands the `sdk` field (>= MIN_SDK_EPAS_VERSION). Sending
// `sdk` also declares that `playhead`/`duration` are integer milliseconds.
export const SDK_NAME = "web";
export const SDK_VERSION = sdkPackageJson.version;

// Minimum EPAS version an eventsink must advertise before the SDK switches to
// "modern" mode: integer-millisecond playhead/duration plus the `sdk` field.
// Eventsinks validating against <= 0.6.0 reject `sdk` with a 400, so below this
// the SDK stays byte-for-byte on the legacy (seconds, no `sdk`) wire format.
export const MIN_SDK_EPAS_VERSION = "0.7.0";

// Minimum EPAS version an eventsink must advertise before the SDK enriches
// heartbeat/stopped events with QoS fields (droppedFrames/totalFrames on both,
// liveLatencyMs on heartbeat). The payload shape is new in EPAS 0.8.0; below
// this the SDK sends heartbeat/stopped byte-for-byte identically to today.
export const MIN_QOS_EPAS_VERSION = "0.8.0";

// Minimum EPAS version an eventsink must advertise before the SDK emits the
// audio_track_changed / text_track_changed events (new in EPAS 0.9.0). Below
// this the gate is closed and the SDK sends nothing new — the wire stays
// byte-for-byte identical to pre-0.9.0. The connector reads this via
// PlayerAnalytics.isTracksMode().
export const MIN_TRACKS_EPAS_VERSION = "0.9.0";
