import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { Bot } from "grammy";
import { SessionManager, type AcpClientFactory } from "../acp/session-manager";
import { AcpRuntimeAdapter } from "../adapters/acp-runtime.adapter";
import { BunTerminalAdapter } from "../adapters/bun-terminal.adapter";
import { ChromeMermaidAdapter } from "../adapters/chrome-mermaid.adapter";
import { LocalWorkspaceFsAdapter } from "../adapters/local-workspace.adapter";
import { createSqliteRepository } from "../adapters/sqlite-repository.adapter";
import { TelegramChannelAdapter } from "../adapters/telegram-channel.adapter";
import { AppEventBus } from "../application/event-bus";
import { MediaExportService } from "../application/media-export-service";
import { NotificationService } from "../application/notification-service";
import { PermissionService } from "../application/permission-service";
import { SessionService } from "../application/session-service";
import { TerminalService } from "../application/terminal-service";
import { TurnService } from "../application/turn-service";
import { WorkspaceService } from "../application/workspace-service";
import { assertWebhookSecretPolicy } from "../config/loader";
import type { AppConfig } from "../config/schema";
import { NotificationBus } from "../notifications/event-bus";
import type {
  NotificationUseCases,
  PermissionUseCases,
  SessionUseCases,
  TurnUseCases,
  WorkspaceUseCases,
} from "../ports/inbound";
import type { EventBusPort, SessionRepositoryPort } from "../ports/outbound";
import { AppHttpServer } from "../server/app";
import { applyBotSettings, applyChatMenuButtonSafe } from "../telegram/bot-api-10";
import { registerBotHandlers } from "../telegram/commands/router";
import { MermaidRenderer } from "../telegram/mermaid-renderer";
import { PermissionUiManager } from "../telegram/permissions-ui";
import { PanelManager } from "../telegram/status-card";
import { ActiveTurnRegistry } from "../telegram/stream-session";

export interface CreateAppContainerOptions {
  config: AppConfig;
  dbPath?: string;
  bot?: Bot;
  acpClientFactory?: AcpClientFactory;
  mermaidRenderer?: MermaidRenderer | null;
  distDir?: string;
}

export interface AppContainer {
  config: AppConfig;
  db: Database;
  repo: SessionRepositoryPort;
  bot: Bot;
  eventBus: EventBusPort;
  sessionManager: SessionManager;
  panelManager: PanelManager;
  permissionUi: PermissionUiManager;
  turnRegistry: ActiveTurnRegistry;
  sessionService: SessionUseCases;
  turnService: TurnUseCases;
  workspaceService: WorkspaceUseCases;
  permissionService: PermissionUseCases;
  notificationService: NotificationUseCases;
  notificationBus: NotificationBus;
  httpServer: AppHttpServer;
  startHttpOnly: () => number | undefined;
  start: () => Promise<void>;
  stop: () => Promise<void>;
  dispose: () => Promise<void>;
}

/**
 * Hexagonal Composition Root wiring Domain/Application core, Driven Adapters, and Driving Adapters.
 */
