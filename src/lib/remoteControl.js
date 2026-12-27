// Remote-control protocol between Viewer and Broadcaster over the
// existing PeerJS data connection. Pure helpers so they can be unit tested.
//
// Viewer -> Broadcaster: { type: "cmd", cmd: <name>, ...payload }
//   flip | mic {on} | quality {quality} | record {action:"start"|"stop"}
//   snapshot | torch {on} | zoom {value} | status
// Broadcaster -> Viewer:
//   { type: "status", capabilities, state }
//   { type: "ack", cmd, ok, error?, capabilities, state, detail? }
// Legacy { type: "torch", on } is still accepted by the broadcaster.

export const QUALITY_CONSTRAINTS = {
  "480p": { width: { ideal: 854 }, height: { ideal: 480 } },
  "720p": { width: { ideal: 1280 }, height: { ideal: 720 } },
  "1080p": { width: { ideal: 1920 }, height: { ideal: 1080 } },
};

export const REMOTE_COMMANDS = [
  "flip",
  "mic",
  "quality",
  "record",
  "snapshot",
  "torch",
  "zoom",
  "status",
];

/** Validate/normalize an incoming message into a command, or null to ignore. */
export function parseRemoteCommand(msg) {
  if (!msg || typeof msg !== "object") return null;
  // Legacy torch message from older viewers.
  if (msg.type === "torch") return { cmd: "torch", on: !!msg.on, legacy: true };
  if (msg.type !== "cmd" || !REMOTE_COMMANDS.includes(msg.cmd)) return null;
  switch (msg.cmd) {
    case "mic":
    case "torch":
      return { cmd: msg.cmd, on: !!msg.on };
    case "quality":
      return QUALITY_CONSTRAINTS[msg.quality]
        ? { cmd: "quality", quality: msg.quality }
        : { cmd: "quality", invalid: true };
    case "record":
      return msg.action === "start" || msg.action === "stop"
        ? { cmd: "record", action: msg.action }
        : { cmd: "record", invalid: true };
    case "zoom": {
      const value = Number(msg.value);
      return Number.isFinite(value) && value > 0
        ? { cmd: "zoom", value }
        : { cmd: "zoom", invalid: true };
    }
    default:
      return { cmd: msg.cmd };
  }
}

export function buildAck(cmd, ok, { error, capabilities, state, detail } = {}) {
  const ack = { type: "ack", cmd, ok: !!ok, capabilities, state };
  if (error) ack.error = String(error);
  if (detail) ack.detail = detail;
  return ack;
}

export function buildStatus(capabilities, state) {
  return { type: "status", capabilities, state };
}

export const RECORDING_CAMERA_CHANGE_ERROR =
  "Stop recording before changing camera or quality";

/**
 * Flip/quality swap the live video track, which breaks an active
 * MediaRecorder session on the camera phone, so those commands are
 * rejected while any recording (remote or stealth) is running.
 */
export function cameraChangeRejection({ recording, hasRecorder } = {}) {
  if (!recording && !hasRecorder) return null;
  return { ok: false, error: RECORDING_CAMERA_CHANGE_ERROR };
}

/**
 * Torch message for a camera phone. New broadcasters report capabilities
 * via a status message and understand the cmd protocol; older ones only
 * understand the legacy { type: "torch", on } message, so until a status
 * has arrived the Lamp button must speak legacy or it silently does
 * nothing on those phones.
 */
export function torchMessage(hasStatus, on) {
  return hasStatus
    ? { type: "cmd", cmd: "torch", on: !!on }
    : { type: "torch", on: !!on };
}

/**
 * Serialize async command handlers: each enqueued task runs only after
 * the previous one settles, so rapid flip/quality/record commands cannot
 * race each other or leak media tracks. A failing task does not break
 * the queue for later commands.
 */
export function createCommandQueue() {
  let tail = Promise.resolve();
  return {
    enqueue(task) {
      const run = tail.then(() => task());
      // Keep the chain alive even when a task rejects.
      tail = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    },
  };
}

/**
 * Open a replacement video track for flip/quality.
 *
 * iOS Safari throws NotReadableError if getUserMedia is called while the
 * current camera track is still open (two cameras cannot be open at
 * once), so the old track is removed and stopped BEFORE opening the new
 * one. If the new camera/constraints fail, the previous camera is
 * reopened automatically so the camera phone never goes blind.
 *
 * Returns { track, facing, quality, fellBack, error } where track is the
 * newly opened video track (not yet added to the stream / senders), or
 * track: null if even the fallback failed.
 */
export async function openReplacementVideoTrack({
  stream,
  getUserMedia,
  facing,
  quality,
  prevFacing,
  prevQuality,
  constraintsFor = (f, q) => ({
    video: { facingMode: f, ...QUALITY_CONSTRAINTS[q] },
    audio: false,
  }),
  settleMs = 150,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const oldTrack = stream?.getVideoTracks?.()[0] || null;
  if (oldTrack) {
    try {
      stream.removeTrack(oldTrack);
    } catch {}
    try {
      oldTrack.stop();
    } catch {}
    // Give the hardware a beat to release before reopening (iOS).
    if (settleMs > 0) await sleep(settleMs);
  }
  const open = async (f, q) => {
    const media = await getUserMedia(constraintsFor(f, q));
    const track = media?.getVideoTracks?.()[0];
    if (!track) throw new Error("No video track returned by camera");
    return track;
  };
  try {
    const track = await open(facing, quality);
    return { track, facing, quality, fellBack: false, error: null };
  } catch (err) {
    try {
      const track = await open(prevFacing, prevQuality);
      return { track, facing: prevFacing, quality: prevQuality, fellBack: true, error: err };
    } catch (fallbackErr) {
      return {
        track: null,
        facing: prevFacing,
        quality: prevQuality,
        fellBack: true,
        error: fallbackErr || err,
      };
    }
  }
}

/** iPhone/iPad Safari (incl. iPadOS reporting as Mac with touch). */
export function isIOSDevice(nav = typeof navigator !== "undefined" ? navigator : {}) {
  const ua = nav.userAgent || "";
  return /iPhone|iPad|iPod/.test(ua) || (nav.platform === "MacIntel" && nav.maxTouchPoints > 1);
}
