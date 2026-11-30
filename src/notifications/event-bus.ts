import type { Api, RawApi } from "grammy";
import type { RuntimeCapabilities } from "../acp/compatibility";
import { timingSafeEqualText } from "../config/secret-compare";
import type { AppConfig } from "../config/schema";
import type { BotRepository } from "../storage/repository";
import { sendRichMessageSafe } from "../telegram/bot-api-10";
import { escapeBasicHtml } from "../telegram/rich-renderer";

export interface NotificationAlert {
  sessionId: string;
  kind: "disconnected" | "error" | "quota_warning" | "auth_required" | "external";
  message: string;
  title?: string;
  authMethods?: RuntimeCapabilities["authMethods"];
}

export class NotificationBus {
  private webhookServer: ReturnType<typeof Bun.serve> | null = null;

  constructor(
    private readonly api: Api<RawApi>,
    private readonly config: AppConfig,
    private readonly repo: BotRepository,
  ) {}

  async emitAlert(alert: NotificationAlert): Promise<void> {
    if (alert.kind === "disconnected" && !this.config.notifications.notifyOnDisconnect) return;
    if (alert.kind === "error" && !this.config.notifications.notifyOnError) return;
    if (alert.kind === "quota_warning" && !this.config.notifications.notifyOnQuotaWarning) return;

    const session = this.repo.getSessionById(alert.sessionId);
    if (!session || session.archived) return;

    this.repo.appendEventLog({
      sessionId: session.id,
      kind: `alert:${alert.kind}`,
      summary: alert.message.slice(0, 400),
    });

    const icon =
      alert.kind === "disconnected"
        ? "🔌"
        : alert.kind === "quota_warning"
          ? "⚠️"
          : alert.kind === "auth_required"
            ? "🔐"
            : alert.kind === "external"
              ? "📣"
              : "🔴";

    const heading =
      alert.title ??
      (alert.kind === "disconnected"
        ? "连接已断开"
        : alert.kind === "quota_warning"
          ? "配额预警"
          : alert.kind === "auth_required"
            ? "需要登录认证"
            : alert.kind === "external"
              ? "外部事件通知"
              : "运行时告警");

    let extra = "";
    if (alert.kind === "auth_required" && alert.authMethods?.length) {
      extra = `\n\n可用认证方式：\n${alert.authMethods.map((m) => `- \`${m.id}\` ${m.name ?? ""}`).join("\n")}\n发送 \`/auth\` 可查看引导。`;
    }

    const md = `### ${icon} ${heading}\n\n${alert.message}${extra}`;
    const html = `<b>${icon} ${escapeBasicHtml(heading)}</b>\n\n${escapeBasicHtml(alert.message)}`;

    await sendRichMessageSafe(this.api, {
      chatId: session.chatId,
      threadId: session.threadId,
      richMessage: { markdown: md },
      fallbackHtml: html,
      fallbackPlain: `${icon} ${heading}\n${alert.message}`,
      preferRich: this.config.telegram.preferRichMessages,
    }).catch(() => undefined);
  }

  startWebhook(): void {
    const wh = this.config.notifications.webhook;
    if (!wh.enabled || this.webhookServer) return;

    this.webhookServer = Bun.serve({
      hostname: wh.host,
      port: wh.port,
      fetch: async (req) => {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/health") {
          return Response.json({ ok: true, service: "tele_bot" });
        }
        if (req.method === "POST" && url.pathname === "/notify") {
          const secret = wh.secret?.trim() ?? "";
          const provided = req.headers.get("x-webhook-secret") ?? "";
          if (!secret || !timingSafeEqualText(provided, secret)) {
            return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
          }
          try {
            const body = (await req.json()) as {
              sessionId?: string;
              chatId?: number;
              threadId?: number;
              title?: string;
              message?: string;
            };
            if (!body.message) {
              return Response.json({ ok: false, error: "message is required" }, { status: 400 });
            }
            if (body.sessionId) {
              await this.emitAlert({
                sessionId: body.sessionId,
                kind: "external",
                title: body.title,
                message: body.message,
              });
              return Response.json({ ok: true });
            }
            if (typeof body.chatId === "number") {
              await sendRichMessageSafe(this.api, {
                chatId: body.chatId,
                threadId: body.threadId,
                richMessage: {
                  markdown: body.title ? `### 📣 ${body.title}\n\n${body.message}` : body.message,
                },
                fallbackHtml: body.title
                  ? `<b>📣 ${escapeBasicHtml(body.title)}</b>\n\n${escapeBasicHtml(body.message)}`
                  : escapeBasicHtml(body.message),
                fallbackPlain: body.title ? `${body.title}\n${body.message}` : body.message,
                preferRich: this.config.telegram.preferRichMessages,
              });
              return Response.json({ ok: true });
            }
            return Response.json(
              { ok: false, error: "sessionId or chatId is required" },
              { status: 400 },
            );
          } catch (err) {
            return Response.json(
              { ok: false, error: err instanceof Error ? err.message : "invalid payload" },
              { status: 400 },
            );
          }
        }
        return Response.json({ ok: false, error: "not found" }, { status: 404 });
      },
    });
  }

  stopWebhook(): void {
    if (this.webhookServer) {
      this.webhookServer.stop(true);
      this.webhookServer = null;
    }
  }
}
