import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import { createIntegrationHarness } from "./integration/harness";

// Acknowledge the handshake and one LAN heartbeat, then drop the next
// check and its confirmation without closing the data channel.
export async function exerciseRtcFallback(page: Page, distDir: string) {
  let offers = 0;
  const h = await createIntegrationHarness({
    distDir, webrtc: true,
    webrtcRelay: {
      isReady: () => true,
      getClientIceServers: () => [{ urls: ["stun:127.0.0.1:9"] }],
      async createAnswer({ sdp, instance }) {
        const answer = await page.evaluate(async ({ sdp, instance, first }) => {
          const peer = new RTCPeerConnection();
          let pings = 0;
          peer.ondatachannel = ({ channel }) => {
            if (channel.protocol) return;
            if (!first) window.addEventListener("test:drop-direct", () => channel.close(), { once: true });
            channel.onmessage = ({ data }) => {
              const msg = JSON.parse(data);
              if (msg.t === "ping" && (!first || ++pings <= 2)) {
                channel.send(JSON.stringify({ t: "pong", id: msg.id, instance, scope: "lan" }));
              }
              if (msg.t === "http_req" && msg.method === "GET" && msg.path === "/api/route-probe" &&
                  Object.keys(msg.headers).length === 0) {
                channel.send(JSON.stringify({ t: "http_res_head", id: msg.id, status: 200, headers: {} }));
                channel.send(JSON.stringify({
                  t: "http_res_chunk", id: msg.id, b64: btoa(JSON.stringify({ instance })), done: true,
                }));
              }
              if (msg.t === "ws_open") {
                channel.send(JSON.stringify({ t: "ws_opened", id: msg.id }));
                channel.send(JSON.stringify({ t: "ws_msg", id: msg.id, data: JSON.stringify({ type: "hello", ok: true }) }));
              }
            };
            channel.onclose = () => peer.close();
          };
          await peer.setRemoteDescription({ type: "offer", sdp });
          const gathered = new Promise<void>(resolve => {
            peer.onicecandidate = event => { if (!event.candidate) resolve(); };
          });
          await peer.setLocalDescription(await peer.createAnswer());
          await Promise.race([gathered, new Promise(resolve => setTimeout(resolve, 1000))]);
          return peer.localDescription!.sdp;
        }, { sdp, instance, first: ++offers === 1 });
        return { pcId: "local-test", type: "answer", sdp: answer, complete: true };
      },
      addCandidate: async () => ({ ok: true }),
      readCandidates: async () => ({ candidates: [], complete: true }),
    },
  });
  try {
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: h.baseUrl });
    await page.addInitScript(() => {
      let changed = () => {};
      Object.assign(window, { Telegram: { WebApp: {
        platform: "android",
        isFullscreen: false,
        onEvent(name: string, fn: () => void) {
          if (name === "fullscreenChanged") changed = fn;
        },
        requestFullscreen() { this.isFullscreen = true; changed(); },
        exitFullscreen() { this.isFullscreen = false; changed(); },
        close() { document.body.dataset.hostClosed = "true"; },
      } } });
    });
    await page.route("**/*", route => new URL(route.request().url()).origin === h.baseUrl
      ? route.continue() : route.abort());
    await page.goto(h.baseUrl + "/?initData=" + encodeURIComponent(h.signInitData()));
    const network = page.getByRole("button", { name: "网络连接与选路" });
    await network.waitFor({ timeout: 6000 });
    const header = page.locator("header").filter({ has: network });
    assert.equal(await header.getByRole("button", { name: /收起为小窗|关闭工作台/ }).count(), 0);
    await header.getByRole("button", { name: "最大化全屏" }).tap({ timeout: 3000 });
    await header.getByRole("button", { name: "还原窗口" }).tap({ timeout: 3000 });
    await network.tap();
    const panel = page.getByRole("region", { name: "WebRTC 诊断" });
    assert.equal(await page.getByRole("button", {name: /^EasyTier/}).count(), 0);
    const expand = panel.getByRole("button", { name: "展开详情" });
    const collapse = panel.getByRole("button", { name: "收起详情" });
    const close = page.getByRole("button", { name: "关闭网络面板" });
    await expand.waitFor({ timeout: 3000 });
    assert.equal(await expand.getAttribute("aria-expanded"), "false");
    assert(await panel.getByText("最近心跳").isHidden());
    await panel.getByText("局域网直连").waitFor({ timeout: 6000 });
    await page.getByRole("button", { name: /^WebRTC\s/ }).tap();
    await network.getByText("局域网").waitFor({ timeout: 4000 });
    assert(await header.evaluate(el => el.scrollWidth <= el.clientWidth));
    await panel.getByText("连续两次心跳超时", { exact: false }).waitFor({ timeout: 12000 });
    await network.getByText("公网入口").waitFor({ timeout: 4000 });
    assert.match(await panel.innerText(), /当前使用公网入口/);
    // A mobile WebView can report offline even while the entry socket is live.
    await page.evaluate(() => { Object.defineProperty(navigator, "onLine", { value: false, configurable: true }); });
    const retry = page.waitForRequest("**/api/rtc/offer", { timeout: 6500 });
    await expand.tap();
    assert.equal(await collapse.getAttribute("aria-expanded"), "true");
    assert.match(await panel.innerText(), /近期建连成功\s+1 \/ 1 次/);
    assert.match(await panel.innerText(), /近期心跳通过\s+1 \/ 2 次/);
    assert(await panel.evaluate(el => el.scrollWidth <= el.clientWidth));
    await collapse.tap();
    await panel.getByText("最近心跳").waitFor({ state: "hidden" });
    await expand.tap();
    await close.tap();
    await panel.waitFor({ state: "hidden" });
    assert.equal(await page.locator("body").getAttribute("data-host-closed"), null);
    await network.tap();
    await expand.waitFor();
    assert.equal(await expand.getAttribute("aria-expanded"), "false");
    await retry;
    await network.getByText("局域网").waitFor({ timeout: 4500 });
    await expand.tap();
    await panel.getByRole("button", { name: "复制诊断" }).tap();
    await panel.getByText("已复制", { exact: true }).waitFor({ timeout: 3000 });
    const report = await page.evaluate(() => navigator.clipboard.readText());
    assert.match(report, /信令应答 · HTTP 200/);
    assert.match(report, /网关测速/);
    assert.match(report, /心跳超时 · 第2次/);
    assert.match(report, /安排重试/);
    assert.match(report, /浏览器报离线，聊天在线，重试/);
    assert.doesNotMatch(report, /local-test|candidate:|initData|127\.0\.0\.1|https?:/i);
    assert(await panel.evaluate(el => el.scrollWidth <= el.clientWidth));
    await collapse.tap();
    // Keep HTTPS usable but slower. A new peer must not take over the
    // working entry socket on the strength of its first successful probe.
    await page.route(h.baseUrl + "/api/route-probe", async route => {
      await Bun.sleep(150);
      await route.continue();
    });
    await page.getByRole("button", { name: /^自动优选/ }).tap();
    await page.getByRole("button", { name: "重新测速" }).and(page.locator(":enabled")).waitFor();
    await network.getByText("局域网").waitFor({ timeout: 4000 });
    await page.evaluate(() => window.dispatchEvent(new Event("test:drop-direct")));
    await network.getByText("公网入口").waitFor({ timeout: 4000 });
    await panel.getByText(/复测期间继续使用公网入口/).waitFor({ timeout: 8500 });
    assert(await network.getByText("公网入口").isVisible());
    // The verification timer expires in the background while the Android
    // WebView still reports offline. A live entry socket makes a retry safe.
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await expand.tap();
    await panel.getByText(/页面在后台，推迟重试/).waitFor({ timeout: 4500 });
    await page.evaluate(() => {
      Reflect.deleteProperty(document, "visibilityState");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await network.getByText("局域网").waitFor({ timeout: 6000 });
    assert.equal(offers, 3);
    await panel.getByText(/WebRTC 稳定性复测通过/).waitFor({ timeout: 3000 });
    console.log("PASS mobile WebRTC: automatic fallback holds until a second check on the same peer");
    console.log("PASS mobile WebRTC: fullscreen toggle, collapsed diagnostics, fallback and panel close");
  } finally {
    await h.dispose();
  }
}
