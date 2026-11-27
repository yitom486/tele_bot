import { join } from "node:path";
import { Bot } from "grammy";
import { SessionManager } from "./acp/session-manager";
import { AppEventBus } from "./application/event-bus";
import { SessionService } from "./application/session-service";
import { TurnService } from "./application/turn-service";
import { loadConfig } from "./config/loader";
import { NotificationBus } from "./notifications/event-bus";
import { AppHttpServer } from "./server/app";
import { openBotDatabase } from "./storage/db";
import { BotRepository } from "./storage/repository";
import { applyBotSettings, applyChatMenuButtonSafe } from "./telegram/bot-api-10";
import { registerBotHandlers } from "./telegram/commands/router";
import { MermaidRenderer } from "./telegram/mermaid-renderer";
import { PermissionUiManager } from "./telegram/permissions-ui";
import { PanelManager } from "./telegram/status-card";
import { ActiveTurnRegistry } from "./telegram/stream-session";

async function main(): Promise<void> {
  const config = loadConfig();
  const dbPath = join(config.session.dataDir, "tele_bot.sqlite");
  const db = openBotDatabase(dbPath);
  const repo = new BotRepository(db);

  const bot = new Bot(config.telegram.botToken);
  const eventBus = new AppEventBus();
  const notificationBus = new NotificationBus(bot.api, config, repo);
  const permissionUi = new PermissionUiManager(bot.api, config, repo);
  const turnRegistry = new ActiveTurnRegistry();
  const mermaidRenderer = config.telegram.renderMermaidDiagrams
    ? new MermaidRenderer({
        executablePath: config.telegram.chromeExecutablePath,
        theme: config.telegram.mermaidTheme,
      })
    : null;

  let panelManagerRef: PanelManager | null = null;
  const sessionManager = new SessionManager(config, repo, {
    onPermissionPrompt: (req) => permissionUi.promptUser(req),
    onAsyncAlert: (alert) => notificationBus.emitAlert(alert),
    onConfigOrMetaChanged: async (sessionId) => {
      await panelManagerRef?.refreshControlPanel(sessionId);
      eventBus.emit({ type: "session.updated", sessionId });
    },
  });

  const panelManager = new PanelManager(bot.api, config, repo, sessionManager);
  panelManagerRef = panelManager;

  const sessionService = new SessionService({
    botApi: bot.api,
    config,
    repo,
    sessionManager,
    panelManager,
    eventBus,
    getBotUsername: () => {
      try {
        return bot.botInfo?.username || undefined;
      } catch {
        return undefined;
      }
    },
  });

  const turnService = new TurnService({
    botApi: bot.api,
    config,
    repo,
    sessionManager,
    panelManager,
    turnRegistry,
    mermaidRenderer,
    eventBus,
  });

  registerBotHandlers({
    bot,
    config,
    repo,
    sessionManager,
    sessionService,
    turnService,
    panelManager,
    permissionUi,
    turnRegistry,
    eventBus,
  });

  const httpServer = new AppHttpServer({
    config,
    repo,
    sessionService,
    turnService,
    eventBus,
    notificationBus,
    botApi: bot.api,
  });

  bot.catch((err) => {
    console.error("[tele_bot] Telegram update error:", err.error);
  });

  const settingsRes = await applyBotSettings(bot.api, {
    enableTopicSidebar: config.telegram.enableTopicSidebar,
  });
  if (!settingsRes.ok) {
    console.warn("[tele_bot] setMySettings warning (continuing):", settingsRes.error);
  }

  await bot.api
    .setMyCommands([
      { command: "new", description: "新建隔离 Agent 会话话题" },
      { command: "panel", description: "弹出或刷新交互式控制面板" },
      { command: "status", description: "查看当前模型/思考/工作区/配额详情" },
      { command: "model", description: "一屏切换模型、思考等级与模式" },
      { command: "config", description: "修改动态配置与显示开关" },
      { command: "rename", description: "重命名当前会话与侧边栏话题" },
      { command: "approval", description: "切换工具权限审批策略" },
      { command: "quota", description: "查询当前运行时配额" },
      { command: "cmds", description: "查看当前 Agent 原生斜杠命令" },
      { command: "sessions", description: "查看与切换活跃会话列表" },
      { command: "stop", description: "中断当前正在生成的回复" },
      { command: "auth", description: "查看或触发运行时登录认证" },
      { command: "archive", description: "关闭并归档当前会话话题" },
    ])
    .catch((err) => console.warn("[tele_bot] setMyCommands warning:", err));

  sessionManager.startHealthLoop();
  notificationBus.startWebhook();
  httpServer.start();

  const publicWebUrl = config.webapp.enabled ? config.webapp.publicUrl.trim() : "";
  if (config.webapp.setMenuButton && publicWebUrl.startsWith("https://")) {
    await applyChatMenuButtonSafe(bot.api, {
      text: "🖥️ 工作台",
      url: publicWebUrl,
    });
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.info(`[tele_bot] Received ${signal}, shutting down cleanly...`);
    await bot.stop().catch(() => undefined);
    notificationBus.stopWebhook();
    httpServer.stop();
    eventBus.clear();
    await mermaidRenderer?.dispose().catch(() => undefined);
    await sessionManager.disposeAll();
    db.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  console.info(
    `[tele_bot] Starting bot (defaultRuntime=${config.runtimes.defaultRuntime}, enabled=${config.runtimes.enabled.join(",")}, approval=${config.session.defaultApprovalMode})`,
  );

  await bot.start({
    allowed_updates: [
      "message",
      "callback_query",
      "widget_query",
      "stopped_message_generation",
    ],
  });
}

main().catch((err) => {
  console.error("[tele_bot] Fatal error:", err);
  process.exit(1);
});
