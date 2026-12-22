import { expect, test } from "bun:test";
import { OperationsSchema } from "../src/config/schema";
import { OperationsProbe } from "../src/adapters/operations-probe.adapter";
import { OperationsMonitor, diagnoseOperations } from "../src/application/operations";
import { OperationsStore } from "../src/storage/operations";
import { migrateDatabase, openBotDatabase } from "../src/storage/db";
import { compactDiagnosis } from "../src/adapters/operations-summary";
import type { ServiceReading } from "../src/shared/operations";

const principals = ["telegram:123456789"];
const local = () => ({ worker: "embedded" as const, queued: 0, active: 0, draining: false });
const targets = [
  { name: "Gateway", kind: "systemd", unit: "internal-gateway.service" },
  { name: "Worker", kind: "systemd", unit: "internal-worker.service" },
  { name: "Proxy", kind: "systemd", unit: "internal-proxy.service", scope: "system" },
  { name: "Web", kind: "docker", container: "internal-web" },
  { name: "Cache", kind: "docker", container: "internal-cache" },
];

test("service configuration accepts explicit local targets and rejects options, globs and mixed protocols", () => {
  const parse = (entry: unknown) => OperationsSchema.safeParse({ principals, services: [entry] }).success;
  expect(parse(targets[0])).toBe(true);
  expect(parse(targets[3])).toBe(true);
  expect(parse({ name: "Legacy", url: "https://example.org/health" })).toBe(true);
  for (const unit of [
    "--help.service",
    "*.service",
    "x.timer",
    "a.service\nb.service",
    "x;id.service",
    "../a.service",
  ])
    expect(parse({ ...targets[0], unit })).toBe(false);
  for (const container of ["-a", "a b", "foo/bar", "x;id", "*", "a\nb"])
    expect(parse({ ...targets[3], container })).toBe(false);
  expect(parse({ ...targets[3], url: "https://example.org" })).toBe(false);
  expect(parse({ ...targets[0], scope: "remote" })).toBe(false);
  expect(OperationsSchema.safeParse({ services: [targets[0]] }).success).toBe(false);
});

test("local service checks batch by scope, isolate errors, and share redacted cached results", async () => {
  const db = openBotDatabase(":memory:");
  try {
    const config = OperationsSchema.parse({ principals, services: targets });
    const store = new OperationsStore(db);
    const calls: string[][] = [];
    let recovered = false;
    const probe = new OperationsProbe(local, async (file, args) => {
      calls.push([file, ...args]);
      if (file === "docker")
        return {
          stdout:
            "/internal-web running " +
            (recovered ? "healthy" : "unhealthy") +
            " 4\n" +
            (recovered ? "/internal-cache running none 0\n" : ""),
          stderr: recovered ? "" : "Error: No such container: internal-cache\nprivate details",
        };
      if (args.includes("--system") && !recovered)
        return { stdout: "", stderr: "Failed to connect to bus: Permission denied private" };
      return {
        stdout: args
          .slice(args.indexOf("--") + 1)
          .map((unit) => {
            const failed = unit === "internal-worker.service" && !recovered;
            return (
              "Id=" +
              unit +
              "\nLoadState=loaded\nActiveState=" +
              (failed ? "failed" : "active") +
              "\nSubState=" +
              (failed ? "failed" : "running") +
              "\nNRestarts=2"
            );
          })
          .join("\n\n"),
        stderr: "",
      };
    });
    const monitor = new OperationsMonitor(config, probe, store);
    await monitor.collect();
    const data = monitor.diagnose(15);
    expect(data.status).toBe("critical");
    expect(data.issues.map((i) => [i.node, i.state])).toEqual([
      ["Worker", "failed"],
      ["Proxy", "denied"],
      ["Web", "unhealthy"],
      ["Cache", "missing"],
    ]);
    expect(data.services).toContainEqual(
      expect.objectContaining({ kind: "docker", name: "Web", state: "unhealthy", restarts: 4 }),
    );
    expect(JSON.stringify(data)).not.toMatch(/internal-|private|Permission/);
    expect(calls).toHaveLength(3);
    expect(calls.find((c) => c.includes("--user"))).toEqual(
      expect.arrayContaining(["show", "internal-gateway.service", "internal-worker.service"]),
    );
    expect(calls.find((c) => c.includes("inspect"))).toEqual(
      expect.arrayContaining(["internal-web", "internal-cache", "--format"]),
    );
    expect(
      diagnoseOperations(config, store, 15, Date.now() + 61000).issues.filter(
        (i) => i.code === "service_stale",
      ),
    ).toHaveLength(5);
    expect(calls).toHaveLength(3);
    recovered = true;
    await monitor.collect();
    expect(compactDiagnosis(monitor.diagnose(15))).toEqual({ status: "ok" });
    const empty = new OperationsMonitor(OperationsSchema.parse({ principals }), probe, store);
    await empty.collect();
    expect(store.readServices()).toEqual([]);
    expect(calls).toHaveLength(6);
  } finally {
    db.close();
  }
});

