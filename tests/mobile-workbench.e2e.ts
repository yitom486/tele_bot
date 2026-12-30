import { exerciseReaderGallery } from "./mobile-reader-gallery";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Page } from "playwright-core";
import { createIntegrationHarness } from "./integration/harness";
import { exerciseFileCitations } from "./mobile-file-citations";
import { exerciseLargeUpload } from "./mobile-large-upload";
import { exerciseLoginRenewal } from "./mobile-login-renewal";
import { exerciseSteering } from "./mobile-steering";
import { exerciseStreamScroll } from "./mobile-stream-scroll";
import { exerciseWorkbenchResume } from "./mobile-workbench-resume";
import { exerciseSessionScroll } from "./mobile-session-scroll";
import { exerciseOperations } from "./mobile-operations";
import { exerciseProjectConfig } from "./mobile-project-config";
import { exerciseThemeToggle } from "./mobile-theme";
import { exerciseRtcFallback } from "./mobile-webrtc";
import { exerciseEasyTier } from "./mobile-easytier";
import { exerciseWorkspaceScroll } from "./mobile-workspace-scroll";
import { exerciseWorkspaceMarkdown } from "./mobile-workspace-markdown";
import { exerciseWorkspaceHtml } from "./mobile-workspace-html";
import { exerciseWorkspacePreview } from "./mobile-workspace-preview";
import { exerciseWorkspaceVideo } from "./mobile-workspace-video";

async function exerciseTokenUsage(page: Page, distDir: string) {
  const h = await createIntegrationHarness({ distDir });
  page.setDefaultTimeout(6000);
  try {
    await h.sendTelegramMessage(h.ownerId, `/new antigravity-cli ${h.wsA}`);
    const [session] = h.container.repo.listSessions({ chatId: h.ownerId });
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== h.baseUrl) return route.abort();
      if (!url.pathname.endsWith("/state")) return route.continue();
      const response = await route.fetch();
      const { view } = await response.json();
      view.contextUsage = {
        used: 34000, size: 200000,
        turnSpend: {
          accounting: "turn_cumulative", uncachedInputTokens: 120000, cachedReadTokens: 160000,
          cachedWriteTokens: 10000, outputTokens: 9000, reasoningTokens: 2000, reasoningIncludedInOutput: true,
        },
      };
      return route.fulfill({ response, json: { view } });
    });
    await page.goto(`${h.baseUrl}/?session=${session.id}&initData=${encodeURIComponent(h.signInitData())}`);
    await page.getByText("控制", { exact: true }).tap();
    await page.getByText("本轮累计").waitFor();
    await page.getByText("34.0k / 200.0k (17%)").waitFor();
    await page.getByText("输入 290.0k").waitFor();
    await page.getByText("输出 9.0k").waitFor();
    assert.equal(await page.getByText(/另计推理/).count(), 0);
    console.log("PASS mobile usage: context occupancy independent of cumulative input, output and reasoning");
  } finally {
    await h.dispose();
  }
}

async function exerciseWorkspaceImages(page: Page, distDir: string) {
  const h = await createIntegrationHarness({ distDir });
  const paths: string[] = [];
  page.setDefaultTimeout(8000);
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/file/raw")) paths.push(url.searchParams.get("path") ?? "");
    if (url.pathname.includes("Downloads") || url.pathname.includes("shot.png")) paths.push(url.pathname);
    return url.origin === h.baseUrl ? route.continue() : route.abort();
  });
  try {
    await h.sendTelegramMessage(h.ownerId, `/new antigravity-cli ${h.wsA}`);
    const [session] = h.container.repo.listSessions({ chatId: h.ownerId });
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
    writeFileSync(join(h.wsA, "shot.png"), png);
    const external = join(h.wsB, "outside.png");
    writeFileSync(external, png);
    h.container.repo.saveTurnRecord({
      sessionId: session.id, userPrompt: "看截图",
      answerMarkdown: [
        `![首页](${h.wsA}/shot.png)`, "![阅读](./shot.png)", `![反馈](file://${h.wsA}/shot.png)`,
        `![原图](file://${external})`, "![丢失](./missing.png)",
        "`![代码](./example.png)`",
      ].join("\n\n"),
      thoughtText: "", tools: [], plan: [], modelLabel: "mock", thinkingLabel: "", modeLabel: "",
      phase: "done", elapsedSec: 1,
    });
    await page.goto(`${h.baseUrl}/?session=${session.id}&initData=${encodeURIComponent(h.signInitData())}`);
    await page.getByRole("button", { name: "查看大图 原图" }).waitFor();
    await page.waitForFunction(() => Array.from(document.images)
      .filter((img) => img.src.startsWith("blob:") && img.naturalWidth === 1).length === 4);
    await page.getByText(/图片读取失败/).waitFor();
    const send = page.getByRole("button", { name: "将 shot.png 发送到 Telegram 对话" });
    assert.equal(await send.count(), 1);
    await send.tap();
    await page.getByText("已发至对话", { exact: true }).waitFor();
    const sent = h.apiCalls.filter((call) => call.method === "sendDocument");
    assert.equal(sent.length, 1);
    assert.equal(String(sent[0]!.payload.chat_id), String(h.ownerId));
    await page.route("**/api/export/workspace-file", (route) =>
      route.fulfill({ json: { ok: true, sentToChat: false } }));
    await send.tap();
    await page.getByText("未收到对话投递确认").waitFor();
    assert.deepEqual(paths.sort(), [external, "missing.png", "shot.png"].sort());
    console.log("PASS mobile reader: authenticated images, deduplicated actions, outside and missing files");
  } finally {
    await h.dispose();
  }
}

