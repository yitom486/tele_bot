/**
 * Pure client-side audio preprocessing for voice recordings:
 * 1. Trims long leading/trailing silence (keeping 180ms speech padding on both ends)
 * 2. Applies gentle peak normalization (capped at 6x gain so background noise is not blown up)
 * 3. Encodes clean 16kHz mono PCM16 WAV (~32 KB/s) supported universally across Gemini/OpenAI/Groq/iOS/Android.
 */

const TARGET_SAMPLE_RATE = 16_000;
const FRAME_MS = 20;
const PAD_MS = 180;
const SILENCE_RMS_THRESHOLD = 0.01;
const MIN_PEAK_FOR_NORMALIZE = 0.025;
const TARGET_PEAK = 0.85;
const MAX_GAIN = 6;

export function trimAndNormalizePcm(samples: Float32Array, sampleRate: number): Float32Array {
  if (samples.length === 0 || sampleRate <= 0) return samples;

  const frameSize = Math.max(1, Math.floor((sampleRate * FRAME_MS) / 1000));
  const frameCount = Math.ceil(samples.length / frameSize);
  let firstActiveFrame = -1;
  let lastActiveFrame = -1;

  for (let f = 0; f < frameCount; f += 1) {
    const start = f * frameSize;
    const end = Math.min(samples.length, start + frameSize);
    let sumSq = 0;
    for (let i = start; i < end; i += 1) {
      const s = samples[i] ?? 0;
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, end - start));
    if (rms >= SILENCE_RMS_THRESHOLD) {
      if (firstActiveFrame === -1) firstActiveFrame = f;
      lastActiveFrame = f;
    }
  }

  let sliced: Float32Array;
  if (firstActiveFrame === -1 || lastActiveFrame === -1) {
    sliced = samples;
  } else {
    const padSamples = Math.floor((sampleRate * PAD_MS) / 1000);
    const startIdx = Math.max(0, firstActiveFrame * frameSize - padSamples);
    const endIdx = Math.min(samples.length, (lastActiveFrame + 1) * frameSize + padSamples);
    // Keep at least 300ms so ultra-short utterances stay decodable
    const minSamples = Math.floor(sampleRate * 0.3);
    if (endIdx - startIdx < minSamples) {
      sliced = samples;
    } else {
      sliced = samples.subarray(startIdx, endIdx);
    }
  }

  let peak = 0;
  for (let i = 0; i < sliced.length; i += 1) {
    const abs = Math.abs(sliced[i] ?? 0);
    if (abs > peak) peak = abs;
  }

  const out = new Float32Array(sliced.length);
  const gain =
    peak >= MIN_PEAK_FOR_NORMALIZE && peak < TARGET_PEAK
      ? Math.min(MAX_GAIN, TARGET_PEAK / peak)
      : 1;
  for (let i = 0; i < sliced.length; i += 1) {
    const v = (sliced[i] ?? 0) * gain;
    out[i] = v > 1 ? 1 : v < -1 ? -1 : v;
  }
  return out;
}

export function encodeMonoWav16(samples: Float32Array, sampleRate: number): ArrayBuffer {
  const dataBytes = samples.length * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i] ?? 0));
    view.setInt16(offset, s < 0 ? Math.round(s * 32768) : Math.round(s * 32767), true);
    offset += 2;
  }
  return buf;
}

/**
 * Decodes a browser MediaRecorder blob, resamples to 16kHz mono, trims leading/trailing silence,
 * normalizes loudness, and re-encodes as clean PCM16 WAV.
 * Falls back to the raw file if WebAudio decoding is unavailable or fails.
 */
export async function preprocessRecordedAudioBlob(
  blob: Blob,
  fallbackExt: string,
  fallbackMime: string,
): Promise<File> {
  const fallbackFile = () =>
    new File([blob], `voice-${Date.now()}.${fallbackExt}`, {
      type: fallbackMime,
      lastModified: Date.now(),
    });

  if (typeof window === "undefined") return fallbackFile();
  const AudioCtx =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  const OfflineCtx =
    window.OfflineAudioContext ??
    (window as unknown as { webkitOfflineAudioContext?: typeof OfflineAudioContext })
      .webkitOfflineAudioContext;

  if (!AudioCtx || !OfflineCtx) return fallbackFile();

  let ctx: AudioContext | null = null;
  try {
    const arrayBuffer = await blob.arrayBuffer();
    ctx = new AudioCtx();
    const decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
    const targetLength = Math.max(1, Math.ceil(decoded.duration * TARGET_SAMPLE_RATE));
    const offline = new OfflineCtx(1, targetLength, TARGET_SAMPLE_RATE);
    const source = offline.createBufferSource();
    source.buffer = decoded;
    source.connect(offline.destination);
    source.start(0);
    const rendered = await offline.startRendering();
    const mono = rendered.getChannelData(0);
    const cleaned = trimAndNormalizePcm(mono, TARGET_SAMPLE_RATE);
    const wavBuffer = encodeMonoWav16(cleaned, TARGET_SAMPLE_RATE);
    return new File([wavBuffer], `voice-${Date.now()}.wav`, {
      type: "audio/wav",
      lastModified: Date.now(),
    });
  } catch {
    return fallbackFile();
  } finally {
    if (ctx) {
      void ctx.close().catch(() => undefined);
    }
  }
}
