import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import { createIntegrationHarness } from "./integration/harness";

// Acknowledge the handshake and one LAN heartbeat, then drop the next
// check and its confirmation without closing the data channel.
export async function exerciseRtcFallback(page: Page, distDir: string) {
  const h = await createIntegrationHarness({
    distDir, webrtc: true,
    webrtcRelay: {
      isReady: () => true,
      getClientIceServers: () => [{ urls: ["stun:127.0.0.1:9"] }],
      async createAnswer({ sdp, instance }) {
        const answer = await page.evaluate(async ({ sdp, instance }) => {
          const peer = new RTCPeerConnection();
          let pings = 0;
          peer.ondatachannel = ({ channel }) => {
            if (channel.protocol) return;
            channel.onmessage = ({ data }) => {
              const msg = JSON.parse(data);
              if (msg.t === "ping" && ++pings <= 2) {
                channel.send(JSON.stringify({ t: "pong", id: msg.id, instance, scope: "lan" }));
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
        }, { sdp, instance });
        return { pcId: "local-test", type: "answer", sdp: answer, complete: true };
      },
      addCandidate: async () => ({ ok: true }),
      readCandidates: async () => ({ candidates: [], complete: true }),
    },
  });
  try {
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
    console.log("PASS mobile WebRTC: fullscreen toggle, collapsed diagnostics, fallback and panel close");
  } finally {
    await h.dispose();
  }
}
