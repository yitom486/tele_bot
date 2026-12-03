import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { AcpClient, type AcpSessionEvent, type AcpSessionHandle } from "@yitom/acp-client";

interface CheckResult {
  name: string;
  ok: boolean;
  durationMs: number;
  detail: string;
}

async function measureRuntimeTurn(
  runtimeId: string,
  workspaceRoot: string,
  env?: NodeJS.ProcessEnv,
): Promise<{
  connectMs: number;
  sessionMs: number;
  ttftMs: number | null;
  turnMs: number;
  quotaMs: number;
  quotaStatus: string;
  answerPreview: string;
  sawContextUsage: boolean;
  sessionId: string;
  capabilities: Record<string, unknown>;
  client: AcpClient;
  handle: AcpSessionHandle;
}> {
  let ttftMs: number | null = null;
  let turnStart = 0;
  let answer = "";
  let sawContextUsage = false;

  const client = new AcpClient({
    runtime: runtimeId,
    workspaceRoot,
    ...(env ? { env } : {}),
    callbacks: {
      onSessionEvent: (ev: AcpSessionEvent) => {
        if (ev.type === "message_delta" && ev.role === "agent" && ev.text) {
          if (ttftMs === null && turnStart > 0) {
            ttftMs = Math.round(performance.now() - turnStart);
          }
          answer += ev.text;
        } else if (ev.type === "context_usage") {
          sawContextUsage = true;
        }
      },
      onPermissionRequest: async (req) => {
        if (req.nonAutoApprovable) return { outcome: "cancelled" };
        const opts = Array.isArray(req.params.options) ? req.params.options : [];
        const first = opts[0] as { optionId?: string } | undefined;
        return first?.optionId
          ? { outcome: "selected", optionId: first.optionId }
          : { outcome: "cancelled" };
      },
    },
  });

  const tConn = performance.now();
  const connRes = await client.connect();
  const connectMs = Math.round(performance.now() - tConn);
  if (!connRes.ok) {
    await client.disconnect("bench connect failed").catch(() => undefined);
    throw new Error(`${runtimeId} connect failed: ${connRes.error.code} ${connRes.error.message}`);
  }

  const tSess = performance.now();
  const sessRes = await client.createSession({ suppressReplayUpdates: true });
  const sessionMs = Math.round(performance.now() - tSess);
  if (!sessRes.ok) {
    await client.disconnect("bench session failed").catch(() => undefined);
    throw new Error(`${runtimeId} createSession failed: ${sessRes.error.code} ${sessRes.error.message}`);
  }
  const handle = sessRes.value;

  const tQuota = performance.now();
  const quota = await client.getQuota(handle.sessionId);
  const quotaMs = Math.round(performance.now() - tQuota);

  turnStart = performance.now();
  const promptRes = await handle.prompt(
    "Reply with exactly one token: CODEX_NATIVE_OK. Do not run any tools.",
    { idleTimeoutMs: 60_000 },
  );
  const turnMs = Math.round(performance.now() - turnStart);
  if (!promptRes.ok) {
    await client.disconnect("bench prompt failed").catch(() => undefined);
    throw new Error(`${runtimeId} prompt failed: ${promptRes.error.code} ${promptRes.error.message}`);
  }

  return {
    connectMs,
    sessionMs,
    ttftMs,
    turnMs,
    quotaMs,
    quotaStatus: quota?.status ?? "null",
    answerPreview: answer.trim().slice(0, 80),
    sawContextUsage,
    sessionId: handle.sessionId,
    capabilities: client.capabilities as unknown as Record<string, unknown>,
    client,
    handle,
  };
}

