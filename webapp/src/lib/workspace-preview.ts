/** Preview offers are based on the formats supported by the workspace viewer. */
export function workspacePreviewFormat(path: string) {
  if (/\.html?$/i.test(path)) return "html";
  if (/\.(?:png|jpe?g|webp|gif|svg)$/i.test(path)) return "image";
  if (/\.(?:md|markdown|mdown|mkd)$/i.test(path)) return "markdown";
  if (/\.(?:txt|csv|json|ya?ml|log|xml)$/i.test(path)) return "text";
  return null;
}

type WorkspaceMarkdownLink =
  | { kind: "external"; href: string }
  | { kind: "anchor"; fragment: string }
  | { kind: "file"; path: string; fragment: string };

function decode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

export function resolveWorkspaceMarkdownLink(filePath: string, href: string): WorkspaceMarkdownLink | null {
  if (!href || /[\u0000-\u0020\u007f\\]/.test(href)) return null;
  if (/^(https?:\/\/|mailto:)/i.test(href)) {
    try {
      return { kind: "external", href: new URL(href).href };
    } catch {
      return null;
    }
  }

  const hashIndex = href.indexOf("#");
  const fragment = hashIndex < 0 ? "" : decode(href.slice(hashIndex + 1));
  if (hashIndex === 0) return fragment ? { kind: "anchor", fragment } : null;
  const path = decode((hashIndex < 0 ? href : href.slice(0, hashIndex)).split("?")[0]);
  if (!path || path.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(path) || /[\u0000-\u001f\u007f\\]/.test(path)) {
    return null;
  }
  const parts = path.startsWith("/") ? [] : filePath.split("/").slice(0, -1);
  for (const part of path.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.length ? { kind: "file", path: parts.join("/"), fragment } : null;
}
