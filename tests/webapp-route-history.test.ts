import { expect, setSystemTime, test } from "bun:test";
import { ConnectionManager, selectRoute } from "../webapp/src/lib/connection";
import { RtcJournal } from "../webapp/src/lib/rtc-journal";
import { icePath, RouteHistory } from "../webapp/src/lib/route-history";
import type { WebRtcTransportLike } from "../webapp/src/lib/webrtc-transport";

const routing = { instance: "one", origins: {}, webrtc: { enabled: true, iceServers: [{ urls: ["stun:example.com"] }] } };

function connectionWith(
  ping: WebRtcTransportLike["ping"],
  fetchApi: WebRtcTransportLike["fetchApi"] = async () => Response.json({ instance: "one" }),
) {
  let disconnect: (() => void) | undefined;
  const manager = new ConnectionManager(async () => Response.json({ instance: "one" }), () => ({
    async connect(_ice, _id, _auth, _drop, onDisconnect) { disconnect = onDisconnect; },
    ping,
    restartIce: async () => ({ ms: 54, scope: "public" }),
    isOpen: () => true,
    close() {},
    fetchApi,
    openSocket() { throw new Error("unexpected socket"); },
  }));
  manager.configure(routing);
  return { manager, interrupt: () => disconnect?.() };
}

test("diagnostics retain only 64 recent events, drop extra fields and expire after 15 minutes", () => {
  let now = 0;
  const journal = new RtcJournal(() => now);
  const extra = { ms: 11.4, status: 200, sdp: "secret", pcId: "sensitive" };
  for (let n = 0; n < 70; n++) journal.record("offer", extra);
  const entries = journal.entries();
  expect(entries).toHaveLength(64);
  expect(entries[0]).toEqual({ at: 0, kind: "offer", ms: 11, status: 200 });
  now = 15 * 60_000;
  expect(journal.entries()).toEqual([]);
});

test("WebRTC measures the warmed gateway request and keeps later heartbeats separate", async () => {
  const calls: [string, RequestInit | undefined][] = [];
  let ms = 8000;
  const { manager } = connectionWith(async () => ({ ms, scope: "lan" }), async (path, init) => {
    calls.push([path, init]);
    return Response.json({ instance: "one" });
  });
  await manager.probe();
  expect(calls).toHaveLength(2);
  for (const [path, init] of calls) {
    expect(path).toBe("/api/route-probe");
    expect(init).toMatchObject({ credentials: "omit", cache: "no-store", redirect: "error" });
  }
  const measured = manager.snapshot().latency.webrtc;
  expect(measured).toBeLessThan(1000);
  ms = 9000;
  await manager.keepAlive();
  expect(manager.snapshot().lastRtcMs).toBe(9000);
  expect(manager.snapshot().latency.webrtc).toBe(measured);
  expect(calls).toHaveLength(2);
});

test("one failed probe cannot tear down a responsive channel, but errors are not retried indefinitely", async () => {
  let count = 0;
  let failing = false;
  const { manager } = connectionWith(async () => ({ ms: 8, scope: "lan" }), async () => {
    if (++count === 3 || failing) throw new Error("probe transport error");
    return Response.json({ instance: "one" });
  });
  await manager.prefer("webrtc");
  await manager.probe();
  expect(count).toBe(5);
  expect(manager.snapshot().active).toBe("webrtc");
  expect(manager.rtcHistory().attempts).toBe(1);
  failing = true;
  await manager.probe();
  expect(count).toBe(7);
  expect(manager.snapshot().active).toBe("entry");
});

test("probe confirmation never retries an authorization error", async () => {
  let calls = 0;
  const { manager } = connectionWith(async () => ({ ms: 8, scope: "lan" }), async () => {
    calls++;
    return new Response(null, { status: 403 });
  });
  await manager.prefer("webrtc");
  expect(calls).toBe(1);
  expect(manager.snapshot().active).toBe("entry");
});

test("a healthy pong cannot mask a gateway mismatch on the second WebRTC request", async () => {
  let count = 0;
  const { manager } = connectionWith(async () => ({ ms: 10, scope: "lan" }), async () =>
    Response.json({ instance: ++count === 1 ? "one" : "wrong" }));
  await manager.probe();
  expect(count).toBe(2);
  expect(manager.snapshot()).toMatchObject({
    active: "entry", latency: { webrtc: null }, rtcIssue: "WebRTC 网关测速失败",
  });
  expect(manager.rtcHistory().heartbeat).toMatchObject({ checks: 1, passed: 1 });
});

