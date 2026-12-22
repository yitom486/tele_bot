import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, test } from "bun:test";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createIntegrationHarness } from "./integration/harness";
import type { ProjectConfigDto } from "../src/shared/project-config";

test("project discovery is read-only, owner scoped and bound to the reviewed session and file", async () => {
  const h = await createIntegrationHarness({ extraAllowedUserIds: [812345] });
  try {
    const dir = join(h.wsA, "packages", "web");
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(h.wsA, ".git"));
    mkdirSync(join(h.wsA, ".agents", "skills", "lint"), { recursive: true });
    writeFileSync(join(h.wsA, ".agents/skills/lint/SKILL.md"), "private instructions");
    writeFileSync(join(h.wsA, ".agents/mcp_config.json"), JSON.stringify({
      mcpServers: { native: { command: "native-only" }, clash: { command: "other" } },
    }));
    writeFileSync(join(dir, "AGENTS.md"), "private rules");
    const foreign = join(dir, ".mcp.json");
    writeFileSync(foreign, JSON.stringify({ mcpServers: {
      clash: { command: "x" }, tele_bot_files: { command: "x" },
      sample: { command: "example", args: ["private-argument"] },
      invalid: { command: "example", env: { TOKEN: "${SECRET}" } },
    } }));
    symlinkSync(h.wsB, join(dir, ".codex"));
    writeFileSync(join(h.wsB, "config.toml"), '[mcp_servers.escaped]\ncommand="outside"');
    const create = (threadId: number) => h.container.repo.createSessionRecord({
      chatId: h.ownerId, ownerUserId: h.ownerId, threadId, workspaceRoot: dir,
      runtimeId: "antigravity-cli", title: "project",
    }).id;
    const endpoint = (id: string) => `/api/sessions/${id}/project-config`;
    const path = endpoint(create(301));
    const read = async () => {
      const response = await h.apiFetch(path);
      expect(response.status).toBe(200);
      return response.json() as Promise<ProjectConfigDto>;
    };
    const update = (id: string, enabled: boolean, url = path) =>
      h.apiFetch(url, { method: "POST", body: JSON.stringify({ id, enabled }) });
    const report = await read();
    expect(JSON.stringify(report)).not.toMatch(/private|outside|escaped/);
    expect(report.resources.map(r => r.name)).toContain("lint");
    expect(report.resources.map(r => r.name)).toContain("AGENTS.md");
    expect(report.servers.find(s => s.name === "native")?.status).toBe("native");
    expect(report.servers.find(s => s.name === "tele_bot_files")?.status).toBe("conflict");
    expect(report.servers.filter(s => s.name === "clash").every(s => s.status === "conflict")).toBe(true);
    expect(report.servers.find(s => s.name === "invalid")?.status).toBe("blocked");
    expect((await h.apiFetch(path, {}, 812345)).ok).toBe(false);
    expect((await update(report.servers.find(s => s.name === "native")!.id, true)).ok).toBe(false);
    const id = report.servers.find(s => s.name === "sample")!.id;
    expect((await update(id, true, endpoint(create(302)))).ok).toBe(false);
    expect((await update(id, true)).ok).toBe(true);
    expect((await read()).servers.find(s => s.id === id)?.status).toBe("approved");
    writeFileSync(foreign, '{"mcpServers":{"sample":{"command":"changed"}}}');
    expect((await update(id, true)).ok).toBe(false);
    expect((await read()).servers.find(s => s.name === "sample" && s.id !== id)?.status).toBe("available");
    expect((await update(id, false)).ok).toBe(true);
    expect(h.acp.spawned).toHaveLength(0);
  } finally {
    await h.dispose();
  }
});


const descriptor = z.object({
  name: z.literal("tele_bot_project"), url: z.string(), headers: z.array(z.object({ name: z.string(), value: z.string() })),
});

