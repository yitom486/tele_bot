import { randomBytes } from "node:crypto";
import {
  createMcpHandler,
  hostHeaderValidationResponse,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  originValidationResponse,
  Server,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/server";
import type { McpConnectionHealth } from "@yitom/acp-client";
import { timingSafeEqualText } from "../config/secret-compare";
import {
  type CodemodeExecutionExecutor,
  TELE_BOT_CODEMODE_SERVER_NAME,
  TELE_BOT_CODEMODE_TOOL_NAME,
} from "./codemode-sandbox";

export interface CodemodeMcpProxyHandle {
  readonly url: string;
  readonly authToken: string;
  readonly serverName: string;
  close(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractBearerToken(headerValue: string | null): string | null {
  if (!headerValue) return null;
  const match = headerValue.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() ?? null;
}

function buildAdvertisedTools(executor: CodemodeExecutionExecutor): Tool[] {
  const tools: Tool[] = [];
  if (executor.orchestratedTools.length > 0) {
    tools.push(executor.toolDefinition);
  }
  for (const passthrough of executor.passthroughTools) {
    tools.push({
      ...passthrough.upstream.tool,
      name: passthrough.exposedName,
    });
  }
  return tools;
}

/**
 * Start a loopback-only HTTP MCP server (`127.0.0.1:0`) secured with per-session
 * Bearer auth, host/origin validation, and `McpHealthMonitorLike.discovered` signaling.
 */
export async function startCodemodeMcpProxy(options: {
  executor: CodemodeExecutionExecutor;
  health?: McpConnectionHealth;
  healthClientMarker?: object;
  idleTimeoutSec?: number;
}): Promise<CodemodeMcpProxyHandle> {
  const healthMarker = options.healthClientMarker ?? {};
  return startLoopbackMcpProxy({
    name: TELE_BOT_CODEMODE_SERVER_NAME,
    tools: buildAdvertisedTools(options.executor),
    idleTimeoutSec: options.idleTimeoutSec,
    onList: () => options.health?.discovered(healthMarker),
    call: (toolName, args, signal) =>
      toolName === TELE_BOT_CODEMODE_TOOL_NAME && options.executor.orchestratedTools.length > 0
        ? options.executor.executeCode(args, signal)
        : options.executor.callPassthroughTool(toolName, args, signal),
    close: () => options.executor.close(),
  });
}

export async function startLoopbackMcpProxy(options: {
  name: string;
  tools: Tool[];
  idleTimeoutSec?: number;
  onList: () => void;
  call: (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<CallToolResult>;
  close?: () => Promise<void>;
}): Promise<CodemodeMcpProxyHandle> {
  const authToken = randomBytes(24).toString("base64url");
  const advertisedTools = options.tools;
  const outputSchemaByName = new Map<string, Readonly<Record<string, unknown>> | undefined>(
    advertisedTools.map((tool) => [
      tool.name,
      isRecord(tool.outputSchema) ? (tool.outputSchema as Readonly<Record<string, unknown>>) : undefined,
    ]),
  );

  const handler = createMcpHandler(() => {
    const server = new Server(
      {
        name: options.name,
        version: "1.0.0",
      },
      {
        capabilities: {
          tools: {},
        },
      },
    );

    server.setRequestHandler("tools/list", async () => {
      options.onList();
      return {
        tools: advertisedTools,
      };
    });

    server.setRequestHandler("tools/call", async (request, ctx) => {
      const toolName = request.params.name;
      const args = isRecord(request.params.arguments) ? request.params.arguments : {};
      const signal = ctx.mcpReq.signal;

      const result = await options.call(toolName, args, signal);

      return server.projectCallToolResult(result, outputSchemaByName.get(toolName));
    });

    return server;
  });

  const allowedHostnames = localhostAllowedHostnames();
  const allowedOrigins = localhostAllowedOrigins();

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: Math.min(255, Math.max(30, options.idleTimeoutSec ?? 120)),
    fetch: async (req) => {
      const url = new URL(req.url);
      if (url.pathname !== "/mcp") {
        return new Response("Not Found", { status: 404 });
      }

      const hostRejected = hostHeaderValidationResponse(req, allowedHostnames);
      if (hostRejected) {
        return hostRejected;
      }

      const originRejected = originValidationResponse(req, allowedOrigins);
      if (originRejected) {
        return originRejected;
      }

      const provided = extractBearerToken(req.headers.get("authorization"));
      if (!provided || !timingSafeEqualText(provided, authToken)) {
        return new Response("Unauthorized", {
          status: 401,
          headers: {
            "www-authenticate": 'Bearer realm="tele_bot_mcp"',
          },
        });
      }

      return handler.fetch(req);
    },
  });

  let closed = false;
  return {
    url: `http://127.0.0.1:${server.port}/mcp`,
    authToken,
    serverName: options.name,
    async close() {
      if (closed) return;
      closed = true;
      await Promise.allSettled([
        handler.close(),
        options.close?.(),
        Promise.resolve(server.stop(true)),
      ]);
    },
  };
}
