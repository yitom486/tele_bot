import {
  AcpClient,
  AcpSessionHandle,
  DEFAULT_RUNTIME_REGISTRY,
  findModelConfigOption,
  hasSessionCapability,
  parseAcpConfigOptions,
  parseLoadSessionSupported,
  parsePromptCapabilities,
  parseResumeSessionSupported,
  pickAllowOptionId,
  supportsCodeMode,
  type AcpAgentQuota,
  type AcpAuthMethod,
  type AcpAvailableCommand,
  type AcpConfigOption,
  type AcpPermissionOutcome,
  type AgentInitializeResponse,
  type AppError,
  type Result,
} from "@yitom/acp-client";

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
  supportsEmbeddedContext: boolean;
  supportsCodeMode: boolean;
  supportsConfigOptions: boolean;
  supportsModelSwitch: boolean;
  supportsThinkingSwitch: boolean;
  supportsModeSwitch: boolean;
  supportsSlashCommands: boolean;
  supportsQuota: boolean;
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

export function formatConfigOptionCurrentLabel(option: AcpConfigOption | undefined): string {
  if (!option || option.currentValue === undefined || option.currentValue === null) {
    return "—";
  }
  const raw = String(option.currentValue);
  const matched = option.options?.find((o) => o.value === raw);
  return matched?.name || raw;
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

export function probeRuntimeCapabilities(params: {
  runtimeId: string;
  initResponse: AgentInitializeResponse | null;
  configOptions: unknown;
  availableCommands?: AcpAvailableCommand[];
  quotaSupportedHint?: boolean;
}): RuntimeCapabilities {
  const { runtimeId, initResponse, configOptions, availableCommands } = params;
  const caps = (initResponse?.agentCapabilities ?? {}) as Record<string, unknown>;
  const promptCaps = parsePromptCapabilities(caps);
  const parsedOptions = parseAcpConfigOptions(configOptions);
  const meta = extractSessionMeta(parsedOptions);

  const agentInfo = (initResponse as { agentInfo?: { name?: string; version?: string } } | null)?.agentInfo;
  const authMethods = Array.isArray(initResponse?.authMethods)
    ? (initResponse.authMethods as AcpAuthMethod[])
    : [];

  return {
    runtimeId,
    agentName: agentInfo?.name,
    agentVersion: agentInfo?.version,
    protocolVersion: initResponse?.protocolVersion ?? 1,
    supportsResume: hasSessionCapability(caps, "resume") || parseResumeSessionSupported(caps),
    supportsLoad: parseLoadSessionSupported(caps),
    supportsClose: hasSessionCapability(caps, "close"),
    supportsDelete: hasSessionCapability(caps, "delete"),
    supportsListSessions: hasSessionCapability(caps, "list"),
    supportsImages: Boolean(promptCaps.image),
    supportsAudio: Boolean(promptCaps.audio),
    supportsEmbeddedContext: Boolean(promptCaps.embeddedContext),
    supportsCodeMode: supportsCodeMode(caps),
    supportsConfigOptions: parsedOptions.length > 0,
    supportsModelSwitch: Boolean(meta.modelOption && (meta.modelOption.options?.length ?? 0) > 0),
    supportsThinkingSwitch: Boolean(meta.thinkingOption),
    supportsModeSwitch: Boolean(meta.modeOption),
    supportsSlashCommands: Boolean(availableCommands && availableCommands.length > 0),
    supportsQuota:
      params.quotaSupportedHint ??
      (runtimeId === "antigravity-cli" ||
        runtimeId === "codex-acp" ||
        runtimeId === "opencode" ||
        runtimeId === "claude" ||
        runtimeId === "cursor-cli" ||
        runtimeId === "deepseek"),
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
 * Quota probing across runtimes via `AcpClient.getQuota()` (and plugin fallback).
 */
export async function probeQuotaCompat(
  client: AcpClient,
  runtimeId: string,
  sessionId?: string,
): Promise<AcpAgentQuota | null> {
  try {
    const q = await client.getQuota(sessionId);
    if (q) return q;
  } catch {
    // ignore runtime probe failure
  }

  try {
    const plugin = DEFAULT_RUNTIME_REGISTRY.resolve(runtimeId);
    const probed = await plugin.quota?.probeQuota({ sessionId });
    if (probed) return probed;
  } catch {
    // ignore runtime probe failure
  }
  return null;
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
): Promise<{
  ok: boolean;
  error?: string;
  updatedOptions: AcpConfigOption[];
}> {
  const parsed = parseAcpConfigOptions(currentRawOptions);
  const target = parsed.find((o) => o.configId === configId);
  const coerced = coerceConfigValue(target, rawValue);

  const res = await handle.setConfigOption(configId, coerced);
  if (!res.ok) {
    const isModeOption = target?.category === "mode" || configId === "mode";
    const maybeSetMode = (handle as AcpSessionHandle & {
      setMode?: (modeId: string) => Promise<Result<unknown, AppError>>;
    }).setMode;
    if (
      (res.error.code === "ACP_UNSUPPORTED" || res.error.rpcCode === -32601) &&
      isModeOption &&
      typeof maybeSetMode === "function"
    ) {
      const modeRes = await maybeSetMode.call(handle, String(coerced));
      if (modeRes.ok) {
        const updated = parsed.map((opt) =>
          opt.configId === configId ? { ...opt, currentValue: String(coerced) } : opt,
        );
        return { ok: true, updatedOptions: updated };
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
      updatedOptions: parseAcpConfigOptions(respObj.configOptions),
    };
  }

  // Optimistically update local cached option value when server omits full configOptions
  const updated = parsed.map((opt) =>
    opt.configId === configId ? { ...opt, currentValue: coerced } : opt,
  );
  return { ok: true, updatedOptions: updated };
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

const NEXT_ACTION_HINTS: Partial<Record<NonNullable<AppError["nextAction"]>, string>> = {
  authenticate: "请执行 /auth 重新认证后重试",
  check_runtime: "请检查对应运行时 CLI 安装、登录状态或配置",
  check_mcp: "请检查该运行时配置的 MCP 服务状态",
  check_session: "请检查当前会话状态或尝试重连",
  open_new_session: "原会话无法继续，可发送 /new 开启新会话",
  connect: "会话尚未连接，请重连后重试",
  wait: "服务暂时繁忙，请稍后重试",
};

/**
 * Append concise actionable guidance from `@yitom/acp-client@^0.3.1` structured `AppError.nextAction`.
 */
export function formatAcpErrorWithGuidance(error: AppError): string {
  const base = error.message?.trim() || error.code;
  const hint = error.nextAction ? NEXT_ACTION_HINTS[error.nextAction] : undefined;
  if (!hint || base.includes(hint)) return base;
  return `${base}（${hint}）`;
}
