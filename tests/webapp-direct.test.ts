import { expect, test } from "bun:test";
import { WebAppConfigSchema } from "../src/config/schema";
import { createIntegrationHarness } from "./integration/harness";

const publicUrl = "https://agent.example.com";
const directOrigins = { lan: "https://home.example.com:18443", tailscale: "https://host.example.ts.net" };

test("direct origins require explicit HTTPS origins and production auth", () => {
  for (const lan of ["http://lan", "https://user@lan", "https://lan/path", "https://lan?secret", "https://lan/#x", publicUrl]) {
    expect(WebAppConfigSchema.safeParse({ publicUrl, directOrigins: { lan } }).success).toBe(false);
  }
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