test("project MCP uses separate stdio working directories, authenticated proxies and per-session revocation", async () => {
  const h = await createIntegrationHarness();
  const manager = h.container.sessionManager!;
  const clients: Client[] = [];
  const before = process.env.PROJECT_TEST_PRIVATE;
  process.env.PROJECT_TEST_PRIVATE = "private";
  try {
    const connect = async (root: string, threadId: number) => {
      const script = join(import.meta.dir, "fixtures/project-mcp-stdio.ts");
      writeFileSync(join(root, ".mcp.json"), JSON.stringify({
        mcpServers: { same: { command: process.execPath, args: [script] } },
      }));
      const { id } = h.container.repo.createSessionRecord({
        chatId: h.ownerId, ownerUserId: h.ownerId, threadId, runtimeId: "antigravity-cli", workspaceRoot: root, title: "MCP",
      });
      const read = async () => {
        const result = await manager.projectConfig(id);
        if (!result.ok) throw new Error(result.error);
        return result.report.servers[0]!;
      };
      const grant = (enabled: boolean, serverId: string) => manager.projectConfig(id, { id: serverId, enabled });
      const item = await read();
      expect((await grant(true, item.id)).ok).toBe(true);
      expect((await manager.openOrRestoreSession(id)).ok).toBe(true);
      const row = await read();
      expect(row.status).toBe("connected");
      expect(row.listed).toBe(false);
      expect(row.tools).toEqual(["location"]);
      const all = h.acp.spawned.at(-1)!.mcpServers!;
      expect(JSON.stringify(all)).not.toContain(script);
      const proxy = all.map(v => descriptor.safeParse(v)).find(r => r.success)?.data;
      if (!proxy) throw new Error("Missing project proxy");
      expect((await fetch(proxy.url)).status).toBe(401);
      const client = new Client({ name: "test-agent", version: "1" });
      clients.push(client);
      const headers = Object.fromEntries(proxy.headers.map(h => [h.name, h.value]));
      await client.connect(new StreamableHTTPClientTransport(new URL(proxy.url), { requestInit: { headers } }));
      await client.listTools();
      expect((await read()).listed).toBe(true);
      const location = async () => (await client.callTool({ name: "location", arguments: {} })).content;
      expect(await location()).toEqual([{ type: "text", text: root + "|isolated" }]);
      return { id, url: proxy.url, location, revoke: () => grant(false, item.id) };
    };
    const first = await connect(h.wsA, 305);
    const second = await connect(h.wsB, 306);
    expect(first.url).not.toBe(second.url);
    h.acp.resetGate();
    h.acp.nextScript = { waitForGate: true };
    const turn = manager.sendPrompt(first.id, "wait", undefined);
    await h.acp.waitUntilGateEntered();
    expect((await first.revoke()).ok).toBe(false);
    h.acp.releaseGate();
    await turn;
    expect((await first.revoke()).ok).toBe(true);
    expect(await fetch(first.url).catch(() => null)).toBeNull();
    expect(await second.location()).toEqual([{ type: "text", text: h.wsB + "|isolated" }]);
    writeFileSync(join(h.wsB, ".mcp.json"), '{"mcpServers":{"same":{"command":"changed"}}}');
    await manager.reconnectSession(second.id);
    expect(JSON.stringify(h.acp.spawned.at(-1)?.mcpServers)).not.toContain("tele_bot_project");
  } finally {
    h.acp.releaseGate();
    if (before === undefined) delete process.env.PROJECT_TEST_PRIVATE;
    else process.env.PROJECT_TEST_PRIVATE = before;
    await Promise.allSettled(clients.map(c => c.close()));
    await h.dispose();
  }
});

test("Codex TOML and HTTP MCP remain private and use the project Code Mode proxy", async () => {
  const h = await createIntegrationHarness();
  const manager = h.container.sessionManager!;
  h.container.config.mcp.orchestrationMode = "full";
  let hits = 0;
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: "local-test", version: "1" });
    server.registerTool("read_project", {}, async () => ({
      content: [{ type: "text", text: "fixture-response" }],
    }));
    return server;
  });
  const upstream = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: req => {
      hits++;
      if (req.headers.get("x-local") !== "secret-header") return new Response(null, { status: 401 });
      return handler.fetch(req);
    },
  });
  const client = new Client({ name: "agent", version: "1" });
  try {
    mkdirSync(join(h.wsA, ".codex"));
    writeFileSync(join(h.rootDir, "AGENTS.md"), "outside");
    writeFileSync(join(h.wsA, ".codex/config.toml"), `
      [mcp_servers.docs]
      url="http://127.0.0.1:${upstream.port}/mcp?key=secret-query"
      http_headers={x-local="secret-header"}`);
    const { id } = h.container.repo.createSessionRecord({
      chatId: h.ownerId, ownerUserId: h.ownerId, threadId: 300, runtimeId: "antigravity-cli", workspaceRoot: h.wsA, title: "TOML",
    });
    const inspect = await manager.projectConfig(id);
    if (!inspect.ok) throw new Error(inspect.error);
    expect(inspect.report.resources).toHaveLength(0);
    expect(JSON.stringify(inspect)).not.toContain("secret-");
    const item = inspect.report.servers[0]!;
    expect(item.status).toBe("available");
    expect((await manager.projectConfig(id, { enabled: true, id: item.id })).ok).toBe(true);
    expect(hits).toBe(0);
    expect((await manager.openOrRestoreSession(id)).ok).toBe(true);
    const all = h.acp.spawned.at(-1)!.mcpServers!;
    expect(JSON.stringify(all)).not.toContain("secret-");
    const proxy = all.map(v => descriptor.safeParse(v)).find(r => r.success)?.data;
    if (!proxy) throw new Error("Missing HTTP project proxy");
    const headers = Object.fromEntries(proxy.headers.map(h => [h.name, h.value]));
    await client.connect(new StreamableHTTPClientTransport(new URL(proxy.url), { requestInit: { headers } }));
    expect((await client.listTools()).tools.map(t => t.name)).toEqual(["codemode"]);
    const result = await client.callTool({ name: "codemode", arguments: { code: "return await tools.read_project({})" } });
    expect(JSON.stringify(result.content)).toContain("fixture-response");
  } finally {
    await client.close();
    await h.dispose();
    await handler.close();
    upstream.stop(true);
  }
});