export function createAppContainer(options: CreateAppContainerOptions): AppContainer {
  assertWebhookSecretPolicy(options.config);

  const { config } = options;
  const dbPath = options.dbPath ?? join(config.session.dataDir, "tele_bot.sqlite");
  const { db, repo, repository } = createSqliteRepository(dbPath);

  const bot = options.bot ?? new Bot(config.telegram.botToken);
  const eventBus = new AppEventBus();
  const permissionUi = new PermissionUiManager(bot.api, config, repository, eventBus);
  const turnRegistry = new ActiveTurnRegistry();

  const mermaidRenderer =
    options.mermaidRenderer !== undefined
      ? options.mermaidRenderer
      : config.telegram.renderMermaidDiagrams
        ? new MermaidRenderer({
            executablePath: config.telegram.chromeExecutablePath,
            theme: config.telegram.mermaidTheme,
          })
        : null;

  let panelManagerRef: PanelManager | null = null;
  let notificationServiceRef: NotificationService | null = null;

  const sessionManager = new SessionManager(
    config,
    repository,
    {
      onPermissionPrompt: (req) => permissionUi.promptUser(req),
      onAsyncAlert: (alert) => notificationServiceRef?.emitSessionAlert(alert),
      onConfigOrMetaChanged: async (sessionId) => {
        await panelManagerRef?.refreshControlPanel(sessionId);
        eventBus.emit({ type: "session.updated", sessionId });
      },
    },
    options.acpClientFactory,
  );

  const panelManager = new PanelManager(bot.api, config, repository, sessionManager);
  panelManagerRef = panelManager;

  const runtimeAdapter = new AcpRuntimeAdapter(config, sessionManager);
  const workspaceAdapter = new LocalWorkspaceFsAdapter(config);
  const terminalAdapter = new BunTerminalAdapter();
  const telegramChannel = new TelegramChannelAdapter({
    botApi: bot.api,
    config,
    repo,
    panelManager,
    turnRegistry,
    mermaidRenderer,
    getBotUsername: () => {
      try {
        return bot.botInfo?.username || undefined;
      } catch {
        return undefined;
      }
    },
  });

  const notificationService = new NotificationService({
    config,
    repo,
    channel: telegramChannel,
  });
  notificationServiceRef = notificationService;

  const sessionService = new SessionService({
    config,
    repo,
    runtime: runtimeAdapter,
    workspace: workspaceAdapter,
    channel: telegramChannel,
    terminal: terminalAdapter,
    eventBus,
  });

  const turnService = new TurnService({
    repo,
    runtime: runtimeAdapter,
    channel: telegramChannel,
    eventBus,
    workspace: workspaceAdapter,
  });

  const workspaceService = new WorkspaceService({
    repo,
    workspace: workspaceAdapter,
  });

  const permissionService = new PermissionService({
    repo,
    bridge: permissionUi,
  });

  const mermaidAdapter = new ChromeMermaidAdapter(mermaidRenderer);
  const mediaExportService = new MediaExportService({
    repo,
    mermaid: mermaidAdapter,
    channel: telegramChannel,
  });

  const terminalService = new TerminalService({
    config,
    repo,
    terminal: terminalAdapter,
  });

  const notificationBus = new NotificationBus(bot.api, config, repository);

  registerBotHandlers({
    bot,
    config,
    repo: repository,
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
    sessionUseCases: sessionService,
    turnUseCases: turnService,
    workspaceUseCases: workspaceService,
    permissionUseCases: permissionService,
    notificationUseCases: notificationService,
    mediaExportUseCases: mediaExportService,
    terminalUseCases: terminalService,
    eventBus,
    distDir: options.distDir,
  });

  bot.catch((err) => {
    console.error("[tele_bot] Telegram update error:", err.error);
  });

  const startHttpOnly = (): number | undefined => {
    httpServer.start();
    return httpServer.port;
  };

  const dispose = async (): Promise<void> => {
    notificationBus.stopWebhook();
    httpServer.stop();
    terminalAdapter.disposeAll();
    eventBus.clear();
    await mermaidRenderer?.dispose().catch(() => undefined);
    await sessionManager.disposeAll();
    db.close();
  };

  const stop = async (): Promise<void> => {
    await bot.stop().catch(() => undefined);
    await dispose();
  };

  const start = async (): Promise<void> => {
    sessionManager.startHealthLoop();
    notificationBus.startWebhook();
    httpServer.start();

    const publicWebUrl = config.webapp.enabled ? config.webapp.publicUrl.trim() : "";
    void Promise.allSettled([
      applyBotSettings(bot.api, {
        enableTopicSidebar: config.telegram.enableTopicSidebar,
      }).then((settingsRes) => {
        if (!settingsRes.ok) {
          console.warn("[tele_bot] setMySettings warning (continuing):", settingsRes.error);
        }
      }),
      bot.api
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
        .catch((err) => console.warn("[tele_bot] setMyCommands warning:", err)),
      ...(config.webapp.setMenuButton && publicWebUrl.startsWith("https://")
        ? [
            applyChatMenuButtonSafe(bot.api, {
              text: "🖥️ 工作台",
              url: publicWebUrl,
            }),
          ]
        : []),
    ]);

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
  };

  return {
    config,
    db,
    repo,
    bot,
    eventBus,
    sessionManager,
    panelManager,
    permissionUi,
    turnRegistry,
    sessionService,
    turnService,
    workspaceService,
    permissionService,
    notificationService,
    notificationBus,
    httpServer,
    startHttpOnly,
    start,
    stop,
    dispose,
  };
}
