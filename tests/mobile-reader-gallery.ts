import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { createIntegrationHarness } from "./integration/harness";

export async function exerciseReaderGallery(page: Page, distDir: string) {
  const h = await createIntegrationHarness({ distDir });
  const touch = await page.context().newCDPSession(page);
  const requests: string[] = [];
  const exports: string[] = [];
  page.setDefaultTimeout(8000);
  await page.route("**/*", route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== h.baseUrl) return route.abort();
    if (url.pathname.endsWith("/images")) {
      requests.push(url.pathname);
      if (requests.length === 2) return route.fulfill({ status: 503, json: { error: "unavailable" } });
    }
    if (url.pathname === "/api/export/workspace-file") exports.push(request.postDataJSON().path);
    return route.continue();
  });
  try {
    const repo = h.container.repo;
    const session = (threadId: number) => repo.createSessionRecord({
      chatId: h.ownerId, ownerUserId: h.ownerId, threadId, runtimeId: "antigravity-cli",
      workspaceRoot: h.wsA, title: "图片测试",
    }).id;
    const id = session(101);
    const save = (sessionId: string, answerMarkdown: string) => repo.saveTurnRecord({
      sessionId, userPrompt: "截图", answerMarkdown, thoughtText: "", tools: [], plan: [],
      modelLabel: "mock", thinkingLabel: "", modeLabel: "", phase: "done", elapsedSec: 1,
    });
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
    for (const name of ["early", "home", "other"]) writeFileSync(join(h.wsA, name + ".png"), png);
    const next = join(h.wsB, "ocean.png");
    writeFileSync(next, png);
    save(id, "[以前的图片](./early.png)");
    for (let i = 0; i < 9; i++) save(id, "旧回复 " + i);
    save(session(102), "![另一个会话](./other.png)");
    save(id, "![首页](./home.png) [重复](./home.png) [预览](" + next + ") [报告](./report.pdf)");
    await page.goto(h.baseUrl + "/?session=" + id + "&initData=" + encodeURIComponent(h.signInitData()));
    await page.getByRole("button", { name: "预览 home.png", exact: true }).tap();
    const dialog = page.getByRole("dialog");
    const current = async (index: number, alt: string) => {
      await dialog.getByText(index + " / 3", { exact: true }).waitFor();
      await dialog.getByRole("img", { name: alt, exact: true }).waitFor();
      await page.waitForFunction(() => document.getAnimations().every(a => a.playState !== "running" ||
        !(a.effect instanceof KeyframeEffect && a.effect.target?.closest(".yarl__portal"))));
    };
    const swipe = async (left: boolean) => {
      for (const x of [290, 240, 175, 110, 65]) {
        await touch.send("Input.dispatchTouchEvent", {
          type: x === 290 ? "touchStart" : "touchMove", touchPoints: [{ x: left ? x : 360 - x, y: 345 }],
        });
      }
      // End at rest so Chromium does not treat the next tap as stopping a fling.
      await page.evaluate(() => new Promise<void>(resolve => {
        let frames = 0;
        const tick = () => ++frames < 6 ? requestAnimationFrame(tick) : resolve();
        requestAnimationFrame(tick);
      }));
      await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    };
    await current(2, "首页");
    await swipe(true);
    await current(3, "ocean.png");
    assert.equal(exports.length, 0);
    await dialog.getByRole("button", { name: "发到聊天", exact: true }).tap();
    await dialog.getByText("已发至对话").waitFor();
    assert.deepEqual(exports, [next]);
    await swipe(false);
    await current(2, "首页");
    await page.keyboard.press("ArrowLeft");
    await current(1, "early.png");
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await page.getByRole("button", { name: "查看大图 首页" }).tap();
    await dialog.getByRole("img", { name: "首页" }).waitFor();
    await dialog.getByRole("alert").getByRole("button", { name: "重试" }).tap();
    await current(2, "首页");
    await page.mouse.move(278, 340);
    await page.mouse.down();
    await page.mouse.move(60, 340, { steps: 10 });
    await page.mouse.up();
    await current(3, "ocean.png");
    await dialog.getByRole("button", { name: "引用到对话", exact: true }).tap();
    await dialog.waitFor({ state: "hidden" });
    await page.waitForFunction(path =>
      document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message input"]')?.value.includes(path), next);
    assert(requests.length === 3 && requests.every(url => url === "/api/sessions/" + id + "/images"));
    console.log("PASS reader gallery: file, inline, retry, both swipe directions, keyboard, drag, history, isolation, current file export and quote");
  } finally {
    await touch.detach();
    await h.dispose();
  }
}
