import { formatLocalFileLink, isLocalPathOrFileUrl, resolveWorkspaceReference } from "@shared/markdown-links";

interface Fence {
  marker: string;
  length: number;
}

function normalizeLine(line: string, fence: Fence, workspaceRoot?: string): string {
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
  const withBacktickedFileLinks = line.replace(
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
      return images
        .replace(/\\\[([\s\S]*?)\\\]/g, (_m, inner: string) => `$$${inner}$$`)
        .replace(/\\\((.+?)\\\)/g, (_m, inner: string) => `$${inner}$`)
        .replace(
          /(?<!!)\[([^\]]+)\]\(([^)\s]+)\)/g,
          (full, label: string, url: string) =>
            isLocalPathOrFileUrl(url) ? formatLocalFileLink(label, url, workspaceRoot) : full,
        );
    })
    .join("");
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
  return createStreamdownMarkdownNormalizer(workspaceRoot)(md);
}
