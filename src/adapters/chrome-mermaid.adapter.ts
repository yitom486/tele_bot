import type { MermaidRenderPort } from "../ports/outbound";
import type { MermaidRenderer } from "../telegram/mermaid-renderer";

/**
 * Driven adapter wrapping headless Chrome MermaidRenderer behind MermaidRenderPort.
 */
export class ChromeMermaidAdapter implements MermaidRenderPort {
  constructor(private readonly renderer: MermaidRenderer | null) {}

  async renderToPng(
    source: string,
  ): Promise<{ ok: true; png: Buffer } | { ok: false; error: string }> {
    if (!this.renderer) {
      return { ok: false, error: "Mermaid PNG 渲染器未启用或当前环境缺少 Chrome/Chromium" };
    }
    const res = await this.renderer.renderToPng(source);
    if (!res.ok) return { ok: false, error: res.error };
    return { ok: true, png: res.png };
  }

  async renderSvgToPng(
    svg: string,
    options?: { theme?: "dark" | "light"; backgroundColor?: string },
  ): Promise<{ ok: true; png: Buffer } | { ok: false; error: string }> {
    if (!this.renderer) {
      return { ok: false, error: "Mermaid PNG 渲染器未启用或当前环境缺少 Chrome/Chromium" };
    }
    const res = await this.renderer.renderSvgToPng(svg, options);
    if (!res.ok) return { ok: false, error: res.error };
    return { ok: true, png: res.png };
  }
}
