import { randomBytes } from "node:crypto";
import { InlineKeyboard, type Api, type RawApi } from "grammy";
import type { AcpPermissionOutcome } from "@yitom/acp-client";
import type { PermissionPromptRequest } from "../acp/session-manager";
import type { AppConfig } from "../config/schema";
import type { EventBusPort, PermissionBridgePort } from "../ports/outbound";
import type { PendingPermissionDto } from "../shared/contracts";
import type { BotRepository } from "../storage/repository";
import { editRichMessageSafe, sendRichMessageSafe } from "./bot-api-10";
import { escapeBasicHtml } from "./rich-renderer";

interface PendingPermissionEntry {
  token: string;
  sessionId: string;
  chatId: number;
  threadId: number;
  messageId: number;
  options: Array<{ optionId: string; name: string }>;
  resolve: (outcome: AcpPermissionOutcome) => void;
  title: string;
  kind: string;
  preview?: string;
  createdAt: number;
}

export class PermissionUiManager implements PermissionBridgePort {
  private readonly pending = new Map<string, PendingPermissionEntry>();

  constructor(
    private readonly api: Api<RawApi>,
    private readonly config: AppConfig,
    private readonly repo: BotRepository,
    private readonly eventBus?: EventBusPort,
  ) {}

  private toDto(entry: PendingPermissionEntry): PendingPermissionDto {
    return {
      token: entry.token,
      sessionId: entry.sessionId,
      title: entry.title,
      kind: entry.kind,
      ...(entry.preview ? { preview: entry.preview } : {}),
      options: entry.options.map((o) => ({ ...o })),
      createdAt: entry.createdAt,
    };
  }

  listPendingForSession(sessionId: string): PendingPermissionDto[] {
    const out: PendingPermissionDto[] = [];
    for (const entry of this.pending.values()) {
      if (entry.sessionId === sessionId) {
        out.push(this.toDto(entry));
      }
    }
    return out;
  }

  listAllPending(): PendingPermissionDto[] {
    return [...this.pending.values()].map((e) => this.toDto(e));
  }

  resolvePermission(
    token: string,
    choice: { optionId?: string; cancel?: boolean },
  ): { ok: true; statusText: string } | { ok: false; error: string } {
    const entry = this.pending.get(token);
    if (!entry) {
      return { ok: false, error: "该审批请求已失效或已处理" };
    }
    if (choice.cancel) {
      entry.resolve({ outcome: "cancelled" });
      return { ok: true, statusText: "已拒绝本次调用" };
    }
    const selected = entry.options.find((o) => o.optionId === choice.optionId);
    if (!selected) {
      return { ok: false, error: "无效的审批选项" };
    }
    entry.resolve({ outcome: "selected", optionId: selected.optionId });
    return { ok: true, statusText: `已选择：${selected.name}` };
  }

