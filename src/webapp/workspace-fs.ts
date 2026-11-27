import { existsSync, realpathSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { extname, relative, resolve, sep } from "node:path";

const IGNORED_NAMES = new Set([".git", "node_modules", ".tele_bot_uploads", ".DS_Store"]);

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

  const rawBuf = await readFile(abs);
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

  const truncated = rawBuf.byteLength > maxBytes;
  const slice = truncated ? rawBuf.subarray(0, maxBytes) : rawBuf;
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
