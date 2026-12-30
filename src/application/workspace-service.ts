import { sessionImages, sessionReferencesOutput } from "./session-output";
import { SessionAccessDeniedError, SessionNotFoundError, type PrincipalId } from "../domain/models";
import { buildQuickWorkspaceEntries, isSessionOwnedByUser } from "../domain/rules";
import type { UploadAction } from "../shared/large-upload";
import type { WorkspaceUseCases } from "../ports/inbound";
import type { SessionRepositoryPort, WorkspaceFsPort } from "../ports/outbound";

export interface WorkspaceServiceDeps {
  repo: SessionRepositoryPort;
  workspace: WorkspaceFsPort;
}

export class WorkspaceService implements WorkspaceUseCases {
  constructor(private readonly deps: WorkspaceServiceDeps) {}

  browseWorkspaces(targetPath?: string, options?: { showHidden?: boolean }) {
    return this.deps.workspace.browseDirectories(targetPath, options);
  }

  togglePinnedWorkspace(userId: PrincipalId | number, workspacePath: string, pinned: boolean) {
    const prefs = this.deps.repo.getUserPrefs(userId);
    const existing = prefs?.pinnedWorkspaces ?? [];
    let normalizedPath = workspacePath.trim();

    if (pinned) {
      const check = this.deps.workspace.validateWorkspacePath(normalizedPath);
      if (!check.ok) {
        throw new Error(check.reason);
      }
      normalizedPath = check.path;
    }

    const nextPinned = pinned
      ? [normalizedPath, ...existing.filter((p) => p !== normalizedPath)].slice(0, 20)
      : existing.filter((p) => p !== normalizedPath);

    const updated = this.deps.repo.upsertUserPrefs({
      userId,
      pinnedWorkspaces: nextPinned,
    });

    const validPinned = updated.pinnedWorkspaces.filter((p) =>
      this.deps.workspace.directoryExists(p),
    );
    const validRecent = this.deps.repo
      .listRecentWorkspaces(userId, 12)
      .filter((r) => this.deps.workspace.directoryExists(r.workspaceRoot));

    return {
      pinnedWorkspaces: validPinned,
      recentWorkspaces: buildQuickWorkspaceEntries(validPinned, validRecent),
    };
  }

  private requireActiveSession(sessionId: string, userId?: PrincipalId | number) {
    const session = this.deps.repo.getSessionById(sessionId);
    if (!session || session.archived) {
      throw new SessionNotFoundError(sessionId);
    }
    if (userId !== undefined && !isSessionOwnedByUser(session, userId)) {
      throw new SessionAccessDeniedError(sessionId);
    }
    return session;
  }

  listSessionImages(sessionId: string, userId: PrincipalId | number) {
    const session = this.requireActiveSession(sessionId, userId);
    return { sessionId, files: sessionImages(this.deps.repo, session) };
  }

  listSessionFiles(sessionId: string, relPath: string, userId?: PrincipalId | number) {
    const session = this.requireActiveSession(sessionId, userId);
    return this.deps.workspace.listDir(session.workspaceRoot, relPath);
  }

  readSessionFile(sessionId: string, relPath: string, userId?: PrincipalId | number) {
    const session = this.requireActiveSession(sessionId, userId);
    return this.deps.workspace.readFile(
      session.workspaceRoot, relPath, path => sessionReferencesOutput(this.deps.repo, session, path),
    );
  }

  openSessionPreview(sessionId: string, path: string, userId: PrincipalId) {
    const session = this.requireActiveSession(sessionId, userId);
    return this.deps.workspace.openPreview(
      session.workspaceRoot, path, output => sessionReferencesOutput(this.deps.repo, session, output),
    );
  }

  async readSessionFileRaw(
    sessionId: string,
    relPath: string,
    userId?: PrincipalId | number,
    maxBytes = 10 * 1024 * 1024,
  ) {
    const session = this.requireActiveSession(sessionId, userId);
    if (!this.deps.workspace.readFileRaw) {
      throw new Error("Raw workspace file reading is not available");
    }
    const found = await this.deps.workspace.readFileRaw(
      session.workspaceRoot, relPath, maxBytes,
      path => sessionReferencesOutput(this.deps.repo, session, path),
    );
    return {
      fileName: found.fileName,
      relPath: found.relPath,
      mimeType: found.mimeType,
      size: found.size,
      data: found.data,
    };
  }

  getSessionGitDiff(sessionId: string, userId?: PrincipalId | number) {
    const session = this.requireActiveSession(sessionId, userId);
    return this.deps.workspace.getGitDiff(session.workspaceRoot);
  }

  transferUpload(sessionId: string, input: UploadAction, userId: PrincipalId | number) {
    const session = this.requireActiveSession(sessionId, userId);
    return this.deps.workspace.transferUpload(session.workspaceRoot, session.id, input);
  }

  async uploadSessionAttachment(
    sessionId: string,
    input: { fileName: string; mimeType: string; data: Buffer },
    userId?: PrincipalId | number,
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

  async readSessionAttachment(
    sessionId: string,
    attachmentId: string,
    userId?: PrincipalId | number,
  ) {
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