async function exerciseImageRecovery(page: Page, distDir: string) {
  const h = await createIntegrationHarness({ distDir });
  page.setDefaultTimeout(5000);
  const exports: string[] = [];
  const parts: string[] = [];
  let retries = 0;
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
  await page.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== h.baseUrl) return route.abort();
    // Some embedded browsers disallow object URLs even when authenticated fetch succeeds.
    if (req.isNavigationRequest()) {
      const original = await route.fetch();
      return route.fulfill({
        response: original,
        headers: { ...original.headers(), "content-security-policy": "img-src 'self' data:" },
      });
    }
    if (url.pathname.startsWith("/api/downloads/")) parts.push(url.searchParams.get("part")!);
    if (url.pathname === "/api/export/workspace-file") {
      const body = req.postDataJSON();
      assert.equal(body.deliverToChat, false);
      exports.push(body.path);
    }
    if (url.pathname.endsWith("/file/raw")) {
      switch (url.searchParams.get("path")) {
        case "mime.png": return route.fulfill({ contentType: "image/png; charset=binary", body: png });
        case "denied.png": return route.fulfill({ status: 403, json: { error: "denied" } });
        case "recover.png": return route.fulfill({ status: 502 });
        case "invalid.png": return route.fulfill({ contentType: "image/png", body: "not a PNG" });
        case "retry.png":
          if (!retries++) return route.fulfill({ status: 504 });
      }
    }
    return route.continue();
  });
  try {
    await h.sendTelegramMessage(h.ownerId, `/new antigravity-cli ${h.wsA}`);
    const [session] = h.container.repo.listSessions({ chatId: h.ownerId });
    const names = ["mime", "denied", "recover", "retry", "invalid"];
    const archive = Buffer.alloc(2 * 1024 * 1024 + 317, 37);
    archive[1024 * 1024] = 88;
    archive[archive.length - 1] = 211;
    writeFileSync(join(h.wsA, "archive.zip"), archive);
    for (const name of names) writeFileSync(join(h.wsA, name + ".png"), png);
    h.container.repo.saveTurnRecord({
      sessionId: session.id, userPrompt: "重试预览",
      answerMarkdown: [...names.map((name) => `![${name}](./${name}.png)`), "[原图](./archive.zip)"].join("\n\n"),
      thoughtText: "", tools: [], plan: [], modelLabel: "mock", thinkingLabel: "", modeLabel: "",
      phase: "done", elapsedSec: 1,
    });
    await page.goto(`${h.baseUrl}/?session=${session.id}&initData=${encodeURIComponent(h.signInitData())}`);
    const decoded = (name: string) => page.waitForFunction((alt) =>
      Array.from(document.images).some((img) => img.alt === alt && img.naturalWidth === 1), name);
    await decoded("mime");
    assert.match(await page.locator('img[alt="mime"]').getAttribute("src") ?? "", /^data:image\/png;base64,/);
    await page.getByText(/denied.*403/).first().waitFor();
    await page.getByText(/invalid.*解码失败/).first().waitFor();
    assert.equal(await page.getByRole("button", { name: "用下载通道预览 denied.png" }).count(), 0);
    assert.deepEqual(exports, []);
    await page.getByRole("button", { name: "重试预览 retry.png" }).tap();
    await decoded("retry");
    await page.getByRole("button", { name: "用下载通道预览 recover.png" }).tap();
    await decoded("recover");
    assert.deepEqual(exports, ["recover.png"]);
    assert.deepEqual(parts, ["0"]);
    assert.equal(h.apiCalls.filter((c) => c.method === "sendDocument").length, 0);
    await page.getByRole("button", { name: "查看大图 recover" }).tap();
    await page.getByRole("dialog").getByRole("img", { name: "recover" }).waitFor();
    await page.getByRole("button", { name: "下一张" }).tap();
    await page.getByRole("dialog").getByRole("img", { name: "retry" }).waitFor();
    await page.getByRole("dialog").getByText(/公网入口 · \d+ ms/).first().waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({ state: "hidden" });
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "下载 archive.zip" }).tap();
    const saved = await download;
    assert.equal(saved.suggestedFilename(), "archive.zip");
    assert.deepEqual(parts, ["0", "0", "1", "2"]);
    assert(Buffer.from(await Bun.file(await saved.path()).arrayBuffer()).equals(archive));
    console.log("PASS mobile recovery: MIME, access denied, decode error, retry, authenticated download preview and zoom");
  } finally {
    await h.dispose();
  }
}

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
    assert.match(await reply.last().evaluate(el => getComputedStyle(el, "::after").content), /▋/);
    finish.resolve();
    await page.getByText(next + suffix, { exact: true }).waitFor({ timeout: 5000 });
    await page.getByRole("button", { name: "Stop generating" }).waitFor({ state: "hidden", timeout: 5000 });
    assert.equal(await reply.last().textContent(), next + suffix);
    await page.waitForFunction(() => {
      const p = Array.from(document.querySelectorAll('[data-from="assistant"] .tele-streamdown p')).at(-1);
      return p && !getComputedStyle(p, "::after").content.includes("▋");
    }, undefined, { timeout: 2000 });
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
    const rtcPage = await browser.newPage({ viewport: { width: 360, height: 760 }, isMobile: true, hasTouch: true });
    await exerciseRtcFallback(rtcPage, distDir);
    await rtcPage.close();
    const meshPage = await browser.newPage({ viewport: { width: 360, height: 760 }, isMobile: true, hasTouch: true });
    await exerciseEasyTier(meshPage, distDir);
    await meshPage.close();
    const themePage = await browser.newPage({ viewport: { width: 360, height: 760 }, isMobile: true, hasTouch: true });
    await exerciseThemeToggle(themePage, distDir);
    await themePage.close();
    const workspacePage = await browser.newPage({ viewport: { width: 360, height: 760 }, isMobile: true, hasTouch: true });
    await exerciseWorkspaceScroll(workspacePage, distDir);
    await workspacePage.close();
    const docPage = await browser.newPage({ viewport: { width: 360, height: 760 }, isMobile: true, hasTouch: true });
    await exerciseWorkspaceMarkdown(docPage, distDir);
    await docPage.close();
    const htmlPage = await browser.newPage({ viewport: { width: 360, height: 716 }, isMobile: true, hasTouch: true });
    await exerciseWorkspaceHtml(htmlPage, distDir);
    await htmlPage.close();
    const videoPage = await browser.newPage({ viewport: { width: 360, height: 760 }, isMobile: true, hasTouch: true });
    await exerciseWorkspaceVideo(videoPage, distDir);
    await videoPage.close();
    const previewPage = await browser.newPage({ viewport: { width: 360, height: 760 }, isMobile: true, hasTouch: true });
    await exerciseWorkspacePreview(previewPage, distDir);
    await previewPage.close();
    const projectPage = await browser.newPage({ viewport: { width: 360, height: 760 }, isMobile: true, hasTouch: true });
    await exerciseProjectConfig(projectPage, distDir);
    await projectPage.close();
    const opsPage = await browser.newPage({ viewport: { width: 360, height: 760 }, isMobile: true, hasTouch: true });
    await exerciseOperations(opsPage, distDir);
    await opsPage.close();
    const usagePage = await browser.newPage({ viewport: { width: 360, height: 760 }, isMobile: true, hasTouch: true });
    await exerciseTokenUsage(usagePage, distDir);
    await usagePage.close();
    const resumePage = await browser.newPage({ viewport: { width: 360, height: 760 }, isMobile: true, hasTouch: true });
    await exerciseWorkbenchResume(resumePage, distDir);
    await resumePage.close();
    const switchPage = await browser.newPage({ viewport: { width: 1440, height: 880 } });
    await exerciseSessionScroll(switchPage, distDir);
    await switchPage.close();
    const scrollPage = await browser.newPage({ viewport: { width: 360, height: 760 }, isMobile: true, hasTouch: true });
    await exerciseStreamScroll(scrollPage, distDir);
    await scrollPage.close();
    const transferPage = await browser.newPage({
      viewport: { width: 360, height: 760 }, isMobile: true, hasTouch: true,
    });
    await exerciseLargeUpload(transferPage, distDir);
    await transferPage.close();
    const loginPage = await browser.newPage({
      viewport: { width: 360, height: 760 }, isMobile: true, hasTouch: true,
    });
    await exerciseLoginRenewal(loginPage, distDir);
    await loginPage.close();
    const steeringPage = await browser.newPage({
      viewport: { width: 360, height: 760 }, isMobile: true, hasTouch: true,
    });
    await exerciseSteering(steeringPage, distDir);
    await steeringPage.close();
    const citationPage = await browser.newPage({
      viewport: { width: 360, height: 780 }, isMobile: true, hasTouch: true, locale: "zh-CN",
    });
    await exerciseFileCitations(citationPage, distDir);
    await citationPage.close();
    const imagePage = await browser.newPage({
      viewport: { width: 360, height: 760 }, isMobile: true, hasTouch: true,
    });
    await exerciseWorkspaceImages(imagePage, distDir);
    await imagePage.close();
    const galleryPage = await browser.newPage({
      viewport: { width: 360, height: 760 }, isMobile: true, hasTouch: true,
    });
    await exerciseReaderGallery(galleryPage, distDir);
    await galleryPage.close();
    const recoveryPage = await browser.newPage({
      viewport: { width: 360, height: 760 }, isMobile: true, hasTouch: true,
    });
    await exerciseImageRecovery(recoveryPage, distDir);
    await recoveryPage.close();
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
