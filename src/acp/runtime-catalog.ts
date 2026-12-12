import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import {
  BUILTIN_ACP_RUNTIMES,
  DEFAULT_RUNTIME_REGISTRY,
  discoverLocalRuntime,
  emptyAcpAuthPreflight,
  getAcpRuntime,
  type AcpAuthPreflight,
  type AcpRuntimeInfo,
  type AcpRuntimeSupportTier,
  type LocalRuntimeAvailability,
  type LocalRuntimeLaunchKind,
} from "@yitom/acp-client";
import type { AppConfig, RuntimeOverrideConfig } from "../config/schema";
import { withUnifiedRuntimeAuthEnv } from "../shared/gateway-env";

export interface ResolvedRuntimeEntry {
  info: AcpRuntimeInfo;
  override?: RuntimeOverrideConfig;
  enabled: boolean;
  isDefault: boolean;
  isBuiltin: boolean;
}

export interface RuntimeAvailability {
  runtimeId: string;
  name: string;
  command: string;
  commandFound: boolean;
  resolvedPath?: string;
  auth: AcpAuthPreflight;
  authReady: boolean;
  authHint?: string;
  availability?: LocalRuntimeAvailability;
  launchKind?: LocalRuntimeLaunchKind;
  blocker?: string;
  supportTier?: AcpRuntimeSupportTier;
  verifiedVersions?: readonly string[];
}

const CODEX_FAMILY_RUNTIME_IDS = new Set(["codex-acp", "codex-native", "codex-app-server"]);
const CODEX_NATIVE_RUNTIME_IDS = new Set(["codex-native", "codex-app-server"]);

export function isCodexFamilyRuntime(runtimeId: string): boolean {
  return CODEX_FAMILY_RUNTIME_IDS.has(runtimeId);
}

export function isCodexNativeRuntime(runtimeId: string): boolean {
  return CODEX_NATIVE_RUNTIME_IDS.has(runtimeId);
}

/**
 * Determine quota support from the registered runtime plugin metadata instead of
 * maintaining hardcoded runtime ID allowlists.
 */
export function runtimeSupportsQuota(runtimeId: string): boolean {
  const plugin = DEFAULT_RUNTIME_REGISTRY.get(runtimeId);
  if (plugin?.quota?.probeQuota) return true;
  return runtimeId === "antigravity-cli" || runtimeId === "agy";
}

export function createAntigravityCliRuntimeInfo(): AcpRuntimeInfo {
  return {
    id: "antigravity-cli",
    name: "Antigravity",
    description: "启动 Google Antigravity CLI 自带的 agy acp 服务",
    authHint: "复用 Antigravity CLI 登录（agy login --no-browser；Mini App 可在远端完成）",
    command: process.platform === "win32" ? "agy.exe" : "agy",
    args: ["acp"],
    requiredEnvKeys: [],
  };
}

export function resolveRuntimeInfo(runtimeId: string, override?: RuntimeOverrideConfig): AcpRuntimeInfo | null {
  const builtin =
    getAcpRuntime(runtimeId) ??
    (runtimeId === "antigravity-cli" ? createAntigravityCliRuntimeInfo() : undefined);

  if (!builtin) {
    if (!override?.command) return null;
    return {
      id: runtimeId,
      name: override.name ?? runtimeId,
      description: override.description ?? `Custom ACP runtime (${override.command})`,
      command: override.command,
      args: override.args ?? [],
      requiredEnvKeys: override.requiredEnvKeys ?? [],
      authHint: override.authHint,
    };
  }

  if (!override) return builtin;

  return {
    ...builtin,
    name: override.name ?? builtin.name,
    description: override.description ?? builtin.description,
    command: override.command ?? builtin.command,
    args: override.args ?? builtin.args,
    requiredEnvKeys: override.requiredEnvKeys ?? builtin.requiredEnvKeys,
    authHint: override.authHint ?? builtin.authHint,
  };
}