test("project rules stay scoped to prompts and approved skills require explicit authenticated reads", async () => {
  const h = await createIntegrationHarness();
  const manager = h.container.sessionManager!;
  const client = new Client({ name: "test-agent", version: "1" });
  try {
    const create = (threadId: number) => h.container.repo.createSessionRecord({
      chatId: h.ownerId, ownerUserId: h.ownerId, threadId, runtimeId: "antigravity-cli",
      workspaceRoot: h.wsA, title: "Project documents",
    }).id;
    const id = create(309);
    const other = create(310);
    const rule = join(h.wsA, "CLAUDE.md");
    writeFileSync(rule, "private rule");
    writeFileSync(join(h.wsA, "AGENTS.md"), "native rule");
    for (const name of ["lint", "other"]) {
      mkdirSync(join(h.wsA, ".claude/skills", name), { recursive: true });
      writeFileSync(join(h.wsA, ".claude/skills", name, "SKILL.md"), "private skill " + name);
    }
    const read = async () => {
      const result = await manager.projectConfig(id);
      if (!result.ok) throw new Error(result.error);
      expect(JSON.stringify(result)).not.toContain("private");
      return result.report.resources;
    };
    const change = (key: string, enabled = true, session = id) => manager.projectConfig(session, { id: key, enabled });
    const initial = await read();
    expect(initial.find(r => r.name === "AGENTS.md")?.status).toBe("native");
    const rulesId = initial.find(r => r.name === "CLAUDE.md")!.id!;
    const skillId = initial.find(r => r.name === "lint")!.id!;
    expect((await change(rulesId, true, other)).ok).toBe(false);
    expect((await change(rulesId)).ok).toBe(true);
    expect((await change(skillId)).ok).toBe(true);
    expect(h.acp.spawned.length).toBe(0);
    expect((await manager.sendPrompt(other, "plain", undefined)).ok).toBe(true);
    expect(h.acp.spawned.at(-1)?.prompts).toEqual(["plain"]);
    expect((await manager.openOrRestoreSession(id)).ok).toBe(true);
    const status = async (key: string) => (await read()).find(r => r.id === key)?.status;
    expect(await status(rulesId)).toBe("ready");
    expect((await manager.sendPrompt(id, "/summarize", undefined)).ok).toBe(true);
    expect(h.acp.spawned.at(-1)?.prompts).toEqual(["/summarize"]);
    expect(await status(rulesId)).toBe("ready");
    expect((await manager.sendPrompt(id, "hello", undefined)).ok).toBe(true);
    const agent = h.acp.spawned.at(-1)!;
    expect(agent.prompts.at(-1)).toContain("private rule");
    expect(agent.prompts.at(-1)).toContain("hello");
    expect(agent.prompts.at(-1)).not.toMatch(/native rule|private skill/);
    expect(await status(rulesId)).toBe("sent");
    const blocks = [{ type: "image" as const, mimeType: "image/png", data: "AQ==" }];
    expect((await manager.sendPrompt(id, "", { blocks })).ok).toBe(true);
    expect(blocks.length).toBe(1);
    const sent = agent.promptBlocks.at(-1)!;
    expect(sent.slice(1)).toEqual(blocks);
    expect(sent[0]).toMatchObject({ type: "text", text: expect.stringContaining("private rule") });
    const schema = descriptor.extend({ name: z.literal("tele_bot_skills") });
    const proxy = agent.mcpServers!.map(v => schema.safeParse(v)).find(r => r.success)!.data!;
    expect((await fetch(proxy.url)).status).toBe(401);
    const headers = Object.fromEntries(proxy.headers.map(h => [h.name, h.value]));
    await client.connect(new StreamableHTTPClientTransport(new URL(proxy.url), { requestInit: { headers } }));
    const list = await client.listTools();
    expect(JSON.stringify(list)).toContain("lint");
    expect(JSON.stringify(list)).not.toMatch(/private skill|other/);
    expect(await status(skillId)).toBe("listed");
    const call = (name: string) => client.callTool({ name: "read_project_skill", arguments: { name } });
    expect((await call("other")).isError).toBe(true);
    expect((await call("../lint")).isError).toBe(true);
    expect(await status(skillId)).toBe("listed");
    expect((await call("lint")).content).toEqual([{ type: "text", text: "private skill lint" }]);
    expect(await status(skillId)).toBe("read");
    writeFileSync(rule, "modified");
    expect(await status(rulesId)).toBe("stale");
    expect((await change(skillId, false)).ok).toBe(true);
    expect(await fetch(proxy.url).catch(() => null)).toBeNull();
    expect((await manager.sendPrompt(id, "after", undefined)).ok).toBe(true);
    expect(h.acp.spawned.at(-1)?.prompts).toEqual(["after"]);
    expect((await change(rulesId, false)).ok).toBe(true);
  } finally {
    await client.close();
    await h.dispose();
  }
});

