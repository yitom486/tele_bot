import { randomUUID } from "node:crypto";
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
import { acpClientEnvWithGatewaySecretsRemoved } from "../shared/gateway-env";

const DEFAULT_AUTH_TIMEOUT_MS = 15 * 60_000;
const STATUS_CHECK_TIMEOUT_MS = 6_000;
const LOGOUT_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_TAIL_CHARS = 1400;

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

  if (id === "antigravity-cli" || id === "agy") {
    const bin = cmd || (process.platform === "win32" ? "agy.exe" : "agy");
    return {
      kind: "oauth_code_paste",
      command: bin,
      args: ["login", "--no-browser"],
      instruction:
        "在手机或当前电脑浏览器中打开上方链接登录 Google，复制页面给出的授权码（或完整回调 URL）粘贴到下方并提交。",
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

  if (id === "antigravity-cli" || id === "agy") {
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

  if (id === "antigravity-cli" || id === "agy") {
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
  const loggedIn = exitCode === 0 && !notSignedIn;

  // Extract email if present (e.g. "Signed in as user@example.com (Google OAuth).")
  const emailMatch = cleaned.match(/\b([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/);
  let accountLabel: string | undefined = emailMatch?.[1];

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

  return {
    loggedIn,
    ...(accountLabel ? { accountLabel } : {}),
    ...(firstMeaningfulLine ? { detail: firstMeaningfulLine.slice(0, 160) } : {}),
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
    cmd: string[];
    cwd: string;
    extraEnv?: Record<string, string>;
    timeoutMs: number;
  }): Promise<{ ok: boolean; exitCode: number; output: string }> {
    const spawner = this.options.spawner ?? DEFAULT_SPAWNER;
    const childEnv = acpClientEnvWithGatewaySecretsRemoved(
      {
        ...(params.extraEnv ?? {}),
        TERM: "dumb",
        CI: "1",
      },
      process.env,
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
        output: err instanceof Error ? err.message : String(err),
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
    const res = await this.runOneShotCommand({
      cmd,
      cwd: ctx.workspaceRoot,
      extraEnv: ctx.extraEnv,
      timeoutMs: STATUS_CHECK_TIMEOUT_MS,
    });
    if (res.exitCode === -1 || res.exitCode === 124) {
      return null;
    }
    return parseAuthStatusOutput(ctx.runtimeId, res.exitCode, res.output);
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
        return { ok: true, detail: "已通过 ACP 注销当前账号" };
      }
      return { ok: false, error: "当前运行时未提供非交互式注销命令，请在终端中执行注销。" };
    }

    const res = await this.runOneShotCommand({
      cmd,
      cwd: ctx.workspaceRoot,
      extraEnv: ctx.extraEnv,
      timeoutMs: LOGOUT_TIMEOUT_MS,
    });
    if (res.ok || acpLoggedOut || /not (?:signed|logged) in|already logged out|no credentials/i.test(res.output)) {
      return { ok: true, ...(res.output ? { detail: res.output.slice(0, 160) } : {}) };
    }
    return {
      ok: false,
      error: res.output
        ? `注销失败 (${res.exitCode})：${res.output.slice(0, 160)}`
        : `注销命令退出异常 (${res.exitCode})`,
    };
  }

  private emitUpdate(active: ActiveAuthFlow): void {
    active.dto.updatedAt = Date.now();
    active.onUpdate({ ...active.dto });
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
      await this.logoutCli({
        runtimeId: ctx.runtimeId,
        command: ctx.command,
        workspaceRoot: ctx.workspaceRoot,
        extraEnv: ctx.extraEnv,
        runAcpLogout: ctx.runAcpLogout,
      }).catch(() => undefined);
    }

    const now = Date.now();
    const flowId = randomUUID().slice(0, 12);

    // Universal Priority #1: Native ACP non-terminal authenticate(methodId)
    const nonTerminalMethods = (ctx.acpAuthMethods ?? []).filter(
      (m) => m.id && m.type !== "terminal",
    );
    const chosenNativeMethod = ctx.preferredMethodId
      ? nonTerminalMethods.find((m) => m.id === ctx.preferredMethodId)
      : nonTerminalMethods[0];

    if (chosenNativeMethod && ctx.runAcpAuthenticate) {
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
            active.dto.status = "succeeded";
            active.dto.instruction = "ACP 原生认证成功，正在重连会话…";
            this.emitUpdate(active);
            await ctx.onSucceeded?.();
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
    const childEnv = acpClientEnvWithGatewaySecretsRemoved(
      {
        ...(ctx.extraEnv ?? {}),
        ...(strategy.env ?? {}),
        TERM: "dumb",
        CI: "1",
      },
      process.env,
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
      dto.error = `启动远端登录命令失败 (${strategy.command}): ${err instanceof Error ? err.message : String(err)}`;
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

      const foundCode = extractDeviceCode(combinedOutput);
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
          active.dto.status = "succeeded";
          active.dto.needsCodeInput = false;
          active.dto.instruction = "远端认证已完成，正在自动重连会话…";
          this.emitUpdate(active);
          await ctx.onSucceeded?.();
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
    const cleaned = code.trim();
    if (!cleaned) {
      return { ok: false, error: "请先粘贴授权码或回调链接。" };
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
