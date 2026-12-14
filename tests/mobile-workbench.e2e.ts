import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Page } from "playwright-core";
import { createIntegrationHarness } from "./integration/harness";

async function exerciseComposer(page: Page, distDir: string, offlineHandoff: boolean) {
  const h = await createIntegrationHarness({ distDir });
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));
  page.setDefaultTimeout(8000);
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === h.baseUrl ? route.continue() : route.abort(),
  );

  try {
    await h.sendTelegramMessage(h.ownerId, `/new antigravity-cli ${h.wsA}`);
    const [session] = h.container.repo.listSessions({ chatId: h.ownerId });
    await page.goto(`${h.baseUrl}/?session=${session.id}&initData=${encodeURIComponent(h.signInitData())}`);
    const composer = page.getByRole("textbox", { name: "Message input" });
    await composer.tap();
    const draft = "检查当前工作区";
    await composer.fill(draft);
    await page.reload();
    await page.waitForFunction(
      (text) => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message input"]')?.value === text,
      draft,
    );

    h.acp.resetGate();
    h.acp.nextScript = { waitForGate: true, answerChunks: ["已检查工作区"] };
    await page.getByRole("button", { name: "Send message" }).tap();
    const enqueue = page.getByRole("button", { name: "排队", exact: true });
    await enqueue.waitFor();
    await Promise.race([
      h.acp.waitUntilGateEntered(),
      once(AbortSignal.timeout(8000), "abort").then(() => {
        throw new Error("First prompt did not reach the fake ACP runtime");
      }),
    ]);
    // Keep the busy controls reachable when the keyboard reduces the viewport.
    await page.setViewportSize({ width: 360, height: 480 });
    const controls = [enqueue, page.getByRole("button", { name: "插队", exact: true }),
      page.getByRole("button", { name: "Stop generating" })];
    let previousRight = 0;
    for (const button of controls) {
      await button.waitFor();
      const box = await button.boundingBox();
      assert(box && box.x >= previousRight && box.x + box.width <= 360, "Busy controls overlap or overflow");
      assert(box.y >= 0 && box.y + box.height <= 480, "Busy control is outside the shortened viewport");
      previousRight = box.x + box.width;
    }
    await composer.fill("稍后检查");
    await enqueue.tap();
    const cancel = page.getByRole("button", { name: "取消本条排队指令" });
    await cancel.waitFor();
    assert.equal(h.container.repo.listPendingPrompts(session.id).length, 1);
    // Disconnect the real chat socket during handoff. Both turns can finish before the next hello.
    let disconnect: (() => Promise<void>) | undefined;
    let connections = 0;
    let stalledConnection = 0;
    let stalledPings = 0;
    const recovered = Promise.withResolvers<void>();
    if (offlineHandoff) {
      await page.routeWebSocket(/\/ws(?:\?|$)/, (client) => {
        const server = client.connectToServer();
        const index = ++connections;
        client.onMessage((frame) => {
          if (index === stalledConnection && typeof frame === "string" && JSON.parse(frame).type === "ping") {
            stalledPings++;
            return;
          }
          server.send(frame);
        });
        server.onMessage((frame) => {
          if (index === stalledConnection) return;
          client.send(frame);
          if (stalledConnection && index > stalledConnection && typeof frame === "string" &&
              JSON.parse(frame).type === "hello") recovered.resolve();
        });
        disconnect = async () => {
          await client.close({ code: 1001 });
          await server.close();
        };
      });
    }
    await page.reload();
    await cancel.waitFor();
    await cancel.tap();
    await cancel.waitFor({ state: "hidden" });
    assert.equal(h.container.repo.listPendingPrompts(session.id).length, 0);

    await composer.fill("第二轮检查");
    await enqueue.tap();
    await cancel.waitFor();
    const beforeDisconnect = connections;
    if (offlineHandoff) {
      assert(disconnect, "Chat socket did not connect");
      await disconnect();
    }
    h.acp.nextScript = { answerChunks: ["第二轮完成"] };
    h.acp.releaseGate();
    await page.getByText("第二轮完成", { exact: true }).first().waitFor();
    await cancel.waitFor({ state: "hidden" });
    if (offlineHandoff) assert(connections > beforeDisconnect, "Chat socket did not reconnect");
    assert.deepEqual(h.acp.spawned.flatMap((client) => client.prompts), [draft, "第二轮检查"]);
    await page.getByRole("button", { name: "会话", exact: true }).tap();
    const search = page.getByPlaceholder("搜索会话 / 工作区 / 模型...");
    await search.waitFor();
    await page.setViewportSize({ width: 1024, height: 768 });
    await composer.waitFor();
    await search.waitFor();
    assert.equal(await search.count(), 1);
    await page.setViewportSize({ width: 360, height: 760 });
    await search.waitFor({ state: "detached" });
    await composer.waitFor();
    if (offlineHandoff) {
      stalledConnection = connections;
      await page.evaluate(() => {
        for (let i = 0; i < 5; i++) window.dispatchEvent(new Event("online"));
      });
      await Promise.race([
        recovered.promise,
        once(AbortSignal.timeout(8000), "abort").then(() => {
          throw new Error("Stalled chat socket did not recover");
        }),
      ]);
      assert.equal(stalledPings, 1, "Concurrent probes must share one heartbeat");
      assert.equal(connections, stalledConnection + 1);
    }
    assert.deepEqual(errors, []);
    const handoff = offlineHandoff ? "offline handoff and reconnect" : "live handoff";
    console.log(`PASS mobile composer: draft, send, queue, withdraw, ${handoff}, session list, resize`);
  } catch (error) {
    console.error(errors, await page.locator("body").innerText());
    throw error;
  } finally {
    h.acp.releaseGate();
    await h.dispose();
  }
}

