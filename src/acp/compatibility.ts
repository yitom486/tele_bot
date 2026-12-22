import {
  type AcpClient,
  type AcpSessionHandle,
  DEFAULT_RUNTIME_REGISTRY,
  findModelConfigOption,
  hasSessionCapability,
  parseAcpConfigOptions,
  parseLoadSessionSupported,
  parsePromptCapabilities,
  parseResumeSessionSupported,
  pickAllowOptionId,
  probeRuntimeQuota,
  supportsCodeMode,
  type AcpAgentCapabilities,
  type AcpAgentQuota,
  type AcpAuthMethod,
  type AcpAvailableCommand,
  type AcpConfigOption,
  type AcpModelChoice,
  type AcpModelVariantFamilies,
  type AcpPermissionOutcome,
  type AcpSessionModes,
  type AgentInitializeResponse,
  type AppError,
  type Result,
} from "@yitom/acp-client";
import {
  formatAcpErrorWithGuidance,
  formatConfigOptionCurrentLabel,
} from "../shared/acp-format";
import { parseAuthStatusOutput } from "../shared/cli-auth-status";
import { isAntigravityRuntimeId, omitGatewaySecretEnv, withUnifiedRuntimeAuthEnv } from "../shared/gateway-env";
import type { AudioPromptSupportDto } from "../shared/contracts";
import { isCodexNativeRuntime, runtimeSupportsQuota } from "./runtime-catalog";

export { formatAcpErrorWithGuidance, formatConfigOptionCurrentLabel };

export interface RuntimeCapabilities {
  runtimeId: string;
  agentName?: string;
  agentVersion?: string;
  protocolVersion: number;
  supportsResume: boolean;
  supportsLoad: boolean;
  supportsClose?: boolean;
  supportsDelete?: boolean;
  supportsListSessions?: boolean;
  supportsImages: boolean;
  supportsAudio: boolean;
  audioPromptSupport?: AudioPromptSupportDto;
  supportsEmbeddedContext: boolean;
  supportsCodeMode: boolean;
  supportsConfigOptions: boolean;
  supportsModelSwitch: boolean;
  supportsThinkingSwitch: boolean;
  supportsModeSwitch: boolean;
  supportsSlashCommands: boolean;
  supportsQuota: boolean;
  steering?: "none" | "queue" | "inject";
  supportsNativeSteer?: boolean;
  supportsCompact?: boolean;
  supportsCompactionInstructions?: boolean;
  supportsRewind?: boolean;
  supportsFork?: boolean;
  supportsThreadGoal?: boolean;
  supportsCodeReview?: boolean;
  authMethods: AcpAuthMethod[];
}

export interface NormalizedSessionMeta {
  modelOption?: AcpConfigOption;
  thinkingOption?: AcpConfigOption;
  modeOption?: AcpConfigOption;
  otherOptions: AcpConfigOption[];
  modelLabel: string;
  thinkingLabel: string;
  modeLabel: string;
}

const THINKING_CATEGORIES = new Set(["thought_level", "thinking", "reasoning", "effort"]);
const THINKING_ID_REGEX = /(?:thought|thinking|reasoning|effort)/i;
const MODE_ID_REGEX = /^(?:mode|approval_mode|permission_mode|session_mode)$/i;

export function findThinkingConfigOption(options: AcpConfigOption[]): AcpConfigOption | undefined {
  return (
    options.find((o) => o.category && THINKING_CATEGORIES.has(o.category.toLowerCase())) ??
    options.find((o) => THINKING_ID_REGEX.test(o.configId) || THINKING_ID_REGEX.test(o.name))
  );
}

export function findModeConfigOption(options: AcpConfigOption[]): AcpConfigOption | undefined {
  return (
    options.find((o) => o.category?.toLowerCase() === "mode") ??
    options.find((o) => MODE_ID_REGEX.test(o.configId))
  );
}

