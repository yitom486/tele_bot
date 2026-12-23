import { expect, test } from "bun:test";
import { ConnectionManager, selectRoute } from "../webapp/src/lib/connection";
import { icePath, RouteHistory } from "../webapp/src/lib/route-history";
import type { WebRtcTransportLike } from "../webapp/src/lib/webrtc-transport";

test("slow probes expand deadlines, fast networks recover, TURN keeps a longer floor", () => {
  const history = new RouteHistory();
  expect(history.handshakeMs(false)).toBe(12_000);
  for (let i = 0; i < 3; i++) {
    history.recordProbe("entry", 30, 120, false);
    history.record("webrtc", 25);
    history.recordHandshake(350);
  }
  expect(history.probeMs("entry")).toBe(1_200);
  expect(history.probeMs("lan")).toBe(2_500);
  expect(history.heartbeatMs()).toBe(1_500);
  expect(history.handshakeMs(false)).toBe(6_000);
  expect(history.handshakeMs(true)).toBe(12_000);
  history.recordHandshake(null, true);
  history.recordProbe("entry", null, 1_200, true);
  history.record("webrtc", 980);
  expect(history.probeMs("entry")).toBe(5_000);
  expect(history.handshakeMs(false)).toBe(20_000);
  expect(history.heartbeatMs()).toBe(5_000);
  history.recordHandshake(800);
  expect(history.handshakeMs(false)).toBe(12_000);
});

test("auto routing discounts unstable paths without changing measurements or overriding LAN and manual choices", () => {
  const history = new RouteHistory();
  const live = { webrtc: 30, entry: 50, tailscale: null };
  for (const value of [null, null, 30]) history.record("webrtc", value);
  const scores = history.scores(live);
  expect(live.webrtc).toBe(30);
  expect(scores.tailscale).toBeNull();
  expect(selectRoute(scores, "entry", "auto")).toBe("entry");
  expect(selectRoute(scores, "entry", "webrtc")).toBe("webrtc");
  expect(selectRoute({ ...scores, lan: 100 }, "entry", "auto")).toBe("lan");
  for (let i = 0; i < 12; i++) history.record("webrtc", 30);
  expect(history.scores(live)).toEqual(live);
});

test("expired and incomplete measurements are never counted as successful direct connections", () => {
  let now = 0;
  const history = new RouteHistory(() => now);
  for (let i = 0; i < 15; i++) history.recordHandshake(null);
  history.recordHandshake(600).path = icePath({ state: "connected", signalingFailures: 0, remoteType: "relay" });
  history.recordHandshake(500).path = icePath();
  expect(history.summary(false)).toMatchObject({ attempts: 12, direct: 0, relay: 1, unknown: 1, successes: 2 });
  now += 15 * 60_000;
  expect(history.summary(false).attempts).toBe(0);
});

test("a timeout widens the next connection attempt, online recovery starts fresh and pings do not count as handshakes", async () => {
  const deadlines: number[] = [];
  const create = (): WebRtcTransportLike => ({
    async connect(_ice, _id, _auth, _drop, _disconnect, _turn, deadline) {
      deadlines.push(deadline!);
      if (deadlines.length === 1) throw new Error("WebRTC connect timeout");
    },
    diagnostics: async () => ({ state: "connected", signalingFailures: 0, localType: "host", remoteType: "srflx" }),
    ping: async () => 20,
    isOpen: () => true,
    close() {},
    fetchApi: async () => Response.json({}),
    openSocket() { throw new Error("unexpected socket"); },
  });
  const manager = new ConnectionManager(async () => Response.json({ instance: "one" }), create);
  manager.configure({ instance: "one", origins: {}, webrtc: { enabled: true, iceServers: [{ urls: ["stun:example.com"] }] } });
  await manager.probe();
  await manager.resume();
  await manager.keepAlive();
  expect(deadlines).toEqual([12_000, 20_000]);
  expect(manager.rtcHistory()).toMatchObject({ attempts: 2, successes: 1, direct: 1 });
  await manager.resume(true);
  expect(manager.rtcHistory().attempts).toBe(0);
  manager.configure(undefined);
});
