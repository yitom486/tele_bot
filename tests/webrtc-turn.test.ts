import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { WebRtcRelayAdapter } from "../src/adapters/webrtc-relay.adapter";
import { AppConfigSchema, WebAppConfigSchema } from "../src/config/schema";
import { omitGatewaySecretEnv } from "../src/shared/gateway-env";
import { createIntegrationHarness } from "./integration/harness";

const turn = { urls: ["turn:relay.example.com:3478?transport=udp", "turn:relay.example.com:3478?transport=tcp",
  "turns:relay.example.com:443?transport=tcp"], ttlSeconds: 600 };
const webapp = { webrtc: { enabled: true, autoStart: false, turn } };
const secret = "local-test-only";

test("TURN rejects embedded credentials, malformed endpoints and dev bypass", () => {
  expect(WebAppConfigSchema.parse(webapp).webrtc.turn).toEqual(turn);
  for (const url of ["http://relay", "turn:user@relay:80", "turn:host:0", "turns:host?transport=udp", "turn:host:65536"]) {
    expect(WebAppConfigSchema.safeParse({ webrtc: { turn: { urls: [url] } } }).success).toBe(false);
  }
  expect(WebAppConfigSchema.safeParse({ ...webapp, devBypassUserId: 1 }).success).toBe(false);
  expect(omitGatewaySecretEnv({ TELE_BOT_TURN_SECRET: secret })).toEqual({});
  expect(() => new WebRtcRelayAdapter(AppConfigSchema.parse({ webapp }), { turnSecret: "" }))
    .toThrow("TELE_BOT_TURN_SECRET");
});

test("TURN credentials are short lived, distinct per endpoint and absent from bootstrap", async () => {
  const requests: string[] = [];
  const relay = new WebRtcRelayAdapter(AppConfigSchema.parse({ webapp }), {
    turnSecret: secret,
    fetchImpl: async (url, init) => {
      if (url.endsWith("/health")) return Response.json({ ok: true });
      requests.push(String(init.body));
      return Response.json({ pcId: "peer", sdp: "v=0", type: "answer" });
    },
  });
  await relay.start(80, "test");
  const h = await createIntegrationHarness({
    webrtc: true, turn, webrtcRelay: relay, directOrigins: { lan: "https://lan.example.com" },
  });
  try {
    const boot = await (await h.apiFetch("/api/bootstrap")).json();
    expect(boot.routing.webrtc.turnEnabled).toBe(true);
    expect(JSON.stringify(boot.routing)).not.toContain("credential");
    const path = "/api/rtc/turn";
    expect((await fetch(h.baseUrl + path, { method: "POST" })).status).toBe(401);
    const response = await h.apiFetch(path, { method: "POST" });
    expect(response.headers.get("cache-control")).toContain("no-store");
    const client = await response.json();
    expect(client.urls).toEqual(turn.urls);
    expect(client.ttlSeconds).toBe(600);
    expect(JSON.stringify(client)).not.toContain(secret);
    const offer = await h.apiFetch("/api/rtc/offer", {
      method: "POST", body: JSON.stringify({ sdp: "v=0", type: "offer", turn: { urls: ["turn:untrusted"] } }),
    });
    expect(offer.status).toBe(200);
    expect(requests[0]).not.toContain(secret);
    const server = JSON.parse(requests[0]!).turn;
    expect(server.username).not.toBe(client.username);
    for (const issued of [client, server]) {
      expect(issued.urls).toEqual(turn.urls);
      const remaining = Number(issued.username.split(":")[0]) - Math.floor(Date.now() / 1000);
      expect(remaining).toBeGreaterThan(590);
      expect(remaining).toBeLessThanOrEqual(600);
      expect(issued.credential).toBe(createHmac("sha1", secret).update(issued.username).digest("base64"));
    }
  } finally {
    await h.dispose();
    await relay.dispose();
  }
});
