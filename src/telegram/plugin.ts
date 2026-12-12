import { Bot } from "grammy";
import { TelegramChannelAdapter } from "../adapters/telegram-channel.adapter";
import { TelegramWebAuthProvider } from "../adapters/telegram-web-auth.adapter";
import type { PermissionCoordinator } from "../application/permission-coordinator";
import type { AppConfig } from "../config/schema";
import type { MermaidRenderer } from "../media/mermaid-renderer";
import type { SessionUseCases, TurnUseCases } from "../ports/inbound";
import type {
  AgentRuntimePort,
  ChannelPluginPort,
  ClientPresencePort,
  EventBusPort,
} from "../ports/outbound";
import type { BotRepository } from "../storage/repository";
import { applyBotSettings, applyChatMenuButtonSafe } from "./bot-api-10";
import { registerBotHandlers } from "./commands/router";
import { PermissionUiManager } from "./permissions-ui";
import { PanelManager } from "./status-card";
import { ActiveTurnRegistry } from "./stream-session";

export interface TelegramChannelPlugin extends ChannelPluginPort {
  readonly bot: Bot;
  readonly panelManager: PanelManager;
  readonly permissionUi: PermissionUiManager;
  readonly turnRegistry: ActiveTurnRegistry;
}

export interface CreateTelegramChannelPluginOptions {
  config: AppConfig;
  repo: BotRepository;
  sessionManager: AgentRuntimePort;
  sessionService: SessionUseCases;
  turnService: TurnUseCases;
  permissionCoordinator: PermissionCoordinator;
  eventBus: EventBusPort;
  mermaidRenderer?: MermaidRenderer | null;
  clientPresence?: ClientPresencePort;
  bot?: Bot;
}

/**
 * Self-contained Telegram Channel Plugin wiring grammY Bot, Topic/Widget panels,
 * streaming draft delivery, permission InlineKeyboard bridge, and Mini App initData auth.
 */
export function createTelegramChannelPlugin(
  opts: CreateTelegramChannelPluginOptions,
): TelegramChannelPlugin {
  const { config, repo, sessionManager, sessionService, turnService, permissionCoordinator, eventBus } =
    opts;

  const bot = opts.bot ?? new Bot(config.telegram.botToken);
  const turnRegistry = new ActiveTurnRegistry();
  const permissionUi = new PermissionUiManager(
    bot.api,
    config,
    permissionCoordinator,
    opts.clientPresence,
  );
  const panelManager = new PanelManager(bot.api, config, repo, sessionManager);

  const presenter = new TelegramChannelAdapter({
    botApi: bot.api,
    config,
    panelManager,
    permissionUi,
    turnRegistry,
    mermaidRenderer: opts.mermaidRenderer,
    clientPresence: opts.clientPresence,
    getBotUsername: () => {
      try {
        return bot.botInfo?.username || undefined;
      } catch {
        return undefined;
      }
    },
  });

  const webAuthProvider = new TelegramWebAuthProvider(config);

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

  bot.catch((err) => {
    console.error("[tele_bot] Telegram update error:", err.error);
  });

  return {
    channelId: "telegram",
    presenter,
    webAuthProvider,
    bot,
    panelManager,
    permissionUi,
    turnRegistry,
    start: async () => {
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

      await bot.start({
        allowed_updates: [
          "message",
          "callback_query",
          "widget_query",
          "stopped_message_generation",
        ],
      });
    },
    stop: async () => {
      await bot.stop().catch(() => undefined);
    },
  };
}
