import assert from "node:assert/strict";
import { copyFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { createIntegrationHarness } from "./integration/harness";

// Generate a short silent clip locally so CI needs neither ffmpeg nor a media download.
async function recordClip(page: Page) {
  return page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 160;
    canvas.height = 90;
    const ctx = canvas.getContext("2d")!;
    const stream = canvas.captureStream(12);
    const chunks: Blob[] = [];
    const recorder = new MediaRecorder(stream, { mimeType: "video/mp4" });
    recorder.ondataavailable = e => chunks.push(e.data);
    const finished = new Promise<void>(resolve => { recorder.onstop = () => resolve(); });
    recorder.start();
    for (let i = 0; i < 15; i++) {
      ctx.fillStyle = i % 2 ? "green" : "blue";
      ctx.fillRect(0, 0, 160, 90);
      await new Promise(resolve => setTimeout(resolve, 90));
    }
    recorder.stop();
    await finished;
    stream.getTracks().forEach(track => track.stop());
    return Array.from(new Uint8Array(await new Blob(chunks).arrayBuffer()));
  });
}

export async function exerciseWorkspaceVideo(page: Page, distDir: string, sample?: string) {
  const h = await createIntegrationHarness({ distDir });
  page.setDefaultTimeout(8000);
  try {
    const name = "演示 clip.MP4";
    if (sample) copyFileSync(sample, join(h.wsA, name));
    else writeFileSync(join(h.wsA, name), Uint8Array.from(await recordClip(page)));
    writeFileSync(join(h.wsA, "bad.mp4"), "not a video");
    const reads: string[] = [];
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin !== h.baseUrl) return route.abort();
      if (/\/file(\/raw)?$|\/export\//.test(url.pathname)) reads.push(url.pathname);
      return route.continue();
    });
    await h.sendTelegramMessage(h.ownerId, "/new antigravity-cli " + h.wsA);
    const [session] = h.container.repo.listSessions({ chatId: h.ownerId });
    await page.goto(h.baseUrl + "/?session=" + session.id + "&initData=" + encodeURIComponent(h.signInitData()));
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await button("工作区").tap();
    const files = page.getByLabel("工作区文件列表");
    const range = page.waitForResponse(r => r.url().includes("/api/preview/") && r.status() === 206);
    await files.getByText(name, { exact: true }).tap();
    const video = page.locator("video");
    await video.waitFor();
    const response = await range;
    assert(response.request().headers().range);
    assert(!response.url().includes("?"));
    assert.equal(response.headers()["content-type"], "video/mp4");
    await page.waitForFunction(() => (document.querySelector("video")?.readyState ?? 0) >= 1);
    assert(await video.evaluate(async v => {
      if (!(v instanceof HTMLVideoElement) || !v.controls || !v.playsInline || !v.paused || v.clientWidth > window.innerWidth) return false;
      v.muted = true;
      await v.play();
      return true;
    }));
    await page.waitForFunction(() => (document.querySelector("video")?.currentTime ?? 0) > 0.05);
    await video.evaluate(v => { if (v instanceof HTMLVideoElement) { v.pause(); v.currentTime = 0.5; } });
    await page.waitForFunction(() => {
      const v = document.querySelector("video");
      return v && !v.seeking && v.currentTime >= 0.49 && v.videoWidth > 0;
    });
    const playing = await video.elementHandle();
    await video.evaluate(async v => { if (v instanceof HTMLVideoElement) await v.play(); });
    const revoked = page.waitForResponse(r => r.url() === response.url() && r.request().method() === "DELETE");
    await button("关闭预览").tap();
    assert.equal((await revoked).status(), 204);
    assert(await playing.evaluate(v => v instanceof HTMLVideoElement && v.paused && !v.hasAttribute("src")));
    await playing.dispose();
    assert.equal((await page.request.get(response.url())).status(), 403);
    await files.getByText("bad.mp4", { exact: true }).tap();
    await button("重新加载视频").waitFor();
    await button("下载").waitFor();
    assert.deepEqual(reads, []);
    console.log("PASS workspace MP4: inline playback, byte ranges, seek, close, invalid file and no text/export requests");
  } finally {
    await h.dispose();
  }
}
