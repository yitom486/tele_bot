import { expect, spyOn, test } from "bun:test";
import { WebRtcRelayAdapter } from "../src/adapters/webrtc-relay.adapter";
import { type AppConfig, WebAppConfigSchema } from "../src/config/schema";
import { createIntegrationHarness } from "./integration/harness";

const publicUrl = "https://agent.example.com";
const directOrigins = { lan: "https://home.example.com:18443", tailscale: "https://host.example.ts.net", easytier: "https://mesh.example.com" };

test("direct origins require explicit HTTPS origins and production auth", () => {
  for (const lan of ["http://lan", "https://user@lan", "https://lan/path", "https://lan?secret", "https://lan/#x", publicUrl]) {
    expect(WebAppConfigSchema.safeParse({ publicUrl, directOrigins: { lan } }).success).toBe(false);
  }
  for (const easytier of ["http://mesh", "https://mesh/text", directOrigins.tailscale, publicUrl]) {
    expect(WebAppConfigSchema.safeParse({ publicUrl, directOrigins: { ...directOrigins, easytier } }).success).toBe(false);
  }
  expect(WebAppConfigSchema.safeParse({ publicUrl, directOrigins: { easytier: directOrigins.easytier }, devBypassPrincipalId: "dev" }).success).toBe(false);
  expect(WebAppConfigSchema.safeParse({ directOrigins }).success).toBe(false);
  expect(WebAppConfigSchema.safeParse({ publicUrl, directOrigins, devBypassUserId: 1 }).success).toBe(false);
  expect(WebAppConfigSchema.parse({ publicUrl, directOrigins }).directOrigins).toEqual(directOrigins);
});

test("only the configured Mini App can use direct API CORS, with normal auth still required", async () => {
  const h = await createIntegrationHarness({ directOrigins });
  try {
    const headers = { Origin: publicUrl };
    const boot = await (await h.apiFetch("/api/bootstrap")).json();
    expect(boot.routing.origins).toEqual(directOrigins);
    const probe = await fetch(h.baseUrl + "/api/route-probe", { headers });
    expect(await probe.json()).toEqual({ instance: boot.routing.instance });
    expect(probe.headers.get("Access-Control-Allow-Origin")).toBe(publicUrl);
    const preflight = await fetch(h.baseUrl + "/api/sessions", { method: "OPTIONS", headers: {
      ...headers, "Access-Control-Request-Headers": "x-telegram-init-data,content-type",
      "Access-Control-Request-Method": "PATCH",
    } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Headers")).not.toContain("dev-bypass");
    expect(preflight.headers.get("Access-Control-Allow-Headers")).toContain("X-Telegram-Session");
    expect(preflight.headers.get("Access-Control-Allow-Headers")).not.toContain("X-Telegram-Refresh");
    expect((await fetch(h.baseUrl + "/api/bootstrap", { headers })).status).toBe(401);
    expect((await h.apiFetch("/api/sessions", { headers })).status).toBe(200);
    for (const path of ["/api/sessions", "/ws", "/ws/terminal"]) {
      const res = await h.apiFetch(path, { headers: { Origin: "https://agent.example.com.evil.test" } });
      expect(res.status).toBe(403);
      expect(res.headers.has("access-control-allow-origin")).toBe(false);
    }
  } finally {
    await h.dispose();
  }
});

test("default installations keep the same-origin API with no route discovery", async () => {
  const h = await createIntegrationHarness();
  try {
    const response = await h.apiFetch("/api/bootstrap", { headers: { Origin: publicUrl } });
    expect((await response.json()).routing).toBeUndefined();
    expect(response.headers.has("access-control-allow-origin")).toBe(false);
    expect((await fetch(h.baseUrl + "/api/route-probe")).status).toBe(401);
  } finally {
    await h.dispose();
  }
});

test("webrtc config works standalone or alongside directOrigins and gates signaling on webAuth", async () => {
  const standalone = WebAppConfigSchema.parse({ webrtc: { enabled: true } });
  expect(standalone.webrtc.enabled).toBe(true);
  expect(standalone.webrtc.stunServers.length).toBe(3);

  const combined = WebAppConfigSchema.parse({ publicUrl, directOrigins, webrtc: { enabled: true } });
  expect(combined.webrtc.enabled).toBe(true);
  expect(combined.directOrigins).toEqual(directOrigins);

  const offerCalls: Array<{ principalId: string; sdp: string; type: string }> = [];
  const candidateCalls: Array<{ principalId: string; pcId: string; candidate: Record<string, unknown> }> = [];
  const h = await createIntegrationHarness({
    webrtc: true,
    webrtcRelay: {
      isReady: () => true,
      getClientIceServers: () => [{ urls: ["stun:stun.miwifi.com:3478"] }],
      createAnswer: async (params) => {
        offerCalls.push(params);
        return { pcId: "pc-1", sdp: "v=0-answer", type: "answer" };
      },
      readCandidates: async (params) => {
        expect(params).toEqual({ principalId: "telegram:123456789", pcId: "pc-1", gatherId: "g1" });
        return { candidates: ["candidate:2"], complete: true };
      },
      addCandidate: async (params) => {
        candidateCalls.push(params);
        return { ok: true };
      },
    },
  });

  try {
    const boot = await (await h.apiFetch("/api/bootstrap")).json();
    expect(boot.routing.origins).toEqual({});
    expect(boot.routing.webrtc).toEqual({
      enabled: true,
      iceServers: [{ urls: ["stun:stun.miwifi.com:3478"] }],
    });

    // Unauthenticated RTC signaling must fail closed with 401
    expect(
      (
        await fetch(h.baseUrl + "/api/rtc/offer", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sdp: "v=0-offer", type: "offer" }),
        })
      ).status,
    ).toBe(401);

    const offerRes = await h.apiFetch("/api/rtc/offer", {
      method: "POST",
      body: JSON.stringify({ sdp: "v=0-offer", type: "offer" }),
    });
    expect(offerRes.status).toBe(200);
    expect(await offerRes.json()).toEqual({ pcId: "pc-1", sdp: "v=0-answer", type: "answer" });
    expect(offerCalls[0]?.principalId).toBe("telegram:123456789");

    const restart = await h.apiFetch("/api/rtc/offer", {
      method: "POST",
      body: JSON.stringify({ pcId: "pc-1", sdp: "v=0-restart", type: "offer" }),
    });
    expect(restart.status).toBe(200);
    expect(offerCalls[1]).toMatchObject({ principalId: "telegram:123456789", pcId: "pc-1" });

    const batch = { method: "POST", body: JSON.stringify({ pcId: "pc-1", gatherId: "g1" }) };
    expect((await fetch(h.baseUrl + "/api/rtc/candidates", batch)).status).toBe(401);
    const snapshot = await h.apiFetch("/api/rtc/candidates", batch);
    expect(snapshot.headers.get("cache-control")).toContain("no-store");
    expect(await snapshot.json()).toEqual({ candidates: ["candidate:2"], complete: true });

    const candRes = await h.apiFetch("/api/rtc/candidate", {
      method: "POST",
      body: JSON.stringify({ pcId: "pc-1", candidate: { candidate: "candidate:1" } }),
    });
    expect(candRes.status).toBe(200);
    expect(await candRes.json()).toEqual({ ok: true });
    expect(candidateCalls[0]).toEqual({
      principalId: "telegram:123456789",
      pcId: "pc-1",
      candidate: { candidate: "candidate:1" },
    });
  } finally {
    await h.dispose();
  }
});

