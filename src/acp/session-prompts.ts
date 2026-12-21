import {
  AcpSessionHandle,
  type AcpPromptContentBlock,
  type AcpSteerOptions,
  type AppError,
  type Result,
} from "@yitom/acp-client";
import type { AppConfig } from "../config/schema";
import type { PromptAudioInput } from "../domain/models";
import { formatAcpErrorWithGuidance } from "./compatibility";

import type { ManagedSession, TurnEventSink } from "./managed-session";
import type { SessionConnection } from "./session-connection";
import type { SessionManager } from "./session-manager";

export class SessionPrompts {
  constructor(
    private readonly managed: ReadonlyMap<string, ManagedSession>,
    private readonly config: AppConfig,
    private readonly connection: SessionConnection,
    private readonly openOrRestoreSession: SessionManager["openOrRestoreSession"],
  ) {}

  async sendPrompt(
    sessionId: string,
    promptText: string,
    options:
      | {
          timeoutMs?: number;
          idleTimeoutMs?: number;
          maxDurationMs?: number;
          images?: Array<{ mimeType: string; data: string }>;
          audios?: PromptAudioInput[];
          audioFallbackText?: string;
          blocks?: AcpPromptContentBlock[];
        }
      | undefined,
    sink?: TurnEventSink,
  ): Promise<Result<unknown, AppError>> {
    const openRes = await this.openOrRestoreSession(sessionId);
    if (!openRes.ok) return openRes;

    const entry = this.managed.get(sessionId);
    if (!entry?.handle) {
      return { ok: false, error: { code: "ACP_NOT_CONNECTED", message: "会话句柄不可用" } };
    }
    if (entry.compaction) {
      return { ok: false, error: { code: "INVALID_STATE", message: "正在压缩上下文，请稍后再发送。" } };
    }
    if (entry.activeTurnSink) {
      return {
        ok: false,
        error: { code: "INVALID_STATE", message: "当前会话正在生成中，请先停止或等待完成" },
      };
    }

    const resources = entry.resources;
    entry.activeTurnSink = sink ?? { onEvent() {} };
    entry.lastActivityAt = Date.now();

    let resolvedBlocks = options?.blocks;
    if (!resolvedBlocks && options?.audios && options.audios.length > 0) {
      const blocks: AcpPromptContentBlock[] = [];
      if (promptText.trim()) {
        blocks.push({ type: "text", text: promptText });
      }
      for (const img of options.images ?? []) {
        blocks.push({ type: "image", mimeType: img.mimeType, data: img.data });
      }
      for (const aud of options.audios) {
        blocks.push({ type: "audio", mimeType: aud.mimeType, data: aud.data });
      }
      resolvedBlocks = blocks;
    }

    const promptOptions = {
      idleTimeoutMs: options?.idleTimeoutMs ?? this.config.session.promptIdleTimeoutMs,
      maxDurationMs: options?.maxDurationMs ?? this.config.session.promptMaxDurationMs,
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(!resolvedBlocks && options?.images !== undefined ? { images: options.images } : {}),
      ...(resolvedBlocks !== undefined ? { blocks: resolvedBlocks } : {}),
      ...(options?.audioFallbackText ? { audioFallbackText: options.audioFallbackText } : {}),
    };

    try {
      const res = await entry.handle.prompt(resolvedBlocks ? "" : promptText, promptOptions);
      if (entry.resources !== resources) return res;
      entry.lastActivityAt = Date.now();
      if (!res.ok) {
        entry.lastError = formatAcpErrorWithGuidance(res.error);
      } else {
        entry.lastError = undefined;
      }
      return res;
    } finally {
      if (entry.resources === resources) {
        entry.activeTurnSink = null;
        this.connection.abortPendingPermissions(entry);
      }
    }
  }

  async cancelTurn(sessionId: string): Promise<Result<void, AppError>> {
    const entry = this.managed.get(sessionId);
    if (!entry?.handle) {
      return { ok: false, error: { code: "ACP_NOT_CONNECTED", message: "当前会话未连接" } };
    }
    this.connection.abortPendingPermissions(entry);
    return entry.handle.cancel();
  }

  async steerPrompt(
    sessionId: string,
    promptText: string,
    options?: AcpSteerOptions & { audios?: PromptAudioInput[]; audioFallbackText?: string },
  ): Promise<Result<unknown, AppError>> {
    const entry = this.managed.get(sessionId);
    if (!entry?.handle || !entry.client?.isConnected) {
      return { ok: false, error: { code: "ACP_NOT_CONNECTED", message: "当前会话未连接" } };
    }
    if (!entry.capabilities?.supportsNativeSteer) {
      return {
        ok: false,
        error: { code: "ACP_UNSUPPORTED", message: "当前运行时不支持原生中途插队 (steer)" },
      };
    }
    const maybeSteer = (
      entry.handle as AcpSessionHandle & {
        steer?: (text: string, opts?: AcpSteerOptions) => Promise<Result<unknown, AppError>>;
      }
    ).steer;
    if (typeof maybeSteer !== "function") {
      return {
        ok: false,
        error: { code: "ACP_UNSUPPORTED", message: "当前会话句柄不支持 steer" },
      };
    }
    entry.lastActivityAt = Date.now();
    let steerOptions: AcpSteerOptions | undefined = options;
    let steerText = promptText;
    if (options?.audios && options.audios.length > 0 && !options.blocks) {
      const blocks: AcpPromptContentBlock[] = [];
      if (promptText.trim()) blocks.push({ type: "text", text: promptText });
      for (const img of options.images ?? []) {
        blocks.push({ type: "image", mimeType: img.mimeType, data: img.data });
      }
      for (const aud of options.audios) {
        blocks.push({ type: "audio", mimeType: aud.mimeType, data: aud.data });
      }
      steerText = "";
      steerOptions = {
        blocks,
        ...(options.audioFallbackText ? { audioFallbackText: options.audioFallbackText } : {}),
      };
    }
    const res = await maybeSteer.call(entry.handle, steerText, steerOptions);
    if (!res.ok) {
      entry.lastError = formatAcpErrorWithGuidance(res.error);
    }
    return res;
  }
}