export function extractSessionMeta(rawConfigOptions: unknown): NormalizedSessionMeta {
  const options = parseAcpConfigOptions(rawConfigOptions);
  const modelOption = findModelConfigOption(options);
  const thinkingOption = findThinkingConfigOption(options);
  const modeOption = findModeConfigOption(options);

  const usedIds = new Set<string>(
    [modelOption?.configId, thinkingOption?.configId, modeOption?.configId].filter(
      (id): id is string => Boolean(id),
    ),
  );
  const otherOptions = options.filter((o) => !usedIds.has(o.configId));

  return {
    modelOption,
    thinkingOption,
    modeOption,
    otherOptions,
    modelLabel: formatConfigOptionCurrentLabel(modelOption),
    thinkingLabel: formatConfigOptionCurrentLabel(thinkingOption),
    modeLabel: formatConfigOptionCurrentLabel(modeOption),
  };
}

export const MODEL_VARIANT_EFFORT_CONFIG_ID = "__variant_effort__";

export function getRuntimeModelVariantFamilies(
  runtimeId: string,
): AcpModelVariantFamilies | undefined {
  return DEFAULT_RUNTIME_REGISTRY.get(runtimeId)?.dialect?.modelVariantFamilies;
}

function toModelChoices(option: AcpConfigOption): AcpModelChoice[] {
  return (option.options ?? []).map((o) => ({
    id: o.value,
    label: o.name,
    ...(o.description ? { description: o.description } : {}),
  }));
}

/**
 * Apply runtime dialect `modelVariantFamilies` (e.g. Antigravity custom gateway
 * `<family>:<level>` models) so flat per-effort model variants collapse into a clean
 * model selector + synthesized `thought_level` picker.
 */
export function applyModelVariantFamilies(
  rawOptions: AcpConfigOption[],
  families?: AcpModelVariantFamilies,
): AcpConfigOption[] {
  if (!families) return rawOptions;
  const modelOpt = findModelConfigOption(rawOptions);
  if (!modelOpt?.options || modelOpt.options.length === 0) return rawOptions;

  const rawChoices = toModelChoices(modelOpt);
  const collapsed = families.collapseChoices(rawChoices);
  if (collapsed.length === rawChoices.length) return rawOptions;

  const currentRaw = typeof modelOpt.currentValue === "string" ? modelOpt.currentValue : "";
  const split = currentRaw ? families.splitCurrent(currentRaw, rawChoices) : null;
  const activeFamily = split?.model ?? currentRaw;

  const nextOptions: AcpConfigOption[] = rawOptions.map((opt) =>
    opt.configId === modelOpt.configId
      ? {
          ...opt,
          currentValue: activeFamily || opt.currentValue,
          options: collapsed.map((c) => ({
            value: c.id,
            name: c.label,
            ...(c.description ? { description: c.description } : {}),
          })),
        }
      : opt,
  );

  if (!findThinkingConfigOption(nextOptions) && activeFamily) {
    const advertised = families.efforts(activeFamily, rawChoices);
    if (advertised && advertised.efforts.length > 1) {
      nextOptions.push({
        configId: MODEL_VARIANT_EFFORT_CONFIG_ID,
        name: "思考等级",
        category: "thought_level",
        type: "select",
        currentValue: split?.effort ?? advertised.defaultEffort ?? advertised.efforts[0]?.value,
        options: advertised.efforts.map((e) => ({
          value: e.value,
          name: e.label,
        })),
      });
    }
  }

  return nextOptions;
}

/**
 * Synthesize a standard `mode` configOption when a runtime exposes `session.modes`
 * (available in `@yitom/acp-client@^0.3.2`) without including a mode entry in `configOptions`.
 */
export function mergeSessionModesIntoConfigOptions(
  rawConfigOptions: unknown,
  modes?: AcpSessionModes,
): AcpConfigOption[] {
  const options = parseAcpConfigOptions(rawConfigOptions);
  if (!modes || !Array.isArray(modes.availableModes) || modes.availableModes.length === 0) {
    return options;
  }
  const existingMode = findModeConfigOption(options);
  if (existingMode) {
    if (modes.currentModeId && existingMode.currentValue !== modes.currentModeId) {
      return options.map((opt) =>
        opt.configId === existingMode.configId ? { ...opt, currentValue: modes.currentModeId } : opt,
      );
    }
    return options;
  }
  return [
    ...options,
    {
      configId: "mode",
      name: "模式",
      category: "mode",
      type: "select",
      currentValue: modes.currentModeId ?? modes.availableModes[0]?.id,
      options: modes.availableModes.map((m) => ({
        value: m.id,
        name: m.name || m.id,
      })),
    },
  ];
}