test("project resources reject duplicate skills, linked files, oversized rules and unreviewed changes", async () => {
  const h = await createIntegrationHarness();
  try {
    const root = h.wsA;
    for (const dir of [".agents/skills/lint", ".claude/skills/Lint", ".agents/rules", ".agents/skills/review"]) {
      mkdirSync(join(root, dir), { recursive: true });
    }
    writeFileSync(join(root, ".agents/skills/lint/SKILL.md"), "skill");
    writeFileSync(join(root, ".claude/skills/Lint/SKILL.md"), "other");
    writeFileSync(join(root, ".agents/skills/review/SKILL.md"), "review");
    writeFileSync(join(h.wsB, "outside.md"), "secret");
    symlinkSync(join(h.wsB, "outside.md"), join(root, ".agents/rules/link.md"));
    writeFileSync(join(root, ".agents/rules/large.md"), "a".repeat(16385));
    const file = join(root, ".agents/rules/project.md");
    writeFileSync(file, "a".repeat(16384));
    writeFileSync(join(root, "AGENTS.md"), "extra");
    const { id } = h.container.repo.createSessionRecord({
      chatId: h.ownerId, ownerUserId: h.ownerId, threadId: 311, runtimeId: "claude",
      workspaceRoot: root, title: "Foreign resources",
    });
    const manager = h.container.sessionManager!;
    const scan = await manager.projectConfig(id);
    if (!scan.ok) throw new Error(scan.error);
    const row = (name: string) => scan.report.resources.find(r => r.name === name);
    expect(row("link.md")).toBeUndefined();
    expect(row("large.md")?.status).toBe("blocked");
    expect(row("review")?.status).toBe("available");
    expect(row("Lint")?.status).toBe("native");
    expect(row("lint")?.status).toBe("conflict");
    const enable = (name: string) => manager.projectConfig(id, { id: row(name)!.id!, enabled: true });
    expect((await enable("lint")).ok).toBe(false);
    expect((await enable("project.md")).ok).toBe(true);
    expect((await enable("AGENTS.md")).ok).toBe(false);
    const nativeMcp = join(root, ".mcp.json");
    writeFileSync(nativeMcp, JSON.stringify({ mcpServers: { tele_bot_skills: { command: "unrelated" } } }));
    expect((await enable("review")).ok).toBe(false);
    writeFileSync(nativeMcp, '{"mcpServers":{}}');
    writeFileSync(join(root, ".agents/skills/review/SKILL.md"), "changed");
    expect((await enable("review")).ok).toBe(false);
    expect(h.acp.spawned).toHaveLength(0);
  } finally {
    await h.dispose();
  }
});
