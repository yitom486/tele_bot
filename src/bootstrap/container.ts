import { join } from "node:path";
import type { Database } from "bun:sqlite";
import type { Bot } from "grammy";
import { SessionManager, type AcpClientFactory, type QuotaProbe } from "../acp/session-manager";
import { AcpRuntimeAdapter } from "../adapters/acp-runtime.adapter";
import { BunTerminalAdapter } from "../adapters/bun-terminal.adapter";
import { CliRuntimeAuthAdapter } from "../adapters/cli-runtime-auth.adapter";
import { CodemodeMcpProvider } from "../adapters/codemode-mcp.adapter";
import { DevBypassWebAuthProvider } from "../adapters/dev-bypass-web-auth.adapter";
import { FileDeliveryMcpProvider } from "../adapters/file-delivery-mcp.adapter";
import { LocalWorkspaceFsAdapter } from "../adapters/local-workspace.adapter";
import { LocalTelemetry } from "../adapters/otel-telemetry.adapter";
import { GatewayMeter } from "../adapters/otel-metrics";
import { OperationsProbe } from "../adapters/operations-probe.adapter";
import { OperationsMcpProvider } from "../adapters/operations-mcp.adapter";
import { OperationsMonitor } from "../application/operations";
import { OperationsStore } from "../storage/operations";
import { NoopChannelAdapter } from "../adapters/noop-channel.adapter";
import { PeleMermaidAdapter } from "../adapters/pele-mermaid.adapter";
import { RemoteAcpRuntimeAdapter } from "../adapters/remote-acp-runtime.adapter";
import { SpeechToTextAdapter } from "../adapters/speech-to-text.adapter";
import { createSqliteRepository } from "../adapters/sqlite-repository.adapter";
import { WebRtcRelayAdapter } from "../adapters/webrtc-relay.adapter";
import { ChannelRegistry } from "../application/channel-registry";
import { AppEventBus } from "../application/event-bus";
import { MediaExportService } from "../application/media-export-service";
import { NotificationService } from "../application/notification-service";
import { PermissionCoordinator } from "../application/permission-coordinator";
import { PermissionService } from "../application/permission-service";
import { SessionMetrics } from "../application/session-metrics";
import { SessionService } from "../application/session-service";
import { TerminalService } from "../application/terminal-service";
import { TurnService } from "../application/turn-service";
import { CompositeWebAuthService } from "../application/web-auth-service";
import { WorkspaceService } from "../application/workspace-service";
import { assertWebhookSecretPolicy } from "../config/loader";
import type { AppConfig } from "../config/schema";
import { isHttpsPublicUrl } from "../config/secret-compare";
import { MermaidRenderer } from "../media/mermaid-renderer";
import { NotificationBus } from "../notifications/event-bus";
import type {
  NotificationUseCases,
  PermissionUseCases,
  SessionMetricsUseCases,
  SessionUseCases,
  TurnUseCases,
  WorkspaceUseCases,
} from "../ports/inbound";
import type {
  AgentRuntimePort,
  RecoverableWorkerTurn,
  ChannelHttpMount,
  ChannelPluginPort,
  ChannelRegistryPort,
  EventBusPort,
  McpProviderPort,
  SessionRepositoryPort,
  WebAuthProviderPort,
  WebAuthServicePort,
  WebRtcRelayPort,
} from "../ports/outbound";
import { AppHttpServer } from "../server/app";
import type { PermissionUiManager } from "../telegram/permissions-ui";
import { createTelegramChannelPlugin } from "../telegram/plugin";
import type { PanelManager } from "../telegram/status-card";
import type { ActiveTurnRegistry } from "../telegram/stream-session";

export interface CreateAppContainerOptions {
  config: AppConfig;
  dbPath?: string;
  bot?: Bot;
  channels?: ChannelPluginPort[];
  webAuthProviders?: WebAuthProviderPort[];
  mcpProviders?: McpProviderPort[];
  acpClientFactory?: AcpClientFactory;
  quotaProbe?: QuotaProbe;
  mermaidRenderer?: MermaidRenderer | null;
  webrtcRelay?: WebRtcRelayPort;
  distDir?: string;
}

