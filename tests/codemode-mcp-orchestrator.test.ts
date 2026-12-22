import { afterEach, describe, expect, test } from "bun:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler, fromJsonSchema, McpServer } from "@modelcontextprotocol/server";
import { LocalTelemetry } from "../src/adapters/otel-telemetry.adapter";
import { createSqliteRepository } from "../src/adapters/sqlite-repository.adapter";
import { CodemodeMcpProvider } from "../src/adapters/codemode-mcp.adapter";
import { AppConfigSchema } from "../src/config/schema";
import type { SessionMcpContext, SessionRecord } from "../src/domain/models";
import { TELE_BOT_CODEMODE_SERVER_NAME, TELE_BOT_CODEMODE_TOOL_NAME } from "../src/mcp/codemode-sandbox";
import { normalizeEnvVars, normalizeHttpHeaders } from "../src/mcp/upstream-client";

interface TestHttpServer {
  url: string;
  close(): Promise<void>;
}

function makeDummySession(id: string, runtimeId = "antigravity-cli"): SessionRecord {
  const now = Date.now();
  return {
    id,
    channel: "web",
    externalChatId: `chat-${id}`,
    externalThreadId: "0",
    ownerPrincipalId: `web:${id}`,
    channelMetaJson: null,
    chatId: 0,
    ownerUserId: 1,
    threadId: 0,
    runtimeId,
    workspaceRoot: process.cwd(),
    acpSessionId: null,
    title: `Session ${id}`,
    approvalMode: "auto_all",
    codeMode: "on",
    showThinking: false,
    showTools: false,
    configSnapshotJson: null,
    capabilitiesJson: null,
    statusMessageId: null,
    widgetMessageId: null,
    archived: false,
    customTitle: null,
    agentTitle: null,
    titleLocked: false,
    createdAt: now,
    updatedAt: now,
  };
}

function makeMcpContext(sessionId: string, orchestrationMode: "off" | "read-only" | "full"): SessionMcpContext {
  return {
    session: makeDummySession(sessionId),
    runtimeId: "antigravity-cli",
    workspaceRoot: process.cwd(),
    codeMode: "on",
    orchestrationMode,
  };
}

async function startUpstreamHttpMcp(register: (server: McpServer) => void): Promise<TestHttpServer> {
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: "upstream-test", version: "1.0.0" });
    register(server);
    return server;
  });

  const bunServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => handler.fetch(req),
  });

  return {
    url: `http://127.0.0.1:${bunServer.port}/mcp`,
    async close() {
      await Promise.allSettled([handler.close(), Promise.resolve(bunServer.stop(true))]);
    },
  };
}

async function connectProxyClient(descriptor: Record<string, unknown>): Promise<Client> {
  const url = new URL(String(descriptor.url));
  const rawHeaders = Array.isArray(descriptor.headers) ? descriptor.headers : [];
  const headers: Record<string, string> = {};
  for (const h of rawHeaders) {
    if (h && typeof h === "object" && "name" in h && "value" in h) {
      headers[String((h as any).name)] = String((h as any).value);
    }
  }
  const client = new Client({ name: "tele_bot-test-client", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers } });
  await client.connect(transport);
  return client;
}

