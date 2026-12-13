import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AudioPromptSupportDto } from "../../../src/shared/contracts";
import { preprocessRecordedAudioBlob } from "../lib/audio-preprocess";

export type VoiceDeliveryMode = "native_audio" | "server_stt" | "browser_stt";
export type VoiceRecorderState = "idle" | "recording" | "uploading" | "transcribing";
export type VoiceReleaseIntent = "transcribe" | "send" | "cancel";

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
  onRecorded: (payload: {
    file: File;
    transcript?: string;
    action: "send" | "transcribe";
  }) => Promise<void>;
  onError?: (message: string) => void;
}

export interface VoiceRecorderController {
  state: VoiceRecorderState;
  mode: VoiceDeliveryMode;
  defaultIntent: "transcribe" | "send";
  releaseIntent: VoiceReleaseIntent;
  isHandsFree: boolean;
  canTranscribeToInput: boolean;
  elapsedSec: number;
  liveTranscript: string;
  beginHold: () => Promise<void>;
  updateReleaseIntent: (intent: VoiceReleaseIntent) => void;
  endHold: (options?: { cancelledBySystem?: boolean }) => void;
  stopAndSend: () => Promise<void>;
  stopAndTranscribe: () => Promise<void>;
  cancelRecording: () => void;
}

const MAX_RECORDING_SEC = 180;
const HOLD_THRESHOLD_MS = 320;

async function acquireCrispMicrophoneStream(): Promise<MediaStream> {
  // Keep hardware noiseSuppression + echoCancellation enabled so Android/mobile mics
  // do not pick up loud 3kHz-6kHz ambient/hardware whine when autoGainControl boosts input.
  // IMPORTANT: Only fall back to `{ audio: true }` on OverconstrainedError — NEVER re-call
  // getUserMedia on NotAllowedError/AbortError, or Telegram Android pops the dialog twice!
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
      },
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (name === "OverconstrainedError" || name === "TypeError") {
      return navigator.mediaDevices.getUserMedia({ audio: true });
    }
    throw err;
  }
}

function isStreamLive(stream: MediaStream | null): stream is MediaStream {
  if (!stream) return false;
  const tracks = stream.getAudioTracks();
  return tracks.length > 0 && tracks.some((t) => t.readyState === "live");
}

function setStreamTracksEnabled(stream: MediaStream | null, enabled: boolean): void {
  if (!stream) return;
  for (const track of stream.getAudioTracks()) {
    try {
      track.enabled = enabled;
    } catch {
      // ignore
    }
  }
}

function stopStreamTracks(stream: MediaStream | null): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // ignore
    }
  }
}

// Keep a single muted MediaStream warm for the lifetime of this Mini App WebView so
// Telegram Android does not re-pop its microphone permission dialog across recordings,
// session switches, or tab switches. Always released on pagehide.
let sharedWarmMicStream: MediaStream | null = null;
let pageHideCleanupBound = false;

function bindSharedMicCleanup(): void {
  if (pageHideCleanupBound || typeof window === "undefined") return;
  pageHideCleanupBound = true;
  window.addEventListener("pagehide", () => {
    stopStreamTracks(sharedWarmMicStream);
    sharedWarmMicStream = null;
  });
}

