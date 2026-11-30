import { describe, expect, test } from "bun:test";
import { detectChromeExecutable, extractMermaidBlocks, MermaidRenderer } from "../src/telegram/mermaid-renderer";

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

describe("Mermaid headless Chrome renderer", () => {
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

  test("renders Chinese + <br/> subgraph diagram to valid PNG and caches result, degrading gracefully on invalid syntax", async () => {
    const chrome = detectChromeExecutable();
    expect(chrome).not.toBeNull();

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

      const xssLike = await renderer.renderToPng(
        `flowchart LR\n  A["<img src='http://127.0.0.1:1/x' onerror='window.__xss=1'>Safe"] --> B["End"]\n  click A "javascript:alert(1)"`,
      );
      expect(xssLike.ok).toBe(true);
      if (xssLike.ok) {
        expect(xssLike.png.byteLength).toBeGreaterThan(1000);
      }
    } finally {
      await renderer.dispose();
    }
  });
});
