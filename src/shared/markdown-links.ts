/**
 * Pure TypeScript local file link formatter shared by Telegram Rich Renderer (`src/telegram/`)
 * and Mini App Streamdown preprocessor (`webapp/src/`).
 * Keep zero Node/Bun runtime imports in this file.
 */

export interface ParsedLocalFileRef {
  decodedPath: string;
  basename: string;
  lineRange: string | null;
}

export function isWebOrAllowedLinkUrl(url: string): boolean {
  return /^(?:https?:\/\/|mailto:|tel:|tg:\/\/|#)/i.test(url);
}

export function isLocalFileUrl(url: string): boolean {
  return /^file:\/\//i.test(url);
}

const POSIX_LOCAL_ROOT_REGEX =
  /^\/(?:home|Users|tmp|var|opt|etc|mnt|srv|root|workspace|workspaces|private)\//;

/**
 * Matches local filesystem references emitted by coding agents:
 * - `file:///path/to/file.ts#L10-L20` (Antigravity / IDE agents)
 * - `/home/user/repo/file.ts:42` or `/Users/dev/repo/file.ts:10-20` (Codex / Claude)
 * - `C:/repo/file.ts:42` or `C:\repo\file.ts`
 * - `./src/file.ts:12` or `../file.ts#L5`
 */
export function isLocalPathOrFileUrl(url: string): boolean {
  if (!url || isWebOrAllowedLinkUrl(url)) return false;
  if (isLocalFileUrl(url)) return true;
  if (POSIX_LOCAL_ROOT_REGEX.test(url)) return true;
  if (/^[A-Za-z]:[/\\]/.test(url)) return true;
  if (/^\.{1,2}\//.test(url)) return true;
  return false;
}

function normalizeSlashPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "");
}

