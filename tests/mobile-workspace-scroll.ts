import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { createIntegrationHarness } from "./integration/harness";

export async function exerciseWorkspaceScroll(page: Page, distDir: string) {
  const h = await createIntegrationHarness({ distDir });
  page.setDefaultTimeout(8000);
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === h.baseUrl ? route.continue() : route.abort(),
  );
  try {
    mkdirSync(join(h.wsA, "sub-dir"), { recursive: true });
    for (let i = 1; i <= 32; i++) {
      const name = `file-${String(i).padStart(2, "0")}.txt`;
      const body = i === 32
        ? Array.from({ length: 120 }, (_, line) => `line ${line + 1}: ${"long-segment-".repeat(8)}`).join("\n")
        : `content ${i}\n`;
      writeFileSync(join(h.wsA, name), body);
    }
    for (let i = 1; i <= 25; i++) {
      writeFileSync(join(h.wsA, "sub-dir", `nested-${String(i).padStart(2, "0")}.txt`), `nested ${i}\n`);
    }

    await h.sendTelegramMessage(h.ownerId, `/new antigravity-cli ${h.wsA}`);
    const [session] = h.container.repo.listSessions({ chatId: h.ownerId });
    await page.goto(`${h.baseUrl}/?session=${session.id}&initData=${encodeURIComponent(h.signInitData())}`);

    await page.getByRole("button", { name: "工作区", exact: true }).tap();
    const viewport = page.locator('[data-slot="scroll-area-viewport"][aria-label="工作区文件列表"]');
    await viewport.getByText("file-01.txt", { exact: true }).waitFor();

    const scrollArea = viewport.locator("..");
    const scrollbar = scrollArea.locator('[data-slot="scroll-area-scrollbar"][data-orientation="vertical"]');
    const thumb = scrollbar.locator('[data-slot="scroll-area-thumb"]');
    await thumb.waitFor({ state: "visible" });

    const initialMetrics = await viewport.evaluate((el) => {
      const root = el.closest('[data-slot="scroll-area"]');
      const card = el.closest('[data-slot="card"]');
      const thumbEl = root?.querySelector('[data-slot="scroll-area-thumb"]');
      return {
        clientHeight: el.clientHeight,
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
        cardHeight: card?.getBoundingClientRect().height ?? 0,
        viewportHeight: el.getBoundingClientRect().height,
        thumbHeight: thumbEl?.getBoundingClientRect().height ?? 0,
        thumbWidth: thumbEl?.getBoundingClientRect().width ?? 0,
        thumbTop: thumbEl?.getBoundingClientRect().top ?? 0,
        overscrollBehaviorY: getComputedStyle(el).overscrollBehaviorY,
      };
    });

    assert(
      initialMetrics.scrollHeight > initialMetrics.clientHeight + 200,
      `Expected workspace list to overflow vertically, got scrollHeight=${initialMetrics.scrollHeight} clientHeight=${initialMetrics.clientHeight}`,
    );
    assert(
      Math.abs(initialMetrics.viewportHeight - initialMetrics.cardHeight) <= 4,
      `Expected ScrollArea viewport (${initialMetrics.viewportHeight}) to match Card height (${initialMetrics.cardHeight})`,
    );
    assert(
      initialMetrics.thumbHeight > 12 && initialMetrics.thumbWidth >= 4,
      `Expected visible scrollbar thumb, got ${initialMetrics.thumbWidth}x${initialMetrics.thumbHeight}`,
    );
    assert.equal(initialMetrics.overscrollBehaviorY, "contain");

    // Scroll to the bottom and verify the last entry is reachable and the thumb moved.
    const scrolledMetrics = await viewport.evaluate(async (el) => {
      el.scrollTop = el.scrollHeight;
      for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
      const root = el.closest('[data-slot="scroll-area"]');
      const thumbEl = root?.querySelector('[data-slot="scroll-area-thumb"]');
      return {
        scrollTop: el.scrollTop,
        maxScroll: el.scrollHeight - el.clientHeight,
        thumbTop: thumbEl?.getBoundingClientRect().top ?? 0,
      };
    });
    assert(
      scrolledMetrics.scrollTop >= scrolledMetrics.maxScroll - 2,
      `Expected list to scroll to bottom (${scrolledMetrics.scrollTop} / ${scrolledMetrics.maxScroll})`,
    );
    assert(
      scrolledMetrics.thumbTop > initialMetrics.thumbTop + 40,
      `Expected scrollbar thumb to move down (${initialMetrics.thumbTop} -> ${scrolledMetrics.thumbTop})`,
    );

    // Tap the last file to verify file preview also renders a scrollable viewport + scrollbar.
    await viewport.getByText("file-32.txt", { exact: true }).tap();
    const previewViewport = page.locator('[data-slot="scroll-area-viewport"][aria-label="源码内容"]');
    await previewViewport.getByText("line 1:", { exact: false }).waitFor();
    const previewThumb = previewViewport.locator("..").locator('[data-slot="scroll-area-scrollbar"][data-orientation="vertical"] [data-slot="scroll-area-thumb"]');
    await previewThumb.waitFor({ state: "visible" });
    const previewMetrics = await previewViewport.evaluate((el) => ({
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
    }));
    assert(previewMetrics.scrollHeight > previewMetrics.clientHeight + 100);
    assert(previewMetrics.scrollWidth > previewMetrics.clientWidth + 50);

    await page.getByRole("button", { name: "关闭预览" }).tap();
    await previewViewport.waitFor({ state: "detached" });

    // Scroll back to top, enter sub-dir after scrolling down, and verify scroll resets to 0.
    await viewport.evaluate((el) => {
      el.scrollTop = 0;
    });
    await viewport.getByText("sub-dir", { exact: true }).tap();
    await viewport.getByText("nested-01.txt", { exact: true }).waitFor();
    await viewport.evaluate(async (el) => {
      el.scrollTop = el.scrollHeight;
      for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame);
    });
    await page.getByRole("button", { name: "根目录", exact: true }).tap();
    await viewport.getByText("file-01.txt", { exact: true }).waitFor();
    const resetTop = await viewport.evaluate((el) => el.scrollTop);
    assert.equal(resetTop, 0, `Expected directory navigation to reset scrollTop to 0, got ${resetTop}`);

    console.log("PASS mobile workspace: vertical scrollbar, smooth bounded scrolling, preview scrollbars, directory reset");
  } finally {
    await h.dispose();
  }
}
