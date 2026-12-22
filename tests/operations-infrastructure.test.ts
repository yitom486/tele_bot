import { InfrastructureProbe } from "../src/adapters/operations-infrastructure";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OperationsSchema } from "../src/config/schema";
import { OperationsProbe } from "../src/adapters/operations-probe.adapter";
import { diagnoseOperations, OperationsMonitor } from "../src/application/operations";
import { OperationsStore } from "../src/storage/operations";
import { openBotDatabase } from "../src/storage/db";

const principals = ["telegram:123456789"];
const edge = { name: "Public", kind: "tls", origin: "https://private.example.org", managedBy: "cloudflare" };
const local = () => ({ worker: "embedded" as const, active: 0, queued: 0, draining: false });

test("managed TLS checks have a short warning window and disallow credentials or paths", () => {
  const parse = (s: unknown) => OperationsSchema.safeParse({ principals, services: [s] }).success;
  expect(parse(edge)).toBe(true);
  for (const origin of [
    "http://example.org",
    "https://foo:pw@example.org",
    "https://example.org/path",
    "https://example.org?secret=x",
    "https://127.0.0.1",
  ])
    expect(parse({ ...edge, origin })).toBe(false);
  expect(parse({ ...edge, warnDays: 0 })).toBe(false);
  expect(parse({ kind: "redis", name: "db", host: "remote.example.org" })).toBe(false);
  expect(parse({ kind: "sqlite", name: "db", path: "../secret" })).toBe(false);
});

test("Cloudflare rollover, invalid and expired certificates are diagnosed from cached times", () => {
  const db = openBotDatabase(":memory:");
  try {
    const store = new OperationsStore(db);
    const now = Date.now();
    const config = OperationsSchema.parse({ principals, services: [edge] });
    const read = (hours: number, state: "valid" | "invalid" | "unreachable" = "valid") => {
      store.saveOperations(
        [
          {
            name: config.name,
            sample: { at: now, value: { ...local(), rssMiB: 1, memory: 20, cpu: 5 }, issue: null },
          },
        ],
        [
          {
            kind: "tls",
            name: "Public",
            at: now,
            durationMs: 4,
            state,
            expiresAt: state === "valid" ? now + hours * 3600000 : null,
          },
        ],
      );
      return diagnoseOperations(config, store, 15, now);
    };
    expect(read(24 * 10).status).toBe("ok");
    expect(read(47).issues[0]).toMatchObject({
      code: "tls_expiring",
      hoursLeft: 47,
      next: expect.stringContaining("Cloudflare"),
    });
    expect(read(0).status).toBe("critical");
    expect(read(1, "invalid").status).toBe("critical");
    expect(read(1, "unreachable").status).toBe("warning");
    expect(read(90 * 24).status).toBe("ok");
    expect(JSON.stringify(read(10))).not.toContain("private.example.org");
  } finally {
    db.close();
  }
});

test("disk, SQLite and Redis read bounded health data without storing endpoints or reading rows", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ops-fixture-"));
  const db = openBotDatabase(join(dir, "app.sqlite"));
  const missing = join(dir, "missing.sqlite");
  let data = "";
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket, chunk) {
        data += chunk.toString();
        socket.end("+PONG\r\n");
      },
    },
  });
  try {
    const config = OperationsSchema.parse({
      principals,
      services: [
        { name: "Volume", kind: "disk", path: dir },
        { name: "DB", kind: "sqlite", path: join(dir, "app.sqlite") },
        { name: "Missing", kind: "sqlite", path: missing },
        { name: "Cache", kind: "redis", port: server.port },
      ],
    });
    const probe = new OperationsProbe(local);
    const store = new OperationsStore(db);
    const monitor = new OperationsMonitor(config, probe, store);
    await monitor.collect();
    expect(data).toBe("*1\r\n$4\r\nPING\r\n");
    expect(existsSync(missing)).toBe(false);
    const d = monitor.diagnose(15);
    expect(d.services).toContainEqual(expect.objectContaining({ kind: "redis", state: "ready" }));
    expect(d.services).toContainEqual(expect.objectContaining({ kind: "disk", freeMiB: expect.any(Number) }));
    expect(d.services).toContainEqual(
      expect.objectContaining({ kind: "sqlite", name: "DB", state: "ready", sizeMiB: expect.any(Number) }),
    );
    expect(d.issues).toContainEqual(
      expect.objectContaining({ node: "Missing", code: "database_unavailable" }),
    );
    expect(JSON.stringify(d)).not.toContain(dir);
    expect(JSON.stringify(db.query("SELECT * FROM operations_services").all())).not.toContain(dir);
  } finally {
    server.stop(true);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a good edge handshake is reused and unrelated HTTP 525 and 526 errors point to origin checks", async () => {
  const db = openBotDatabase(":memory:");
  try {
    let calls = 0;
    const infra = new InfrastructureProbe(async () => {
      calls++;
      return { state: "valid", expiresAt: Date.now() + 10 * 86400000 };
    });
    const config = OperationsSchema.parse({
      principals,
      services: [edge, { name: "API", url: "https://api.example.org" }],
    });
    const probe = new OperationsProbe(local, undefined, infra);
    const store = new OperationsStore(db);
    const signal = new AbortController().signal;
    const tls = config.services.slice(0, 1);
    const [reading] = await probe.services(tls, signal);
    await probe.services(tls, signal);
    expect(calls).toBe(1);
    for (const httpStatus of [525, 526]) {
      store.saveOperations(
        [],
        [reading, { name: "API", kind: "http", at: Date.now(), durationMs: 4, httpStatus }],
      );
      const d = diagnoseOperations(config, store, 15);
      expect(d.issues.find((i) => i.node === "API")?.next).toContain(
        httpStatus === 525 ? "源站 TLS" : "源站证书",
      );
      expect(d.issues.some((i) => i.node === "Public")).toBe(false);
    }
  } finally {
    db.close();
  }
});

test("NOAUTH is not a healthy Redis response, disk pressure and stale certificates remain visible", async () => {
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket) {
        socket.end("-NOAUTH Authentication required.\r\n");
      },
    },
  });
  const db = openBotDatabase(":memory:");
  try {
    const config = OperationsSchema.parse({
      principals,
      services: [edge, { name: "Cache", kind: "redis", port: server.port }, { name: "Volume", kind: "disk" }],
    });
    const store = new OperationsStore(db);
    const probe = new OperationsProbe(local);
    const results = await probe.services(
      config.services.filter((t) => t.kind === "redis"),
      new AbortController().signal,
    );
    const now = Date.now();
    store.saveOperations(
      [],
      [
        ...results,
        { kind: "disk", name: "Volume", at: now, durationMs: 1, usedPercent: 99, freeMiB: 1 },
        {
          kind: "tls",
          name: "Public",
          at: now - 17 * 60000,
          state: "valid",
          expiresAt: now + 600000,
          durationMs: 3,
        },
      ],
    );
    const d = diagnoseOperations(config, store, 15, now);
    expect(d.status).toBe("critical");
    expect(d.issues.map((i) => i.code)).toEqual(
      expect.arrayContaining(["disk_high", "service_stale", "redis_auth"]),
    );
    expect(JSON.stringify(d)).not.toContain("Authentication required");
  } finally {
    server.stop(true);
    db.close();
  }
});
