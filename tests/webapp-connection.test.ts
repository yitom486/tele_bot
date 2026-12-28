import { expect, setSystemTime, test } from "bun:test";
import { ConnectionManager, selectRoute } from "../webapp/src/lib/connection";
import type { SocketLike, WebRtcTransportLike } from "../webapp/src/lib/webrtc-transport";

const lan = "https://home.example.com:18443";
const config = { instance: "server1", origins: { lan } };

test("media reads retry interrupted bodies on a verified route without changing chat or replaying auth errors", async () => {
  const calls: string[] = [];
  const ts = "https://files.example.com";
  const path = "/api/downloads/token?part=0";
  const controller = new AbortController();
  let status = 200;
  const manager = new ConnectionManager(async (url, init) => {
    if (url.endsWith("route-probe")) return Response.json({ instance: config.instance });
    calls.push(url);
    if (url.startsWith(lan)) {
      if (status !== 200) return new Response(null, { status });
      return new Response(new ReadableStream({ start(s) { s.error(new TypeError("connection reset")); } }));
    }
    expect(init?.redirect).toBe("error");
    return new Response("image");
  }, undefined, () => ({ "x-telegram-init-data": "test-only" }));
  manager.configure({ ...config, origins: { lan, tailscale: ts } });
  await manager.probe();
  const result = await manager.readMedia(path, controller.signal);
  expect(await result.blob.text()).toBe("image");
  expect(result.route).toBe("tailscale");
  expect(calls).toEqual([lan + path, ts + path]);
  expect(manager.snapshot().active).toBe("lan");
  await manager.prefer("lan");
  status = 403;
  await expect(manager.readMedia(path, controller.signal)).rejects.toMatchObject({ status: 403, route: "lan" });
  controller.abort();
  await expect(manager.readMedia(path, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(calls).toEqual([lan + path, ts + path, lan + path]);
});

test("cancelling an active media read never starts the next route", async () => {
  const calls: string[] = [];
  const abort = new AbortController();
  const manager = new ConnectionManager(async (url, init) => {
    if (url.endsWith("route-probe")) return Response.json({ instance: config.instance });
    calls.push(url);
    return new Promise((_, reject) => {
      init!.signal!.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
    });
  }, undefined, () => ({}));
  manager.configure(config);
  await manager.probe();
  const pending = manager.readMedia("/api/downloads/token?part=0", abort.signal);
  abort.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(calls).toHaveLength(1);
});

test("native downloads only use verified HTTPS routes that serve this exact signed file", async () => {
  const tail = "https://mobile.example.net";
  const signed = "/dl/" + "a".repeat(48) + "/shot.png";
  const signal = new AbortController().signal;
  const calls: string[] = [];
  let size = "100";
  const manager = new ConnectionManager(async (url, init) => {
    if (url.endsWith("route-probe")) return Response.json({ instance: config.instance });
    expect(init?.method).toBe("HEAD");
    expect(init?.headers).toBeUndefined();
    expect(init?.credentials).toBe("omit");
    expect(init?.redirect).toBe("error");
    calls.push(url);
    return new Response(null, { headers: { "x-download-size": size } });
  });
  manager.configure({ ...config, origins: { tailscale: tail } });
  await manager.prefer("tailscale");
  expect(await manager.nativeDownload(signed, 100, signal)).toEqual({ url: tail + signed, route: "Tailscale" });
  size = "99";
  expect((await manager.nativeDownload(signed, 100, signal)).url).toBe(signed);
  await manager.prefer("entry");
  expect((await manager.nativeDownload(signed, 100, signal)).url).toBe(signed);
  expect(calls).toEqual([tail + signed, tail + signed]);
});

test("automatic routing tolerates jitter, compares relay RTT and falls back when a preferred route fails", () => {
  expect(selectRoute({ entry: 200, lan: 2, tailscale: 45 }, "entry", "auto")).toBe("lan");
  expect(selectRoute({ entry: 40, tailscale: 42 }, "tailscale", "auto")).toBe("tailscale");
  expect(selectRoute({ entry: 40, tailscale: 215 }, "tailscale", "auto")).toBe("entry");
  expect(selectRoute({ entry: 40, lan: null }, "lan", "lan")).toBe("entry");
  expect(selectRoute({ entry: 40, lan: 2 }, "lan", "entry")).toBe("entry");
});

test("probes omit credentials and reject another instance, invalid schemes and stale results", async () => {
  const calls: string[] = [];
  const manager = new ConnectionManager(async (path, init) => {
    calls.push(path);
    expect(init?.credentials).toBe("omit");
    expect(init?.headers).toBeUndefined();
    return Response.json({ instance: path.startsWith(lan) ? "another" : config.instance });
  });
  manager.configure({ ...config, origins: { lan, tailscale: "http://unsafe" } });
  await manager.probe();
  expect(calls).toHaveLength(3);
  expect(manager.snapshot().latency.lan).toBeNull();
  expect(manager.origin()).toBe("");
  const pending = manager.probe();
  manager.configure(undefined);
  await pending;
  expect(manager.snapshot().latency).toEqual({});
});

test("only safe reads retry and late failures cannot downgrade an unrelated endpoint", async () => {
  for (const method of ["GET", "POST", "DELETE", "PATCH", "connect"]) {
    const calls: string[] = [];
    const manager = new ConnectionManager(async (path) => {
      if (path.endsWith("/route-probe")) return Response.json({ instance: config.instance });
      calls.push(path);
      if (path.startsWith(lan)) throw new Error("network lost");
      return Response.json({ ok: true });
    });
    manager.configure(config);
    await manager.prefer("lan");
    expect(manager.origin()).toBe(lan);
    manager.failed("https://other.example.com");
    expect(manager.socketUrl(manager.origin(), "/ws/terminal", new URLSearchParams("x=1"))).toBe("wss://home.example.com:18443/ws/terminal?x=1");
    const path = method === "connect" ? "/api/sessions/id/state?connect=1" : "/api/sessions";
    const request = manager.fetchApi(path, { method: method === "connect" ? "GET" : method });
    if (method === "GET") {
      expect((await request).ok).toBe(true);
      expect(calls).toEqual([lan + path, path]);
    } else {
      await expect(request).rejects.toThrow("network lost");
      expect(calls).toEqual([lan + path]);
    }
    expect(manager.origin()).toBe("");
    await manager.probe();
    expect(manager.origin()).toBe("");
  }
});

test("auth failures are never retried and gateway errors skip replay on writes", async () => {
  const calls: string[] = [];
  const manager = new ConnectionManager(async path => {
    if (path.endsWith("/route-probe")) return Response.json({ instance: config.instance });
    calls.push(path);
    return new Response(null, { status: path.endsWith("/prompt") ? 502 : 401 });
  });
  manager.configure(config);
  await manager.prefer("lan");
  expect((await manager.fetchApi("/api/bootstrap")).status).toBe(401);
  expect((await manager.fetchApi("/api/sessions")).status).toBe(401);
  expect(manager.origin()).toBe(lan);
  expect((await manager.fetchApi("/api/prompt", { method: "POST" })).status).toBe(502);
  expect(manager.origin()).toBe("");
  expect(calls).toEqual(["/api/bootstrap", lan + "/api/sessions", lan + "/api/prompt"]);
});

test("a failed route cannot be restored by an in-flight measurement", async () => {
  const manager = new ConnectionManager(async () => Response.json({ instance: config.instance }));
  manager.configure(config);
  await manager.prefer("lan");
  const oldProbe = manager.probe();
  manager.failed(lan);
  await oldProbe;
  expect(manager.origin()).toBe("");
  expect(manager.snapshot().probing).toBe(false);
  await manager.probe(true);
  expect(manager.origin()).toBe(lan);
});

test("route priority strictly keeps LAN top priority, followed by WebRTC > Tailscale > entry", () => {
  // Even if WebRTC or Tailscale reports lower/equal RTT, LAN always wins in auto mode
  expect(selectRoute({ entry: 400, lan: 18, webrtc: 12, tailscale: 10 }, "webrtc", "auto")).toBe("lan");
  expect(selectRoute({ entry: 400, lan: 3, webrtc: 25, tailscale: 45 }, "entry", "auto")).toBe("lan");

  // Without LAN, WebRTC beats Tailscale (unless Tailscale is much faster) and entry
  expect(selectRoute({ entry: 400, lan: null, webrtc: 28, tailscale: 45 }, "entry", "auto")).toBe("webrtc");
  expect(selectRoute({ entry: 400, lan: null, webrtc: 180, tailscale: 45 }, "entry", "auto")).toBe("tailscale");

  // Hysteresis protects healthy WebRTC against minor Tailscale jitter, and fallback skips unavailable routes
  expect(selectRoute({ entry: 400, lan: null, webrtc: 42, tailscale: 40 }, "webrtc", "auto")).toBe("webrtc");
  expect(selectRoute({ entry: 400, lan: null, webrtc: null, tailscale: 55 }, "webrtc", "auto")).toBe("tailscale");
  expect(selectRoute({ entry: 400, lan: 3, webrtc: null, tailscale: 55 }, "webrtc", "webrtc")).toBe("lan");
});

test("ConnectionManager routes HTTP & sockets over WebRTC, skips write replay, and fails over cleanly", async () => {
  let open = false;
  let connectCount = 0;
  const dropHolder: { fn: (() => void) | null } = { fn: null };
  let missedPongs = 0;
  let nextHttpStatus = 200;
  let throwOnFetch = false;
  const rtcFetchCalls: string[] = [];
  const httpFetchCalls: string[] = [];
  const rtcSocketPaths: string[] = [];

  const mockTransport: WebRtcTransportLike = {
    isOpen: () => open,
    connect: async (_ice, _inst, _headers, onDrop) => {
      connectCount++;
      open = true;
      dropHolder.fn = onDrop;
    },
    ping: async () => {
      if (missedPongs > 0) {
        missedPongs--;
        throw new Error("WebRTC ping timeout");
      }
      return { ms: 22, scope: "lan" };
    },
    fetchApi: async (path, init) => {
      if (path === "/api/route-probe") return Response.json({ instance: "srv-1" });
      rtcFetchCalls.push(`${init?.method ?? "GET"} ${path}`);
      if (throwOnFetch) throw new Error("rtc transport broken");
      return new Response(JSON.stringify({ ok: true, via: "webrtc" }), { status: nextHttpStatus });
    },
    openSocket: (path, params) => {
      rtcSocketPaths.push(`${path}?${params.toString()}`);
      const sock: SocketLike = {
        readyState: 1,
        onopen: null,
        onmessage: null,
        onerror: null,
        onclose: null,
        send: () => {},
        close: () => {},
      };
      return sock;
    },
    close: () => {
      open = false;
    },
  };

  const tsOrigin = "https://host.example.ts.net";
  const manager = new ConnectionManager(
    async (path) => {
      if (path.endsWith("/route-probe")) {
        return Response.json({ instance: "srv-1" });
      }
      httpFetchCalls.push(path);
      return Response.json({ ok: true, via: "http" });
    },
    () => mockTransport,
    () => ({ "x-dev-bypass": "1" }),
  );

  manager.configure({
    instance: "srv-1",
    origins: { lan, tailscale: tsOrigin },
    webrtc: { enabled: true, iceServers: [{ urls: ["stun:stun.example.com:3478"] }] },
  });

  // When LAN is reachable, auto probe chooses LAN and skips opening a WebRTC connection
  await manager.probe();
  expect(manager.snapshot().active).toBe("lan");
  expect(connectCount).toBe(0);

  // If LAN becomes unreachable, probe establishes WebRTC and prefers it over Tailscale
  let lanUp = false;
  const managerNoLan = new ConnectionManager(
    async (path) => {
      if (path.endsWith("/route-probe")) {
        if (path.startsWith(lan) && !lanUp) throw new Error("lan unreachable");
        if (path.startsWith(tsOrigin)) await new Promise((r) => setTimeout(r, 35));
        if (!path.startsWith("http")) await new Promise((r) => setTimeout(r, 60));
        return Response.json({ instance: "srv-1" });
      }
      httpFetchCalls.push(path);
      return Response.json({ ok: true, via: "http" });
    },
    () => mockTransport,
    () => ({ "x-dev-bypass": "1" }),
  );

  managerNoLan.configure({
    instance: "srv-1",
    origins: { lan, tailscale: tsOrigin },
    webrtc: { enabled: true, iceServers: [{ urls: ["stun:stun.example.com:3478"] }] },
  });

  await managerNoLan.probe();
  expect(managerNoLan.snapshot().active).toBe("webrtc");
  expect(managerNoLan.routeKey()).toBe("webrtc");
  expect(connectCount).toBe(1);

  // HTTP & WebSocket traffic go over WebRTC
  const resOk = await managerNoLan.fetchApi("/api/sessions");
  expect(await resOk.json()).toEqual({ ok: true, via: "webrtc" });
  const sock = managerNoLan.openSocket("/ws", new URLSearchParams("a=1"));
  expect(sock.routeKey).toBe("webrtc");
  expect(rtcSocketPaths).toEqual(["/ws?a=1"]);

  // Auth / bootstrap stay same-origin (not sent over WebRTC)
  await managerNoLan.fetchApi("/api/bootstrap");
  expect(httpFetchCalls).toEqual(["/api/bootstrap"]);

  // Compaction may outlive the relay's 30-second request limit. Dispatch it exactly once.
  const compact = "/api/sessions/1/compact";
  await managerNoLan.fetchApi(compact, { method: "POST" });
  expect(httpFetchCalls.pop()).toBe(compact);
  expect(rtcFetchCalls).not.toContain("POST " + compact);
  expect(managerNoLan.snapshot().active).toBe("webrtc");

  const partPath = "/api/downloads/token?part=0";
  const signal = new AbortController().signal;
  const first = await managerNoLan.readMedia(partPath, signal);
  expect(first.attempts).toEqual(["webrtc"]);
  expect(rtcFetchCalls.at(-1)).toBe("GET " + partPath);
  nextHttpStatus = 502;
  const rerouted = await managerNoLan.readMedia(partPath, signal);
  expect(rerouted.attempts).toEqual(["webrtc", "tailscale"]);
  expect(httpFetchCalls.pop()).toBe(tsOrigin + partPath);
  expect(managerNoLan.snapshot().active).toBe("webrtc");
  expect((await managerNoLan.readMedia(partPath, signal)).route).toBe("tailscale");
  expect(httpFetchCalls.pop()).toBe(tsOrigin + partPath);

  // A broken upload should cool down only the file path, never replay the write or drop a healthy chat.
  const upload = "/api/sessions/1/uploads/digest/123/part";
  const beforeFailure = httpFetchCalls.length;
  expect((await managerNoLan.fetchApi(upload, { method: "POST" })).status).toBe(502);
  expect(httpFetchCalls.length).toBe(beforeFailure);
  expect(managerNoLan.routeKey()).toBe("webrtc");
  expect(open).toBe(true);
  expect(managerNoLan.uploadRoute(true)).toBe("Tailscale");
  await managerNoLan.fetchApi(upload.replace("part", "begin"), { method: "POST" });
  expect(httpFetchCalls.pop()).toBe(tsOrigin + upload.replace("part", "begin"));

  // Write failure (502) does NOT replay on fallback HTTP and degrades cleanly to Tailscale
  nextHttpStatus = 502;
  const postRes = await managerNoLan.fetchApi("/api/sessions/1/prompt", { method: "POST" });
  expect(postRes.status).toBe(502);
  expect(managerNoLan.snapshot().active).toBe("tailscale");
  expect(managerNoLan.routeKey()).toBe(tsOrigin);

  // Manual re-probe recovers WebRTC, then in auto mode safe GET error replays once on Tailscale fallback
  nextHttpStatus = 200;
  await managerNoLan.prefer("webrtc");
  await managerNoLan.prefer("auto");
  expect(managerNoLan.snapshot().active).toBe("webrtc");
  throwOnFetch = true;
  const getFallback = await managerNoLan.fetchApi("/api/sessions");
  expect(await getFallback.json()).toEqual({ ok: true, via: "http" });
  expect(httpFetchCalls).toContain(`${tsOrigin}/api/sessions`);
  expect(managerNoLan.snapshot().active).toBe("tailscale");

  // Unexpected onDrop notifies fallback cleanly when on WebRTC
  throwOnFetch = false;
  await managerNoLan.prefer("webrtc");
  await managerNoLan.prefer("auto");
  expect(managerNoLan.snapshot().active).toBe("webrtc");
  dropHolder.fn?.();
  expect(managerNoLan.snapshot().active).toBe("tailscale");

  const retryAt = managerNoLan.snapshot().rtcRetryAt;
  expect(retryAt).toBeGreaterThan(Date.now());
  expect(retryAt).toBeLessThanOrEqual(Date.now() + 2_000);
  const beforeResume = connectCount;
  await managerNoLan.probe();
  expect(connectCount).toBe(beforeResume);
  await managerNoLan.resume();
  expect(connectCount).toBe(beforeResume + 1);
  expect(managerNoLan.snapshot().rtcRetryAt).toBeUndefined();
  const verifyRecovered = async () => {
    expect(managerNoLan.snapshot().active).toBe("tailscale");
    const at = managerNoLan.snapshot().rtcVerifyAt!;
    expect(at).toBeGreaterThan(Date.now());
    setSystemTime(at + 1);
    try {
      await managerNoLan.resume();
    } finally {
      setSystemTime();
    }
    expect(managerNoLan.snapshot().rtcVerifyAt).toBeUndefined();
    expect(managerNoLan.snapshot().active).toBe("webrtc");
  };
  await verifyRecovered();

  missedPongs = 1;
  const pulse = managerNoLan.keepAlive();
  expect(managerNoLan.keepAlive()).toBe(pulse);
  expect(await pulse).toBe(22);
  expect(managerNoLan.snapshot().active).toBe("webrtc");
  expect(managerNoLan.snapshot().confirmingTimeout).toBe(false);
  expect(managerNoLan.snapshot().lastPongAt).toBeDefined();
  missedPongs = 2;
  expect(await managerNoLan.keepAlive()).toBeNull();
  expect(managerNoLan.snapshot().active).toBe("tailscale");
  expect(managerNoLan.snapshot().rtcIssue).toBe("连续两次心跳超时");
  setSystemTime(managerNoLan.snapshot().rtcRetryAt! + 1);
  try {
    await managerNoLan.probe();
    await verifyRecovered();
  } finally {
    setSystemTime();
  }

  // When LAN recovers later, auto probe switches straight back to LAN and closes idle WebRTC
  lanUp = true;
  await managerNoLan.prefer("auto");
  expect(managerNoLan.snapshot().active).toBe("lan");
  expect(open).toBe(false);
});

test("only a timed-out upload cools its direct route, user cancellation keeps it", async () => {
  const manager = new ConnectionManager(async (path, init) => {
    if (path.endsWith("/route-probe")) return Response.json({ instance: config.instance });
    throw init?.signal?.reason;
  });
  manager.configure(config);
  await manager.prefer("lan");
  const request = (name: string) => manager.fetchApi("/api/sessions/s/uploads/d/1/part", {
    method: "POST", signal: AbortSignal.abort(new DOMException("stopped", name)),
  });
  await expect(request("AbortError")).rejects.toThrow();
  expect(manager.uploadOrigin()).toBe(lan);
  await expect(request("TimeoutError")).rejects.toThrow();
  expect(manager.uploadOrigin()).toBe("");
  expect(manager.origin()).toBe(lan);
});

test("EasyTier competes with Tailscale while respecting LAN priority and WebRTC hysteresis", () => {
  const routes = { entry: 350, webrtc: 45, tailscale: 30, easytier: 12 };
  expect(selectRoute(routes, "entry", "auto")).toBe("easytier");
  expect(selectRoute({ ...routes, lan: 50 }, "entry", "auto")).toBe("lan");
  expect(selectRoute({ ...routes, webrtc: 20 }, "webrtc", "auto")).toBe("webrtc");
  expect(selectRoute({ ...routes, tailscale: 5 }, "entry", "auto")).toBe("tailscale");
  expect(selectRoute({ ...routes, easytier: null }, "easytier", "easytier")).toBe("entry");
});

test("EasyTier is opt-in, probes the same instance and never replays a failed write", async () => {
  const easytier = "https://mesh.example.com";
  const calls: string[] = [];
  let instance = "wrong";
  const manager = new ConnectionManager(async (url, init) => {
    if (url.endsWith("route-probe")) {
      expect(init?.headers).toBeUndefined();
      return Response.json({ instance: url.startsWith(easytier) ? instance : config.instance });
    }
    calls.push(url);
    if (init?.method === "POST") return new Response(null, {status: 503});
    if (init?.method === "HEAD") return new Response(null, {headers: {"x-download-size": "3"}});
    return new Response("abc");
  }, undefined, () => ({}));
  manager.configure({ ...config, origins: {} });
  expect(manager.snapshot().latency).not.toHaveProperty("easytier");
  manager.configure({ ...config, origins: { easytier } });
  await manager.prefer("easytier");
  expect(manager.snapshot().latency.easytier).toBeNull();
  expect(manager.origin()).toBe("");
  instance = config.instance;
  await manager.probe(true);
  expect(manager.origin()).toBe(easytier);
  expect(manager.uploadRoute(false)).toBe("EasyTier");
  expect(manager.uploadRoute(true)).toBe("EasyTier");
  expect(manager.socketUrl(manager.origin(), "/ws", new URLSearchParams())).toBe("wss://mesh.example.com/ws");
  const signal = new AbortController().signal;
  expect((await manager.readMedia("/api/downloads/example?part=1", signal)).route).toBe("easytier");
  const path = "/dl/" + "b".repeat(48) + "/a.txt";
  expect(await manager.nativeDownload(path, 3, signal)).toEqual({url: easytier + path, route: "EasyTier"});
  calls.length = 0;
  expect((await manager.fetchApi("/api/prompt", {method:"POST"})).status).toBe(503);
  expect(calls).toEqual([easytier + "/api/prompt"]);
  expect(manager.origin()).toBe("");
  await manager.probe();
  expect(manager.origin()).toBe("");
  await manager.probe(true);
  expect(manager.origin()).toBe(easytier);
  manager.configure({ ...config, origins: {} });
  expect(manager.origin()).toBe("");
  expect(manager.snapshot().latency).not.toHaveProperty("easytier");
});
