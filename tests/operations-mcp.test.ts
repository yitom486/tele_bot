import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { OperationsSchema } from "../src/config/schema";
import { OperationsMonitor } from "../src/application/operations";
import { OperationsStore } from "../src/storage/operations";
import { OperationsProbe } from "../src/adapters/operations-probe.adapter";
import { createSqliteRepository } from "../src/adapters/sqlite-repository.adapter";
import { expect, test } from "bun:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { z } from "zod";
import { createIntegrationHarness } from "./integration/harness";

const owner = "telegram:123456789";
const descriptor = z.object({
  name: z.literal("tele_bot_ops"),
  url: z.string(),
  headers: z.array(z.object({ name: z.literal("Authorization"), value: z.string() })).length(1),
});
const tool = "tele_ops_check";

test("operator guidance follows the active attachment across workspaces without modifying history", async () => {
  const h = await createIntegrationHarness({
    operations: { principals: [owner], mcp: true, name: "Lab42" },
    directOrigins: { lan: "https://local.example.org" },
  });
  try {
    const steers: string[] = [];
    h.acp.onSteer = (text, blocks) => steers.push(blocks?.map(b => b.type === "text" ? b.text : "").join("") ?? text);
    for (const [i, workspaceRoot] of [h.wsA, h.wsB].entries()) {
      const { id } = h.container.repo.createSessionRecord({
        chatId: h.ownerId, ownerUserId: h.ownerId, threadId: i + 1, workspaceRoot,
        runtimeId: "antigravity-cli", title: "operator",
      });
      const send = async (promptText: string) => {
        await h.container.turnService.executeTurn({ sessionId: id, promptText });
        expect(h.container.turnService.listTurns(id)[0]?.userPrompt).toBe(promptText);
        return h.acp.spawned.at(-1)?.prompts.at(-1);
      };
      expect(await send("优化设备列表的样式")).toBe("优化设备列表的样式");
      expect(await send("/summarize 服务器状态")).toBe("/summarize 服务器状态");
      expect(await send("服务器负载怎么样")).toContain(tool);
      const query = i ? "Check server health and disk usage" : "你帮我检查一下这台设备的内存占用";
      const prompt = await send(query);
      expect(prompt).toContain(tool);
      expect(prompt).toContain("detail");
      expect(prompt?.endsWith(query)).toBe(true);
      const blocks = [{ type: "text" as const, text: query }];
      await h.container.sessionManager!.sendPrompt(id, "", { blocks });
      expect(h.acp.spawned.at(-1)?.promptBlocks.at(-1)).toEqual([
        { type: "text", text: expect.stringContaining(tool) }, ...blocks,
      ]);
      expect(blocks).toHaveLength(1);
      await h.container.sessionManager!.steerPrompt(id, "看一下 lab42 运行情况");
      expect(steers.at(-1)).toContain(tool);
      expect(steers.at(-1)).not.toContain("Lab42");
      await h.container.sessionManager!.steerPrompt(id, "", { blocks });
      expect(steers.at(-1)).toContain(tool);
      expect(steers.at(-1)?.endsWith(query)).toBe(true);
      if (i) {
        h.container.config.operations!.principals = [];
        expect(await send(query)).toBe(query);
      }
    }
  } finally {
    await h.dispose();
  }
});

test("a runtime that rejected MCP receives no tool hints", async () => {
  const h = await createIntegrationHarness({
    operations: { principals: [owner], mcp: true },
    directOrigins: { lan: "https://local.example.org" },
  });
  try {
    h.acp.rejectMcp = true;
    const { id } = h.container.repo.createSessionRecord({
      chatId: h.ownerId, ownerUserId: h.ownerId, threadId: 1, workspaceRoot: h.wsA,
      runtimeId: "antigravity-cli", title: "operator",
    });
    const promptText = "检查设备状态";
    await h.container.turnService.executeTurn({ sessionId: id, promptText });
    expect(h.acp.spawned[0]?.prompts).toEqual([promptText]);
    expect(h.container.repo.listEventLogs(id).map(e => e.kind)).toContain("ops_mcp:rejected");
  } finally {
    await h.dispose();
  }
});