  async promptUser(req: PermissionPromptRequest): Promise<AcpPermissionOutcome> {
    const session = this.repo.getSessionById(req.sessionId);
    if (!session) return { outcome: "cancelled" };

    const rawOptions = Array.isArray(req.params.options) ? req.params.options : [];
    const parsedOptions: Array<{ optionId: string; name: string }> = [];
    for (const item of rawOptions) {
      if (!item || typeof item !== "object") continue;
      const o = item as Record<string, unknown>;
      const optionId =
        typeof o.optionId === "string"
          ? o.optionId
          : typeof o.id === "string"
            ? o.id
            : null;
      if (!optionId) continue;
      const name = typeof o.name === "string" && o.name.trim() ? o.name.trim() : optionId;
      parsedOptions.push({ optionId, name });
    }

    if (parsedOptions.length === 0) {
      return { outcome: "cancelled" };
    }

    const token = randomBytes(6).toString("hex");
    const title = req.toolCall?.title ?? "工具调用";
    const kind = req.toolCall?.kind ?? "other";
    let preview = "";
    const toolCallObj = req.params.toolCall as Record<string, unknown> | undefined;
    if (toolCallObj?.rawInput !== undefined) {
      try {
        preview = JSON.stringify(toolCallObj.rawInput, null, 2).slice(0, 600);
      } catch {
        preview = String(toolCallObj.rawInput).slice(0, 600);
      }
    }

    const kb = new InlineKeyboard();
    parsedOptions.forEach((opt, idx) => {
      kb.text(opt.name.slice(0, 40), `perm:${token}:${idx}`);
      if (idx % 2 === 1 || idx === parsedOptions.length - 1) kb.row();
    });
    kb.text("❌ 拒绝/取消", `perm:${token}:cancel`);

    const mdLines = [
      `### 🛡️ 工具权限审批`,
      `- **工具**: \`${title.replace(/`/g, "'")}\``,
      `- **类型**: \`${kind}\``,
    ];
    if (preview) {
      mdLines.push("```json\n" + preview + "\n```");
    }

    const htmlLines = [
      `<b>🛡️ 工具权限审批</b>`,
      `• 工具: <code>${escapeBasicHtml(title)}</code>`,
      `• 类型: <code>${escapeBasicHtml(kind)}</code>`,
      preview ? `<pre>${escapeBasicHtml(preview)}</pre>` : "",
    ].filter(Boolean);

    const sent = await sendRichMessageSafe(this.api, {
      chatId: session.chatId,
      threadId: session.threadId,
      richMessage: { markdown: mdLines.join("\n") },
      fallbackHtml: htmlLines.join("\n"),
      fallbackPlain: `🛡️ 工具权限审批: ${title} (${kind})\n${preview}`,
      preferRich: this.config.telegram.preferRichMessages,
      replyMarkup: kb,
    });

    return new Promise<AcpPermissionOutcome>((resolve) => {
      let settled = false;
      const finish = (outcome: AcpPermissionOutcome, statusText: string) => {
        if (settled) return;
        settled = true;
        this.pending.delete(token);
        this.eventBus?.emit({
          type: "permission.resolved",
          token,
          sessionId: req.sessionId,
          statusText,
        });
        void editRichMessageSafe(this.api, {
          chatId: session.chatId,
          messageId: sent.message.message_id,
          richMessage: {
            markdown: `🛡️ **工具权限审批**：\`${title.replace(/`/g, "'")}\` → **${statusText}**`,
          },
          fallbackHtml: `🛡️ <b>工具权限审批</b>：<code>${escapeBasicHtml(title)}</code> → <b>${escapeBasicHtml(statusText)}</b>`,
          fallbackPlain: `🛡️ 工具权限审批：${title} → ${statusText}`,
          preferRich: this.config.telegram.preferRichMessages,
        });
        resolve(outcome);
      };

      const entry: PendingPermissionEntry = {
        token,
        sessionId: req.sessionId,
        chatId: session.chatId,
        threadId: session.threadId,
        messageId: sent.message.message_id,
        options: parsedOptions,
        resolve: (outcome) => {
          const label =
            outcome.outcome === "selected"
              ? parsedOptions.find((o) => o.optionId === outcome.optionId)?.name ?? outcome.optionId
              : "已取消";
          finish(outcome, label);
        },
        title,
        kind,
        preview: preview || undefined,
        createdAt: Date.now(),
      };
      this.pending.set(token, entry);
      this.eventBus?.emit({
        type: "permission.requested",
        payload: this.toDto(entry),
      });

      req.signal.addEventListener(
        "abort",
        () => finish({ outcome: "cancelled" }, "已中断/超时"),
        { once: true },
      );
    });
  }

  handleCallback(data: string): { handled: boolean; answerText?: string } {
    if (!data.startsWith("perm:")) return { handled: false };
    const [, token, choice] = data.split(":");
    const entry = token ? this.pending.get(token) : undefined;
    if (!entry) {
      return { handled: true, answerText: "该审批请求已失效或已处理" };
    }

    if (choice === "cancel") {
      entry.resolve({ outcome: "cancelled" });
      return { handled: true, answerText: "已拒绝本次调用" };
    }

    const idx = Number(choice);
    const selected = Number.isInteger(idx) ? entry.options[idx] : undefined;
    if (!selected) {
      return { handled: true, answerText: "无效的审批选项" };
    }
    entry.resolve({ outcome: "selected", optionId: selected.optionId });
    return { handled: true, answerText: `已选择：${selected.name}` };
  }
}
