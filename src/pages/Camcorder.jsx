import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import {
  ArrowLeft,
  Camera,
  Circle,
  Download,
  Flashlight,
  FlashlightOff,
  Mic,
  MicOff,
  Pause,
  Play,
  Share2,
  Square,
  SwitchCamera,
  Trash2,
} from "lucide-react";
import {
  deleteRecording,
  listRecordings,
  revokeRecordingUrls,
  saveRecording,
} from "@/lib/recordStore";
import { canRecord, pickRecorderMime, recorderExtension } from "@/lib/recording";
import { attachKeepAwake } from "@/lib/wakeLock";

const QUALITIES = {
  "480p": { width: { ideal: 854 }, height: { ideal: 480 } },
  "720p": { width: { ideal: 1280 }, height: { ideal: 720 } },
  "1080p": { width: { ideal: 1920 }, height: { ideal: 1080 } },
};

function fmtTime(ms) {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(sec).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function fmtSize(bytes) {
  if (!bytes && bytes !== 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export default function Camcorder() {
  const navigate = useNavigate();
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const recorderRef = useRef(null);
  const startedAtRef = useRef(0);
  const pausedTotalRef = useRef(0);
  const pauseStartRef = useRef(0);

  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const [facing, setFacing] = useState("environment");
  const [quality, setQuality] = useState("720p");
  const [micOn, setMicOn] = useState(true);
  const [recState, setRecState] = useState("idle"); // idle | recording | paused
  const [elapsed, setElapsed] = useState(0);
  const [torchOn, setTorchOn] = useState(false);
  const [torchSupported, setTorchSupported] = useState(false);
  const [zoom, setZoom] = useState(null); // {min,max,step,value}
  const [clips, setClips] = useState([]);
  const [saving, setSaving] = useState(false);
  const clipsRef = useRef([]);
  const mountedRef = useRef(true);
  const cameraGenRef = useRef(0);

  const recording = recState !== "idle";
  const canPause = typeof MediaRecorder !== "undefined" && "pause" in MediaRecorder.prototype;

  const refreshClips = useCallback(async () => {
    try {
      const rows = await listRecordings({
        filter: (r) => String(r.kind || "").startsWith("camcorder"),
      });
      // Revoke the previous list's object URLs before replacing it,
      // otherwise every refresh leaks a set of blob URLs.
      revokeRecordingUrls(clipsRef.current);
      clipsRef.current = rows;
      if (mountedRef.current) setClips(rows);
      else revokeRecordingUrls(rows);
    } catch {
      revokeRecordingUrls(clipsRef.current);
      clipsRef.current = [];
      if (mountedRef.current) setClips([]);
    }
  }, []);

  useEffect(() => {
    refreshClips();
  }, [refreshClips]);

  // Revoke clip object URLs on unmount.
  useEffect(
    () => () => {
      revokeRecordingUrls(clipsRef.current);
      clipsRef.current = [];
    },
    []
  );

  const stopStream = useCallback(() => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    setReady(false);
    setTorchOn(false);
    setTorchSupported(false);
    setZoom(null);
  }, []);

  const startCamera = useCallback(
    async (nextFacing = facing, nextQuality = quality) => {
      const gen = ++cameraGenRef.current;
      const stale = () => !mountedRef.current || gen !== cameraGenRef.current;
      setError("");
      if (!navigator.mediaDevices?.getUserMedia) {
        setError("Camera is not available in this browser. Open this page over HTTPS (or localhost) in Chrome/Safari.");
        return;
      }
      stopStream();
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: nextFacing, ...QUALITIES[nextQuality] },
          audio: true,
        });
        if (stale()) {
          // Left the page (or a newer start superseded this one) while
          // getUserMedia was pending: stop the returned tracks at once
          // instead of leaking a live camera.
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        stream.getAudioTracks().forEach((t) => {
          t.enabled = micOn;
        });
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play().catch(() => {});
        }
        const track = stream.getVideoTracks()[0];
        const caps = track?.getCapabilities?.() || {};
        setTorchSupported(Boolean(caps.torch));
        if (caps.zoom) {
          const settings = track.getSettings?.() || {};
          setZoom({
            min: caps.zoom.min ?? 1,
            max: caps.zoom.max ?? 1,
            step: caps.zoom.step || 0.1,
            value: settings.zoom ?? caps.zoom.min ?? 1,
          });
        } else {
          setZoom(null);
        }
        setReady(true);
      } catch (err) {
        if (stale()) return;
        if (err?.name === "NotAllowedError" || err?.name === "SecurityError") {
          setError("Camera/microphone permission was denied. Allow access in the browser site settings, then tap Start camera.");
        } else if (err?.name === "NotFoundError" || err?.name === "OverconstrainedError") {
          setError("No camera matched those settings on this device. Try the other camera or a lower quality.");
        } else {
          setError(`Could not start the camera: ${err?.message || err}`);
        }
      }
    },
    [facing, quality, micOn, stopStream]
  );

  // Start preview on mount; stop tracks on unmount. mountedRef /
  // cameraGenRef make a getUserMedia that resolves after unmount stop
  // its tracks immediately (see startCamera).
  useEffect(() => {
    mountedRef.current = true;
    startCamera("environment", "720p");
    return () => {
      mountedRef.current = false;
      cameraGenRef.current += 1;
      if (recorderRef.current && recorderRef.current.state !== "inactive") {
        try {
          recorderRef.current.stop();
        } catch {}
      }
      streamRef.current?.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Elapsed timer (excludes paused time).
  useEffect(() => {
    if (recState !== "recording") return;
    const id = setInterval(() => {
      setElapsed(Date.now() - startedAtRef.current - pausedTotalRef.current);
    }, 250);
    return () => clearInterval(id);
  }, [recState]);

  // Keep screen awake while recording.
  useEffect(() => {
    if (!recording) return;
    return attachKeepAwake();
  }, [recording]);

  const flipCamera = async () => {
    if (recording) return;
    const next = facing === "environment" ? "user" : "environment";
    setFacing(next);
    await startCamera(next, quality);
  };

  const changeQuality = async (q) => {
    if (recording) return;
    setQuality(q);
    await startCamera(facing, q);
  };

  const toggleMic = () => {
    const next = !micOn;
    setMicOn(next);
    streamRef.current?.getAudioTracks().forEach((t) => {
      t.enabled = next;
    });
  };

  const toggleTorch = async () => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return;
    try {
      await track.applyConstraints({ advanced: [{ torch: !torchOn }] });
      setTorchOn(!torchOn);
    } catch {
      toast.error("Torch is not controllable on this device/browser.");
      setTorchSupported(false);
    }
  };

  const changeZoom = async (value) => {
    const track = streamRef.current?.getVideoTracks()[0];
    setZoom((z) => (z ? { ...z, value } : z));
    if (!track) return;
    try {
      await track.applyConstraints({ advanced: [{ zoom: value }] });
    } catch {}
  };

  const startRecording = () => {
    if (!canRecord()) {
      setError("This browser does not support MediaRecorder, so video recording is unavailable here. Snapshots still work. Try Chrome on Android or Safari 14.1+ on iOS.");
      return;
    }
    const stream = streamRef.current;
    if (!stream) {
      setError("Camera is not running yet. Tap Start camera first.");
      return;
    }
    const mime = pickRecorderMime();
    let rec;
    try {
      rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    } catch (err) {
      setError(`Could not start recording: ${err?.message || err}`);
      return;
    }
    const chunks = [];
    rec.ondataavailable = (e) => {
      if (e.data && e.data.size) chunks.push(e.data);
    };
    rec.onerror = () => toast.error("Recording failed.");
    rec.onstop = async () => {
      const type = rec.mimeType || mime || "video/webm";
      const blob = new Blob(chunks, { type });
      // If Stop was pressed while paused, the still-open pause interval
      // must not count toward the clip duration.
      const openPauseMs = pauseStartRef.current
        ? Date.now() - pauseStartRef.current
        : 0;
      pauseStartRef.current = 0;
      const durationMs =
        Date.now() - startedAtRef.current - pausedTotalRef.current - openPauseMs;
      setRecState("idle");
      setElapsed(0);
      recorderRef.current = null;
      if (!blob.size) {
        toast.error("Recording was empty — nothing saved.");
        return;
      }
      setSaving(true);
      try {
        await saveRecording({
          blob,
          name: `camcorder-${stamp()}.${recorderExtension(type)}`,
          kind: "camcorder",
          mime: type,
          durationMs,
        });
        toast.success("Clip saved on this device.");
        await refreshClips();
      } catch (err) {
        toast.error(`Could not save clip: ${err?.message || err}`);
      } finally {
        setSaving(false);
      }
    };
    recorderRef.current = rec;
    startedAtRef.current = Date.now();
    pausedTotalRef.current = 0;
    pauseStartRef.current = 0;
    setElapsed(0);
    rec.start(1000);
    setRecState("recording");
  };

  const pauseRecording = () => {
    const rec = recorderRef.current;
    if (!rec || rec.state !== "recording" || !canPause) return;
    rec.pause();
    pauseStartRef.current = Date.now();
    setElapsed(pauseStartRef.current - startedAtRef.current - pausedTotalRef.current);
    setRecState("paused");
  };

  const resumeRecording = () => {
    const rec = recorderRef.current;
    if (!rec || rec.state !== "paused") return;
    if (pauseStartRef.current) {
      pausedTotalRef.current += Date.now() - pauseStartRef.current;
      pauseStartRef.current = 0;
    }
    rec.resume();
    setRecState("recording");
  };

  const stopRecording = () => {
    const rec = recorderRef.current;
    if (rec && rec.state !== "inactive") rec.stop();
  };

  const snapshot = async () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth) {
      toast.error("Camera preview is not ready yet.");
      return;
    }
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext("2d").drawImage(video, 0, 0);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.92));
    if (!blob) {
      toast.error("Snapshot failed.");
      return;
    }
    try {
      await saveRecording({
        blob,
        name: `snapshot-${stamp()}.jpg`,
        kind: "camcorder-photo",
        mime: "image/jpeg",
      });
      toast.success("Snapshot saved on this device.");
      await refreshClips();
    } catch (err) {
      toast.error(`Could not save snapshot: ${err?.message || err}`);
    }
  };

  const shareClip = async (clip) => {
    try {
      const file = new File([clip.blob], clip.name, { type: clip.mime || clip.blob.type });
      if (navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], title: clip.name });
      } else {
        toast.error("Sharing files is not supported in this browser — use Download instead.");
      }
    } catch (err) {
      if (err?.name !== "AbortError") toast.error("Share failed — use Download instead.");
    }
  };

  const removeClip = async (clip) => {
    await deleteRecording(clip.id);
    // refreshClips revokes the previous list's URLs (including this one).
    await refreshClips();
  };

  const btn =
    "inline-flex items-center justify-center gap-2 rounded-xl border border-white/15 bg-white/10 px-3 py-2 text-sm text-white disabled:opacity-40";

  return (
    <div className="min-h-screen bg-slate-950 text-white flex flex-col">
      <header className="flex items-center gap-3 px-4 py-3">
        <button onClick={() => navigate("/")} className={btn} aria-label="Back home">
          <ArrowLeft className="w-4 h-4" /> Home
        </button>
        <div>
          <h1 className="text-lg font-semibold leading-tight">Offline Camcorder</h1>
          <p className="text-xs text-white/50">Records on this device only. Works with no connection.</p>
        </div>
        {recording && (
          <div className="ml-auto flex items-center gap-2 rounded-full bg-red-600/20 border border-red-500/40 px-3 py-1">
            <span className={`w-2.5 h-2.5 rounded-full bg-red-500 ${recState === "recording" ? "animate-pulse" : ""}`} />
            <span className="text-sm font-mono">{recState === "paused" ? "PAUSED" : "REC"} {fmtTime(elapsed)}</span>
          </div>
        )}
      </header>

      <main className="flex-1 px-4 pb-10 max-w-3xl w-full mx-auto">
        <div className="relative rounded-2xl overflow-hidden bg-black border border-white/10 aspect-video">
          <video
            ref={videoRef}
            playsInline
            muted
            autoPlay
            className={`w-full h-full object-cover ${facing === "user" ? "-scale-x-100" : ""}`}
          />
          {!ready && !error && (
            <div className="absolute inset-0 flex items-center justify-center text-white/60 text-sm">
              Starting camera…
            </div>
          )}
        </div>

        {error && (
          <div className="mt-4 rounded-xl border border-red-500/40 bg-red-600/10 px-4 py-3 text-sm text-red-200">
            {error}
          </div>
        )}
        {!canRecord() && (
          <div className="mt-4 rounded-xl border border-amber-500/40 bg-amber-600/10 px-4 py-3 text-sm text-amber-200">
            This browser has no MediaRecorder — video recording is unavailable, but snapshots and the clip library still work.
          </div>
        )}

        <div className="mt-4 flex flex-wrap items-center gap-2">
          {!ready && (
            <button onClick={() => startCamera()} className={btn}>
              <Play className="w-4 h-4" /> Start camera
            </button>
          )}
          {recState === "idle" ? (
            <button
              onClick={startRecording}
              disabled={!ready || saving}
              className="inline-flex items-center gap-2 rounded-xl bg-red-600 px-4 py-2 text-sm font-medium disabled:opacity-40"
            >
              <Circle className="w-4 h-4 fill-current" /> {saving ? "Saving…" : "Record"}
            </button>
          ) : (
            <>
              {recState === "recording" && canPause && (
                <button onClick={pauseRecording} className={btn}>
                  <Pause className="w-4 h-4" /> Pause
                </button>
              )}
              {recState === "paused" && (
                <button onClick={resumeRecording} className={btn}>
                  <Play className="w-4 h-4" /> Resume
                </button>
              )}
              <button
                onClick={stopRecording}
                className="inline-flex items-center gap-2 rounded-xl bg-white text-slate-950 px-4 py-2 text-sm font-medium"
              >
                <Square className="w-4 h-4 fill-current" /> Stop &amp; save
              </button>
            </>
          )}

          <button onClick={snapshot} disabled={!ready} className={btn}>
            <Camera className="w-4 h-4" /> Snapshot
          </button>
          <button onClick={flipCamera} disabled={recording} className={btn}>
            <SwitchCamera className="w-4 h-4" /> Flip
          </button>
          <button onClick={toggleMic} className={btn} aria-label={micOn ? "Mute microphone" : "Unmute microphone"}>
            {micOn ? <Mic className="w-4 h-4" /> : <MicOff className="w-4 h-4" />}
            {micOn ? "Mic on" : "Muted"}
          </button>
          {torchSupported && (
            <button onClick={toggleTorch} className={btn}>
              {torchOn ? <FlashlightOff className="w-4 h-4" /> : <Flashlight className="w-4 h-4" />}
              Torch
            </button>
          )}
          <label className="inline-flex items-center gap-2 text-sm text-white/70">
            Quality
            <select
              value={quality}
              disabled={recording}
              onChange={(e) => changeQuality(e.target.value)}
              className="rounded-lg bg-white/10 border border-white/15 px-2 py-2 text-white disabled:opacity-40"
            >
              {Object.keys(QUALITIES).map((q) => (
                <option key={q} value={q} className="text-slate-900">
                  {q}
                </option>
              ))}
            </select>
          </label>
        </div>

        {zoom && zoom.max > zoom.min && (
          <label className="mt-3 flex items-center gap-3 text-sm text-white/70">
            Zoom
            <input
              type="range"
              min={zoom.min}
              max={zoom.max}
              step={zoom.step}
              value={zoom.value}
              onChange={(e) => changeZoom(Number(e.target.value))}
              className="flex-1"
            />
            <span className="font-mono text-xs">{Number(zoom.value).toFixed(1)}x</span>
          </label>
        )}

        <section className="mt-8">
          <h2 className="text-sm uppercase tracking-wide text-white/40 mb-2">
            Saved on this device ({clips.length})
          </h2>
          {clips.length === 0 ? (
            <p className="text-sm text-white/50">
              No clips yet. Recordings and snapshots are stored in this browser on this device and stay available offline.
            </p>
          ) : (
            <div className="space-y-3">
              {clips.map((clip) => (
                <div key={clip.id} className="rounded-xl border border-white/10 bg-white/5 p-3">
                  {String(clip.mime || "").startsWith("image/") ? (
                    <img src={clip.url} alt={clip.name} className="w-full rounded-lg max-h-64 object-contain bg-black" />
                  ) : (
                    <video src={clip.url} controls playsInline className="w-full rounded-lg max-h-64 bg-black" />
                  )}
                  <div className="mt-2 flex items-center gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm">{clip.name}</p>
                      <p className="text-[11px] text-white/40">
                        {new Date(clip.createdAt).toLocaleString()}
                        {clip.blob?.size ? ` · ${fmtSize(clip.blob.size)}` : ""}
                        {clip.durationMs ? ` · ${fmtTime(clip.durationMs)}` : ""}
                      </p>
                    </div>
                    <button onClick={() => shareClip(clip)} className={btn} aria-label="Share">
                      <Share2 className="w-4 h-4" />
                    </button>
                    <a href={clip.url} download={clip.name} className={btn} aria-label="Download">
                      <Download className="w-4 h-4" />
                    </a>
                    <button onClick={() => removeClip(clip)} className={btn} aria-label="Delete">
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </main>
    </div>
  );
}

