import { expect, test } from "bun:test";
import { ConnectionManager, selectRoute } from "../webapp/src/lib/connection";
import { icePath, RouteHistory } from "../webapp/src/lib/route-history";
import type { WebRtcTransportLike } from "../webapp/src/lib/webrtc-transport";

const routing = { instance: "one", origins: {}, webrtc: { enabled: true, iceServers: [{ urls: ["stun:example.com"] }] } };

function connectionWith(ping: WebRtcTransportLike["ping"]) {
  let disconnect: (() => void) | undefined;
  const manager = new ConnectionManager(async () => Response.json({ instance: "one" }), () => ({
    async connect(_ice, _id, _auth, _drop, onDisconnect) { disconnect = onDisconnect; },
    ping,
    restartIce: async () => ({ ms: 54, scope: "public" }),
    isOpen: () => true,
    close() {},
    fetchApi: async () => Response.json({}),
    openSocket() { throw new Error("unexpected socket"); },
  }));
  manager.configure(routing);
  return { manager, interrupt: () => disconnect?.() };
}

test("a successful handshake followed by two timeouts is one failed heartbeat and a fallback", async () => {
  let pings = 0;
  const { manager } = connectionWith(async () => {
    pings++;
    throw new Error("WebRTC ping timeout");
  });
  await manager.probe();
  expect(pings).toBe(2);
  expect(manager.snapshot()).toMatchObject({ active: "entry", rtcIssue: "连续两次心跳超时" });
  expect(manager.rtcHistory()).toMatchObject({
    attempts: 1, successes: 1, heartbeat: { checks: 1, passed: 0, recovered: 0 },
  });
});

test("shared heartbeat retries count once, and late results cannot undo ICE recovery", async () => {
  const delayed = Promise.withResolvers<number>();
  let pings = 0;
  const { manager, interrupt } = connectionWith(async () => {
    pings++;
    if (pings === 2 || pings === 5) throw new Error("WebRTC ping timeout");
    return { ms: pings === 4 ? await delayed.promise : 20, scope: "lan" };
  });
  await manager.probe();
  const check = manager.keepAlive();
  expect(manager.keepAlive()).toBe(check);
  expect(await check).toBe(20);
  expect(manager.snapshot().rtcScope).toBe("lan");
  const previous = manager.keepAlive();
  interrupt();
  await Promise.resolve();
  expect(manager.snapshot().lastRtcMs).toBe(54);
  expect(manager.snapshot().rtcScope).toBe("public");
  delayed.resolve(900);
  expect(await previous).toBeNull();
  expect(manager.snapshot().rtcScope).toBe("public");
  expect(manager.snapshot().lastRtcMs).toBe(54);
  expect(manager.rtcHistory().heartbeat).toEqual({ checks: 2, passed: 2, recovered: 1 });
  await manager.resume(true);
  expect(manager.rtcHistory().heartbeat).toEqual({ checks: 1, passed: 1, recovered: 1 });
  expect(manager.rtcHistory().attempts).toBe(0);
});

test("heartbeat samples expire independently from handshakes and never include failed API calls", () => {
  let now = 0;
  const history = new RouteHistory(() => now);
  history.recordHandshake(230);
  history.recordHeartbeat("failed");
  now++;
  for (let i = 0; i < 12; i++) history.recordHeartbeat("passed");
  history.record("webrtc", null);
  now = 15 * 60_000;
  expect(history.summary(false)).toMatchObject({ attempts: 0, heartbeat: { checks: 12, passed: 12, recovered: 0 } });
  now++;
  expect(history.summary(false).heartbeat.checks).toBe(0);
});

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
    ping: async () => ({ ms: 20, scope: "unknown" }),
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
