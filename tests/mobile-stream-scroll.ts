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
    h.container.repo.saveTurnRecord({
      sessionId: session.id, userPrompt: "上轮问题", answerMarkdown: "## 上轮建议",
      thoughtText: "", tools: [], plan: [], phase: "done", elapsedSec: 1,
      modelLabel: "mock", thinkingLabel: "", modeLabel: "",
    });
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: h.baseUrl });
    const startedAt = Date.now();
    const tools = [
      { id: "one", title: "read a", status: "completed", durationMs: 725, concurrencyAtStart: 1 },
      { id: "two", title: "read b", status: "in_progress", startedAt, concurrencyAtStart: 2 },
      { id: "three", title: "read c", status: "pending" },
    ];
    h.container.eventBus.emit({
      type: "turn.delta",
      payload: {
        sessionId: session.id, turnId: "scroll-test", startedAt, userPrompt: "滚动验收",
        phase: "tooling", elapsedSec: 1, thoughtText: "", thoughtLength: 0,
        toolCount: tools.length, tools, answerMarkdown: "", answerLength: 0, answerPreview: "",
      },
    });
    await page.goto(`${h.baseUrl}/?session=${session.id}&initData=${encodeURIComponent(h.signInitData())}`);
    const badge = page.locator('[data-slot="tele-tool-activity"]');
    await badge.waitFor();
    const replies = page.locator('[data-role="assistant"]');
    const visibleCarets = () => replies.locator(".tele-streamdown :is(p,h2,li)").evaluateAll(nodes =>
      nodes.filter(node => {
        const style = getComputedStyle(node, "::after");
        return style.content.includes("▋") && Number(style.opacity) > 0;
      }).map(node => node.textContent),
    );
    const previous = replies.filter({ hasText: "上轮建议" });
    await previous.waitFor();
    assert.deepEqual(await visibleCarets(), [], "Tool activity and history should have no text caret");
    const copy = (reply: typeof previous, name: string) => reply.getByRole("button", { name, exact: true });
    assert(await copy(previous, "复制文字").isVisible(), "Previous reply lost its copy button while tools ran");
    assert.equal(await copy(replies.last(), "复制文字").count(), 0);
    await copy(previous, "复制文字").tap();
    await page.waitForFunction(async () => (await navigator.clipboard.readText()) === "上轮建议");
    assert.match(await badge.innerText(), /1 项执行中/);
    assert.match(await badge.getAttribute("title") ?? "", /已调用 3 项 · 1 项执行中 · 1 项待执行 · 1 项完成 · 并发峰值 2/);
    const group = page.locator('[data-slot="tool-group-trigger"]').first();
    await group.waitFor();
    assert.match(await group.innerText(), /已调用 3 项工具 · 1 项执行中 · 峰值 2/);
    if (await group.getAttribute("aria-expanded") !== "true") await group.tap();
    await page.getByText("725 ms", { exact: true }).first().waitFor();
    console.log("PASS mobile tools: concurrent, pending, peak, completed duration");
    const settledTools = tools.map(tool => ({ ...tool, status: "completed" }));
    const toolSegments = tools.map(tool => ({ type: "tool" as const, id: "seg-" + tool.id, toolCallId: tool.id }));
    let answer = "";
    function append(chunk: string, phase: "answering" | "tooling" = "answering") {
      answer += chunk;
      h.container.eventBus.emit({
        type: "turn.delta",
        payload: {
          sessionId: session.id,
          turnId: "scroll-test",
          startedAt,
          userPrompt: "滚动验收",
          phase,
          elapsedSec: 1,
          thoughtText: "",
          thoughtLength: 0,
          toolCount: settledTools.length, tools: phase === "tooling" ? tools : settledTools,
          answerMarkdown: answer,
          answerLength: answer.length,
          answerPreview: answer.slice(-80),
          segments: [...toolSegments, { type: "text", id: "body", text: answer }],
        },
      });
    }
    append("**当前回复**");
    await page.getByText("当前回复", { exact: true }).waitFor();
    assert.deepEqual(await visibleCarets(), ["当前回复"], "Only the live paragraph should have a caret");
    await copy(replies.last(), "复制 MD").tap();
    await page.waitForFunction(async () => (await navigator.clipboard.readText()) === "**当前回复**");
    await copy(previous, "复制 MD").tap();
    await page.waitForFunction(async () => (await navigator.clipboard.readText()) === "## 上轮建议");
    console.log("PASS mobile copy: previous reply during tools, separate live and history clipboard contents");
    const live = replies.last().locator(".tele-streamdown").last();
    const animation = () => live.locator("p").last().evaluate(el => getComputedStyle(el, "::after").animationName);
    assert.notEqual(await animation(), "none", "The caret should breathe between bursts");
    // Some agents switch phase before sending a new chronological segment.
    append("", "tooling");
    await badge.filter({ hasText: "1 项执行中" }).waitFor();
    await page.waitForFunction(() => {
      const p = document.querySelector('[data-role="assistant"]:last-of-type .tele-streamdown p');
      return p && Number(getComputedStyle(p, "::after").opacity) === 0;
    });
    assert.deepEqual(await visibleCarets(), []);
    const burst = "中文内容应该均匀出现".repeat(8);
    const sampleFrames = (suffix: string) => live.evaluate((el, target) => {
      const sizes = new Set<number>();
      const sample = () => {
        if (!el.isConnected) return;
        const text = el.textContent ?? "";
        sizes.add(text.length);
        if (text.endsWith(target)) el.setAttribute("data-samples", [...sizes].join(","));
        else requestAnimationFrame(sample);
      };
      el.removeAttribute("data-samples");
      sample();
    }, suffix);
    await sampleFrames(burst);
    append(burst);
    await live.and(page.locator("[data-samples]")).waitFor();
    const sizes = (await live.getAttribute("data-samples"))!.split(",").map(Number);
    assert(sizes.length >= 3, "Live text bypassed pacing: " + sizes);
    assert.deepEqual(await visibleCarets(), ["当前回复" + burst]);
    assert.equal(await live.locator("[data-sd-animate]").count(), 0, "Avoid double animation");
    await page.emulateMedia({ reducedMotion: "reduce" });
    const instant = "减少动效".repeat(12);
    await sampleFrames(instant);
    append(instant);
    await live.and(page.locator("[data-samples]")).waitFor();
    assert.equal((await live.getAttribute("data-samples"))!.split(",").length, 2);
    assert.equal(await animation(), "none");
    assert.deepEqual(await visibleCarets(), ["当前回复" + burst + instant]);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    append("\n\n- 第一点\n- 第二点");
    await live.locator("li").filter({ hasText: "第二点" }).waitFor();
    assert.deepEqual(await visibleCarets(), ["第二点"]);
    console.log("PASS mobile caret: live text, tool pause, history, reduced motion and list tail");
    console.log("PASS mobile pacing: intermediate text frames, single animation, reduced motion");
    append("\n\n首段正文\n\n" + "这是正在生成的段落。\n\n".repeat(36) + "第一批结束");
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
