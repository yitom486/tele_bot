import { DEFAULT_INIT_DATA_MAX_AGE_SEC } from "../shared/web-auth";
import { z } from "zod";

export const ApprovalModeSchema = z.enum(["auto_all", "auto_readonly", "ask"]);
export type ApprovalMode = z.infer<typeof ApprovalModeSchema>;

export const CodeModeSchema = z.enum(["on", "off"]);
export type CodeModeSetting = z.infer<typeof CodeModeSchema>;

export const ConfigurationScopeSchema = z.enum(["overlay", "session"]);
export type ConfigurationScopeSetting = z.infer<typeof ConfigurationScopeSchema>;

export const ProxySettingsSchema = z.object({
  enabled: z.boolean().default(false),
  host: z.string().default("127.0.0.1"),
  port: z.number().int().positive().default(7890),
});

export const ResourcesConfigSchema = z.object({
  directory: z.string().min(1),
  configurationScope: ConfigurationScopeSchema.default("overlay"),
  attachSkillsMcp: z.boolean().default(true),
});

export const McpServerConfigSchema = z.record(z.unknown());

export const ElicitationCapabilitiesSchema = z.object({
  form: z.boolean().optional(),
  url: z.boolean().optional(),
});

export const HostCapabilitiesSchema = z.object({
  readTextFile: z.boolean().optional(),
  writeTextFile: z.boolean().optional(),
  terminal: z.boolean().optional(),
  elicitation: ElicitationCapabilitiesSchema.optional(),
});
export type HostCapabilitiesConfig = z.infer<typeof HostCapabilitiesSchema>;

export const TerminalEnvConfigSchema = z.object({
  policy: z.enum(["inherit", "minimal"]).default("inherit"),
  allowedEnvKeys: z.array(z.string().min(1)).default([]),
  blockedEnvKeys: z.array(z.string().min(1)).default([]),
});
export type TerminalEnvConfig = z.infer<typeof TerminalEnvConfigSchema>;

export const RuntimeOverrideSchema = z.object({
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  command: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  requiredEnvKeys: z.array(z.string()).optional(),
  authHint: z.string().optional(),
  env: z.record(z.string()).default({}),
  proxy: ProxySettingsSchema.partial().optional(),
  resources: ResourcesConfigSchema.optional(),
  hostCapabilities: HostCapabilitiesSchema.optional(),
  terminalEnv: TerminalEnvConfigSchema.optional(),
  maxReadBytes: z.number().int().positive().optional(),
  mcpServers: z.array(McpServerConfigSchema).default([]),
  codeMode: CodeModeSchema.optional(),
  isolatedCodexCodeModeHome: z.boolean().optional(),
  defaultConfigOptions: z.record(z.union([z.string(), z.boolean()])).default({}),
});
export type RuntimeOverrideConfig = z.infer<typeof RuntimeOverrideSchema>;

export const TelegramConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    botToken: z.string().default(""),
    allowedUserIds: z.array(z.number().int().positive()).default([]),
    enableTopicSidebar: z.boolean().default(true),
    streamThrottleMs: z.number().int().min(50).max(5000).default(250),
    draftHeartbeatMs: z.number().int().min(3000).max(25000).default(15000),
    preferRichMessages: z.boolean().default(true),
    preferWidgetPanel: z.boolean().default(true),
    longTaskNotifyAfterSec: z.number().int().min(0).default(45),
    quietShortReplies: z.boolean().default(false),
    renderMermaidDiagrams: z.boolean().default(true),
    mermaidTheme: z.enum(["dark", "light"]).default("dark"),
    chromeExecutablePath: z.string().optional(),
    replyKeyboardQuickBar: z.boolean().default(false),
  })
  .superRefine((val, ctx) => {
    if (!val.enabled) return;
    if (!val.botToken.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["botToken"],
        message: "telegram.botToken or TELEGRAM_BOT_TOKEN is required when telegram.enabled is true",
      });
    }
    if (val.allowedUserIds.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["allowedUserIds"],
        message: "telegram.allowedUserIds must contain at least one Telegram user ID when telegram.enabled is true",
      });
    }
  });

