import type { Subprocess } from "bun";
import type { TerminalClientSink, TerminalPort } from "../ports/outbound";
import { omitGatewaySecretEnv } from "../shared/gateway-env";

const MAX_HISTORY_BYTES = 64 * 1024;
const MAX_CONCURRENT_TERMINALS = 8;
const DETACHED_IDLE_TTL_MS = 15 * 60_000;

interface ActivePtySession {
  sessionId: string;
  cwd: string;
  cols: number;
  rows: number;
  terminal: Bun.Terminal;
  proc: Subprocess;
  clients: Map<string, TerminalClientSink>;
  history: string;
  exited: boolean;
  lastActivityAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

function clampCols(n: number | undefined): number {
  const v = Number.isFinite(n) ? Math.round(Number(n)) : 80;
  return Math.max(20, Math.min(400, v));
}

function clampRows(n: number | undefined): number {
  const v = Number.isFinite(n) ? Math.round(Number(n)) : 24;
  return Math.max(5, Math.min(160, v));
}

export function buildSanitizedTerminalEnv(
  source: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const env = omitGatewaySecretEnv(source);
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  return env;
}

/**
 * Driven adapter providing native POSIX PTY sessions via Bun.Terminal scoped per session workspace.
 */
export class BunTerminalAdapter implements TerminalPort {
  private readonly sessions = new Map<string, ActivePtySession>();

  private appendHistory(entry: ActivePtySession, chunk: string): void {
    const combined = entry.history + chunk;
    entry.history =
      combined.length > MAX_HISTORY_BYTES
        ? combined.slice(combined.length - MAX_HISTORY_BYTES)
        : combined;
  }

  private clearIdleTimer(entry: ActivePtySession): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  private scheduleIdleReap(entry: ActivePtySession): void {
    this.clearIdleTimer(entry);
    if (entry.clients.size > 0) return;
    entry.idleTimer = setTimeout(() => {
      if (entry.clients.size === 0) {
        this.disposeSession(entry.sessionId);
      }
    }, DETACHED_IDLE_TTL_MS);
    entry.idleTimer.unref?.();
  }

  private spawnSession(
    sessionId: string,
    cwd: string,
    cols: number,
    rows: number,
    existingClients?: Map<string, TerminalClientSink>,
  ): ActivePtySession {
    const shell = process.env.SHELL || "/bin/bash";
    const clients = existingClients ?? new Map<string, TerminalClientSink>();

    let entryRef: ActivePtySession | null = null;
    const terminal = new Bun.Terminal({
      cols,
      rows,
      data: (_term, data) => {
        const text = Buffer.from(data).toString("utf8");
        if (entryRef) {
          entryRef.lastActivityAt = Date.now();
          this.appendHistory(entryRef, text);
        }
        for (const sink of clients.values()) {
          try {
            sink.onOutput(text);
          } catch {
            // ignore sink failure
          }
        }
      },
    });

    // Interactive (-i) keeps TUI-friendly shell features. Avoid login (-l),
    // which sources profile files that may re-export gateway secrets.
    // Interactive rc files (bashrc/zshrc) can still re-introduce secrets;
    // that residual risk is documented rather than disabling the user's shell.
    const proc = Bun.spawn([shell, "-i"], {
      terminal,
      cwd,
      env: buildSanitizedTerminalEnv(),
    });

    const entry: ActivePtySession = {
      sessionId,
      cwd,
      cols,
      rows,
      terminal,
      proc,
      clients,
      history: "",
      exited: false,
      lastActivityAt: Date.now(),
      idleTimer: null,
    };
    entryRef = entry;

    void proc.exited
      .then((code) => {
        entry.exited = true;
        try {
          terminal.close();
        } catch {
          // ignore
        }
        for (const sink of clients.values()) {
          try {
            sink.onExit(code);
          } catch {
            // ignore
          }
        }
      })
      .catch(() => {
        entry.exited = true;
      });

    this.sessions.set(sessionId, entry);
    return entry;
  }

  private ensureCapacityForNewSession(): void {
    if (this.sessions.size < MAX_CONCURRENT_TERMINALS) return;
    // Evict oldest detached session first, then oldest overall
    const sorted = [...this.sessions.values()].sort((a, b) => a.lastActivityAt - b.lastActivityAt);
    const detached = sorted.find((s) => s.clients.size === 0);
    if (detached) {
      this.disposeSession(detached.sessionId);
      return;
    }
    throw new Error(`最多同时打开 ${MAX_CONCURRENT_TERMINALS} 个终端会话，请关闭闲置终端后重试`);
  }

  attach(params: {
    sessionId: string;
    clientId: string;
    cwd: string;
    cols?: number;
    rows?: number;
    sink: TerminalClientSink;
  }): { cwd: string; cols: number; rows: number; history: string } {
    const cols = clampCols(params.cols);
    const rows = clampRows(params.rows);
    let entry = this.sessions.get(params.sessionId);

    if (!entry || entry.exited || entry.cwd !== params.cwd) {
      const preserved = entry ? new Map(entry.clients) : undefined;
      if (entry) {
        this.destroyEntryOnly(entry);
      } else {
        this.ensureCapacityForNewSession();
      }
      entry = this.spawnSession(params.sessionId, params.cwd, cols, rows, preserved);
    } else if (cols !== entry.cols || rows !== entry.rows) {
      this.resize(params.sessionId, cols, rows);
    }

    this.clearIdleTimer(entry);
    entry.lastActivityAt = Date.now();
    entry.clients.set(params.clientId, params.sink);
    return {
      cwd: entry.cwd,
      cols: entry.cols,
      rows: entry.rows,
      history: entry.history,
    };
  }

  write(sessionId: string, data: string): void {
    const entry = this.sessions.get(sessionId);
    if (!entry || entry.exited) return;
    entry.lastActivityAt = Date.now();
    entry.terminal.write(data);
  }

  resize(sessionId: string, cols: number, rows: number): void {
    const entry = this.sessions.get(sessionId);
    if (!entry || entry.exited) return;
    const c = clampCols(cols);
    const r = clampRows(rows);
    entry.cols = c;
    entry.rows = r;
    entry.terminal.resize(c, r);
  }

  restart(sessionId: string, cwd: string): { cwd: string; cols: number; rows: number } {
    const prev = this.sessions.get(sessionId);
    const cols = prev?.cols ?? 80;
    const rows = prev?.rows ?? 24;
    const clients = prev ? new Map(prev.clients) : undefined;
    if (prev) {
      this.destroyEntryOnly(prev);
    } else {
      this.ensureCapacityForNewSession();
    }
    const fresh = this.spawnSession(sessionId, cwd, cols, rows, clients);
    return { cwd: fresh.cwd, cols: fresh.cols, rows: fresh.rows };
  }

  detach(sessionId: string, clientId: string): void {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    entry.clients.delete(clientId);
    this.scheduleIdleReap(entry);
  }

  private destroyEntryOnly(entry: ActivePtySession): void {
    this.clearIdleTimer(entry);
    this.sessions.delete(entry.sessionId);
    try {
      entry.terminal.close();
    } catch {
      // ignore
    }
    try {
      entry.proc.kill();
    } catch {
      // ignore
    }
  }

  disposeSession(sessionId: string): void {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    entry.clients.clear();
    this.destroyEntryOnly(entry);
  }

  disposeAll(): void {
    for (const id of [...this.sessions.keys()]) {
      this.disposeSession(id);
    }
  }
}