test("timeout, invalid data and a disconnected daemon don't imply a workload failure", async () => {
  const db = openBotDatabase(":memory:");
  try {
    const config = OperationsSchema.parse({ principals, services: [targets[0], targets[2], targets[3]] });
    const probe = new OperationsProbe(local, async (file, args) => {
      if (file === "docker") throw new Error("private path and tokens");
      if (args.includes("--user"))
        return { stdout: "Id=internal-gateway.service\nLoadState=loaded\nActiveState=private", stderr: "" };
      return { stdout: "", stderr: "", failure: "timeout" };
    });
    const monitor = new OperationsMonitor(config, probe, new OperationsStore(db));
    await monitor.collect();
    const d = monitor.diagnose(15);
    expect(d.status).toBe("warning");
    expect(d.issues.map((i) => i.state)).toEqual(["invalid", "timeout", "unavailable"]);
    expect(d.issues.every((i) => i.code === "service_probe")).toBe(true);
    expect(JSON.stringify(d)).not.toContain("private");
  } finally {
    db.close();
  }
});

test("batch cancellation skips partial writes, and stale or mismatched services never appear healthy", async () => {
  const db = openBotDatabase(":memory:");
  try {
    const config = OperationsSchema.parse({ principals, services: [targets[0]] });
    const store = new OperationsStore(db);
    store.saveOperations(
      [],
      [{ kind: "http", httpStatus: 200, name: "Gateway", at: Date.now(), durationMs: 3 }],
    );
    expect(diagnoseOperations(config, store, 15).issues.map((i) => i.code)).toContain("service_stale");
    const probe = new OperationsProbe(local, async (_file, _args, signal) => {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      return { stdout: "", stderr: "", failure: "timeout" };
    });
    const monitor = new OperationsMonitor(config, probe, store);
    const pending = monitor.collect();
    monitor.stop();
    await pending;
    expect(store.readServices()).toEqual([expect.objectContaining({ kind: "http", httpStatus: 200 })]);
  } finally {
    db.close();
  }
});

test("read-only queries accept old HTTP rows before and after migration", () => {
  const db = openBotDatabase(":memory:");
  try {
    db.exec(
      "DROP TABLE operations_services; CREATE TABLE operations_services (name TEXT PRIMARY KEY, sampled_at INTEGER NOT NULL, http_status INTEGER, duration_ms INTEGER NOT NULL); INSERT INTO operations_services VALUES('old', 123, 204, 7)",
    );
    const store = new OperationsStore(db);
    const rows: ServiceReading[] = [{ name: "old", kind: "http", at: 123, httpStatus: 204, durationMs: 7 }];
    expect(store.readServices()).toEqual(rows);
    migrateDatabase(db);
    expect(store.readServices()).toEqual(rows);
  } finally {
    db.close();
  }
});

test("local state mapping distinguishes auto-restart, missing units and suspended containers", async () => {
  const config = OperationsSchema.parse({ principals, services: targets });
  const probe = new OperationsProbe(local, async (file, args) =>
    file === "docker"
      ? { stdout: "/internal-web paused healthy 0\n/internal-cache restarting none 11", stderr: "" }
      : {
          stdout: args.includes("--user")
            ? "Id=internal-gateway.service\nLoadState=loaded\nActiveState=activating\nSubState=auto-restart\nNRestarts=3\n\nId=internal-worker.service\nLoadState=not-found\nActiveState=inactive"
            : "Id=internal-proxy.service\nLoadState=loaded\nActiveState=inactive",
          stderr: "",
        },
  );
  const rows = await probe.services(config.services, new AbortController().signal);
  expect(rows.map((s) => "state" in s && s.state)).toEqual([
    "restarting",
    "missing",
    "inactive",
    "paused",
    "restarting",
  ]);
});
