import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, writeFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Page } from "playwright-core";
import { createIntegrationHarness } from "./integration/harness";

export async function exerciseLargeUpload(page: Page, distDir: string) {
  const h = await createIntegrationHarness({ distDir });
  const temp = await mkdtemp(join(tmpdir(), "mobile-upload-"));
  const source = join(temp, "日语大文件.pdf");
  const data = Buffer.alloc(26 * 1024 * 1024 + 3, 37);
  data.write("%PDF-1.7\n");
  const expected = createHash("sha256").update(data).digest("hex");
  const offsets: number[] = [];
  const errors: string[] = [];
  const cutoff = 2 * 1024 * 1024;
  let offline = true;
  let failures = 0;
  let smallStarted = false;
  page.setDefaultTimeout(15000);
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin !== h.baseUrl) return route.abort();
    if (url.pathname.endsWith("/attachments") && route.request().method() === "POST") smallStarted = true;
    if (url.pathname.endsWith("/part")) {
      const offset = Number(url.searchParams.get("offset"));
      offsets.push(offset);
      if (offline && offset >= cutoff) {
        failures++;
        return route.fulfill({ status: 502, body: "upstream unavailable" });
      }
    }
    return route.continue();
  });
  try {
    await writeFile(source, data);
    await h.sendTelegramMessage(h.ownerId, `/new antigravity-cli ${h.wsA}`);
    const [session] = h.container.repo.listSessions({ chatId: h.ownerId });
    const url = `${h.baseUrl}/?session=${session.id}&initData=${encodeURIComponent(h.signInitData())}`;
    const pick = (files: string | string[] = source) => page.locator('input[type="file"][multiple]:not([accept])').first().setInputFiles(files);
    await page.goto(url);
    const interrupted = page.waitForRequest(r => r.url().includes("/part?offset=" + cutoff + "&"));
    await pick();
    await interrupted;
    const cancelled = page.waitForResponse(r => r.url().endsWith("/cancel"));
    await page.locator(".aui-attachment-tile-remove").first().tap();
    assert.equal((await cancelled).status(), 200);
    const dir = join(h.wsA, ".tele_bot_uploads");
    assert.deepEqual(await readdir(dir), []);
    offsets.length = 0;
    await pick();
    await page.getByText(/秒后自动续传/).first().waitFor();
    assert.ok((await readdir(dir)).every(name => !name.startsWith("att_")));
    await page.reload();
    offsets.length = 0;
    failures = 0;
    const second = join(temp, "说明.txt");
    await writeFile(second, "test");
    await pick([source, second]);
    await page.getByText(/4 秒后自动续传.*另有 1 个等待/).first().waitFor();
    assert.equal(failures, 3);
    assert.equal(smallStarted, false);
    const done = page.waitForResponse(r => r.url().endsWith("/finish"));
    const small = page.waitForResponse(r => r.url().endsWith("/attachments") && r.request().method() === "POST");
    offline = false;
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await page.getByText(/公网.*iB\/s.*约/).first().waitFor();
    const result = await done;
    assert.equal(result.status(), 200);
    const { attachment } = await result.json();
    assert.equal((await small).status(), 201);
    assert.equal(offsets[0], cutoff);
    assert.equal(attachment.size, data.length);
    assert.equal(attachment.name, "日语大文件.pdf");
    const stored = join(h.wsA, attachment.relPath);
    const hash = createHash("sha256");
    for await (const chunk of Bun.file(stored).stream()) hash.update(chunk);
    assert.equal(hash.digest("hex"), expected);
    const composer = page.getByRole("textbox", { name: "Message input" });
    await composer.fill("请检查教材");
    const sent = page.waitForResponse(r => r.url().endsWith("/prompt"));
    await page.getByRole("button", { name: "Send message" }).tap();
    assert.equal((await sent).status(), 202);
    await h.waitForSessionIdle(session.id);
    assert.ok(h.acp.spawned.some(client => client.prompts.some(prompt =>
      prompt.includes(attachment.relPath) && prompt.length < 4096)));
    assert.deepEqual(errors, []);
    console.log("PASS mobile 26 MiB file: cancelled, interrupted, resumed at 2 MiB after 3 gateway failures, queued second file, verified digest, path-only prompt");
  } finally {
    await h.dispose();
    await rm(temp, { recursive: true, force: true });
  }
}
