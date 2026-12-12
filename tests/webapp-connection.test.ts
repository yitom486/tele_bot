import { expect, test } from "bun:test";
import { ConnectionManager, selectRoute } from "../webapp/src/lib/connection";

const lan = "https://home.example.com:18443";
const config = { instance: "server1", origins: { lan } };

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