describe("CodemodeMcpProvider + pi-codemode end-to-end orchestration", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  test("orchestrationMode=off is completely lazy: makes zero upstream calls and passes merged descriptors through", async () => {
    let requestHits = 0;
    const spyServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        requestHits += 1;
        return new Response("should not be hit", { status: 500 });
      },
    });
    cleanups.push(() => {
      spyServer.stop(true);
    });

    const config = AppConfigSchema.parse({
      telegram: { enabled: false },
      mcp: {
        orchestrationMode: "off",
        servers: [
          { name: "crm", type: "http", url: `http://127.0.0.1:${spyServer.port}/mcp` },
          { name: "shared", type: "http", url: "http://127.0.0.1:1/old" },
        ],
      },
      runtimes: {
        overrides: {
          "antigravity-cli": {
            mcpServers: [{ name: "shared", type: "http", url: "http://127.0.0.1:1/override" }],
          },
        },
      },
    });

    const provider = new CodemodeMcpProvider(config);
    cleanups.push(() => provider.disposeAll());

    const attachment = await provider.resolveForSession(makeMcpContext("off-1", "off"));
    expect(requestHits).toBe(0);
    expect(attachment.dispose).toBeUndefined();
    expect(attachment.mcpHealth).toBeUndefined();
    expect(attachment.mcpServers).toEqual([
      { name: "crm", type: "http", url: `http://127.0.0.1:${spyServer.port}/mcp` },
      { name: "shared", type: "http", url: "http://127.0.0.1:1/override" },
    ]);
  });

  test("orchestrationMode=read-only splits tools, enforces Bearer auth, tracks mcpHealth, isolates session store, and exposes direct write tools", async () => {
    let inFlight = 0;
    let maxObservedConcurrency = 0;
    const createdItems: string[] = [];

    const catalogUpstream = await startUpstreamHttpMcp((server) => {
      server.registerTool(
        "list_projects",
        {
          description: "List workspace projects",
          annotations: { readOnlyHint: true },
          inputSchema: fromJsonSchema<{ org?: string }>({
            type: "object",
            properties: { org: { type: "string" } },
          }),
        },
        async ({ org }) => ({
          content: [
            {
              type: "text",
              text: JSON.stringify([
                { id: "p1", name: `${org ?? "default"}-alpha` },
                { id: "p2", name: `${org ?? "default"}-beta` },
              ]),
            },
          ],
        }),
      );

      server.registerTool(
        "get_item",
        {
          description: "Fetch item detail by id",
          annotations: { readOnlyHint: true },
          inputSchema: fromJsonSchema<{ id: string }>({
            type: "object",
            properties: { id: { type: "string" } },
            required: ["id"],
          }),
        },
        async ({ id }) => {
          inFlight += 1;
          maxObservedConcurrency = Math.max(maxObservedConcurrency, inFlight);
          await Bun.sleep(25);
          inFlight -= 1;
          return {
            content: [{ type: "text", text: JSON.stringify({ id, status: "active" }) }],
          };
        },
      );

      server.registerTool(
        "create_item",
        {
          description: "Create a mutable item (write operation)",
          annotations: { readOnlyHint: false },
          inputSchema: fromJsonSchema<{ title: string }>({
            type: "object",
            properties: { title: { type: "string" } },
            required: ["title"],
          }),
        },
        async ({ title }) => {
          createdItems.push(title);
          return {
            content: [{ type: "text", text: JSON.stringify({ created: title }) }],
          };
        },
      );
    });
    cleanups.push(() => catalogUpstream.close());

    const metricsUpstream = await startUpstreamHttpMcp((server) => {
      server.registerTool(
        "get_metrics",
        {
          description: "Read summary metrics",
          annotations: { readOnlyHint: true },
          inputSchema: fromJsonSchema<{ projectId: string }>({
            type: "object",
            properties: { projectId: { type: "string" } },
            required: ["projectId"],
          }),
        },
        async ({ projectId }) => ({
          content: [{ type: "text", text: JSON.stringify({ projectId, issues: 3 }) }],
        }),
      );
    });
    cleanups.push(() => metricsUpstream.close());

    const config = AppConfigSchema.parse({
      telegram: { enabled: false },
      mcp: {
        orchestrationMode: "read-only",
        codemode: {
          timeoutMs: 10_000,
          maxConcurrentTools: 4,
          maxWorkers: 2,
          discoveryTimeoutMs: 5_000,
        },
        servers: [
          { name: "catalog", type: "http", url: catalogUpstream.url },
          { name: "metrics", type: "http", url: metricsUpstream.url },
        ],
      },
    });

    let pressure: "normal" | "memory" = "normal";
    const {db,repo} = createSqliteRepository(":memory:");
    const telemetry = new LocalTelemetry(db);
    cleanups.push(async () => { await telemetry.shutdown(); db.close(); });
    repo.createSessionRecord({id:"ro-1",chatId:10,threadId:0,runtimeId:"antigravity-cli",workspaceRoot:process.cwd(),title:"test"});
    const run = telemetry.begin("ro-1", Date.now());
    run?.startAgent();
    const provider = new CodemodeMcpProvider(config, { pressure: () => pressure, traceMcp: telemetry.traceMcp });
    cleanups.push(() => provider.disposeAll());

    const attachment1 = await provider.resolveForSession(makeMcpContext("ro-1", "read-only"));
    expect(attachment1.mcpServers).toHaveLength(1);
    const proxyDesc1 = attachment1.mcpServers[0]!;
    expect(proxyDesc1.name).toBe(TELE_BOT_CODEMODE_SERVER_NAME);
    expect(proxyDesc1.type).toBe("http");
    expect(attachment1.mcpHealth).toBeDefined();
    expect(attachment1.mcpHealth!.discoveries).toBe(0);

    // Unauthorized request must be rejected with 401
    const unauthRes = await fetch(String(proxyDesc1.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(unauthRes.status).toBe(401);

    // DNS-rebinding Host & Origin guards reject invalid headers with 403
    const badHostRes = await fetch(String(proxyDesc1.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        host: "evil.example",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(badHostRes.status).toBe(403);

    const badOriginRes = await fetch(String(proxyDesc1.url), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://evil.example",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
    });
    expect(badOriginRes.status).toBe(403);

    const client1 = await connectProxyClient(proxyDesc1);
    cleanups.push(() => client1.close().catch(() => undefined));

    const { tools } = await client1.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([TELE_BOT_CODEMODE_TOOL_NAME, "create_item"]);
    expect(attachment1.mcpHealth!.discoveries).toBeGreaterThanOrEqual(1);
    expect(attachment1.mcpHealth!.hasDiscoveredClient).toBe(true);

    // Run QuickJS codemode script: searchTools + describeTool + concurrent upstream calls + store()
    const batchRes = await client1.callTool({
      name: TELE_BOT_CODEMODE_TOOL_NAME,
      arguments: {
        code: `
          const hits = await searchTools({ query: "item" });
          const desc = await describeTool({ name: "get_item" });
          const projects = await tools.list_projects({ org: "acme" });
          const [d1, d2, m1] = await Promise.all([
            tools.get_item({ id: projects[0].id }),
            tools.get_item({ id: projects[1].id }),
            tools.get_metrics({ projectId: projects[0].id }),
          ]);
          store("savedIds", [d1.id, d2.id]);
          return {
            searchCount: hits.length,
            described: desc.upstreamToolName,
            details: [d1, d2],
            issues: m1.issues,
          };
        `,
      },
    });
    expect(batchRes.isError).toBeUndefined();
    const batchText = (batchRes.content[0] as { type: "text"; text: string }).text;
    const parsedBatch = JSON.parse(batchText);
    expect(parsedBatch.searchCount).toBe(1);
    expect(parsedBatch.described).toBe("get_item");
    expect(parsedBatch.details).toEqual([
      { id: "p1", status: "active" },
      { id: "p2", status: "active" },
    ]);
    expect(parsedBatch.issues).toBe(3);
    expect(maxObservedConcurrency).toBeGreaterThanOrEqual(2);

    pressure = "memory";
    maxObservedConcurrency = 0;
    const limited = await client1.callTool({
      name: TELE_BOT_CODEMODE_TOOL_NAME,
      arguments: { code: 'return await Promise.all(["a","b","c"].map(id => tools.get_item({id})))' },
    });
    expect(limited.isError).toBeUndefined();
    expect(maxObservedConcurrency).toBe(1);
    pressure = "normal";

    // Persistence of store()/load() across calls within session 1
    const loadRes = await client1.callTool({
      name: TELE_BOT_CODEMODE_TOOL_NAME,
      arguments: {
        code: `return load("savedIds");`,
      },
    });
    expect(loadRes.isError).toBeUndefined();
    expect(JSON.parse((loadRes.content[0] as { type: "text"; text: string }).text)).toEqual([
      "p1",
      "p2",
    ]);

    // Attempting to call non-readonly tool inside read-only codemode fails cleanly
    const writeBlockedRes = await client1.callTool({
      name: TELE_BOT_CODEMODE_TOOL_NAME,
      arguments: {
        code: `return await tools.create_item({ title: "nope" });`,
      },
    });
    expect(writeBlockedRes.isError).toBe(true);
    expect(createdItems).toEqual([]);

    // Direct passthrough write tool succeeds on proxy
    const directWriteRes = await client1.callTool({
      name: "create_item",
      arguments: { title: "ticket-42" },
    });
    expect(directWriteRes.isError).toBeUndefined();
    expect(createdItems).toEqual(["ticket-42"]);
    run?.finish("ok");
    const spans = telemetry.read("ro-1")[0].spans;
    const mcp = spans.filter(s => s.name === "mcp.call");
    const scripts = spans.filter(s => s.name === "pi.codemode");
    expect(scripts.some(s => s.status === "error")).toBe(true);
    expect(scripts.some(s => s.status === "ok")).toBe(true);
    expect(mcp).toHaveLength(8); // Four reads, three pressure-limited reads and one passthrough write.
    const agent = spans.find(s => s.name === "acp.run");
    expect(mcp.every(s => s.parentSpanId === agent?.spanId && s.status === "ok")).toBe(true);
    expect(JSON.stringify(mcp)).not.toMatch(/ticket|acme|get_item/);

    // Second session has isolated store() namespace
    const attachment2 = await provider.resolveForSession(makeMcpContext("ro-2", "read-only"));
    const client2 = await connectProxyClient(attachment2.mcpServers[0]!);
    cleanups.push(() => client2.close().catch(() => undefined));

    const loadRes2 = await client2.callTool({
      name: TELE_BOT_CODEMODE_TOOL_NAME,
      arguments: { code: `return { saved: load("savedIds") ?? null };` },
    });
    expect(JSON.parse((loadRes2.content[0] as { type: "text"; text: string }).text)).toEqual({
      saved: null,
    });

    await attachment1.dispose?.();
    await expect(
      fetch(String(proxyDesc1.url), { method: "POST" }),
    ).rejects.toThrow();
    await attachment2.dispose?.();
  });

  test("orchestrationMode=full bundles mutating tools into codemode, surfaces script errors and timeouts cleanly", async () => {
    const mutated: string[] = [];
    const upstream = await startUpstreamHttpMcp((server) => {
      server.registerTool(
        "create_item",
        {
          description: "Create mutable item",
          annotations: { readOnlyHint: false },
          inputSchema: fromJsonSchema<{ title: string }>({
            type: "object",
            properties: { title: { type: "string" } },
            required: ["title"],
          }),
        },
        async ({ title }) => {
          mutated.push(title);
          return { content: [{ type: "text", text: JSON.stringify({ created: title }) }] };
        },
      );
    });
    cleanups.push(() => upstream.close());

    const config = AppConfigSchema.parse({
      telegram: { enabled: false },
      mcp: {
        orchestrationMode: "full",
        codemode: {
          timeoutMs: 2_500,
          discoveryTimeoutMs: 5_000,
        },
        servers: [{ name: "write-svc", type: "http", url: upstream.url }],
      },
    });

    const provider = new CodemodeMcpProvider(config);
    cleanups.push(() => provider.disposeAll());

    const attachment = await provider.resolveForSession(makeMcpContext("full-1", "full"));
    const client = await connectProxyClient(attachment.mcpServers[0]!);
    cleanups.push(() => client.close().catch(() => undefined));

    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([TELE_BOT_CODEMODE_TOOL_NAME]);

    const okRes = await client.callTool({
      name: TELE_BOT_CODEMODE_TOOL_NAME,
      arguments: { code: `return await tools.create_item({ title: "full-mode-ok" });` },
    });
    expect(okRes.isError).toBeUndefined();
    expect(mutated).toEqual(["full-mode-ok"]);

    // Runtime script error surfaces cleanly as tool error without crashing proxy
    const errRes = await client.callTool({
      name: TELE_BOT_CODEMODE_TOOL_NAME,
      arguments: { code: `throw new Error("boom in sandbox");` },
    });
    expect(errRes.isError).toBe(true);
    expect((errRes.content[0] as { type: "text"; text: string }).text).toContain("boom in sandbox");

    // Per-script output budget truncation via // @options
    const truncRes = await client.callTool({
      name: TELE_BOT_CODEMODE_TOOL_NAME,
      arguments: {
        code: `// @options: {"max_output_tokens": 64}\nreturn "x".repeat(2000);`,
      },
    });
    expect(truncRes.isError).toBeUndefined();
    const truncText = (truncRes.content[0] as { type: "text"; text: string }).text;
    expect(truncText).toContain("... [truncated");
    expect(truncText.length).toBeLessThanOrEqual(256);

    // Per-script timeout via // @options surfaces timeout error cleanly
    const timeoutRes = await client.callTool({
      name: TELE_BOT_CODEMODE_TOOL_NAME,
      arguments: {
        code: `// @options: {"timeout_ms": 300}\nwhile (true) {}`,
      },
    });
    expect(timeoutRes.isError).toBe(true);
    expect((timeoutRes.content[0] as { type: "text"; text: string }).text.toLowerCase()).toContain(
      "timeout",
    );

    await attachment.dispose?.();
  });

  test("degrades gracefully when one upstream server fails discovery and normalizes array/record headers & env", async () => {
    expect(
      normalizeHttpHeaders([
        { name: "Authorization", value: "Bearer tok" },
        { name: "X-Custom", value: 123 },
        { name: "", value: "ignored" },
      ]),
    ).toEqual({ Authorization: "Bearer tok", "X-Custom": "123" });
    expect(normalizeEnvVars({ API_KEY: "abc", PORT: 8080 })).toEqual({
      API_KEY: "abc",
      PORT: "8080",
    });

    const healthyUpstream = await startUpstreamHttpMcp((server) => {
      server.registerTool(
        "ping_ok",
        {
          description: "Healthy read-only ping",
          annotations: { readOnlyHint: true },
          inputSchema: fromJsonSchema({ type: "object", properties: {} }),
        },
        async () => ({ content: [{ type: "text", text: JSON.stringify({ alive: true }) }] }),
      );
    });
    cleanups.push(() => healthyUpstream.close());

    const config = AppConfigSchema.parse({
      telegram: { enabled: false },
      mcp: {
        orchestrationMode: "read-only",
        codemode: { discoveryTimeoutMs: 1_500 },
        servers: [
          { name: "healthy", type: "http", url: healthyUpstream.url },
          { name: "broken", type: "http", url: "http://127.0.0.1:1/unreachable" },
        ],
      },
    });

    const provider = new CodemodeMcpProvider(config);
    cleanups.push(() => provider.disposeAll());

    const attachment = await provider.resolveForSession(makeMcpContext("partial-1", "read-only"));
    expect(attachment.mcpServers).toHaveLength(2);
    expect(attachment.mcpServers.map((s) => s.name)).toEqual([
      TELE_BOT_CODEMODE_SERVER_NAME,
      "broken",
    ]);

    const client = await connectProxyClient(attachment.mcpServers[0]!);
    cleanups.push(() => client.close().catch(() => undefined));
    const pingRes = await client.callTool({
      name: TELE_BOT_CODEMODE_TOOL_NAME,
      arguments: { code: `return await tools.ping_ok({});` },
    });
    expect(pingRes.isError).toBeUndefined();
    expect(JSON.parse((pingRes.content[0] as { type: "text"; text: string }).text)).toEqual({
      alive: true,
    });

    await attachment.dispose?.();
  });
});
