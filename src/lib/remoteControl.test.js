import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildAck,
  buildStatus,
  cameraChangeRejection,
  createCommandQueue,
  isIOSDevice,
  openReplacementVideoTrack,
  parseRemoteCommand,
  QUALITY_CONSTRAINTS,
  RECORDING_CAMERA_CHANGE_ERROR,
  torchMessage,
} from "./remoteControl.js";

test("parses valid commands and payloads", () => {
  assert.deepEqual(parseRemoteCommand({ type: "cmd", cmd: "flip" }), { cmd: "flip" });
  assert.deepEqual(parseRemoteCommand({ type: "cmd", cmd: "mic", on: 1 }), { cmd: "mic", on: true });
  assert.deepEqual(parseRemoteCommand({ type: "cmd", cmd: "quality", quality: "1080p" }), {
    cmd: "quality",
    quality: "1080p",
  });
  assert.deepEqual(parseRemoteCommand({ type: "cmd", cmd: "record", action: "start" }), {
    cmd: "record",
    action: "start",
  });
  assert.deepEqual(parseRemoteCommand({ type: "cmd", cmd: "zoom", value: "2.5" }), {
    cmd: "zoom",
    value: 2.5,
  });
});

test("legacy torch message still works", () => {
  assert.deepEqual(parseRemoteCommand({ type: "torch", on: true }), {
    cmd: "torch",
    on: true,
    legacy: true,
  });
});

test("unknown or malformed messages are ignored or flagged invalid", () => {
  assert.equal(parseRemoteCommand(null), null);
  assert.equal(parseRemoteCommand({ type: "cmd", cmd: "self-destruct" }), null);
  assert.equal(parseRemoteCommand({ type: "hello" }), null);
  assert.equal(parseRemoteCommand({ type: "cmd", cmd: "quality", quality: "4k" }).invalid, true);
  assert.equal(parseRemoteCommand({ type: "cmd", cmd: "record", action: "pause" }).invalid, true);
  assert.equal(parseRemoteCommand({ type: "cmd", cmd: "zoom", value: "x" }).invalid, true);
});

test("ack and status shapes carry capabilities and state", () => {
  const caps = { torch: false, zoom: null };
  const state = { facing: "environment", recording: false };
  assert.deepEqual(buildStatus(caps, state), { type: "status", capabilities: caps, state });
  const ack = buildAck("flip", false, { error: "nope", capabilities: caps, state });
  assert.equal(ack.type, "ack");
  assert.equal(ack.ok, false);
  assert.equal(ack.error, "nope");
  assert.deepEqual(ack.state, state);
});