export function withSessionControls(
  capabilities: RuntimeCapabilities,
  controls: AcpSessionHandle["controls"] | undefined,
): RuntimeCapabilities {
  if (!controls) return capabilities;
  return {
    ...capabilities,
    steering: controls.steering,
    supportsNativeSteer: controls.steering === "inject",
    supportsCompact: !!controls.compact,
    supportsCompactionInstructions: controls.compact === "instructions",
    // Our rewind action sends a turn count. File checkpoints need a message ID.
    supportsRewind: controls.rewind === "conversation",
    supportsFork: !!controls.fork,
  };
}

export function probeRuntimeCapabilities(params: {
  runtimeId: string;
  initResponse: AgentInitializeResponse | null;
  configOptions: unknown;
  availableCommands?: AcpAvailableCommand[];
  quotaSupportedHint?: boolean;
  agentCapabilities?: AcpAgentCapabilities | null;
  modes?: AcpSessionModes;
}): RuntimeCapabilities {
  const { runtimeId, initResponse, configOptions, availableCommands, agentCapabilities, modes } =
    params;
  const caps = (initResponse?.agentCapabilities ?? {}) as Record<string, unknown>;
  const promptCaps = parsePromptCapabilities(caps);
  const parsedOptions = mergeSessionModesIntoConfigOptions(configOptions, modes);
  const meta = extractSessionMeta(parsedOptions);

  const agentInfo = (initResponse as { agentInfo?: { name?: string; version?: string } } | null)?.agentInfo;
  const authMethods = Array.isArray(initResponse?.authMethods)
    ? (initResponse.authMethods as AcpAuthMethod[])
    : [];

  const steering = agentCapabilities?.steering ?? "queue";
  const supportsNativeSteer = steering === "inject";
  const supportsCompact = Boolean(agentCapabilities?.compaction);
  const supportsCompactionInstructions = Boolean(agentCapabilities?.compactionInstructions);
  const supportsRewind = Boolean(agentCapabilities?.rewind);
  const supportsFork = Boolean(agentCapabilities?.fork);

  return {
    runtimeId,
    agentName: agentInfo?.name,
    agentVersion: agentInfo?.version,
    protocolVersion: initResponse?.protocolVersion ?? 1,
    supportsResume:
      hasSessionCapability(caps, "resume") ||
      parseResumeSessionSupported(caps) ||
      Boolean(agentCapabilities?.resumeSession),
    supportsLoad: parseLoadSessionSupported(caps) || Boolean(agentCapabilities?.loadSession),
    supportsClose:
      hasSessionCapability(caps, "close") || Boolean(agentCapabilities?.closeSession),
    supportsDelete:
      hasSessionCapability(caps, "delete") || Boolean(agentCapabilities?.deleteSession),
    supportsListSessions:
      hasSessionCapability(caps, "list") || Boolean(agentCapabilities?.listSessions),
    supportsImages: Boolean(promptCaps.image || agentCapabilities?.imagePrompts),
    supportsAudio: Boolean(promptCaps.audio || agentCapabilities?.audioPrompts),
    ...(agentCapabilities?.audioPromptSupport
      ? { audioPromptSupport: agentCapabilities.audioPromptSupport }
      : promptCaps.audio === true
        ? { audioPromptSupport: "supported" as const }
        : promptCaps.audio === false
          ? { audioPromptSupport: "unsupported" as const }
          : {}),
    supportsEmbeddedContext: Boolean(
      promptCaps.embeddedContext || agentCapabilities?.embeddedContext,
    ),
    supportsCodeMode: supportsCodeMode(caps),
    supportsConfigOptions: parsedOptions.length > 0,
    supportsModelSwitch: Boolean(meta.modelOption && (meta.modelOption.options?.length ?? 0) > 0),
    supportsThinkingSwitch: Boolean(meta.thinkingOption),
    supportsModeSwitch: Boolean(meta.modeOption),
    supportsSlashCommands: Boolean(availableCommands && availableCommands.length > 0),
    supportsQuota: params.quotaSupportedHint ?? runtimeSupportsQuota(runtimeId),
    steering,
    supportsNativeSteer,
    supportsCompact,
    supportsCompactionInstructions,
    supportsRewind,
    supportsFork,
    supportsThreadGoal: isCodexNativeRuntime(runtimeId),
    supportsCodeReview: isCodexNativeRuntime(runtimeId),
    authMethods,
  };
}

