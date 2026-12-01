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

function normalizeSlashPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "");
}

export function extractLocalFileRef(url: string): ParsedLocalFileRef {
  const hashIdx = url.indexOf("#");
  const rawPath = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  const hash = hashIdx >= 0 ? url.slice(hashIdx + 1) : "";

  const lineMatch = /^L(\d+)(?:-L?(\d+))?$/i.exec(hash);
  const lineRange = lineMatch
    ? lineMatch[2]
      ? `${lineMatch[1]}-${lineMatch[2]}`
      : lineMatch[1]
    : null;

  const withoutScheme = rawPath.replace(/^file:\/\//i, "").replace(/\/+$/, "");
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
