import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  AlertCircle,
  ArrowLeft,
  BellOff,
  CheckCircle2,
  Copy,
  Disc,
  Download,
  EyeOff,
  Home as HomeIcon,
  Loader2,
  Moon,
  Play,
  Square,
  Video,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import StealthDimScreen from "@/components/StealthDimScreen";
import StealthHomeScreen from "@/components/StealthHomeScreen";
import { makePairingCode, peerIdForCode } from "@/lib/pairing";
import { createPeer, destroyPeer, waitForOpen } from "@/lib/peerClient";
import { canRecord, pickRecorderMime, recorderExtension } from "@/lib/recording";
import { saveRecording } from "@/lib/recordStore";
import {
  buildAck,
  buildStatus,
  cameraChangeRejection,
  createCommandQueue,
  isIOSDevice,
  openReplacementVideoTrack,
  parseRemoteCommand,
} from "@/lib/remoteControl";
import { viewerLink } from "@/lib/site";
import { getDeviceName, getPairingCode, setDeviceName, setPairingCode } from "@/lib/storage";
import { requestWakeLock } from "@/lib/wakeLock";

export default function Broadcaster() {
  const navigate = useNavigate();
  const [name, setName] = useState(() => getDeviceName());
  const [status, setStatus] = useState("idle");
  const [error, setError] = useState("");
  const [code, setCode] = useState("");
  const [stealthMode, setStealthMode] = useState(false);
  const [showStealthSetup, setShowStealthSetup] = useState(false);
  const [stealthRecording, setStealthRecording] = useState(false);
  const [stealthDisguise, setStealthDisguise] = useState("dim");
  const [recordingUrl, setRecordingUrl] = useState(null);
  const [recordingName, setRecordingName] = useState("");

  const videoRef = useRef(null);
  const talkAudioRef = useRef(null);
  const peerRef = useRef(null);
  const streamRef = useRef(null);
  const callsRef = useRef([]);
  const tapCountRef = useRef(0);
  const tapTimerRef = useRef(null);
  const autoStartAttemptedRef = useRef(false);
  const mediaRecorderRef = useRef(null);
  const recordingUrlRef = useRef(null);
  const connsRef = useRef([]);
  const remoteRef = useRef({
    facing: "environment",
    quality: "720p",
    micOn: true,
    torchOn: false,
    zoom: null,
    recording: false,
    recordStartedAt: 0,
  });

  const stopRecorder = () => {
    const rec = mediaRecorderRef.current;
    if (!rec) return;
    // Detach first so a fast stop-then-restart can create a new recorder
    // immediately; the old recorder's onstop guards on identity and will
    // not clear state belonging to the new recording.
    if (mediaRecorderRef.current === rec) mediaRecorderRef.current = null;
    try {
      if (rec.state !== "inactive") rec.stop();
    } catch {}
  };

  const cleanup = () => {
    stopRecorder();
    callsRef.current.forEach((call) => {
      try {
        call.close();
      } catch {}
    });
    callsRef.current = [];
    connsRef.current = [];
    remoteRef.current.recording = false;
    destroyPeer(peerRef.current);
    peerRef.current = null;
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      cleanup();
      if (recordingUrlRef.current) URL.revokeObjectURL(recordingUrlRef.current);
    };
  }, []);

  useEffect(() => {
    if (videoRef.current && streamRef.current) {
      videoRef.current.srcObject = streamRef.current;
      videoRef.current.play().catch(() => {});
    }
  }, [status]);

  useEffect(() => {
    if (status === "idle") return undefined;
    let lock = null;
    const grab = async () => {
      lock = await requestWakeLock();
    };
    grab();
    const onVisible = () => {
      if (document.visibilityState === "visible") grab();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      lock?.release?.();
    };
  }, [status]);

  const openPeer = async (preferredCode) => {
    let nextCode = preferredCode || makePairingCode();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const peer = createPeer(peerIdForCode(nextCode));
      try {
        await waitForOpen(peer);
        return { peer, code: nextCode };
      } catch (err) {
        destroyPeer(peer);
        if (err?.type === "unavailable-id") {
          nextCode = makePairingCode();
          continue;
        }
        throw err;
      }
    }
    throw new Error("Could not get a camera code. Try starting again.");
  };

  const startBroadcast = async (forcedName) => {
    const cameraName = (forcedName ?? name).trim();
    if (!cameraName) {
      toast.error("Enter a name for this camera");
      return;
    }
    setName(cameraName);
    setDeviceName(cameraName);
    setStatus("starting");
    setError("");
    try {
      const media = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment" },
        audio: true,
      });
      streamRef.current = media;
      if (videoRef.current) {
        videoRef.current.srcObject = media;
        videoRef.current.play().catch(() => {});
      }

      const { peer, code: nextCode } = await openPeer(getPairingCode());
      peerRef.current = peer;
      setPairingCode(nextCode);

      peer.on("error", (err) => {
        const msg =
          err?.type === "unavailable-id"
            ? "Code already in use. Try starting again."
            : err?.message || "Could not start camera";
        setError(msg);
        setStatus("error");
      });

      peer.on("disconnected", () => {
        setStatus((prev) => (prev === "connected" ? "waiting" : prev));
      });

      // ---- Remote control (Viewer -> this camera phone) ----
      const remote = remoteRef.current;
      remote.facing = "environment";
      remote.quality = "720p";
      remote.micOn = true;
      remote.torchOn = false;
      remote.zoom = null;
      remote.recording = false;

      const capabilities = () => {
        const track = streamRef.current?.getVideoTracks()[0];
        const caps = track?.getCapabilities?.() || {};
        return {
          flip: true,
          mic: true,
          quality: true,
          snapshot: true,
          record: canRecord(),
          torch: !!caps.torch,
          zoom: caps.zoom
            ? { min: caps.zoom.min ?? 1, max: caps.zoom.max ?? 1, step: caps.zoom.step || 0.1 }
            : null,
          ios: isIOSDevice(),
        };
      };
      const remoteState = () => ({
        facing: remote.facing,
        quality: remote.quality,
        micOn: remote.micOn,
        torchOn: remote.torchOn,
        zoom: remote.zoom,
        recording: remote.recording,
        recordStartedAt: remote.recording ? remote.recordStartedAt : null,
      });
      const broadcastStatus = () => {
        const msg = buildStatus(capabilities(), remoteState());
        connsRef.current.forEach((c) => {
          try {
            if (c.open) c.send(msg);
          } catch {}
        });
      };
      const setTorch = async (on) => {
        const track = streamRef.current?.getVideoTracks()[0];
        if (!track?.getCapabilities) return false;
        if (!track.getCapabilities().torch) return false;
        try {
          await track.applyConstraints({ advanced: [{ torch: !!on }] });
          remote.torchOn = !!on;
          return true;
        } catch {
          return false;
        }
      };

      // Swap the live video track (flip / quality) without dropping viewers.
      // The old track is stopped BEFORE getUserMedia (iOS Safari throws
      // NotReadableError with two cameras open); if the new camera fails,
      // the previous one is reopened so this phone never goes blind.
      // Viewers get replaceTrack on their sender; only if that fails is
      // the stream re-pushed on a fresh call (new call first, old call
      // closed after, and the viewer ignores closes from superseded
      // calls, so its session state survives).
      const replaceVideoTrack = async (facing, quality) => {
        const stream = streamRef.current;
        const oldTrack = stream.getVideoTracks()[0] || null;
        const swap = await openReplacementVideoTrack({
          stream,
          getUserMedia: (constraints) => navigator.mediaDevices.getUserMedia(constraints),
          facing,
          quality,
          prevFacing: remote.facing,
          prevQuality: remote.quality,
        });
        if (!swap.track) {
          throw new Error(
            `Camera switch failed and the previous camera could not be reopened: ${
              swap.error?.message || swap.error || "unknown error"
            }`
          );
        }
        const newTrack = swap.track;
        stream.addTrack(newTrack);
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          videoRef.current.play().catch(() => {});
        }
        let replaced = 0;
        let repushed = 0;
        for (const call of [...callsRef.current]) {
          try {
            const sender = call.peerConnection
              ?.getSenders()
              .find((s) => s.track?.kind === "video" || s.track === oldTrack);
            if (!sender) throw new Error("no video sender");
            await sender.replaceTrack(newTrack);
            replaced += 1;
          } catch {
            // Re-push on a fresh call first, then close the stale one.
            // The viewer treats the new incoming call as current and
            // ignores the old call's close, so no disconnect/reconnect
            // cycle or session-state loss.
            callsRef.current = callsRef.current.filter((c) => c !== call);
            pushStream(call.peer, { force: true });
            repushed += 1;
            try {
              call.close();
            } catch {}
          }
        }
        remote.facing = swap.facing;
        remote.quality = swap.quality;
        remote.torchOn = false;
        remote.zoom = null;
        return { replaced, repushed, fellBack: swap.fellBack, error: swap.error };
      };

      const remoteRecordStart = () => {
        if (remote.recording || mediaRecorderRef.current) {
          return { ok: false, error: "Already recording on the camera phone" };
        }
        if (!canRecord()) return { ok: false, error: "This camera browser cannot record" };
        const ok = startRecorder(streamRef.current, { remote: true });
        if (!ok) return { ok: false, error: "Could not start recording on the camera phone" };
        remote.recording = true;
        remote.recordStartedAt = Date.now();
        return { ok: true };
      };
      const remoteRecordStop = () => {
        if (!remote.recording) return { ok: false, error: "Not recording on the camera phone" };
        remote.recording = false;
        stopRecorder(); // onstop saves to IndexedDB + download UI, then status broadcast
        return { ok: true, detail: { saving: true } };
      };
      const remoteSnapshot = async () => {
        const video = videoRef.current;
        if (!video?.videoWidth) return { ok: false, error: "Camera preview not ready" };
        const canvas = document.createElement("canvas");
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        canvas.getContext("2d").drawImage(video, 0, 0);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.92));
        if (!blob) return { ok: false, error: "Snapshot failed" };
        const name = `remote-snapshot-${Date.now()}.jpg`;
        await saveRecording({ blob, name, kind: "remote-snapshot", mime: "image/jpeg" });
        return { ok: true, detail: { name, size: blob.size } };
      };

      const handleRemoteCommand = async (conn, raw) => {
        const parsed = parseRemoteCommand(raw);
        if (!parsed) return; // unknown commands ignored
        let result = { ok: true };
        try {
          if (parsed.invalid) {
            result = { ok: false, error: `Invalid ${parsed.cmd} command` };
          } else if (parsed.cmd === "status") {
            result = { ok: true };
          } else if (parsed.cmd === "torch") {
            const ok = await setTorch(parsed.on);
            result = ok
              ? { ok: true }
              : { ok: false, error: "Torch not supported on this camera/browser" };
            if (parsed.legacy) {
              try {
                conn.send({ type: "torch", on: parsed.on, ok });
              } catch {}
            }
          } else if (parsed.cmd === "mic") {
            streamRef.current?.getAudioTracks().forEach((t) => {
              t.enabled = parsed.on;
            });
            remote.micOn = parsed.on;
          } else if (parsed.cmd === "flip" || parsed.cmd === "quality") {
            // Swapping/stopping the active video track breaks an active
            // MediaRecorder session, so refuse while recording.
            const rejection = cameraChangeRejection({
              recording: remote.recording,
              hasRecorder: !!mediaRecorderRef.current,
            });
            if (rejection) {
              result = rejection;
            } else {
              const swap =
                parsed.cmd === "flip"
                  ? await replaceVideoTrack(
                      remote.facing === "environment" ? "user" : "environment",
                      remote.quality
                    )
                  : await replaceVideoTrack(remote.facing, parsed.quality);
              result = swap.fellBack
                ? {
                    ok: false,
                    error:
                      "Could not switch camera — restored the previous camera instead",
                    detail: { repushed: swap.repushed, fellBack: true },
                  }
                : { ok: true, detail: { repushed: swap.repushed } };
            }
          } else if (parsed.cmd === "zoom") {
            const track = streamRef.current?.getVideoTracks()[0];
            const caps = track?.getCapabilities?.() || {};
            if (!caps.zoom) {
              result = { ok: false, error: "Zoom not supported on this camera/browser" };
            } else {
              const value = Math.min(caps.zoom.max ?? parsed.value, Math.max(caps.zoom.min ?? 1, parsed.value));
              await track.applyConstraints({ advanced: [{ zoom: value }] });
              remote.zoom = value;
            }
          } else if (parsed.cmd === "record") {
            result = parsed.action === "start" ? remoteRecordStart() : remoteRecordStop();
          } else if (parsed.cmd === "snapshot") {
            result = await remoteSnapshot();
          }
        } catch (err) {
          result = { ok: false, error: err?.message || "Command failed on camera phone" };
        }
        try {
          conn.send(
            buildAck(parsed.cmd, result.ok, {
              error: result.error,
              detail: result.detail,
              capabilities: capabilities(),
              state: remoteState(),
            })
          );
        } catch {}
        broadcastStatus();
      };
      // Expose for recorder onstop (defined outside startBroadcast).
      remoteRef.current.broadcastStatus = broadcastStatus;
      remoteRef.current.capabilities = capabilities;
      remoteRef.current.state = remoteState;

      peer.on("call", (incoming) => {
        incoming.answer();
        incoming.on("stream", (remote) => {
          if (!talkAudioRef.current) return;
          talkAudioRef.current.srcObject = remote;
          talkAudioRef.current.play().catch(() => {});
        });
        incoming.on("close", () => {
          if (talkAudioRef.current) talkAudioRef.current.srcObject = null;
        });
      });

      const pushStream = (targetPeerId, { force = false } = {}) => {
        if (!streamRef.current || !peer) return;
        // Don't stack duplicate calls to the same viewer (conn-open pushes
        // twice as a race guard); force is for replaceTrack re-push.
        if (!force && callsRef.current.some((c) => c.peer === targetPeerId && c.open)) return;
        const call = peer.call(targetPeerId, streamRef.current);
        if (!call) return;
        callsRef.current.push(call);
        setStatus("connected");
        call.on("close", () => {
          callsRef.current = callsRef.current.filter((item) => item !== call);
          if (callsRef.current.length === 0) {
            setStatus((prev) => (prev === "connected" ? "waiting" : prev));
          }
        });
        call.on("error", () => {
          // ignore, viewer will request again
        });
      };

      // Serialize remote commands across all viewers: rapid flip /
      // quality / record commands run one at a time instead of racing
      // and leaking media tracks.
      const commandQueue = createCommandQueue();
      peer.on("connection", (conn) => {
        connsRef.current.push(conn);
        conn.on("data", (msg) => {
          if (msg?.type === "request-stream") {
            pushStream(conn.peer);
            return;
          }
          if (msg?.type === "hello") {
            try {
              conn.send(buildStatus(capabilities(), remoteState()));
            } catch {}
            return;
          }
          commandQueue.enqueue(() => handleRemoteCommand(conn, msg));
        });
        conn.on("open", () => {
          try {
            conn.send(buildStatus(capabilities(), remoteState()));
          } catch {}
          pushStream(conn.peer);
          // Push again shortly in case the first call races the viewer
          setTimeout(() => pushStream(conn.peer), 1200);
        });
        conn.on("close", () => {
          connsRef.current = connsRef.current.filter((c) => c !== conn);
        });
      });

      setCode(nextCode);
      setStatus("waiting");
    } catch (err) {
      const msg = err?.message || "Could not access camera or microphone";
      cleanup();
      if (videoRef.current) videoRef.current.srcObject = null;
      setError(msg);
      setStatus("idle");
      toast.error(msg);
    }
  };

  useEffect(() => {
    if (autoStartAttemptedRef.current) return;
    autoStartAttemptedRef.current = true;
    const saved = getDeviceName();
    if (saved) startBroadcast(saved);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const startRecorder = (stream, { remote = false } = {}) => {
    const mime = pickRecorderMime();
    if (typeof MediaRecorder === "undefined") {
      toast.error("This phone cannot record while hidden");
      return false;
    }
    if (mediaRecorderRef.current) return false; // one recorder at a time
    try {
      const rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      // Each recorder owns its chunks: a fast stop-then-restart must not
      // let a late onstop from the old recorder see or overwrite the new
      // recording's data.
      const chunks = [];
      rec.ondataavailable = (e) => {
        if (e.data && e.data.size) chunks.push(e.data);
      };
      const startedAt = Date.now();
      rec.onstop = async () => {
        // A newer recorder may already be running (stop-then-restart).
        // This clip still saves, but it must not clear the new
        // recording's state or overwrite its download UI.
        const superseded =
          !!mediaRecorderRef.current && mediaRecorderRef.current !== rec;
        const blob = new Blob(chunks, { type: rec.mimeType || mime });
        const name = `${remote ? "remote" : "camera"}-${Date.now()}.${recorderExtension(rec.mimeType || mime)}`;
        if (!superseded) {
          if (recordingUrlRef.current) URL.revokeObjectURL(recordingUrlRef.current);
          const url = URL.createObjectURL(blob);
          recordingUrlRef.current = url;
          setRecordingUrl(url);
          setRecordingName(name);
        }
        // Persist on this phone so it survives the tab closing.
        try {
          await saveRecording({
            blob,
            name,
            kind: remote ? "remote-camcorder" : "stealth",
            mime: blob.type,
            durationMs: Date.now() - startedAt,
          });
        } catch {}
        if (!superseded) {
          if (mediaRecorderRef.current === rec) mediaRecorderRef.current = null;
          remoteRef.current.recording = false;
          remoteRef.current.lastRecording = { name, size: blob.size };
        }
        remoteRef.current.broadcastStatus?.();
      };
      rec.start(1000);
      mediaRecorderRef.current = rec;
      return true;
    } catch {
      toast.error("Could not start recording");
      return false;
    }
  };

  const enterStealth = () => {
    if (!streamRef.current) return;
    if (stealthRecording) {
      const ok = startRecorder(streamRef.current);
      if (!ok) return;
    }
    setShowStealthSetup(false);
    setStealthMode(true);
    tapCountRef.current = 0;
  };

  const handleStealthTap = () => {
    tapCountRef.current += 1;
    if (tapTimerRef.current) clearTimeout(tapTimerRef.current);
    if (tapCountRef.current >= 3) {
      tapCountRef.current = 0;
      stopRecorder();
      setStealthMode(false);
    } else {
      tapTimerRef.current = setTimeout(() => {
        tapCountRef.current = 0;
      }, 800);
    }
  };

  const stopBroadcast = () => {
    stopRecorder();
    setStealthMode(false);
    setShowStealthSetup(false);
    cleanup();
    setStatus("idle");
    setCode("");
    if (videoRef.current) videoRef.current.srcObject = null;
  };

  const copyCode = async () => {
    try {
      await navigator.clipboard.writeText(code);
      toast.success("Code copied");
    } catch {
      toast.error("Could not copy");
    }
  };

  const copyViewerLink = async () => {
    try {
      await navigator.clipboard.writeText(viewerLink(code));
      toast.success("Viewer link copied");
    } catch {
      toast.error("Could not copy");
    }
  };

  const statusMeta = {
    idle: null,
    starting: { label: "Starting camera.", tone: "neutral", icon: Loader2, spin: true },
    waiting: { label: "Waiting for a viewer to connect.", tone: "amber", icon: Video, pulse: true },
    connected: { label: "Viewer connected - streaming live", tone: "green", icon: CheckCircle2 },
    error: { label: error, tone: "red", icon: AlertCircle },
  }[status];

  return (
    <div className="min-h-screen bg-slate-950 text-white flex flex-col">
      <header className="px-6 py-5 flex items-center gap-4 border-b border-white/10">
        <button
          onClick={() => {
            if (status !== "idle") stopBroadcast();
            navigate("/");
          }}
          className="p-2 rounded-lg hover:bg-white/10 transition-colors"
        >
          <ArrowLeft className="w-5 h-5" />
        </button>
        <div>
          <h1 className="text-lg font-semibold">Camera Mode</h1>
          <p className="text-xs text-white/50">This device is broadcasting</p>
        </div>
      </header>

      <main className="flex-1 flex flex-col items-center justify-center px-6 py-10">
        {status === "idle" ? (
          <Card className="w-full max-w-md bg-white/5 border-white/10 text-white">
            <CardHeader>
              <CardTitle className="text-white">Set up this camera</CardTitle>
              <CardDescription className="text-white/50">
                Give this device a name so you can recognize it from your viewer.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-5">
              <div className="space-y-2">
                <Label htmlFor="name" className="text-white/70">
                  Camera name
                </Label>
                <Input
                  id="name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. Living Room iPhone"
                  className="bg-white/5 border-white/15 text-white placeholder:text-white/30"
                  onKeyDown={(e) => e.key === "Enter" && startBroadcast()}
                />
              </div>
              <Button
                onClick={() => startBroadcast()}
                className="w-full bg-white text-slate-900 hover:bg-white/90 text-base py-6"
              >
                <Video className="w-5 h-5 mr-2" />
                Start broadcasting
              </Button>
              <p className="text-xs text-white/40 text-center leading-relaxed">
                Your browser will ask permission to use the camera and microphone. No Base44
                account is required.
              </p>
            </CardContent>
          </Card>
        ) : (
          <div className="w-full max-w-3xl">
            <div className="relative aspect-video w-full rounded-2xl overflow-hidden bg-black border border-white/10 shadow-2xl">
              <video
                ref={videoRef}
                autoPlay
                playsInline
                muted
                className="w-full h-full object-cover"
              />
              <div className="absolute top-4 left-4 flex items-center gap-2 rounded-full bg-black/60 backdrop-blur px-3 py-1.5 text-xs font-medium">
                <span
                  className={`w-2 h-2 rounded-full ${
                    status === "connected" ? "bg-red-500" : "bg-amber-400"
                  } ${status === "waiting" ? "animate-pulse" : ""}`}
                />
                {status === "connected" ? "LIVE" : "STANDBY"}
              </div>
              <div className="absolute bottom-4 left-4 right-4 flex items-center justify-between gap-2">
                <span className="rounded-full bg-black/60 backdrop-blur px-3 py-1.5 text-xs font-medium">
                  {name}
                </span>
                <Button
                  onClick={stopBroadcast}
                  variant="destructive"
                  className="rounded-full bg-red-600 hover:bg-red-500"
                >
                  <Square className="w-4 h-4 mr-1.5" />
                  Stop
                </Button>
              </div>
            </div>

            {code && (
              <div className="mt-5 rounded-xl bg-white/5 border border-white/10 px-4 py-4">
                <p className="text-xs text-white/50 text-center">Viewer code</p>
                <p className="mt-1 text-center font-mono text-3xl tracking-[0.35em] text-white">
                  {code}
                </p>
                <button
                  onClick={copyCode}
                  className="mt-3 mx-auto flex items-center gap-2 text-xs text-white/60 hover:text-white"
                >
                  <Copy className="w-3.5 h-3.5" />
                  Copy code
                </button>
                <p className="mt-3 text-center text-xs text-white/40">
                  On the phone you take with you, open this same website and enter the code — even
                  when you are not on this Wi-Fi.
                </p>
                <button
                  onClick={copyViewerLink}
                  className="mt-2 mx-auto flex items-center gap-2 text-xs text-white/60 hover:text-white"
                >
                  <Copy className="w-3.5 h-3.5" />
                  Copy viewer link
                </button>
                <p className="mt-3 text-center text-xs text-amber-300/80">
                  Keep this tab open, in the foreground and unlocked, and the phone plugged in
                  while you are away. On iPhone Safari the camera stops if the screen locks or
                  you switch apps, and torch/zoom remote control usually are not available.
                </p>
              </div>
            )}

            {(status === "waiting" || status === "connected") && (
              <Button
                onClick={() => setShowStealthSetup(true)}
                variant="outline"
                className="mt-5 w-full border-white/15 bg-white/5 text-white hover:bg-white/10 py-6"
              >
                <EyeOff className="w-4 h-4 mr-2" />
                Hide screen
              </Button>
            )}

            {recordingUrl && (
              <div className="mt-5 rounded-xl bg-white/5 border border-white/10 px-4 py-4">
                <p className="text-sm font-medium">Hidden recording ready</p>
                <p className="text-xs text-white/50 mt-1">
                  Saved on this phone only. Download it before you close this tab.
                </p>
                <div className="mt-3 flex gap-2">
                  <a
                    href={recordingUrl}
                    download={recordingName}
                    className="inline-flex items-center justify-center rounded-md bg-white text-slate-900 hover:bg-white/90 text-sm font-medium h-10 px-4"
                  >
                    <Download className="w-4 h-4 mr-2" />
                    Download
                  </a>
                  <a
                    href={recordingUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center justify-center rounded-md border border-white/15 bg-white/5 hover:bg-white/10 text-sm font-medium h-10 px-4"
                  >
                    <Play className="w-4 h-4 mr-2" />
                    Play
                  </a>
                </div>
              </div>
            )}

            {statusMeta && (
              <div
                className={`mt-5 flex items-center gap-3 rounded-xl px-4 py-3 text-sm ${
                  statusMeta.tone === "green"
                    ? "bg-green-500/10 text-green-300"
                    : statusMeta.tone === "amber"
                      ? "bg-amber-500/10 text-amber-300"
                      : statusMeta.tone === "red"
                        ? "bg-red-500/10 text-red-300"
                        : "bg-white/5 text-white/60"
                }`}
              >
                <statusMeta.icon
                  className={`w-4 h-4 ${statusMeta.spin ? "animate-spin" : ""} ${
                    statusMeta.pulse ? "animate-pulse" : ""
                  }`}
                />
                <span>{statusMeta.label}</span>
              </div>
            )}
          </div>
        )}
      </main>

      {showStealthSetup && (
        <div className="fixed inset-0 z-40 bg-black/70 backdrop-blur-sm flex items-end sm:items-center justify-center p-4">
          <div className="w-full max-w-md rounded-2xl bg-slate-900 border border-white/10 p-5 text-white">
            <h2 className="text-lg font-semibold">Hide this screen</h2>
            <p className="text-sm text-white/50 mt-1 leading-relaxed">
              The camera keeps running. Triple-tap anywhere to come back.
            </p>
            <div className="mt-4 grid grid-cols-2 gap-3">
              <button
                onClick={() => setStealthDisguise("dim")}
                className={`rounded-xl border p-4 text-left ${
                  stealthDisguise === "dim"
                    ? "border-white bg-white/10"
                    : "border-white/10 bg-white/5"
                }`}
              >
                <Moon className="w-5 h-5 mb-2" />
                <div className="font-medium">Dim</div>
                <div className="text-xs text-white/50 mt-1">Looks asleep</div>
              </button>
              <button
                onClick={() => setStealthDisguise("home")}
                className={`rounded-xl border p-4 text-left ${
                  stealthDisguise === "home"
                    ? "border-white bg-white/10"
                    : "border-white/10 bg-white/5"
                }`}
              >
                <HomeIcon className="w-5 h-5 mb-2" />
                <div className="font-medium">Home screen</div>
                <div className="text-xs text-white/50 mt-1">Looks normal</div>
              </button>
            </div>
            <label className="mt-4 flex items-center gap-3 text-sm">
              <input
                type="checkbox"
                checked={stealthRecording}
                onChange={(e) => setStealthRecording(e.target.checked)}
                className="rounded"
              />
              Record while hidden (saved on this phone)
            </label>
            <div className="mt-5 flex gap-2">
              <Button
                onClick={() => setShowStealthSetup(false)}
                variant="outline"
                className="flex-1 border-white/15 bg-white/5 text-white hover:bg-white/10"
              >
                Cancel
              </Button>
              <Button
                onClick={enterStealth}
                className="flex-1 bg-white text-slate-900 hover:bg-white/90"
              >
                Hide now
              </Button>
            </div>
          </div>
        </div>
      )}

      {stealthMode && stealthDisguise === "dim" && <StealthDimScreen onTripleTap={handleStealthTap} />}
      {stealthMode && stealthDisguise === "home" && (
        <StealthHomeScreen onTripleTap={handleStealthTap} />
      )}

      <audio ref={talkAudioRef} autoPlay playsInline className="hidden" />
    </div>
  );
}