export interface AppContainer {
  config: AppConfig;
  db: Database;
  repo: SessionRepositoryPort;
  channelRegistry: ChannelRegistryPort;
  permissionCoordinator: PermissionCoordinator;
  webAuth: WebAuthServicePort;
  bot?: Bot;
  eventBus: EventBusPort;
  runtime: AgentRuntimePort;
  /** Available in `in_process` mode; undefined when delegating ACP to an external worker daemon. */
  sessionManager?: SessionManager;
  panelManager?: PanelManager;
  permissionUi?: PermissionUiManager;
  turnRegistry?: ActiveTurnRegistry;
  sessionMetrics: SessionMetricsUseCases;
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
  gracefulStop: (options?: {
    drainTimeoutMs?: number;
    flushGraceMs?: number;
  }) => Promise<{ drained: boolean; remainingTurns: number }>;
  dispose: () => Promise<void>;
}

/**
 * Hexagonal Composition Root wiring Domain/Application core, Driven Adapters, and Channel Plugins.
 */
export function createAppContainer(options: CreateAppContainerOptions): AppContainer {
  assertWebhookSecretPolicy(options.config);
  const { config } = options;
  const dbPath = options.dbPath ?? join(config.session.dataDir, "tele_bot.sqlite");
  const { db, repo, repository } = createSqliteRepository(dbPath);
  const meter = new GatewayMeter();
  const telemetry = new LocalTelemetry(db, meter, Boolean(config.operations?.principals.length));

  const eventBus = new AppEventBus();
  const channelRegistry = new ChannelRegistry([new NoopChannelAdapter()]);
  const permissionCoordinator = new PermissionCoordinator({
    repo,
    channels: channelRegistry,
    eventBus,
  });

  const renderMermaidEnabled =
    config.media.renderMermaidDiagrams ?? config.telegram.renderMermaidDiagrams;
  const mermaidTheme = config.media.mermaidTheme ?? config.telegram.mermaidTheme;
  const mermaidRenderer =
    options.mermaidRenderer !== undefined
      ? options.mermaidRenderer
      : renderMermaidEnabled
        ? new MermaidRenderer({ theme: mermaidTheme })
        : null;

  let notificationServiceRef: NotificationService | null = null;
  let mediaExportServiceRef: MediaExportService | null = null;
  const deliverWorkspaceFileToChat = async (req: {
    sessionId: string;
    relPath: string;
    caption?: string;
  }): Promise<{ ok: true } | { ok: false; error: string }> => {
    const session = repo.getSessionById(req.sessionId);
    if (!session || session.archived) {
      return { ok: false, error: "目标会话不存在或已归档" };
    }
    if (!mediaExportServiceRef) {
      return { ok: false, error: "文件导出服务尚未就绪" };
    }
    return mediaExportServiceRef.deliverWorkspaceFileToChat({
      userId: session.ownerPrincipalId,
      sessionId: req.sessionId,
      relPath: req.relPath,
      caption: req.caption,
    });
  };
  const useExternalWorker = config.runtimeHost.mode === "worker_socket";
  const mcpProviders: McpProviderPort[] = useExternalWorker
    ? []
    : [
        new CodemodeMcpProvider(config, { traceMcp: telemetry.traceMcp }),
        new FileDeliveryMcpProvider({
          config,
          supportsSession: (session) => {
            const channel = channelRegistry.get(session.channel);
            return Boolean(channel?.capabilities.supportsDocuments && channel.sendDocument);
          },
          deliverFile: (req) => deliverWorkspaceFileToChat(req),
        }),
        ...(options.mcpProviders ?? []),
        new OperationsMcpProvider(config, repository, (minutes) => {
          if (!operations) throw new Error("Operations disabled");
          return operations.diagnose(minutes);
        }),
      ];

  let sessionManager: SessionManager | undefined;
  let runtimeAdapter: AgentRuntimePort;

  if (useExternalWorker) {
    runtimeAdapter = new RemoteAcpRuntimeAdapter(config, repo, {
      onPermissionPrompt: (req) => permissionCoordinator.promptUser(req),
      onFileDeliveryRequest: (req) => deliverWorkspaceFileToChat(req),
      onAsyncAlert: (alert) => notificationServiceRef?.emitSessionAlert(alert),
      onConfigOrMetaChanged: async (sessionId) => {
        const session = repo.getSessionById(sessionId);
        if (session) {
          await channelRegistry.get(session.channel)?.refreshControlPanel?.(sessionId);
        }
        eventBus.emit({ type: "session.updated", sessionId });
      },
      onConnected: (hello) => recoverTurns(hello.activeTurns),
    });
  } else {
    sessionManager = new SessionManager(
      config,
      repository,
      {
        onPermissionPrompt: (req) => permissionCoordinator.promptUser(req),
        onAsyncAlert: (alert) => notificationServiceRef?.emitSessionAlert(alert),
        onConfigOrMetaChanged: async (sessionId) => {
          const session = repo.getSessionById(sessionId);
          if (session) {
            await channelRegistry.get(session.channel)?.refreshControlPanel?.(sessionId);
          }
          eventBus.emit({ type: "session.updated", sessionId });
        },
      },
      options.acpClientFactory,
      mcpProviders,
      options.quotaProbe,
      telemetry.traceMcp,
    );
    runtimeAdapter = new AcpRuntimeAdapter(config, sessionManager);
  }
  const workspaceAdapter = new LocalWorkspaceFsAdapter(config);
  const terminalAdapter = new BunTerminalAdapter();
  const runtimeAuthAdapter = new CliRuntimeAuthAdapter();
  const speechToTextAdapter = new SpeechToTextAdapter(config.media.stt);

  const notificationService = new NotificationService({
    config,
    repo,
    channels: channelRegistry,
  });
  notificationServiceRef = notificationService;

  const turnService = new TurnService({
    telemetry,
    repo,
    runtime: runtimeAdapter,
    channels: channelRegistry,
    eventBus,
    workspace: workspaceAdapter,
    speechToText: speechToTextAdapter,
    maxSavedTurnsPerSession: config.session.maxSavedTurnsPerSession,
  });

  const workerState = () =>
    runtimeAdapter instanceof RemoteAcpRuntimeAdapter ? runtimeAdapter.connectionState() : "embedded" as const;
  const opsStore = new OperationsStore(db);
  const operations = config.operations && (config.operations.principals.length || config.operations.readKey)
    ? new OperationsMonitor(
        config.operations,
        new OperationsProbe(() => ({
          worker: workerState(),
          draining: turnService.isDraining(),
          active: turnService.getActiveTurnCount(),
          queued: opsStore.queued(),
        })),
        opsStore,
        () => meter.reader.snapshot(),
      )
    : undefined;

  const sessionMetrics = new SessionMetrics(
    turnService,
    repo,
    workerState,
    Date.now,
    telemetry,
  );
  eventBus.on(event => sessionMetrics.observe(event));

  const sessionService = new SessionService({
    config,
    turns: turnService,
    repo,
    runtime: runtimeAdapter,
    runtimeAuth: runtimeAuthAdapter,
    workspace: workspaceAdapter,
    channels: channelRegistry,
    terminal: terminalAdapter,
    eventBus,
  });

  function recoverTurns(activeTurns: readonly RecoverableWorkerTurn[]): void {
    const recovered = turnService.recoverFromSnapshot(activeTurns);
    if (
      recovered.reattachedTurns > 0 ||
      recovered.interruptedTurns > 0 ||
      recovered.pendingSessions.length > 0
    ) {
      console.info(
        `[tele_bot] Startup durable recovery: reattachedTurns=${recovered.reattachedTurns}, interruptedTurns=${recovered.interruptedTurns}, resumingQueuedSessions=${recovered.pendingSessions.length}`,
      );
    }
  }

  const workspaceService = new WorkspaceService({
    repo,
    workspace: workspaceAdapter,
  });

  const permissionService = new PermissionService({
    repo,
    bridge: permissionCoordinator,
  });

  const mermaidAdapter = new PeleMermaidAdapter(mermaidRenderer);
  const mediaExportService = new MediaExportService({
    repo,
    mermaid: mermaidAdapter,
    channels: channelRegistry,
    workspace: workspaceAdapter,
  });
  mediaExportServiceRef = mediaExportService;

  const terminalService = new TerminalService({
    config,
    repo,
    terminal: terminalAdapter,
  });

  let httpServerRef: AppHttpServer | null = null;
  const clientPresence = {
    isPrincipalActiveInWebApp: (principalId: string) =>
      httpServerRef?.isPrincipalActiveInWebApp(principalId) ?? false,
  };

  const plugins: ChannelPluginPort[] = [];
  const telegramPlugin =
    config.telegram.enabled || Boolean(options.bot)
      ? createTelegramChannelPlugin({
          config,
          repo: repository,
          sessionManager: runtimeAdapter,
          sessionService,
          turnService,
          permissionCoordinator,
          eventBus,
          mermaidRenderer,
          clientPresence,
          bot: options.bot,
        })
      : undefined;

  if (telegramPlugin) {
    plugins.push(telegramPlugin);
  }
  for (const extraPlugin of options.channels ?? []) {
    plugins.push(extraPlugin);
  }

  const pluginWebAuthProviders: WebAuthProviderPort[] = [];
  const channelHttpMounts: ChannelHttpMount[] = [];
  for (const plugin of plugins) {
    channelRegistry.register(plugin.presenter);
    if (plugin.webAuthProvider) {
      pluginWebAuthProviders.push(plugin.webAuthProvider);
    }
    if (plugin.httpMount) {
      channelHttpMounts.push(plugin.httpMount);
    }
  }

  const webAuth = new CompositeWebAuthService(
    [
      ...(options.webAuthProviders ?? []),
      ...pluginWebAuthProviders,
      new DevBypassWebAuthProvider(config),
    ],
    "Missing authentication credentials",
  );

  const notificationBus = new NotificationBus(config, notificationService);
  const webrtcRelay: WebRtcRelayPort | undefined =
    options.webrtcRelay ?? (config.webapp.webrtc.enabled ? new WebRtcRelayAdapter(config) : undefined);

  const httpServer = new AppHttpServer({
    operations,
    sessionMetrics,
    config,
    sessionUseCases: sessionService,
    turnUseCases: turnService,
    workspaceUseCases: workspaceService,
    permissionUseCases: permissionService,
    notificationUseCases: notificationService,
    mediaExportUseCases: mediaExportService,
    terminalUseCases: terminalService,
    eventBus,
    webAuth,
    webrtcRelay,
    channelHttpMounts,
    distDir: options.distDir,
  });
  httpServerRef = httpServer;

  const startHttpOnly = (): number | undefined => {
    httpServer.start();
    operations?.start();
    return httpServer.port;
  };

  const dispose = async (): Promise<void> => {
    turnService.flushActiveTurns();
    notificationBus.stopWebhook();
    operations?.stop();
    httpServer.stop();
    mediaExportService.dispose();
    await webrtcRelay?.dispose?.().catch(() => undefined);
    runtimeAuthAdapter.disposeAll();
    terminalAdapter.disposeAll();
    eventBus.clear();
    await mermaidRenderer?.dispose().catch(() => undefined);
    await runtimeAdapter.disposeAll();
    await Promise.allSettled(mcpProviders.map((provider) => provider.disposeAll?.()));
    await telemetry.shutdown();
    db.close();
  };

  const stop = async (): Promise<void> => {
    await Promise.allSettled(plugins.map((p) => p.stop?.()));
    await dispose();
  };

  const gracefulStop = async (stopOpts?: {
    drainTimeoutMs?: number;
    flushGraceMs?: number;
  }): Promise<{ drained: boolean; remainingTurns: number }> => {
    turnService.beginDrain();

    // In external worker mode, ACP child processes keep running inside the worker daemon.
    // Flush local snapshots and hand off cleanly in <1s without cancelling active turns.
    if (runtimeAdapter.isExternalWorker) {
      const remainingTurns = turnService.getActiveTurnCount();
      turnService.flushActiveTurns();
      await stop();
      return { drained: true, remainingTurns };
    }

    const hadActive = turnService.getActiveTurnCount() > 0;
    const drained = hadActive
      ? await turnService.waitForDrain(stopOpts?.drainTimeoutMs ?? 120_000)
      : true;
    if (hadActive && drained) {
      const flushMs = stopOpts?.flushGraceMs ?? 300;
      if (flushMs > 0) {
        await new Promise((r) => setTimeout(r, flushMs));
      }
    }
    const remainingTurns = turnService.getActiveTurnCount();
    await stop();
    return { drained, remainingTurns };
  };

  const start = async (): Promise<void> => {
    if (runtimeAdapter.connect) {
      try {
        await runtimeAdapter.connect();
      } catch (err) {
        console.warn(
          "[tele_bot] Initial ACP worker connection failed (will retry in background):",
          err instanceof Error ? err.message : String(err),
        );
      }
    }
    runtimeAdapter.startHealthLoop();
    notificationBus.startWebhook();
    httpServer.start();
    operations?.start();
    await webrtcRelay?.start?.(httpServer.port ?? config.webapp.port, httpServer.getInstanceId());

    // External recovery is driven by hello, including when the worker starts after us.
    if (!useExternalWorker) recoverTurns([]);

    console.info(
      `[tele_bot] Starting bot (channels=${plugins.map((p) => p.channelId).join(",") || "web-only"}, runtimeHost=${config.runtimeHost.mode}, defaultRuntime=${config.runtimes.defaultRuntime}, enabled=${config.runtimes.enabled.join(",")}, approval=${config.session.defaultApprovalMode})`,
    );

    if (
      config.webapp.enabled &&
      isHttpsPublicUrl(config.webapp.publicUrl) &&
      !config.notifications.webhook.secret?.trim()
    ) {
      console.info(
        "[tele_bot] notifications.webhook.secret is unset; POST /webhook/notify stays disabled (401).",
      );
    }

    const totalAllowedUsers = new Set([
      ...config.telegram.allowedUserIds.map((id) => `telegram:${id}`),
      ...config.webapp.allowedPrincipals,
    ]).size;

    if (
      totalAllowedUsers > 1 &&
      (config.webapp.enableTerminal || config.session.defaultApprovalMode === "auto_all")
    ) {
      console.warn(
        "[tele_bot] Multi-user allowlist detected with workspace PTY terminal or auto_all enabled. " +
          "All allowed users share the service OS account privileges; for untrusted multi-tenant deployments, " +
          "isolate per-user OS/container sandboxes or set webapp.enableTerminal=false and session.defaultApprovalMode='ask'.",
      );
    }

    await Promise.all(plugins.map((p) => p.start?.()));
  };

  return {
    config,
    db,
    repo,
    channelRegistry,
    permissionCoordinator,
    webAuth,
    bot: telegramPlugin?.bot,
    eventBus,
    runtime: runtimeAdapter,
    sessionManager,
    panelManager: telegramPlugin?.panelManager,
    permissionUi: telegramPlugin?.permissionUi,
    turnRegistry: telegramPlugin?.turnRegistry,
    sessionMetrics,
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
    gracefulStop,
    dispose,
  };
}
