import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import puppeteer, { type Browser } from "puppeteer-core";

const DEFAULT_CHROME_PATHS = [
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47];

export interface MermaidBlock {
  startOffset: number;
  endOffset: number;
  source: string;
}

export interface MermaidRendererOptions {
  executablePath?: string;
  theme?: "dark" | "light";
  idleCloseMs?: number;
  timeoutMs?: number;
  maxCacheEntries?: number;
}

export type MermaidRenderResult =
  | { ok: true; png: Buffer; cached: boolean }
  | { ok: false; error: string };

export function detectChromeExecutable(explicitPath?: string): string | null {
  const candidates = [explicitPath, process.env.CHROME_PATH, ...DEFAULT_CHROME_PATHS].filter(
    (p): p is string => Boolean(p && p.trim()),
  );
  for (const path of candidates) {
    if (existsSync(path)) return path;
  }
  return null;
}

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
  private readonly idleCloseMs: number;
  private readonly timeoutMs: number;
  private readonly maxCacheEntries: number;
  private readonly explicitExecutablePath?: string;
  private readonly cache = new Map<string, Buffer>();
  private browser: Browser | null = null;
  private browserLaunchPromise: Promise<Browser> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private activeCount = 0;
  private readonly waiters: Array<() => void> = [];
  private disposed = false;

  constructor(options: MermaidRendererOptions = {}) {
    this.explicitExecutablePath = options.executablePath;
    this.theme = options.theme ?? "dark";
    this.idleCloseMs = options.idleCloseMs ?? 5 * 60_000;
    this.timeoutMs = options.timeoutMs ?? 12_000;
    this.maxCacheEntries = options.maxCacheEntries ?? 64;
  }

  private resolveMermaidScriptPath(): string {
    const req = createRequire(import.meta.url);
    return req.resolve("mermaid/dist/mermaid.min.js");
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

  private async acquireSlot(): Promise<void> {
    if (this.activeCount < 2) {
      this.activeCount += 1;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    this.activeCount += 1;
  }

  private releaseSlot(): void {
    this.activeCount = Math.max(0, this.activeCount - 1);
    const next = this.waiters.shift();
    if (next) next();
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.idleCloseMs <= 0 || this.disposed) return;
    this.idleTimer = setTimeout(() => {
      void this.closeBrowser();
    }, this.idleCloseMs);
    this.idleTimer.unref?.();
  }

  private async getBrowser(executablePath: string): Promise<Browser> {
    if (this.browser && this.browser.connected) {
      return this.browser;
    }
    if (this.browserLaunchPromise) {
      return this.browserLaunchPromise;
    }
    this.browserLaunchPromise = puppeteer
      .launch({
        executablePath,
        headless: true,
        args: [
          "--no-sandbox",
          "--disable-setuid-sandbox",
          "--disable-dev-shm-usage",
          "--disable-gpu",
        ],
      })
      .then((b) => {
        this.browser = b;
        b.on("disconnected", () => {
          if (this.browser === b) this.browser = null;
        });
        return b;
      })
      .finally(() => {
        this.browserLaunchPromise = null;
      });
    return this.browserLaunchPromise;
  }

  private async closeBrowser(): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const b = this.browser;
    this.browser = null;
    if (b) {
      await b.close().catch(() => undefined);
    }
  }

  async renderToPng(source: string): Promise<MermaidRenderResult> {
    const clean = source.trim();
    if (!clean) return { ok: false, error: "Empty mermaid diagram" };

    const key = this.cacheKey(clean);
    const hit = this.cache.get(key);
    if (hit) {
      // refresh LRU order
      this.putCache(key, hit);
      return { ok: true, png: hit, cached: true };
    }

    if (this.disposed) {
      return { ok: false, error: "MermaidRenderer disposed" };
    }

    const executablePath = detectChromeExecutable(this.explicitExecutablePath);
    if (!executablePath) {
      return { ok: false, error: "Chrome/Chromium executable not found" };
    }

    await this.acquireSlot();
    try {
      const renderTask = this.renderInternal(executablePath, clean);
      const timeoutTask = new Promise<never>((_, reject) => {
        const t = setTimeout(() => reject(new Error("Mermaid render timed out")), this.timeoutMs);
        t.unref?.();
      });
      const png = await Promise.race([renderTask, timeoutTask]);
      if (
        png.length < 8 ||
        png[0] !== PNG_MAGIC[0] ||
        png[1] !== PNG_MAGIC[1] ||
        png[2] !== PNG_MAGIC[2] ||
        png[3] !== PNG_MAGIC[3]
      ) {
        return { ok: false, error: "Invalid PNG output from Chrome" };
      }
      this.putCache(key, png);
      return { ok: true, png, cached: false };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      this.releaseSlot();
      this.resetIdleTimer();
    }
  }

  private async renderInternal(executablePath: string, source: string): Promise<Buffer> {
    const browser = await this.getBrowser(executablePath);
    const page = await browser.newPage();
    try {
      await page.setViewport({ width: 1400, height: 900, deviceScaleFactor: 2 });
      const bg = this.theme === "dark" ? "#17212b" : "#ffffff";
      const html = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;padding:0;background:${bg};font-family:"Noto Sans CJK SC","Noto Sans SC","PingFang SC","Microsoft YaHei","Segoe UI",system-ui,sans-serif;}
#wrap{display:inline-block;padding:24px;background:${bg};min-width:240px;}
#wrap svg{display:block;max-width:none !important;}
</style></head><body><div id="wrap"><div id="target"></div></div></body></html>`;
      await page.setContent(html, { waitUntil: "domcontentloaded" });
      await page.addScriptTag({ path: this.resolveMermaidScriptPath() });

      const mermaidTheme = this.theme === "dark" ? "dark" : "default";
      const box = await page.evaluate(
        async (diagramSource: string, themeName: string) => {
          const w = window as unknown as {
            mermaid: {
              initialize: (cfg: Record<string, unknown>) => void;
              render: (id: string, text: string) => Promise<{ svg: string }>;
            };
          };
          w.mermaid.initialize({
            startOnLoad: false,
            theme: themeName,
            securityLevel: "loose",
            flowchart: { htmlLabels: true, useMaxWidth: false },
            sequence: { useMaxWidth: false },
          });
          const res = await w.mermaid.render("mermaid-svg", diagramSource);
          const target = document.getElementById("target")!;
          target.innerHTML = res.svg;
          const wrap = document.getElementById("wrap")!;
          const rect = wrap.getBoundingClientRect();
          return {
            width: Math.ceil(rect.width),
            height: Math.ceil(rect.height),
          };
        },
        source,
        mermaidTheme,
      );

      const width = Math.max(320, Math.min(2000, box.width + 8));
      const height = Math.max(200, Math.min(2600, box.height + 8));
      await page.setViewport({ width, height, deviceScaleFactor: 2 });

      const wrapEl = await page.$("#wrap");
      if (!wrapEl) throw new Error("Missing #wrap element");
      const raw = await wrapEl.screenshot({ type: "png" });
      return Buffer.from(raw);
    } finally {
      await page.close().catch(() => undefined);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.closeBrowser();
  }
}