async function exerciseMissedFinish(page: Page, distDir: string) {
  const h = await createIntegrationHarness({ distDir });
  const connect = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const suffix = "维护性和长期运行可靠性。";
  try {
    await page.route("**/*", (route) =>
      new URL(route.request().url()).origin === h.baseUrl ? route.continue() : route.abort(),
    );
    // The answer finishes after HTTP bootstrap but before this WebView subscribes.
    await page.routeWebSocket(/\/ws(?:\?|$)/, async (client) => {
      await connect.promise;
      const server = client.connectToServer();
      server.onMessage(async (frame) => {
        if (typeof frame === "string") {
          const event = JSON.parse(frame);
          // For the next live turn, hold back the last chunk and the completion together.
          if (event.type === "turn_finished" || event.payload?.answerDelta === suffix) {
            await finish.promise;
          }
        }
        client.send(frame);
      });
    });
    await h.sendTelegramMessage(h.ownerId, `/new antigravity-cli ${h.wsA}`);
    const [session] = h.container.repo.listSessions({ chatId: h.ownerId });
    const save = (phase: "answering" | "done", answer: string) =>
      h.container.repo.saveTurnRecord({
        id: "missed-finish", sessionId: session.id, userPrompt: "项目建议",
        answerMarkdown: answer, segments: [{ type: "text", id: "last", text: answer }],
        thoughtText: "", tools: [], plan: [], modelLabel: "mock", thinkingLabel: "", modeLabel: "",
        phase, elapsedSec: 1,
      });
    const prefix = "重视产品体验、可";
    const complete = prefix + suffix;
    save("answering", prefix);
    await page.goto(`${h.baseUrl}/?session=${session.id}&initData=${encodeURIComponent(h.signInitData())}`);
    const reply = page.locator('[data-from="assistant"] .tele-streamdown p');
    await reply.filter({ hasText: prefix }).waitFor({ timeout: 5000 });
    save("done", complete);
    connect.resolve();
    await page.getByText(complete, { exact: true }).waitFor({ timeout: 4000 });
    assert.equal(await reply.last().textContent(), complete);
    console.log("PASS mobile reply: recovered a finish missed before the first WebSocket hello");

    const next = "第二轮建议继续重视产品体验、可";
    h.acp.nextScript = {
      toolCall: { id: "check", title: "检查", kind: "read" },
      answerChunks: ["| 项目 | 结果 |\n| --- | --- |\n| 检查 | 完成 |\n\n", next, suffix],
    };
    await page.getByRole("textbox", { name: "Message input" }).fill("再检查一次");
    await page.getByRole("button", { name: "Send message" }).tap();
    await page.getByText(next, { exact: true }).waitFor({ timeout: 5000 });
    finish.resolve();
    await page.getByText(next + suffix, { exact: true }).waitFor({ timeout: 5000 });
    await page.getByRole("button", { name: "Stop generating" }).waitFor({ state: "hidden", timeout: 5000 });
    assert.equal(await reply.last().textContent(), next + suffix);
    console.log("PASS mobile reply: visible streaming prefix replaced by final paragraph");
  } finally {
    connect.resolve();
    finish.resolve();
    await h.dispose();
  }
}

