import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AudioPromptSupportDto } from "../../../src/shared/contracts";

export type VoiceDeliveryMode = "native_audio" | "server_stt" | "browser_stt";
export type VoiceRecorderState = "idle" | "recording" | "uploading";

export interface VoiceRecorderCapabilityHint {
  audioPromptSupport?: AudioPromptSupportDto;
  sttConfigured?: boolean;
}

export function resolveVoiceDeliveryMode(
  caps?: VoiceRecorderCapabilityHint,
): VoiceDeliveryMode {
  const support = caps?.audioPromptSupport;
  if (support === "unsupported" || support === "transport-unavailable") {
    return caps?.sttConfigured ? "server_stt" : "browser_stt";
  }
  return "native_audio";
}

function pickBestRecordingMime(): { mimeType: string; ext: string } {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return { mimeType: "audio/webm", ext: "webm" };
  }
  const candidates = [
    { mimeType: "audio/ogg;codecs=opus", ext: "ogg" },
    { mimeType: "audio/webm;codecs=opus", ext: "webm" },
    { mimeType: "audio/webm", ext: "webm" },
    { mimeType: "audio/mp4", ext: "m4a" },
  ];
  for (const item of candidates) {
    if (MediaRecorder.isTypeSupported(item.mimeType)) {
      return item;
    }
  }
  return { mimeType: "", ext: "webm" };
}

interface BrowserSpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((ev: { results: ArrayLike<{ 0?: { transcript?: string }; isFinal?: boolean }> }) => void) | null;
  onerror: (() => void) | null;
  start(): void;
  stop(): void;
}

function createBrowserSpeechRecognition(): BrowserSpeechRecognitionLike | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: new () => BrowserSpeechRecognitionLike;
    webkitSpeechRecognition?: new () => BrowserSpeechRecognitionLike;
  };
  const Ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition;
  if (!Ctor) return null;
  try {
    const rec = new Ctor();
    rec.lang = typeof navigator !== "undefined" && navigator.language ? navigator.language : "zh-CN";
    rec.continuous = true;
    rec.interimResults = true;
    return rec;
  } catch {
    return null;
  }
}

export interface UseVoiceRecorderOptions {
  capabilities?: VoiceRecorderCapabilityHint;
  onRecorded: (payload: { file: File; transcript?: string }) => Promise<void>;
  onError?: (message: string) => void;
}

export interface VoiceRecorderController {
  state: VoiceRecorderState;
  mode: VoiceDeliveryMode;
  elapsedSec: number;
  liveTranscript: string;
  startRecording: () => Promise<void>;
  stopAndSend: () => Promise<void>;
  cancelRecording: () => void;
}

const MAX_RECORDING_SEC = 180;

