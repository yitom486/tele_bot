import { parse, serialize, type DefaultTreeAdapterTypes } from "parse5";
import { resolveWorkspaceMarkdownLink } from "./workspace-preview";

type ReadFile = (path: string, signal: AbortSignal) => Promise<Blob>;
const image = /\.(?:png|jpe?g|webp|gif|svg)$/i;
const maxFiles = 24;
const maxBytes = 12 * 1024 * 1024;

function relativeAsset(base: string, ref: string, css: boolean) {
  if (!base || /^(?:\/|[a-z][\w+.-]*:)/i.test(base) || /^[\/\\#?]/.test(ref)) return null;
  const link = resolveWorkspaceMarkdownLink(base, ref.replaceAll(" ", "%20"));
  if (link?.kind !== "file" || link.path.startsWith("/") || !(css ? /\.css$/i : image).test(link.path)) return null;
  return link.path;
}

function dataUri(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

// Only invoked after an explicit click. Never use a path sent by iframe code.
// Parse inertly, resolve against the original file, and embed only passive assets.
export async function embedHtmlAssets(source: string, path: string, read: ReadFile, signal: AbortSignal) {
  const doc = parse(source);
  const cache = new Map<string, string>();
  let bytes = 0;
  let embedded = 0;
  let missed = 0;

  async function load(base: string, ref: string, css: boolean): Promise<string | null> {
    if (!ref || /^(?:data:|https?:|blob:|#|\/\/)/i.test(ref)) return null;
    const file = relativeAsset(base, ref.trim(), css);
    if (!file) { missed++; return null; }
    if (!cache.has(file)) {
      if (cache.size >= maxFiles || bytes >= maxBytes) { missed++; return null; }
      cache.set(file, "");
      try {
        signal.throwIfAborted();
        const blob = await read(file, signal);
        bytes += blob.size;
        const mime = blob.type.split(";")[0];
        if (bytes <= maxBytes && (css ? mime === "text/css" : /^image\/(?:jpeg|png|webp|gif|svg\+xml)$/.test(mime))) {
          const resource = css ? new Blob([await rewriteCss(await blob.text(), file)], { type: "text/css;charset=utf-8" }) : blob;
          cache.set(file, await dataUri(resource));
        }
      } catch {
        signal.throwIfAborted();
      }
    }
    const uri = cache.get(file);
    if (!uri || (embedded += uri.length) > maxBytes * 2) { missed++; return null; }
    return uri;
  }

  async function rewriteCss(css: string, base: string) {
    const parts: string[] = [];
    let start = 0;
    for (const match of css.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s)"']+))\s*\)/gi)) {
      const uri = await load(base, match[1] ?? match[2] ?? match[3], false);
      if (!uri) continue;
      parts.push(css.slice(start, match.index), 'url("' + uri + '")');
      start = match.index + match[0].length;
    }
    return parts.join("") + css.slice(start);
  }

  const pending: DefaultTreeAdapterTypes.ParentNode[] = [doc];
  while (pending.length) {
    signal.throwIfAborted();
    const parent = pending.pop()!;
    parent.childNodes = parent.childNodes.filter(node => {
      if (!("tagName" in node)) return true;
      if (["script", "iframe", "object", "embed", "base"].includes(node.tagName)) return false;
      return node.tagName !== "meta" || !node.attrs.some(a => a.name === "http-equiv");
    });
    for (const node of parent.childNodes) {
      if (!("tagName" in node)) continue;
      pending.push(node);
      if (node.tagName === "img" || node.tagName === "source") {
        node.attrs = node.attrs.filter(attr => attr.name !== "srcset");
      }
      const attr = (name: string) => node.attrs.find(a => a.name === name);
      const css = node.tagName === "link" && /\bstylesheet\b/i.test(attr("rel")?.value ?? "");
      const target = css ? attr("href") : node.tagName === "img" ? attr("src") : null;
      if (target) {
        const uri = await load(path, target.value, css);
        if (uri) target.value = uri;
      }
      if (node.tagName === "style") {
        for (const text of node.childNodes) if ("value" in text) text.value = await rewriteCss(text.value, path);
      }
      const style = attr("style");
      if (style) style.value = await rewriteCss(style.value, path);
    }
  }
  return { content: serialize(doc), missed };
}
