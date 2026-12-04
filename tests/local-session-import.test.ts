import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AcpClientLike } from "../src/acp/session-manager";
import { createAppContainer } from "../src/bootstrap/container";
import { AppConfigSchema, type AppConfig } from "../src/config/schema";
import { AcpWorkerServer } from "../src/worker/acp-worker-server";

function createTestConfig(
  rootDir: string,
  opts?: { mode?: "in_process" | "worker_socket"; socketPath?: string },
): { config: AppConfig; wsA: string; wsB: string; outsideWs: string } {
  const wsA = join(rootDir, "ws-a");
  const wsB = join(rootDir, "ws-b");
  const outsideWs = join(rootDir, "outside");
  const dataDir = join(rootDir, "data");
  mkdirSync(wsA, { recursive: true });
  mkdirSync(wsB, { recursive: true });
  mkdirSync(outsideWs, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const config = AppConfigSchema.parse({
    telegram: { enabled: false },
    workspaces: {
      defaultWorkspace: wsA,
      presets: { a: wsA, b: wsB },
      allowedRoots: [wsA, wsB],
      allowCustomPaths: true,
    },
    runtimes: {
      defaultRuntime: "antigravity-cli",
      enabled: ["antigravity-cli"],
    },
    runtimeHost: {
      mode: opts?.mode ?? "in_process",
      ...(opts?.socketPath ? { socketPath: opts.socketPath } : {}),
      requestTimeoutMs: 15_000,
      reconnectIntervalMs: 200,
    },
    session: {
      dataDir,
      defaultApprovalMode: "auto_all",
      defaultCodeMode: "off",
      healthCheckIntervalMs: 60_000,
    },
    webapp: {
      enabled: true,
      host: "127.0.0.1",
      port: 8788,
      allowedPrincipals: ["telegram:1001"],
      devBypassUserId: 1001,
    },
  });
  config.webapp.port = 0;
  return { config, wsA, wsB, outsideWs };
}

describe("Lightweight on-demand local session discovery & non-locking import", () => {
  test("lists workspace/all local sessions, filters allowedRoots, flags recentlyActive, and imports without spawning ACP", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tele-bot-local-import-"));
    const { config, wsA, wsB, outsideWs } = createTestConfig(tmp);

    const nowIso = new Date(Date.now() - 20_000).toISOString();
    const oldIso = new Date(Date.now() - 2 * 3600_000).toISOString();
    let createSessionCalls = 0;
    let disconnectCalls = 0;

    const acpClientFactory = (): AcpClientLike => ({
      isConnected: true,
      currentStatus: "connected",
      initializeResponse: { protocolVersion: 1, agentCapabilities: {} } as any,
      resourceReport: null,
      connect: async () => ({
        ok: true,
        value: {
          status: "connected" as const,
          init: { protocolVersion: 1, agentCapabilities: {} } as any,
        },
      }),
      createSession: async () => {
        createSessionCalls += 1;
        return {
          ok: true,
          value: {
            sessionId: "acp-fresh-1",
            configOptions: [],
            restoreMethod: "new",
            prompt: async () => ({ ok: true, value: { stopReason: "end_turn" } }),
            cancel: async () => ({ ok: true, value: undefined }),
            setConfigOption: async () => ({ ok: true, value: [] }),
          },
        } as any;
      },
      listSessions: async (opts) => {
        const all = [
          {
            sessionId: "ext-recent-a",
            cwd: wsA,
            title: "Desktop Refactor Task",
            updatedAt: nowIso,
          },
          {
            sessionId: "ext-old-b",
            cwd: wsB,
            title: "Older Project B Task",
            updatedAt: oldIso,
          },
          {
            sessionId: "ext-outside",
            cwd: outsideWs,
            title: "Outside Sandbox",
            updatedAt: nowIso,
          },
        ];
        const filtered = opts?.cwd ? all.filter((s) => s.cwd === opts.cwd) : all;
        return { ok: true, value: { sessions: filtered, nextCursor: null } };
      },
      getQuota: async () => null,
      getAvailableCommands: () => [],
      disconnect: async () => {
        disconnectCalls += 1;
      },
    });

    const container = createAppContainer({
      config,
      dbPath: join(tmp, "data", "tele_bot.sqlite"),
      acpClientFactory,
    });

    try {
      await container.start();
      const port = container.httpServer.port!;
      const apiFetch = (path: string, init?: RequestInit) =>
        fetch(`http://127.0.0.1:${port}${path}`, {
          ...init,
          headers: {
            "content-type": "application/json",
            "x-dev-bypass": "1",
            ...(init?.headers ?? {}),
          },
        });

      // 1. Workspace scope returns only wsA sessions
      const wsRes = await apiFetch(
        `/api/sessions/local?scope=workspace&workspacePath=${encodeURIComponent(wsA)}`,
      );
      expect(wsRes.status).toBe(200);
      const wsData = (await wsRes.json()) as {
        scope: string;
        workspacePath: string;
        items: Array<{
          acpSessionId: string;
          recentlyActive: boolean;
          importedSessionId: string | null;
        }>;
      };
      expect(wsData.scope).toBe("workspace");
      expect(wsData.workspacePath).toBe(wsA);
      expect(wsData.items.map((i) => i.acpSessionId)).toEqual(["ext-recent-a"]);
      expect(wsData.items[0].recentlyActive).toBe(true);
      expect(wsData.items[0].importedSessionId).toBeNull();
      expect(disconnectCalls).toBeGreaterThanOrEqual(1);

      // 2. All scope aggregates wsA + wsB sorted newest-first, while filtering out outsideWs!
      const allRes = await apiFetch("/api/sessions/local?scope=all");
      expect(allRes.status).toBe(200);
      const allData = (await allRes.json()) as {
        items: Array<{ acpSessionId: string; recentlyActive: boolean }>;
      };
      expect(allData.items.map((i) => i.acpSessionId)).toEqual(["ext-recent-a", "ext-old-b"]);
      expect(allData.items[0].recentlyActive).toBe(true);
      expect(allData.items[1].recentlyActive).toBe(false);

      // 3. Lightweight import binds acpSessionId in SQLite WITHOUT calling openOrRestoreSession / createSession!
      expect(createSessionCalls).toBe(0);
      const importRes = await apiFetch("/api/sessions/import", {
        method: "POST",
        body: JSON.stringify({
          runtimeId: "antigravity-cli",
          acpSessionId: "ext-recent-a",
          workspacePath: wsA,
          title: "Desktop Refactor Task",
        }),
      });
      expect(importRes.status).toBe(200);
      const importJson = (await importRes.json()) as {
        ok: boolean;
        alreadyImported: boolean;
        session: { id: string; acpSessionId: string; agentTitle: string };
      };
      expect(importJson.ok).toBe(true);
      expect(importJson.alreadyImported).toBe(false);
      expect(importJson.session.acpSessionId).toBe("ext-recent-a");
      expect(importJson.session.agentTitle).toBe("Desktop Refactor Task");
      expect(createSessionCalls).toBe(0);

      // 4. Subsequent discovery marks it as already imported
      const wsRes2 = await apiFetch(
        `/api/sessions/local?scope=workspace&workspacePath=${encodeURIComponent(wsA)}`,
      );
      const wsData2 = (await wsRes2.json()) as {
        items: Array<{ acpSessionId: string; importedSessionId: string | null }>;
      };
      expect(wsData2.items[0].importedSessionId).toBe(importJson.session.id);

      // 5. Re-importing same session is idempotent
      const importDup = await apiFetch("/api/sessions/import", {
        method: "POST",
        body: JSON.stringify({
          runtimeId: "antigravity-cli",
          acpSessionId: "ext-recent-a",
          workspacePath: wsA,
          title: "Desktop Refactor Task",
        }),
      });
      const dupJson = (await importDup.json()) as {
        ok: boolean;
        alreadyImported: boolean;
        session: { id: string };
      };
      expect(dupJson.ok).toBe(true);
      expect(dupJson.alreadyImported).toBe(true);
      expect(dupJson.session.id).toBe(importJson.session.id);

      // 6. Importing workspace outside allowedRoots fails with HTTP 400
      const badImport = await apiFetch("/api/sessions/import", {
        method: "POST",
        body: JSON.stringify({
          runtimeId: "antigravity-cli",
          acpSessionId: "ext-outside",
          workspacePath: outsideWs,
        }),
      });
      expect(badImport.status).toBe(400);
    } finally {
      await container.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("forwards listLocalSessions over worker_socket RPC cleanly", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tele-bot-worker-list-"));
    const socketPath = join(tmp, "acp-worker.sock");
    const dbPath = join(tmp, "data", "tele_bot.sqlite");
    const { config, wsA } = createTestConfig(tmp, { mode: "worker_socket", socketPath });

    const acpClientFactory = (): AcpClientLike => ({
      isConnected: true,
      currentStatus: "connected",
      initializeResponse: { protocolVersion: 1, agentCapabilities: {} } as any,
      resourceReport: null,
      connect: async () => ({
        ok: true,
        value: {
          status: "connected" as const,
          init: { protocolVersion: 1, agentCapabilities: {} } as any,
        },
      }),
      createSession: async () => ({ ok: false, error: { code: "UNSUPPORTED", message: "unused" } }) as any,
      listSessions: async () => ({
        ok: true,
        value: {
          sessions: [
            {
              sessionId: "worker-ext-1",
              cwd: wsA,
              title: "Worker Discovered Session",
              updatedAt: new Date().toISOString(),
            },
          ],
          nextCursor: null,
        },
      }),
      getQuota: async () => null,
      getAvailableCommands: () => [],
      disconnect: async () => undefined,
    });

    const worker = new AcpWorkerServer({ config, socketPath, dbPath, acpClientFactory });
    await worker.start();
    const gw = createAppContainer({ config, dbPath });

    try {
      await gw.start();
      const listed = await gw.sessionService.listLocalSessions(1001, {
        scope: "workspace",
        workspacePath: wsA,
      });
      expect(listed.items).toHaveLength(1);
      expect(listed.items[0].acpSessionId).toBe("worker-ext-1");
      expect(listed.items[0].title).toBe("Worker Discovered Session");
    } finally {
      await gw.stop();
      await worker.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
