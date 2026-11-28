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

  async uploadSessionAttachment(
    sessionId: string,
    input: { fileName: string; mimeType: string; data: Buffer },
    userId?: number,
  ) {
    const session = this.requireActiveSession(sessionId, userId);
    const saved = await this.deps.workspace.saveSessionAttachment(session.workspaceRoot, input);
    return {
      id: saved.id,
      kind: saved.kind,
      name: saved.name,
      mimeType: saved.mimeType,
      size: saved.size,
      relPath: saved.relPath,
    };
  }

  async readSessionAttachment(sessionId: string, attachmentId: string, userId?: number) {
    const session = this.requireActiveSession(sessionId, userId);
    const found = await this.deps.workspace.resolveSessionAttachment(
      session.workspaceRoot,
      attachmentId,
    );
    if (!found) return null;
    return {
      fileName: found.fileName,
      mimeType: found.mimeType,
      size: found.size,
      data: found.data,
    };
  }
}
