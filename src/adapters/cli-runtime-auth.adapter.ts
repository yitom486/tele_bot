import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type {
  RuntimeAuthLogoutContext,
  RuntimeAuthPort,
  RuntimeAuthStartContext,
  RuntimeAuthStatusContext,
} from "../ports/outbound";
import type {
  RuntimeAuthFlowDto,
  RuntimeAuthStatusDto,
  RuntimeAuthStrategyKindDto,
} from "../shared/contracts";
import {
  isAntigravityRuntimeId,
  omitGatewaySecretEnv,
  withUnifiedRuntimeAuthEnv,
} from "../shared/gateway-env";

const DEFAULT_AUTH_TIMEOUT_MS = 15 * 60_000;
const STATUS_CHECK_TIMEOUT_MS = 15_000;
const LOGOUT_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_TAIL_CHARS = 1400;

const COMMON_USER_BIN_SUBDIRS = [
  join(".local", "bin"),
  join(".bun", "bin"),
  join(".opencode", "bin"),
  join("go", "bin"),
  join(".cargo", "bin"),
  "bin",
] as const;

function resolveHomeDir(env: Record<string, string>): string | null {
  const configured = env.HOME || env.USERPROFILE;
  if (configured) return configured;
  try {
    return homedir() || null;
  } catch {
    return null;
  }
}

function augmentPathWithUserBins(pathValue: string | undefined, home: string | null): string {
  const parts = (pathValue ?? "").split(delimiter).filter(Boolean);
  if (home) {
    for (const subdir of COMMON_USER_BIN_SUBDIRS) {
      const dir = join(home, subdir);
      if (existsSync(dir) && !parts.includes(dir)) parts.push(dir);
    }
  }
  return (
    parts.join(delimiter) ||
    (process.platform === "win32" ? "." : "/usr/local/bin:/usr/bin:/bin")
  );
}

/**
 * Builds the environment for CLI auth subprocesses.
 *
 * Unlike `AcpClient` (which merges `options.env` over `process.env`), `Bun.spawn`
 * replaces the child environment with exactly what we pass. Keep `PATH`, `HOME`,
 * locale and proxy variables intact — without `PATH` even an installed `agy`
 * fails with "Executable not found in $PATH", and without `HOME` OAuth tokens
 * are written to an unintended location.
 *
 * Gateway/deploy secrets are stripped, while Agent API keys are preserved.
 */
export function buildCliAuthEnv(
  extraEnv: Record<string, string | undefined> = {},
  inherited: Record<string, string | undefined> = process.env,
  runtimeId?: string,
): Record<string, string> {
  const normalizedExtra = runtimeId ? withUnifiedRuntimeAuthEnv(runtimeId, extraEnv) : extraEnv;
  const env = omitGatewaySecretEnv({ ...inherited, ...normalizedExtra });
  env.TERM ||= "dumb";
  env.CI ||= "1";

  const home = resolveHomeDir(env);
  if (home) {
    env.HOME ||= home;
    if (process.platform === "win32") env.USERPROFILE ||= home;
  }
  env.PATH = augmentPathWithUserBins(env.PATH, home);
  if (process.platform === "win32") env.PATHEXT ||= ".EXE;.CMD;.BAT;.COM";
  return env;
}

/** Turns low-level spawn failures into actionable remote-login guidance. */
export function formatAuthSpawnError(command: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/not found in \$PATH|ENOENT|no such file or directory/i.test(message)) {
    return `远端未找到「${command || "登录命令"}」可执行文件。请确认远端已安装且服务进程的 PATH 可访问，或在 config.yaml 的 runtimes.overrides 中为该运行时配置 command 绝对路径。`;
  }
  return message;
}

function readOAuthState(urlText?: string): string | null {
  if (!urlText) return null;
  try {
    return new URL(urlText).searchParams.get("state");
  } catch {
    return null;
  }
}

/**
 * Normalizes a pasted authorization code or full OAuth callback URL.
 * Google callback pages often expose both; the CLIs expect the raw `code`.
 */
