import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SpeechToTextAdapter } from "../src/adapters/speech-to-text.adapter";
import { AppEventBus } from "../src/application/event-bus";
import { isMediaSttConfigured } from "../src/application/session-service";
import { TurnService } from "../src/application/turn-service";
import type { AgentRuntimePort, SpeechToTextPort, WorkspaceFsPort } from "../src/ports/outbound";
import { createSqliteRepository } from "../src/adapters/sqlite-repository.adapter";
import { saveWorkspaceAttachment, resolveWorkspaceAttachment } from "../src/webapp/workspace-fs";
import { resolveVoiceDeliveryMode } from "../webapp/src/hooks/use-voice-recorder";
import { encodeMonoWav16, trimAndNormalizePcm } from "../webapp/src/lib/audio-preprocess";
import type { PromptAudioInput, SessionRuntimeSnapshot } from "../src/domain/models";
import type { AudioPromptSupportDto } from "../src/shared/contracts";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tele-bot-voice-test-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("workspace audio attachment classification", () => {
  test("classifies audio MIME and extensions as kind=audio", async () => {
    const dir = makeTmpDir();
    const oggBytes = Buffer.from("OggS\x00\x02fake-opus-audio-payload-1234567890");

    const saved = await saveWorkspaceAttachment(dir, {
      fileName: "voice-note.ogg",
      mimeType: "audio/ogg",
      data: oggBytes,
    });

    expect(saved.kind).toBe("audio");
    expect(saved.mimeType).toBe("audio/ogg");

    const resolved = await resolveWorkspaceAttachment(dir, saved.id);
    expect(resolved).not.toBeNull();
    expect(resolved!.kind).toBe("audio");
    expect(resolved!.mimeType).toBe("audio/ogg");
    expect(resolved?.kind === "audio" && resolved.data.equals(oggBytes)).toBe(true);
  });

  test("classifies webm voice recording by extension when mime is generic", async () => {
    const dir = makeTmpDir();
    const saved = await saveWorkspaceAttachment(dir, {
      fileName: "voice-123.m4a",
      mimeType: "application/octet-stream",
      data: Buffer.from("fake-m4a-bytes"),
    });
    expect(saved.kind).toBe("audio");
    expect(saved.mimeType).toBe("audio/mp4");
  });
});

