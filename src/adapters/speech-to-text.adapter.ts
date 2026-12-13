import { randomBytes } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import type { MediaSttConfig } from "../config/schema";
import type { SpeechToTextPort } from "../ports/outbound";
import { acpClientEnvWithGatewaySecretsRemoved } from "../shared/gateway-env";

function inferAudioExt(mimeType: string, fileName: string): string {
  const fromName = extname(fileName).toLowerCase();
  if (fromName && /^\.[a-z0-9]{2,5}$/.test(fromName)) return fromName;
  const clean = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  const map: Record<string, string> = {
    "audio/ogg": ".ogg",
    "audio/opus": ".ogg",
    "audio/webm": ".webm",
    "audio/mpeg": ".mp3",
    "audio/mp3": ".mp3",
    "audio/mp4": ".m4a",
    "audio/m4a": ".m4a",
    "audio/x-m4a": ".m4a",
    "audio/wav": ".wav",
    "audio/x-wav": ".wav",
    "audio/flac": ".flac",
    "audio/aac": ".aac",
  };
  return map[clean] ?? ".ogg";
}

const DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash";
const GEMINI_EMPTY_SENTINEL = "[[EMPTY_AUDIO]]";

function normalizeTranscriptionEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (/\/audio\/transcriptions$/i.test(trimmed)) return trimmed;
  return `${trimmed}/audio/transcriptions`;
}