/**
 * Compatibility wrapper for ACP authentication via `AcpClient.authenticate(methodId)`.
 */
export async function authenticateCompat(
  client: AcpClient,
  methodId: string,
): Promise<Result<void, AppError>> {
  const maybeClient = client as AcpClient & {
    authenticate?: (id: string) => Promise<Result<void, AppError>>;
  };
  if (typeof maybeClient.authenticate === "function") {
    return maybeClient.authenticate(methodId);
  }
  return {
    ok: false,
    error: { code: "ACP_UNSUPPORTED", message: "当前 ACP 客户端不支持认证方法" },
  };
}

/**
 * Compatibility wrapper for ACP logout via `AcpClient.logout()` (`0.3.0+`).
 */
export async function logoutCompat(client: AcpClient): Promise<Result<void, AppError>> {
  const maybeClient = client as AcpClient & {
    logout?: () => Promise<Result<void, AppError>>;
  };
  if (typeof maybeClient.logout === "function") {
    return maybeClient.logout();
  }
  return {
    ok: false,
    error: { code: "ACP_UNSUPPORTED", message: "当前 ACP 客户端不支持退出登录" },
  };
}

/**
 * Fast Antigravity quota probe via `agy usage --json`.
 *
 * The upstream plugin uses `agy -p /usage --output-format json --print-timeout 20s`,
 * which starts a prompt session and routinely takes 10-20s (and times out on
 * slower links). `agy usage --json` is the direct subcommand, returns the same
 * `command.data.groups` payload, and completes in well under a second.
 */
function normalizeAgyQuotaWindow(
  windowRaw: string,
  bucketName: string,
): { label: string; windowDurationMins?: number } {
  const win = windowRaw.trim().toLowerCase();
  if (win === "5h" || /five\s*hour/i.test(bucketName)) {
    return { label: "5h limit", windowDurationMins: 300 };
  }
  if (win === "weekly" || /week/i.test(bucketName)) {
    return { label: "Weekly limit", windowDurationMins: 10080 };
  }
  if (win === "monthly" || /month/i.test(bucketName)) {
    return { label: "Monthly limit", windowDurationMins: 43200 };
  }
  return { label: bucketName.trim() || windowRaw.trim() || "Limit" };
}

function parseAgyUsageJson(payload: unknown, runtimeId: string): AcpAgentQuota | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const obj = payload as Record<string, unknown>;
  if (typeof obj.conversation_id === "string" && obj.conversation_id.trim()) return null;
  if (typeof obj.num_turns === "number" && obj.num_turns > 0) return null;
  const command = obj.command as Record<string, unknown> | undefined;
  if (command?.name !== "usage") return null;
  const data = command.data as Record<string, unknown> | undefined;
  const groups = data?.groups;
  if (!Array.isArray(groups)) return null;

  const windows: NonNullable<AcpAgentQuota["primaryWindow"]>[] = [];
  for (const rawGroup of groups) {
    if (!rawGroup || typeof rawGroup !== "object") continue;
    const group = rawGroup as Record<string, unknown>;
    const groupName =
      typeof group.name === "string" && group.name.trim() ? group.name.trim() : undefined;
    const buckets = group.buckets;
    if (!Array.isArray(buckets)) continue;
    const groupWindows: NonNullable<AcpAgentQuota["primaryWindow"]>[] = [];
    for (const rawBucket of buckets) {
      if (!rawBucket || typeof rawBucket !== "object") continue;
      const bucket = rawBucket as Record<string, unknown>;
      const fraction =
        typeof bucket.remaining_fraction === "number" && Number.isFinite(bucket.remaining_fraction)
          ? Math.max(0, Math.min(1, bucket.remaining_fraction))
          : null;
      if (fraction === null) continue;
      const percentLeft = Math.round(fraction * 100);
      const bucketName = typeof bucket.name === "string" ? bucket.name : "";
      const windowRaw = typeof bucket.window === "string" ? bucket.window : "";
      const win = normalizeAgyQuotaWindow(windowRaw, bucketName);
      const resetRaw = bucket.reset_time;
      const resetsAt =
        typeof resetRaw === "string" && resetRaw.trim() && Number.isFinite(Date.parse(resetRaw))
          ? new Date(Date.parse(resetRaw)).toISOString()
          : undefined;
      groupWindows.push({
        label: win.label,
        ...(groupName ? { group: groupName } : {}),
        percentLeft,
        usedPercent: Math.max(0, Math.min(100, 100 - percentLeft)),
        ...(win.windowDurationMins ? { windowDurationMins: win.windowDurationMins } : {}),
        ...(resetsAt ? { resetsAt } : {}),
      });
    }
    groupWindows.sort((a, b) => (a.windowDurationMins ?? 99999) - (b.windowDurationMins ?? 99999));
    windows.push(...groupWindows);
  }
  if (windows.length === 0) return null;
  const [primaryWindow, secondaryWindow, ...extraWindows] = windows;
  const minimumPercent = Math.min(...windows.map((window) => window.percentLeft));
  return {
    runtimeId,
    provider: "Antigravity",
    primaryWindow,
    ...(secondaryWindow ? { secondaryWindow } : {}),
    ...(extraWindows.length > 0 ? { extraWindows } : {}),
    status: minimumPercent <= 0 ? "exhausted" : minimumPercent <= 20 ? "warning" : "ok",
    updatedAt: Date.now(),
  };
}