describe("SpeechToTextAdapter", () => {
  test("disabled config reports isConfigured=false", async () => {
    const adapter = new SpeechToTextAdapter({
      enabled: false,
      provider: "openai_compatible",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini-transcribe",
      args: [],
      timeoutMs: 10_000,
      alwaysTranscribe: false,
    });
    expect(adapter.isConfigured).toBe(false);
    const res = await adapter.transcribe({
      data: Buffer.from("audio"),
      mimeType: "audio/ogg",
      fileName: "a.ogg",
      absPath: "/tmp/a.ogg",
    });
    expect(res.ok).toBe(false);
  });

  test("openai_compatible provider posts multipart form and parses text", async () => {
    let seenAuth = "";
    let seenModel = "";
    let seenLang = "";
    let seenFileName = "";
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/v1/audio/transcriptions") {
          seenAuth = req.headers.get("authorization") ?? "";
          const form = await req.formData();
          seenModel = String(form.get("model") ?? "");
          seenLang = String(form.get("language") ?? "");
          const f = form.get("file");
          if (f instanceof File) seenFileName = f.name;
          return Response.json({ text: "帮我检查一下 CI 为什么失败" });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const adapter = new SpeechToTextAdapter({
        enabled: true,
        provider: "openai_compatible",
        baseUrl: `http://127.0.0.1:${server.port}/v1`,
        apiKey: "test-key-123",
        model: "FunAudioLLM/SenseVoiceSmall",
        language: "zh",
        args: [],
        timeoutMs: 10_000,
        alwaysTranscribe: false,
      });
      expect(adapter.isConfigured).toBe(true);
      const res = await adapter.transcribe({
        data: Buffer.from("fake-ogg-audio"),
        mimeType: "audio/ogg",
        fileName: "voice.ogg",
        absPath: "/tmp/voice.ogg",
      });
      expect(res).toEqual({ ok: true, text: "帮我检查一下 CI 为什么失败" });
      expect(seenAuth).toBe("Bearer test-key-123");
      expect(seenModel).toBe("FunAudioLLM/SenseVoiceSmall");
      expect(seenLang).toBe("zh");
      expect(seenFileName).toBe("voice.ogg");
    } finally {
      server.stop(true);
    }
  });

  test("gemini provider posts inline_data with x-goog-api-key and skips thought parts", async () => {
    let seenKey = "";
    let seenPath = "";
    let seenMime = "";
    let seenPromptText = "";
    let seenThinkingLevel = "";
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        seenPath = url.pathname;
        seenKey = req.headers.get("x-goog-api-key") ?? "";
        const body = (await req.json()) as {
          contents?: Array<{ parts?: Array<{ text?: string; inline_data?: { mime_type?: string; data?: string } }> }>;
          generationConfig?: { thinkingConfig?: { thinkingLevel?: string } };
        };
        seenPromptText = body.contents?.[0]?.parts?.[0]?.text ?? "";
        seenMime = body.contents?.[0]?.parts?.[1]?.inline_data?.mime_type ?? "";
        seenThinkingLevel = body.generationConfig?.thinkingConfig?.thinkingLevel ?? "";
        return Response.json({
          candidates: [
            {
              content: {
                parts: [
                  { text: "internal reasoning", thought: true },
                  { text: "帮我检查一下 tele_bot 的 CI 状态" },
                ],
              },
            },
          ],
        });
      },
    });

    try {
      const adapter = new SpeechToTextAdapter({
        enabled: true,
        provider: "gemini",
        baseUrl: `http://127.0.0.1:${server.port}/v1beta`,
        apiKey: "gemini-test-key",
        model: "gemini-3.5-flash",
        language: "zh",
        args: [],
        timeoutMs: 10_000,
        alwaysTranscribe: false,
      });
      expect(adapter.isConfigured).toBe(true);
      expect(adapter.alwaysTranscribe).toBe(false);
      const res = await adapter.transcribe({
        data: Buffer.from("fake-ogg-bytes"),
        mimeType: "audio/ogg; codecs=opus",
        fileName: "voice.ogg",
        contextHint: "Workspace: tele_bot\nPrevious assistant: 语音转写已配置完成",
      });
      expect(res).toEqual({ ok: true, text: "帮我检查一下 tele_bot 的 CI 状态" });
      expect(seenPath).toBe("/v1beta/models/gemini-3.5-flash:generateContent");
      expect(seenKey).toBe("gemini-test-key");
      expect(seenMime).toBe("audio/ogg");
      expect(seenThinkingLevel).toBe("MINIMAL");
      expect(seenPromptText).toContain("Workspace: tele_bot");
    } finally {
      server.stop(true);
    }
  });

  test("command provider substitutes {file} and returns stdout", async () => {
    const dir = makeTmpDir();
    const audioPath = path.join(dir, "sample.ogg");
    fs.writeFileSync(audioPath, "abc");

    const adapter = new SpeechToTextAdapter({
      enabled: true,
      provider: "command",
      baseUrl: "",
      model: "",
      command: "sh",
      args: ["-c", 'printf "转录结果:%s" "$(basename "$1")"', "_", "{file}"],
      timeoutMs: 5_000,
      alwaysTranscribe: false,
    });
    expect(adapter.isConfigured).toBe(true);
    const res = await adapter.transcribe({
      data: Buffer.from("abc"),
      mimeType: "audio/ogg",
      fileName: "sample.ogg",
      absPath: audioPath,
    });
    expect(res).toEqual({ ok: true, text: "转录结果:sample.ogg" });
  });
});