export function listAllRuntimeEntries(config: AppConfig): ResolvedRuntimeEntry[] {
  const seen = new Set<string>();
  const entries: ResolvedRuntimeEntry[] = [];

  const pushEntry = (id: string) => {
    if (seen.has(id)) return;
    const override = config.runtimes.overrides[id];
    const info = resolveRuntimeInfo(id, override);
    if (!info) return;
    seen.add(id);
    const isBuiltin = Boolean(getAcpRuntime(id) || id === "antigravity-cli");
    entries.push({
      info,
      override,
      enabled: config.runtimes.enabled.includes(id),
      isDefault: config.runtimes.defaultRuntime === id,
      isBuiltin,
    });
  };

  // Enabled runtimes first in configured order
  for (const id of config.runtimes.enabled) {
    pushEntry(id);
  }
  // Ensure antigravity-cli is always discoverable
  pushEntry("antigravity-cli");
  // Remaining built-in runtimes
  for (const rt of BUILTIN_ACP_RUNTIMES) {
    pushEntry(rt.id);
  }
  // Any custom overridden runtimes
  for (const id of Object.keys(config.runtimes.overrides)) {
    pushEntry(id);
  }

  return entries;
}

export function findExecutableInPath(command: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!command) return null;
  if (command.includes("/") || command.includes("\\")) {
    return existsSync(command) ? command : null;
  }
  const pathStr = env.PATH ?? env.Path ?? "";
  const dirs = pathStr.split(delimiter).filter(Boolean);
  const exts =
    process.platform === "win32"
      ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";").filter(Boolean)
      : [""];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, command.endsWith(ext) ? command : `${command}${ext}`);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

export function checkRuntimeAvailability(
  runtimeId: string,
  config: AppConfig,
): RuntimeAvailability | null {
  const override = config.runtimes.overrides[runtimeId];
  const info = resolveRuntimeInfo(runtimeId, override);
  if (!info) return null;

  const plugin = DEFAULT_RUNTIME_REGISTRY.resolve(runtimeId);
  const unifiedOverrideEnv = withUnifiedRuntimeAuthEnv(runtimeId, override?.env);
  const mergedEnv: NodeJS.ProcessEnv = { ...process.env, ...unifiedOverrideEnv };
  const hasRequiredEnv =
    info.requiredEnvKeys.length === 0 ||
    info.requiredEnvKeys.some((k) => Boolean(mergedEnv[k]?.trim()));

  const probed = discoverLocalRuntime(runtimeId, {
    env: mergedEnv,
    ...(override?.command
      ? {
          customResolvers: {
            [runtimeId]: () => findExecutableInPath(override.command!, mergedEnv),
          },
        }
      : {}),
  });

  if (probed) {
    const authReady = Boolean(
      !probed.blocker &&
        (probed.auth.looksLoggedIn ||
          probed.availability === "ready" ||
          plugin.auth?.tryDirectSessionFirst ||
          (info.requiredEnvKeys.length > 0 && hasRequiredEnv)),
    );

    return {
      runtimeId,
      name: info.name,
      command: info.command,
      commandFound: probed.installed,
      resolvedPath: probed.commandPath,
      auth: probed.auth,
      authReady,
      authHint: info.authHint,
      availability: probed.availability,
      launchKind: probed.launchKind,
      ...(probed.blocker ? { blocker: probed.blocker } : {}),
      supportTier: info.supportTier ?? probed.supportTier,
      verifiedVersions: info.verifiedVersions ?? probed.verifiedVersions,
    };
  }

  let commandFound = false;
  let resolvedPath: string | undefined;

  if (plugin.spawn?.resolveCommand) {
    try {
      const resolved = plugin.spawn.resolveCommand();
      if (resolved) {
        commandFound = true;
        resolvedPath = resolved.command;
      }
    } catch {
      // fall back to PATH lookup
    }
  }

  if (!commandFound) {
    const pathFound = findExecutableInPath(info.command, mergedEnv);
    if (pathFound) {
      commandFound = true;
      resolvedPath = pathFound;
    }
  }

  let auth: AcpAuthPreflight = emptyAcpAuthPreflight();
  try {
    auth = plugin.auth?.probeAuth?.() ?? emptyAcpAuthPreflight();
  } catch {
    // non-fatal
  }

  const authReady =
    auth.looksLoggedIn ||
    Boolean(plugin.auth?.tryDirectSessionFirst) ||
    (info.requiredEnvKeys.length > 0 && hasRequiredEnv);

  return {
    runtimeId,
    name: info.name,
    command: info.command,
    commandFound,
    resolvedPath,
    auth,
    authReady,
    authHint: info.authHint,
    supportTier: info.supportTier,
    verifiedVersions: info.verifiedVersions,
  };
}
