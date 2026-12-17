import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import { createIntegrationHarness } from "./integration/harness";

export async function exerciseLoginRenewal(page: Page, distDir: string) {
  const h = await createIntegrationHarness({ distDir });
  const start = Date.now();
  let calls = 0;
  let refresh = "";
  let sawRefresh = false;
  page.setDefaultTimeout(8000);
  await page.clock.setFixedTime(new Date(start));
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== h.baseUrl) return route.abort();
    if (url.pathname !== "/api/auth/renew") return route.continue();
    calls++;
    if (calls === 1) {
      const response = await route.fetch();
      refresh = (await response.json()).refresh;
      return route.fulfill({ response });
    }
    sawRefresh = !!refresh && route.request().headers()["x-telegram-refresh"] === refresh;
    return route.fulfill({ status: 401, json: { error: "initData expired" } });
  });
  try {
    await h.sendTelegramMessage(h.ownerId, `/new antigravity-cli ${h.wsA}`);
    const [session] = h.container.repo.listSessions({ chatId: h.ownerId });
    const initial = page.waitForResponse("**/api/auth/renew");
    await page.goto(`${h.baseUrl}/?session=${session.id}&initData=${encodeURIComponent(h.signInitData())}`);
    await (await initial).finished();
    const composer = page.getByRole("textbox", { name: "Message input" });
    await composer.fill("保留这段草稿");
    assert(refresh);
    assert.equal(await page.evaluate((secret) =>
      JSON.stringify([localStorage, sessionStorage]).includes(secret), refresh), false);
    await page.clock.setFixedTime(new Date(start + 4 * 86_400_000));
    await page.evaluate(() => {
      window.dispatchEvent(new Event("pageshow"));
      window.dispatchEvent(new Event("online"));
    });
    await page.getByRole("alert").filter({ hasText: "登录已过期" }).first().waitFor();
    assert.equal(calls, 2);
    assert(sawRefresh);
    assert.equal(await composer.inputValue(), "保留这段草稿");
    assert.equal(await page.getByText("initData expired").count(), 0);
    console.log("PASS mobile login: resume, shared renewal, expiry guidance and draft preservation");
  } finally {
    await h.dispose();
  }
}