function normalizeGeminiEndpoint(baseUrl: string | undefined, model: string): string {
  const trimmed = (baseUrl?.trim() || DEFAULT_GEMINI_BASE_URL).replace(/\/+$/, "");
  if (/:generateContent$/i.test(trimmed)) return trimmed;
  const cleanModel = model.replace(/^models\//i, "");
  return `${trimmed}/models/${encodeURIComponent(cleanModel)}:generateContent`;
}

export interface SpeechToTextAdapterDeps {
  fetchImpl?: typeof fetch;
}

/**
 * Driven adapter for configurable small-model Speech-to-Text (WeChat-style fallback for
 * text-only / non-audio ACP models such as Codex, Claude, or OpenCode).
 *
 * Supports:
 * - `openai_compatible`: any OpenAI `/v1/audio/transcriptions` server (OpenAI gpt-4o-mini-transcribe,
 *   Groq whisper-large-v3-turbo, SiliconFlow SenseVoiceSmall, local whisper.cpp / faster-whisper server)
 * - `gemini`: Google Gemini Flash-Lite (`generativelanguage.googleapis.com` `generateContent` with inline audio)
 * - `command`: local CLI binary (e.g. `whisper-cli`, `faster-whisper`, `mlx_whisper`)
 */
export class SpeechToTextAdapter implements SpeechToTextPort {
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly config: MediaSttConfig,
    deps: SpeechToTextAdapterDeps = {},
  ) {
    this.fetchImpl = deps.fetchImpl ?? fetch;
  }

  get isConfigured(): boolean {
    if (!this.config.enabled) return false;
    if (this.config.provider === "command") {
      return Boolean(this.config.command?.trim());
    }
    if (this.config.provider === "gemini") {
      return Boolean(this.config.apiKey?.trim());
    }
    return Boolean(this.config.baseUrl?.trim());
  }

  get alwaysTranscribe(): boolean {
    return Boolean(this.config.alwaysTranscribe);
  }

  async transcribe(input: {
    data: Buffer;
    mimeType: string;
    fileName: string;
    absPath?: string;
    contextHint?: string;
  }): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
    if (!this.isConfigured) {
      return { ok: false, error: "未配置语音转文字小模型 (media.stt)" };
    }
    if (input.data.byteLength === 0) {
      return { ok: false, error: "语音文件为空" };
    }

    if (this.config.provider === "command") {
      return this.transcribeViaCommand(input);
    }
    if (this.config.provider === "gemini") {
      return this.transcribeViaGemini(input);
    }
    return this.transcribeViaOpenAiCompatible(input);
  }

  private async transcribeViaGemini(input: {
    data: Buffer;
    mimeType: string;
    fileName: string;
    contextHint?: string;
  }): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
    const apiKey = this.config.apiKey?.trim();
    if (!apiKey) {
      return { ok: false, error: "media.stt.apiKey 未配置" };
    }

    const configuredModel = this.config.model?.trim();
    const model =
      !configuredModel || configuredModel === "whisper-1"
        ? DEFAULT_GEMINI_MODEL
        : configuredModel;
    const endpoint = normalizeGeminiEndpoint(this.config.baseUrl, model);
    const cleanMime = input.mimeType.split(";")[0]?.trim().toLowerCase() || "audio/ogg";
    const langHint = this.config.language?.trim()
      ? ` Primary language hint: ${this.config.language.trim()} (keep mixed English/technical terms intact).`
      : "";
    const trimmedContext = input.contextHint?.trim().slice(0, 400);
    const contextBlock = trimmedContext
      ? `\nRecent conversation context (use ONLY to disambiguate homophones, project names, and technical terms — NEVER invent words not actually spoken in the audio):\n${trimmedContext}`
      : "";
    const instruction =
      `Transcribe the user's speech in this audio verbatim into clean text with proper punctuation.` +
      `${langHint} Preserve code identifiers, file paths, CLI commands, and English technical terms accurately.` +
      ` Output ONLY the transcription text — do NOT answer, explain, translate, or add quotes/prefixes.` +
      ` If there is no intelligible speech, output exactly ${GEMINI_EMPTY_SENTINEL}.` +
      contextBlock;

    const generationConfig: Record<string, unknown> = { temperature: 0 };
    if (/^gemini-[34]/i.test(model.replace(/^models\//i, ""))) {
      generationConfig.thinkingConfig = { thinkingLevel: "MINIMAL" };
    }

    try {
      const resp = await this.fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify({
          contents: [
            {
              role: "user",
              parts: [
                { text: instruction },
                {
                  inline_data: {
                    mime_type: cleanMime,
                    data: input.data.toString("base64"),
                  },
                },
              ],
            },
          ],
          generationConfig,
        }),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
      const rawText = await resp.text();
      if (!resp.ok) {
        return {
          ok: false,
          error: `Gemini 语音转写返回 HTTP ${resp.status}: ${rawText.slice(0, 200)}`,
        };
      }

      const parsed = JSON.parse(rawText) as {
        candidates?: Array<{
          content?: {
            parts?: Array<{ text?: unknown; thought?: unknown }>;
          };
        }>;
      };
      const parts = parsed.candidates?.[0]?.content?.parts ?? [];
      const transcript = parts
        .filter((p) => p && p.thought !== true && typeof p.text === "string")
        .map((p) => String(p.text))
        .join("")
        .trim();

      if (!transcript || transcript === GEMINI_EMPTY_SENTINEL) {
        return { ok: false, error: "语音转写结果为空（未识别到人声）" };
      }
      return { ok: true, text: transcript };
    } catch (err) {
      return {
        ok: false,
        error: `Gemini 语音转写请求失败: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private async transcribeViaOpenAiCompatible(input: {
    data: Buffer;
    mimeType: string;
    fileName: string;
    contextHint?: string;
  }): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
    const baseUrl = this.config.baseUrl?.trim();
    if (!baseUrl) {
      return { ok: false, error: "media.stt.baseUrl 未配置" };
    }

    const endpoint = normalizeTranscriptionEndpoint(baseUrl);
    const cleanMime = input.mimeType.split(";")[0]?.trim() || "audio/ogg";
    const ext = inferAudioExt(cleanMime, input.fileName);
    const uploadName = input.fileName.includes(".") ? input.fileName : `voice${ext}`;

    const form = new FormData();
    const bytes = new Uint8Array(input.data);
    form.append("file", new Blob([bytes], { type: cleanMime }), uploadName);
    form.append("model", this.config.model || "whisper-1");
    if (this.config.language?.trim()) {
      form.append("language", this.config.language.trim());
    }
    if (input.contextHint?.trim()) {
      form.append("prompt", input.contextHint.trim().slice(0, 220));
    }
    form.append("response_format", "json");

    const headers: Record<string, string> = {};
    if (this.config.apiKey?.trim()) {
      headers.authorization = `Bearer ${this.config.apiKey.trim()}`;
    }

    try {
      const resp = await this.fetchImpl(endpoint, {
        method: "POST",
        headers,
        body: form,
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });
      const rawText = await resp.text();
      if (!resp.ok) {
        return {
          ok: false,
          error: `语音转写接口返回 HTTP ${resp.status}: ${rawText.slice(0, 200)}`,
        };
      }

      let transcript = rawText.trim();
      try {
        const parsed = JSON.parse(rawText) as { text?: unknown };
        if (typeof parsed.text === "string") {
          transcript = parsed.text.trim();
        }
      } catch {
        // Plain text response fallback
      }

      if (!transcript) {
        return { ok: false, error: "语音转写结果为空（未识别到人声）" };
      }
      return { ok: true, text: transcript };
    } catch (err) {
      return {
        ok: false,
        error: `语音转写请求失败: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private async transcribeViaCommand(input: {
    data: Buffer;
    mimeType: string;
    fileName: string;
    absPath?: string;
  }): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
    const command = this.config.command?.trim();
    if (!command) {
      return { ok: false, error: "media.stt.command 未配置" };
    }

    let filePath = input.absPath;
    let tempFile: string | null = null;
    if (!filePath) {
      const ext = inferAudioExt(input.mimeType, input.fileName);
      tempFile = join(tmpdir(), `tele-bot-stt-${randomBytes(6).toString("hex")}${ext}`);
      await writeFile(tempFile, input.data);
      filePath = tempFile;
    }

    const args = this.config.args.map((arg) => arg.replaceAll("{file}", filePath!));
    if (!this.config.args.some((arg) => arg.includes("{file}"))) {
      args.push(filePath);
    }

    try {
      const proc = Bun.spawn([command, ...args], {
        stdout: "pipe",
        stderr: "pipe",
        env: acpClientEnvWithGatewaySecretsRemoved(undefined, process.env),
      });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          proc.kill();
        } catch {
          // ignore
        }
      }, this.config.timeoutMs);
      timer.unref?.();

      try {
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        if (timedOut) {
          return { ok: false, error: `本地语音转写超时 (${this.config.timeoutMs}ms)` };
        }
        if (exitCode !== 0) {
          return {
            ok: false,
            error: `本地语音转写退出 (${exitCode}): ${(stderr || stdout).trim().slice(0, 200)}`,
          };
        }
        const transcript = stdout.trim();
        if (!transcript) {
          return { ok: false, error: "本地语音转写结果为空" };
        }
        return { ok: true, text: transcript };
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      return {
        ok: false,
        error: `启动本地语音转写失败 (${command}): ${err instanceof Error ? err.message : String(err)}`,
      };
    } finally {
      if (tempFile) {
        await unlink(tempFile).catch(() => undefined);
      }
    }
  }
}