async function execNonInteractiveAgy(
  command: string,
  args: ["login", "--status"] | ["usage", "--json"],
  env: Record<string, string>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string; exitCode: number } | null> {
  if (signal?.aborted) return null;
  try {
    const proc = Bun.spawn([command, ...args], {
      env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const stop = () => {
      if (proc.exitCode === null && !proc.signalCode) proc.kill("SIGKILL");
    };
    const timer = setTimeout(stop, timeoutMs);
    signal?.addEventListener("abort", stop, { once: true });
    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return signal?.aborted || proc.signalCode ? null : { stdout, stderr, exitCode };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
    }
  } catch {
    return null;
  }
}

async function probeAntigravityQuota(
  runtimeId: string,
  options?: { env?: NodeJS.ProcessEnv; signal?: AbortSignal },
): Promise<AcpAgentQuota | null> {
  const env = omitGatewaySecretEnv(withUnifiedRuntimeAuthEnv(runtimeId, {
    ...process.env, ...options?.env,
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    DISPLAY: undefined, WAYLAND_DISPLAY: undefined, BROWSER: undefined,
  }));
  const command = env.AGY_PATH?.trim() || "agy";
  const status = await execNonInteractiveAgy(command, ["login", "--status"], env, 5_000, options?.signal);
  if (!status) return null;
  const auth = parseAuthStatusOutput(runtimeId, status.exitCode, `${status.stdout}\n${status.stderr}`);
  if (auth.error || auth.stale) return null;
  const unauthorized = (): AcpAgentQuota => ({
    runtimeId,
    provider: "Antigravity",
    status: "unauthorized",
    message: "Antigravity CLI 未登录或凭证已过期，请在终端或 Mini App 完成登录",
    updatedAt: Date.now(),
  });
  if (!auth.loggedIn) return unauthorized();
  if (status.exitCode !== 0) return null;
  const usage = await execNonInteractiveAgy(command, ["usage", "--json"], env, 15_000, options?.signal);
  if (!usage) return null;
  if (usage.exitCode !== 0) {
    const failure = parseAuthStatusOutput(runtimeId, usage.exitCode, `${usage.stdout}\n${usage.stderr}`);
    return failure.loggedIn || failure.error ? null : unauthorized();
  }
  try {
    return parseAgyUsageJson(JSON.parse(usage.stdout), runtimeId);
  } catch {
    return null;
  }
}

/**
 * Quota probing across runtimes via `AcpClient.getQuota()` (and `probeRuntimeQuota` fallback when disconnected).
 */
export async function probeQuotaCompat(
  client: Pick<AcpClient, "getQuota"> | null | undefined,
  runtimeId: string,
  sessionId?: string,
  options?: { force?: boolean; env?: NodeJS.ProcessEnv; signal?: AbortSignal },
): Promise<AcpAgentQuota | null> {
  // Both SDK quota paths can launch an interactive OAuth prompt via agy -p /usage.
  if (isAntigravityRuntimeId(runtimeId)) return probeAntigravityQuota(runtimeId, options);

  if (client && typeof client.getQuota === "function") {
    try {
      const arg: Parameters<AcpClient["getQuota"]>[0] =
        options?.force || options?.env || options?.signal
          ? {
              ...(sessionId ? { sessionId } : {}),
              ...(options.force ? { force: true } : {}),
              ...(options.env ? { env: options.env } : {}),
              ...(options.signal ? { signal: options.signal } : {}),
            }
          : sessionId;
      const quota = await client.getQuota(arg);
      // Some ACP servers advertise quota support but return null instead of
      // throwing. Other runtimes must keep null as a definitive result so we
      // never unexpectedly execute a local CLI probe.
      return quota;
    } catch {
      // fall through to standalone runtime probe on unexpected client error
    }
  }

  try {
    return await probeRuntimeQuota(runtimeId, {
      runtimeId,
      ...(sessionId ? { sessionId } : {}),
      ...(options?.force ? { force: true } : {}),
      ...(options?.env ? { env: options.env } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
  } catch {
    return null;
  }
}

export function coerceConfigValue(
  option: AcpConfigOption | undefined,
  rawValue: string | boolean,
): string | boolean {
  if (typeof rawValue === "boolean") return rawValue;
  if (option?.type === "boolean") {
    if (rawValue === "true") return true;
    if (rawValue === "false") return false;
  }
  return rawValue;
}

export async function setConfigOptionCompat(
  handle: AcpSessionHandle,
  currentRawOptions: unknown,
  configId: string,
  rawValue: string | boolean,
  dialectOptions?: {
    runtimeId?: string;
    families?: AcpModelVariantFamilies;
    sessionModes?: AcpSessionModes;
    preferSetModeForModeOption?: boolean;
  },
): Promise<{
  ok: boolean;
  error?: string;
  updatedOptions: AcpConfigOption[];
}> {
  const parsed = parseAcpConfigOptions(currentRawOptions);
  const families =
    dialectOptions?.families ??
    (dialectOptions?.runtimeId ? getRuntimeModelVariantFamilies(dialectOptions.runtimeId) : undefined);

  let effectiveConfigId = configId;
  let effectiveRawValue = rawValue;

  if (families) {
    const modelOpt = findModelConfigOption(parsed);
    if (modelOpt?.options?.length) {
      const rawChoices = toModelChoices(modelOpt);
      const currentRawModel = typeof modelOpt.currentValue === "string" ? modelOpt.currentValue : undefined;
      const currentSplit = currentRawModel ? families.splitCurrent(currentRawModel, rawChoices) : null;

      if (configId === MODEL_VARIANT_EFFORT_CONFIG_ID && currentSplit) {
        const resolved = families.resolveModelId(
          currentSplit.model,
          String(rawValue),
          rawChoices,
          currentRawModel,
        );
        if (resolved) {
          effectiveConfigId = modelOpt.configId;
          effectiveRawValue = resolved;
        }
      } else if (configId === modelOpt.configId) {
        const desiredFamily = String(rawValue);
        const isAlreadyRaw = rawChoices.some((c) => c.id === desiredFamily);
        if (!isAlreadyRaw) {
          const resolved = families.resolveModelId(
            desiredFamily,
            currentSplit?.effort,
            rawChoices,
            currentRawModel,
          );
          if (resolved) {
            effectiveRawValue = resolved;
          }
        }
      }
    }
  }

  const target = parsed.find((o) => o.configId === effectiveConfigId);
  const coerced = coerceConfigValue(target, effectiveRawValue);
  const isModeOption = target?.category === "mode" || effectiveConfigId === "mode";
  const maybeSetMode = (handle as AcpSessionHandle & {
    setMode?: (modeId: string) => Promise<Result<unknown, AppError>>;
  }).setMode;

  const applyModeUpdate = (modeId: string): AcpConfigOption[] => {
    const updated = parsed.map((opt) =>
      opt.configId === effectiveConfigId ? { ...opt, currentValue: modeId } : opt,
    );
    if (dialectOptions?.sessionModes) {
      return mergeSessionModesIntoConfigOptions(updated, {
        ...dialectOptions.sessionModes,
        currentModeId: modeId,
      });
    }
    return updated;
  };

  // Native transports (CodexAppServerTransport / ClaudeStreamJsonTransport) expose `modes` separately
  // and silently NO-OP `configId === "mode"` in `session/set_config_option`, so route via `setMode` first.
  if (isModeOption && dialectOptions?.preferSetModeForModeOption && typeof maybeSetMode === "function") {
    const modeRes = await maybeSetMode.call(handle, String(coerced));
    if (modeRes.ok) {
      return { ok: true, updatedOptions: applyModeUpdate(String(coerced)) };
    }
    if (modeRes.error.code !== "ACP_UNSUPPORTED" && modeRes.error.rpcCode !== -32601) {
      return {
        ok: false,
        error: modeRes.error.message,
        updatedOptions: parsed,
      };
    }
  }

  const res = await handle.setConfigOption(effectiveConfigId, coerced);
  if (!res.ok) {
    if (
      (res.error.code === "ACP_UNSUPPORTED" || res.error.rpcCode === -32601) &&
      isModeOption &&
      typeof maybeSetMode === "function"
    ) {
      const modeRes = await maybeSetMode.call(handle, String(coerced));
      if (modeRes.ok) {
        return { ok: true, updatedOptions: applyModeUpdate(String(coerced)) };
      }
    }
    return {
      ok: false,
      error: res.error.message,
      updatedOptions: parsed,
    };
  }

  const respObj = res.value as { configOptions?: unknown } | null | undefined;
  if (respObj && Array.isArray(respObj.configOptions)) {
    return {
      ok: true,
      updatedOptions: mergeSessionModesIntoConfigOptions(
        respObj.configOptions,
        dialectOptions?.sessionModes,
      ),
    };
  }

  // Optimistically update local cached option value when server omits full configOptions
  const updated = parsed.map((opt) =>
    opt.configId === effectiveConfigId ? { ...opt, currentValue: coerced } : opt,
  );
  return {
    ok: true,
    updatedOptions: mergeSessionModesIntoConfigOptions(updated, dialectOptions?.sessionModes),
  };
}

/** Pick an allow option ID from an ACP `session/request_permission` payload. */
export function pickAutoApproveOptionId(params: Record<string, unknown>): string | null {
  const fromSdk = pickAllowOptionId(params);
  if (fromSdk) return fromSdk;

  const rawOptions = Array.isArray(params.options) ? params.options : [];
  for (const item of rawOptions) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id =
      typeof rec.optionId === "string"
        ? rec.optionId
        : typeof rec.id === "string"
          ? rec.id
          : null;
    if (!id) continue;
    const name = typeof rec.name === "string" ? rec.name.toLowerCase() : "";
    const kind = typeof rec.kind === "string" ? rec.kind.toLowerCase() : "";
    if (
      kind.includes("allow") ||
      name.includes("allow") ||
      name.includes("approve") ||
      name.includes("允许")
    ) {
      return id;
    }
  }
  return null;
}

const READ_ONLY_TOOL_KINDS = new Set(["read", "search", "think", "fetch"]);

export function isReadOnlyToolCall(toolCall?: { kind?: string; title?: string }): boolean {
  const kind = toolCall?.kind?.toLowerCase().trim();
  if (kind && READ_ONLY_TOOL_KINDS.has(kind)) return true;
  if (kind && ["edit", "delete", "move", "execute"].includes(kind)) return false;

  const title = toolCall?.title?.toLowerCase() ?? "";
  if (/\b(read|view|grep|find|search|list|ls|glob|cat)\b/.test(title)) {
    return !/\b(write|edit|rm|delete|exec|bash|shell|run)\b/.test(title);
  }
  return false;
}

export function extractTextFromContent(content: unknown): string {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((c) => extractTextFromContent(c)).filter(Boolean).join("");
  }
  if (typeof content === "object") {
    const rec = content as Record<string, unknown>;
    if (rec.type === "text" && typeof rec.text === "string") return rec.text;
    if (typeof rec.text === "string") return rec.text;
    if (rec.content !== undefined) return extractTextFromContent(rec.content);
  }
  return "";
}
