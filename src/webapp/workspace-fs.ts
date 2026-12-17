import type { ResolvedAttachment } from "../ports/outbound";
import { SIMPLE_UPLOAD_LIMIT } from "../shared/large-upload";
import { randomBytes } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, open, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { isPathInsideRoot, resolveValidAllowedRoots, safeRealpath } from "../config/fs-paths";
import { InvalidAllowedRootsError } from "../domain/models";
import type { WorkspaceBrowseEntryDto, WorkspaceBrowseResponseDto } from "../shared/contracts";

export { directoryExistsSync } from "../config/fs-paths";

const IGNORED_NAMES = new Set([".git", "node_modules", ".tele_bot_uploads", ".DS_Store"]);
const IGNORED_BROWSE_DIRS = new Set([
  "node_modules",
  ".git",
  ".tele_bot_uploads",
  ".cache",
  ".Trash",
  "__pycache__",
  ".venv",
]);
export const UPLOADS_DIR_NAME = ".tele_bot_uploads";
export const MAX_IMAGE_UPLOAD_BYTES = 15 * 1024 * 1024;
export const MAX_FILE_UPLOAD_BYTES = SIMPLE_UPLOAD_LIMIT;
const ATTACHMENT_ID_REGEX = /^(?:att|out)_[a-f0-9]{16}$/;
const RASTER_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export interface WorkspaceDirEntry {
  name: string;
  relPath: string;
  isDirectory: boolean;
  size: number;
}

export interface WorkspaceFileContent {
  relPath: string;
  content: string;
  truncated: boolean;
  isBinary: boolean;
  size: number;
  language: string;
}

export interface WorkspaceGitDiff {
  isGitRepo: boolean;
  branch: string;
  statusLines: string[];
  diff: string;
  truncated: boolean;
}

export function resolveInsideWorkspace(workspaceRoot: string, relPath = ""): string {
  const normRoot = realpathSync(resolve(workspaceRoot));
  const cleaned = relPath.replace(/^\/+/, "");
  const target = cleaned ? resolve(normRoot, cleaned) : normRoot;
  const rootWithSep = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;

  if (target !== normRoot && !target.startsWith(rootWithSep)) {
    throw new Error("Path escapes workspace root");
  }

  if (existsSync(target)) {
    const realTarget = realpathSync(target);
    if (realTarget !== normRoot && !realTarget.startsWith(rootWithSep)) {
      throw new Error("Symlink target escapes workspace root");
    }
    return realTarget;
  }

  return target;
}

export async function listWorkspaceDir(
  workspaceRoot: string,
  relPath = "",
): Promise<{ relPath: string; entries: WorkspaceDirEntry[] }> {
  const targetDir = resolveInsideWorkspace(workspaceRoot, relPath);
  const info = await stat(targetDir);
  if (!info.isDirectory()) {
    throw new Error("Target path is not a directory");
  }

  const rootReal = realpathSync(resolve(workspaceRoot));
  const dirents = await readdir(targetDir, { withFileTypes: true });
  const entries: WorkspaceDirEntry[] = [];

  for (const d of dirents) {
    if (IGNORED_NAMES.has(d.name)) continue;
    const full = resolve(targetDir, d.name);
    let isDirectory = d.isDirectory();
    let size = 0;
    try {
      const st = await stat(full);
      isDirectory = st.isDirectory();
      size = st.size;
    } catch {
      continue;
    }
    entries.push({
      name: d.name,
      relPath: relative(rootReal, full).replace(/\\/g, "/"),
      isDirectory,
      size,
    });
  }

  entries.sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return {
    relPath: relative(rootReal, targetDir).replace(/\\/g, "/"),
    entries: entries.slice(0, 500),
  };
}

function guessLanguage(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  const map: Record<string, string> = {
    ".ts": "typescript",
    ".tsx": "tsx",
    ".js": "javascript",
    ".jsx": "jsx",
    ".mjs": "javascript",
    ".cjs": "javascript",
    ".json": "json",
    ".yaml": "yaml",
    ".yml": "yaml",
    ".md": "markdown",
    ".go": "go",
    ".py": "python",
    ".rs": "rust",
    ".java": "java",
    ".css": "css",
    ".html": "html",
    ".sql": "sql",
    ".sh": "bash",
    ".toml": "toml",
  };
  return map[ext] ?? "plaintext";
}

