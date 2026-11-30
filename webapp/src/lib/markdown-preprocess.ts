function extractFileRefSuffix(url: string): { basename: string; lineRange: string | null } {
  const hashIdx = url.indexOf("#");
  const rawPath = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  const hash = hashIdx >= 0 ? url.slice(hashIdx + 1) : "";

  const lineMatch = /^L(\d+)(?:-L?(\d+))?$/i.exec(hash);
  const lineRange = lineMatch
    ? lineMatch[2]
      ? `${lineMatch[1]}-${lineMatch[2]}`
      : lineMatch[1]
    : null;

  const stripped = rawPath.replace(/^file:\/\//i, "").replace(/\/+$/, "");
  const lastSegment = stripped.split("/").pop() ?? "";
  let basename = lastSegment;
  try {
    basename = decodeURIComponent(lastSegment);
  } catch {
    // keep raw segment on malformed percent encoding
  }
  return { basename, lineRange };
}

function formatFileLink(label: string, url: string): string {
  const cleanLabel = label.trim().replace(/^`+|`+$/g, "");
  const { basename, lineRange } = extractFileRefSuffix(url);
  if (!cleanLabel) {
    if (!basename) return "";
    return `\`${lineRange ? `${basename}:${lineRange}` : basename}\``;
  }

  const looksLikePath = !/\s/.test(cleanLabel) && /[./\\]/.test(cleanLabel);
  if (looksLikePath) {
    const hasLineAlready = /(?::\d+|#L\d+)/i.test(cleanLabel);
    const suffix = lineRange && !hasLineAlready ? `:${lineRange}` : "";
    return `\`${cleanLabel}${suffix}\``;
  }

  if (basename) {
    return `${cleanLabel} (\`${lineRange ? `${basename}:${lineRange}` : basename}\`)`;
  }
  return cleanLabel;
}

/**
 * Normalizes LaTeX delimiters (`\[...\]`, `\(...\)`) and local `file://`
 * markdown links outside fenced code blocks and inline code spans so
 * Streamdown/rehype-harden renders file citations cleanly without `[blocked]`.
 */
export function normalizeStreamdownMarkdown(md: string): string {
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

    // Rewrite `[`code`](file://...)` before splitting inline code spans so backticked labels aren't split apart.
    const withBacktickedFileLinks = line.replace(
      /(?<!!)\[(`[^`\n]+`)\]\((file:\/\/[^)\s]+)\)/gi,
      (_full, label: string, url: string) => formatFileLink(label, url),
    );

    const parts = withBacktickedFileLinks.split(/(`[^`]*`)/g);
    const transformed = parts
      .map((part, idx) => {
        if (idx % 2 === 1) return part;
        return part
          .replace(/\\\[([\s\S]*?)\\\]/g, (_m, inner: string) => `$$${inner}$$`)
          .replace(/\\\((.+?)\\\)/g, (_m, inner: string) => `$${inner}$`)
          .replace(
            /(?<!!)\[([^\]]+)\]\((file:\/\/[^)\s]+)\)/gi,
            (_full, label: string, url: string) => formatFileLink(label, url),
          );
      })
      .join("");
    out.push(transformed);
  }

  return out.join("\n");
}
