import { SessionNotFoundError } from "../domain/models";
import type { WorkspaceUseCases } from "../ports/inbound";
import type { SessionRepositoryPort, WorkspaceFsPort } from "../ports/outbound";

export interface WorkspaceServiceDeps {
  repo: SessionRepositoryPort;
  workspace: WorkspaceFsPort;
}

export class WorkspaceService implements WorkspaceUseCases {
  constructor(private readonly deps: WorkspaceServiceDeps) {}

  private requireActiveSession(sessionId: string) {
    const session = this.deps.repo.getSessionById(sessionId);
    if (!session || session.archived) {
      throw new SessionNotFoundError(sessionId);
    }
    return session;
  }

  listSessionFiles(sessionId: string, relPath: string) {
    const session = this.requireActiveSession(sessionId);
    return this.deps.workspace.listDir(session.workspaceRoot, relPath);
  }

  readSessionFile(sessionId: string, relPath: string) {
    const session = this.requireActiveSession(sessionId);
    return this.deps.workspace.readFile(session.workspaceRoot, relPath);
  }

  getSessionGitDiff(sessionId: string) {
    const session = this.requireActiveSession(sessionId);
    return this.deps.workspace.getGitDiff(session.workspaceRoot);
  }
}
