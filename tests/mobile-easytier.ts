import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import { createIntegrationHarness } from "./integration/harness";

// The mesh endpoint is simulated. No VPN, public DNS or host credentials required.
export async function exerciseEasyTier(page: Page, distDir: string) {
  const easytier = "https://mesh.example.com";
  const h = await createIntegrationHarness({ distDir, directOrigins: { easytier } });
  try {
    page.setDefaultTimeout(6000);
    const probe = await (await fetch(h.baseUrl + "/api/route-probe")).json();
    const sessions = await (await h.apiFetch("/api/sessions")).json();
    let reachable = true;
    let meshSockets = 0;
    await page.routeWebSocket(/\/ws(?:\?|$)/, socket => {
      if (new URL(socket.url()).hostname === "mesh.example.com") meshSockets++;
      socket.send(JSON.stringify({ type: "hello", ok: true }));
    });
    await page.route("**/*", route => {
      const url = new URL(route.request().url());
      if (url.origin === h.baseUrl) return route.continue();
      if (url.origin !== easytier) return route.abort();
      const headers = { "Access-Control-Allow-Origin": h.baseUrl };
      if (url.pathname === "/api/sessions") return route.fulfill({ json: sessions, headers });
      if (url.pathname !== "/api/route-probe" || !reachable) return route.abort();
      return route.fulfill({ json: probe, headers });
    });
    await page.goto(h.baseUrl + "/?initData=" + encodeURIComponent(h.signInitData()));
    const network = page.getByRole("button", { name: "网络连接与选路" });
    await network.tap();
    const mesh = page.getByRole("button", { name: /^EasyTier/ });
    await mesh.getByText(/ms/).waitFor();
    await mesh.tap();
    await network.getByText("EasyTier").waitFor();
    assert(meshSockets > 0);
    assert(await page.locator("header").first().evaluate(el => el.scrollWidth <= el.clientWidth));
    const retest = page.getByRole("button", {name: "重新测速"});
    await retest.waitFor();
    reachable = false;
    await retest.tap();
    await mesh.getByText("不可达").waitFor();
    await network.getByText("公网入口").waitFor();
    console.log("PASS mobile EasyTier: verified HTTPS route, socket switch and fallback");
  } finally {
    await h.dispose();
  }
}
