import { methods } from "@agentclientprotocol/sdk";
import type { InitializeResponse } from "@agentclientprotocol/sdk";
import {
  AcpClient,
  AcpSessionHandle,
  findModelConfigOption,
  getAcpRuntimeAdapter,
  parseAcpConfigOptions,
  parseLoadSessionSupported,
  parsePromptCapabilities,
  parseResumeSessionSupported,
  pickAllowOptionId,
  sdkRequest,
  supportsCodeMode,
  type AcpAgentQuota,
  type AcpAuthMethod,
  type AcpAvailableCommand,
  type AcpConfigOption,
  type AcpPermissionOutcome,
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
  initResponse: InitializeResponse | null;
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
    supportsResume: parseResumeSessionSupported(caps),
    supportsLoad: parseLoadSessionSupported(caps),
    supportsImages: Boolean(promptCaps.image),
    supportsAudio: Boolean(promptCaps.audio),
    supportsEmbeddedContext: Boolean(promptCaps.embeddedContext),
    supportsCodeMode: supportsCodeMode(caps),
    supportsConfigOptions: parsedOptions.length > 0,
    supportsModelSwitch: Boolean(meta.modelOption && (meta.modelOption.options?.length ?? 0) > 0),
    supportsThinkingSwitch: Boolean(meta.thinkingOption),
    supportsModeSwitch: Boolean(meta.modeOption),
    supportsSlashCommands: Boolean(availableCommands && availableCommands.length > 0),
    supportsQuota: params.quotaSupportedHint ?? (runtimeId === "antigravity-cli" || runtimeId === "agy" || runtimeId === "codex-acp" || runtimeId === "opencode" || runtimeId === "claude" || runtimeId === "cursor-cli" || runtimeId === "deepseek"),
    authMethods,
  };
}

/**
 * Compatibility wrapper for ACP authentication:
 * Uses `client.authenticate(methodId)` when present (0.1.15+),
 * otherwise falls back to `sdkRequest(client.agent, methods.agent.authenticate, { methodId })` on 0.1.14.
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
  if (!client.agent || !client.isConnected) {
    return { ok: false, error: { code: "ACP_NOT_CONNECTED", message: "尚未连接到 Agent 服务端" } };
  }
  try {
    await sdkRequest(client.agent, methods.agent.authenticate, { methodId });
    return { ok: true, value: undefined };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: { code: "ACP_PROTOCOL_ERROR", message } };
  }
}

/**
 * Compatibility wrapper for quota probing across runtimes:
 * Falls back to `probeAgyQuota` when `antigravity-cli` lacks a built-in probe on 0.1.14.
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

  if (runtimeId === "antigravity-cli") {
    try {
      const agyQuota = await getAcpRuntimeAdapter("agy").probeQuota?.({ sessionId });
      if (agyQuota) {
        return { ...agyQuota, runtimeId: "antigravity-cli" };
      }
    } catch {
      // ignore if local Antigravity IDE language server isn't running
    }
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
