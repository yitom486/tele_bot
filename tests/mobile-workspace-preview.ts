import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { createIntegrationHarness } from "./integration/harness";

function silentWav() {
  const sampleRate = 8000;
  const data = Buffer.alloc(sampleRate * 2 * 5 + 44);
  data.write("RIFF");
  data.writeUInt32LE(data.length - 8, 4);
  data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(sampleRate, 24);
  data.writeUInt32LE(sampleRate * 2, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write("data", 36);
  data.writeUInt32LE(data.length - 44, 40);
  return data;
}

export async function exerciseWorkspacePreview(page: Page, distDir: string) {
  const h = await createIntegrationHarness({ distDir });
  page.setDefaultTimeout(10000);
  try {
    await page.setContent('<h1 style="break-after:page">Title page</h1><h1>Second page</h1>');
    // Pad before the cross-reference table, keeping page offsets intact.
    const report = await page.pdf();
    const trailer = report.lastIndexOf("startxref");
    const table = report.lastIndexOf("\nxref\n", trailer) + 1;
    assert(table > 0 && trailer > table);
    const padding = Buffer.alloc(1024 * 1024, 32);
    padding[padding.length - 1] = 10;
    padding.write("999 0 obj\nnull\nendobj\n");
    writeFileSync(join(h.wsA, "report.pdf"), Buffer.concat([
      report.subarray(0, table), padding, report.subarray(table, trailer),
      Buffer.from(`startxref\n${table + padding.length}\n%%EOF\n`),
    ]));
    writeFileSync(join(h.wsA, "sound.wav"), silentWav());
    const errors: string[] = [];
    page.on("pageerror", err => errors.push(err.message));
    let pdfLoaded = false;
    let pdfBytes = 0;
    page.on("response", response => {
      if (response.headers()["content-type"] !== "application/pdf") return;
      const match = /^bytes (\d+)-(\d+)\//.exec(response.headers()["content-range"] ?? "");
      pdfBytes += match ? Number(match[2]) - Number(match[1]) + 1 : Infinity;
    });
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin !== h.baseUrl) return route.abort();
      if (url.pathname.includes("pdf-document-")) pdfLoaded = true;
      return route.continue();
    });
    await h.sendTelegramMessage(h.ownerId, "/new antigravity-cli " + h.wsA);
    const [session] = h.container.repo.listSessions({ chatId: h.ownerId });
    h.container.repo.saveTurnRecord({
      sessionId: session.id, userPrompt: "查看报告", answerMarkdown: ':codex-file-citation{path="./report.pdf" purpose="output"}',
      thoughtText: "", tools: [], plan: [], modelLabel: "mock", thinkingLabel: "", modeLabel: "", phase: "done", elapsedSec: 1,
    });
    await page.goto(h.baseUrl + "/?session=" + session.id + "&initData=" + encodeURIComponent(h.signInitData()));
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("预览 report.pdf").waitFor();
    assert(!pdfLoaded);
    await button("预览 report.pdf").tap();
    const canvas = page.getByLabel("PDF 第 1 页");
    await canvas.waitFor();
    assert(pdfLoaded);
    assert(pdfBytes > 0 && pdfBytes < report.length + padding.length);
    const before = await canvas.evaluate(el => {
      if (!(el instanceof HTMLCanvasElement)) return 0;
      const pixels = el.getContext("2d")!.getImageData(0, 0, el.width, el.height).data;
      return pixels.some((p, i) => i % 4 === 0 && p < 128) ? el.clientWidth : 0;
    });
    assert(before > 0 && before <= 360);
    await button("放大").tap();
    await page.waitForFunction(w => (document.querySelector("canvas[aria-label]")?.clientWidth ?? 0) > w, before);
    await button("适应宽度").tap();
    await button("下一页").tap();
    await page.getByLabel("PDF 第 2 页").waitFor();
    await button("上一页").tap();
    await canvas.waitFor();
    await page.getByLabel("搜索 PDF").fill("second");
    await button("查找下一页").tap();
    await page.getByText("已找到第 2 页").waitFor();
    await page.getByLabel("PDF 第 2 页").waitFor();
    await button("关闭预览").tap();

    await button("工作区").tap();
    await page.getByLabel("工作区文件列表").getByText("sound.wav", { exact: true }).tap();
    await button("播放速度 1.5 倍").tap();
    await button("Play sound.wav").tap();
    await page.waitForFunction(() => {
      const audio = document.querySelector("audio");
      return audio && audio.currentTime > 0 && audio.playbackRate === 1.5;
    });
    const audio = await page.locator("audio").elementHandle();
    await button("关闭预览").tap();
    assert(await audio.evaluate(el => el instanceof HTMLAudioElement && el.paused && !el.hasAttribute("src")));
    await audio.dispose();
    assert.deepEqual(errors, []);
    console.log("PASS mobile previews: lazy PDF from citation, rendering, paging, zoom, search, WAV speed and teardown");
  } finally {
    await h.dispose();
  }
}
