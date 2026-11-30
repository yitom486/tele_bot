import { describe, expect, test } from "bun:test";
import { render as renderPele } from "pele";
import {
  extractMermaidBlocks,
  MermaidRenderer,
  prepareSvgForRaster,
  resolveBundledFontPath,
} from "../src/telegram/mermaid-renderer";

const SAMPLE_CN_DIAGRAM = `flowchart LR
  subgraph Clients["客户端"]
    SIP["Linphone / 桌面 Tauri / 手机原型"]
  end
  subgraph Voice["sip-gateway (语音与 AI 控制面)"]
    FS["FreeSWITCH<br/>SIP/TLS · SRTP · WebRTC"]
    GW["Go sip-gateway<br/>媒体桥 · SQLite 状态机"]
  end
  SIP <-->|"SIP/TLS"| FS
  FS <-->|"回环 RTP"| GW`;

describe("Mermaid native Pele + Resvg renderer", () => {
  test("extracts top-level mermaid blocks while skipping non-mermaid fences", () => {
    const md = [
      "Intro text",
      "```ts",
      "const code = '```mermaid\\ngraph TD\\nA-->B\\n```';",
      "```",
      "```mermaid",
      SAMPLE_CN_DIAGRAM,
      "```",
      "Tail",
    ].join("\n");

    const blocks = extractMermaidBlocks(md);
    expect(blocks.length).toBe(1);
    expect(blocks[0].source).toContain("Linphone / 桌面 Tauri");
  });

  test("prepareSvgForRaster resolves CSS vars, color-mix, currentColor, rect rx, and padded bg", () => {
    const { svg } = renderPele(SAMPLE_CN_DIAGRAM, { links: false, images: false });
    const prepared = prepareSvgForRaster(svg, {
      theme: "dark",
      backgroundColor: "#17212b",
    });

    expect(prepared.width).toBeGreaterThan(200);
    expect(prepared.height).toBeGreaterThan(100);
    expect(prepared.svg).not.toContain("var(");
    expect(prepared.svg).not.toContain("color-mix(");
    expect(prepared.svg).not.toContain("currentColor");
    expect(prepared.svg).toContain('fill="#17212b"/>');
    expect(prepared.svg).toMatch(/<rect\b[^>]*\srx="6"/);
  });

  test("renders Chinese + <br/> subgraph diagram to valid PNG and caches result, degrading gracefully on invalid syntax", async () => {
    const bundledFont = resolveBundledFontPath();
    expect(bundledFont).not.toBeNull();
    expect(bundledFont).toContain("NotoSansSC-Regular.otf");

    const renderer = new MermaidRenderer({ theme: "dark" });
    try {
      const res1 = await renderer.renderToPng(SAMPLE_CN_DIAGRAM);
      expect(res1.ok).toBe(true);
      if (res1.ok) {
        expect(res1.cached).toBe(false);
        expect(res1.png.byteLength).toBeGreaterThan(2000);
        expect(res1.png[0]).toBe(0x89);
        expect(res1.png[1]).toBe(0x50);
        expect(res1.png[2]).toBe(0x4e);
        expect(res1.png[3]).toBe(0x47);
      }

      const res2 = await renderer.renderToPng(SAMPLE_CN_DIAGRAM);
      expect(res2.ok).toBe(true);
      if (res2.ok) {
        expect(res2.cached).toBe(true);
      }

      const invalid = await renderer.renderToPng("not valid %%% mermaid ??? syntax");
      expect(invalid.ok).toBe(false);

      const xssSource = `flowchart LR\n  A["<img src='http://127.0.0.1:1/x' onerror='window.__xss=1'>Safe"] --> B["End"]\n  click A "javascript:alert(1)"`;
      const { svg: safeSvg } = renderPele(xssSource, { links: false, images: false });
      expect(safeSvg).not.toContain("<script");
      expect(safeSvg).not.toContain("onerror=");
      expect(safeSvg).not.toContain("javascript:");

      const xssLike = await renderer.renderToPng(xssSource);
      expect(xssLike.ok).toBe(true);
      if (xssLike.ok) {
        expect(xssLike.png.byteLength).toBeGreaterThan(1000);
      }
    } finally {
      await renderer.dispose();
    }
  });
});
