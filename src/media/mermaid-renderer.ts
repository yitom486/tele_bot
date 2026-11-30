import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Resvg } from "@resvg/resvg-js";
import { render as renderPele } from "pele";

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47];
const MAX_SVG_CAPTURE_BYTES = 4 * 1024 * 1024;
const SAFE_CSS_COLOR_REGEX =
  /^(?:#[0-9a-f]{3,8}|(?:rgba?|hsla?|oklch|oklab)\([0-9a-zA-Z.,%\s/+-]+\))$/i;

const BUNDLED_CJK_FONT_FAMILY = "Noto Sans SC";
const BUNDLED_CJK_FONT_PATH = fileURLToPath(
  new URL("../../assets/fonts/NotoSansSC-Regular.otf", import.meta.url),
);

export function resolveBundledFontPath(): string | null {
  return existsSync(BUNDLED_CJK_FONT_PATH) ? BUNDLED_CJK_FONT_PATH : null;
}

const SANS_FONT_CANDIDATES: Array<{ file: string; family: string }> = [
  { file: "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", family: "Noto Sans CJK SC" },
  { file: "/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc", family: "Noto Sans CJK SC" },
  { file: "/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf", family: "Droid Sans Fallback" },
  { file: "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc", family: "WenQuanYi Zen Hei" },
  { file: "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", family: "DejaVu Sans" },
];

const MONO_FONT_CANDIDATES: Array<{ file: string; family: string }> = [
  { file: "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", family: "Noto Sans Mono CJK SC" },
  { file: "/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc", family: "Noto Sans Mono CJK SC" },
  { file: "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf", family: "DejaVu Sans Mono" },
];

function detectDefaultFont(
  candidates: Array<{ file: string; family: string }>,
  fallback: string,
): string {
  for (const item of candidates) {
    if (existsSync(item.file)) return item.family;
  }
  return fallback;
}

export function sanitizeCssBackground(raw?: string, theme: "dark" | "light" = "dark"): string {
  const fallback = theme === "light" ? "#ffffff" : "#17212b";
  const candidate = raw?.trim();
  if (!candidate || candidate.length > 64) return fallback;
  return SAFE_CSS_COLOR_REGEX.test(candidate) ? candidate : fallback;
}

export function sanitizeSvgForHeadlessCapture(svg: string): string {
  let clean = svg
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<script\b[^>]*\/>/gi, "")
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");

  clean = clean.replace(/<svg\b([^>]*)>/i, (_match, rawAttrs: string) => {
    let attrs = rawAttrs;
    if (!/\bxmlns\s*=/i.test(attrs)) {
      attrs += ' xmlns="http://www.w3.org/2000/svg"';
    }
    const vbMatch = attrs.match(
      /\bviewBox\s*=\s*["']\s*([-\d.]+)\s+([-\d.]+)\s+([\d.]+)\s+([\d.]+)\s*["']/i,
    );
    if (vbMatch) {
      const vbW = Math.ceil(Number(vbMatch[3]));
      const vbH = Math.ceil(Number(vbMatch[4]));
      if (Number.isFinite(vbW) && Number.isFinite(vbH) && vbW > 0 && vbH > 0) {
        const hasPercentWidth = /\bwidth\s*=\s*["'][^"']*%[^"']*["']/i.test(attrs);
        const hasWidth = /\bwidth\s*=/i.test(attrs);
        const hasHeight = /\bheight\s*=/i.test(attrs);
        if (hasPercentWidth) {
          attrs = attrs.replace(/\bwidth\s*=\s*["'][^"']*["']/i, `width="${vbW}"`);
        } else if (!hasWidth) {
          attrs += ` width="${vbW}"`;
        }
        if (hasPercentWidth && /\bheight\s*=\s*["'][^"']*%[^"']*["']/i.test(attrs)) {
          attrs = attrs.replace(/\bheight\s*=\s*["'][^"']*["']/i, `height="${vbH}"`);
        } else if (!hasHeight) {
          attrs += ` height="${vbH}"`;
        }
      }
    }
    return `<svg${attrs}>`;
  });

  return clean;
}

function splitCssDeclarations(styleText: string): string[] {
  const parts: string[] = [];
  let current = "";
  let depth = 0;
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < styleText.length; i++) {
    const ch = styleText[i]!;
    if (quote) {
      current += ch;
      if (ch === quote && styleText[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "(") {
      depth += 1;
      current += ch;
      continue;
    }
    if (ch === ")") {
      depth = Math.max(0, depth - 1);
      current += ch;
      continue;
    }
    if (ch === ";" && depth === 0) {
      if (current.trim()) parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function findMatchingParen(text: string, openIdx: number): number {
  let depth = 0;
  let quote: '"' | "'" | null = null;
  for (let i = openIdx; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote && text[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelComma(inner: string): [string, string | undefined] {
  let depth = 0;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (quote) {
      if (ch === quote && inner[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      return [inner.slice(0, i).trim(), inner.slice(i + 1).trim()];
    }
  }
  return [inner.trim(), undefined];
}

function resolveCssVarsOnce(input: string, varMap: Map<string, string>): string {
  let out = "";
  let i = 0;
  while (i < input.length) {
    const idx = input.indexOf("var(", i);
    if (idx === -1) {
      out += input.slice(i);
      break;
    }
    out += input.slice(i, idx);
    const closeIdx = findMatchingParen(input, idx + 3);
    if (closeIdx === -1) {
      out += input.slice(idx);
      break;
    }
    const inner = input.slice(idx + 4, closeIdx);
    const [rawName, fallback] = splitTopLevelComma(inner);
    const name = rawName.trim();
    const resolved = varMap.get(name);
    if (resolved !== undefined) {
      out += resolved;
    } else if (fallback !== undefined) {
      out += resolveCssVarsOnce(fallback, varMap);
    } else {
      out += `var(${inner})`;
    }
    i = closeIdx + 1;
  }
  return out;
}

function resolveCssVars(input: string, varMap: Map<string, string>): string {
  let cur = input;
  for (let pass = 0; pass < 6; pass++) {
    const next = resolveCssVarsOnce(cur, varMap);
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

function parseRgbColor(raw: string): [number, number, number] | null {
  const v = raw.trim().toLowerCase();
  if (/^#[0-9a-f]{3}$/.test(v)) {
    return [
      parseInt(v[1]! + v[1]!, 16),
      parseInt(v[2]! + v[2]!, 16),
      parseInt(v[3]! + v[3]!, 16),
    ];
  }
  if (/^#[0-9a-f]{6}$/.test(v)) {
    return [
      parseInt(v.slice(1, 3), 16),
      parseInt(v.slice(3, 5), 16),
      parseInt(v.slice(5, 7), 16),
    ];
  }
  if (/^#[0-9a-f]{8}$/.test(v)) {
    return [
      parseInt(v.slice(1, 3), 16),
      parseInt(v.slice(3, 5), 16),
      parseInt(v.slice(5, 7), 16),
    ];
  }
  const m = v.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/);
  if (m) {
    return [
      Math.max(0, Math.min(255, Math.round(Number(m[1])))),
      Math.max(0, Math.min(255, Math.round(Number(m[2])))),
      Math.max(0, Math.min(255, Math.round(Number(m[3])))),
    ];
  }
  return null;
}

function resolveColorMix(input: string): string {
  return input.replace(
    /color-mix\(\s*in\s+srgb\s*,\s*([^,()]+(?:\([^()]*\))?)\s+([\d.]+)%\s*,\s*([^,()]+(?:\([^()]*\))?)\s*\)/gi,
    (_m, c1Raw: string, pctRaw: string, c2Raw: string) => {
      const c1 = parseRgbColor(c1Raw);
      const c2 = parseRgbColor(c2Raw);
      const pct = Math.max(0, Math.min(100, Number(pctRaw))) / 100;
      if (!c1 || !c2 || !Number.isFinite(pct)) return c1Raw.trim();
      const mix = (a: number, b: number) =>
        Math.max(0, Math.min(255, Math.round(a * pct + b * (1 - pct))))
          .toString(16)
          .padStart(2, "0");
      return `#${mix(c1[0], c2[0])}${mix(c1[1], c2[1])}${mix(c1[2], c2[2])}`;
    },
  );
}

function buildThemeVarMap(options: {
  theme: "dark" | "light";
  backgroundColor: string;
  fontFamily: string;
  monoFontFamily: string;
}): Map<string, string> {
  const isDark = options.theme === "dark";
  const entries: Array<[string, string]> = isDark
    ? [
        ["--pele-bg", options.backgroundColor],
        ["--pele-fg", "#e6edf3"],
        ["--pele-fg-on-light", "#1f2328"],
        ["--pele-fg-on-dark", "#ffffff"],
        ["--pele-muted", "#8b949e"],
        ["--pele-line", "#7d8fa3"],
        ["--pele-surface", "#22303e"],
        ["--pele-surface-alt", "#1c2834"],
        ["--pele-border", "#4a6178"],
        ["--pele-accent", "#58a6ff"],
        ["--pele-critical", "#f85149"],
        ["--pele-radius", "6px"],
        ["--pele-title-weight", "bold"],
        ["--pele-heading-weight", "bold"],
        ["--pele-bold-weight", "bold"],
        ["--pele-font", options.fontFamily],
        ["--pele-font-mono", options.monoFontFamily],
        ["--pele-series-1", "#58a6ff"],
        ["--pele-series-2", "#f0883e"],
        ["--pele-series-3", "#3fb950"],
        ["--pele-series-4", "#f85149"],
        ["--pele-series-5", "#56d4dd"],
        ["--pele-series-6", "#d29922"],
        ["--pele-series-7", "#bc8cff"],
        ["--pele-series-8", "#a5d6ff"],
      ]
    : [
        ["--pele-bg", options.backgroundColor],
        ["--pele-fg", "#1f2328"],
        ["--pele-fg-on-light", "#1f2328"],
        ["--pele-fg-on-dark", "#ffffff"],
        ["--pele-muted", "#656d76"],
        ["--pele-line", "#334155"],
        ["--pele-surface", "#f6f8fa"],
        ["--pele-surface-alt", "#eaeef2"],
        ["--pele-border", "#94a3b8"],
        ["--pele-accent", "#2563eb"],
        ["--pele-critical", "#dc2626"],
        ["--pele-radius", "6px"],
        ["--pele-title-weight", "bold"],
        ["--pele-heading-weight", "bold"],
        ["--pele-bold-weight", "bold"],
        ["--pele-font", options.fontFamily],
        ["--pele-font-mono", options.monoFontFamily],
        ["--pele-series-1", "#4c78a8"],
        ["--pele-series-2", "#f58518"],
        ["--pele-series-3", "#54a24b"],
        ["--pele-series-4", "#e45756"],
        ["--pele-series-5", "#72b7b2"],
        ["--pele-series-6", "#eeca3b"],
        ["--pele-series-7", "#b279a2"],
        ["--pele-series-8", "#9d755d"],
      ];

  const map = new Map<string, string>(entries);
  map.set("--_bg", options.backgroundColor);
  map.set("--_fg", map.get("--pele-fg")!);
  map.set("--_m", map.get("--pele-muted")!);
  map.set("--_l", map.get("--pele-line")!);
  map.set("--_s", map.get("--pele-surface")!);
  map.set("--_a", map.get("--pele-surface-alt")!);
  map.set("--_b", map.get("--pele-border")!);
  map.set("--_c", map.get("--pele-accent")!);
  map.set("--_r", map.get("--pele-radius")!);
  map.set("--_tw", map.get("--pele-title-weight")!);
  map.set("--_hw", map.get("--pele-heading-weight")!);
  map.set("--_w", map.get("--pele-bold-weight")!);
  map.set("--_fm", options.monoFontFamily);
  return map;
}

function cleanStyleAttribute(rawStyle: string): { style: string; extractedRx?: string } {
  const decls = splitCssDeclarations(rawStyle);
  let hasFontFamily = false;
  for (const d of decls) {
    const colon = d.indexOf(":");
    if (colon > 0 && d.slice(0, colon).trim().toLowerCase() === "font-family") {
      hasFontFamily = true;
      break;
    }
  }

  let extractedRx: string | undefined;
  const kept: string[] = [];

  for (const decl of decls) {
    const colon = decl.indexOf(":");
    if (colon <= 0) continue;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    const val = decl.slice(colon + 1).trim();

    if (prop.startsWith("--")) continue;
    if (prop === "max-width" || (prop === "height" && val === "auto")) continue;
    if (prop === "rx") {
      const m = val.match(/^([\d.]+)(?:px)?$/i);
      if (m) extractedRx = m[1];
      continue;
    }
    if (prop === "font") {
      const fm = val.match(/^([\d.]+px)\s+(.+)$/i);
      if (fm) {
        kept.push(`font-size:${fm[1]}`);
        if (!hasFontFamily) {
          kept.push(`font-family:${fm[2]}`);
        }
        continue;
      }
    }
    kept.push(`${prop}:${val}`);
  }

  return { style: kept.join(";"), extractedRx };
}

/**
 * Resolve Pele CSS custom properties, `color-mix()`, `currentColor`, CSS `font:` shorthands,
 * `<rect rx>` styles, and outer padding/background into standalone SVG safe for Resvg rasterization.
 */
export function prepareSvgForRaster(
  svg: string,
  options: {
    theme: "dark" | "light";
    backgroundColor: string;
    fontFamily?: string;
    monoFontFamily?: string;
    padding?: number;
  },
): { svg: string; width: number; height: number } {
  const hasBundled = resolveBundledFontPath() !== null;
  const sansFont =
    options.fontFamily?.trim() ||
    (hasBundled ? BUNDLED_CJK_FONT_FAMILY : detectDefaultFont(SANS_FONT_CANDIDATES, "DejaVu Sans"));
  const monoFont =
    options.monoFontFamily?.trim() ||
    (hasBundled
      ? BUNDLED_CJK_FONT_FAMILY
      : detectDefaultFont(MONO_FONT_CANDIDATES, "DejaVu Sans Mono"));
  const padding = options.padding ?? 24;

  const varMap = buildThemeVarMap({
    theme: options.theme,
    backgroundColor: options.backgroundColor,
    fontFamily: sansFont,
    monoFontFamily: monoFont,
  });

  // Harvest diagram-specific custom properties emitted on root <svg style="..."> (e.g. --_s0..--_s7)
  const rootMatch = svg.match(/<svg\b([^>]*)>/i);
  const rootAttrs = rootMatch?.[1] ?? "";
  const rootStyleMatch = rootAttrs.match(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  const rootStyle = rootStyleMatch?.[1] ?? rootStyleMatch?.[2] ?? "";
  for (const decl of splitCssDeclarations(rootStyle)) {
    const colon = decl.indexOf(":");
    if (colon <= 0) continue;
    const prop = decl.slice(0, colon).trim();
    const val = decl.slice(colon + 1).trim();
    if (prop.startsWith("--") && val && !varMap.has(prop)) {
      varMap.set(prop, val);
    }
  }

  // First expand varMap entries among themselves
  for (const [k, v] of varMap.entries()) {
    varMap.set(k, resolveCssVars(v, varMap));
  }

  const fgColor = varMap.get("--pele-fg") ?? (options.theme === "dark" ? "#e6edf3" : "#1f2328");

  let processed = resolveCssVars(svg, varMap);
  processed = resolveColorMix(processed);

  // Clean tags: resolve currentColor, clean style strings, and promote <rect rx>
  processed = processed.replace(/<([a-zA-Z0-9:-]+)\b([^>]*)>/g, (_m, tag: string, rawAttrs: string) => {
    let attrs = rawAttrs.replace(/\bcurrentColor\b/gi, fgColor);
    const isSelfClosing = attrs.trimEnd().endsWith("/");
    if (isSelfClosing) {
      attrs = attrs.slice(0, attrs.lastIndexOf("/"));
    }

    let extractedRx: string | undefined;
    attrs = attrs.replace(/\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i, (_sm, d1: string, d2: string) => {
      const cleaned = cleanStyleAttribute(d1 ?? d2 ?? "");
      extractedRx = cleaned.extractedRx;
      return cleaned.style ? `style="${cleaned.style}"` : "";
    });

    if (tag.toLowerCase() === "rect" && extractedRx && !/\brx\s*=/i.test(attrs)) {
      attrs += ` rx="${extractedRx}" ry="${extractedRx}"`;
    }

    return `<${tag}${attrs}${isSelfClosing ? " /" : ""}>`;
  });

  // Determine geometry and add padded viewBox + solid background rect
  let minX = 0;
  let minY = 0;
  let vbW = 600;
  let vbH = 400;

  const updatedRootMatch = processed.match(/<svg\b([^>]*)>/i);
  const updatedAttrs = updatedRootMatch?.[1] ?? "";
  const vbMatch = updatedAttrs.match(
    /\bviewBox\s*=\s*["']\s*([-\d.]+)\s+([-\d.]+)\s+([\d.]+)\s+([\d.]+)\s*["']/i,
  );
  if (vbMatch) {
    minX = Number(vbMatch[1]);
    minY = Number(vbMatch[2]);
    vbW = Math.max(1, Number(vbMatch[3]));
    vbH = Math.max(1, Number(vbMatch[4]));
  } else {
    const wMatch = updatedAttrs.match(/\bwidth\s*=\s*["']\s*([\d.]+)(?:px)?\s*["']/i);
    const hMatch = updatedAttrs.match(/\bheight\s*=\s*["']\s*([\d.]+)(?:px)?\s*["']/i);
    if (wMatch) vbW = Math.max(1, Number(wMatch[1]));
    if (hMatch) vbH = Math.max(1, Number(hMatch[1]));
  }

  const outMinX = minX - padding;
  const outMinY = minY - padding;
  const outW = vbW + padding * 2;
  const outH = vbH + padding * 2;
  const pxW = Math.ceil(outW);
  const pxH = Math.ceil(outH);

  processed = processed.replace(/<svg\b([^>]*)>/i, (_m, attrs: string) => {
    let next = attrs;
    const vbAttr = `viewBox="${outMinX} ${outMinY} ${outW} ${outH}"`;
    next = /\bviewBox\s*=/i.test(next)
      ? next.replace(/\bviewBox\s*=\s*["'][^"']*["']/i, vbAttr)
      : `${next} ${vbAttr}`;

    next = /\bwidth\s*=/i.test(next)
      ? next.replace(/\bwidth\s*=\s*["'][^"']*["']/i, `width="${pxW}"`)
      : `${next} width="${pxW}"`;

    next = /\bheight\s*=/i.test(next)
      ? next.replace(/\bheight\s*=\s*["'][^"']*["']/i, `height="${pxH}"`)
      : `${next} height="${pxH}"`;

    const bgRect = `<rect x="${outMinX}" y="${outMinY}" width="${outW}" height="${outH}" fill="${options.backgroundColor}"/>`;
    return `<svg${next}>${bgRect}`;
  });

  return { svg: processed, width: pxW, height: pxH };
}

export interface MermaidBlock {
  startOffset: number;
  endOffset: number;
  source: string;
}

export interface MermaidRendererOptions {
  /** @deprecated Unused now that Mermaid rendering runs natively via Pele + Resvg without Chrome. */
  executablePath?: string;
  theme?: "dark" | "light";
  idleCloseMs?: number;
  timeoutMs?: number;
  maxCacheEntries?: number;
}

export type MermaidRenderResult =
  | { ok: true; png: Buffer; cached: boolean }
  | { ok: false; error: string };

/** Extract top-level ```mermaid / ~~~mermaid fenced blocks with exact UTF-16 string offsets. */
export function extractMermaidBlocks(markdown: string): MermaidBlock[] {
  if (!markdown || !markdown.includes("mermaid")) return [];
  const blocks: MermaidBlock[] = [];
  let pos = 0;
  let inOtherFence = false;
  let otherFenceChar = "`";
  let otherFenceLen = 3;

  let inMermaid = false;
  let mermaidFenceChar = "`";
  let mermaidFenceLen = 3;
  let mermaidBlockStart = 0;
  let mermaidContentStart = 0;

  while (pos < markdown.length) {
    const nl = markdown.indexOf("\n", pos);
    const lineEnd = nl === -1 ? markdown.length : nl + 1;
    const rawLine = markdown.slice(pos, nl === -1 ? markdown.length : nl);
    const cleanLine = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

    const fenceMatch = cleanLine.match(/^\s*(`{3,}|~{3,})\s*(.*)$/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const info = fenceMatch[2].trim().toLowerCase();

      if (inMermaid) {
        if (marker[0] === mermaidFenceChar && marker.length >= mermaidFenceLen && info === "") {
          const source = markdown.slice(mermaidContentStart, pos).trim();
          if (source) {
            blocks.push({
              startOffset: mermaidBlockStart,
              endOffset: nl === -1 ? markdown.length : nl,
              source,
            });
          }
          inMermaid = false;
        }
      } else if (inOtherFence) {
        if (marker[0] === otherFenceChar && marker.length >= otherFenceLen && info === "") {
          inOtherFence = false;
        }
      } else {
        if (info === "mermaid" || info.startsWith("mermaid ")) {
          inMermaid = true;
          mermaidFenceChar = marker[0];
          mermaidFenceLen = marker.length;
          mermaidBlockStart = pos;
          mermaidContentStart = lineEnd;
        } else {
          inOtherFence = true;
          otherFenceChar = marker[0];
          otherFenceLen = marker.length;
        }
      }
    }

    pos = lineEnd;
  }

  return blocks;
}

export class MermaidRenderer {
  private readonly theme: "dark" | "light";
  private readonly maxCacheEntries: number;
  private readonly cache = new Map<string, Buffer>();
  private readonly bundledFontPath: string | null;
  private readonly sansFont: string;
  private readonly monoFont: string;
  private disposed = false;

  constructor(options: MermaidRendererOptions = {}) {
    this.theme = options.theme ?? "dark";
    this.maxCacheEntries = options.maxCacheEntries ?? 64;
    this.bundledFontPath = resolveBundledFontPath();
    if (this.bundledFontPath) {
      this.sansFont = BUNDLED_CJK_FONT_FAMILY;
      this.monoFont = BUNDLED_CJK_FONT_FAMILY;
    } else {
      this.sansFont = detectDefaultFont(SANS_FONT_CANDIDATES, "DejaVu Sans");
      this.monoFont = detectDefaultFont(MONO_FONT_CANDIDATES, "DejaVu Sans Mono");
    }
  }

  private cacheKey(source: string): string {
    return createHash("sha256").update(`${this.theme}:${source}`).digest("hex");
  }

  private putCache(key: string, png: Buffer): void {
    if (this.cache.has(key)) this.cache.delete(key);
    this.cache.set(key, png);
    if (this.cache.size > this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest) this.cache.delete(oldest);
    }
  }

  private rasterizeSvg(
    svg: string,
    theme: "dark" | "light",
    backgroundColor: string,
  ): Buffer {
    const prepared = prepareSvgForRaster(svg, {
      theme,
      backgroundColor,
      fontFamily: this.sansFont,
      monoFontFamily: this.monoFont,
      padding: 24,
    });
    const zoom = Math.max(
      0.5,
      Math.min(2, 3200 / Math.max(1, prepared.width), 4000 / Math.max(1, prepared.height)),
    );
    const resvg = new Resvg(prepared.svg, {
      fitTo: { mode: "zoom", value: zoom },
      background: backgroundColor,
      font: this.bundledFontPath
        ? {
            loadSystemFonts: false,
            fontFiles: [this.bundledFontPath],
            defaultFontFamily: BUNDLED_CJK_FONT_FAMILY,
            sansSerifFamily: BUNDLED_CJK_FONT_FAMILY,
            serifFamily: BUNDLED_CJK_FONT_FAMILY,
            monospaceFamily: BUNDLED_CJK_FONT_FAMILY,
          }
        : {
            loadSystemFonts: true,
            defaultFontFamily: this.sansFont,
            sansSerifFamily: this.sansFont,
            monospaceFamily: this.monoFont,
          },
    });
    return Buffer.from(resvg.render().asPng());
  }

  async renderToPng(source: string): Promise<MermaidRenderResult> {
    const clean = source.trim();
    if (!clean) return { ok: false, error: "Empty mermaid diagram" };

    const key = this.cacheKey(clean);
    const hit = this.cache.get(key);
    if (hit) {
      this.putCache(key, hit);
      return { ok: true, png: hit, cached: true };
    }

    if (this.disposed) {
      return { ok: false, error: "MermaidRenderer disposed" };
    }

    try {
      const bg = sanitizeCssBackground(undefined, this.theme);
      const { svg } = renderPele(clean, {
        links: false,
        images: false,
        responsive: false,
        fontFamily: this.sansFont,
        fontFamilyMono: this.monoFont,
      });
      const png = this.rasterizeSvg(svg, this.theme, bg);
      if (
        png.length < 8 ||
        png[0] !== PNG_MAGIC[0] ||
        png[1] !== PNG_MAGIC[1] ||
        png[2] !== PNG_MAGIC[2] ||
        png[3] !== PNG_MAGIC[3]
      ) {
        return { ok: false, error: "Invalid PNG output from Resvg" };
      }
      this.putCache(key, png);
      return { ok: true, png, cached: false };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async renderSvgToPng(
    svg: string,
    options?: { theme?: "dark" | "light"; backgroundColor?: string },
  ): Promise<MermaidRenderResult> {
    const rawSvg = svg.trim();
    if (!rawSvg || !/<svg\b/i.test(rawSvg)) {
      return { ok: false, error: "Invalid SVG payload" };
    }
    if (Buffer.byteLength(rawSvg, "utf8") > MAX_SVG_CAPTURE_BYTES) {
      return { ok: false, error: "SVG payload exceeds 4 MB limit" };
    }

    const sanitizedSvg = sanitizeSvgForHeadlessCapture(rawSvg);
    const resolvedTheme = options?.theme ?? this.theme;
    const bg = sanitizeCssBackground(options?.backgroundColor, resolvedTheme);
    const key = createHash("sha256").update(`svg:${resolvedTheme}:${bg}:${sanitizedSvg}`).digest("hex");

    const hit = this.cache.get(key);
    if (hit) {
      this.putCache(key, hit);
      return { ok: true, png: hit, cached: true };
    }

    if (this.disposed) {
      return { ok: false, error: "MermaidRenderer disposed" };
    }

    try {
      const png = this.rasterizeSvg(sanitizedSvg, resolvedTheme, bg);
      if (
        png.length < 8 ||
        png[0] !== PNG_MAGIC[0] ||
        png[1] !== PNG_MAGIC[1] ||
        png[2] !== PNG_MAGIC[2] ||
        png[3] !== PNG_MAGIC[3]
      ) {
        return { ok: false, error: "Invalid PNG output from Resvg" };
      }
      this.putCache(key, png);
      return { ok: true, png, cached: false };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.cache.clear();
  }
}
