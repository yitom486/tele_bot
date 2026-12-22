import { expect, test } from "bun:test";
import { createIntegrationHarness } from "./integration/harness";

import { OperationsProbe } from "../src/adapters/operations-probe.adapter";
import { operationsAlerts } from "../src/application/operations";
import { OperationsSchema } from "../src/config/schema";
import {
  SAMPLE_MS,
  SAMPLE_LIMIT,
  type HostSample,
  type HostReading,
  type OperationsReport,
} from "../src/shared/operations";
import { openBotDatabase } from "../src/storage/db";
import { OperationsStore } from "../src/storage/operations";

const operator = "telegram:123456789";
const key = "a-local-test-key-that-is-over-32-bytes";

test("operations is opt-in and restricted to signed operators, not other users or dev bypass", async () => {
  const h = await createIntegrationHarness({
    extraAllowedUserIds: [7788],
    operations: { principals: [operator], name: "Main" },
  });
  try {
    expect((await h.apiFetch("/api/operations", {}, 7788)).status).toBe(403);
    const bypass = await fetch(h.baseUrl + "/api/operations", { headers: { "x-dev-bypass": "1" } });
    expect(bypass.status).toBe(403);
    const dashboard = await h.apiFetch("/api/operations");
    expect(dashboard.headers.get("cache-control")).toContain("no-store");
    expect(await dashboard.json()).toMatchObject({
      nodes: [
        {
          name: "Main",
          samples: [
            {
              value: { memory: expect.any(Number), rssMiB: expect.any(Number), worker: "embedded" },
            },
          ],
        },
      ],
    });
    expect(await (await h.apiFetch("/api/bootstrap")).json()).toMatchObject({ canViewOperations: true });
    expect(await (await h.apiFetch("/api/bootstrap", {}, 7788)).json()).not.toHaveProperty(
      "canViewOperations",
    );
    expect((await h.apiFetch("/api/operations/sample")).ok).toBe(false);
  } finally {
    await h.dispose();
  }
});

const healthy: HostReading = {
  cpu: 25,
  memory: 45,
  rssMiB: 85,
  worker: "connected",
  draining: false,
  active: 1,
  queued: 0,
};
const sample = (i: number, delta: Partial<HostReading> = {}): HostSample => ({
  at: i * SAMPLE_MS,
  value: { ...healthy, ...delta },
  issue: null,
});
const lost = (i: number): HostSample => ({ at: i * SAMPLE_MS, value: null, issue: "unreachable" });

test("alerts require consecutive failures, recover on valid readings and ignore gaps", () => {
  const limits = { cpu: 80, memory: 90 };
  const high = (i: number) => sample(i, { cpu: 80, memory: 91, worker: "disconnected" });
  const points = [high(1), sample(2), high(3), lost(4), high(5), high(9)];
  expect(operationsAlerts(points, limits)).toEqual([]);
  points.push(high(10), high(11), lost(12), lost(13));
  expect(operationsAlerts(points, limits)).toEqual([
    { kind: "unreachable", startedAt: 13 * SAMPLE_MS, recoveredAt: null },
    { kind: "cpu", startedAt: 11 * SAMPLE_MS, recoveredAt: null },
    { kind: "memory", startedAt: 11 * SAMPLE_MS, recoveredAt: null },
    { kind: "worker", startedAt: 10 * SAMPLE_MS, recoveredAt: null },
  ]);
  points.push(sample(14, { cpu: null }), sample(15));
  for (const a of operationsAlerts(points, limits))
    expect(a.recoveredAt).toBe(SAMPLE_MS * (a.kind === "cpu" ? 15 : 14));
});

test("operations history expires old and removed nodes and caps each node separately", () => {
  const db = openBotDatabase(":memory:");
  try {
    const store = new OperationsStore(db);
    const now = Date.now();
    store.saveOperations([
      { name: "old", sample: sample(0) },
      { name: "removed", sample: sample(now / SAMPLE_MS) },
    ]);
    expect(store.readOperations("old", 0)).toHaveLength(0);
    for (let i = 0; i < SAMPLE_LIMIT + 2; i++)
      store.saveOperations(
        ["a", "b"].map((name) => ({ name, sample: { ...sample(i), at: now - 1000 + i } })),
      );
    expect(store.readOperations("removed", 0)).toHaveLength(0);
    // Out-of-order samples (e.g. after a clock correction) must not evict newer points.
    store.saveOperations(["a", "b"].map((name) => ({ name, sample: { ...sample(0), at: now - 5000 } })));
    for (const n of ["a", "b"]) {
      const samples = store.readOperations(n, 0);
      expect(samples).toHaveLength(SAMPLE_LIMIT);
      expect(samples[0]?.at).toEqual(now - 998);
      expect(store.readOperations(n, now - 881)).toHaveLength(3);
    }
  } finally {
    db.close();
  }
});

