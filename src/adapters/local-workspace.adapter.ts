import { transferUpload } from "../webapp/large-upload";
import { realpathExistingDirectory } from "../config/fs-paths";
import { permitsOutputDirectory, validateWorkspacePath } from "../config/loader";
import type { AppConfig } from "../config/schema";
import { InvalidAllowedRootsError, type WorkspaceValidationResult } from "../domain/models";
import { resolveDefaultBrowsePath } from "../domain/rules";
import type { WorkspaceFsPort } from "../ports/outbound";
import {
  browseWorkspaceDirectories,
  directoryExistsSync,
  getWorkspaceGitDiff,
  listWorkspaceDir,
  openWorkspacePreview,
  readWorkspaceFile,
  readWorkspaceFileRaw,
  resolveBrowseRoots,
  resolveWorkspaceAttachment,
  saveWorkspaceAttachment,
} from "../webapp/workspace-fs";

/**
 * Driven adapter exposing symlink-safe read-only workspace inspection, path validation, and attachment storage.
 */
export class LocalWorkspaceFsAdapter implements WorkspaceFsPort {
  readonly transferUpload = transferUpload;
  constructor(private readonly config: AppConfig) {}

  validateWorkspacePath(inputPath: string): WorkspaceValidationResult {
    return validateWorkspacePath(inputPath, this.config);
  }

  directoryExists(absPath: string): boolean {
    return directoryExistsSync(absPath);
  }

  getBrowseRoots() {
    try {
      const roots = resolveBrowseRoots(this.config.workspaces.allowedRoots);
      const defaultBrowsePath = resolveDefaultBrowsePath({
        homePath: roots.homePath,
        rootPaths: roots.rootPaths,
        defaultWorkspace: this.config.workspaces.defaultWorkspace,
        presets: this.config.workspaces.presets,
        resolveRealDirectory: realpathExistingDirectory,
      });
      return {
        ...roots,
        ...(defaultBrowsePath ? { defaultBrowsePath } : {}),
      };
    } catch (err) {
      if (err instanceof InvalidAllowedRootsError) {
        return { homePath: err.homePath, rootPaths: [] };
      }
      throw err;
    }
  }

  browseDirectories(targetPath?: string, options?: { showHidden?: boolean }) {
    return browseWorkspaceDirectories({
      targetPath,
      allowedRoots: this.config.workspaces.allowedRoots,
      allowCustomPaths: this.config.workspaces.allowCustomPaths,
      showHidden: options?.showHidden,
    });
  }

  listDir(workspaceRoot: string, relPath: string) {
    return listWorkspaceDir(workspaceRoot, relPath);
  }

  private outputPolicy(allowsOutput?: (path: string) => boolean) {
    return (path: string) => !!allowsOutput?.(path) && permitsOutputDirectory(path, this.config);
  }

  readFile(workspaceRoot: string, relPath: string, allowsOutput?: (path: string) => boolean) {
    return readWorkspaceFile(workspaceRoot, relPath, undefined, this.outputPolicy(allowsOutput));
  }

  openPreview(root: string, path: string, allowsOutput: (path: string) => boolean) {
    return openWorkspacePreview(root, path, this.outputPolicy(allowsOutput));
  }

  readFileRaw(workspaceRoot: string, inputPath: string, maxBytes?: number, allowsOutput?: (path: string) => boolean) {
    return readWorkspaceFileRaw(workspaceRoot, inputPath, maxBytes, this.outputPolicy(allowsOutput));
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