test("a late WebRTC warmup cannot start another request or displace a new network sample", async () => {
  const started = Promise.withResolvers<void>();
  const delayed = Promise.withResolvers<Response>();
  let count = 0;
  const { manager } = connectionWith(async () => ({ ms: 10, scope: "lan" }), async () => {
    if (++count === 1) {
      started.resolve();
      return delayed.promise;
    }
    return Response.json({ instance: "one" });
  });
  const first = manager.probe();
  await started.promise;
  await manager.resume(true);
  const current = manager.snapshot();
  expect(current.latency.webrtc).toBeNumber();
  delayed.resolve(Response.json({ instance: "one" }));
  await first;
  expect(count).toBe(3);
  expect(manager.snapshot()).toBe(current);
});

test("a successful handshake followed by two timeouts is one failed heartbeat and a fallback", async () => {
  let pings = 0;
  const { manager } = connectionWith(async () => {
    pings++;
    throw new Error("WebRTC ping timeout");
  });
  await manager.probe();
  expect(pings).toBe(2);
  const events = manager.rtcLog.entries().map(e => e.kind);
  expect(events).toEqual(["start", "connected", "heartbeatTimeout", "heartbeatTimeout", "closed", "retry"]);
  expect(manager.snapshot()).toMatchObject({ active: "entry", rtcIssue: "连续两次心跳超时" });
  expect(manager.rtcHistory()).toMatchObject({
    attempts: 1, successes: 1, heartbeat: { checks: 1, passed: 0, recovered: 0 },
  });
  manager.configure(undefined);
  expect(manager.rtcLog.entries()).toHaveLength(0);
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
    history.recordProbe("webrtc", 980, 1900, false);
    history.recordHeartbeat("passed", 25);
    history.recordHandshake(350);
  }
  expect(history.probeMs("entry")).toBe(1_200);
  expect(history.probeMs("lan")).toBe(2_500);
  expect(history.heartbeatMs()).toBe(1_500);
  expect(history.probeMs("webrtc")).toBe(5_000);
  expect(history.handshakeMs(false)).toBe(6_000);
  expect(history.handshakeMs(true)).toBe(12_000);
  history.recordHandshake(null, true);
  history.recordProbe("entry", null, 1_200, true);
  history.recordHeartbeat("passed", 980);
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
    fetchApi: async () => Response.json({ instance: "one" }),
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

function mobileRoutes() {
  let interrupt: (() => void) | undefined;
  const restart = Promise.withResolvers<{ ms: number; scope: "public" }>();
  const sent: string[] = [];
  let entryUp = true;
  let open = true;
  let pings = 0;
  let timeouts = 0;
  const manager = new ConnectionManager(async (path, init) => {
    sent.push("entry " + path);
    if (path.endsWith("route-probe")) {
      expect(init?.credentials).toBe("omit");
      expect(init?.redirect).toBe("error");
      if (!entryUp) throw new TypeError("offline");
      await Bun.sleep(15);
    }
    return Response.json({ instance: "one" });
  }, () => ({
    async connect(_ice, _id, _auth, _drop, onDisconnect) { interrupt = onDisconnect; },
    async ping() {
      pings++;
      if (timeouts > 0) {
        timeouts--;
        throw new Error("WebRTC ping timeout");
      }
      return { ms: 8, scope: "public" };
    },
    restartIce: () => restart.promise,
    isOpen: () => open,
    close() {},
    async fetchApi(path) {
      sent.push("rtc " + path);
      return Response.json({ instance: "one" });
    },
    openSocket() { throw new Error("unexpected socket"); },
  }));
  manager.configure(routing);
  return {
    manager, sent, restart, interrupt: () => interrupt?.(), pings: () => pings,
    closing: () => { open = false; },
    loseEntry: () => { entryUp = false; }, missPing: () => { timeouts++; },
  };
}

test("automatic recovery keeps writes on the fallback until a later WebRTC check passes", async () => {
  const { manager, sent, pings } = mobileRoutes();
  await manager.probe();
  expect(manager.routeKey()).toBe("webrtc");
  manager.failed("webrtc");
  await manager.resume();
  expect(manager.routeKey()).toBe("");
  const verify = manager.snapshot().rtcVerifyAt!;
  expect(verify).toBeGreaterThan(Date.now());
  await manager.fetchApi("/api/prompt", { method: "POST" });
  expect(sent.filter(s => s.endsWith("/prompt"))).toEqual(["entry /api/prompt"]);
  await manager.resume();
  expect(manager.routeKey()).toBe("");
  expect(manager.snapshot().rtcVerifyAt).toBe(verify);
  const before = pings();
  setSystemTime(verify + 1);
  try {
    await manager.probe(true);
    expect(pings()).toBe(before + 1);
    expect(manager.routeKey()).toBe("webrtc");
    expect(manager.snapshot().rtcVerifyAt).toBeUndefined();
    expect(manager.rtcHistory().attempts).toBe(2);
    manager.failed("webrtc");
    expect(manager.snapshot().rtcRetryAt).toBeGreaterThan(Date.now() + 3000);
  } finally {
    setSystemTime();
  }
});

test("a second drop during observation backs off, network changes reset it and no fallback means no delay", async () => {
  const { manager, loseEntry } = mobileRoutes();
  await manager.probe();
  manager.failed("webrtc");
  await manager.resume();
  manager.failed("webrtc");
  expect(manager.snapshot().rtcVerifyAt).toBeUndefined();
  expect(manager.snapshot().rtcRetryAt).toBeGreaterThan(Date.now() + 3000);
  await manager.resume();
  expect(manager.rtcHistory().attempts).toBe(2);
  await manager.resume(true);
  expect(manager.routeKey()).toBe("webrtc");
  manager.failed("webrtc");
  loseEntry();
  await manager.resume();
  expect(manager.routeKey()).toBe("webrtc");
  expect(manager.snapshot().rtcVerifyAt).toBeUndefined();
});

test("ICE restart moves new traffic off the interrupted channel before negotiation finishes", async () => {
  const { manager, interrupt, restart, sent } = mobileRoutes();
  await manager.probe();
  expect(manager.routeKey()).toBe("webrtc");
  interrupt();
  expect(manager.snapshot()).toMatchObject({ active: "entry", recoveringIce: true });
  await manager.fetchApi("/api/prompt", { method: "POST" });
  expect(sent.filter(s => s.endsWith("/prompt"))).toEqual(["entry /api/prompt"]);
  manager.configure(undefined);
  restart.resolve({ ms: 5, scope: "public" });
  await Promise.resolve();
  expect(manager.snapshot().rtcVerifyAt).toBeUndefined();
  expect(manager.routeKey()).toBe("");
});

test("one shared timeout warms the public route once without changing scores or chat", async () => {
  const { manager, sent, missPing } = mobileRoutes();
  await manager.probe();
  sent.length = 0;
  const latency = manager.snapshot().latency;
  missPing();
  await Promise.all([manager.keepAlive(), manager.keepAlive()]);
  expect(sent).toEqual(["entry /api/route-probe"]);
  expect(manager.snapshot().latency).toBe(latency);
  expect(manager.routeKey()).toBe("webrtc");
});

test("a closing peer cannot transfer its observation deadline to another peer before onclose fires", async () => {
  const { manager, closing } = mobileRoutes();
  await manager.probe();
  manager.failed("webrtc");
  await manager.resume();
  closing();
  setSystemTime(manager.snapshot().rtcVerifyAt! + 1);
  try {
    await manager.probe(true);
    expect(manager.routeKey()).toBe("");
    expect(manager.snapshot().rtcVerifyAt).toBeUndefined();
    expect(manager.snapshot().rtcRetryAt).toBeGreaterThan(Date.now());
    expect(manager.rtcHistory().attempts).toBe(2);
  } finally {
    setSystemTime();
  }
});

test("flapping increases observation windows but sustained recovery resets the next retry", async () => {
  const { manager } = mobileRoutes();
  await manager.probe();
  let now = Date.now();
  try {
    for (const delay of [1500, 4000, 8000, 8000]) {
      setSystemTime(now);
      manager.failed("webrtc");
      now = manager.snapshot().rtcRetryAt! + 1;
      setSystemTime(now);
      await manager.probe();
      expect(manager.snapshot().rtcVerifyAt).toBe(now + delay);
      expect(manager.routeKey()).toBe("");
    }
    now = manager.snapshot().rtcVerifyAt! + 1;
    setSystemTime(now);
    await manager.resume();
    expect(manager.routeKey()).toBe("webrtc");
    setSystemTime(now + 31_000);
    manager.failed("webrtc");
    expect(manager.snapshot().rtcRetryAt).toBe(now + 33_000);
  } finally {
    setSystemTime();
  }
});

test("explicit WebRTC selection during observation checks the peer without another handshake", async () => {
  const { manager, pings } = mobileRoutes();
  await manager.probe();
  manager.failed("webrtc");
  await manager.resume();
  expect(manager.snapshot().rtcVerifyAt).toBeNumber();
  const before = pings();
  await manager.prefer("webrtc");
  expect(manager.routeKey()).toBe("webrtc");
  expect(pings()).toBe(before + 1);
  expect(manager.rtcHistory().attempts).toBe(2);
  expect(manager.snapshot().rtcVerifyAt).toBeUndefined();
});
