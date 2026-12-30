import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  isPathInsideRoot,
  realpathExistingDirectory,
  resolveValidAllowedRoots,
  safeRealpath,
} from "./fs-paths";
import { AppConfigSchema, type AppConfig } from "./schema";

/** Expand `${VAR}` or `${VAR:-default}` references from env. */
export function interpolateEnvPlaceholders(
  input: unknown,
  env: Record<string, string | undefined> = process.env,
): unknown {
  if (typeof input === "string") {
    return input.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_match, key: string, fallback?: string) => {
      const val = env[key];
      if (val !== undefined && val !== "") return val;
      return fallback ?? "";
    });
  }
  if (Array.isArray(input)) {
    return input.map((item) => interpolateEnvPlaceholders(item, env));
  }
  if (input && typeof input === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      out[k] = interpolateEnvPlaceholders(v, env);
    }
    return out;
  }
  return input;
}

export function expandHomePath(p: string): string {
  const trimmed = p.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return resolve(homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function resolveConfiguredPath(p: string, baseDir: string): string {
  const expanded = expandHomePath(p);
  return isAbsolute(expanded) ? resolve(expanded) : resolve(baseDir, expanded);
}

function parseUserIdList(raw: string | undefined): number[] | undefined {
  if (!raw?.trim()) return undefined;
  const ids = raw
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  return ids.length > 0 ? ids : undefined;
}

export interface LoadConfigOptions {
  configPath?: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
}

/**
 * Load and validate configuration from YAML + environment variables.
 * Throws descriptive errors if config is missing required fields or invalid.
 */
export function loadConfig(options: LoadConfigOptions = {}): AppConfig {
  const baseDir = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const explicitPath = options.configPath ?? env.TELE_BOT_CONFIG;
  const candidatePath = explicitPath
    ? resolveConfiguredPath(explicitPath, baseDir)
    : resolve(baseDir, "config.yaml");

  let rawObj: Record<string, unknown> = {};
  if (existsSync(candidatePath)) {
    const text = readFileSync(candidatePath, "utf8");
    const parsed = parseYaml(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      rawObj = interpolateEnvPlaceholders(parsed, env) as Record<string, unknown>;
    }
  } else if (explicitPath) {
    throw new Error(`Config file not found: ${candidatePath}`);
  }

  const tgRaw = rawObj.telegram as Record<string, unknown> | undefined;
  const envToken = env.TELEGRAM_BOT_TOKEN?.trim();
  const envAllowed = parseUserIdList(env.ALLOWED_USER_IDS);

  const mergedRaw: Record<string, unknown> = {
    ...rawObj,
  };

  if (tgRaw !== undefined || envToken || envAllowed) {
    const tgObj = tgRaw ?? {};
    mergedRaw.telegram = {
      ...tgObj,
      ...(envToken ? { botToken: envToken } : {}),
      ...(envAllowed ? { allowedUserIds: envAllowed } : {}),
    };
  }

  if (env.TELE_BOT_DEFAULT_WORKSPACE?.trim()) {
    const wsRaw = (rawObj.workspaces as Record<string, unknown> | undefined) ?? {};
    mergedRaw.workspaces = {
      ...wsRaw,
      defaultWorkspace: env.TELE_BOT_DEFAULT_WORKSPACE.trim(),
    };
  }

  if (env.TELE_BOT_WEBAPP_URL?.trim()) {
    const waRaw = (rawObj.webapp as Record<string, unknown> | undefined) ?? {};
    mergedRaw.webapp = {
      ...waRaw,
      publicUrl: env.TELE_BOT_WEBAPP_URL.trim(),
    };
  }

  const envWebhookSecret = env.TELE_BOT_WEBHOOK_SECRET?.trim();
  if (envWebhookSecret) {
    const notifRaw = (mergedRaw.notifications as Record<string, unknown> | undefined) ?? {};
    const webhookRaw = (notifRaw.webhook as Record<string, unknown> | undefined) ?? {};
    mergedRaw.notifications = {
      ...notifRaw,
      webhook: {
        ...webhookRaw,
        secret: envWebhookSecret,
      },
    };
  }

  const envRuntimeHostMode = env.TELE_BOT_RUNTIME_HOST_MODE?.trim();
  const envWorkerSocket = env.TELE_BOT_WORKER_SOCKET?.trim();
  if (envRuntimeHostMode || envWorkerSocket) {
    const rhRaw = (mergedRaw.runtimeHost as Record<string, unknown> | undefined) ?? {};
    mergedRaw.runtimeHost = {
      ...rhRaw,
      ...(envRuntimeHostMode ? { mode: envRuntimeHostMode } : {}),
      ...(envWorkerSocket ? { socketPath: envWorkerSocket } : {}),
    };
  }

  const config = AppConfigSchema.parse(mergedRaw);

  // Normalize all filesystem paths to absolute paths
  const normalizedPresets: Record<string, string> = {};
  for (const [alias, dirPath] of Object.entries(config.workspaces.presets)) {
    normalizedPresets[alias] = resolveConfiguredPath(dirPath, baseDir);
  }

  const normalizedOverrides = { ...config.runtimes.overrides };
  for (const [id, ov] of Object.entries(normalizedOverrides)) {
    if (ov.resources?.directory) {
      normalizedOverrides[id] = {
        ...ov,
        resources: {
          ...ov.resources,
          directory: resolveConfiguredPath(ov.resources.directory, baseDir),
        },
      };
    }
  }

  const normalized: AppConfig = {
    ...config,
    workspaces: {
      ...config.workspaces,
      defaultWorkspace: resolveConfiguredPath(config.workspaces.defaultWorkspace, baseDir),
      presets: normalizedPresets,
      allowedRoots: config.workspaces.allowedRoots.map((r) => resolveConfiguredPath(r, baseDir)),
    },
    runtimes: {
      ...config.runtimes,
      overrides: normalizedOverrides,
    },
    session: {
      ...config.session,
      dataDir: resolveConfiguredPath(config.session.dataDir, baseDir),
    },
    runtimeHost: {
      ...config.runtimeHost,
      socketPath: config.runtimeHost.socketPath?.trim()
        ? resolveConfiguredPath(config.runtimeHost.socketPath.trim(), baseDir)
        : undefined,
    },
    notifications: {
      ...config.notifications,
      webhook: {
        ...config.notifications.webhook,
        secret: config.notifications.webhook.secret?.trim() || undefined,
      },
    },
  };
  assertWebhookSecretPolicy(normalized);
  return normalized;
}

/** Fail fast only when the standalone webhook server is enabled without a secret. */
export function assertWebhookSecretPolicy(config: AppConfig): void {
  const secret = config.notifications.webhook.secret?.trim() ?? "";
  if (config.notifications.webhook.enabled && !secret) {
    throw new Error(
      "notifications.webhook.secret (or TELE_BOT_WEBHOOK_SECRET) is required when notifications.webhook.enabled is true",
    );
  }
}

/** Validate a user-supplied or preset workspace path against config policy. */
export function validateWorkspacePath(
  inputPath: string,
  config: AppConfig,
): { ok: true; path: string } | { ok: false; reason: string } {
  const trimmedInput = inputPath.trim();
  const presetAliasMatch = config.workspaces.presets[trimmedInput];
  const rawPath = presetAliasMatch ?? trimmedInput;
  if (!rawPath) {
    return { ok: false, reason: "工作区路径不能为空" };
  }

  const resolved = resolveConfiguredPath(rawPath, config.workspaces.defaultWorkspace);
  const resolvedReal = realpathExistingDirectory(resolved) ?? safeRealpath(resolved);
  const resolvedDefault = resolveConfiguredPath(
    config.workspaces.defaultWorkspace,
    config.workspaces.defaultWorkspace,
  );
  const defaultReal = realpathExistingDirectory(resolvedDefault) ?? safeRealpath(resolvedDefault);

  const isPresetValueMatch = Object.values(config.workspaces.presets).some((presetDir) => {
    const resPreset = resolveConfiguredPath(presetDir, config.workspaces.defaultWorkspace);
    const presetReal = realpathExistingDirectory(resPreset) ?? safeRealpath(resPreset);
    return resolved === resPreset || resolvedReal === presetReal;
  });
  const isPreset = Boolean(presetAliasMatch) || isPresetValueMatch;
  const isDefaultWorkspace = resolved === resolvedDefault || resolvedReal === defaultReal;

  if (!isPreset && !isDefaultWorkspace && !config.workspaces.allowCustomPaths) {
    return { ok: false, reason: "当前配置禁止自定义工作区路径，请从预设工作区选择" };
  }

  if (!existsSync(resolved)) {
    return { ok: false, reason: `目录不存在: ${resolved}` };
  }

  const realPath = realpathExistingDirectory(resolved);
  if (!realPath) {
    return { ok: false, reason: `目标路径不是目录: ${resolved}` };
  }

  // Custom paths (and defaultWorkspace when allowedRoots is configured) are checked against
  // realpath'd allowed roots (symlink-escape safe). Presets remain an explicit admin exception
  // and may sit outside allowedRoots, but are still persisted as their real path.
  if (!isPreset && config.workspaces.allowedRoots.length > 0) {
    const validRoots = resolveValidAllowedRoots(config.workspaces.allowedRoots);
    if (validRoots.length === 0) {
      return {
        ok: false,
        reason: `configured allowedRoots are missing or invalid: ${config.workspaces.allowedRoots.join(", ")}`,
      };
    }
    const insideAllowedRoot = validRoots.some((root) => isPathInsideRoot(realPath, root));
    if (!insideAllowedRoot) {
      return {
        ok: false,
        reason: `路径不在 allowedRoots 白名单内: ${realPath}`,
      };
    }
  }

  return { ok: true, path: realPath };
}

/** Apply the same administrator policy as an explicit directory selection. */
export function permitsOutputDirectory(path: string, config: AppConfig): boolean {
  const directory = dirname(path);
  const check = validateWorkspacePath(directory, config);
  return check.ok && check.path === directory;
}

/** Redacted config summary safe to display in channel status messages. */
export function formatRedactedConfigSummary(config: AppConfig): Record<string, unknown> {
  return {
    telegram: {
      enabled: config.telegram.enabled,
      botTokenConfigured: Boolean(config.telegram.botToken),
      allowedUserCount: config.telegram.allowedUserIds.length,
      enableTopicSidebar: config.telegram.enableTopicSidebar,
      preferRichMessages: config.telegram.preferRichMessages,
      preferWidgetPanel: config.telegram.preferWidgetPanel,
      renderMermaidDiagrams: config.telegram.renderMermaidDiagrams,
      mermaidTheme: config.telegram.mermaidTheme,
      replyKeyboardQuickBar: config.telegram.replyKeyboardQuickBar,
      streamThrottleMs: config.telegram.streamThrottleMs,
      draftHeartbeatMs: config.telegram.draftHeartbeatMs,
      longTaskNotifyAfterSec: config.telegram.longTaskNotifyAfterSec,
    },
    media: {
      renderMermaidDiagrams:
        config.media.renderMermaidDiagrams ?? config.telegram.renderMermaidDiagrams,
      mermaidTheme: config.media.mermaidTheme ?? config.telegram.mermaidTheme,
    },
    workspaces: {
      defaultWorkspace: config.workspaces.defaultWorkspace,
      presetNames: Object.keys(config.workspaces.presets),
      allowCustomPaths: config.workspaces.allowCustomPaths,
      allowedRoots: config.workspaces.allowedRoots,
    },
    runtimes: {
      defaultRuntime: config.runtimes.defaultRuntime,
      enabled: config.runtimes.enabled,
      overrideKeys: Object.keys(config.runtimes.overrides),
    },
    mcp: {
      serverCount: config.mcp.servers.length,
      orchestrationMode: config.mcp.orchestrationMode,
      codemode: config.mcp.codemode,
    },
    session: {
      defaultApprovalMode: config.session.defaultApprovalMode,
      defaultCodeMode: config.session.defaultCodeMode,
      idleTimeoutMs: config.session.idleTimeoutMs,
      pressureIdleTimeoutMs: config.session.pressureIdleTimeoutMs,
      buildJobs: config.session.buildJobs,
      agentMemoryHighMiB: config.session.agentMemoryHighMiB,
      healthCheckIntervalMs: config.session.healthCheckIntervalMs,
      perTopicIsolation: config.session.perTopicIsolation,
      maxSavedTurnsPerSession: config.session.maxSavedTurnsPerSession,
    },
    notifications: {
      notifyOnDisconnect: config.notifications.notifyOnDisconnect,
      notifyOnError: config.notifications.notifyOnError,
      notifyOnQuotaWarning: config.notifications.notifyOnQuotaWarning,
      webhookEnabled: config.notifications.webhook.enabled,
    },
    webapp: {
      enabled: config.webapp.enabled,
      host: config.webapp.host,
      port: config.webapp.port,
      publicUrlConfigured: Boolean(config.webapp.publicUrl),
      setMenuButton: config.webapp.setMenuButton,
    },
  };
}