export function normalizeOAuthCodeInput(
  raw: string,
  expectedAuthUrl?: string,
): { ok: true; code: string } | { ok: false; error: string } {
  let cleaned = raw.trim().replace(/^["'`]+|["'`]+$/g, "");
  if (!cleaned) return { ok: false, error: "请先粘贴授权码或回调链接。" };

  if (/^https?:\/\//i.test(cleaned)) {
    let url: URL;
    try {
      url = new URL(cleaned);
    } catch {
      return { ok: false, error: "无法解析回调链接，请粘贴完整的 http(s) 地址或授权码。" };
    }

    const providerError = url.searchParams.get("error");
    if (providerError) {
      const description = url.searchParams.get("error_description");
      return { ok: false, error: `授权失败：${description || providerError}` };
    }

    const expectedState = readOAuthState(expectedAuthUrl);
    const actualState = url.searchParams.get("state");
    if (expectedState && actualState && expectedState !== actualState) {
      return {
        ok: false,
        error: "回调链接属于另一次登录（state 不匹配），请重新点击登录并使用最新链接。",
      };
    }

    const codeFromQuery = url.searchParams.get("code")?.trim();
    const codeFromHash = url.hash
      ? new URLSearchParams(url.hash.replace(/^#/, "")).get("code")?.trim()
      : null;
    const parsed = codeFromQuery || codeFromHash;
    if (!parsed) {
      return {
        ok: false,
        error: "回调链接中没有 code 参数，请粘贴登录成功后的完整回调 URL。",
      };
    }
    cleaned = parsed;
  }

  if (/[\r\n]/.test(cleaned)) return { ok: false, error: "授权码不能包含换行。" };
  if (cleaned.length > 8192) return { ok: false, error: "授权码异常过长，请确认粘贴内容是否正确。" };
  return { ok: true, code: cleaned };
}

export interface HeadlessAuthStrategy {
  kind: RuntimeAuthStrategyKindDto;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  instruction: string;
  fallbackCommand?: string;
}

/** Strips ANSI CSI / OSC escape sequences for clean UI log tails and URL/code extraction. */
export function stripAnsi(raw: string): string {
  return raw
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\r/g, "");
}

/** Extracts the most likely OAuth / sign-in URL from CLI stdout/stderr. */
export function extractAuthUrl(text: string): string | undefined {
  const cleaned = stripAnsi(text);
  const matches = cleaned.match(/https?:\/\/[^\s"'<>)\]]+/g);
  if (!matches || matches.length === 0) return undefined;
  // Prefer OAuth / auth / device / login URLs over generic docs/homepage links
  const preferred = matches.find((url) =>
    /oauth|accounts\.google|auth\.|login|signin|device|authorize|claude\.ai|anthropic|openai|cursor/i.test(
      url,
    ),
  );
  const picked = (preferred ?? matches[0]).replace(/[.,;:!?]+$/, "");
  return picked || undefined;
}

/**
 * Extracts a one-time device verification code (e.g. `XJZ9-8DQKX`, `ABCD-EFGH`)
 * from device-auth CLI output while avoiding URL query strings or CLI version tags.
 */
export function extractDeviceCode(text: string): string | undefined {
  const cleaned = stripAnsi(text);
  // Remove URLs before scanning so query tokens aren't misread as device codes
  const withoutUrls = cleaned.replace(/https?:\/\/\S+/g, " ");
  const lines = withoutUrls.split("\n");
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    // Standalone code line (e.g. "XJZ9-8DQKX")
    const standalone = line.match(/^([A-Z0-9]{4,5}-[A-Z0-9]{4,5})$/);
    if (standalone) return standalone[1];
    // Inline code after label (e.g. "code: ABCD-1234" or "Enter code ABCD-1234")
    const labeled = line.match(
      /(?:code|码|enter)[^A-Z0-9]{0,16}\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/i,
    );
    if (labeled && /[A-Z]/.test(labeled[1]) && /[0-9A-Z]/.test(labeled[1])) {
      return labeled[1].toUpperCase();
    }
  }
  return undefined;
}

/**
 * Resolves the per-runtime headless remote authentication strategy.
 * Universal core handles ACP native auth first; this table specializes CLI headless flags
 * per runtime and provides a safe interactive terminal fallback for TUI-only CLIs.
 */
export function resolveHeadlessAuthStrategy(
  runtimeId: string,
  configuredCommand?: string,
): HeadlessAuthStrategy {
  const id = runtimeId.trim().toLowerCase();
  const cmd = configuredCommand?.trim();

  if (isAntigravityRuntimeId(id)) {
    const bin = cmd || (process.platform === "win32" ? "agy.exe" : "agy");
    return {
      kind: "oauth_code_paste",
      command: bin,
      args: ["login", "--no-browser"],
      instruction:
        "点「打开登录链接」在手机或电脑浏览器完成 Google 登录（若 Telegram 内置浏览器被 Google 拦截，请复制链接到系统浏览器）。授权后页面会显示授权码，或停留在含 code=… 的回调地址；回到本卡片点「读取剪贴板」或粘贴授权码/完整回调 URL 提交，远端会自动完成登录并重连。",
      fallbackCommand: `${bin} login --no-browser`,
    };
  }

  if (id === "codex-native" || id === "codex-acp" || id === "codex-app-server" || id === "codex") {
    // Always invoke the `codex` CLI binary for device-auth (even if codex-acp wrapper was configured)
    const bin = cmd && !/codex-acp|npx|bunx/i.test(cmd) ? cmd : "codex";
    return {
      kind: "device_code",
      command: bin,
      args: ["login", "--device-auth"],
      instruction:
        "点击上方链接在浏览器中登录 OpenAI，输入下方一次性设备码即可；授权完成后远端会自动检测并重连会话。",
      fallbackCommand: `${bin} login --device-auth`,
    };
  }

  if (id === "claude" || id === "claude-native" || id === "claude-sdk") {
    const bin = cmd && !/claude-agent-acp|npx|bunx/i.test(cmd) ? cmd : "claude";
    return {
      kind: "oauth_code_paste",
      command: bin,
      args: ["auth", "login"],
      env: { BROWSER: "echo", NO_BROWSER: "1" },
      instruction:
        "在浏览器中打开上方链接登录 Anthropic / Claude；若页面给出授权码请粘贴到下方提交，若自动回调则等待完成即可。",
      fallbackCommand: `${bin} auth login`,
    };
  }

  if (id === "opencode") {
    const bin = cmd || "opencode";
    return {
      kind: "cli_interactive",
      instruction:
        "OpenCode 登录为交互式向导（需选择 Provider），点击下方按钮直接跳转到远端终端完成登录，完成后点击「重连」即可。",
      fallbackCommand: `${bin} auth login`,
    };
  }

  if (id === "cursor-cli" || id === "cursor") {
    const bin = cmd || "cursor-agent";
    return {
      kind: "device_code",
      command: bin,
      args: ["login"],
      env: { BROWSER: "echo", NO_BROWSER: "1" },
      instruction:
        "在浏览器中打开上方链接完成 Cursor 账号授权；若命令行未输出外链，可切换到「终端」手动执行登录命令。",
      fallbackCommand: `${bin} login`,
    };
  }

  return {
    kind: cmd ? "cli_interactive" : "unsupported",
    instruction: cmd
      ? "当前自定义运行时未声明非终端 ACP 认证方式，可在远端终端执行登录命令后点击「重连」。"
      : "当前运行时未配置可执行的远程登录方式，请在远端终端完成认证后点击「重连」。",
    ...(cmd ? { fallbackCommand: `${cmd} login` } : {}),
  };
}

/** Resolves the official CLI logout command for a runtime (if any). */
export function resolveLogoutCommand(
  runtimeId: string,
  configuredCommand?: string,
): string[] | null {
  const id = runtimeId.trim().toLowerCase();
  const cmd = configuredCommand?.trim();

  if (isAntigravityRuntimeId(id)) {
    return [cmd || (process.platform === "win32" ? "agy.exe" : "agy"), "logout"];
  }
  if (id === "codex-native" || id === "codex-acp" || id === "codex-app-server" || id === "codex") {
    const bin = cmd && !/codex-acp|npx|bunx/i.test(cmd) ? cmd : "codex";
    return [bin, "logout"];
  }
  if (id === "claude" || id === "claude-native" || id === "claude-sdk") {
    const bin = cmd && !/claude-agent-acp|npx|bunx/i.test(cmd) ? cmd : "claude";
    return [bin, "auth", "logout"];
  }
  if (id === "cursor-cli" || id === "cursor") {
    return [cmd || "cursor-agent", "logout"];
  }
  return null;
}

/** Resolves a quick non-interactive CLI auth status probe command (if supported). */
export function resolveAuthStatusCommand(
  runtimeId: string,
  configuredCommand?: string,
): string[] | null {
  const id = runtimeId.trim().toLowerCase();
  const cmd = configuredCommand?.trim();

  if (isAntigravityRuntimeId(id)) {
    return [cmd || (process.platform === "win32" ? "agy.exe" : "agy"), "login", "--status"];
  }
  if (id === "codex-native" || id === "codex-acp" || id === "codex-app-server" || id === "codex") {
    const bin = cmd && !/codex-acp|npx|bunx/i.test(cmd) ? cmd : "codex";
    return [bin, "login", "status"];
  }
  if (id === "claude" || id === "claude-native" || id === "claude-sdk") {
    const bin = cmd && !/claude-agent-acp|npx|bunx/i.test(cmd) ? cmd : "claude";
    return [bin, "auth", "status"];
  }
  if (id === "cursor-cli" || id === "cursor") {
    return [cmd || "cursor-agent", "status"];
  }
  return null;
}

/** Parses CLI auth status output into a concise account badge + login state. */
export function parseAuthStatusOutput(
  runtimeId: string,
  exitCode: number,
  rawOutput: string,
): RuntimeAuthStatusDto {
  const cleaned = stripAnsi(rawOutput).trim();
  const checkedAt = Date.now();
  const notSignedIn = /not (?:signed|logged) in|no active|unauthenticated|expired/i.test(cleaned);
  const signedInMatch = cleaned.match(/Signed in as\s+([^\s(]+)/i);
  const transient =
    /could not verify saved credentials|oauth2\.googleapis\.com\/token.*(?:eof|timeout)|tls handshake timeout|connection reset|network is unreachable|i\/o timeout|context deadline exceeded/i.test(
      cleaned,
    );
  const loggedIn = !notSignedIn && (exitCode === 0 || Boolean(signedInMatch));

  // Extract email if present (e.g. "Signed in as user@example.com (Google OAuth).")
  const emailMatch = cleaned.match(/\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/);
  let accountLabel: string | undefined = emailMatch?.[1] ?? signedInMatch?.[1];

  if (!accountLabel && loggedIn) {
    const signedInAs = cleaned.match(/(?:signed|logged) in(?: as| using)?\s+([^\n(.]+)/i);
    if (signedInAs?.[1]?.trim()) {
      accountLabel = signedInAs[1].trim().slice(0, 60);
    } else if (/codex/i.test(runtimeId) && /logged in/i.test(cleaned)) {
      accountLabel = "ChatGPT";
    }
  }

  const firstMeaningfulLine = cleaned
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l && !/^warning:/i.test(l));
  const transientLine = cleaned
    .split("\n")
    .map((l) => l.trim())
    .find((l) =>
      /could not verify saved credentials|oauth2\.googleapis\.com\/token.*(?:eof|timeout)|tls handshake timeout|connection reset|network is unreachable|i\/o timeout|context deadline exceeded/i.test(
        l,
      ),
    );
  const probeError =
    (!loggedIn && !notSignedIn && exitCode !== 0) || transient
      ? transientLine?.slice(0, 200) ||
        firstMeaningfulLine?.slice(0, 200) ||
        `状态检测失败 (exit ${exitCode})`
      : undefined;

  return {
    loggedIn,
    ...(accountLabel ? { accountLabel } : {}),
    ...(firstMeaningfulLine ? { detail: firstMeaningfulLine.slice(0, 160) } : {}),
    ...(transient ? { stale: true } : {}),
    ...(probeError ? { error: probeError } : {}),
    checkedAt,
  };
}

interface SpawnedAuthProcess {
  stdout?: ReadableStream<Uint8Array> | null;
  stderr?: ReadableStream<Uint8Array> | null;
  stdin?: { write(data: string | Uint8Array): number | Promise<number>; flush?(): void } | null;
  exited: Promise<number>;
  kill(signal?: number): void;
}

export type AuthProcessSpawner = (opts: {
  cmd: string[];
  cwd: string;
  env: Record<string, string | undefined>;
}) => SpawnedAuthProcess;

const DEFAULT_SPAWNER: AuthProcessSpawner = ({ cmd, cwd, env }) => {
  const proc = Bun.spawn(cmd, {
    cwd,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    stdout: proc.stdout,
    stderr: proc.stderr,
    stdin: proc.stdin,
    exited: proc.exited,
    kill: (signal?: number) => {
      try {
        proc.kill(signal);
      } catch {
        // ignore already exited
      }
    },
  };
};

interface ActiveAuthFlow {
  dto: RuntimeAuthFlowDto;
  proc?: SpawnedAuthProcess;
  timer?: ReturnType<typeof setTimeout>;
  cancelled: boolean;
  onUpdate: (flow: RuntimeAuthFlowDto) => void;
}

/**
 * Driven adapter providing universal ACP + specialized headless CLI remote authentication.
 * Allows users on mobile / another computer to re-authenticate expired sessions running
 * on a remote headless host without needing a local browser on that host.
 */
export class CliRuntimeAuthAdapter implements RuntimeAuthPort {
  private readonly flows = new Map<string, ActiveAuthFlow>();
  private readonly statusCache = new Map<string, RuntimeAuthStatusDto>();
  private readonly statusInFlight = new Map<string, Promise<RuntimeAuthStatusDto | null>>();

  constructor(
    private readonly options: {
      spawner?: AuthProcessSpawner;
      timeoutMs?: number;
    } = {},
  ) {}

  getActiveFlow(sessionId: string): RuntimeAuthFlowDto | null {
    const active = this.flows.get(sessionId);
    return active ? { ...active.dto } : null;
  }

  private async runOneShotCommand(params: {
    runtimeId: string;
    cmd: string[];
    cwd: string;
    extraEnv?: Record<string, string>;
    timeoutMs: number;
  }): Promise<{ ok: boolean; exitCode: number; output: string }> {
    const spawner = this.options.spawner ?? DEFAULT_SPAWNER;
    const childEnv = buildCliAuthEnv(
      {
        ...(params.extraEnv ?? {}),
        TERM: "dumb",
        CI: "1",
      },
      process.env,
      params.runtimeId,
    );

    let proc: SpawnedAuthProcess;
    try {
      proc = spawner({
        cmd: params.cmd,
        cwd: params.cwd || process.cwd(),
        env: childEnv,
      });
    } catch (err) {
      return {
        ok: false,
        exitCode: -1,
        output: formatAuthSpawnError(params.cmd[0] ?? "", err),
      };
    }

    let output = "";
    const readAll = async (stream?: ReadableStream<Uint8Array> | null) => {
      if (!stream) return;
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) output += decoder.decode(value, { stream: true });
        }
        output += decoder.decode();
      } catch {
        // ignore
      } finally {
        reader.releaseLock();
      }
    };

    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<number>((resolve) => {
      timer = setTimeout(() => {
        try {
          proc.kill();
        } catch {
          // ignore
        }
        resolve(124);
      }, params.timeoutMs);
      timer.unref?.();
    });

    const pumps = Promise.all([readAll(proc.stdout), readAll(proc.stderr)]);
    const exitCode = await Promise.race([proc.exited, timeoutPromise]);
    if (timer) clearTimeout(timer);
    await Promise.race([pumps, new Promise((r) => setTimeout(r, 150))]).catch(() => undefined);
    return { ok: exitCode === 0, exitCode, output: stripAnsi(output).trim() };
  }

  async checkStatus(ctx: RuntimeAuthStatusContext): Promise<RuntimeAuthStatusDto | null> {
    const cmd = resolveAuthStatusCommand(ctx.runtimeId, ctx.command);
    if (!cmd) return null;

    const cacheKey = `${ctx.runtimeId}\0${ctx.command ?? ""}`;
    const inFlight = this.statusInFlight.get(cacheKey);
    if (inFlight) return inFlight;

    const task = this.probeStatus(ctx, cmd, cacheKey).finally(() => {
      if (this.statusInFlight.get(cacheKey) === task) {
        this.statusInFlight.delete(cacheKey);
      }
    });
    this.statusInFlight.set(cacheKey, task);
    return task;
  }

  private async probeStatus(
    ctx: RuntimeAuthStatusContext,
    cmd: string[],
    cacheKey: string,
  ): Promise<RuntimeAuthStatusDto | null> {
    const cached = this.statusCache.get(cacheKey);
    const res = await this.runOneShotCommand({
      runtimeId: ctx.runtimeId,
      cmd,
      cwd: ctx.workspaceRoot,
      extraEnv: ctx.extraEnv,
      timeoutMs: STATUS_CHECK_TIMEOUT_MS,
    });

    if (res.exitCode === -1 || res.exitCode === 124) {
      const detail =
        res.exitCode === 124
          ? "状态检测超时（>15s），请稍后重试。"
          : res.output || "状态检测命令启动失败。";
      if (cached) {
        return { ...cached, stale: true, error: detail, checkedAt: Date.now() };
      }
      return { loggedIn: false, error: detail, detail, checkedAt: Date.now() };
    }

    const parsed = parseAuthStatusOutput(ctx.runtimeId, res.exitCode, res.output);
    if (parsed.error) {
      if (cached) {
        return { ...cached, stale: true, error: parsed.error, checkedAt: Date.now() };
      }
      return parsed;
    }

    if (parsed.loggedIn) {
      this.statusCache.set(cacheKey, parsed);
    } else {
      this.statusCache.delete(cacheKey);
    }
    return parsed;
  }

  async logoutCli(
    ctx: RuntimeAuthLogoutContext,
  ): Promise<{ ok: true; detail?: string } | { ok: false; error: string }> {
    let acpLoggedOut = false;
    if (ctx.runAcpLogout) {
      const acpRes = await ctx.runAcpLogout().catch(() => ({
        ok: false as const,
        error: { code: "LOGOUT_FAILED", message: "ACP logout failed" },
      }));
      if (acpRes.ok) {
        acpLoggedOut = true;
      }
    }

    const cmd = resolveLogoutCommand(ctx.runtimeId, ctx.command);
    if (!cmd) {
      if (acpLoggedOut) {
        this.clearStatusCache(ctx.runtimeId);
        return { ok: true, detail: "已通过 ACP 注销当前账号" };
      }
      return { ok: false, error: "当前运行时未提供非交互式注销命令，请在终端中执行注销。" };
    }

    const res = await this.runOneShotCommand({
      runtimeId: ctx.runtimeId,
      cmd,
      cwd: ctx.workspaceRoot,
      extraEnv: ctx.extraEnv,
      timeoutMs: LOGOUT_TIMEOUT_MS,
    });
    if (
      res.ok ||
      (acpLoggedOut && !isAntigravityRuntimeId(ctx.runtimeId)) ||
      /not (?:signed|logged) in|already logged out|no credentials/i.test(res.output)
    ) {
      this.clearStatusCache(ctx.runtimeId);
      return { ok: true, ...(res.output ? { detail: res.output.slice(0, 160) } : {}) };
    }
    if (res.exitCode === -1) return { ok: false, error: res.output };
    if (res.exitCode === 124) {
      return { ok: false, error: "注销命令超时，请稍后重试或在终端执行注销。" };
    }
    return {
      ok: false,
      error: res.output
        ? `注销失败 (${res.exitCode})：${res.output.slice(0, 160)}`
        : `注销命令退出异常 (${res.exitCode})`,
    };
  }

  private emitUpdate(active: ActiveAuthFlow): void {
    active.dto.updatedAt = Math.max(Date.now(), active.dto.updatedAt + 1);
    active.onUpdate({ ...active.dto });
  }

  private clearStatusCache(runtimeId: string): void {
    const prefix = `${runtimeId}\0`;
    for (const key of this.statusCache.keys()) {
      if (key.startsWith(prefix)) this.statusCache.delete(key);
    }
  }

  private cleanupProcess(active: ActiveAuthFlow): void {
    if (active.timer) {
      clearTimeout(active.timer);
      active.timer = undefined;
    }
    if (active.proc) {
      try {
        active.proc.kill();
      } catch {
        // ignore
      }
      active.proc = undefined;
    }
  }

  async startFlow(ctx: RuntimeAuthStartContext): Promise<RuntimeAuthFlowDto> {
    await this.cancelFlow(ctx.sessionId);

    if (ctx.logoutFirst) {
      const logout = await this.logoutCli({
        runtimeId: ctx.runtimeId,
        command: ctx.command,
        workspaceRoot: ctx.workspaceRoot,
        extraEnv: ctx.extraEnv,
        runAcpLogout: ctx.runAcpLogout,
      });
      if (!logout.ok) {
        const dto: RuntimeAuthFlowDto = {
          flowId: randomUUID().slice(0, 12), sessionId: ctx.sessionId,
          runtimeId: ctx.runtimeId, runtimeName: ctx.runtimeName,
          strategy: resolveHeadlessAuthStrategy(ctx.runtimeId, ctx.command).kind,
          status: "failed", error: logout.error, instruction: "注销失败，已停止切换账号。",
          startedAt: Date.now(), updatedAt: Date.now(),
        };
        const active = { dto, cancelled: false, onUpdate: ctx.onUpdate };
        this.flows.set(ctx.sessionId, active);
        this.emitUpdate(active);
        return { ...dto };
      }
    }

    const now = Date.now();
    const flowId = randomUUID().slice(0, 12);

    const complete = async (active: ActiveAuthFlow) => {
      active.dto.needsCodeInput = false;
      delete active.dto.authUrl;
      delete active.dto.deviceCode;
      delete active.dto.outputTail;
      active.dto.instruction = "正在验证会话连接…";
      this.emitUpdate(active);
      try {
        await ctx.onSucceeded?.();
        this.clearStatusCache(ctx.runtimeId);
        active.dto.status = "succeeded";
        active.dto.instruction = "认证已完成，会话已连接。";
      } catch (error) {
        active.dto.status = "failed";
        active.dto.instruction = "会话重连失败，请检查当前账号或重新登录。";
        active.dto.error = error instanceof Error ? error.message : String(error);
      }
      if (!active.cancelled && this.flows.get(ctx.sessionId) === active) this.emitUpdate(active);
    };

    // Antigravity ACP may acknowledge authenticate without starting Google OAuth.
    const nonTerminalMethods = (ctx.acpAuthMethods ?? []).filter(
      (m) => m.id && m.type !== "terminal",
    );
    const chosenNativeMethod = ctx.preferredMethodId
      ? nonTerminalMethods.find((m) => m.id === ctx.preferredMethodId)
      : nonTerminalMethods[0];

    if (!isAntigravityRuntimeId(ctx.runtimeId) && chosenNativeMethod && ctx.runAcpAuthenticate) {
      const dto: RuntimeAuthFlowDto = {
        flowId,
        sessionId: ctx.sessionId,
        runtimeId: ctx.runtimeId,
        runtimeName: ctx.runtimeName,
        strategy: "acp_native",
        status: "awaiting_acp",
        instruction: `正在通过 ACP 原生协议执行「${chosenNativeMethod.name || chosenNativeMethod.id}」认证，若弹出外部授权链接卡片请点击打开…`,
        startedAt: now,
        updatedAt: now,
      };
      const active: ActiveAuthFlow = {
        dto,
        cancelled: false,
        onUpdate: ctx.onUpdate,
      };
      this.flows.set(ctx.sessionId, active);
      this.emitUpdate(active);

      void ctx
        .runAcpAuthenticate(chosenNativeMethod.id)
        .then(async (res) => {
          if (active.cancelled || this.flows.get(ctx.sessionId) !== active) return;
          if (res.ok) {
            await complete(active);
          } else {
            active.dto.status = "failed";
            active.dto.error = res.error.message;
            this.emitUpdate(active);
          }
        })
        .catch((err) => {
          if (active.cancelled || this.flows.get(ctx.sessionId) !== active) return;
          active.dto.status = "failed";
          active.dto.error = err instanceof Error ? err.message : String(err);
          this.emitUpdate(active);
        });

      return { ...dto };
    }

    // Universal Priority #2: Specialized headless CLI strategy table
    const strategy = resolveHeadlessAuthStrategy(ctx.runtimeId, ctx.command);
    if (
      strategy.kind === "cli_interactive" ||
      strategy.kind === "unsupported" ||
      !strategy.command
    ) {
      const dto: RuntimeAuthFlowDto = {
        flowId,
        sessionId: ctx.sessionId,
        runtimeId: ctx.runtimeId,
        runtimeName: ctx.runtimeName,
        strategy: strategy.kind,
        status: "awaiting_acp",
        instruction: strategy.instruction,
        ...(strategy.fallbackCommand ? { fallbackCommand: strategy.fallbackCommand } : {}),
        startedAt: now,
        updatedAt: now,
      };
      const active: ActiveAuthFlow = {
        dto,
        cancelled: false,
        onUpdate: ctx.onUpdate,
      };
      this.flows.set(ctx.sessionId, active);
      this.emitUpdate(active);
      return { ...dto };
    }

    const dto: RuntimeAuthFlowDto = {
      flowId,
      sessionId: ctx.sessionId,
      runtimeId: ctx.runtimeId,
      runtimeName: ctx.runtimeName,
      strategy: strategy.kind,
      status: "starting",
      needsCodeInput: strategy.kind === "oauth_code_paste",
      instruction: "正在向远端 CLI 请求登录链接，请稍候…",
      ...(strategy.fallbackCommand ? { fallbackCommand: strategy.fallbackCommand } : {}),
      startedAt: now,
      updatedAt: now,
    };

    const spawner = this.options.spawner ?? DEFAULT_SPAWNER;
    const childEnv = buildCliAuthEnv(
      {
        ...(ctx.extraEnv ?? {}),
        ...(strategy.env ?? {}),
        TERM: "dumb",
        CI: "1",
      },
      process.env,
      ctx.runtimeId,
    );

    let proc: SpawnedAuthProcess;
    try {
      proc = spawner({
        cmd: [strategy.command, ...(strategy.args ?? [])],
        cwd: ctx.workspaceRoot || process.cwd(),
        env: childEnv,
      });
    } catch (err) {
      dto.status = "failed";
      dto.error = formatAuthSpawnError(strategy.command, err);
      const active: ActiveAuthFlow = { dto, cancelled: false, onUpdate: ctx.onUpdate };
      this.flows.set(ctx.sessionId, active);
      this.emitUpdate(active);
      return { ...dto };
    }

    const active: ActiveAuthFlow = {
      dto,
      proc,
      cancelled: false,
      onUpdate: ctx.onUpdate,
    };
    this.flows.set(ctx.sessionId, active);
    this.emitUpdate(active);

    const timeoutMs = this.options.timeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;
    active.timer = setTimeout(() => {
      if (active.cancelled || this.flows.get(ctx.sessionId) !== active) return;
      active.dto.status = "failed";
      active.dto.error = "远程登录超时（15 分钟内未完成授权），请重新发起。";
      this.cleanupProcess(active);
      this.emitUpdate(active);
    }, timeoutMs);
    active.timer.unref?.();

    let combinedOutput = "";
    const handleChunk = (chunkText: string) => {
      if (active.cancelled || this.flows.get(ctx.sessionId) !== active) return;
      const cleaned = stripAnsi(chunkText);
      if (!cleaned) return;
      combinedOutput = (combinedOutput + cleaned).slice(-8000);
      const tail = combinedOutput.trim().slice(-MAX_OUTPUT_TAIL_CHARS);
      let changed = tail !== active.dto.outputTail;
      active.dto.outputTail = tail;

      const foundUrl = extractAuthUrl(combinedOutput);
      if (foundUrl && foundUrl !== active.dto.authUrl) {
        active.dto.authUrl = foundUrl;
        changed = true;
      }

      const foundCode = strategy.kind === "device_code" ? extractDeviceCode(combinedOutput) : undefined;
      if (foundCode && foundCode !== active.dto.deviceCode) {
        active.dto.deviceCode = foundCode;
        changed = true;
      }

      if (active.dto.status === "starting" && (active.dto.authUrl || active.dto.deviceCode)) {
        if (strategy.kind === "device_code" || active.dto.deviceCode) {
          active.dto.status = "awaiting_device_code";
          active.dto.needsCodeInput = false;
        } else {
          active.dto.status = "awaiting_url_code";
          active.dto.needsCodeInput = true;
        }
        active.dto.instruction = strategy.instruction;
        changed = true;
      }

      // If `agy login --no-browser` asks to select a plan after code exchange, reopen input.
      if (
        strategy.kind === "oauth_code_paste" &&
        !active.dto.needsCodeInput &&
        /select a plan/i.test(cleaned)
      ) {
        active.dto.status = "awaiting_url_code";
        active.dto.needsCodeInput = true;
        active.dto.instruction = "请在下方输入远端输出中提示的套餐编号并提交：";
        changed = true;
      }

      if (changed) {
        this.emitUpdate(active);
      }
    };

    const pumpStream = async (stream?: ReadableStream<Uint8Array> | null) => {
      if (!stream) return;
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) handleChunk(decoder.decode(value, { stream: true }));
        }
        const rest = decoder.decode();
        if (rest) handleChunk(rest);
      } catch {
        // stream closed on cancel/exit
      } finally {
        reader.releaseLock();
      }
    };

    const streamDone = Promise.all([pumpStream(proc.stdout), pumpStream(proc.stderr)]);

    void proc.exited
      .then(async (exitCode) => {
        await streamDone.catch(() => undefined);
        if (active.timer) {
          clearTimeout(active.timer);
          active.timer = undefined;
        }
        active.proc = undefined;
        if (active.cancelled || this.flows.get(ctx.sessionId) !== active) return;

        if (exitCode === 0) {
          await complete(active);
        } else {
          active.dto.status = "failed";
          active.dto.needsCodeInput = false;
          const tailLines = (active.dto.outputTail ?? "")
            .split("\n")
            .map((l) => l.trim())
            .filter(Boolean);
          const lastLine = tailLines[tailLines.length - 1];
          active.dto.error = lastLine
            ? `认证进程退出 (${exitCode})：${lastLine.slice(0, 200)}`
            : `认证进程异常退出 (exit ${exitCode})`;
          this.emitUpdate(active);
        }
      })
      .catch((err) => {
        if (active.cancelled || this.flows.get(ctx.sessionId) !== active) return;
        this.cleanupProcess(active);
        active.dto.status = "failed";
        active.dto.error = err instanceof Error ? err.message : String(err);
        this.emitUpdate(active);
      });

    return { ...dto };
  }

  async submitCode(
    sessionId: string,
    code: string,
  ): Promise<{ ok: true; flow: RuntimeAuthFlowDto } | { ok: false; error: string }> {
    const active = this.flows.get(sessionId);
    if (!active || !active.proc || !active.proc.stdin) {
      return { ok: false, error: "当前没有等待输入授权码的登录流程，请重新点击「开始登录」。" };
    }
    if (!active.dto.needsCodeInput || active.dto.status !== "awaiting_url_code") {
      return { ok: false, error: "当前流程未等待授权码。" };
    }
    const awaitingPlanSelection = /select a plan/i.test(active.dto.outputTail ?? "");
    let cleaned: string;
    if (awaitingPlanSelection) {
      cleaned = code.trim();
      if (!cleaned || /[\r\n]/.test(cleaned)) {
        return { ok: false, error: "请输入有效的选项编号。" };
      }
    } else {
      const normalized = normalizeOAuthCodeInput(code, active.dto.authUrl);
      if (!normalized.ok) return { ok: false, error: normalized.error };
      cleaned = normalized.code;
    }
    try {
      await active.proc.stdin.write(`${cleaned}\n`);
      active.proc.stdin.flush?.();
      active.dto.instruction = "已提交授权码给远端主机，正在换取凭证，请稍候…";
      active.dto.needsCodeInput = false;
      this.emitUpdate(active);
      return { ok: true, flow: { ...active.dto } };
    } catch (err) {
      return {
        ok: false,
        error: `提交授权码失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async cancelFlow(sessionId: string): Promise<boolean> {
    const active = this.flows.get(sessionId);
    if (!active) return false;
    active.cancelled = true;
    this.cleanupProcess(active);
    this.flows.delete(sessionId);
    if (
      active.dto.status !== "succeeded" &&
      active.dto.status !== "failed" &&
      active.dto.status !== "cancelled"
    ) {
      active.dto.status = "cancelled";
      active.dto.needsCodeInput = false;
      active.dto.instruction = "已取消远程登录流程。";
      this.emitUpdate(active);
    }
    return true;
  }

  disposeAll(): void {
    for (const [sessionId, active] of this.flows) {
      active.cancelled = true;
      this.cleanupProcess(active);
      this.flows.delete(sessionId);
    }
  }
}
