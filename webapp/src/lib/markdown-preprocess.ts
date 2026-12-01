import { formatLocalFileLink, isLocalPathOrFileUrl } from "@shared/markdown-links";

/**
 * Normalizes LaTeX delimiters (`\[...\]`, `\(...\)`) and local file
 * markdown links (`file://...`, `/home/.../a.ts:50`, `./a.ts`) outside fenced
 * code blocks and inline code spans so Streamdown/rehype-harden renders file
 * citations cleanly without `[blocked]`.
 */
export function normalizeStreamdownMarkdown(md: string, workspaceRoot?: string): string {
  if (!md) return "";
  const lines = md.split(/\r?\n/);
  const out: string[] = [];
  let inFence = false;
  let fenceChar = "`";
  let fenceLen = 3;

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
      }
      out.push(line);
      continue;
    }

    if (inFence) {
      out.push(line);
      continue;
    }

    if (/^\s*\\\[\s*$/.test(line) || /^\s*\\\]\s*$/.test(line)) {
      out.push("$$");
      continue;
    }

    // Rewrite `[`code`](file://... or /home/...)` before splitting inline code spans so backticked labels aren't split apart.
    const withBacktickedFileLinks = line.replace(
      /(?<!!)\[(`[^`\n]+`)\]\(([^)\s]+)\)/g,
      (full, label: string, url: string) =>
        isLocalPathOrFileUrl(url) ? formatLocalFileLink(label, url, workspaceRoot) : full,
    );

    const parts = withBacktickedFileLinks.split(/(`[^`]*`)/g);
    const transformed = parts
      .map((part, idx) => {
        if (idx % 2 === 1) return part;
        return part
          .replace(/\\\[([\s\S]*?)\\\]/g, (_m, inner: string) => `$$${inner}$$`)
          .replace(/\\\((.+?)\\\)/g, (_m, inner: string) => `$${inner}$`)
          .replace(
            /(?<!!)\[([^\]]+)\]\(([^)\s]+)\)/g,
            (full, label: string, url: string) =>
              isLocalPathOrFileUrl(url) ? formatLocalFileLink(label, url, workspaceRoot) : full,
          );
      })
      .join("");
    out.push(transformed);
  }

  return out.join("\n");
}
