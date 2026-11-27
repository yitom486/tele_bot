import { SessionAccessDeniedError, SessionNotFoundError } from "../domain/models";
import { isSessionOwnedByUser } from "../domain/rules";
import type { WorkspaceUseCases } from "../ports/inbound";
import type { SessionRepositoryPort, WorkspaceFsPort } from "../ports/outbound";

export interface WorkspaceServiceDeps {
  repo: SessionRepositoryPort;
  workspace: WorkspaceFsPort;
}

export class WorkspaceService implements WorkspaceUseCases {
  constructor(private readonly deps: WorkspaceServiceDeps) {}

  private requireActiveSession(sessionId: string, userId?: number) {
    const session = this.deps.repo.getSessionById(sessionId);
    if (!session || session.archived) {
      throw new SessionNotFoundError(sessionId);
    }
    if (userId !== undefined && !isSessionOwnedByUser(session, userId)) {
      throw new SessionAccessDeniedError(sessionId);
    }
    return session;
  }

  listSessionFiles(sessionId: string, relPath: string, userId?: number) {
    const session = this.requireActiveSession(sessionId, userId);
    return this.deps.workspace.listDir(session.workspaceRoot, relPath);
  }

  readSessionFile(sessionId: string, relPath: string, userId?: number) {
    const session = this.requireActiveSession(sessionId, userId);
    return this.deps.workspace.readFile(session.workspaceRoot, relPath);
  }

  getSessionGitDiff(sessionId: string, userId?: number) {
    const session = this.requireActiveSession(sessionId, userId);
    return this.deps.workspace.getGitDiff(session.workspaceRoot);
  }
}
