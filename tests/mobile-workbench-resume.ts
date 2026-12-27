import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { createIntegrationHarness } from "./integration/harness";

export async function exerciseWorkbenchResume(page: Page, distDir: string) {
  const other = 987654321;
  const h = await createIntegrationHarness({ distDir, extraAllowedUserIds: [other] });
  page.setDefaultTimeout(5500);
  const url = (id = h.ownerId, search = "") =>
    h.baseUrl + "/" + search + "#tgWebAppData=" + encodeURIComponent(h.signInitData(id));
  const nav = (tab: string) => page.locator("nav").getByText(tab, { exact: true }).tap();
  const title = (text: string) => page.locator("header").getByText(text, { exact: true });
  const section = page.locator('[data-slot="message-scroller"] section:visible');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let releaseTurns!: () => void;
  const turnsGate = new Promise<void>(resolve => { releaseTurns = resolve; });
  let mode: "live" | "delay" | "outage" | "denied" = "live";
  let boots = 0;
  let queues = 0;
  await page.route("**/*", async route => {
    const u = new URL(route.request().url());
    if (u.origin !== h.baseUrl) return route.abort();
    if (u.pathname.endsWith("/queue")) queues++;
    if (u.pathname.endsWith("/turns") && mode === "outage") {
      await turnsGate;
      return route.abort();
    }
    if (u.pathname === "/api/bootstrap") {
      boots++;
      if (mode === "delay") await gate;
      if (mode === "outage") return route.abort();
      if (mode === "denied") return route.fulfill({ status: 403, json: { error: "无权访问" } });
    }
    return route.continue();
  });
  try {
    mkdirSync(join(h.wsA, "example"));
    writeFileSync(join(h.wsA, "example", "note.md"), "# 缓存预览");
    for (const name of ["恢复甲", "恢复乙"]) {
      await h.sendTelegramMessage(h.ownerId, "/new antigravity-cli " + h.wsA);
      const s = h.container.repo.listSessions({ chatId: h.ownerId }).find(s => !s.customTitle)!;
      h.container.repo.updateSessionRecord(s.id, { customTitle: name, titleLocked: true });
      const length = name === "恢复甲" ? 42 : 24;
      for (let i = 1; i <= length; i++) {
        h.container.repo.saveTurnRecord({
          sessionId: s.id, userPrompt: name + "问题" + i, answerMarkdown: "测试文本".repeat(58),
          thoughtText: "", tools: [], plan: [], modelLabel: "mock", thinkingLabel: "", modeLabel: "",
          phase: "done", elapsedSec: 1,
        });
      }
    }
    const sessions = h.container.repo.listSessions({ chatId: h.ownerId });
    const second = sessions.find(s => s.customTitle === "恢复乙")!;
    await page.addInitScript(sid => {
      Reflect.set(window, "Telegram", { WebApp: {
        platform: "android",
        onEvent: (name: string, handler: () => void) => window.addEventListener("test:" + name, handler),
      } });
      if (sessionStorage.getItem("seeded")) return;
      sessionStorage.setItem("seeded", "1");
      localStorage.setItem("tele_bot:drafts:v1", JSON.stringify({
        version: 1, state: { composerDrafts: { [sid]: "升级前的草稿", unrelated: "其他账号" } },
      }));
    }, second.id);
    await page.goto(url());
    await title("恢复乙").waitFor();
    const composer = page.getByRole("textbox", { name: "Message input" });
    await composer.waitFor();
    assert.equal(await composer.inputValue(), "升级前的草稿");
    await composer.fill("");
    await nav("会话");
    const patch = page.waitForResponse(r => r.request().method() === "PATCH");
    await page.locator("main").getByText("恢复甲", { exact: true }).tap();
    await patch;
    await section.locator('[data-slot="aui_thread-load-earlier"]').tap();
    const row = section.locator('[data-from="user"]').filter({ hasText: "恢复甲问题9" });
    await row.waitFor({ state: "attached" });
    await row.evaluate(async el => {
      const v = el.closest("section")!;
      for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame);
      v.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
      v.scrollTop += el.getBoundingClientRect().top - v.getBoundingClientRect().top - 35;
      for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame);
    });
    const offset = () => row.evaluate(el => el.getBoundingClientRect().top - el.closest("section")!.getBoundingClientRect().top);
    await section.evaluate(async v => {
      await Promise.allSettled(v.getAnimations({ subtree: true })
        .filter(a => a.effect?.getComputedTiming().endTime !== Infinity).map(a => a.finished));
    });
    const before = await offset();
    assert(Math.abs(before - 35) < 70, "should be reading older history");
    const priorQueues = queues;
    const refreshed = page.waitForResponse(r => r.url().endsWith("/queue"));
    await page.evaluate(() => {
      window.dispatchEvent(new Event("test:deactivated"));
      window.dispatchEvent(new Event("test:activated"));
      window.dispatchEvent(new Event("pageshow"));
    });
    await refreshed;
    assert.equal(queues, priorQueues + 1);
    assert.equal(boots, 1);
    assert(Math.abs(await offset() - before) <= 6);
    await nav("工作区");
    await page.getByText("example", { exact: true }).tap();
    await page.getByText("note.md", { exact: true }).waitFor();

    // New document, same account. Do not let the network paper over a wrong initial selection.
    mode = "delay";
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator('header [title^="恢复"]').first().waitFor();
    assert(await title("恢复甲").isVisible(), "the previous bootstrap session must not flash on cold start");
    await page.getByText("note.md", { exact: true }).waitFor();
    release();
    mode = "live";
    await nav("阅读");
    await row.waitFor({ state: "attached" });
    await page.waitForFunction(expected => {
      const el = [...document.querySelectorAll('[data-from="user"]')].find(el => el.textContent?.includes("恢复甲问题9"));
      return el && Math.abs(el.getBoundingClientRect().top - el.closest("section")!.getBoundingClientRect().top - expected) <= 6;
    }, before);
    assert.equal(boots, 2);
    await page.goto(url(h.ownerId, "?session=" + second.id));
    await title("恢复乙").waitFor();
    await section.getByText("恢复乙问题24", { exact: true }).waitFor();
    assert.equal(await composer.inputValue(), "", "a cleared draft must not be imported twice");
    mode = "outage";
    await page.reload();
    await page.getByText("重试同步", { exact: true }).waitFor();
    assert(await title("恢复乙").isVisible());
    // Neither bootstrap nor the history endpoint has supplied any turns in this document.
    await section.getByText("恢复乙问题24", { exact: true }).waitFor();
    await page.getByText("缓存预览", { exact: true }).waitFor();
    releaseTurns();
    await page.getByText("重试历史", { exact: true }).waitFor();
    assert(await section.getByText("恢复乙问题24", { exact: true }).isVisible());
    mode = "live";
    await page.getByText("重试同步", { exact: true }).tap();
    await page.getByText("重试同步", { exact: true }).waitFor({ state: "detached" });
    await page.getByText("恢复乙问题24", { exact: true }).first().waitFor();
    await page.getByText("缓存预览", { exact: true }).waitFor({ state: "detached" });
    await page.goto(url(other, "?new=1"));
    await page.getByText(/请选择|请在左侧/).first().waitFor();
    assert.equal(await page.getByText(/恢复甲|恢复乙/).count(), 0);
    h.container.repo.archiveSessionRecord(second.id);
    await page.goto(url());
    await title("恢复甲").waitFor();
    assert.equal(await title("恢复乙").count(), 0);
    mode = "denied";
    await page.reload();
    await page.getByText("暂时无法打开工作台").waitFor();
    assert.equal(await title("恢复甲").count(), 0);
    console.log("PASS workbench resume: drafts, warm activation, cold session, directory, anchor, deep link, cached turns, retry and account isolation");
  } finally {
    release();
    releaseTurns();
    await h.dispose();
  }
}