describe("TurnService audio & STT routing", () => {
  function setupTurnHarness(params: {
    audioPromptSupport: AudioPromptSupportDto;
    stt?: SpeechToTextPort;
  }) {
    const dir = makeTmpDir();
    const { repo } = createSqliteRepository(":memory:");
    const session = repo.createSessionRecord({
      channel: "web",
      externalChatId: "chat-1",
      externalThreadId: "thread-1",
      ownerPrincipalId: "user-1",
      runtimeId: "codex-native",
      workspaceRoot: dir,
      title: "Voice Test",
      approvalMode: "auto_all",
      codeMode: "off",
    });

    const sentCalls: Array<{
      prompt: string;
      audios?: PromptAudioInput[];
      audioFallbackText?: string;
    }> = [];

    const view: SessionRuntimeSnapshot = {
      record: session,
      runtimeName: "Codex",
      connectionStatus: "connected",
      isTurnRunning: false,
      meta: {
        otherOptions: [],
        modelLabel: "GPT-5",
        thinkingLabel: "medium",
        modeLabel: "default",
      },
      capabilities: {
        supportsResume: true,
        supportsLoad: true,
        supportsImages: true,
        supportsAudio:
          params.audioPromptSupport !== "unsupported" &&
          params.audioPromptSupport !== "transport-unavailable",
        audioPromptSupport: params.audioPromptSupport,
        supportsCodeMode: false,
        supportsModelSwitch: false,
        supportsThinkingSwitch: false,
        supportsModeSwitch: false,
        supportsQuota: false,
        supportsNativeSteer: false,
        supportsCompact: false,
        supportsRewind: false,
        supportsFork: false,
        supportsCodeReview: false,
        supportsThreadGoal: false,
      },
      configOptions: [],
      availableCommands: [],
      quota: null,
      contextUsage: null,
      lastActivityAt: Date.now(),
    };

    const runtime = {
      getRuntimeView: () => view,
      openOrRestoreSession: async () => ({ ok: true as const, value: view }),
      ensureInitialAutoTitle: () => undefined,
      sendPrompt: async (
        _sid: string,
        prompt: string,
        opts?: { audios?: PromptAudioInput[]; audioFallbackText?: string },
      ) => {
        sentCalls.push({
          prompt,
          audios: opts?.audios,
          audioFallbackText: opts?.audioFallbackText,
        });
        return { ok: true as const, value: { stopReason: "end_turn" } };
      },
    } as unknown as AgentRuntimePort;

    const workspace = {
      resolveSessionAttachment: (workspaceRoot: string, attId: string) =>
        resolveWorkspaceAttachment(workspaceRoot, attId),
      saveSessionAttachment: (
        workspaceRoot: string,
        opts: Parameters<typeof saveWorkspaceAttachment>[1],
      ) => saveWorkspaceAttachment(workspaceRoot, opts),
    } as unknown as WorkspaceFsPort;
    const eventBus = new AppEventBus();
    const turnService = new TurnService({
      repo,
      runtime,
      workspace,
      eventBus,
      speechToText: params.stt,
    });

    return { dir, session, repo, turnService, sentCalls };
  }

  test("sends native audio directly when model supports audio without calling STT", async () => {
    let sttCalls = 0;
    const stt: SpeechToTextPort = {
      isConfigured: true,
      alwaysTranscribe: false,
      transcribe: async () => {
        sttCalls += 1;
        return { ok: true, text: "should not run" };
      },
    };
    const { dir, session, repo, turnService, sentCalls } = setupTurnHarness({
      audioPromptSupport: "supported",
      stt,
    });

    const saved = await saveWorkspaceAttachment(dir, {
      fileName: "voice.ogg",
      mimeType: "audio/ogg",
      data: Buffer.from("native-audio-bytes"),
    });

    await turnService.executeTurn({
      sessionId: session.id,
      promptText: "",
      attachmentIds: [saved.id],
    });

    expect(sttCalls).toBe(0);
    expect(sentCalls).toHaveLength(1);
    expect(sentCalls[0]!.audios).toHaveLength(1);
    expect(sentCalls[0]!.audios![0]!.mimeType).toBe("audio/ogg");
    expect(sentCalls[0]!.audios![0]!.data).toBe(Buffer.from("native-audio-bytes").toString("base64"));

    const turns = repo.listTurnsBySession(session.id);
    expect(turns[0]!.userPrompt).toBe("🎙️ 语音消息");
  });

  test("transcribes via small-model STT once when model does not support native audio", async () => {
    let sttCalls = 0;
    const stt: SpeechToTextPort = {
      isConfigured: true,
      alwaysTranscribe: false,
      transcribe: async () => {
        sttCalls += 1;
        return { ok: true, text: "把昨天那个接口加上缓存" };
      },
    };
    const { dir, session, repo, turnService, sentCalls } = setupTurnHarness({
      audioPromptSupport: "unsupported",
      stt,
    });

    const saved = await saveWorkspaceAttachment(dir, {
      fileName: "voice.webm",
      mimeType: "audio/webm",
      data: Buffer.from("webm-audio-bytes"),
    });

    const submitRes = await turnService.submitPrompt({
      sessionId: session.id,
      promptText: "",
      attachmentIds: [saved.id],
    });
    expect(submitRes.status).toBe("started");

    // Wait for background executeTurn to finish
    for (let i = 0; i < 50 && sentCalls.length === 0; i += 1) {
      await Bun.sleep(10);
    }

    expect(sttCalls).toBe(1);
    expect(sentCalls).toHaveLength(1);
    expect(sentCalls[0]!.audios).toBeUndefined();
    expect(sentCalls[0]!.prompt).toBe("把昨天那个接口加上缓存");

    const turns = repo.listTurnsBySession(session.id);
    expect(turns[0]!.userPrompt).toBe("🎙️ 把昨天那个接口加上缓存");
  });

  test("falls back to caller audioFallbackText when STT is unconfigured", async () => {
    const { dir, session, repo, turnService, sentCalls } = setupTurnHarness({
      audioPromptSupport: "unsupported",
    });

    const saved = await saveWorkspaceAttachment(dir, {
      fileName: "voice.ogg",
      mimeType: "audio/ogg",
      data: Buffer.from("ogg-bytes"),
    });

    await turnService.executeTurn({
      sessionId: session.id,
      promptText: "",
      attachmentIds: [saved.id],
      audioFallbackText: "帮我跑一下单测",
    });

    expect(sentCalls).toHaveLength(1);
    expect(sentCalls[0]!.audios).toBeUndefined();
    expect(sentCalls[0]!.prompt).toBe("帮我跑一下单测");

    const turns = repo.listTurnsBySession(session.id);
    expect(turns[0]!.userPrompt).toBe("🎙️ 帮我跑一下单测");
  });

  test("appends helpful media.stt hint when neither native audio nor STT nor fallback text exists", async () => {
    const { dir, session, turnService, sentCalls } = setupTurnHarness({
      audioPromptSupport: "unsupported",
    });

    const saved = await saveWorkspaceAttachment(dir, {
      fileName: "voice.ogg",
      mimeType: "audio/ogg",
      data: Buffer.from("ogg-bytes"),
    });

    await turnService.executeTurn({
      sessionId: session.id,
      promptText: "",
      attachmentIds: [saved.id],
    });

    expect(sentCalls).toHaveLength(1);
    expect(sentCalls[0]!.audios).toBeUndefined();
    expect(sentCalls[0]!.prompt).toContain("media.stt");
  });
  test("transcribeSessionAudio passes workspace & recent turn contextHint to STT", async () => {
    let seenContext = "";
    const stt: SpeechToTextPort = {
      isConfigured: true,
      alwaysTranscribe: false,
      transcribe: async (input) => {
        seenContext = input.contextHint ?? "";
        return { ok: true, text: "帮我部署一下 tele_bot" };
      },
    };
    const { dir, session, repo, turnService } = setupTurnHarness({
      audioPromptSupport: "unsupported",
      stt,
    });
    repo.saveTurnRecord({
      id: "turn-prev-1",
      sessionId: session.id,
      userPrompt: "检查一下语音配置",
      thoughtText: "",
      tools: [],
      plan: [],
      answerMarkdown: "已完成语音转写配置",
      modelLabel: "GPT-5",
      thinkingLabel: "medium",
      modeLabel: "default",
      phase: "done",
      elapsedSec: 2,
    });

    const saved = await saveWorkspaceAttachment(dir, {
      fileName: "voice.wav",
      mimeType: "audio/wav",
      data: Buffer.from("RIFFfakewav"),
    });

    const res = await turnService.transcribeSessionAudio({
      sessionId: session.id,
      attachmentId: saved.id,
    });
    expect(res).toEqual({ ok: true, text: "帮我部署一下 tele_bot" });
    expect(seenContext).toContain("Previous assistant: 已完成语音转写配置");
  });
});