export function useVoiceRecorder(options: UseVoiceRecorderOptions): VoiceRecorderController {
  const { capabilities, onRecorded, onError } = options;
  const mode = resolveVoiceDeliveryMode(capabilities);
  const canTranscribeToInput = Boolean(capabilities?.sttConfigured) || mode === "browser_stt";
  // ChatGPT-style dictate-first default: transcribe into composer input box so users can verify/edit
  // code terms or attach screenshots before sending. Falls back to direct send if STT is unavailable.
  const defaultIntent: "transcribe" | "send" = canTranscribeToInput ? "transcribe" : "send";

  const [state, setState] = useState<VoiceRecorderState>("idle");
  const [releaseIntent, setReleaseIntent] = useState<VoiceReleaseIntent>(defaultIntent);
  const [isHandsFree, setIsHandsFree] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [liveTranscript, setLiveTranscript] = useState("");

  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const speechRef = useRef<BrowserSpeechRecognitionLike | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
  const holdActiveRef = useRef(false);
  const handsFreeRef = useRef(false);
  const startingRef = useRef(false);
  const holdStartedAtRef = useRef(0);
  const stopActionRef = useRef<VoiceReleaseIntent>(defaultIntent);
  const releaseIntentRef = useRef<VoiceReleaseIntent>(defaultIntent);
  const defaultIntentRef = useRef<"transcribe" | "send">(defaultIntent);
  defaultIntentRef.current = defaultIntent;
  const transcriptRef = useRef("");
  const mimeInfoRef = useRef<{ mimeType: string; ext: string }>({
    mimeType: "audio/webm",
    ext: "webm",
  });

  const onRecordedRef = useRef(onRecorded);
  onRecordedRef.current = onRecorded;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const stopRecordingResources = useCallback((opts?: { releaseMic?: boolean }) => {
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
    if (opts?.releaseMic) {
      stopStreamTracks(streamRef.current);
      if (streamRef.current === sharedWarmMicStream) {
        sharedWarmMicStream = null;
      }
      streamRef.current = null;
    } else {
      // Keep the granted MediaStream warm (muted) across recordings and tab switches so
      // Telegram Android WebView does NOT re-pop the microphone permission dialog!
      setStreamTracksEnabled(streamRef.current ?? sharedWarmMicStream, false);
    }
    recorderRef.current = null;
  }, []);

  useEffect(() => {
    if (state === "idle") {
      releaseIntentRef.current = defaultIntent;
      setReleaseIntent(defaultIntent);
    }
  }, [state, defaultIntent]);

  useEffect(() => {
    bindSharedMicCleanup();
    return () => {
      holdActiveRef.current = false;
      handsFreeRef.current = false;
      stopActionRef.current = "cancel";
      // Mute on unmount (e.g. tab switch) without dropping the warm permission stream;
      // actual track.stop() runs on pagehide when the Mini App closes.
      stopRecordingResources({ releaseMic: false });
    };
  }, [stopRecordingResources]);

  const updateReleaseIntent = useCallback((intent: VoiceReleaseIntent) => {
    releaseIntentRef.current = intent;
    setReleaseIntent(intent);
  }, []);

  const finishWithAction = useCallback(
    (action: VoiceReleaseIntent) => {
      holdActiveRef.current = false;
      handsFreeRef.current = false;
      setIsHandsFree(false);
      stopActionRef.current = action;
      const rec = recorderRef.current;
      if (!rec || rec.state === "inactive") {
        stopRecordingResources();
        chunksRef.current = [];
        transcriptRef.current = "";
        setLiveTranscript("");
        setElapsedSec(0);
        setReleaseIntent(defaultIntentRef.current);
        releaseIntentRef.current = defaultIntentRef.current;
        setState("idle");
        return;
      }
      if (action === "cancel") {
        try {
          rec.stop();
        } catch {
          stopRecordingResources();
        }
        setReleaseIntent(defaultIntentRef.current);
        releaseIntentRef.current = defaultIntentRef.current;
        setState("idle");
        return;
      }
      setState(action === "transcribe" ? "transcribing" : "uploading");
      try {
        rec.stop();
      } catch {
        stopRecordingResources();
        setState("idle");
      }
    },
    [stopRecordingResources],
  );

  const cancelRecording = useCallback(() => {
    finishWithAction("cancel");
  }, [finishWithAction]);

  const stopAndSend = useCallback(async () => {
    finishWithAction("send");
  }, [finishWithAction]);

  const stopAndTranscribe = useCallback(async () => {
    finishWithAction("transcribe");
  }, [finishWithAction]);

  const beginHold = useCallback(async () => {
    // Tapping mic while already recording in hands-free mode finishes with default action (dictate to input)
    if (state === "recording" && handsFreeRef.current) {
      finishWithAction(defaultIntentRef.current);
      return;
    }
    if (state !== "idle" || startingRef.current) return;
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== "function" ||
      typeof MediaRecorder === "undefined"
    ) {
      onErrorRef.current?.("当前浏览器或 WebView 不支持录音，可直接在 Telegram 聊天框按住发语音。");
      return;
    }

    holdActiveRef.current = true;
    handsFreeRef.current = false;
    setIsHandsFree(false);
    startingRef.current = true;
    holdStartedAtRef.current = Date.now();
    releaseIntentRef.current = defaultIntentRef.current;
    stopActionRef.current = defaultIntentRef.current;
    setReleaseIntent(defaultIntentRef.current);

    let stream: MediaStream;
    let freshlyAcquired = false;
    const existing = isStreamLive(streamRef.current)
      ? streamRef.current
      : isStreamLive(sharedWarmMicStream)
        ? sharedWarmMicStream
        : null;
    if (existing) {
      stream = existing;
      streamRef.current = stream;
      setStreamTracksEnabled(stream, true);
      startingRef.current = false;
    } else {
      stopStreamTracks(streamRef.current);
      stopStreamTracks(sharedWarmMicStream);
      streamRef.current = null;
      sharedWarmMicStream = null;
      try {
        stream = await acquireCrispMicrophoneStream();
        freshlyAcquired = true;
      } catch (err) {
        holdActiveRef.current = false;
        startingRef.current = false;
        const msg =
          err instanceof Error && /denied|permission|notallowed/i.test(err.name + err.message)
            ? "未获得麦克风权限，请在弹窗中点击「允许」或检查 Telegram 麦克风权限。"
            : "无法启动麦克风，请检查设备权限后重试。";
        onErrorRef.current?.(msg);
        return;
      }
      startingRef.current = false;
      streamRef.current = stream;
      sharedWarmMicStream = stream;
    }

    // If Telegram Android permission dialog popped up and fired pointercancel while awaiting
    // getUserMedia, once the user taps "允许" we smoothly enter hands-free recording right away
    // instead of aborting with a red banner — so first-tap dictation feels completely seamless!
    if (!holdActiveRef.current && !handsFreeRef.current) {
      if (freshlyAcquired) {
        handsFreeRef.current = true;
        setIsHandsFree(true);
      } else {
        setStreamTracksEnabled(stream, false);
        return;
      }
    }

    const mimeInfo = pickBestRecordingMime();
    mimeInfoRef.current = mimeInfo;
    chunksRef.current = [];
    transcriptRef.current = "";
    setLiveTranscript("");
    setElapsedSec(0);
    streamRef.current = stream;

    let recorder: MediaRecorder;
    try {
      const recOpts: MediaRecorderOptions = { audioBitsPerSecond: 128_000 };
      if (mimeInfo.mimeType) recOpts.mimeType = mimeInfo.mimeType;
      recorder = new MediaRecorder(stream, recOpts);
    } catch {
      try {
        recorder = mimeInfo.mimeType
          ? new MediaRecorder(stream, { mimeType: mimeInfo.mimeType })
          : new MediaRecorder(stream);
      } catch {
        recorder = new MediaRecorder(stream);
      }
    }
    recorderRef.current = recorder;

    // Capture live browser SpeechRecognition when backend STT is unavailable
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
          // Non-fatal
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
      const action = stopActionRef.current;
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

      stopRecordingResources();
      chunksRef.current = [];
      transcriptRef.current = "";
      setLiveTranscript("");
      setElapsedSec(0);
      setIsHandsFree(false);
      handsFreeRef.current = false;
      setReleaseIntent(defaultIntentRef.current);
      releaseIntentRef.current = defaultIntentRef.current;

      if (action === "cancel" || chunks.length === 0) {
        setState("idle");
        return;
      }

      const blob = new Blob(chunks, { type: recordedMime });
      if (blob.size < 256) {
        setState("idle");
        onErrorRef.current?.("录音时间太短，请重新录制。");
        return;
      }

      setState(action === "transcribe" ? "transcribing" : "uploading");
      void (async () => {
        try {
          const file = await preprocessRecordedAudioBlob(blob, ext, recordedMime);
          await onRecordedRef.current({
            file,
            ...(finalTranscript ? { transcript: finalTranscript } : {}),
            action,
          });
        } catch (err) {
          onErrorRef.current?.(err instanceof Error ? err.message : "语音处理失败，请重试");
        } finally {
          setState("idle");
        }
      })();
    };

    const startedAt = Date.now();
    holdStartedAtRef.current = startedAt;
    timerRef.current = window.setInterval(() => {
      const sec = Math.floor((Date.now() - startedAt) / 1000);
      setElapsedSec(sec);
      if (sec >= MAX_RECORDING_SEC && recorderRef.current?.state === "recording") {
        finishWithAction(defaultIntentRef.current);
      }
    }, 250);

    recorder.start(200);
    setState("recording");
  }, [state, mode, stopRecordingResources, finishWithAction]);

  const endHold = useCallback(
    (endOpts?: { cancelledBySystem?: boolean }) => {
      const wasHolding = holdActiveRef.current;
      holdActiveRef.current = false;

      if (endOpts?.cancelledBySystem) {
        handsFreeRef.current = false;
        setIsHandsFree(false);
        finishWithAction("cancel");
        return;
      }

      // If already in hands-free mode, ignore stray pointerup from the second tap that stopped recording
      if (!wasHolding) return;

      const heldMs = Date.now() - holdStartedAtRef.current;
      // Quick tap (< 320ms) without sliding away locks into ChatGPT-style hands-free recording mode
      // so users can speak long requirements without holding the screen down.
      if (
        (startingRef.current || heldMs < HOLD_THRESHOLD_MS) &&
        releaseIntentRef.current === defaultIntentRef.current
      ) {
        handsFreeRef.current = true;
        setIsHandsFree(true);
        return;
      }

      finishWithAction(releaseIntentRef.current);
    },
    [finishWithAction],
  );

  return useMemo(
    () => ({
      state,
      mode,
      defaultIntent,
      releaseIntent,
      isHandsFree,
      canTranscribeToInput,
      elapsedSec,
      liveTranscript,
      beginHold,
      updateReleaseIntent,
      endHold,
      stopAndSend,
      stopAndTranscribe,
      cancelRecording,
    }),
    [
      state,
      mode,
      defaultIntent,
      releaseIntent,
      isHandsFree,
      canTranscribeToInput,
      elapsedSec,
      liveTranscript,
      beginHold,
      updateReleaseIntent,
      endHold,
      stopAndSend,
      stopAndTranscribe,
      cancelRecording,
    ],
  );
}
