import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import { createIntegrationHarness } from "./integration/harness";

export async function exerciseStreamScroll(page: Page, distDir: string) {
  const h = await createIntegrationHarness({ distDir });
  page.setDefaultTimeout(6000);
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === h.baseUrl ? route.continue() : route.abort(),
  );
  try {
    await h.sendTelegramMessage(h.ownerId, `/new antigravity-cli ${h.wsA}`);
    const [session] = h.container.repo.listSessions({ chatId: h.ownerId });
    const startedAt = Date.now();
    let answer = "";
    function append(chunk: string) {
      answer += chunk;
      h.container.eventBus.emit({
        type: "turn.delta",
        payload: {
          sessionId: session.id,
          turnId: "scroll-test",
          startedAt,
          userPrompt: "滚动验收",
          phase: "answering",
          elapsedSec: 1,
          thoughtText: "",
          thoughtLength: 0,
          toolCount: 0,
          answerMarkdown: answer,
          answerLength: answer.length,
          answerPreview: answer.slice(-80),
          segments: [{ type: "text", id: "body", text: answer }],
        },
      });
    }
    append("首段正文\n\n" + "这是正在生成的段落。\n\n".repeat(36) + "第一批结束");
    await page.goto(`${h.baseUrl}/?session=${session.id}&initData=${encodeURIComponent(h.signInitData())}`);
    const selector = '[data-slot="message-scroller"] section';
    const viewport = page.locator(selector);
    const jump = page.getByRole("button", { name: "回到底部" });
    const bottom = () =>
      page.waitForFunction((selector) => {
        const el = document.querySelector(selector);
        return el && el.scrollTop > 300 && el.scrollHeight - el.clientHeight - el.scrollTop < 2;
      }, selector);
    await page.getByText("第一批结束", { exact: true }).waitFor();
    await bottom();
    await viewport.evaluate((el) => {
      const p = el.querySelector(".tele-streamdown p:last-child")!;
      const range = document.createRange();
      range.selectNodeContents(p);
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
    });
    const selectedTop = await viewport.evaluate((el) => el.scrollTop);
    append("\n\n" + "选中时继续生成。\n\n".repeat(6) + "第二批结束");
    await page.getByText("第二批结束", { exact: true }).waitFor();
    assert(
      Math.abs((await viewport.evaluate((el) => el.scrollTop)) - selectedTop) < 2,
      "selection must stop streaming follow",
    );
    await page.evaluate(() => window.getSelection()?.removeAllRanges());
    await jump.tap();
    await bottom();
    await viewport.evaluate((el) => {
      el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -6 }));
      el.scrollTop -= 6;
    });
    await jump.waitFor();
    const paused = await viewport.evaluate((el) => el.scrollTop);
    append("\n\n第三批结束");
    await page.getByText("第三批结束", { exact: true }).waitFor();
    assert(Math.abs((await viewport.evaluate((el) => el.scrollTop)) - paused) < 2);
    await viewport.evaluate((el) => {
      el.scrollTop = el.scrollHeight - el.clientHeight - 6;
    });
    await bottom();
    // A nested tool scroll should not pause the conversation. Observe an actual
    // growing reply and ensure the spring reaches the moving edge.
    await viewport.evaluate((el) => {
      const tool = document.createElement("pre");
      tool.dataset.scrollable = "";
      el.appendChild(tool);
      tool.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -40 }));
      tool.remove();
    });
    const beforeBurst = await viewport.evaluate((el) => el.scrollTop);
    append("\n\n" + "这段落会持续增长。\n\n".repeat(10) + "第四批结束");
    await page.getByText("第四批结束", { exact: true }).waitFor();
    await bottom();
    assert((await viewport.evaluate((el) => el.scrollTop)) > beforeBurst + 150);
    await page.setViewportSize({ width: 360, height: 530 });
    await bottom();
    // Dismissing the keyboard clamps scrollTop upward without user scrolling.
    await page.setViewportSize({ width: 360, height: 760 });
    await bottom();
    append("\n\n收起键盘后继续生成。");
    await page.getByText("收起键盘后继续生成。", { exact: true }).waitFor();
    await bottom();
    await viewport.evaluate((el) => {
      el.scrollTop = 0;
    });
    await jump.waitFor();
    const touch = await page.context().newCDPSession(page);
    const box = await viewport.boundingBox();
    assert(box);
    const point = (dy: number) => [{ x: box.x + box.width / 2, y: box.y + 40 + dy }];
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: point(0) });
    for (const dy of [15, 45, 90]) {
      await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: point(dy) });
    }
    const offset = await viewport.evaluate(
      (el) =>
        el.firstElementChild!.getBoundingClientRect().top -
        el.getBoundingClientRect().top -
        parseFloat(getComputedStyle(el).paddingTop),
    );
    assert(offset > 2 && offset <= 44, `unexpected top pull ${offset}`);
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await page.waitForFunction((selector) => {
      const el = document.querySelector(selector)!;
      const top = el.firstElementChild!.getBoundingClientRect().top - el.getBoundingClientRect().top;
      return Math.abs(top - parseFloat(getComputedStyle(el).paddingTop)) < 1 && el.scrollTop === 0;
    }, selector);
    // A preference change during a pull clears it and disables further animation.
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: point(0) });
    await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: point(45) });
    assert(await viewport.evaluate((el) => (el.firstElementChild as HTMLElement).style.translate));
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.waitForFunction((selector) => {
      const content = document.querySelector(selector)!.firstElementChild as HTMLElement;
      return !content.style.translate;
    }, selector);
    await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: point(85) });
    assert.equal(await viewport.evaluate((el) => (el.firstElementChild as HTMLElement).style.translate), "");
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await touch.detach();
    await jump.tap();
    await bottom();
    console.log("PASS mobile streaming: selection, small upward scroll, resume, resize and elastic top edge");
  } finally {
    await h.dispose();
  }
}