test("quality constraints and iOS detection", () => {
  assert.equal(QUALITY_CONSTRAINTS["720p"].width.ideal, 1280);
  assert.equal(isIOSDevice({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)" }), true);
  assert.equal(isIOSDevice({ userAgent: "Mozilla/5.0 (Linux; Android 14)" }), false);
  assert.equal(
    isIOSDevice({ userAgent: "Mozilla/5.0 (Macintosh)", platform: "MacIntel", maxTouchPoints: 5 }),
    true
  );
});

function fakeTrack(label, events) {
  return {
    kind: "video",
    label,
    stop() {
      events.push(`stop:${label}`);
    },
  };
}

function fakeStream(track, events) {
  return {
    getVideoTracks: () => (track ? [track] : []),
    removeTrack(t) {
      events.push(`remove:${t.label}`);
      if (t === track) track = null;
    },
  };
}

test("track swap stops the old camera before opening the new one (iOS)", async () => {
  const events = [];
  const oldTrack = fakeTrack("back", events);
  const newTrack = fakeTrack("front", events);
  const result = await openReplacementVideoTrack({
    stream: fakeStream(oldTrack, events),
    getUserMedia: async (constraints) => {
      events.push(`open:${constraints.video.facingMode}`);
      return { getVideoTracks: () => [newTrack] };
    },
    facing: "user",
    quality: "720p",
    prevFacing: "environment",
    prevQuality: "720p",
    settleMs: 0,
  });
  assert.equal(result.track, newTrack);
  assert.equal(result.fellBack, false);
  assert.deepEqual(events, ["remove:back", "stop:back", "open:user"]);
});

test("track swap reopens the previous camera when the new one fails", async () => {
  const events = [];
  const oldTrack = fakeTrack("back", events);
  const restored = fakeTrack("back-again", events);
  const result = await openReplacementVideoTrack({
    stream: fakeStream(oldTrack, events),
    getUserMedia: async (constraints) => {
      events.push(`open:${constraints.video.facingMode}:${constraints.video.width.ideal}`);
      if (constraints.video.facingMode === "user") {
        const err = new Error("Could not start video source");
        err.name = "NotReadableError";
        throw err;
      }
      return { getVideoTracks: () => [restored] };
    },
    facing: "user",
    quality: "1080p",
    prevFacing: "environment",
    prevQuality: "720p",
    settleMs: 0,
  });
  assert.equal(result.track, restored);
  assert.equal(result.fellBack, true);
  assert.equal(result.facing, "environment");
  assert.equal(result.quality, "720p");
  // Old track stopped first, failed attempt, then previous constraints.
  assert.deepEqual(events, ["remove:back", "stop:back", "open:user:1920", "open:environment:1280"]);
});

test("track swap reports no track when even the fallback fails", async () => {
  const events = [];
  const result = await openReplacementVideoTrack({
    stream: fakeStream(fakeTrack("back", events), events),
    getUserMedia: async () => {
      throw new Error("camera gone");
    },
    facing: "user",
    quality: "720p",
    prevFacing: "environment",
    prevQuality: "720p",
    settleMs: 0,
  });
  assert.equal(result.track, null);
  assert.equal(result.fellBack, true);
  assert.match(result.error.message, /camera gone/);
});

test("flip/quality are rejected while recording, allowed otherwise", () => {
  assert.equal(cameraChangeRejection({ recording: false, hasRecorder: false }), null);
  assert.equal(cameraChangeRejection({}), null);
  for (const state of [
    { recording: true, hasRecorder: true },
    { recording: true, hasRecorder: false },
    { recording: false, hasRecorder: true },
  ]) {
    assert.deepEqual(cameraChangeRejection(state), {
      ok: false,
      error: RECORDING_CAMERA_CHANGE_ERROR,
    });
  }
  assert.equal(
    RECORDING_CAMERA_CHANGE_ERROR,
    "Stop recording before changing camera or quality"
  );
});

test("command queue serializes rapid commands and survives failures", async () => {
  const queue = createCommandQueue();
  const order = [];
  const slow = queue.enqueue(async () => {
    order.push("flip:start");
    await new Promise((r) => setTimeout(r, 20));
    order.push("flip:end");
    return "flip";
  });
  const failing = queue.enqueue(async () => {
    order.push("quality:start");
    throw new Error("boom");
  });
  const last = queue.enqueue(async () => {
    order.push("record:start");
    order.push("record:end");
    return "record";
  });
  assert.equal(await slow, "flip");
  await assert.rejects(failing, /boom/);
  assert.equal(await last, "record");
  assert.deepEqual(order, [
    "flip:start",
    "flip:end",
    "quality:start",
    "record:start",
    "record:end",
  ]);
});

test("torch uses legacy message until a status has arrived", () => {
  // Older camera phone: no capability status yet -> legacy shape.
  assert.deepEqual(torchMessage(false, true), { type: "torch", on: true });
  assert.deepEqual(torchMessage(false, false), { type: "torch", on: false });
  // New camera phone reported status -> cmd protocol.
  assert.deepEqual(torchMessage(true, true), { type: "cmd", cmd: "torch", on: true });
  assert.deepEqual(torchMessage(true, false), { type: "cmd", cmd: "torch", on: false });
});
