import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { createIntegrationHarness } from "./integration/harness";

export async function exerciseWorkspaceMarkdown(page: Page, distDir: string) {
  const h = await createIntegrationHarness({ distDir });
  const reads: string[] = [];
  page.setDefaultTimeout(7000);
  try {
    const docs = join(h.wsA, "docs");
    mkdirSync(docs);
    copyFileSync(join(import.meta.dir, "../docs/ARCHITECTURE.md"), join(docs, "ARCHITECTURE.md"));
    writeFileSync(join(docs, "logo.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><circle cx="12" cy="12" r="10"/></svg>');
    writeFileSync(join(h.wsA, "my shot.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"));
    writeFileSync(join(docs, "notes.md"), [
      "# 示例", "![本地图](../my%20shot.png)", "![越界](../../escape.png)", "![代码](./secret.ts)",
      "![向量图](./logo.svg) ![远程](https://example.org/pic.png)",
      "内联 $x_i^2$ 和 \\(a+b\\)", "$$\n\\sum_{i=1}^{n} i\n$$", "\\[x^2+y^2=z^2\\]",
      "~~~math\n\\sqrt{2}\n~~~",
      "\x60$literal$\x60", "[外部链接](https://example.org/spec)", "[章节](#结论)",
      "[打开文件](../other.md#第二节)", "~~~Mermaid\nflowchart LR\nA-->B\n~~~",
      "~~~mermaid\nbadDiagram foo\n~~~", "## 结论", "已到达",
    ].join("\n\n"));
    writeFileSync(join(h.wsA, "other.md"), "# 总览\n\n" + "段落\n\n".repeat(44) + "## 第二节\n\n详细说明");
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.href === "https://example.org/pic.png") {
        return route.fulfill({ contentType: "image/png", path: join(h.wsA, "my shot.png") });
      }
      if (url.pathname.endsWith("/file/raw")) reads.push(url.searchParams.get("path") ?? "");
      return url.origin === h.baseUrl ? route.continue() : route.abort();
    });
    await h.sendTelegramMessage(h.ownerId, "/new antigravity-cli " + h.wsA);
    const [session] = h.container.repo.listSessions({ chatId: h.ownerId });
    h.container.repo.saveTurnRecord({
      sessionId: session.id, userPrompt: "图表和公式",
      answerMarkdown: "公式 $x_i^2$ \n\n\x60\x60\x60mermaid\nsequenceDiagram\nA->>B: Hello\n\x60\x60\x60",
      thoughtText: "", tools: [], plan: [], modelLabel: "mock", thinkingLabel: "", modeLabel: "",
      phase: "done", elapsedSec: 1,
    });
    await page.goto(h.baseUrl + "/?session=" + session.id + "&initData=" + encodeURIComponent(h.signInitData()));
    const answer = page.locator('[data-from="assistant"] .tele-streamdown');
    await answer.locator("svg.pele-sequence").waitFor();
    await answer.locator(".katex").waitFor();
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("工作区").tap();
    const files = page.getByLabel("工作区文件列表");
    await files.getByText("docs", { exact: true }).tap();
    await files.getByText("ARCHITECTURE.md", { exact: true }).tap();
    const doc = page.getByLabel("文档内容");
    // Streamdown defers rendering until the diagram is near the viewport.
    const diagrams = doc.locator('[data-streamdown="mermaid-block"]');
    await diagrams.nth(5).waitFor();
    assert.equal(await diagrams.count(), 6);
    for (const diagram of await diagrams.all()) {
      await diagram.scrollIntoViewIfNeeded();
      await diagram.locator("svg.pele").waitFor();
    }
    await diagrams.nth(1).scrollIntoViewIfNeeded();
    const sequence = doc.locator("svg.pele-sequence");
    await sequence.waitFor();
    assert.match(await sequence.textContent() ?? "", /TurnService/);
    assert(await doc.evaluate(el => el.scrollWidth <= el.clientWidth + 2));
    const sequenceBlock = doc.locator('[data-streamdown="mermaid-block"]').filter({ has: page.locator("svg.pele-sequence") });
    await sequenceBlock.locator('[data-streamdown="mermaid-block-actions"] button').last().tap();
    const fullscreen = page.locator('[data-streamdown="mermaid-fullscreen"]');
    await fullscreen.locator("svg.pele-sequence").waitFor();
    const zoom = fullscreen.getByRole("button", { name: "Zoom in" });
    await page.waitForFunction(() => {
      const chart = document.querySelector('[data-streamdown="mermaid-fullscreen"] svg.pele-sequence');
      const width = chart?.getBoundingClientRect().width ?? 0;
      return width > window.innerWidth * 0.75 && width <= window.innerWidth;
    });
    await zoom.tap();
    await page.waitForFunction(() =>
      (document.querySelector('[data-streamdown="mermaid-fullscreen"] svg.pele-sequence')?.getBoundingClientRect().width ?? 0) > window.innerWidth);
    await fullscreen.getByRole("button", { name: "Exit fullscreen" }).tap();
    await fullscreen.waitFor({ state: "hidden" });
    await button("查看源码").tap();
    await page.getByLabel("源码内容").getByText("sequenceDiagram", { exact: false }).first().waitFor();
    await button("文档预览").tap();
    await diagrams.nth(1).scrollIntoViewIfNeeded();
    await sequence.waitFor();
    await button("关闭预览").tap();
    await files.getByText("notes.md", { exact: true }).tap();
    await doc.locator('img[alt="本地图"]').waitFor();
    await page.waitForFunction(() => document.querySelector<HTMLImageElement>('img[alt="本地图"]')?.naturalWidth === 1);
    await page.waitForFunction(() => Array.from(document.querySelectorAll<HTMLImageElement>("article img"))
      .filter(image => image.naturalWidth > 0).length === 3);
    assert.deepEqual(reads.sort(), ["docs/logo.svg", "my shot.png"]);
    await doc.locator(".katex").nth(4).waitFor();
    assert.equal(await doc.locator(".katex").count(), 5);
    assert.equal(await doc.locator(".katex-display").count(), 3);
    await doc.getByText("$literal$", { exact: true }).waitFor();
    assert.equal(await doc.getByRole("link", { name: "外部链接" }).getAttribute("href"), "https://example.org/spec");
    await diagrams.first().scrollIntoViewIfNeeded();
    await doc.locator("svg.pele-flowchart").waitFor();
    await diagrams.last().scrollIntoViewIfNeeded();
    await doc.getByText(/badDiagram foo/).first().waitFor();
    await doc.getByText("章节", { exact: true }).tap();
    await doc.getByText("打开文件", { exact: true }).tap();
    await doc.locator("h2#第二节").waitFor();
    assert(await doc.evaluate(el => el.scrollTop > 0));
    await button("上一个文件").tap();
    await doc.getByText("示例", { exact: true }).waitFor();
    console.log("PASS workspace Markdown: real architecture diagrams, fullscreen, source, math, scoped images and document links");
  } finally {
    await h.dispose();
  }
}