export const MediaSttConfigSchema = z.object({
  enabled: z.boolean().default(false),
  provider: z.enum(["openai_compatible", "gemini", "command"]).default("openai_compatible"),
  /** Base URL (OpenAI-compatible e.g. https://api.openai.com/v1 or Gemini e.g. https://generativelanguage.googleapis.com/v1beta). */
  baseUrl: z.string().trim().optional(),
  apiKey: z.string().trim().optional(),
  /** Small transcription model name (e.g. gemini-3.5-flash-lite, gpt-4o-mini-transcribe, whisper-large-v3-turbo, FunAudioLLM/SenseVoiceSmall). */
  model: z.string().trim().default("whisper-1"),
  /** Optional ISO-639-1 language hint (e.g. zh, en). */
  language: z.string().trim().optional(),
  /** Local CLI binary for provider="command" (e.g. whisper-cli, faster-whisper). */
  command: z.string().trim().optional(),
  /** CLI arguments; `{file}` is replaced with the audio file path. */
  args: z.array(z.string()).default([]),
  timeoutMs: z.number().int().min(3_000).max(180_000).default(30_000),
  /** When true, also transcribe voice messages even if the model supports native audio. */
  alwaysTranscribe: z.boolean().default(false),
});
export type MediaSttConfig = z.infer<typeof MediaSttConfigSchema>;

export const MediaConfigSchema = z.object({
  renderMermaidDiagrams: z.boolean().optional(),
  mermaidTheme: z.enum(["dark", "light"]).optional(),
  stt: MediaSttConfigSchema.default({}),
});

export const WorkspacesConfigSchema = z.object({
  defaultWorkspace: z.string().min(1).default(process.cwd()),
  presets: z.record(z.string().min(1)).default({}),
  allowCustomPaths: z.boolean().default(true),
  allowedRoots: z.array(z.string().min(1)).default([]),
});

export const RuntimesConfigSchema = z.object({
  defaultRuntime: z.string().min(1).default("antigravity-cli"),
  enabled: z
    .array(z.string().min(1))
    .min(1)
    .default(["antigravity-cli", "opencode", "codex-native", "claude", "cursor-cli"]),
  overrides: z.record(RuntimeOverrideSchema).default({}),
});

export const SessionConfigSchema = z.object({
  defaultApprovalMode: ApprovalModeSchema.default("auto_all"),
  idleTimeoutMs: z.number().int().min(60000).default(1_800_000),
  pressureIdleTimeoutMs: z.union([z.literal(0), z.number().int().min(60_000)]).default(0),
  buildJobs: z.number().int().min(0).max(256).default(0),
  agentMemoryHighMiB: z.union([z.literal(0), z.number().int().min(128).max(1_048_576)]).default(0),
  healthCheckIntervalMs: z.number().int().min(5000).default(60_000),
  requestTimeoutMs: z.number().int().min(5000).default(120_000),
  promptIdleTimeoutMs: z.number().int().min(0).default(1_800_000),
  promptMaxDurationMs: z.number().int().min(0).default(0),
  dataDir: z.string().min(1).default("./data"),
  perTopicIsolation: z.boolean().default(true),
  showThinkingDefault: z.boolean().default(false),
  showToolsDefault: z.boolean().default(false),
  maxSavedTurnsPerSession: z.number().int().min(10).max(1000).default(100),
  defaultCodeMode: CodeModeSchema.default("on"),
  reuseWarmProcess: z.boolean().default(false),
});

export const McpOrchestrationModeSchema = z.enum(["off", "read-only", "full"]);
export type McpOrchestrationMode = z.infer<typeof McpOrchestrationModeSchema>;

export const McpCodemodeConfigSchema = z.object({
  timeoutMs: z.number().int().min(1_000).max(300_000).default(30_000),
  maxConcurrentTools: z.number().int().min(1).max(32).default(8),
  maxWorkers: z.number().int().min(1).max(16).default(4),
  maxResultChars: z.number().int().min(1_024).max(200_000).default(32_000),
  discoveryTimeoutMs: z.number().int().min(1_000).max(120_000).default(15_000),
});
export type McpCodemodeConfig = z.infer<typeof McpCodemodeConfigSchema>;

export const McpPlatformConfigSchema = z.object({
  servers: z.array(McpServerConfigSchema).default([]),
  orchestrationMode: McpOrchestrationModeSchema.default("off"),
  codemode: McpCodemodeConfigSchema.default({}),
});
export type McpPlatformConfig = z.infer<typeof McpPlatformConfigSchema>;

