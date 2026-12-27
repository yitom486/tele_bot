import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import { createIntegrationHarness } from "./integration/harness";

export async function exerciseSessionScroll(page: Page, distDir: string) {
  const h = await createIntegrationHarness({ distDir });
  page.setDefaultTimeout(8000);
  await page.route("**/*", route =>
    new URL(route.request().url()).origin === h.baseUrl ? route.continue() : route.abort(),
  );
  try {
    const ids: string[] = [];
    for (const title of ["阅读甲", "阅读乙", "阅读丙", "阅读丁"]) {
      await h.sendTelegramMessage(h.ownerId, `/new antigravity-cli ${h.wsA}`);
      const session = h.container.repo.listSessions({ chatId: h.ownerId }).find(s => !ids.includes(s.id))!;
      ids.push(session.id);
      h.container.repo.updateSessionRecord(session.id, { customTitle: title, titleLocked: true });
      for (let i = 1; i <= 33; i++) {
        h.container.repo.saveTurnRecord({
          sessionId: session.id, userPrompt: `${title}问题${i}`, answerMarkdown: `**回复 ${i}**\n\n${"历史正文".repeat(85)}`,
          thoughtText: "", tools: [], plan: [], modelLabel: "mock", thinkingLabel: "", modeLabel: "",
          phase: "done", elapsedSec: 1,
        });
      }
    }
    await page.goto(`${h.baseUrl}/?session=${ids[0]}&initData=${encodeURIComponent(h.signInitData())}`);
    const view = page.locator('[data-slot="message-scroller"] section:visible');
    const settle = async (title: string) => {
      // Wait for the 8-turn initial window to expand, then for the enter animation and layout.
      await view.getByText(title + "问题4", { exact: true }).waitFor({ state: "attached" });
      await view.evaluate(async el => {
        await Promise.allSettled(el.getAnimations({ subtree: true })
          .filter(a => a.effect?.getComputedTiming().endTime !== Infinity).map(a => a.finished));
        for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
      });
    };
    const go = async (title: string) => {
      await page.locator("aside").getByText(title, { exact: true }).click();
      await settle(title);
    };
    const gap = () => view.evaluate(v => v.scrollHeight - v.clientHeight - v.scrollTop);
    const row = (i: number) => view.locator('[data-from="user"]').filter({
      has: page.getByText(`阅读甲问题${i}`, { exact: true }),
    });
    const offset = (i: number) => row(i).evaluate(el =>
      el.getBoundingClientRect().top - el.closest("section")!.getBoundingClientRect().top);
    const read = async (i: number) => {
      await row(i).evaluate(el => {
        const v = el.closest("section")!;
        v.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
        v.scrollTop += el.getBoundingClientRect().top - v.getBoundingClientRect().top + 10;
      });
      await settle("阅读甲");
      const y = await offset(i);
      assert(Math.abs(y) < 100 && await gap() > 500, "Expected to be reading history");
      return y;
    };
    const checkPosition = async (i: number, saved: number) => {
      const y = await offset(i);
      assert(Math.abs(y - saved) <= 5, `Question ${i} moved from ${saved}px to ${y}px`);
    };
    const evictAndReturn = async (reflowQuestions = false) => {
      for (const title of ["阅读乙", "阅读丙", "阅读丁"]) await go(title);
      // Simulate a different line box after the reader remounts. The partially
      // visible question should stay in place even if its answer moves down.
      if (reflowQuestions) await page.addStyleTag({ content: '[data-from="user"] { padding-bottom: 8px }' });
      await go("阅读甲");
    };
    await settle("阅读甲");
    await go("阅读乙");
    await go("阅读甲");
    assert(await gap() < 2, "A following reader should stay at the live edge");
    const saved = await read(17);
    // The hidden reader was following when we left it. Sample the first visible
    // frame, before a spring could scroll through older messages to the live reply.
    const background = "后台长回复".repeat(600);
    h.container.eventBus.emit({
      type: "turn.delta",
      payload: {
        sessionId: ids[1], turnId: "live-edge", startedAt: Date.now(), userPrompt: "后台长任务",
        phase: "answering", elapsedSec: 1, thoughtText: "", thoughtLength: 0,
        toolCount: 0, tools: [], answerMarkdown: background, answerLength: background.length, answerPreview: background,
      },
    });
    await page.getByText(background, { exact: true }).first().waitFor({ state: "attached" });
    const first = await page.locator("aside").getByText("阅读乙", { exact: true }).evaluate(async button => {
      if (!(button instanceof HTMLElement)) throw new Error("Missing session entry");
      button.click();
      for (let i = 0; i < 30; i++) {
        await new Promise(requestAnimationFrame);
        const v = Array.from(document.querySelectorAll('[data-slot="message-scroller"] section'))
          .find(el => el.clientHeight && el.textContent?.includes("后台长任务"));
        if (v) return { top: v.scrollTop, gap: v.scrollHeight - v.clientHeight - v.scrollTop };
      }
      throw new Error("No visible live reader");
    });
    assert(first.gap < 2, `First visible frame opened at ${first.top}px, ${first.gap}px from the bottom`);
    await settle("阅读乙");
    assert(await gap() < 2, "A different session should retain its own position");
    await go("阅读甲");
    await checkPosition(17, saved);
    await evictAndReturn(true);
    await checkPosition(17, saved);
    // Repeated restores must not accumulate the row's temporary entrance translation.
    await evictAndReturn();
    await checkPosition(17, saved);
    await view.locator('[data-slot="aui_thread-load-earlier"]').click();
    const earlier = await read(2);
    await evictAndReturn();
    await row(2).waitFor({ state: "attached" });
    await settle("阅读甲");
    await checkPosition(2, earlier);

    await page.setViewportSize({ width: 360, height: 760 });
    const mobileGo = async (title: string) => {
      await page.getByRole("button", { name: "会话", exact: true }).click();
      await page.locator("main").getByText(title, { exact: true }).click();
      await settle(title);
    };
    await settle("阅读甲");
    const mobile = await read(17);
    await mobileGo("阅读乙");
    h.container.eventBus.emit({
      type: "turn.delta",
      payload: {
        sessionId: ids[0], turnId: "background", startedAt: Date.now(), userPrompt: "后台任务",
        phase: "answering", elapsedSec: 1, thoughtText: "", thoughtLength: 0,
        toolCount: 0, tools: [], answerMarkdown: "后台新增正文", answerLength: 6, answerPreview: "后台新增正文",
      },
    });
    await page.getByText("后台新增正文", { exact: true }).first().waitFor({ state: "attached" });
    await mobileGo("阅读甲");
    await checkPosition(17, mobile);
    console.log("PASS session scroll: live edge, paused history, eviction, earlier pages and mobile background updates");
  } finally {
    await h.dispose();
  }
}