async function main(): Promise<void> {
  const compareAcp = process.argv.includes("--compare-acp");
  const benchRoot = mkdtempSync(join(tmpdir(), "tele-bot-codex-bench-"));
  const workspaceRoot = join(benchRoot, "workspace");
  const isolatedCodexHome = join(benchRoot, "codex-home");
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(isolatedCodexHome, { recursive: true });
  const srcAuth = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "auth.json");
  if (existsSync(srcAuth)) {
    copyFileSync(srcAuth, join(isolatedCodexHome, "auth.json"));
  }
  const isolatedEnv: NodeJS.ProcessEnv = { CODEX_HOME: isolatedCodexHome };
  const results: CheckResult[] = [];

  console.log(`=== Codex Native 5-Point Acceptance & Performance Benchmark ===`);
  console.log(`Workspace : ${workspaceRoot}`);
  console.log(`CODEX_HOME: ${isolatedCodexHome} (isolated from desktop app thread-store)\n`);

  try {
    // 1. Cold start, live quota RPC & TTFT
    const native = await measureRuntimeTurn("codex-native", workspaceRoot, isolatedEnv);
    results.push({
      name: "1. Cold Start & TTFT",
      ok: native.answerPreview.length > 0,
      durationMs: native.connectMs + native.sessionMs + native.turnMs,
      detail: `connect=${native.connectMs}ms session=${native.sessionMs}ms ttft=${native.ttftMs ?? "n/a"}ms turn=${native.turnMs}ms reply="${native.answerPreview}"`,
    });

    // 2. Capabilities & Live Quota RPC
    const caps = native.capabilities;
    const capsOk =
      caps.steering === "inject" &&
      caps.compaction === true &&
      Boolean(caps.fork) &&
      caps.rewind === true;
    results.push({
      name: "2. Capabilities & Live Quota",
      ok: capsOk && native.quotaStatus !== "null",
      durationMs: native.quotaMs,
      detail: `steering=${String(caps.steering)} compact=${String(caps.compaction)} fork=${String(caps.fork)} rewind=${String(caps.rewind)} quota=${native.quotaStatus} (${native.quotaMs}ms) usageEvent=${native.sawContextUsage}`,
    });

    // 3. Native thread/goal + fork + compact checks
    const tCtrl = performance.now();
    const goalSet = await native.client.requestAgent("thread/goal/set", {
      threadId: native.sessionId,
      origin: "user",
      objective: "Verify codex-native benchmark",
    });
    const goalGet = await native.client.requestAgent("thread/goal/get", {
      threadId: native.sessionId,
    });
    const goalClear = await native.client.requestAgent("thread/goal/clear", {
      threadId: native.sessionId,
      origin: "user",
    });
    const forkRes = await native.handle.fork({ cwd: workspaceRoot });
    const forkId = forkRes.ok ? forkRes.value.sessionId : null;
    if (forkId) {
      await native.client.closeSession(forkId).catch(() => undefined);
    }
    const ctrlMs = Math.round(performance.now() - tCtrl);
    results.push({
      name: "3. Native Controls (goal + fork)",
      ok: goalSet.ok && goalGet.ok && goalClear.ok && forkRes.ok && Boolean(forkId),
      durationMs: ctrlMs,
      detail: `goalSet=${goalSet.ok} goalGet=${goalGet.ok} goalClear=${goalClear.ok} fork=${forkRes.ok ? forkId : forkRes.error.code}`,
    });

    const sourceSessionId = native.sessionId;
    // Unsubscribe/close thread cleanly before disconnecting so codex-cli releases its thread-store writer lock
    await native.client.closeSession(sourceSessionId).catch(() => undefined);
    await native.client.disconnect("bench phase 1 complete");

    // 4. Cross-process session resume isolation
    const tResume = performance.now();
    const client2 = new AcpClient({
      runtime: "codex-native",
      workspaceRoot,
      env: isolatedEnv,
    });
    const c2 = await client2.connect();
    let resumedOk = false;
    let resumeDetail = "";
    if (c2.ok) {
      const s2 = await client2.createSession({
        resumeSessionId: sourceSessionId,
        restorePolicy: "restore-only",
        suppressReplayUpdates: true,
      });
      resumedOk = s2.ok && s2.value.openReport.sessionRestored;
      resumeDetail = s2.ok
        ? `method=${s2.value.restoreMethod} restored=${s2.value.openReport.sessionRestored}`
        : `${s2.error.code}: ${s2.error.message}`;
      if (s2.ok) {
        await client2.closeSession(s2.value.sessionId).catch(() => undefined);
      }
    } else {
      resumeDetail = `${c2.error.code}: ${c2.error.message}`;
    }
    await client2.disconnect("bench phase 2 complete");
    results.push({
      name: "4. Cross-Process Resume",
      ok: resumedOk,
      durationMs: Math.round(performance.now() - tResume),
      detail: resumeDetail,
    });

    // 5. Optional head-to-head vs codex-acp
    if (compareAcp) {
      const acp = await measureRuntimeTurn("codex-acp", workspaceRoot, isolatedEnv);
      await acp.client.disconnect("bench compare complete");
      results.push({
        name: "5. Compare vs codex-acp",
        ok: true,
        durationMs: acp.connectMs + acp.sessionMs + acp.turnMs,
        detail: `codex-acp: connect=${acp.connectMs}ms session=${acp.sessionMs}ms ttft=${acp.ttftMs ?? "n/a"}ms turn=${acp.turnMs}ms quota=${acp.quotaMs}ms`,
      });
    } else {
      results.push({
        name: "5. Clean Teardown",
        ok: true,
        durationMs: 0,
        detail: "Disconnected cleanly (pass --compare-acp for codex-acp head-to-head)",
      });
    }
  } finally {
    rmSync(benchRoot, { recursive: true, force: true });
  }

  console.log("--- Results ---");
  let allPassed = true;
  for (const r of results) {
    if (!r.ok) allPassed = false;
    console.log(
      `[${r.ok ? "PASS" : "FAIL"}] ${r.name.padEnd(32)} ${String(r.durationMs).padStart(6)}ms | ${r.detail}`,
    );
  }
  if (!allPassed) process.exit(1);
}

main().catch((err) => {
  console.error("bench:codex-native failed:", err);
  process.exit(1);
});