test("operations refuses insecure origins, duplicate names, absent operators and weak secrets", () => {
  const peer = { name: "edge", origin: "https://edge.example", key };
  const config = { name: "main", principals: [operator], peers: [peer] };
  expect(OperationsSchema.parse(config).thresholds).toEqual({ cpu: 90, memory: 90 });
  for (const origin of [
    "http://edge.example",
    "https://user@edge.example",
    "https://edge.example/path",
    "https://edge.example?secret",
  ]) {
    expect(OperationsSchema.safeParse({ ...config, peers: [{ ...peer, origin }] }).success).toBe(false);
  }
  for (const change of [{ principals: [] }, { readKey: "short" }, { name: "edge" }]) {
    expect(OperationsSchema.safeParse({ ...config, ...change }).success).toBe(false);
  }
});

test("peer bearer is limited to the latest aggregate and the dashboard hides origins and credentials", async () => {
  const edge = await createIntegrationHarness({ operations: { readKey: key } });
  try {
    const sampleUrl = edge.baseUrl + "/api/operations/sample";
    const headers = { Authorization: "Bearer " + key };
    expect((await fetch(sampleUrl)).status).toBe(401);
    expect((await fetch(sampleUrl, { headers: { Authorization: "Bearer invalid" } })).status).toBe(401);
    expect((await fetch(edge.baseUrl + "/api/operations", { headers })).ok).toBe(false);
    expect((await edge.apiFetch("/api/operations")).status).toBe(403);
    const snapshot = await fetch(sampleUrl, { headers });
    expect(Object.keys(await snapshot.json()).sort()).toEqual(Object.keys(healthy).sort());
    const main = await createIntegrationHarness({
      operations: {
        principals: [operator],
        peers: [
          { name: "R1", origin: edge.baseUrl, key },
          { name: "wrong", origin: edge.baseUrl, key: key + "bad" },
        ],
      },
    });
    try {
      let data: OperationsReport;
      const until = Date.now() + 3500;
      do {
        data = await (await main.apiFetch("/api/operations")).json();
        if (data.nodes[1]?.samples.length) break;
        await Bun.sleep(20);
      } while (Date.now() < until);
      expect(data.nodes[1]).toMatchObject({
        name: "R1",
        samples: [{ issue: null, value: { worker: "embedded" } }],
      });
      expect(data.nodes[2]?.samples[0]?.issue).toBe("denied");
      for (const text of [JSON.stringify(data), await (await main.apiFetch("/api/bootstrap")).text()]) {
        expect(text).not.toContain(key);
        expect(text).not.toContain(edge.baseUrl);
      }
    } finally {
      await main.dispose();
    }
  } finally {
    await edge.dispose();
  }
});

test("peer probe rejects redirects, oversized responses and unexpected fields", async () => {
  let redirects = 0;
  let mode = "redirect";
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      if (new URL(req.url).pathname === "/redirected") redirects++;
      if (mode === "redirect")
        return new Response(null, { status: 302, headers: { location: "/redirected" } });
      if (mode === "size") return new Response(" ".repeat(4096) + JSON.stringify(healthy));
      return Response.json({ ...healthy, extra: "unexpected" });
    },
  });
  try {
    const probe = new OperationsProbe(() => healthy);
    const read = async () =>
      (await probe.remote({ name: "edge", key, origin: server.url.origin }, new AbortController().signal))
        .issue;
    expect(await read()).toBe("unreachable");
    expect(redirects).toBe(0);
    mode = "size";
    expect(await read()).toBe("invalid");
    mode = "fields";
    expect(await read()).toBe("invalid");
  } finally {
    server.stop(true);
  }
});