test("operator-only MCP checks cached data, validates parameters and revokes archived access", async () => {
  const h = await createIntegrationHarness({
    operations: { principals: [owner], mcp: true },
    extraAllowedUserIds: [7788],
    directOrigins: { lan: "https://local.example.org" },
  });
  const client = new Client({ name: "ops-test", version: "1" });
  try {
    const open = async (chatId: number, ownerUserId: number) => {
      const id = h.container.repo.createSessionRecord({
        chatId,
        ownerUserId,
        threadId: 10,
        workspaceRoot: h.wsA,
        runtimeId: "antigravity-cli",
        title: "test",
      }).id;
      await h.container.turnService.executeTurn({ sessionId: id, promptText: "secret prompt" });
      const servers = h.acp.spawned.at(-1)?.mcpServers ?? [];
      return {
        id,
        ops: servers.flatMap((s) => {
          const d = descriptor.safeParse(s);
          return d.success ? [d.data] : [];
        }),
      };
    };
    expect((await open(7788, 7788)).ops).toHaveLength(0);
    expect((await open(-8877, h.ownerId)).ops).toHaveLength(0);
    const { id, ops } = await open(h.ownerId, h.ownerId);
    expect(ops).toHaveLength(1);
    const stages = () => h.container.repo.listEventLogs(id).map(e => e.kind).filter(k => k.startsWith("ops_mcp:"));
    expect(stages()).toEqual(["ops_mcp:attached"]);
    const { url, headers } = ops[0];
    expect((await fetch(url, { method: "POST" })).status).toBe(401);
    const auth = { Authorization: headers[0].value };
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: auth } }));
    const tools = (await client.listTools()).tools;
    expect(tools.map((t) => t.name)).toEqual([tool]);
    expect(tools[0]?.description).toContain("设备");
    expect(stages()).toContain("ops_mcp:listed");
    expect(stages()).not.toContain("ops_mcp:called");
    const compact = await client.callTool({ name: tool, arguments: {} });
    expect(compact.content).toEqual([{ type: "text", text: '{"status":"ok"}' }]);
    const full = await client.callTool({ name: tool, arguments: { minutes: 5, detail: true } });
    expect(stages().filter(k => k === "ops_mcp:called")).toHaveLength(1);
    expect(JSON.stringify(full.content)).toContain("windowMinutes");
    expect(JSON.stringify(full)).not.toMatch(/secret|telegram|Bearer|127\.0\.0\.1/);
    for (const args of [
      { minutes: 0 },
      { minutes: 61 },
      { detail: 1 },
      { url: "https://example.org" },
      { sessionId: id },
    ])
      expect((await client.callTool({ name: tool, arguments: args })).isError).toBe(true);
    h.container.repo.archiveSessionRecord(id);
    expect((await client.listTools()).tools).toEqual([]);
    expect((await client.callTool({ name: tool, arguments: {} })).isError).toBe(true);
  } finally {
    await client.close();
    await h.dispose();
  }
});

test("other systems use fixed health endpoints, cached across stdio calls with no response content", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ops-stdio-"));
  const { db } = createSqliteRepository(join(dir, "tele_bot.sqlite"));
  const client = new Client({ name: "local", version: "1" });
  let hits = 0;
  let code = 503;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      hits++;
      if (new URL(req.url).pathname === "/redirect")
        return new Response(null, { status: 302, headers: { Location: "/private" } });
      return new Response("secret body", { status: code });
    },
  });
  try {
    const base = "http://127.0.0.1:" + server.port;
    const config = OperationsSchema.parse({
      principals: [owner],
      services: [
        { name: "Billing", url: base + "/health" },
        { name: "Redirect", url: base + "/redirect" },
      ],
    });
    const probe = new OperationsProbe(() => ({ worker: "embedded", queued: 0, draining: false, active: 0 }));
    const monitor = new OperationsMonitor(config, probe, new OperationsStore(db));
    await monitor.collect();
    expect(hits).toBe(2);
    const file = join(dir, "config.yaml");
    await Bun.write(file, JSON.stringify({ operations: config, session: { dataDir: dir } }));
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [join(import.meta.dir, "../src/scripts/ops-mcp.ts")],
        cwd: dir,
        env: { TELE_BOT_CONFIG: file },
      }),
    );
    const read = async () => {
      const res = await client.callTool({ name: tool, arguments: { detail: true } });
      const content = z.array(z.object({ text: z.string() })).parse(res.content);
      expect(content[0].text).not.toMatch(/secret|127\.0\.0\.1|\/health|telegram/);
      return JSON.parse(content[0].text);
    };
    expect((await read()).issues).toContainEqual(
      expect.objectContaining({ node: "Billing", code: "service_http", httpStatus: 503 }),
    );
    expect((await read()).issues).toContainEqual(
      expect.objectContaining({ node: "Redirect", httpStatus: 302 }),
    );
    const compact = async (previous?: string) => {
      const res = await client.callTool({ name: tool, arguments: previous ? { previous } : {} });
      const content = z.array(z.object({ text: z.string() })).parse(res.content);
      return JSON.parse(content[0].text);
    };
    const first = await compact();
    expect(first.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(await compact(first.fingerprint)).toEqual({
      status: "warning",
      fingerprint: first.fingerprint,
      unchanged: true,
    });
    expect((await compact()).issues).toHaveLength(2);
    expect(hits).toBe(2);
    code = 200;
    await monitor.collect();
    expect((await read()).issues.map((i: { node: string }) => i.node)).not.toContain("Billing");
    expect((await compact(first.fingerprint)).issues).toHaveLength(1);
    expect(hits).toBe(4);
    monitor.stop();
  } finally {
    await client.close();
    server.stop(true);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("service monitoring requires explicit safe targets and operators", () => {
  for (const url of [
    "http://example.com/",
    "https://alice:password@example.org/",
    "https://example.org/?token=secret",
    "file:///etc/hosts",
    "https://example.org/#fragment",
  ]) {
    expect(
      OperationsSchema.safeParse({ principals: [owner], services: [{ name: "service", url }] }).success,
    ).toBe(false);
  }
  const services = [{ name: "api", url: "https://example.org/health" }];
  expect(OperationsSchema.safeParse({ services }).success).toBe(false);
  expect(OperationsSchema.safeParse({ mcp: true }).success).toBe(false);
  expect(OperationsSchema.safeParse({ principals: [owner], name: "api", services }).success).toBe(false);
  expect(OperationsSchema.parse({ principals: [owner], services }).mcp).toBe(false);
});