export interface WorkspaceRawFile {
  absPath: string;
  relPath: string;
  fileName: string;
  mimeType: string;
  size: number;
  data: Buffer;
}

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".yaml": "application/yaml; charset=utf-8",
  ".yml": "application/yaml; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".mp4": "video/mp4",
  ".ts": "text/plain; charset=utf-8",
  ".tsx": "text/plain; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".py": "text/plain; charset=utf-8",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

export function guessMimeTypeFromFileName(fileName: string): string {
  const ext = extname(fileName).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

/**
 * Resolves a user- or agent-supplied path (relative to `workspaceRoot`, absolute inside
 * `workspaceRoot`, or `file://` URI inside `workspaceRoot`) into a normalized relative path.
 * Throws if the path escapes `workspaceRoot`.
 */
export function resolveWorkspaceInputPath(workspaceRoot: string, rawInput: string): {
  absPath: string;
  relPath: string;
} {
  let trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error("File path is required");
  }
  if (/^file:\/\//i.test(trimmed)) {
    const hashIdx = trimmed.indexOf("#");
    trimmed = (hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed).replace(/^file:\/\//i, "");
    try {
      trimmed = decodeURIComponent(trimmed);
    } catch {
      // keep raw path on malformed percent encoding
    }
  }

  const normRoot = realpathSync(resolve(workspaceRoot));
  const rootWithSep = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;

  let candidateRel = trimmed;
  if (trimmed.startsWith("/") || /^[A-Za-z]:[/\\]/.test(trimmed)) {
    const resolvedInput = resolve(trimmed);
    const realInput = existsSync(resolvedInput) ? realpathSync(resolvedInput) : resolvedInput;
    if (realInput !== normRoot && !realInput.startsWith(rootWithSep)) {
      throw new Error("Path escapes workspace root");
    }
    candidateRel = relative(normRoot, realInput);
  }

  const absPath = resolveInsideWorkspace(normRoot, candidateRel);
  const relPath = relative(normRoot, absPath).replace(/\\/g, "/");
  if (!relPath || relPath.startsWith("..")) {
    throw new Error("Path escapes workspace root");
  }
  return { absPath, relPath };
}

export async function readWorkspaceFileRaw(
  workspaceRoot: string,
  inputPath: string,
  maxBytes = MAX_FILE_UPLOAD_BYTES,
): Promise<WorkspaceRawFile> {
  const { absPath, relPath } = resolveWorkspaceInputPath(workspaceRoot, inputPath);
  if (!existsSync(absPath)) {
    throw new Error("File not found");
  }
  const st = await stat(absPath);
  if (st.isDirectory()) {
    throw new Error("Target path is a directory");
  }
  if (st.size > maxBytes) {
    const mb = Math.round(maxBytes / (1024 * 1024));
    throw new Error(`File exceeds ${mb} MB limit`);
  }
  const data = await readFile(absPath);
  const fileName = basename(absPath);
  return {
    absPath,
    relPath,
    fileName,
    mimeType: guessMimeTypeFromFileName(fileName),
    size: data.byteLength,
    data,
  };
}

export async function readWorkspaceFile(
  workspaceRoot: string,
  relPath: string,
  maxBytes = 256 * 1024,
): Promise<WorkspaceFileContent> {
  if (!relPath.trim()) {
    throw new Error("File path is required");
  }
  const abs = resolveInsideWorkspace(workspaceRoot, relPath);
  const st = await stat(abs);
  if (st.isDirectory()) {
    throw new Error("Target path is a directory");
  }

  const readLen = Math.max(0, Math.min(st.size, maxBytes + 1));
  let rawBuf: Buffer;
  if (readLen === 0) {
    rawBuf = Buffer.alloc(0);
  } else {
    const fh = await open(abs, "r");
    try {
      const buf = Buffer.alloc(readLen);
      let totalRead = 0;
      while (totalRead < readLen) {
        const { bytesRead } = await fh.read(buf, totalRead, readLen - totalRead, totalRead);
        if (bytesRead === 0) break;
        totalRead += bytesRead;
      }
      rawBuf = totalRead === readLen ? buf : buf.subarray(0, totalRead);
    } finally {
      await fh.close();
    }
  }

  const head = rawBuf.subarray(0, Math.min(8192, rawBuf.length));
  const isBinary = head.includes(0);
  const normRel = relative(realpathSync(resolve(workspaceRoot)), abs).replace(/\\/g, "/");

  if (isBinary) {
    return {
      relPath: normRel,
      content: "",
      truncated: false,
      isBinary: true,
      size: st.size,
      language: "plaintext",
    };
  }

  const truncated = st.size > maxBytes || rawBuf.byteLength > maxBytes;
  const slice = rawBuf.byteLength > maxBytes ? rawBuf.subarray(0, maxBytes) : rawBuf;
  return {
    relPath: normRel,
    content: slice.toString("utf8"),
    truncated,
    isBinary: false,
    size: st.size,
    language: guessLanguage(abs),
  };
}

async function runGitCommand(cwd: string, args: string[]): Promise<{ code: number; stdout: string }> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => {
    try {
      proc.kill();
    } catch {
      // ignore
    }
  }, 5000);
  timer.unref?.();

  try {
    const [stdout, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    return { code: exitCode, stdout };
  } finally {
    clearTimeout(timer);
  }
}