export function extractLocalFileRef(url: string): ParsedLocalFileRef {
  const hashIdx = url.indexOf("#");
  let rawPath = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  const hash = hashIdx >= 0 ? url.slice(hashIdx + 1) : "";

  const hashLineMatch = /^L(\d+)(?:-L?(\d+))?$/i.exec(hash);
  let lineRange: string | null = hashLineMatch
    ? hashLineMatch[2]
      ? `${hashLineMatch[1]}-${hashLineMatch[2]}`
      : hashLineMatch[1]
    : null;

  let withoutScheme = rawPath.replace(/^file:\/\//i, "").replace(/\/+$/, "");
  if (!lineRange) {
    // Support Codex / Claude `:line`, `:line-end`, or `:line:col` suffixes (avoid matching Windows drive `C:`)
    const colonLineMatch = /^(.+?):(\d+)(?:-(\d+))?(?::\d+)?$/.exec(withoutScheme);
    if (colonLineMatch && colonLineMatch[1] && !/^[A-Za-z]$/.test(colonLineMatch[1])) {
      withoutScheme = colonLineMatch[1];
      lineRange = colonLineMatch[3]
        ? `${colonLineMatch[2]}-${colonLineMatch[3]}`
        : colonLineMatch[2];
    }
  }

  let decodedPath = withoutScheme;
  try {
    decodedPath = decodeURIComponent(withoutScheme);
  } catch {
    // keep raw path on malformed percent encoding
  }
  const normalized = normalizeSlashPath(decodedPath);
  const basename = normalized.split("/").pop() ?? "";
  return { decodedPath: normalized, basename, lineRange };
}

function toShortDisplayTarget(ref: ParsedLocalFileRef, workspaceRoot?: string): string {
  if (workspaceRoot) {
    const root = normalizeSlashPath(workspaceRoot);
    if (root && ref.decodedPath.startsWith(`${root}/`)) {
      const rel = ref.decodedPath.slice(root.length + 1);
      if (rel) return rel;
    }
  }
  // Keep short relative paths like `./a.ts` or `src/a.ts`; strip absolute OS paths to basename
  if (ref.decodedPath.startsWith("/") || /^[A-Za-z]:\//.test(ref.decodedPath)) {
    return ref.basename || ref.decodedPath;
  }
  return ref.decodedPath || ref.basename;
}

/**
 * Formats a Markdown local/file link `[label](url)` into a clean inline code citation
 * without leaking `file://` schemes or absolute local OS paths (`/home/...`).
 */
export function formatLocalFileLink(
  label: string,
  url: string,
  workspaceRoot?: string,
): string {
  const cleanLabel = label.trim().replace(/^`+|`+$/g, "");
  const ref = extractLocalFileRef(url);
  const shortTarget = toShortDisplayTarget(ref, workspaceRoot);
  const targetWithLine =
    shortTarget && ref.lineRange ? `${shortTarget}:${ref.lineRange}` : shortTarget;

  if (!cleanLabel) {
    return targetWithLine ? `\`${targetWithLine}\`` : "";
  }

  const looksLikePath = !/\s/.test(cleanLabel) && /[./\\]/.test(cleanLabel);
  if (looksLikePath) {
    const hasLineAlready = /(?::\d+|#L\d+)/i.test(cleanLabel);
    const suffix = ref.lineRange && !hasLineAlready ? `:${ref.lineRange}` : "";
    // If we have a workspace-relative path that's strictly more specific than a bare filename label, prefer it
    if (
      workspaceRoot &&
      !cleanLabel.includes("/") &&
      !cleanLabel.includes("\\") &&
      shortTarget.includes("/") &&
      shortTarget.endsWith(`/${cleanLabel.replace(/(?::\d+|#L\d+.*)$/i, "")}`)
    ) {
      return `\`${targetWithLine}\``;
    }
    return `\`${cleanLabel}${suffix}\``;
  }

  if (targetWithLine) {
    return `${cleanLabel} (\`${targetWithLine}\`)`;
  }
  return cleanLabel;
}

export const MAX_WORKSPACE_REFERENCES = 12;

export function isReaderImage(name: string): boolean {
  return /\.(png|jpe?g|gif|webp)$/i.test(name);
}

export interface ReferencedWorkspaceFile {
  imageAlt?: string;
  /** Relative for workspace files, absolute for external outputs. */
  relPath: string;
  fileName: string;
  lineRange: string | null;
}

// Outside the workspace, only explicit, literal paths to deliverable formats are candidates.
// This is a display filter. Server-side ownership, reference and filesystem checks still apply.
const OUTPUT_EXTENSION = /\.(?:png|jpe?g|webp|gif|svg|avif|bmp|tiff?|pdf|html?|md|markdown|txt|csv|tsv|docx?|xlsx?|pptx?|odt|ods|rtf|epub|zip|7z|tar|gz|xz|zst|mp3|wav|ogg|m4a|mp4|webm|mov|apkg|deb|rpm|dmg|msi|exe|apk|appimage)$/i;

export function isExternalOutputPath(path: string): boolean {
  return path.length <= 4096 && path.startsWith("/") && OUTPUT_EXTENSION.test(path) &&
    !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\\]/.test(path) &&
    !path.slice(1).split("/").some(part => !part || part === "." || part === "..") &&
    !path.slice(path.lastIndexOf("/") + 1).startsWith(".");
}

export function readerFilePath(path: string, root?: string, allowBare = false): string | null {
  return workspaceRelativePath(path, root, allowBare) ??
    (root && isExternalOutputPath(path) ? path : null);
}

/** Undefined leaves web URLs to Streamdown. Null means an invalid or unsupported local path. */
export function resolveWorkspaceReference(
  url: string, workspaceRoot?: string, image = false,
): ReferencedWorkspaceFile | null | undefined {
  if (!url || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(url) && !isLocalPathOrFileUrl(url)) {
    return undefined;
  }
  if (isLocalFileUrl(url) && !/^file:\/\/\//i.test(url)) return null;
  const ref = extractLocalFileRef(url);
  const relPath = readerFilePath(ref.decodedPath, workspaceRoot, image && !isLocalFileUrl(url));
  return relPath ? { relPath, fileName: ref.basename, lineRange: ref.lineRange } : null;
}

/** Receives a literal filesystem path. Only URL callers should decode % escapes or strip fragments. */
export function workspaceRelativePath(
  path: string, workspaceRoot?: string, allowBare = false,
): string | null {
  const root = normalizeSlashPath(workspaceRoot ?? "");
  let relPath = path;
  if (root && relPath.startsWith(root + "/")) {
    relPath = relPath.slice(root.length + 1);
  } else if (relPath.startsWith("./")) {
    relPath = relPath.slice(2);
  } else if (!allowBare) {
    return null;
  }
  if (!relPath || /^(?:\/|[a-z]:)/i.test(relPath) || relPath.includes("\0") ||
      relPath.split("/").some((part) => !part || part === "." || part === "..")) return null;
  return relPath;
}

/**
 * Extracts unique workspace and output file links (`file://...`, absolute output paths,
 * or relative `./...` paths) referenced in Markdown outside fenced and inline code spans.
 */
export function extractWorkspaceFileLinks(
  markdown: string,
  workspaceRoot?: string,
  maxItems = MAX_WORKSPACE_REFERENCES,
  citations?: ReadonlyMap<string, ReferencedWorkspaceFile>,
): ReferencedWorkspaceFile[] {
  if (!markdown || !markdown.includes("](")) return [];
  const seen = new Set<string>();
  const results: ReferencedWorkspaceFile[] = [];

  let fenceMarker = "";
  let fenceLen = 0;

  for (const line of markdown.split(/\r?\n/)) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
    if (marker) {
      if (!fenceMarker) {
        fenceMarker = marker[0] ?? "";
        fenceLen = marker.length;
      } else if (marker[0] === fenceMarker && marker.length >= fenceLen) {
        fenceMarker = "";
        fenceLen = 0;
      }
      continue;
    }
    if (fenceMarker || !line.includes("](")) continue;

    // Strip inline code spans except backticked link labels `[`foo`](url)`
    const withoutInlineCode = line.replace(/`[^`]*`/g, (span, offset: number) => {
      const prev = offset > 0 ? line[offset - 1] : "";
      const next = line.slice(offset + span.length, offset + span.length + 2);
      return prev === "[" && next === "](" ? span : "";
    });

    for (const match of withoutInlineCode.matchAll(/(!?)\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      const cited = citations?.get(match[2]!);
      const file = cited ? { ...cited } : resolveWorkspaceReference(match[2]!, workspaceRoot, match[1] === "!");
      if (!file) continue;
      if (match[1] === "!") {
        file.imageAlt = match[0].slice(2, match[0].indexOf("](")) || file.fileName;
      }
      if (seen.has(file.relPath)) {
        const first = results.find((item) => item.relPath === file.relPath);
        if (file.imageAlt && first && !first.imageAlt) first.imageAlt = file.imageAlt;
        continue;
      }
      seen.add(file.relPath);
      results.push(file);
      if (results.length >= maxItems) {
        return results;
      }
    }
  }

  return results;
}
