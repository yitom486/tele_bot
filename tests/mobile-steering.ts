import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import { createIntegrationHarness } from "./integration/harness";

export async function exerciseSteering(page: Page, distDir: string) {
  const h = await createIntegrationHarness({ distDir });
  const accept = Promise.withResolvers<void>();
  const reject = Promise.withResolvers<void>();
  const sendQueue = Promise.withResolvers<void>();
  const replyQueue = Promise.withResolvers<void>();
  const promotion = Promise.withResolvers<void>();
  page.setDefaultTimeout(6000);
  await page.clock.install();
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === h.baseUrl ? route.continue() : route.abort(),
  );
  try {
    await h.sendTelegramMessage(h.ownerId, `/new antigravity-cli ${h.wsA}`);
    const [session] = h.container.repo.listSessions({ chatId: h.ownerId });
    const live = page.waitForEvent("websocket", ws => new URL(ws.url()).pathname === "/ws");
    await page.goto(`${h.baseUrl}/?session=${session.id}&initData=${encodeURIComponent(h.signInitData())}`);
    const composer = page.getByRole("textbox", { name: "Message input" });
    await composer.fill("当前任务");
    h.acp.resetGate();
    h.acp.nextScript = { waitForGate: true, answerChunks: ["完成"] };
    const confirmed = (await live).waitForEvent("framereceived", ({ payload }) => {
      const frame = JSON.parse(String(payload));
      return frame.type === "turn_delta" && frame.payload.sessionId === session.id && Boolean(frame.payload.turnId);
    });
    await page.getByRole("button", { name: "Send message" }).tap();
    const steer = page.getByRole("button", { name: "插队", exact: true });
    await steer.waitFor();
    // The optimistic composer appears before the real turn ID. Let the
    // batched socket delta reach the watchdog before jumping the clock.
    await Promise.all([h.acp.waitUntilGateEntered(), confirmed]);
    await page.evaluate(() => new Promise<void>(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    // Simulate a stale idle worker view while the history is still unfinished.
    await page.route("**/state", async (route) => {
      const response = await route.fetch();
      const { view } = await response.json();
      return route.fulfill({ response, json: { view: { ...view, isTurnRunning: false } } });
    }, { times: 1 });
    const refreshed = page.waitForResponse("**/turns");
    await page.clock.fastForward(17_000);
    await (await refreshed).finished();
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    assert(await steer.isVisible(), "An idle state response cleared a running turn");

    const submissions: string[] = [];
    await page.route("**/prompt", async (route) => {
      const { prompt, whenBusy } = route.request().postDataJSON();
      if (prompt === "延迟回执") {
        await sendQueue.promise;
        const response = await route.fetch();
        await replyQueue.promise;
        return route.fulfill({ response });
      }
      if (whenBusy !== "steer") return route.continue();
      submissions.push(prompt);
      if (prompt === "优先检查") {
        await accept.promise;
        return route.fulfill({ status: 202, json: { ok: true, accepted: true, status: "steered", queued: false } });
      }
      await reject.promise;
      return route.fulfill({ status: 400, json: { error: "模拟拒绝" } });
    });
    await composer.fill("优先检查");
    await steer.tap();
    const pending = page.getByText("正在插队", { exact: true });
    await pending.waitFor({ timeout: 2500 });
    assert.equal(await composer.inputValue(), "");
    await composer.fill("保留新草稿");
    await composer.press("Control+Enter");
    accept.resolve();
    await page.getByText("已送入本轮", { exact: true }).waitFor();
    assert.equal(await composer.inputValue(), "保留新草稿");
    const remove = page.locator(".aui-attachment-tile-remove");
    await page.locator('input[type="file"]:not([accept])').last().setInputFiles({
      name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes"),
    });
    await remove.waitFor();
    await page.locator('button:enabled[title*="插队"]').first().waitFor();
    await composer.press("Control+Enter");
    await pending.waitFor();
    await remove.waitFor({ state: "hidden" });
    await composer.fill("后续输入");
    reject.resolve();
    await pending.waitFor({ state: "hidden" });
    assert.equal(await composer.inputValue(), "保留新草稿\n后续输入");
    await remove.waitFor();
    await remove.tap();
    assert.deepEqual(submissions, ["优先检查", "保留新草稿"]);

    const cancel = page.getByRole("button", { name: "取消本条排队指令" });
    const enqueue = page.getByRole("button", { name: "排队", exact: true });
    await composer.fill("延迟回执");
    await composer.press("Enter");
    const pendingQueue = page.getByText("正在排队", { exact: true });
    await pendingQueue.waitFor();
    assert.equal(await composer.inputValue(), "");
    sendQueue.resolve();
    await cancel.waitFor();
    await pendingQueue.waitFor({ state: "hidden" });
    assert.equal(await cancel.count(), 1);
    assert.equal(h.container.turnService.clearQueuedPrompts(session.id), 1);
    await cancel.waitFor({ state: "hidden" });
    assert.equal(await pendingQueue.isVisible(), false, "Removed item reappeared as pending");
    replyQueue.resolve();
    await composer.fill("继续输入");
    await enqueue.click({ trial: true });
    assert.equal(await cancel.count(), 0, "Late HTTP reply resurrected an item removed over WS");

    for (const [index, text] of ["第一条", "第二条"].entries()) {
      await composer.fill(text);
      await enqueue.tap();
      await cancel.nth(index).waitFor();
    }
    await page.route("**/queue/*/steer", async (route) => {
      await promotion.promise;
      return route.fulfill({ status: 400, json: { error: "模拟拒绝" } });
    });
    const promote = page.getByTitle("立即中断当前回复并插队执行本条");
    await promote.last().tap();
    await pending.waitFor();
    assert.match(await pending.locator("..").innerText(), /第二条/);
    assert.match(await promote.first().locator("..").innerText(), /第二条/);
    promotion.resolve();
    await pending.waitFor({ state: "hidden" });
    assert.match(await promote.first().locator("..").innerText(), /第一条/);
    console.log("PASS mobile steering: stale idle state, native receipt, draft and file rollback, late queue response, promotion rollback");
  } finally {
    accept.resolve();
    reject.resolve();
    promotion.resolve();
    sendQueue.resolve();
    replyQueue.resolve();
    h.acp.releaseGate();
    await h.dispose();
  }
}
