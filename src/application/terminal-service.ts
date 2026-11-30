import type { AppConfig } from "../config/schema";
import { SessionAccessDeniedError, SessionNotFoundError, type PrincipalId } from "../domain/models";
import { isSessionOwnedByUser } from "../domain/rules";
import type { TerminalAttachSink, TerminalUseCases } from "../ports/inbound";
import type { SessionRepositoryPort, TerminalPort } from "../ports/outbound";

export interface TerminalServiceDeps {
  config: AppConfig;
  repo: SessionRepositoryPort;
  terminal: TerminalPort;
}

/**
 * Use-case service managing session-scoped interactive terminals with strict ownership checks.
 */
export class TerminalService implements TerminalUseCases {
  constructor(private readonly deps: TerminalServiceDeps) {}

  authorizeSessionTerminal(
    sessionId: string,
    userId: PrincipalId | number,
  ): { ok: true; cwd: string } | { ok: false; status: 403 | 404 | 503; error: string } {
    if (!this.deps.config.webapp.enableTerminal) {
      return { ok: false, status: 503, error: "工作区终端功能已在配置中禁用" };
    }
    const session = this.deps.repo.getSessionById(sessionId);
    if (!session || session.archived) {
      return { ok: false, status: 404, error: "Session not found" };
    }
    if (!isSessionOwnedByUser(session, userId)) {
      return { ok: false, status: 403, error: "Forbidden: session belongs to another user" };
    }
    return { ok: true, cwd: session.workspaceRoot };
  }

  private requireAuthorizedSession(sessionId: string, userId: PrincipalId | number) {
    if (!this.deps.config.webapp.enableTerminal) {
      throw new Error("工作区终端功能已在配置中禁用");
    }
    const session = this.deps.repo.getSessionById(sessionId);
    if (!session || session.archived) {
      throw new SessionNotFoundError(sessionId);
    }
    if (!isSessionOwnedByUser(session, userId)) {
      throw new SessionAccessDeniedError(sessionId);
    }
    return session;
  }

  attachClient(params: {
    sessionId: string;
    userId: PrincipalId | number;
    clientId: string;
    cols?: number;
    rows?: number;
    sink: TerminalAttachSink;
  }) {
    const session = this.requireAuthorizedSession(params.sessionId, params.userId);
    return this.deps.terminal.attach({
      sessionId: session.id,
      clientId: params.clientId,
      cwd: session.workspaceRoot,
      cols: params.cols,
      rows: params.rows,
      sink: params.sink,
    });
  }

  writeInput(sessionId: string, data: string): void {
    this.deps.terminal.write(sessionId, data);
  }

  resize(sessionId: string, cols: number, rows: number): void {
    this.deps.terminal.resize(sessionId, cols, rows);
  }

  restart(sessionId: string, userId: PrincipalId | number): { cwd: string; cols: number; rows: number } {
    const session = this.requireAuthorizedSession(sessionId, userId);
    return this.deps.terminal.restart(session.id, session.workspaceRoot);
  }

  detachClient(sessionId: string, clientId: string): void {
    this.deps.terminal.detach(sessionId, clientId);
  }

  closeSessionTerminal(sessionId: string): void {
    this.deps.terminal.disposeSession(sessionId);
  }
}