export async function getWorkspaceGitDiff(
  workspaceRoot: string,
  maxDiffBytes = 128 * 1024,
): Promise<WorkspaceGitDiff> {
  const root = realpathSync(resolve(workspaceRoot));
  const statusRes = await runGitCommand(root, ["status", "--short", "--branch"]);
  if (statusRes.code !== 0) {
    return {
      isGitRepo: false,
      branch: "",
      statusLines: [],
      diff: "",
      truncated: false,
    };
  }

  const lines = statusRes.stdout.trimEnd().split(/\r?\n/).filter(Boolean);
  const branchLine = lines[0]?.startsWith("## ") ? lines[0].slice(3).trim() : "";
  const statusLines = lines[0]?.startsWith("## ") ? lines.slice(1) : lines;

  const diffRes = await runGitCommand(root, ["diff", "--no-color"]);
  const rawDiff = diffRes.stdout ?? "";
  const truncated = Buffer.byteLength(rawDiff, "utf8") > maxDiffBytes;
  const diff = truncated ? rawDiff.slice(0, maxDiffBytes) : rawDiff;

  return {
    isGitRepo: true,
    branch: branchLine,
    statusLines: statusLines.slice(0, 200),
    diff,
    truncated,
  };
}

export function guessMimeType(fileName: string, fallback = "application/octet-stream"): string {
  const ext = extname(fileName).toLowerCase();
  const map: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".pdf": "application/pdf",
    ".txt": "text/plain; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".csv": "text/csv; charset=utf-8",
    ".yaml": "text/yaml; charset=utf-8",
    ".yml": "text/yaml; charset=utf-8",
    ".ts": "text/plain; charset=utf-8",
    ".tsx": "text/plain; charset=utf-8",
    ".js": "text/plain; charset=utf-8",
    ".py": "text/plain; charset=utf-8",
    ".go": "text/plain; charset=utf-8",
    ".rs": "text/plain; charset=utf-8",
    ".zip": "application/zip",
    ".ogg": "audio/ogg",
    ".oga": "audio/ogg",
    ".opus": "audio/ogg",
    ".webm": "audio/webm",
    ".mp3": "audio/mpeg",
    ".m4a": "audio/mp4",
    ".wav": "audio/wav",
    ".flac": "audio/flac",
    ".aac": "audio/aac",
  };
  return map[ext] ?? fallback;
}