describe("client audio preprocessing", () => {
  test("trims leading and trailing silence and normalizes low-volume speech", () => {
    const sampleRate = 16_000;
    // 2s silence + 1s low speech (0.2 amplitude) + 2s silence = 5s total (80,000 samples)
    const pcm = new Float32Array(sampleRate * 5);
    for (let i = sampleRate * 2; i < sampleRate * 3; i += 1) {
      pcm[i] = 0.2 * Math.sin((2 * Math.PI * 440 * i) / sampleRate);
    }

    const processed = trimAndNormalizePcm(pcm, sampleRate);
    // Should be ~1.36s (1s speech + 2 * 180ms padding), much shorter than 5s
    expect(processed.length).toBeLessThan(sampleRate * 1.6);
    expect(processed.length).toBeGreaterThan(sampleRate * 1.1);

    let peak = 0;
    for (let i = 0; i < processed.length; i += 1) {
      const v = Math.abs(processed[i] ?? 0);
      if (v > peak) peak = v;
    }
    expect(peak).toBeGreaterThan(0.8);
    expect(peak).toBeLessThanOrEqual(0.86);

    const wav = encodeMonoWav16(processed, sampleRate);
    const view = new DataView(wav);
    expect(String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3))).toBe("RIFF");
    expect(view.getUint32(24, true)).toBe(sampleRate);
    expect(view.getUint32(40, true)).toBe(processed.length * 2);
  });
});