const HttpsOrigin = z.string().trim().refine((value) => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && (value === url.origin || value === url.origin + "/");
  } catch {
    return false;
  }
}, "Expected a canonical HTTPS origin without credentials, path, query or fragment")
  .transform((value) => new URL(value).origin);

const TurnUrl = z.string().trim().max(512).refine((value) => {
  const match = /^(turns?):(\[[a-fA-F0-9:.]+\]|[a-zA-Z0-9.-]+)(?::(\d{1,5}))?(?:\?transport=(tcp|udp))?$/.exec(value);
  if (!match || (match[1] === "turns" && match[4] === "udp")) return false;
  if (match[3] && (Number(match[3]) < 1 || Number(match[3]) > 65535)) return false;
  try {
    return Boolean(new URL("https://" + match[2]).hostname);
  } catch {
    return false;
  }
}, "Use a TURN URI with no embedded credentials, e.g. turns:relay.example.com:443?transport=tcp");

export const WebRtcConfigSchema = z.object({
  turn: z.object({
    urls: z.array(TurnUrl).min(1).max(8),
    ttlSeconds: z.number().int().min(300).max(86400).default(3600),
  }).strict().optional(),
  enabled: z.boolean().default(false),
  sidecarUrl: z.string().trim().default("http://127.0.0.1:18990"),
  autoStart: z.boolean().default(true),
  binaryPath: z.string().trim().optional(),
  stunServers: z
    .array(z.string().trim().min(1))
    .default([
      "stun:stun.miwifi.com:3478",
      "stun:stun.chat.bilibili.com:3478",
      "stun:stun.hitv.com:3478",
    ]),
});
export type WebRtcConfig = z.infer<typeof WebRtcConfigSchema>;

export const WebAppConfigSchema = z.object({
  enabled: z.boolean().default(true),
  host: z.string().default("127.0.0.1"),
  port: z.number().int().min(1).max(65535).default(8788),
  publicUrl: z.string().default(""),
  directOrigins: z.object({
    lan: HttpsOrigin.optional(),
    tailscale: HttpsOrigin.optional(),
    easytier: HttpsOrigin.optional(),
  }).strict().optional(),
  webrtc: WebRtcConfigSchema.default({}),
  setMenuButton: z.boolean().default(true),
  enableTerminal: z.boolean().default(true),
  initDataMaxAgeSec: z.number().int().min(60).max(DEFAULT_INIT_DATA_MAX_AGE_SEC).default(DEFAULT_INIT_DATA_MAX_AGE_SEC),
  allowedPrincipals: z.array(z.string().min(1)).default([]),
  devBypassUserId: z.number().int().positive().optional(),
  devBypassPrincipalId: z.string().min(1).optional(),
}).superRefine((cfg, ctx) => {
  if (cfg.webrtc.turn && (cfg.devBypassUserId || cfg.devBypassPrincipalId)) {
    ctx.addIssue({ code: "custom", path: ["webrtc", "turn"], message: "Disable devBypass before enabling TURN" });
  }
  if (!cfg.directOrigins) return;
  const origins = Object.values(cfg.directOrigins).filter(Boolean);
  const entry = HttpsOrigin.safeParse(cfg.publicUrl);
  if (!entry.success || !origins.length || new Set([entry.data, ...origins]).size !== origins.length + 1) {
    ctx.addIssue({ code: "custom", path: ["directOrigins"], message: "Provide distinct HTTPS origins for publicUrl and at least one direct route" });
  }
  if (cfg.devBypassPrincipalId || cfg.devBypassUserId) {
    ctx.addIssue({ code: "custom", path: ["directOrigins"], message: "Disable devBypass before enabling direct routes" });
  }
});

export const WebhookConfigSchema = z.object({
  enabled: z.boolean().default(false),
  host: z.string().default("127.0.0.1"),
  port: z.number().int().min(1).max(65535).default(8787),
  secret: z.string().optional(),
});

export const NotificationsConfigSchema = z.object({
  notifyOnDisconnect: z.boolean().default(true),
  notifyOnError: z.boolean().default(true),
  notifyOnQuotaWarning: z.boolean().default(true),
  webhook: WebhookConfigSchema.default({}),
});

