import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AcpClientLike } from "../src/acp/session-manager";
import { createAppContainer } from "../src/bootstrap/container";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { z } from "zod";
import { AppConfigSchema, OperationsSchema, type AppConfig } from "../src/config/schema";
import { FakeAcpController } from "./integration/harness";
import { AcpWorkerServer } from "../src/worker/acp-worker-server";

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (v: T) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function waitUntil(
  cond: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
  stepMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

function createTestConfig(rootDir: string, socketPath: string): AppConfig {
  const wsDir = join(rootDir, "ws");
  const dataDir = join(rootDir, "data");
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const cfg = AppConfigSchema.parse({
    telegram: { enabled: false },
    workspaces: {
      defaultWorkspace: wsDir,
      allowedRoots: [wsDir],
      allowCustomPaths: true,
    },
    runtimes: {
      defaultRuntime: "antigravity-cli",
      enabled: ["antigravity-cli"],
      overrides: {
        "antigravity-cli": { command: join(rootDir, "no-host-agy") },
      },
    },
    runtimeHost: {
      mode: "worker_socket",
      socketPath,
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
  cfg.webapp.port = 0;
  return cfg;
}

describe("Durable ACP Worker Daemon (gateway restart zero-interruption)", () => {
  test("Worker exposes cached diagnoses only to non-bypass operators and rechecks grants", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tele-ops-worker-"));
    const socketPath = join(tmp, "acp-worker.sock");
    const dbPath = join(tmp, "data", "tele_bot.sqlite");
    const config = createTestConfig(tmp, socketPath);
    config.webapp.allowedPrincipals.push("telegram:1002");
    config.operations = OperationsSchema.parse({ principals: ["telegram:1001", "telegram:1002"], mcp: true });
    const acp = new FakeAcpController();
    const gateway = createAppContainer({ config, dbPath });
    const worker = new AcpWorkerServer({ config, socketPath, dbPath, acpClientFactory: acp.createFactory() });
    const client = new Client({ name: "test-ops", version: "1" });
    try {
      await worker.start();
      await gateway.start();
      const open = async (chatId: number) => {
        const { id } = gateway.repo.createSessionRecord({
          chatId, ownerUserId: chatId, threadId: 0, runtimeId: "antigravity-cli",
          workspaceRoot: config.workspaces.defaultWorkspace, title: "Operator",
        });
        const promptText = "检查服务器状态";
        await gateway.turnService.submitPrompt({ sessionId: id, promptText });
        await waitUntil(() => gateway.turnService.listTurns(id).some(t => t.phase === "done"));
        expect(gateway.turnService.listTurns(id)[0]?.userPrompt).toBe(promptText);
        expect(acp.spawned.at(-1)?.prompts[0]?.includes("tele_ops_check")).toBe(chatId === 1002);
        return acp.spawned.at(-1)?.mcpServers?.find(s => z.object({ name: z.literal("tele_bot_ops") }).safeParse(s).success);
      };
      expect(await open(1001)).toBeUndefined();
      const { url, headers } = z.object({
        url: z.string(), headers: z.array(z.object({ value: z.string() })),
      }).parse(await open(1002));
      await client.connect(new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { Authorization: headers[0].value } },
      }));
      const check = () => client.callTool({ name: "tele_ops_check", arguments: { detail: true } });
      expect(JSON.stringify((await check()).content)).toContain("windowMinutes");
      config.operations.principals = [];
      expect((await check()).isError).toBe(true);
    } finally {
      await client.close();
      await gateway.stop();
      await worker.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("only the Worker reads project MCP definitions and injects approved rules outside saved prompts", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tele-project-worker-"));
    const socketPath = join(tmp, "acp-worker.sock");
    const dbPath = join(tmp, "data", "tele_bot.sqlite");
    const config = createTestConfig(tmp, socketPath);
    const acp = new FakeAcpController();
    const gateway = createAppContainer({ config, dbPath });
    const worker = new AcpWorkerServer({ config, socketPath, dbPath, acpClientFactory: acp.createFactory() });
    try {
      await worker.start();
      await gateway.start();
      const workspaceRoot = config.workspaces.defaultWorkspace;
      const { id } = gateway.repo.createSessionRecord({
        chatId: 1001, ownerUserId: 1001, threadId: 0, runtimeId: "antigravity-cli", workspaceRoot, title: "Project",
      });
      writeFileSync(join(workspaceRoot, "opencode.jsonc"),
        '{"mcp":{"demo":{"type":"local","command":["example","secret-argument"]}}} // comment');
      writeFileSync(join(workspaceRoot, "CLAUDE.md"), "private worker instructions");
      mkdirSync(join(workspaceRoot, ".agents/workflows"), { recursive: true });
      writeFileSync(join(workspaceRoot, ".agents/workflows/check.md"), "private worker workflow");
      const report = await gateway.sessionService.projectConfig(id);
      if (!report.ok) throw new Error(report.error);
      expect(JSON.stringify(report)).not.toContain("secret-argument");
      const server = report.report.servers[0]!;
      expect(server.status).toBe("available");
      const change = await gateway.sessionService.projectConfig(id, { id: server.id, enabled: true });
      if (!change.ok) throw new Error(change.error);
      expect(change.report.servers[0]?.status).toBe("approved");
      const rule = change.report.resources.find(r => r.name === "CLAUDE.md");
      if (!rule?.id) throw new Error("Missing rule");
      const approved = await gateway.sessionService.projectConfig(id, { id: rule.id, enabled: true });
      if (!approved.ok) throw new Error(approved.error);
      expect(JSON.stringify(approved)).not.toContain("private worker instructions");
      expect(approved.report.resources.find(r => r.id === rule.id)?.status).toBe("approved");
      const revoked = await gateway.sessionService.projectConfig(id, { id: server.id, enabled: false });
      if (!revoked.ok) throw new Error(revoked.error);
      expect(revoked.report.resources.find(r => r.id === rule.id)?.status).toBe("approved");
      const workflow = revoked.report.resources.find(r => r.command === "/p-flow-check");
      if (!workflow?.id) throw new Error("Missing project workflow");
      const enabled = await gateway.sessionService.projectConfig(id, { id: workflow.id, enabled: true });
      expect(enabled.ok).toBe(true);
      expect(JSON.stringify(enabled)).not.toContain("private worker workflow");
      expect(acp.spawned).toHaveLength(0);
      const submitted = await gateway.turnService.submitPrompt({ sessionId: id, promptText: "worker test" });
      expect(submitted.status).toBe("started");
      await waitUntil(() => gateway.turnService.listTurns(id).some(turn => turn.phase === "done"));
      expect(acp.spawned[0]?.prompts[0]).toContain("private worker instructions");
      const saved = JSON.stringify(gateway.turnService.listTurns(id));
      expect(saved).toContain("worker test");
      expect(saved).not.toContain("private worker instructions");
      expect(acp.spawned[0]?.prompts[0]).not.toContain("private worker workflow");
      await gateway.turnService.submitPrompt({ sessionId: id, promptText: "/p-flow-check test" });
      await waitUntil(() => gateway.turnService.listTurns(id).filter(t => t.phase === "done").length === 2);
      expect(acp.spawned[0]?.prompts[1]).toContain("private worker workflow");
      expect(acp.spawned[0]?.prompts[1]).toContain("private worker instructions");
      expect(gateway.turnService.listTurns(id)[0]?.userPrompt).toBe("/p-flow-check test");
    } finally {
      await gateway.stop();
      await worker.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("waits for a late worker before marking turns interrupted or consuming the durable queue", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tele-bot-late-worker-"));
    const socketPath = join(tmp, "acp-worker.sock");
    const dbPath = join(tmp, "data", "tele_bot.sqlite");
    const config = createTestConfig(tmp, socketPath);
    const acp = new FakeAcpController();
    const gateway = createAppContainer({ config, dbPath });
    let worker: AcpWorkerServer | undefined;
    try {
      const { id } = gateway.repo.createSessionRecord({
        chatId: 1001,
        ownerUserId: 1001,
        threadId: 0,
        runtimeId: "antigravity-cli",
        workspaceRoot: config.workspaces.defaultWorkspace,
        title: "Worker startup",
      });
      const partial = gateway.repo.saveTurnRecord({
        sessionId: id,
        userPrompt: "earlier",
        answerMarkdown: "partial",
        thoughtText: "",
        tools: [],
        plan: [],
        modelLabel: "test",
        thinkingLabel: "",
        modeLabel: "",
        phase: "answering",
        elapsedSec: 1,
      });
      gateway.repo.enqueuePendingPrompt({
        sessionId: id,
        requestId: "late-1",
        mode: "follow_up",
        promptText: "run once",
        displayPrompt: "run once",
      });
      await gateway.start();
      expect(gateway.sessionMetrics.read(id)).toMatchObject({ worker: "disconnected", queued: 1, recent: [] });
      expect(gateway.repo.listPendingPrompts(id)).toHaveLength(1);
      expect(gateway.repo.getTurnById(partial.id)?.phase).toBe("answering");

      worker = new AcpWorkerServer({ config, socketPath, dbPath, acpClientFactory: acp.createFactory() });
      await worker.start();
      await waitUntil(() => gateway.turnService.listTurns(id).some((turn) => turn.phase === "done"));
      expect(gateway.repo.getTurnById(partial.id)?.phase).toBe("interrupted");
      expect(gateway.repo.listPendingPrompts(id)).toHaveLength(0);
      expect(acp.spawned.flatMap((client) => client.prompts)).toEqual(["run once"]);
      await waitUntil(() => !gateway.turnService.isSessionTurnRunning(id));
      const traces = gateway.sessionMetrics.read(id).traces;
      expect(traces).toHaveLength(1);
      const span = (name: string) => traces?.[0]?.spans.find(s => s.name === name);
      expect(span("queue.wait")).toBeDefined();
      expect(span("worker.run")).toBeDefined();
      expect(span("worker.run")?.parentSpanId).toBe(span("gateway.turn")?.spanId);
      expect(span("acp.run")?.parentSpanId).toBe(span("worker.run")?.spanId);
      expect(span("worker.dispatch")?.status).toBe("ok");
      expect(gateway.sessionMetrics.read(id)).toMatchObject({
        worker: "connected", queued: 0, recent: [{ outcome: "done" }],
      });
    } finally {
      await gateway.stop();
      await worker?.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("survives mid-turn gateway restart, buffers missed chunks while gateway is down, and streams live continuation to WebSocket", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tele-bot-worker-dur-"));
    const socketPath = join(tmp, "acp-worker.sock");
    const dbPath = join(tmp, "data", "tele_bot.sqlite");
    const config = createTestConfig(tmp, socketPath);

    const emitRef: { fn?: (params: any) => void } = {};
    const promptStarted = createDeferred<void>();
    const releasePrompt = createDeferred<void>();
    let cancelCount = 0;

    const acpClientFactory = (opts: any): AcpClientLike => {
      emitRef.fn = opts.callbacks?.onSessionUpdate;
      return {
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
        createSession: async () =>
          ({
            ok: true,
            value: {
              sessionId: "acp-durable-1",
              configOptions: [],
              restoreMethod: "new",
              prompt: async (_text: string) => {
                emitRef.fn?.({
                  sessionId: "acp-durable-1",
                  update: {
                    sessionUpdate: "agent_thought_chunk",
                    content: { type: "text", text: "Thinking step 1." },
                  },
                });
                emitRef.fn?.({
                  sessionId: "acp-durable-1",
                  update: {
                    sessionUpdate: "tool_call",
                    toolCallId: "tool-1",
                    title: "Read config.ts",
                    kind: "read",
                    status: "in_progress",
                  },
                });
                emitRef.fn?.({
                  sessionId: "acp-durable-1",
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "Part 1 before restart. " },
                  },
                });
                promptStarted.resolve();
                await releasePrompt.promise;
                emitRef.fn?.({
                  sessionId: "acp-durable-1",
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "Part 3 live after restart!" },
                  },
                });
                return { ok: true, value: { stopReason: "end_turn" } };
              },
              cancel: async () => {
                cancelCount += 1;
                return { ok: true, value: undefined };
              },
              setConfigOption: async () => ({ ok: true, value: [] }),
            },
          }) as any,
        getQuota: async () => null,
        getAvailableCommands: () => [],
        disconnect: async () => undefined,
      };
    };

    const worker = new AcpWorkerServer({ config, socketPath, dbPath, acpClientFactory });
    await worker.start();

    let gw1: ReturnType<typeof createAppContainer> | null = null;
    let gw2: ReturnType<typeof createAppContainer> | null = null;

    try {
      // 1. Start Gateway #1 and trigger a long-running ACP turn
      gw1 = createAppContainer({ config, dbPath });
      await gw1.start();

      const created = await gw1.sessionService.createIsolatedSession({
        chatId: 1001,
        userId: 1001,
        currentThreadId: 0,
        isPrivateChat: true,
        runtimeId: "antigravity-cli",
        workspacePath: config.workspaces.defaultWorkspace,
        notifyTelegram: false,
      });
      expect(created.ok).toBe(true);
      if (!created.ok) throw new Error(created.error);
      const sessionId = created.record.id;

      const submitRes = await gw1.turnService.submitPrompt({
        sessionId,
        promptText: "Long durable task",
      });
      expect(submitRes.status).toBe("started");
      await promptStarted.promise;
      expect(worker.getActiveTurnCount()).toBe(1);
      // The worker can stay silent for a long time after the last progress frame.
      // A cached pre-prompt snapshot must not tell the browser to stop the live turn.
      expect((await gw1.sessionService.getSessionState(sessionId))?.isTurnRunning).toBe(true);
      const boot = gw1.sessionService.getBootstrapData({ id: 1001 }, { sessionId });
      expect(boot.initialSessionState?.isTurnRunning).toBe(true);
      expect(boot.sessions.find((s) => s.id === sessionId)?.isTurnRunning).toBe(true);

      // 2. Gracefully stop Gateway #1 MID-TURN — must finish fast WITHOUT killing worker turn
      const stopStart = Date.now();
      const stopRes = await gw1.gracefulStop({ drainTimeoutMs: 120_000 });
      const stopElapsed = Date.now() - stopStart;
      gw1 = null;

      expect(stopRes.drained).toBe(true);
      expect(stopElapsed).toBeLessThan(3000);
      expect(cancelCount).toBe(0);
      expect(worker.getActiveTurnCount()).toBe(1);

      // 3. Emit chunk #2 while ZERO gateways are running!
      emitRef.fn?.({
        sessionId: "acp-durable-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Part 2 during downtime. " },
        },
      });

      emitRef.fn?.({
        sessionId: "acp-durable-1",
        update: { sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "completed" },
      });

      // 4. Boot Gateway #2 on same SQLite + same worker socket — must re-attach seamlessly
      gw2 = createAppContainer({ config, dbPath });
      await gw2.start();
      const port = gw2.httpServer.port!;

      await waitUntil(() => gw2!.turnService.isSessionTurnRunning(sessionId));

      // Connect a Mini App WebSocket client to Gateway #2
      const wsEvents: any[] = [];
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?devBypass=1`);
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = (e) => reject(e);
      });
      ws.onmessage = (ev) => {
        wsEvents.push(JSON.parse(String(ev.data)));
      };

      await waitUntil(() => wsEvents.some((e) => e.type === "hello"));
      const helloEvt = wsEvents.find((e) => e.type === "hello");
      const activeStream = helloEvt.activeStreams?.find((s: any) => s.sessionId === sessionId);
      expect(activeStream).toBeDefined();
      expect(activeStream.answerMarkdown).toContain("Part 1 before restart.");
      expect(activeStream.answerMarkdown).toContain("Part 2 during downtime.");
      expect(activeStream.toolCount).toBe(1);
      expect(activeStream.tools[0].startedAt).toBeLessThanOrEqual(stopStart);
      expect(activeStream.tools[0].durationMs).toBeGreaterThanOrEqual(stopElapsed);
      expect(activeStream.tools[0].concurrencyAtStart).toBe(1);

      // 5. Release the ACP turn so Part 3 streams live to Gateway #2's WS client and finishes
      releasePrompt.resolve();

      await waitUntil(
        () =>
          !gw2!.turnService.isSessionTurnRunning(sessionId) &&
          wsEvents.some((e) => e.type === "turn_finished" && e.sessionId === sessionId),
      );

      expect((await gw2.sessionService.getSessionState(sessionId))?.isTurnRunning).toBe(false);
      const savedTurns = gw2.turnService.listTurns(sessionId, 10, 0);
      expect(savedTurns.length).toBe(1);
      expect(savedTurns[0].phase).toBe("done");
      expect(savedTurns[0].answerMarkdown).toContain("Part 1 before restart.");
      expect(savedTurns[0].answerMarkdown).toContain("Part 2 during downtime.");
      expect(savedTurns[0].answerMarkdown).toContain("Part 3 live after restart!");
      expect(savedTurns[0].thoughtText).toContain("Thinking step 1.");
      const recorded = gw2.sessionMetrics.read(sessionId).traces;
      expect(recorded).toHaveLength(1);
      const stages = recorded?.[0].spans ?? [];
      expect(stages.filter(s => s.name === "acp.tool")).toHaveLength(1);
      expect(stages.find(s => s.name === "gateway.turn")?.status).toBe("incomplete");
      expect(stages.find(s => s.name === "worker.run")?.status).toBe("ok");

      // Worker has been ACKed and cleaned up the finished turn
      await waitUntil(async () => (await gw2!.runtime.listRecoverableTurns!()).length === 0);

      ws.close();
    } finally {
      await gw1?.stop().catch(() => undefined);
      await gw2?.stop().catch(() => undefined);
      await worker.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("commits turn that finished during gateway downtime and drains queued follow-up on restart", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tele-bot-worker-fin-"));
    const socketPath = join(tmp, "acp-worker.sock");
    const dbPath = join(tmp, "data", "tele_bot.sqlite");
    const config = createTestConfig(tmp, socketPath);

    let emitUpdate: ((params: any) => void) | null = null;
    const turn1Started = createDeferred<void>();
    const releaseTurn1 = createDeferred<void>();
    const seenPrompts: string[] = [];

    const acpClientFactory = (opts: any): AcpClientLike => {
      emitUpdate = opts.callbacks?.onSessionUpdate ?? null;
      return {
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
        createSession: async () =>
          ({
            ok: true,
            value: {
              sessionId: "acp-durable-2",
              configOptions: [],
              restoreMethod: "new",
              prompt: async (text: string) => {
                seenPrompts.push(text);
                if (seenPrompts.length === 1) {
                  turn1Started.resolve();
                  await releaseTurn1.promise;
                  emitUpdate?.({
                    sessionId: "acp-durable-2",
                    update: {
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "Turn 1 completed while gateway was down!" },
                    },
                  });
                } else {
                  emitUpdate?.({
                    sessionId: "acp-durable-2",
                    update: {
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "Turn 2 follow-up completed!" },
                    },
                  });
                }
                return { ok: true, value: { stopReason: "end_turn" } };
              },
              cancel: async () => ({ ok: true, value: undefined }),
              setConfigOption: async () => ({ ok: true, value: [] }),
            },
          }) as any,
        getQuota: async () => null,
        getAvailableCommands: () => [],
        disconnect: async () => undefined,
      };
    };

    const worker = new AcpWorkerServer({ config, socketPath, dbPath, acpClientFactory });
    await worker.start();

    let gw1: ReturnType<typeof createAppContainer> | null = null;
    let gw2: ReturnType<typeof createAppContainer> | null = null;

    try {
      gw1 = createAppContainer({ config, dbPath });
      await gw1.start();

      const created = await gw1.sessionService.createIsolatedSession({
        chatId: 1001,
        userId: 1001,
        currentThreadId: 0,
        isPrivateChat: true,
        runtimeId: "antigravity-cli",
        workspacePath: config.workspaces.defaultWorkspace,
        notifyTelegram: false,
      });
      if (!created.ok) throw new Error(created.error);
      const sessionId = created.record.id;

      await gw1.turnService.submitPrompt({ sessionId, promptText: "Turn 1" });
      await turn1Started.promise;

      // Queue Turn 2 before stopping Gateway #1
      const q2 = await gw1.turnService.submitPrompt({
        sessionId,
        promptText: "Queued Follow-up 2",
        whenBusy: "follow_up",
      });
      expect(q2.status).toBe("queued");

      // Stop Gateway #1
      await gw1.gracefulStop();
      gw1 = null;

      // Turn 1 finishes while NO gateway is running!
      releaseTurn1.resolve();
      await waitUntil(() => worker.getActiveTurnCount() === 0);

      // Start Gateway #2 -> must commit Turn 1 AND automatically drain Turn 2!
      gw2 = createAppContainer({ config, dbPath });
      await gw2.start();

      await waitUntil(
        () =>
          !gw2!.turnService.isSessionTurnRunning(sessionId) &&
          gw2!.turnService.listTurns(sessionId, 10, 0).length === 2,
      );

      const turns = gw2.turnService.listTurns(sessionId, 10, 0);
      expect(turns.map((t) => t.phase)).toEqual(["done", "done"]);
      expect(turns.some((t) => t.answerMarkdown.includes("Turn 1 completed while gateway was down!"))).toBe(true);
      expect(turns.some((t) => t.answerMarkdown.includes("Turn 2 follow-up completed!"))).toBe(true);
      expect(seenPrompts).toEqual(["Turn 1", "Queued Follow-up 2"]);
    } finally {
      await gw1?.stop().catch(() => undefined);
      await gw2?.stop().catch(() => undefined);
      await worker.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("preserves pending permission prompts across gateway restart and resolves them on new gateway", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tele-bot-worker-perm-"));
    const socketPath = join(tmp, "acp-worker.sock");
    const dbPath = join(tmp, "data", "tele_bot.sqlite");
    const config = createTestConfig(tmp, socketPath);
    config.session.defaultApprovalMode = "ask";

    let requestPerm: ((payload: any) => Promise<any>) | null = null;
    let emitUpdate: ((params: any) => void) | null = null;
    let permOutcome: any = null;
    const permRequested = createDeferred<void>();

    const acpClientFactory = (opts: any): AcpClientLike => {
      requestPerm = opts.callbacks?.onPermissionRequest ?? null;
      emitUpdate = opts.callbacks?.onSessionUpdate ?? null;
      return {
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
        createSession: async () =>
          ({
            ok: true,
            value: {
              sessionId: "acp-durable-perm",
              configOptions: [],
              restoreMethod: "new",
              prompt: async () => {
                const p = requestPerm?.({
                  sessionId: "acp-durable-perm",
                  toolCall: { id: "tc-rm", title: "Run deploy", kind: "execute" },
                  params: {
                    options: [
                      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
                      { optionId: "reject_once", name: "Deny", kind: "reject_once" },
                    ],
                  },
                });
                permRequested.resolve();
                permOutcome = await p;
                emitUpdate?.({
                  sessionId: "acp-durable-perm",
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: {
                      type: "text",
                      text: `Permission resolved: ${permOutcome?.optionId ?? permOutcome?.outcome}`,
                    },
                  },
                });
                return { ok: true, value: { stopReason: "end_turn" } };
              },
              cancel: async () => ({ ok: true, value: undefined }),
              setConfigOption: async () => ({ ok: true, value: [] }),
            },
          }) as any,
        getQuota: async () => null,
        getAvailableCommands: () => [],
        disconnect: async () => undefined,
      };
    };

    const worker = new AcpWorkerServer({ config, socketPath, dbPath, acpClientFactory });
    await worker.start();

    let gw1: ReturnType<typeof createAppContainer> | null = null;
    let gw2: ReturnType<typeof createAppContainer> | null = null;

    try {
      gw1 = createAppContainer({ config, dbPath });
      await gw1.start();

      const created = await gw1.sessionService.createIsolatedSession({
        chatId: 1001,
        userId: 1001,
        currentThreadId: 0,
        isPrivateChat: true,
        runtimeId: "antigravity-cli",
        workspacePath: config.workspaces.defaultWorkspace,
        notifyTelegram: false,
      });
      if (!created.ok) throw new Error(created.error);
      const sessionId = created.record.id;

      await gw1.turnService.submitPrompt({ sessionId, promptText: "Run deploy" });
      await permRequested.promise;
      await waitUntil(() => gw1!.permissionService.listPendingForSession(sessionId, 1001).length === 1);

      // Restart gateway BEFORE user answers the permission card
      await gw1.gracefulStop();
      gw1 = null;

      gw2 = createAppContainer({ config, dbPath });
      await gw2.start();

      await waitUntil(() => gw2!.permissionService.listPendingForSession(sessionId, 1001).length === 1);
      const pending = gw2.permissionService.listPendingForSession(sessionId, 1001)[0];

      const resp = gw2.permissionService.respondToPermission(
        sessionId,
        pending.token,
        { optionId: "allow_once" },
        1001,
      );
      expect(resp.ok).toBe(true);

      await waitUntil(() => {
        const turns = gw2!.turnService.listTurns(sessionId, 10, 0);
        return !gw2!.turnService.isSessionTurnRunning(sessionId) && turns[0]?.phase === "done";
      });

      expect(permOutcome).toEqual({ outcome: "selected", optionId: "allow_once" });
      const turns = gw2.turnService.listTurns(sessionId, 10, 0);
      expect(turns[0].answerMarkdown).toContain("Permission resolved: allow_once");
    } finally {
      await gw1?.stop().catch(() => undefined);
      await gw2?.stop().catch(() => undefined);
      await worker.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("handles >1MB base64 images over Unix socket without partial-write truncation or RPC timeout", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tele-bot-worker-bigframe-"));
    const socketPath = join(tmp, "acp-worker.sock");
    const dbPath = join(tmp, "data", "tele_bot.sqlite");
    const config = createTestConfig(tmp, socketPath);

    let emitUpdate: ((params: any) => void) | null = null;
    let receivedImageBytes = 0;
    const largeImageBase64 = "A".repeat(1_200_000); // > 5x Linux AF_UNIX SO_SNDBUF (~212 KB)
    const largeAnswerChunk = "Z".repeat(600_000);

    const acpClientFactory = (opts: any): AcpClientLike => {
      emitUpdate = opts.callbacks?.onSessionUpdate ?? null;
      return {
        isConnected: true,
        currentStatus: "connected",
        initializeResponse: {
          protocolVersion: 1,
          agentCapabilities: { promptCapabilities: { image: true } },
        } as any,
        resourceReport: null,
        connect: async () => ({
          ok: true,
          value: {
            status: "connected" as const,
            init: {
              protocolVersion: 1,
              agentCapabilities: { promptCapabilities: { image: true } },
            } as any,
          },
        }),
        createSession: async () =>
          ({
            ok: true,
            value: {
              sessionId: "acp-big-1",
              configOptions: [],
              prompt: async (_text: string, promptOpts?: { images?: Array<{ data: string }> }) => {
                receivedImageBytes = promptOpts?.images?.[0]?.data.length ?? 0;
                emitUpdate?.({
                  sessionId: "acp-big-1",
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: largeAnswerChunk },
                  },
                });
                return { ok: true, value: { stopReason: "end_turn" } };
              },
              cancel: async () => ({ ok: true, value: undefined }),
              setConfigOption: async () => ({ ok: true, value: [] }),
            },
          }) as any,
        getQuota: async () => null,
        getAvailableCommands: () => [],
        disconnect: async () => undefined,
      };
    };

    const worker = new AcpWorkerServer({ config, socketPath, dbPath, acpClientFactory });
    await worker.start();
    const gw = createAppContainer({ config, dbPath });

    try {
      await gw.start();
      const created = await gw.sessionService.createIsolatedSession({
        chatId: 1001,
        userId: 1001,
        currentThreadId: 0,
        isPrivateChat: true,
        runtimeId: "antigravity-cli",
        workspacePath: config.workspaces.defaultWorkspace,
        notifyTelegram: false,
      });
      if (!created.ok) throw new Error(created.error);
      const sessionId = created.record.id;

      const submitted = await gw.turnService.submitPrompt({
        sessionId,
        promptText: "Analyze large screenshot",
        images: [{ mimeType: "image/jpeg", data: largeImageBase64 }],
      });
      expect(submitted.status).toBe("started");

      await waitUntil(() => {
        const turns = gw.turnService.listTurns(sessionId, 10, 0);
        return !gw.turnService.isSessionTurnRunning(sessionId) && turns[0]?.phase === "done";
      });

      expect(receivedImageBytes).toBe(largeImageBase64.length);
      const turns = gw.turnService.listTurns(sessionId, 10, 0);
      expect(turns[0].answerMarkdown.length).toBe(largeAnswerChunk.length);
    } finally {
      await gw.stop().catch(() => undefined);
      await worker.stop();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
