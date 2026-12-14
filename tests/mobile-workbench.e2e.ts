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
    if (offlineHandoff) {
      await page.routeWebSocket(/\/ws(?:\?|$)/, (client) => {
        const server = client.connectToServer();
        connections++;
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
