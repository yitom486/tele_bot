import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { createIntegrationHarness } from "./integration/harness";

// Text can be present in the frame but invisible against the host's background.
async function assertReadable(page: Page) {
  const pixels = await page.locator("iframe[title]").screenshot({ scale: "css" });
  const range = await page.evaluate(async encoded => {
    const image = new Image();
    image.src = "data:image/png;base64," + encoded;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = 108;
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(image, 0, 0);
    const data = ctx.getImageData(6, 6, image.width - 12, 96).data;
    let low = 255, high = 0;
    for (let i = 0; i < data.length; i += 4) {
      low = Math.min(low, data[i]);
      high = Math.max(high, data[i]);
    }
    return high - low;
  }, pixels.toString("base64"));
  assert(range > 140, "HTML heading should contrast with its background, measured range " + range);
}

export async function exerciseWorkspaceHtml(page: Page, distDir: string) {
  const h = await createIntegrationHarness({ distDir });
  page.setDefaultTimeout(8000);
  try {
    const report = '<!doctype html><html lang="zh-CN"><meta name="color-scheme" content="light dark"><body><h1>大词汇库的内存变化</h1></body></html>';
    writeFileSync(join(h.wsA, "report.html"), report);
    writeFileSync(join(h.wsA, "empty.html"), "<!doctype html><body></body>");
    writeFileSync(join(h.wsA, "error.html"), '<!doctype html><body><script>throw Error("private details")</script></body>');
    writeFileSync(join(h.wsA, "local.html"), `<!doctype html><html><head>
      <link rel="stylesheet" href="styles/report.css"><script>document.documentElement.dataset.ran = "true"</script>
      </head><body><h1>本地资源</h1><img alt="封面" src="styles/cover.png">
      <img src="../escape.png"><img src="config.yaml"></body></html>`);
    mkdirSync(join(h.wsA, "styles"));
    writeFileSync(join(h.wsA, "styles/report.css"), 'h1{color:rgb(14, 99, 81);background-image:url("./cover.png")}');
    writeFileSync(join(h.wsA, "styles/cover.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+xFe8AAAAASUVORK5CYII=", "base64"));
    const reads: string[] = [];
    page.on("request", request => {
      const url = new URL(request.url());
      if (url.pathname.endsWith("/file/raw")) reads.push(url.searchParams.get("path") ?? "");
    });
    await h.sendTelegramMessage(h.ownerId, "/new antigravity-cli " + h.wsA);
    const [session] = h.container.repo.listSessions({ chatId: h.ownerId });
    await page.route("**/*", route => new URL(route.request().url()).origin === h.baseUrl ? route.continue() : route.abort());
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto(h.baseUrl + "/?session=" + session.id + "&initData=" + encodeURIComponent(h.signInitData()));
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("工作区").tap();
    const files = page.getByLabel("工作区文件列表");
    await files.getByText("report.html", { exact: true }).tap();
    const frame = page.frameLocator('iframe[title="report.html"]');
    await frame.getByRole("heading").waitFor();
    await assertReadable(page);
    await page.emulateMedia({ colorScheme: "light" });
    await assertReadable(page);
    const iframe = page.locator('iframe[title="report.html"]');
    assert.equal(await iframe.getAttribute("sandbox"), "allow-scripts");
    await button("放大页面").tap();
    await page.getByText("125%", { exact: true }).waitFor();
    await button("重置缩放").tap();
    for (const [name, width] of [["桌面", 1280], ["横屏", 844]] as const) {
      await button("切换视口").tap();
      await page.getByRole("menuitem", { name: new RegExp(name) }).tap();
      await page.waitForFunction(w => document.querySelector("iframe")?.offsetWidth === w, width);
      assert((await iframe.boundingBox())!.width <= 361);
    }
    await button("切换视口").tap();
    await page.getByRole("menuitem", { name: "自适应" }).tap();
    await button("全屏阅读").tap();
    await button("退出全屏阅读").waitFor();
    await button("关闭预览").waitFor({ state: "hidden" });
    await button("退出全屏阅读").tap();
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", spread: number) =>
      cdp.send("Input.dispatchTouchEvent", { type, touchPoints: spread ? [{ x: 180 - spread, y: 280 }, { x: 180 + spread, y: 280 }] : [] });
    await touch("touchStart", 40);
    await touch("touchMove", 60);
    await touch("touchEnd", 0);
    await page.getByText("150%", { exact: true }).waitFor();
    await cdp.detach();

    await button("查看源码").tap();
    const code = page.getByLabel("源码内容").locator("code").first();
    assert((await code.innerText()).includes(report));
    assert(!(await code.innerText()).includes("htmlPreview"));
    await button("关闭预览").tap();
    await files.getByText("local.html", { exact: true }).tap();
    await button("加载图片和样式").waitFor();
    assert.deepEqual(reads, ["report.html", "local.html"]);
    await button("加载图片和样式").tap();
    const local = page.frameLocator('iframe[title="local.html"]');
    await local.locator('img[alt="封面"][src^="data:image/png"]').waitFor();
    assert.equal(await local.getByRole("heading").evaluate(el => getComputedStyle(el).color), "rgb(14, 99, 81)");
    assert(await local.getByRole("heading").evaluate(el => getComputedStyle(el).backgroundImage.includes("data:image/png")));
    assert.equal(await local.locator("html").getAttribute("data-ran"), null);
    assert.deepEqual(reads.slice(2).sort(), ["styles/cover.png", "styles/report.css"]);
    await page.getByText(/2 项未加载/).waitFor();
    await button("返回原页").tap();
    await local.locator('html[data-ran="true"]').waitFor();
    await button("关闭预览").tap();
    await files.getByText("empty.html", { exact: true }).tap();
    await page.getByText(/未检测到可见内容/).waitFor();
    await button("关闭预览").tap();
    await files.getByText("error.html", { exact: true }).tap();
    await page.getByText(/页面脚本运行出错/).waitFor();
    assert(!((await page.getByRole("dialog").innerText()).includes("private details")));
    console.log("PASS HTML: color contrast, zoom, pinch, viewport, fullscreen, source, opt-in assets, blank and script errors");
  } finally {
    await h.dispose();
  }
}