async function exerciseHistory(page: Page, distDir: string) {
  const h = await createIntegrationHarness({ distDir });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.setDefaultTimeout(8000);
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === h.baseUrl ? route.continue() : route.abort(),
  );
  try {
    await h.sendTelegramMessage(h.ownerId, `/new antigravity-cli ${h.wsA}`);
    const [session] = h.container.repo.listSessions({ chatId: h.ownerId });
    for (let i = 1; i <= 90; i++) {
      h.container.repo.saveTurnRecord({
        sessionId: session.id, userPrompt: `问题 ${i}`, answerMarkdown: `**回答 ${i}**\n\n${"历史正文".repeat(40)}`,
        thoughtText: "", tools: [], plan: [], modelLabel: "mock", thinkingLabel: "", modeLabel: "",
        phase: "done", elapsedSec: 1,
      });
    }
    await page.goto(`${h.baseUrl}/?session=${session.id}&initData=${encodeURIComponent(h.signInitData())}`);
    const questions = page.locator('[data-slot="message"][data-from="user"]');
    const earlier = page.locator('[data-slot="aui_thread-load-earlier"]');
    await questions.first().waitFor({ state: "attached" });
    for (let pageIndex = 0; pageIndex < 4 && await questions.count() < 90; pageIndex++) {
      const count = await questions.count();
      await earlier.click();
      await questions.nth(count).waitFor({ state: "attached" });
    }
    assert.equal(await questions.count(), 90);
    const viewport = page.locator('[data-slot="message-scroller"] section');
    const rendered = page.locator('[data-slot="message-content"] .tele-streamdown');
    const jump = async (edge: "first" | "last", answer: string) => {
      await viewport.evaluate((el, where) => {
        el.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
        el.scrollTop = where === "first" ? 0 : el.scrollHeight;
      }, edge);
      await page.waitForFunction((label) => {
        const viewport = document.querySelector('[data-slot="message-scroller"] section')?.getBoundingClientRect();
        const title = Array.from(document.querySelectorAll(".tele-streamdown p"))
          .find((node) => node.textContent === label)?.getBoundingClientRect();
        return viewport && title && title.top >= viewport.top && title.bottom <= viewport.bottom;
      }, answer);
    };
    await jump("last", "回答 90");
    await jump("first", "回答 1");
    await jump("last", "回答 90");
    assert.equal(await questions.count(), 90);
    await page.waitForFunction(() =>
      document.querySelectorAll('[data-slot="message-content"] .tele-streamdown').length < 45,
    );
    const mounted = await rendered.count();
    assert(mounted < 45, `Expected old Markdown renderers to be released, found ${mounted}/90`);
    assert.deepEqual(errors, []);
    console.log(`PASS long history: 90 turns, ${mounted} mounted Markdown renderers, top and bottom navigation`);
  } finally {
    await h.dispose();
  }
}

const existingDist = process.argv[2];
const distDir = existingDist ? resolve(existingDist) : mkdtempSync(join(tmpdir(), "tele-bot-mobile-"));
try {
  if (!existingDist) {
    const build = Bun.spawnSync(["bun", "run", "build", "--", "--outDir", distDir], {
      cwd: resolve(import.meta.dir, "../webapp"),
      stdout: "ignore",
      stderr: "inherit",
    });
    assert.equal(build.exitCode, 0, "Mini App build failed");
  }
  const executablePath = process.env.CHROME_PATH || Bun.which("google-chrome") || Bun.which("chromium");
  const browser = await chromium.launch({ executablePath: executablePath ?? undefined });
  try {
    const missedFinishPage = await browser.newPage({
      viewport: { width: 360, height: 760 }, isMobile: true, hasTouch: true,
    });
    await exerciseMissedFinish(missedFinishPage, distDir);
    await missedFinishPage.close();
    const historyPage = await browser.newPage({
      viewport: { width: 360, height: 760 }, isMobile: true, hasTouch: true,
    });
    await exerciseHistory(historyPage, distDir);
    await historyPage.close();
    for (const offlineHandoff of [false, true]) {
      const page = await browser.newPage({
        viewport: { width: 360, height: 760 },
        isMobile: true,
        hasTouch: true,
        locale: "zh-CN",
      });
      await exerciseComposer(page, distDir, offlineHandoff);
      await page.close();
    }
  } finally {
    await browser.close();
  }
} finally {
  if (!existingDist) rmSync(distDir, { recursive: true, force: true });
}