export function sanitizeAttachmentFileName(rawName: string, mimeType: string): string {
  const base = basename(rawName || "")
    .replace(/[\x00-\x1f\x7f/\\:*?"<>|]/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  const extFromName = extname(base);
  const stem = (extFromName ? base.slice(0, -extFromName.length) : base)
    .replace(/^\.+/, "")
    .slice(0, 80);

  let ext = extFromName.slice(0, 16);
  if (!ext && mimeType.startsWith("image/")) {
    const sub = mimeType.split("/")[1]?.split("+")[0]?.toLowerCase();
    if (sub === "jpeg") ext = ".jpg";
    else if (sub && /^[a-z0-9]{2,6}$/.test(sub)) ext = `.${sub}`;
  } else if (!ext && mimeType.startsWith("audio/")) {
    const sub = mimeType.split("/")[1]?.split("+")[0]?.toLowerCase();
    if (sub === "mpeg") ext = ".mp3";
    else if (sub === "mp4" || sub === "x-m4a") ext = ".m4a";
    else if (sub === "opus") ext = ".ogg";
    else if (sub && /^[a-z0-9]{2,6}$/.test(sub)) ext = `.${sub}`;
  }
  return `${stem || "upload"}${ext}`;
}

const AUDIO_ATTACHMENT_MIMES = new Set([
  "audio/ogg",
  "audio/opus",
  "audio/webm",
  "audio/mpeg",
  "audio/mp3",
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
  "audio/wav",
  "audio/x-wav",
  "audio/flac",
  "audio/aac",
]);

export function isRasterImageMime(mimeType: string): boolean {
  const clean = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  return RASTER_IMAGE_MIMES.has(clean);
}

export function isAudioAttachmentMime(mimeType: string): boolean {
  const clean = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  return AUDIO_ATTACHMENT_MIMES.has(clean);
}

export async function saveWorkspaceAttachment(
  workspaceRoot: string,
  input: { fileName: string; mimeType: string; data: Buffer; prefix?: "att" | "out" },
): Promise<{
  id: string;
  kind: "image" | "audio" | "file";
  name: string;
  mimeType: string;
  size: number;
  relPath: string;
  absPath: string;
}> {
  const rawMime = (input.mimeType || "").split(";")[0]?.trim().toLowerCase() || "";
  const safeName = sanitizeAttachmentFileName(input.fileName, rawMime);
  const mimeType =
    rawMime && rawMime !== "application/octet-stream"
      ? rawMime
      : guessMimeType(safeName, "application/octet-stream").split(";")[0]!.trim().toLowerCase();
  const kind: "image" | "audio" | "file" = isRasterImageMime(mimeType)
    ? "image"
    : isAudioAttachmentMime(mimeType)
      ? "audio"
      : "file";
  const maxBytes = kind === "image" ? MAX_IMAGE_UPLOAD_BYTES : MAX_FILE_UPLOAD_BYTES;

  if (input.data.byteLength === 0) {
    throw new Error("不能上传空文件");
  }
  if (input.data.byteLength > maxBytes) {
    const limitMb = Math.round(maxBytes / (1024 * 1024));
    throw new Error(`文件体积超过 ${limitMb} MB 上限`);
  }

  const rootReal = realpathSync(resolve(workspaceRoot));
  const uploadDir = resolveInsideWorkspace(rootReal, UPLOADS_DIR_NAME);
  await mkdir(uploadDir, { recursive: true });

  const prefix = input.prefix ?? "att";
  const id = `${prefix}_${randomBytes(8).toString("hex")}`;
  const storedName = `${id}__${safeName}`;
  const absPath = resolveInsideWorkspace(rootReal, join(UPLOADS_DIR_NAME, storedName));
  await writeFile(absPath, input.data);

  return {
    id,
    kind,
    name: safeName,
    mimeType,
    size: input.data.byteLength,
    relPath: `${UPLOADS_DIR_NAME}/${storedName}`,
    absPath,
  };
}

export async function resolveWorkspaceAttachment(
  workspaceRoot: string,
  attachmentId: string,
): Promise<ResolvedAttachment | null> {
  if (!ATTACHMENT_ID_REGEX.test(attachmentId)) {
    return null;
  }

  const rootReal = realpathSync(resolve(workspaceRoot));
  const uploadDir = resolveInsideWorkspace(rootReal, UPLOADS_DIR_NAME);
  if (!existsSync(uploadDir)) return null;

  const entries = await readdir(uploadDir);
  const match = entries.find((name) => name.startsWith(`${attachmentId}__`));
  if (!match) return null;

  const absPath = resolveInsideWorkspace(rootReal, join(UPLOADS_DIR_NAME, match));
  const st = await stat(absPath);
  if (!st.isFile()) return null;

  const fileName = match.slice(attachmentId.length + 2) || match;
  const mimeType = guessMimeType(fileName, "application/octet-stream");
  const cleanMime = mimeType.split(";")[0]!.trim().toLowerCase();
  const metadata = {
    id: attachmentId,
    absPath,
    relPath: `${UPLOADS_DIR_NAME}/${match}`,
    fileName,
    mimeType: cleanMime,
    size: st.size,
  };
  if (st.size <= MAX_FILE_UPLOAD_BYTES && (isRasterImageMime(cleanMime) || isAudioAttachmentMime(cleanMime))) {
    return { ...metadata, kind: isRasterImageMime(cleanMime) ? "image" : "audio", data: await readFile(absPath) };
  }
  // A prompt needs the path, not a multi-gigabyte Buffer. Downloads stream from disk.
  return { ...metadata, kind: "file", data: Bun.file(absPath) };
}

export function resolveBrowseRoots(allowedRoots: string[]): {
  homePath: string;
  rootPaths: string[];
} {
  const homePath = safeRealpath(homedir());
  // Unconfigured allowedRoots: browsing is intentionally limited to $HOME.
  if (allowedRoots.length === 0) {
    return { homePath, rootPaths: [homePath] };
  }
  const validRoots = resolveValidAllowedRoots(allowedRoots);
  if (validRoots.length === 0) {
    const err = new InvalidAllowedRootsError(allowedRoots, homePath);
    console.error("[tele_bot]", err.message);
    throw err;
  }
  return { homePath, rootPaths: validRoots };
}

export async function browseWorkspaceDirectories(params: {
  targetPath?: string;
  allowedRoots: string[];
  allowCustomPaths: boolean;
  showHidden?: boolean;
}): Promise<WorkspaceBrowseResponseDto> {
  if (!params.allowCustomPaths) {
    throw new Error("Path escapes workspace root: custom workspace browsing is disabled");
  }

  const { homePath, rootPaths } = resolveBrowseRoots(params.allowedRoots);
  const rawInput = params.targetPath?.trim();
  const expanded = rawInput
    ? rawInput === "~"
      ? homePath
      : rawInput.startsWith("~/")
        ? resolve(homePath, rawInput.slice(2))
        : resolve(rawInput)
    : rootPaths[0]!;

  if (!existsSync(expanded)) {
    throw new Error(`目录不存在: ${expanded}`);
  }

  const realTarget = realpathSync(expanded);
  const matchedRoot = rootPaths.find((root) => isPathInsideRoot(realTarget, root));
  if (!matchedRoot) {
    throw new Error(`Path escapes workspace root: ${realTarget}`);
  }

  const info = await stat(realTarget);
  if (!info.isDirectory()) {
    throw new Error(`目标路径不是目录: ${realTarget}`);
  }

  const showHidden = Boolean(params.showHidden);
  const dirents = await readdir(realTarget, { withFileTypes: true });
  const entries: WorkspaceBrowseEntryDto[] = [];

  for (const d of dirents) {
    if (IGNORED_BROWSE_DIRS.has(d.name)) continue;
    if (!showHidden && d.name.startsWith(".")) continue;

    const full = resolve(realTarget, d.name);
    let realEntry: string;
    try {
      const st = await stat(full);
      if (!st.isDirectory()) continue;
      realEntry = realpathSync(full);
    } catch {
      continue;
    }

    if (!rootPaths.some((root) => isPathInsideRoot(realEntry, root))) {
      continue;
    }

    entries.push({
      name: d.name,
      path: full,
      isGitRepo: existsSync(join(full, ".git")),
    });
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));
  const truncated = entries.length > 200;
  const parentPath =
    realTarget === matchedRoot ? null : dirname(realTarget);

  return {
    currentPath: realTarget,
    parentPath,
    rootPaths,
    homePath,
    entries: truncated ? entries.slice(0, 200) : entries,
    truncated,
  };
}
