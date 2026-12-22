import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createIntegrationHarness } from "./integration/harness";

async function setup() {
  const h = await createIntegrationHarness();
  const manager = h.container.sessionManager!;
  const create = (threadId: number, runtimeId = "antigravity-cli") => h.container.repo.createSessionRecord({
    chatId: h.ownerId, ownerUserId: h.ownerId, threadId, runtimeId, workspaceRoot: h.wsA, title: "Project commands",
  }).id;
  const id = create(821);
  const write = (path: string, text: string) => {
    const dest = join(h.wsA, path);
    mkdirSync(join(dest, ".."), { recursive: true });
    writeFileSync(dest, text);
  };
  const scan = async (session = id) => {
    const result = await manager.projectConfig(session);
    if (!result.ok) throw new Error(result.error);
    expect(JSON.stringify(result)).not.toContain("private");
    return result.report.resources;
  };
  const set = async (source: string, enabled = true, session = id) => {
    const row = (await scan(session)).find(r => r.source === source);
    if (!row?.id) throw new Error("missing id for " + source);
    return manager.projectConfig(session, { id: row.id, enabled });
  };
  return { h, manager, create, id, write, scan, set };
}

test("project commands are explicitly invoked, checked per call and isolated from ordinary and other sessions", async () => {
  const { h, manager, create, id, write, scan, set } = await setup();
  try {
    const flow = ".agents/workflows/check.md";
    const agent = ".agents/agents/auditor/agent.md";
    write(flow, "---\ndescription: private metadata\n---\nprivate steps");
    write(agent, "---\nname: reviewer\ndescription: private role\ntools: [read_file]\n---\nprivate agent");
    const rows = await scan();
    expect(rows.find(r => r.source === flow)?.command).toBe("/p-flow-check");
    expect(rows.find(r => r.source === agent)?.command).toBe("/p-agent-reviewer");
    expect((await set(flow)).ok).toBe(true);
    expect((await set(agent)).ok).toBe(true);
    expect(h.acp.spawned.length).toBe(0);
    const send = (msg: string) => manager.sendPrompt(id, msg, undefined);
    expect((await send("hello")).ok).toBe(true);
    const runtime = h.acp.spawned.at(-1)!;
    expect(runtime.prompts).toEqual(["hello"]);
    expect((await send("/p-flow-check package A")).ok).toBe(true);
    expect(runtime.prompts.at(-1)).toContain("private steps");
    expect(runtime.prompts.at(-1)).toContain("package A");
    expect(runtime.prompts.at(-1)).not.toMatch(/private metadata|private agent/);
    expect((await send("/p-agent-reviewer")).ok).toBe(false);
    expect((await send("/p-agent-reviewer inspect diff")).ok).toBe(true);
    expect(runtime.prompts.at(-1)).toContain("reviewer");
    expect(runtime.prompts.at(-1)).toContain("inspect diff");
    expect(runtime.prompts.at(-1)).not.toContain("private");
    expect((await scan()).find(r => r.source === agent)?.status).toBe("requested");
    expect((await send("/summarize")).ok).toBe(true);
    expect(runtime.prompts.at(-1)).toBe("/summarize");
    write(flow, "changed instructions");
    expect((await send("/p-flow-check again")).ok).toBe(false);
    expect((await send("/p-agent-missing test")).ok).toBe(false);
    expect(runtime.prompts).toHaveLength(4);
    expect((await send("next")).ok).toBe(true);
    expect(runtime.prompts.at(-1)).toBe("next");
    expect((await manager.sendPrompt(create(822), "/p-agent-reviewer task", undefined)).ok).toBe(false);
    expect((await set(agent, false)).ok).toBe(true);
    expect((await send("/p-agent-reviewer task")).ok).toBe(false);
  } finally {
    await h.dispose();
  }
});

test("project templates reject disabled agents, unsupported policies, duplicates and invalid frontmatter", async () => {
  const { h, id, manager, scan, write, set } = await setup();
  try {
    write(".claude/agents/limit.md", "---\nname: limit\ntools: [Read]\n---\nprivate");
    write(".agents/agents/off.md", "---\nname: off\ndescription: off\nsubagent: false\n---\nprivate");
    write(".agents/agents/a.md", "---\nname: review\ndescription: x\n---\nprivate");
    write(".claude/agents/b.md", "---\nname: Review\ndescription: y\n---\nprivate");
    write(".agents/workflows/bad.md", "---\nname: broken\nprivate");
    write(".agents/workflows/inject.md", "---\nhooks: [private]\n---\nbody");
    write(".claude/agents/plain.md", "---\nname: plain\ndescription: private desc\n---\nprivate role");
    const rows = await scan();
    const status = (suffix: string) => rows.find(r => r.source.endsWith("/" + suffix))?.status;
    for (const file of ["limit.md", "off.md", "bad.md", "inject.md"]) expect(status(file)).toBe("blocked");
    expect(status("a.md")).toBe("conflict");
    expect(status("b.md")).toBe("conflict");
    expect((await set(".claude/agents/plain.md")).ok).toBe(true);
    const blocks = [{ type: "text" as const, text: "/p-agent-plain task" },
      { type: "image" as const, mimeType: "image/png", data: "AQ==" }];
    expect((await manager.sendPrompt(id, "", { blocks })).ok).toBe(true);
    const sent = h.acp.spawned.at(-1)?.promptBlocks.at(-1);
    expect(JSON.stringify(sent)).toContain("private role");
    expect(JSON.stringify(sent)).not.toContain("private desc");
    expect(sent?.at(-1)).toEqual(blocks[1]);
    expect(blocks[0]?.text).toBe("/p-agent-plain task");
  } finally {
    await h.dispose();
  }
});

test("Telegram project commands expand after delivery and busy project commands wait for their own turn", async () => {
  const { h, id, write, set } = await setup();
  try {
    const flow = ".agents/workflows/report.md";
    write(flow, "private workflow");
    expect((await set(flow)).ok).toBe(true);
    const turns = h.container.turnService;
    await h.sendTelegramMessage(h.ownerId, "/p-flow-report today", 821);
    await h.waitForSessionIdle(id);
    expect(h.acp.spawned[0]?.prompts[0]).toContain("private workflow");
    expect(turns.listTurns(id)[0]?.userPrompt).toBe("/p-flow-report today");
    h.acp.resetGate();
    h.acp.nextScript = { waitForGate: true };
    expect((await turns.submitPrompt({ sessionId: id, promptText: "busy" })).status).toBe("started");
    await h.acp.waitUntilGateEntered();
    h.acp.nextScript = { answerChunks: ["finished"] };
    const result = await turns.submitPrompt({ sessionId: id, promptText: "/p-flow-report next", whenBusy: "steer" });
    expect(result.status).toBe("queued");
    expect(h.acp.spawned[0]?.cancelledCount).toBe(0);
    expect(h.acp.spawned[0]?.prompts).toHaveLength(2);
    h.acp.releaseGate();
    await h.waitForSessionIdle(id);
    expect(h.acp.spawned[0]?.prompts.at(-1)).toContain("private workflow");
    expect(turns.listTurns(id)[0]?.userPrompt).toBe("/p-flow-report next");
  } finally {
    h.acp.releaseGate();
    await h.dispose();
  }
});