test("RTC gateway logs authenticated offers and errors without identifiers or signaling payloads", async () => {
  const h = await createIntegrationHarness({
    webrtc: true,
    webrtcRelay: {
      isReady: () => true, getClientIceServers: () => [],
      createAnswer: async () => ({ pcId: "private-id", sdp: "private-answer", type: "answer" }),
      readCandidates: async () => ({ candidates: [], complete: true }),
      addCandidate: async () => { throw new Error("private-error"); },
    },
  });
  const log = spyOn(console, "info").mockImplementation(() => {});
  try {
    const init = { method: "POST", body: JSON.stringify({ sdp: "private-sdp", type: "offer" }) };
    expect((await fetch(h.baseUrl + "/api/rtc/offer", init)).status).toBe(401);
    expect((await h.apiFetch("/api/rtc/offer?extra=private", init)).status).toBe(200);
    expect((await h.apiFetch("/api/rtc/candidate", {
      method: "POST", body: JSON.stringify({ pcId: "private-id", candidate: { candidate: "private-address" } }),
    })).status).toBe(400);
    const rows = log.mock.calls.filter(([tag]) => tag === "[rtc.signal]");
    expect(rows.map(([, line]) => JSON.parse(line))).toEqual([
      { stage: "offer", status: 200, ms: expect.any(Number) },
      { stage: "candidate", status: 400, ms: expect.any(Number) },
    ]);
  } finally {
    log.mockRestore();
    await h.dispose();
  }
});

test("only authenticated Telegram header requests receive uncached session proofs", async () => {
  const h = await createIntegrationHarness();
  try {
    const path = "/api/auth/renew";
    const raw = h.signInitData(h.ownerId);
    expect((await fetch(h.baseUrl + path, { method: "POST" })).status).toBe(401);
    const query = await fetch(h.baseUrl + path + "?initData=" + encodeURIComponent(raw), { method: "POST" });
    expect(query.status).toBe(403);
    const response = await h.apiFetch(path, { method: "POST" });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const session = await response.json();
    expect(session.access).toBeTruthy();
    expect(session.refresh).toBeTruthy();
    expect(session.access).not.toBe(session.refresh);
    expect(session.expiresInSec).toBe(604800);
    expect(session.canRenew).toBe(true);
    const boot = await h.apiFetch("/api/bootstrap");
    expect(await boot.text()).not.toContain(session.refresh);
  } finally {
    await h.dispose();
  }
});

test("a slow sidecar recovers after startup timeout and cannot revive after disposal", async () => {
  const config = { webapp: WebAppConfigSchema.parse({ webrtc: { enabled: true, autoStart: false } }) } as AppConfig;
  let calls = 0;
  const relay = new WebRtcRelayAdapter(config, {
    healthTimeoutMs: 0,
    healthRetryMs: 10,
    fetchImpl: async () => Response.json({ ok: ++calls > 1 }),
  });
  try {
    await relay.start(8080, "instance");
    expect(relay.isReady()).toBe(false);
    for (let i = 0; i < 50 && !relay.isReady(); i++) await Bun.sleep(10);
    expect(relay.isReady()).toBe(true);
    expect(calls).toBe(2);
  } finally {
    await relay.dispose();
  }
  await relay.start(8080, "instance");
  await relay.dispose();
  await Bun.sleep(30);
  expect(calls).toBe(2);
  expect(relay.isReady()).toBe(false);
});
