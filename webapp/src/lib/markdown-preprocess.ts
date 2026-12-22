import { fileCitationLabel, formatFileCitations } from "@shared/file-citations";
import {
  extractWorkspaceFileLinks, formatLocalFileLink, isLocalPathOrFileUrl, resolveWorkspaceReference, MAX_WORKSPACE_REFERENCES,
  workspaceRelativePath, type ReferencedWorkspaceFile,
} from "@shared/markdown-links";

/** Only opaque, in-message anchors enter Streamdown. Filenames never become Markdown links. */
export function prepareReaderCitations(md: string, workspaceRoot?: string, streaming = false) {
  const files = new Map<string, ReferencedWorkspaceFile>();
  const paths = new Set<string>();
  const reserved = md.includes("#tele-file-") ? new Set(md.match(/#tele-file-\d+/g)) : null;
  let nextKey = 0;
  const markdown = formatFileCitations(md, (file) => {
    const label = fileCitationLabel(file);
    if (streaming || !workspaceRoot || (file.purpose && file.purpose !== "output")) return label;
    const path = workspaceRelativePath(file.path, workspaceRoot, true);
    if (!path || /^(?:~|[a-z][a-z0-9+.-]*:)/i.test(path)) return label + "（工作区外或路径无效）";
    if (paths.has(path) || files.size >= MAX_WORKSPACE_REFERENCES) return label;
    let key: string;
    do {
      key = "#tele-file-" + nextKey++;
    } while (reserved?.has(key));
    paths.add(path);
    files.set(key, { relPath: path, fileName: file.fileName, lineRange: null });
    return "[附件](" + key + ")";
  }, streaming);
  // Citations and ordinary links share the same action limit. A cited image still
  // participates in the gallery when its Markdown image is present in the same reply.
  const footerFiles: ReferencedWorkspaceFile[] = [];
  const referencedFiles: ReferencedWorkspaceFile[] = [];
  for (const file of streaming ? [] : extractWorkspaceFileLinks(markdown, workspaceRoot)) {
    if (!paths.has(file.relPath)) {
      if (files.size + footerFiles.length >= MAX_WORKSPACE_REFERENCES) continue;
      footerFiles.push(file);
    }
    referencedFiles.push(file);
  }
  return { markdown, files, referencedFiles, footerFiles };
}

interface Fence {
  marker: string;
  length: number;
}

function normalizeLine(line: string, fence: Fence, workspaceRoot?: string, mathOnly = false): string {
  const marker = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
  if (marker) {
    if (!fence.marker) {
      fence.marker = marker[0];
      fence.length = marker.length;
    } else if (marker[0] === fence.marker && marker.length >= fence.length) {
      fence.marker = "";
    }
    return line;
  }

  if (fence.marker || (!line.includes("[") && !line.includes("\\"))) return line;
  if (/^\s*\\\[\s*$/.test(line) || /^\s*\\\]\s*$/.test(line)) return "$$";

  // Rewrite `[`code`](file://... or /home/...)` before splitting inline code spans so backticked labels aren't split apart.
  const withBacktickedFileLinks = mathOnly ? line : line.replace(
    /(?<!!)\[(`[^`\n]+`)\]\(([^)\s]+)\)/g,
    (full, label: string, url: string) =>
      isLocalPathOrFileUrl(url) ? formatLocalFileLink(label, url, workspaceRoot) : full,
  );

  const parts = withBacktickedFileLinks.split(/(`[^`]*`)/g);
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part;
      // Streamdown resolves relative URLs against the web origin and strips file:.
      // Canonicalize before sanitization so all local forms identify the same file.
      const images = workspaceRoot
        ? part.replace(/(!\[[^\]]*\]\()([^)\s]+)/g, (full, open: string, url: string) => {
            const ref = resolveWorkspaceReference(url, workspaceRoot, true);
            if (ref === undefined) return full;
            if (!ref) return open + "/";
            const path = workspaceRoot.replace(/\/+$/, "") + "/" + ref.relPath;
            return open + path.split("/").map(encodeURIComponent).join("/").replaceAll("(", "%28").replaceAll(")", "%29");
          })
        : part;
      const math = images
        .replace(/\\\[([\s\S]*?)\\\]/g, (_m, inner: string) => `$$${inner}$$`)
        .replace(/\\\((.+?)\\\)/g, (_m, inner: string) => `$${inner}$`);
      return mathOnly ? math : math.replace(
        /(?<!!)\[([^\]]+)\]\(([^)\s]+)\)/g,
        (full, label: string, url: string) =>
          isLocalPathOrFileUrl(url) ? formatLocalFileLink(label, url, workspaceRoot) : full,
      );
    })
    .join("");
}

/** TanStack handles Markdown escapes before inline extensions, so convert LaTeX delimiters first. */
export function normalizeWorkspaceMath(md: string): string {
  if (!/\\[[(]/.test(md)) return md;
  const fence: Fence = { marker: "", length: 0 };
  return md.split(/\r?\n/).map(line => normalizeLine(line, fence, undefined, true)).join("\n");
}

/** Cache complete lines while the message grows, and normalize the current line with its fence context. */
export function createStreamdownMarkdownNormalizer(workspaceRoot?: string): (md: string) => string {
  let sourcePrefix = "";
  let normalizedPrefix = "";
  let fence: Fence = { marker: "", length: 0 };

  return (md) => {
    if (!md.startsWith(sourcePrefix)) {
      sourcePrefix = "";
      normalizedPrefix = "";
      fence = { marker: "", length: 0 };
    }

    const lastNewline = md.lastIndexOf("\n");
    if (lastNewline >= sourcePrefix.length) {
      const completeLines = md.slice(sourcePrefix.length, lastNewline + 1).split(/\r?\n/);
      completeLines.pop();
      normalizedPrefix += completeLines
        .map((line) => normalizeLine(line, fence, workspaceRoot))
        .join("\n") + "\n";
      sourcePrefix = md.slice(0, lastNewline + 1);
    }

    return normalizedPrefix + normalizeLine(md.slice(sourcePrefix.length), { ...fence }, workspaceRoot);
  };
}

/** Normalize LaTeX delimiters and local file citations outside code. */
export function normalizeStreamdownMarkdown(md: string, workspaceRoot?: string): string {
  return createStreamdownMarkdownNormalizer(workspaceRoot)(formatFileCitations(md));
}