export function useVoiceRecorder(options: UseVoiceRecorderOptions): VoiceRecorderController {
  const { capabilities, onRecorded, onError } = options;
  const mode = resolveVoiceDeliveryMode(capabilities);

  const [state, setState] = useState<VoiceRecorderState>("idle");
  const [elapsedSec, setElapsedSec] = useState(0);
  const [liveTranscript, setLiveTranscript] = useState("");

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const speechRef = useRef<BrowserSpeechRecognitionLike | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
  const cancelledRef = useRef(false);
  const transcriptRef = useRef("");
  const mimeInfoRef = useRef<{ mimeType: string; ext: string }>({ mimeType: "audio/webm", ext: "webm" });

  const onRecordedRef = useRef(onRecorded);
  onRecordedRef.current = onRecorded;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const stopResources = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (speechRef.current) {
      try {
        speechRef.current.stop();
      } catch {
        // ignore
      }
      speechRef.current = null;
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      streamRef.current = null;
    }
    recorderRef.current = null;
  }, []);

  useEffect(() => {
    return () => {
      cancelledRef.current = true;
      stopResources();
    };
  }, [stopResources]);

  const cancelRecording = useCallback(() => {
    cancelledRef.current = true;
    const rec = recorderRef.current;
    if (rec && rec.state !== "inactive") {
      try {
        rec.stop();
      } catch {
        // ignore
      }
    }
    stopResources();
    chunksRef.current = [];
    transcriptRef.current = "";
    setLiveTranscript("");
    setElapsedSec(0);
    setState("idle");
  }, [stopResources]);

  const stopAndSend = useCallback(async () => {
    const rec = recorderRef.current;
    if (!rec || rec.state === "inactive") return;
    cancelledRef.current = false;
    setState("uploading");
    try {
      rec.stop();
    } catch {
      stopResources();
      setState("idle");
    }
  }, [stopResources]);

  const startRecording = useCallback(async () => {
    if (state !== "idle") return;
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== "function" ||
      typeof MediaRecorder === "undefined"
    ) {
      onErrorRef.current?.("当前浏览器或 WebView 不支持录音，可直接在 Telegram 聊天框按住发语音。");
      return;
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      const msg =
        err instanceof Error && /denied|permission|notallowed/i.test(err.name + err.message)
          ? "未获得麦克风权限，请在系统或 Telegram 设置中允许麦克风访问。"
          : "无法启动麦克风，请检查设备权限后重试。";
      onErrorRef.current?.(msg);
      return;
    }

    const mimeInfo = pickBestRecordingMime();
    mimeInfoRef.current = mimeInfo;
    chunksRef.current = [];
    transcriptRef.current = "";
    cancelledRef.current = false;
    setLiveTranscript("");
    setElapsedSec(0);
    streamRef.current = stream;

    let recorder: MediaRecorder;
    try {
      recorder = mimeInfo.mimeType
        ? new MediaRecorder(stream, { mimeType: mimeInfo.mimeType })
        : new MediaRecorder(stream);
    } catch {
      recorder = new MediaRecorder(stream);
    }
    recorderRef.current = recorder;

    // For non-audio models without backend STT, capture live browser SpeechRecognition in parallel
    if (mode === "browser_stt") {
      const recognition = createBrowserSpeechRecognition();
      if (recognition) {
        recognition.onresult = (ev) => {
          const parts: string[] = [];
          for (let i = 0; i < ev.results.length; i += 1) {
            const t = ev.results[i]?.[0]?.transcript?.trim();
            if (t) parts.push(t);
          }
          const combined = parts.join(" ").trim();
          transcriptRef.current = combined;
          setLiveTranscript(combined);
        };
        recognition.onerror = () => {
          // Non-fatal: still upload audio file
        };
        try {
          recognition.start();
          speechRef.current = recognition;
        } catch {
          // ignore
        }
      }
    }

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        chunksRef.current.push(ev.data);
      }
    };

    recorder.onstop = () => {
      const wasCancelled = cancelledRef.current;
      const chunks = chunksRef.current;
      const finalTranscript = transcriptRef.current.trim();
      const recordedMime =
        (recorder.mimeType || mimeInfoRef.current.mimeType || "audio/webm")
          .split(";")[0]
          ?.trim() || "audio/webm";
      const ext =
        recordedMime === "audio/ogg"
          ? "ogg"
          : recordedMime === "audio/mp4"
            ? "m4a"
            : mimeInfoRef.current.ext || "webm";

      stopResources();
      chunksRef.current = [];
      transcriptRef.current = "";
      setLiveTranscript("");
      setElapsedSec(0);

      if (wasCancelled || chunks.length === 0) {
        setState("idle");
        return;
      }

      const blob = new Blob(chunks, { type: recordedMime });
      if (blob.size < 256) {
        setState("idle");
        onErrorRef.current?.("录音时间太短，请重新录制。");
        return;
      }

      const file = new File([blob], `voice-${Date.now()}.${ext}`, {
        type: recordedMime,
        lastModified: Date.now(),
      });

      setState("uploading");
      void onRecordedRef
        .current({
          file,
          ...(finalTranscript ? { transcript: finalTranscript } : {}),
        })
        .catch((err) => {
          onErrorRef.current?.(err instanceof Error ? err.message : "语音发送失败，请重试");
        })
        .finally(() => {
          setState("idle");
        });
    };

    const startedAt = Date.now();
    timerRef.current = window.setInterval(() => {
      const sec = Math.floor((Date.now() - startedAt) / 1000);
      setElapsedSec(sec);
      if (sec >= MAX_RECORDING_SEC && recorderRef.current?.state === "recording") {
        void stopAndSend();
      }
    }, 500);

    recorder.start(250);
    setState("recording");
  }, [state, mode, stopResources, stopAndSend]);

  return useMemo(
    () => ({
      state,
      mode,
      elapsedSec,
      liveTranscript,
      startRecording,
      stopAndSend,
      cancelRecording,
    }),
    [state, mode, elapsedSec, liveTranscript, startRecording, stopAndSend, cancelRecording],
  );
}