describe("isMediaSttConfigured", () => {
  test("recognizes gemini provider with apiKey and no baseUrl", () => {
    expect(
      isMediaSttConfigured({
        media: {
          stt: {
            enabled: true,
            provider: "gemini",
            apiKey: "test-key",
            model: "gemini-3.5-flash",
            args: [],
            timeoutMs: 30_000,
            alwaysTranscribe: false,
          },
        },
      }),
    ).toBe(true);
    expect(
      isMediaSttConfigured({
        media: {
          stt: {
            enabled: true,
            provider: "gemini",
            model: "gemini-3.5-flash",
            args: [],
            timeoutMs: 30_000,
            alwaysTranscribe: false,
          },
        },
      }),
    ).toBe(false);
  });
});

describe("resolveVoiceDeliveryMode", () => {
  test("selects native_audio when supported or unknown", () => {
    expect(resolveVoiceDeliveryMode({ audioPromptSupport: "supported", sttConfigured: true })).toBe("native_audio");
    expect(resolveVoiceDeliveryMode({ audioPromptSupport: "unknown", sttConfigured: false })).toBe("native_audio");
    expect(resolveVoiceDeliveryMode(undefined)).toBe("native_audio");
  });

  test("selects server_stt when unsupported and sttConfigured=true", () => {
    expect(resolveVoiceDeliveryMode({ audioPromptSupport: "unsupported", sttConfigured: true })).toBe("server_stt");
    expect(resolveVoiceDeliveryMode({ audioPromptSupport: "transport-unavailable", sttConfigured: true })).toBe("server_stt");
  });

  test("selects browser_stt when unsupported and sttConfigured=false", () => {
    expect(resolveVoiceDeliveryMode({ audioPromptSupport: "unsupported", sttConfigured: false })).toBe("browser_stt");
  });
});
