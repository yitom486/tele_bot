import { streamFormat } from "@shared/preview-formats";

const CODE_EXT_RE =
  /\.(?:[cm]?[jt]sx?|py|go|rs|java|kts?|c|cc|cpp|cxx|h|hpp|cs|rb|php|sh|bash|zsh|fish|ps1|sql|css|scss|sass|less|vue|svelte|astro|toml|ini|cfg|conf|env|graphql|gql|proto|diff|patch|lua|r|swift|dart|exs?|scala|zig|nix|dockerfile|makefile|gitignore|npmrc|editorconfig|example)$/i;

const CODE_BASENAME_RE =
  /^(?:Dockerfile|Makefile|Justfile|Caddyfile|Procfile|Gemfile|Rakefile|\.gitignore|\.dockerignore|\.env(?:\.[a-z0-9._-]+)?)$/i;

/** Preview offers are based on the formats supported by the workspace viewer. */
export function workspacePreviewFormat(path: string) {
  const stream = streamFormat(path);
  if (stream) return stream.kind;
  if (/\.html?$/i.test(path)) return "html";
  if (/\.(?:png|jpe?g|webp|gif|svg)$/i.test(path)) return "image";
  if (/\.(?:md|markdown|mdown|mkd)$/i.test(path)) return "markdown";
  if (/\.(?:txt|csv|json|ya?ml|log|xml)$/i.test(path)) return "text";
  const baseName = path.split("/").pop() ?? path;
  if (CODE_EXT_RE.test(baseName) || CODE_BASENAME_RE.test(baseName)) return "code";
  return null;
}

let previewReturnFocusEl: HTMLElement | null = null;

export function setPreviewReturnFocus(el: HTMLElement | null) {
  previewReturnFocusEl = el;
}

export function getPreviewReturnFocus(): HTMLElement | null {
  return previewReturnFocusEl?.isConnected ? previewReturnFocusEl : null;
}

export type HtmlPreviewInspection =
  | { kind: "standalone"; refs: [] }
  | { kind: "local_assets"; refs: string[] }
  | { kind: "bundler_entry"; refs: string[] };

const BUNDLER_SOURCE_EXT_RE = /\.(?:[cm]?tsx?|jsx|vue|svelte|astro)(?:[?#]|$)/i;
const EXTERNAL_URL_RE = /^(?:https?:|\/\/|data:|blob:|mailto:|javascript:|#)/i;

function readTagAttr(attrs: string, name: string): string | null {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + "`" + `]+))`, "i");
  const m = re.exec(attrs);
  const raw = m?.[1] ?? m?.[2] ?? m?.[3];
  return raw ? raw.trim() : null;
}

/**
 * Inspects an HTML document to detect local external scripts/stylesheets that cannot
 * load inside an isolated srcDoc sandbox iframe (such as Vite/SPA source entrypoints).
 */
export function inspectHtmlPreview(html: string): HtmlPreviewInspection {
  const withoutComments = html.replace(/<!--[\s\S]*?-->/g, "");
  const bundlerRefs: string[] = [];
  const localAssetRefs: string[] = [];
  const seen = new Set<string>();

  const record = (ref: string, isBundler: boolean) => {
    if (!ref || EXTERNAL_URL_RE.test(ref) || seen.has(ref)) return;
    seen.add(ref);
    if (isBundler) {
      bundlerRefs.push(ref);
    } else {
      localAssetRefs.push(ref);
    }
  };

  // Scan <script ...> opening tags while skipping inline script bodies.
  const scriptTagRe = /<script\b([^>]*)>[\s\S]*?<\/script\s*>|<script\b([^>]*)\/?>/gi;
  let scrubbed = withoutComments.replace(scriptTagRe, (_full, attrs1: string | undefined, attrs2: string | undefined) => {
    const attrs = attrs1 ?? attrs2 ?? "";
    const src = readTagAttr(attrs, "src");
    if (src) {
      record(src, BUNDLER_SOURCE_EXT_RE.test(src));
    }
    return "";
  });

  for (const match of scrubbed.matchAll(/url\(\s*["']?([^)"']+?)["']?\s*\)/gi)) {
    const url = match[1];
    if (/\.(png|jpe?g|gif|webp|svg)(?:[?#]|$)/i.test(url)) record(url, false);
  }
  // Skip <style> bodies before scanning <link> tags.
  scrubbed = scrubbed.replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, "");

  for (const match of scrubbed.matchAll(/<img\b([^>]*)>/gi)) {
    const src = readTagAttr(match[1], "src");
    if (src) record(src, false);
  }
  const linkTagRe = /<link\b([^>]*)\/?>/gi;
  for (const match of scrubbed.matchAll(linkTagRe)) {
    const attrs = match[1] ?? "";
    const rel = (readTagAttr(attrs, "rel") ?? "").toLowerCase();
    const href = readTagAttr(attrs, "href");
    if (!href) continue;
    if (/\b(?:stylesheet|modulepreload|preload)\b/.test(rel)) {
      record(href, false);
    }
  }

  if (bundlerRefs.length > 0) {
    return { kind: "bundler_entry", refs: bundlerRefs };
  }
  if (localAssetRefs.length > 0) {
    return { kind: "local_assets", refs: localAssetRefs };
  }
  return { kind: "standalone", refs: [] };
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
