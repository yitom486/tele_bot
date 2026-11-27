import { validateWorkspacePath } from "../config/loader";
import type { AppConfig } from "../config/schema";
import type { WorkspaceValidationResult } from "../domain/models";
import type { WorkspaceFsPort } from "../ports/outbound";
import { getWorkspaceGitDiff, listWorkspaceDir, readWorkspaceFile } from "../webapp/workspace-fs";

/**
 * Driven adapter exposing symlink-safe read-only workspace inspection and path validation.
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
}
