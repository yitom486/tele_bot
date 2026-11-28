import { validateWorkspacePath } from "../config/loader";
import type { AppConfig } from "../config/schema";
import type { WorkspaceValidationResult } from "../domain/models";
import type { WorkspaceFsPort } from "../ports/outbound";
import {
  getWorkspaceGitDiff,
  listWorkspaceDir,
  readWorkspaceFile,
  resolveWorkspaceAttachment,
  saveWorkspaceAttachment,
} from "../webapp/workspace-fs";

/**
 * Driven adapter exposing symlink-safe read-only workspace inspection, path validation, and attachment storage.
 */
export class LocalWorkspaceFsAdapter implements WorkspaceFsPort {
  constructor(private readonly config: AppConfig) {}

  validateWorkspacePath(inputPath: string): WorkspaceValidationResult {
    return validateWorkspacePath(inputPath, this.config);
  }

  listDir(workspaceRoot: string, relPath: string) {
    return listWorkspaceDir(workspaceRoot, relPath);
  }

  readFile(workspaceRoot: string, relPath: string) {
    return readWorkspaceFile(workspaceRoot, relPath);
  }

  getGitDiff(workspaceRoot: string) {
    return getWorkspaceGitDiff(workspaceRoot);
  }

  saveSessionAttachment(
    workspaceRoot: string,
    input: { fileName: string; mimeType: string; data: Buffer; prefix?: "att" | "out" },
  ) {
    return saveWorkspaceAttachment(workspaceRoot, input);
  }

  resolveSessionAttachment(workspaceRoot: string, attachmentId: string) {
    return resolveWorkspaceAttachment(workspaceRoot, attachmentId);
  }
}
