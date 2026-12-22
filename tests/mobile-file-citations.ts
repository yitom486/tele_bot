import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { createIntegrationHarness } from "./integration/harness";

export async function exerciseFileCitations(page: Page, distDir: string) {
  const h = await createIntegrationHarness({ distDir });
  const exports: { sessionId: string; path: string; deliverToChat: boolean }[] = [];
  const errors: string[] = [];
  const transfers: string[] = [];
  page.setDefaultTimeout(8000);
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== h.baseUrl) return route.abort();
    if (url.pathname === "/api/export/workspace-file") exports.push(req.postDataJSON());
    if (url.pathname.endsWith("/file/raw") || url.pathname.startsWith("/api/downloads/")) {
      transfers.push(url.pathname);
    }
    return route.continue();
  });
  try {
    const repo = h.container.repo;
    const title = "请接手 LexDistill 项目，从最新 master 分支开始工作，检查桌面版学习报告";
    const createSession = (workspaceRoot: string, threadId: number, title: string) => {
      const { id } = repo.createSessionRecord({
        chatId: h.ownerId, ownerUserId: h.ownerId, threadId, runtimeId: "antigravity-cli", workspaceRoot, title,
      });
      repo.setSessionCustomTitle(id, title);
      return id;
    };
    const first = createSession(h.wsA, 101, title);
    const second = createSession(h.wsB, 102, "另一个工作区");
    const folder = ".tele_bot_uploads";
    const pdf = "LexDistill-Beta-20261217.pdf";
    const zip = "验收 #1 (2026-12-17) " + "很长的名字".repeat(5) + ".zip";
    const bytes = Buffer.alloc(1024 * 1024 + 37, 77);
    bytes[1024 * 1024] = 11;
    for (const dir of [h.wsA, h.wsB]) mkdirSync(join(dir, folder));
    writeFileSync(join(h.wsA, folder, pdf), "first");
    writeFileSync(join(h.wsA, folder, zip), bytes);
    writeFileSync(join(h.wsA, "report.html"), "<!doctype html><html><body><h1>Live HTML Report</h1></body></html>");
    writeFileSync(join(h.wsA, "spa-index.html"), '<!doctype html><html><body><div id="root">正在加载…</div><script type="module" src="/src/main.tsx"></script></body></html>');
    writeFileSync(join(h.wsA, "snippet.ts"), "export const answer = 42;\n");
    writeFileSync(join(h.wsB, folder, pdf), "second");
    symlinkSync(join(h.wsB, folder, pdf), join(h.wsA, folder, "outside.pdf"));
    const cite = (path: string) => ':codex-file-citation{path="' + path + '" purpose="output"}';
    const answerMarkdown = [
      "## 四、验收报告",
      cite(join(h.wsA, folder, pdf)), cite(join(h.wsA, folder, zip)),
      "补充 " + cite("./" + folder + "/" + pdf), "[同一份报告](./" + folder + "/" + pdf + ")",
      cite("./README.md"), cite("./report.html"), cite(join(h.wsB, "private.pdf")), cite("./missing.pdf"), cite("./" + folder + "/outside.pdf"),
      "参考源码 [snippet.ts](./snippet.ts) 与入口 [spa-index.html](./spa-index.html)",
      "[网页](https://example.org/docs)",
    ].join("\n\n");
    repo.saveTurnRecord({
      sessionId: first, userPrompt: "查看文件", answerMarkdown, thoughtText: "", tools: [],
      plan: [], modelLabel: "mock", thinkingLabel: "", modeLabel: "", phase: "done", elapsedSec: 1,
    });
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: h.baseUrl });
    await page.goto(h.baseUrl + "/?session=" + first + "&initData=" + encodeURIComponent(h.signInitData()));
    const download = (name: string) => page.getByRole("button", { name: "下载 " + name, exact: true });
    const send = (name: string) => page.getByRole("button", { name: "将 " + name + " 发送到 Telegram 对话" });
    await download(pdf).waitFor();
    assert.equal(await page.locator('[data-slot="tele-file-citation"]').count(), 6);
    assert.equal(await download(pdf).count(), 1);
    assert.equal(await download("private.pdf").count(), 0);
    await page.getByText(/工作区外或路径无效/).waitFor();
    // Streamdown uses a button here so the safety dialog mediates external navigation.
    const external = page.getByRole("button", { name: "网页", exact: true });
    assert.equal(await external.getAttribute("data-streamdown"), "link");
    const html = await page.locator(".tele-streamdown").first().innerHTML();
    assert(!html.includes(h.wsA) && !html.includes(h.wsB) && !html.includes("codex-file-citation"));
    for (const width of [320, 360, 414]) {
      await page.setViewportSize({ width, height: 780 });
      assert(await page.evaluate(() => {
        const header = document.querySelector("header")!;
        const title = header.querySelector("[title]")!.getBoundingClientRect();
        const status = header.lastElementChild!.getBoundingClientRect();
        return title.right <= status.left && status.right <= innerWidth &&
          Array.from(document.querySelectorAll<HTMLElement>('[data-slot="tele-file-citation"]')).every((card) =>
            card.scrollWidth <= card.clientWidth + 1 && card.getBoundingClientRect().right <= innerWidth);
      }), "Title/status collision or overflowing file card at width " + width);
    }
    for (const label of ["复制最新回复", "复制文字", "复制 MD"]) {
      await page.evaluate(() => navigator.clipboard.writeText(""));
      await page.getByRole("button", { name: label, exact: true }).tap();
      await page.waitForFunction(async (name) => (await navigator.clipboard.readText()).includes(name), pdf);
      const text = await page.evaluate(() => navigator.clipboard.readText());
      assert(text.includes(zip) && !text.includes("codex-file-citation") && !text.includes(h.wsA));
    }
    assert.equal(exports.length, 0);
    assert.equal(transfers.length, 0);
    // Preview README.md in-place without leaving the Reader tab.
    await page.getByRole("button", { name: "预览 README.md" }).tap();
    const dialog = page.getByRole("dialog");
    await dialog.getByText("Workspace Alpha", { exact: true }).waitFor();
    await dialog.getByRole("button", { name: "关闭预览" }).tap();
    await dialog.waitFor({ state: "detached" });
    await download(zip).waitFor({ state: "visible" });
    // Preview standalone HTML in-place and confirm sandboxed iframe renders directly with no warning banner.
    await page.getByRole("button", { name: "预览 report.html" }).tap();
    await dialog.locator('iframe[title="report.html"]').waitFor({ state: "visible" });
    const srcDoc = await dialog.locator('iframe[title="report.html"]').getAttribute("srcdoc");
    assert(srcDoc?.includes("Live HTML Report"), "Expected HTML preview iframe to render report.html");
    assert.equal(await dialog.getByText(/沙箱仅渲染单文件 HTML/).count(), 0);
    await dialog.getByRole("button", { name: "关闭预览" }).tap();
    await dialog.waitFor({ state: "detached" });
    // Preview Vite/SPA entry HTML -> automatically opens in source view with explanation banner and optional iframe switch.
    await page.getByRole("button", { name: "预览 spa-index.html" }).tap();
    await dialog.getByText(/检测到源码入口（\/src\/main\.tsx）/).waitFor();
    await dialog.getByText('src="/src/main.tsx"', { exact: false }).waitFor();
    assert.equal(await dialog.locator('iframe[title="spa-index.html"]').count(), 0);
    await dialog.getByRole("button", { name: "页面预览" }).first().tap();
    await dialog.locator('iframe[title="spa-index.html"]').waitFor({ state: "visible" });
    await dialog.getByText(/沙箱仅渲染单文件 HTML/).waitFor();
    await dialog.getByRole("button", { name: "关闭预览" }).tap();
    await dialog.waitFor({ state: "detached" });
    // Preview source code from the compact footer bar in-place without switching tabs.
    await page.getByRole("button", { name: "预览 snippet.ts" }).tap();
    await dialog.getByText("export const answer = 42;", { exact: false }).waitFor();
    await dialog.getByRole("button", { name: "关闭预览" }).tap();
    await dialog.waitFor({ state: "detached" });
    await download(zip).waitFor({ state: "visible" });
    // Previewing HTML used 1 raw file fetch; subsequent export/download assertions track incremental transfers.
    const transfersBeforeZip = transfers.length;
    const got = page.waitForEvent("download");
    await download(zip).tap();
    const saved = await got;
    assert.equal(saved.suggestedFilename(), zip);
    assert(readFileSync(await saved.path()).equals(bytes));
    assert.deepEqual(exports, [{ sessionId: first, path: folder + "/" + zip, deliverToChat: false }]);
    assert.equal(transfers.length, transfersBeforeZip + 2);
    await download("missing.pdf").tap();
    await page.getByText(/文件或会话已不存在/).waitFor();
    await download("outside.pdf").tap();
    await page.getByText(/无法导出/).waitFor();
    assert.equal(transfers.length, transfersBeforeZip + 2);
    const sent = () => h.apiCalls.filter((c) => c.method === "sendDocument");
    assert.equal(sent().length, 0);
    await send(pdf).tap();
    await page.getByText("已发至对话", { exact: true }).waitFor();
    assert.equal(sent().length, 1);
    assert.equal(sent()[0].payload.message_thread_id, 101);

    // Force an export to outlive a tab switch. Neither a second click nor the old
    // response may start a new download in the other session.
    const exportUrl = "**/api/export/workspace-file";
    const blocked = Promise.withResolvers<void>();
    const started = page.waitForRequest(exportUrl);
    const cancelled = page.waitForEvent("requestfailed", (r) => r.url().endsWith("/api/export/workspace-file"));
    await page.route(exportUrl, async (route) => {
      await blocked.promise;
      await route.continue();
    }, { times: 1 });
    await download(pdf).tap();
    await started;
    await page.locator('button:disabled').and(send(pdf)).waitFor();
    await page.getByRole("button", { name: "会话", exact: true }).tap();
    await page.getByText("另一个工作区", { exact: true }).tap();
    await page.getByRole("textbox", { name: "Message input" }).waitFor();
    blocked.resolve();
    await cancelled;
    assert.equal(transfers.length, transfersBeforeZip + 2);
    const composer = page.getByRole("textbox", { name: "Message input" });
    await composer.fill("生成同名附件");
    const directive = cite(join(h.wsB, folder, pdf));
    h.acp.nextScript = { answerChunks: [directive.slice(0, 27), directive.slice(27)] };
    await page.getByRole("button", { name: "Send message" }).tap();
    await download(pdf).waitFor();
    const gotSecond = page.waitForEvent("download");
    await download(pdf).tap();
    const secondFile = await gotSecond;
    assert.equal(readFileSync(await secondFile.path(), "utf8"), "second");
    assert.equal(exports.at(-1)?.sessionId, second);

    const callsBeforeDeny = exports.length;
    await page.route(exportUrl, (route) =>
      route.fulfill({ status: 403, json: { error: "private /home/example/details" } }), { times: 1 });
    await download(pdf).tap();
    await page.getByText("没有权限读取此附件").waitFor();
    assert.equal(exports.length, callsBeforeDeny);
    assert.equal(transfers.length, transfersBeforeZip + 3);

    // Emulate only the Telegram client boundary. The gateway still signs the real file.
    await page.evaluate(() => {
      Object.assign(window, { Telegram: { WebApp: {
        platform: "android",
        downloadFile: (file: { url: string; file_name: string }, confirm: (accepted: boolean) => void) => {
          document.body.dataset.nativeFile = file.file_name;
          const url = new URL(file.url);
          document.body.dataset.nativeSafe = String(url.origin === location.origin &&
            /^\/dl\/[a-f0-9]{48}\//.test(url.pathname) && !url.search);
          confirm(false);
        },
      } } });
    });
    await download(pdf).tap();
    await page.getByText("已取消下载").waitFor();
    assert.equal(await page.locator("body").getAttribute("data-native-file"), pdf);
    assert.equal(await page.locator("body").getAttribute("data-native-safe"), "true");
    assert.equal(transfers.length, transfersBeforeZip + 3);
    assert.equal(exports.at(-1)?.deliverToChat, false);
    assert.equal(sent().length, 1);
    assert.deepEqual(errors, []);
    console.log("PASS mobile citations: history, live answer, copy, scope, downloads, explicit delivery and phone layout");
  } finally {
    await h.dispose();
  }
}
