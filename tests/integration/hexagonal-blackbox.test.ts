import { describe, expect, test } from "bun:test";
import type { TurnRecord } from "../../src/domain/models";
import type { BootstrapResponseDto, SessionSummaryDto } from "../../src/shared/contracts";
import { computeReconnectInvalidations } from "../../webapp/src/lib/realtime-sync";
import { createIntegrationHarness } from "./harness";

describe("Hexagonal black-box end-to-end integration tests", () => {
  test("Mini App bootstrap restores the last chosen conversation and honors explicit links", async () => {
    const h = await createIntegrationHarness();
    try {
      await h.sendTelegramMessage(h.ownerId, `/new antigravity-cli ${h.wsA}`);
      const [first] = h.container.repo.listSessions({ chatId: h.ownerId });
      await h.sendTelegramMessage(h.ownerId, `/new antigravity-cli ${h.wsB}`);
      const second = h.container.repo.listSessions({ chatId: h.ownerId }).find((s) => s.id !== first.id);
      if (!second) throw new Error("Second session was not created");

      const saved = await h.apiFetch(`/api/sessions/${first.id}`, {
        method: "PATCH",
        body: JSON.stringify({ setActive: true }),
      });
      expect(saved.status).toBe(200);

      const linked = await h.apiFetch(`/api/bootstrap?sessionId=${second.id}`);
      expect(linked.status).toBe(200);
      expect(((await linked.json()) as BootstrapResponseDto).initialSessionId).toBe(second.id);

      const reopened = await h.apiFetch("/api/bootstrap");
      expect(reopened.status).toBe(200);
      expect(((await reopened.json()) as BootstrapResponseDto).initialSessionId).toBe(first.id);
    } finally {
      await h.dispose();
    }
  });

  test("1. Telegram /new creates isolated Topic -> streaming turn persists SQLite turns and syncs to Mini App & WS", async () => {
    const h = await createIntegrationHarness();
    try {
      const ws = await h.connectWs();

      await h.sendTelegramMessage(h.ownerId, `/new antigravity-cli ${h.wsA}`);

      const sessions = h.container.repo.listSessions({ chatId: h.ownerId });
      expect(sessions).toHaveLength(1);
      const s = sessions[0];
      expect(s.threadId).toBeGreaterThan(0);
      expect(s.workspaceRoot).toBe(h.wsA);
      expect(h.apiCalls.some((c) => c.method === "createForumTopic")).toBe(true);
      expect(h.apiCalls.some((c) => c.method === "sendWidget" || c.method === "pinChatMessage")).toBe(true);

      h.acp.nextScript = {
        sessionTitle: "Repo Overview",
        thoughtText: "Scanning repository structure...",
        toolCall: { id: "tc-read", title: "read_file README.md", kind: "read", detail: "ok" },
        answerChunks: ["# Report\n\n", "All modules verified."],
        usage: { used: 1200, size: 32000 },
      };

      await h.sendTelegramMessage(h.ownerId, "请总结仓库结构", s.threadId);

      // Verify WS observed turn_delta and turn_finished
      const deltaEv = await ws.waitForEvent((e) => e.type === "turn_delta");
      expect(deltaEv.type).toBe("turn_delta");
      const finishEv = await ws.waitForEvent((e) => e.type === "turn_finished");
      expect(finishEv.type).toBe("turn_finished");
      await h.waitForSessionIdle(s.id);
      ws.close();

      // Verify Telegram streaming drafts & final rich message delivery
      expect(h.apiCalls.some((c) => c.method === "sendRichMessageDraft")).toBe(true);
      expect(
        h.apiCalls.some(
          (c) =>
            c.method === "sendRichMessage" &&
            Number(c.payload.message_thread_id ?? 0) === s.threadId,
        ),
      ).toBe(true);

      // Verify Mini App REST endpoints observe the exact persisted turn
      const bootRes = await h.apiFetch("/api/bootstrap");
      expect(bootRes.status).toBe(200);
      const boot = (await bootRes.json()) as BootstrapResponseDto;
      expect(boot.sessions[0].displayTitle).toBe("Repo Overview");

      const turnsRes = await h.apiFetch(`/api/sessions/${s.id}/turns`);
      const turnsJson = (await turnsRes.json()) as { turns: TurnRecord[] };
      expect(turnsJson.turns).toHaveLength(1);
      expect(turnsJson.turns[0].answerMarkdown).toBe("# Report\n\nAll modules verified.");
      expect(turnsJson.turns[0].thoughtText).toBe("Scanning repository structure...");

      const detailRes = await h.apiFetch(`/api/turns/${turnsJson.turns[0].id}`);
      expect(detailRes.status).toBe(200);
    } finally {
      await h.dispose();
    }
  });

  test("2. Mini App POST /prompt streams live, hydrates late WS hello.activeStreams, and clears cleanly", async () => {
    const h = await createIntegrationHarness();
    try {
      h.failDrafts = true; // Simulate client/method lacking rich drafts; WS stream must STILL flow

      const createRes = await h.apiFetch("/api/sessions", {
        method: "POST",
        body: JSON.stringify({ runtimeId: "antigravity-cli", workspacePath: h.wsA }),
      });
      expect(createRes.status).toBe(200);
      const created = (await createRes.json()) as { session: SessionSummaryDto };

      const liveWs = await h.connectWs();

      h.acp.resetGate();
      h.acp.nextScript = {
        thoughtText: "Deep analysis step...",
        answerChunks: ["Partial streaming markdown"],
        waitForGate: true,
      };

      const promptRes = await h.apiFetch(`/api/sessions/${created.session.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ prompt: "Analyze architecture" }),
      });
      expect(promptRes.status).toBe(202);

      await h.acp.waitUntilGateEntered();
      const thoughtDeltaEv = await liveWs.waitForEvent(
        (e) =>
          e.type === "turn_delta" &&
          Boolean(e.payload.incremental) &&
          e.payload.thoughtDelta === "Deep analysis step...",
      );
      expect(thoughtDeltaEv.type).toBe("turn_delta");
      const liveDeltas = liveWs.events.filter((e) => e.type === "turn_delta");
      const startedAt = liveDeltas[0]?.payload.startedAt;
      expect(startedAt).toBeNumber();
      expect(liveDeltas.every((event) => event.payload.startedAt === startedAt)).toBe(true);

      // A quiet thinking interval does not resend the existing WebSocket snapshot.
      await Bun.sleep(2150);
      expect(liveWs.events.filter((e) => e.type === "turn_delta")).toHaveLength(liveDeltas.length);

      // Late-joining WS client must immediately observe accumulated thoughtText in `hello.activeStreams`
      const lateWs = await h.connectWs();
      const helloEv = lateWs.events.find((e) => e.type === "hello");
      expect(helloEv?.type).toBe("hello");
      if (helloEv?.type === "hello") {
        expect(helloEv.activeStreams?.length).toBe(1);
        expect(helloEv.activeStreams?.[0].sessionId).toBe(created.session.id);
        expect(helloEv.activeStreams?.[0].userPrompt).toBe("Analyze architecture");
        expect(helloEv.activeStreams?.[0].thoughtText).toBe("Deep analysis step...");
        expect(helloEv.activeStreams?.[0].startedAt).toBe(startedAt);
        expect(helloEv.activeStreams?.[0].elapsedSec).toBeGreaterThanOrEqual(2);
      }

      h.acp.releaseGate();
      await liveWs.waitForEvent(
        (e) =>
          e.type === "turn_delta" &&
          Boolean(e.payload.incremental) &&
          e.payload.answerDelta === "Partial streaming markdown",
      );
      const finished = await lateWs.waitForEvent((e) => e.type === "turn_finished");
      expect(finished.type === "turn_finished" ? finished.turn?.elapsedSec : undefined)
        .toBeGreaterThanOrEqual(2);
      liveWs.close();
      lateWs.close();

      // Reconnecting WS after completion must see 0 activeStreams
      const afterWs = await h.connectWs();
      const afterHello = afterWs.events.find((e) => e.type === "hello");
      if (afterHello?.type === "hello") {
        expect(afterHello.activeStreams ?? []).toHaveLength(0);
      }
      afterWs.close();
    } finally {
      await h.dispose();
    }
  });

  test("3. Cross-channel Rename, Config (model/approval/showThinking), and Quota refresh synchronize across adapters", async () => {
    const h = await createIntegrationHarness();
    try {
      const ws = await h.connectWs();
      await h.sendTelegramMessage(h.ownerId, `/new antigravity-cli ${h.wsA}`);
      const session = h.container.repo.listSessions({ chatId: h.ownerId })[0];

      // Rename from Mini App PATCH -> updates DB & Telegram forum topic title
      const renameRes = await h.apiFetch(`/api/sessions/${session.id}`, {
        method: "PATCH",
        body: JSON.stringify({ customTitle: "Architecture Audit" }),
      });
      expect(renameRes.status).toBe(200);
      expect(
        h.apiCalls.some(
          (c) =>
            c.method === "editForumTopic" &&
            String(c.payload.name ?? "").includes("Architecture Audit"),
        ),
      ).toBe(true);

      // Config change from Mini App -> forwards to ACP client
      const cfgRes = await h.apiFetch(`/api/sessions/${session.id}/config`, {
        method: "POST",
        body: JSON.stringify({
          configId: "model",
          value: "claude-opus-5.5",
          approvalMode: "auto_readonly",
          showThinking: true,
        }),
      });
      expect(cfgRes.status).toBe(200);
      expect(h.acp.spawned[0].configUpdates).toContainEqual({
        configId: "model",
        value: "claude-opus-5.5",
      });

      // Quota refresh -> emits WS quota_updated
      const quotaRes = await h.apiFetch(`/api/sessions/${session.id}/quota/refresh`, {
        method: "POST",
      });
      expect(quotaRes.status).toBe(200);
      await ws.waitForEvent((e) => e.type === "quota_updated");

      // Rename via Telegram /rename command
      await h.sendTelegramMessage(h.ownerId, "/rename Hex Core", session.threadId);
      const updated = h.container.repo.getSessionById(session.id)!;
      expect(updated.customTitle).toBe("Hex Core");

      ws.close();
    } finally {
      await h.dispose();
    }
  });

  test("4. Strict per-topic isolation spawns separate ACP clients and keeps turn histories separate", async () => {
    const h = await createIntegrationHarness();
    try {
      await h.sendTelegramMessage(h.ownerId, `/new antigravity-cli ${h.wsA}`);
      await h.sendTelegramMessage(h.ownerId, `/new opencode ${h.wsB}`);

      const sessions = h.container.repo.listSessions({ chatId: h.ownerId });
      expect(sessions).toHaveLength(2);
      expect(h.acp.spawned).toHaveLength(2);
      expect(h.acp.spawned[0].cwd).not.toBe(h.acp.spawned[1].cwd);
      expect(h.acp.spawned[0].acpSessionId).not.toBe(h.acp.spawned[1].acpSessionId);

      const sAlpha = sessions.find((s) => s.workspaceRoot === h.wsA)!;
      const sBeta = sessions.find((s) => s.workspaceRoot === h.wsB)!;

      h.acp.nextScript = { answerChunks: ["Alpha only answer"] };
      await h.sendTelegramMessage(h.ownerId, "Prompt for alpha", sAlpha.threadId);
      await h.waitForSessionIdle(sAlpha.id);

      h.acp.nextScript = { answerChunks: ["Beta only answer"] };
      await h.sendTelegramMessage(h.ownerId, "Prompt for beta", sBeta.threadId);
      await h.waitForSessionIdle(sBeta.id);

      const turnsAlpha = h.container.repo.listTurnsBySession(sAlpha.id);
      const turnsBeta = h.container.repo.listTurnsBySession(sBeta.id);
      expect(turnsAlpha).toHaveLength(1);
      expect(turnsBeta).toHaveLength(1);
      expect(turnsAlpha[0].answerMarkdown).toBe("Alpha only answer");
      expect(turnsBeta[0].answerMarkdown).toBe("Beta only answer");
    } finally {
      await h.dispose();
    }
  });

  test("5. Interactive permission approval (ask mode) & cancellation via Mini App /stop and Telegram stopped_message_generation", async () => {
    const h = await createIntegrationHarness({ approvalMode: "ask" });
    try {
      await h.sendTelegramMessage(h.ownerId, `/new antigravity-cli ${h.wsA}`);
      const session = h.container.repo.listSessions({ chatId: h.ownerId })[0];

      // Part A: Ask-mode permission prompt -> approve via callback_query
      h.acp.nextScript = {
        toolCall: { id: "tc-perm", title: "rm -rf /tmp/demo", kind: "execute", requirePermission: true },
        answerChunks: ["Executed after approval."],
      };

      await h.sendTelegramMessage(h.ownerId, "Run command", session.threadId);

      // Wait until Telegram permission inline keyboard is emitted
      let permCallbackData = "";
      for (let i = 0; i < 40; i++) {
        for (const call of h.apiCalls) {
          const markup = call.payload.reply_markup as
            | { inline_keyboard?: Array<Array<{ callback_data?: string }>> }
            | undefined;
          const flat = markup?.inline_keyboard?.flat() ?? [];
          const hit = flat.find((b) => b.callback_data?.startsWith("perm:") && !b.callback_data.endsWith(":cancel"));
          if (hit?.callback_data) {
            permCallbackData = hit.callback_data;
            break;
          }
        }
        if (permCallbackData) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(permCallbackData).toMatch(/^perm:/);

      await h.clickTelegramCallback(h.ownerId, permCallbackData, 999, session.threadId);
      await h.waitForSessionIdle(session.id);

      const afterPermTurns = h.container.repo.listTurnsBySession(session.id);
      expect(afterPermTurns[0].answerMarkdown).toBe("Executed after approval.");

      // Part B: Cancellation via Mini App POST /stop
      h.acp.resetGate();
      h.acp.nextScript = { answerChunks: ["Should not finish"], waitForGate: true };
      const ws = await h.connectWs();

      await h.apiFetch(`/api/sessions/${session.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ prompt: "Long task to stop" }),
      });
      await h.acp.waitUntilGateEntered();

      const stopRes = await h.apiFetch(`/api/sessions/${session.id}/stop`, { method: "POST" });
      expect(stopRes.status).toBe(200);
      await ws.waitForEvent((e) => e.type === "turn_finished");
      ws.close();

      expect(h.acp.spawned[0].cancelledCount).toBe(1);
      const turnsAfterStop = h.container.repo.listTurnsBySession(session.id);
      expect(turnsAfterStop[0].phase).toBe("stopped");
    } finally {
      await h.dispose();
    }
  });

  test("6. Security allowlist, tunnel devBypass block, workspace sandbox, webhook secret, and archive lifecycle", async () => {
    const h = await createIntegrationHarness({ webhookSecret: "top-secret" });
    try {
      // Unauthorized Telegram user must produce zero session creation
      await h.sendTelegramMessage(99999999, `/new antigravity-cli ${h.wsA}`);
      expect(h.container.repo.listSessions()).toHaveLength(0);

      // Authorized creation
      await h.sendTelegramMessage(h.ownerId, `/new antigravity-cli ${h.wsA}`);
      const session = h.container.repo.listSessions()[0];

      // Non-allowlisted HTTP user -> 403
      const forbiddenApi = await h.apiFetch("/api/bootstrap", undefined, 99999999);
      expect(forbiddenApi.status).toBe(403);

      // Tunnel header blocks devBypass even on 127.0.0.1 -> 401
      const bypassTunnel = await fetch(`${h.baseUrl}/api/bootstrap`, {
        headers: { "x-dev-bypass": "1", "cf-ray": "123456-SJC" },
      });
      expect(bypassTunnel.status).toBe(401);

      // Workspace read OK vs traversal 403
      const okFile = await h.apiFetch(
        `/api/sessions/${session.id}/file?path=README.md`,
      );
      expect(okFile.status).toBe(200);
      const traversal = await h.apiFetch(
        `/api/sessions/${session.id}/file?path=../../etc/passwd`,
      );
      expect(traversal.status).toBe(403);

      // Webhook secret validation & alert delivery
      const badWh = await fetch(`${h.baseUrl}/webhook/notify`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-webhook-secret": "wrong" },
        body: JSON.stringify({ sessionId: session.id, message: "ping" }),
      });
      expect(badWh.status).toBe(401);

      const okWh = await fetch(`${h.baseUrl}/webhook/notify`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-webhook-secret": "top-secret" },
        body: JSON.stringify({ sessionId: session.id, title: "Deploy", message: "Success" }),
      });
      expect(okWh.status).toBe(200);
      expect(h.container.repo.listEventLogs(session.id).some((e) => e.kind === "alert:external")).toBe(
        true,
      );

      // Archive disconnects ACP, closes Telegram Topic, and returns 404 afterward
      const delRes = await h.apiFetch(`/api/sessions/${session.id}`, { method: "DELETE" });
      expect(delRes.status).toBe(200);
      expect(h.acp.spawned[0].disconnectedReasons).toContain("archived");
      expect(h.apiCalls.some((c) => c.method === "closeForumTopic")).toBe(true);

      const postDeleteState = await h.apiFetch(`/api/sessions/${session.id}/state`);
      expect(postDeleteState.status).toBe(404);
    } finally {
      await h.dispose();
    }
  });

  test("7. Sequential grammY polling handles ask-mode approval, per-session busy guard, and /stop without deadlock", async () => {
    const h = await createIntegrationHarness({ approvalMode: "ask" });
    try {
      await h.sendTelegramMessage(h.ownerId, `/new antigravity-cli ${h.wsA}`);
      const session = h.container.repo.listSessions({ chatId: h.ownerId })[0];

      // Part A: Simulate sequential polling (await each update in order) during ask-mode permission
      h.acp.nextScript = {
        toolCall: { id: "tc-seq", title: "npm test", kind: "execute", requirePermission: true },
        answerChunks: ["Sequential approval succeeded."],
      };

      await h.runSequentialUpdates([
        () => h.sendTelegramMessage(h.ownerId, "Run sequential command", session.threadId),
        async () => {
          let permCb = "";
          for (let i = 0; i < 40; i++) {
            for (const call of h.apiCalls) {
              const markup = call.payload.reply_markup as
                | { inline_keyboard?: Array<Array<{ callback_data?: string }>> }
                | undefined;
              const hit = markup?.inline_keyboard
                ?.flat()
                .find((b) => b.callback_data?.startsWith("perm:") && !b.callback_data.endsWith(":cancel"));
              if (hit?.callback_data) {
                permCb = hit.callback_data;
                break;
              }
            }
            if (permCb) break;
            await new Promise((r) => setTimeout(r, 15));
          }
          expect(permCb).toMatch(/^perm:/);
          await h.clickTelegramCallback(h.ownerId, permCb, 888, session.threadId);
        },
      ]);

      await h.waitForSessionIdle(session.id);
      expect(h.container.repo.listTurnsBySession(session.id)[0].answerMarkdown).toBe(
        "Sequential approval succeeded.",
      );

      // Part B: Gated long turn -> sequential duplicate message gets busy notice + /stop cancels immediately
      h.acp.resetGate();
      h.acp.nextScript = { answerChunks: ["Gated long answer"], waitForGate: true };

      const ws = await h.connectWs();
      await h.sendTelegramMessage(h.ownerId, "Start long task", session.threadId);
      await h.acp.waitUntilGateEntered();
      expect(h.container.turnService.isSessionTurnRunning(session.id)).toBe(true);

      // Duplicate prompt while running queues durably without spawning a 2nd concurrent prompt
      await h.sendTelegramMessage(h.ownerId, "Overlapping prompt", session.threadId);
      expect(h.acp.spawned[0].prompts).toHaveLength(2);
      expect(
        h.apiCalls.some((c) => JSON.stringify(c.payload).includes("正在执行上一轮任务")),
      ).toBe(true);
      expect(h.container.turnService.listQueuedPrompts(session.id)).toHaveLength(1);

      // Mini App POST /prompt with whenBusy=reject while running must return 409
      const conflictRes = await h.apiFetch(`/api/sessions/${session.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ prompt: "Overlapping from Mini App", whenBusy: "reject" }),
      });
      expect(conflictRes.status).toBe(409);

      // /stop handled immediately while ACP gate is still held (manual stop leaves queued item paused)
      await h.sendTelegramMessage(h.ownerId, "/stop", session.threadId);
      await ws.waitForEvent((e) => e.type === "turn_finished");
      await h.waitForSessionIdle(session.id);
      ws.close();

      expect(h.acp.spawned[0].cancelledCount).toBe(1);
      expect(h.container.repo.listTurnsBySession(session.id)[0].phase).toBe("stopped");
      expect(h.container.turnService.listQueuedPrompts(session.id)).toHaveLength(1);
    } finally {
      await h.dispose();
    }
  });

  test("8. Unbound existing Topic binds directly to current threadId without spawning a new Topic", async () => {
    const h = await createIntegrationHarness();
    try {
      const unboundThreadId = 777;

      // 1. User sends message inside an unbound Topic -> bot replies inside #777 with runtime picker
      await h.sendTelegramMessage(h.ownerId, "Hello in unbound topic", unboundThreadId);
      expect(h.container.repo.listSessions()).toHaveLength(0);
      expect(
        h.apiCalls.some(
          (c) =>
            (c.method === "sendRichMessage" || c.method === "sendMessage") &&
            Number(c.payload.message_thread_id ?? 0) === unboundThreadId &&
            JSON.stringify(c.payload).includes("直接绑定到当前话题"),
        ),
      ).toBe(true);

      // 2. Binding from inside #777 binds directly to #777 without calling createForumTopic
      const beforeCreateCount = h.apiCalls.filter((c) => c.method === "createForumTopic").length;
      await h.sendTelegramMessage(h.ownerId, `/new antigravity-cli ${h.wsA}`, unboundThreadId);
      const afterCreateCount = h.apiCalls.filter((c) => c.method === "createForumTopic").length;
      expect(afterCreateCount).toBe(beforeCreateCount);

      const bound = h.container.repo.getSessionByThread(h.ownerId, unboundThreadId)!;
      expect(bound).not.toBeNull();
      expect(bound.threadId).toBe(unboundThreadId);
      expect(bound.workspaceRoot).toBe(h.wsA);
      expect(
        h.apiCalls.some(
          (c) =>
            c.method === "editForumTopic" &&
            Number(c.payload.message_thread_id ?? 0) === unboundThreadId,
        ),
      ).toBe(true);

      // Subsequent prompt inside #777 runs directly in that bound session
      h.acp.nextScript = { answerChunks: ["Direct bind works!"] };
      await h.sendTelegramMessage(h.ownerId, "Run in bound topic", unboundThreadId);
      await h.waitForSessionIdle(bound.id);
      expect(h.container.repo.listTurnsBySession(bound.id)[0].answerMarkdown).toBe(
        "Direct bind works!",
      );

      // 3. Explicitly running /new while inside an ALREADY-bound Topic still creates a new isolated Topic
      await h.sendTelegramMessage(h.ownerId, `/new opencode ${h.wsB}`, unboundThreadId);
      expect(h.apiCalls.filter((c) => c.method === "createForumTopic").length).toBe(
        beforeCreateCount + 1,
      );
      expect(h.container.repo.listSessions({ chatId: h.ownerId })).toHaveLength(2);
    } finally {
      await h.dispose();
    }
  });

  test("9. Multi-user allowlist isolation scopes sessions, turns, workspace files, and WebSocket streams per user", async () => {
    const userA = 10001;
    const userB = 20002;
    const h = await createIntegrationHarness({
      ownerId: userA,
      extraAllowedUserIds: [userB],
    });
    try {
      const wsA = await h.connectWs(userA);
      const wsB = await h.connectWs(userB);

      // User A creates a session and completes a turn
      const createRes = await h.apiFetch(
        "/api/sessions",
        {
          method: "POST",
          body: JSON.stringify({ runtimeId: "antigravity-cli", workspacePath: h.wsA }),
        },
        userA,
      );
      expect(createRes.status).toBe(200);
      const { session: sessA } = (await createRes.json()) as { session: SessionSummaryDto };

      h.acp.resetGate();
      h.acp.nextScript = { answerChunks: ["User A private response"], waitForGate: true };
      const promptRes = await h.apiFetch(
        `/api/sessions/${sessA.id}/prompt`,
        { method: "POST", body: JSON.stringify({ prompt: "Secret A" }) },
        userA,
      );
      expect(promptRes.status).toBe(202);
      await h.acp.waitUntilGateEntered();
      await new Promise((r) => setTimeout(r, 30));

      // Late WS for User B sees ZERO activeStreams
      const lateWsB = await h.connectWs(userB);
      const lateHelloB = lateWsB.events.find((e) => e.type === "hello");
      expect(lateHelloB?.type).toBe("hello");
      if (lateHelloB?.type === "hello") {
        expect(lateHelloB.activeStreams ?? []).toHaveLength(0);
      }
      lateWsB.close();

      h.acp.releaseGate();
      await wsA.waitForEvent((e) => e.type === "turn_finished");
      await h.waitForSessionIdle(sessA.id);

      // User B must NOT receive any of User A's turn/session events
      expect(wsB.events.filter((e) => e.type !== "hello")).toHaveLength(0);

      // User B bootstrap/sessions list must be empty
      const bootB = (await (await h.apiFetch("/api/bootstrap", undefined, userB)).json()) as BootstrapResponseDto;
      expect(bootB.sessions).toHaveLength(0);

      // Cross-user REST endpoints must return 403
      const turnIdA = h.container.repo.listTurnsBySession(sessA.id)[0].id;
      expect((await h.apiFetch(`/api/sessions/${sessA.id}/state`, undefined, userB)).status).toBe(403);
      expect((await h.apiFetch(`/api/sessions/${sessA.id}/files`, undefined, userB)).status).toBe(403);
      expect((await h.apiFetch(`/api/turns/${turnIdA}`, undefined, userB)).status).toBe(403);
      expect(
        (
          await h.apiFetch(
            `/api/sessions/${sessA.id}/config`,
            { method: "POST", body: JSON.stringify({ showThinking: true }) },
            userB,
          )
        ).status,
      ).toBe(403);
      expect(
        (await h.apiFetch(`/api/sessions/${sessA.id}`, { method: "DELETE" }, userB)).status,
      ).toBe(403);

      wsA.close();
      wsB.close();
    } finally {
      await h.dispose();
    }
  });

  test("10. WS reconnect catch-up sync & failed session open still clears Mini App optimistic stream", async () => {
    // 1. Unit check for reconnect invalidation planner
    expect(
      computeReconnectInvalidations({
        isReconnect: false,
        previousStreams: [{ sessionId: "s1" }],
        nextActiveStreams: [],
        selectedSessionId: "s1",
      }),
    ).toEqual({ invalidateBootstrapAndSessions: false, sessionIdsToRefresh: [] });

    expect(
      computeReconnectInvalidations({
        isReconnect: true,
        previousStreams: [{ sessionId: "s-finished-offline" }, { sessionId: "s-still-running" }],
        nextActiveStreams: [{ sessionId: "s-still-running" }],
        selectedSessionId: "s-selected",
      }),
    ).toEqual({
      invalidateBootstrapAndSessions: true,
      sessionIdsToRefresh: ["s-selected", "s-finished-offline"],
    });

    const h = await createIntegrationHarness();
    try {
      await h.sendTelegramMessage(h.ownerId, `/new antigravity-cli ${h.wsA}`);
      const session = h.container.repo.listSessions({ chatId: h.ownerId })[0];

      // 2. Turn starts while WS is connected, finishes while WS is disconnected -> reconnect hello has empty activeStreams and REST turns has completed turn
      h.acp.resetGate();
      h.acp.nextScript = { answerChunks: ["Completed while WS offline"], waitForGate: true };

      const ws1 = await h.connectWs();
      const promptRes = await h.apiFetch(`/api/sessions/${session.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ prompt: "Offline completion test" }),
      });
      expect(promptRes.status).toBe(202);
      await h.acp.waitUntilGateEntered();
      await ws1.waitForEvent((e) => e.type === "turn_delta");
      ws1.close();

      h.acp.releaseGate();
      await h.waitForSessionIdle(session.id);

      const ws2 = await h.connectWs();
      const hello2 = ws2.events.find((e) => e.type === "hello");
      expect(hello2?.type).toBe("hello");
      if (hello2?.type === "hello") {
        expect(hello2.activeStreams ?? []).toHaveLength(0);
      }

      const turnsRes = await h.apiFetch(`/api/sessions/${session.id}/turns`);
      const turnsJson = (await turnsRes.json()) as { turns: TurnRecord[] };
      expect(turnsJson.turns[0].answerMarkdown).toBe("Completed while WS offline");

      // 3. Disconnected session where next connect() fails -> POST /prompt still emits turn_finished so UI optimistic state clears
      await h.container.sessionManager!.disconnectSession(session.id, "manual reconnect");
      h.acp.failNextConnect = "Simulated runtime spawn failure";

      const failedPromptRes = await h.apiFetch(`/api/sessions/${session.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ prompt: "Trigger connect failure" }),
      });
      expect(failedPromptRes.status).toBe(202);

      const finishedEv = await ws2.waitForEvent(
        (e) => e.type === "turn_finished" && e.sessionId === session.id,
      );
      expect(finishedEv.type).toBe("turn_finished");
      await h.waitForSessionIdle(session.id);

      ws2.close();
    } finally {
      await h.dispose();
    }
  });

  test("11. Durable follow-up queue, idempotent requestId, steer interruption, and queue management API/WS", async () => {
    const h = await createIntegrationHarness();
    try {
      const created = await h.container.sessionService.createIsolatedSession({
        chatId: h.ownerId,
        userId: h.ownerId,
        currentThreadId: 0,
        isPrivateChat: true,
        runtimeId: "antigravity-cli",
        workspacePath: h.wsA,
        notifyTelegram: false,
      });
      expect(created.ok).toBe(true);
      if (!created.ok) throw new Error(created.error);
      const session = created.record;

      const ws = await h.connectWs();

      // Start gated Turn #1
      h.acp.resetGate();
      h.acp.nextScript = { answerChunks: ["Turn 1 done"], waitForGate: true };
      const r1 = await h.apiFetch(`/api/sessions/${session.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ prompt: "Turn 1", requestId: "req-turn-1" }),
      });
      expect(r1.status).toBe(202);
      await h.acp.waitUntilGateEntered();

      const firstDelta = await ws.waitForEvent(e => e.type === "turn_delta");
      expect(firstDelta).toMatchObject({ payload: { requestId: "req-turn-1" } });
      const recovered = await h.connectWs();
      try {
        expect(recovered.events[0]).toMatchObject({
          type: "hello", activeStreams: [expect.objectContaining({ sessionId: session.id, requestId: "req-turn-1" })],
        });
      } finally {
        recovered.close();
      }

      // Retry same running requestId -> idempotent deduplication, NOT queued
      const r1Dup = await h.apiFetch(`/api/sessions/${session.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ prompt: "Turn 1", requestId: "req-turn-1" }),
      });
      expect(r1Dup.status).toBe(202);
      const r1DupJson = (await r1Dup.json()) as { status: string; deduplicated: boolean };
      expect(r1DupJson.status).toBe("started");
      expect(r1DupJson.deduplicated).toBe(true);

      // Enqueue Follow-up #2 and #3 while Turn #1 is running
      const r2 = await h.apiFetch(`/api/sessions/${session.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ prompt: "Follow-up A", requestId: "req-a", whenBusy: "follow_up" }),
      });
      expect(r2.status).toBe(202);
      const r2Json = (await r2.json()) as { queued: boolean; item: { id: string }; position: number };
      expect(r2Json.queued).toBe(true);
      expect(r2Json.position).toBe(1);

      // Deduplicate queued requestId
      const r2Dup = await h.apiFetch(`/api/sessions/${session.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ prompt: "Follow-up A", requestId: "req-a", whenBusy: "follow_up" }),
      });
      const r2DupJson = (await r2Dup.json()) as { deduplicated: boolean; item: { id: string } };
      expect(r2DupJson.deduplicated).toBe(true);
      expect(r2DupJson.item.id).toBe(r2Json.item.id);

      const r3 = await h.apiFetch(`/api/sessions/${session.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ prompt: "Follow-up B (will be cancelled)", whenBusy: "follow_up" }),
      });
      const r3Json = (await r3.json()) as { item: { id: string } };

      // Verify GET /queue + DELETE /queue/:id
      const listRes = await h.apiFetch(`/api/sessions/${session.id}/queue`);
      const listJson = (await listRes.json()) as { items: Array<{ id: string }> };
      expect(listJson.items).toHaveLength(2);

      const delRes = await h.apiFetch(`/api/sessions/${session.id}/queue/${r3Json.item.id}`, {
        method: "DELETE",
      });
      expect(delRes.status).toBe(200);
      expect(((await delRes.json()) as { items: unknown[] }).items).toHaveLength(1);

      // Now send a STEER prompt: must interrupt Turn #1 immediately, run Steer first, then drain Follow-up A!
      h.acp.nextScript = { answerChunks: ["Steered & followed up"] };
      const steerRes = await h.apiFetch(`/api/sessions/${session.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ prompt: "URGENT STEER", whenBusy: "steer" }),
      });
      expect(steerRes.status).toBe(202);
      const steerJson = (await steerRes.json()) as { interruptedCurrent: boolean };
      expect(steerJson.interruptedCurrent).toBe(true);

      // Wait until all queued turns finish
      for (let i = 0; i < 120; i++) {
        if (
          !h.container.turnService.isSessionTurnRunning(session.id) &&
          h.container.turnService.listQueuedPrompts(session.id).length === 0 &&
          h.acp.spawned[0].prompts.length >= 3
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      await h.waitForSessionIdle(session.id);

      expect(h.acp.spawned[0].cancelledCount).toBe(1);
      expect(h.acp.spawned[0].prompts).toEqual(["Turn 1", "URGENT STEER", "Follow-up A"]);

      // Queue WS events were emitted
      expect(ws.events.some((e) => e.type === "queue_updated" && e.sessionId === session.id)).toBe(
        true,
      );

      // Invalid/unresolved attachmentIds must fail fast with HTTP 400
      const invalidAttRes = await h.apiFetch(`/api/sessions/${session.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({
          prompt: "Has stale local id",
          attachmentIds: ["local-179626-1"],
          whenBusy: "follow_up",
        }),
      });
      expect(invalidAttRes.status).toBe(400);

      // Verify DELETE /api/sessions/:id/queue clears all queued prompts at once
      h.acp.resetGate();
      h.acp.nextScript = { answerChunks: ["Done"], waitForGate: true };
      await h.apiFetch(`/api/sessions/${session.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ prompt: "Turn blocking for clear test" }),
      });
      await h.acp.waitUntilGateEntered();
      await h.apiFetch(`/api/sessions/${session.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ prompt: "Queued to clear 1", whenBusy: "follow_up" }),
      });
      await h.apiFetch(`/api/sessions/${session.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ prompt: "Queued to clear 2", whenBusy: "follow_up" }),
      });
      const clearRes = await h.apiFetch(`/api/sessions/${session.id}/queue`, {
        method: "DELETE",
      });
      expect(clearRes.status).toBe(200);
      const clearJson = (await clearRes.json()) as { ok: boolean; cleared: number; items: unknown[] };
      expect(clearJson).toEqual({ ok: true, cleared: 2, items: [] });
      h.acp.releaseGate();
      await h.waitForSessionIdle(session.id);

      ws.close();
    } finally {
      await h.dispose();
    }
  });
});