export const RuntimeHostConfigSchema = z.object({
  mode: z.enum(["in_process", "worker_socket"]).default("in_process"),
  socketPath: z.string().optional(),
  requestTimeoutMs: z.number().int().min(5_000).default(120_000),
  reconnectIntervalMs: z.number().int().min(200).max(30_000).default(1_000),
});
export type RuntimeHostConfig = z.infer<typeof RuntimeHostConfigSchema>;

const NodeName = z.string().trim().min(1).max(32);
const OperationsKey = z.string().regex(/^[A-Za-z0-9_-]{32,128}$/, "Expected a 32–128 character operations key");
const PeerOrigin = z.union([HttpsOrigin, z.string().regex(/^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?$/)
  .refine(value => URL.canParse(value), "Invalid loopback origin")]);

const ServiceUrl = z.string().trim().max(2048).refine(value => {
  if (!URL.canParse(value) || /[?#]/.test(value)) return false;
  const url = new URL(value);
  return !url.username && !url.password && PeerOrigin.safeParse(url.origin).success
    && (url.protocol === "https:" || url.protocol === "http:");
}, "Expected an HTTPS or loopback HTTP health URL without credentials, query or fragment");

const ProbePath = z.string().min(1).max(4096).regex(/^\/[^\0]*$/, "Expected an absolute local path");
const ServiceTarget = z.union([
  z.object({
    name: NodeName, kind: z.literal("tls"),
    origin: HttpsOrigin.refine(value => {
      const host = new URL(value).hostname;
      return host.includes(".") && /^[a-z0-9.-]+[a-z]$/i.test(host);
    }, "Expected an HTTPS origin with a DNS hostname"),
    managedBy: z.enum(["cloudflare", "self"]).default("self"),
    warnDays: z.number().int().min(1).max(90).optional(),
  }).strict(),
  z.object({
    name: NodeName, kind: z.literal("disk"), path: ProbePath.default("/"),
    warnPercent: z.number().min(1).max(100).default(90),
  }).strict(),
  z.object({name: NodeName,kind:z.literal("sqlite"),path:ProbePath}).strict(),
  z.object({name: NodeName,kind:z.literal("redis"),port:z.number().int().min(1).max(65535).default(6379)}).strict(),
  z.object({ name: NodeName, kind: z.literal("http").default("http"), url: ServiceUrl }).strict(),
  z.object({
    name: NodeName,
    kind: z.literal("systemd"),
    unit: z.string().max(255).regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.:@-]*\.service$/),
    scope: z.enum(["user", "system"]).default("user"),
  }).strict(),
  z.object({
    name: NodeName,
    kind: z.literal("docker"),
    container: z.string().max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/),
  }).strict(),
]);
export type ServiceTarget = z.infer<typeof ServiceTarget>;

export const OperationsSchema = z.object({
  services: z.array(ServiceTarget).max(8).default([]),
  mcp: z.boolean().default(false),
  name: NodeName.default("本机"),
  principals: z.array(z.string().trim().min(1)).default([]),
  readKey: OperationsKey.optional(),
  peers: z.array(z.object({ name: NodeName, origin: PeerOrigin, key: OperationsKey }).strict()).max(8).default([]),
  thresholds: z.object({
    cpu: z.number().min(1).max(100).default(90),
    memory: z.number().min(1).max(100).default(90),
  }).strict().default({}),
}).strict().refine(v => {
  const names = [v.name, ...v.peers.map(p => p.name), ...v.services.map(s => s.name)];
  return new Set(names).size === names.length;
}, "Operations node and service names must be unique").refine(
  v => v.principals.length > 0 || (!v.peers.length && !v.services.length && !v.mcp),
  "Monitoring peers, services or enabling MCP requires operations principals");
export type OperationsConfig = z.infer<typeof OperationsSchema>;

export const AppConfigSchema = z.object({
  operations: OperationsSchema.optional(),
  telegram: TelegramConfigSchema.default({ enabled: false }),
  media: MediaConfigSchema.default({}),
  workspaces: WorkspacesConfigSchema.default({}),
  runtimes: RuntimesConfigSchema.default({}),
  runtimeHost: RuntimeHostConfigSchema.default({}),
  mcp: McpPlatformConfigSchema.default({}),
  session: SessionConfigSchema.default({}),
  notifications: NotificationsConfigSchema.default({}),
  webapp: WebAppConfigSchema.default({}),
});

export type AppConfig = z.infer<typeof AppConfigSchema>;
