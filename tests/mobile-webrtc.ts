import assert from "node:assert/strict";
import type { Page } from "playwright-core";
import { createIntegrationHarness } from "./integration/harness";

// Use a second local Chrome peer. Acknowledge the handshake only, then
// drop both application heartbeats without closing the data channel.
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
              if (msg.t === "ping" && ++pings === 1) {
                channel.send(JSON.stringify({ t: "pong", id: msg.id, instance }));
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
    await page.route("**/*", route => new URL(route.request().url()).origin === h.baseUrl
      ? route.continue() : route.abort());
    await page.goto(h.baseUrl + "/?initData=" + encodeURIComponent(h.signInitData()));
    await page.getByRole("button", { name: "网络连接与选路" }).tap({ timeout: 6000 });
    const panel = page.getByRole("region", { name: "WebRTC 诊断" });
    await panel.getByText("连续两次心跳超时", { exact: false }).waitFor({ timeout: 12000 });
    assert.match(await panel.innerText(), /近期建连成功\s+1 \/ 1 次/);
    assert.match(await panel.innerText(), /近期心跳通过\s+0 \/ 1 次/);
    assert.match(await panel.innerText(), /当前使用公网入口/);
    assert(await panel.evaluate(el => el.scrollWidth <= el.clientWidth));
    console.log("PASS mobile WebRTC: local Chrome peers, handshake, lost heartbeats and public fallback");
  } finally {
    await h.dispose();
  }
}
