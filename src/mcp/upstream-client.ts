import {
  Client,
  SSEClientTransport,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type { CallToolResult, Tool } from "@modelcontextprotocol/server";
import type { McpServerDescriptor } from "../domain/models";
import { omitGatewaySecretEnv } from "../shared/gateway-env";

export interface UpstreamToolDefinition {
  serverName: string;
  descriptor: McpServerDescriptor;
  tool: Tool;
  readOnly: boolean;
}

export interface UpstreamDiscoveryFailure {
  serverName: string;
  descriptor: McpServerDescriptor;
  reason: string;
}

export interface UpstreamDiscoveryResult {
  tools: UpstreamToolDefinition[];
  failures: UpstreamDiscoveryFailure[];
}

interface ConnectedUpstream {
  client: Client;
  close: () => Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalize HTTP header configuration from either ACP's `[{ name, value }]`
 * array shape or YAML/JSON `{ Key: Value }` object maps.
 */
export function normalizeHttpHeaders(headers: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (Array.isArray(headers)) {
    for (const entry of headers) {
      if (!isRecord(entry)) continue;
      const name = typeof entry.name === "string" ? entry.name.trim() : "";
      if (!name || entry.value === undefined || entry.value === null) continue;
      out[name] = String(entry.value);
    }
    return out;
  }
  if (isRecord(headers)) {
    for (const [k, v] of Object.entries(headers)) {
      const name = k.trim();
      if (!name || v === undefined || v === null) continue;
      out[name] = String(v);
    }
  }
  return out;
}

/**
 * Normalize env var configuration from either `[{ name, value }]` or `{ KEY: VALUE }`.
 */
export function normalizeEnvVars(env: unknown): Record<string, string> {
  return normalizeHttpHeaders(env);
}

/**
 * Conservative read-only classification per MCP ToolAnnotations:
 * only tools explicitly declaring `annotations.readOnlyHint === true`
 * count as read-only for `"read-only"` orchestration mode.
 */
export function isReadOnlyUpstreamTool(tool: Tool): boolean {
  return tool.annotations?.readOnlyHint === true;
}

function normalizeStringArgs(args: unknown): string[] {
  if (!Array.isArray(args)) return [];
  return args.map((item) => String(item));
}

function descriptorCacheKey(descriptor: McpServerDescriptor): string {
  const type = descriptor.type ?? (typeof descriptor.url === "string" ? "http" : "stdio");
  const normalized = {
    type,
    name: descriptor.name,
    url: typeof descriptor.url === "string" ? descriptor.url : "",
    headers: normalizeHttpHeaders(descriptor.headers),
    command: typeof descriptor.command === "string" ? descriptor.command : "",
    args: normalizeStringArgs(descriptor.args),
    env: normalizeEnvVars(descriptor.env),
  };
  return JSON.stringify(normalized);
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function createBaseClient(): Client {
  return new Client({
    name: "tele_bot-mcp-pool",
    version: "1.0.0",
  });
}

interface ProjectConnection {
  root: string;
  signal?: AbortSignal;
  timeout: number;
}

async function connectHttpWithSseFallback(
  url: URL,
  headers: Record<string, string>,
  mode: "http" | "sse",
  project?: ProjectConnection,
): Promise<ConnectedUpstream> {
  const requestInit: RequestInit | undefined = project
    ? { headers, redirect: "error" }
    : Object.keys(headers).length ? { headers } : undefined;

  if (mode === "sse") {
    const client = createBaseClient();
    const transport = new SSEClientTransport(url, requestInit ? { requestInit } : undefined);
    await client.connect(transport);
    return {
      client,
      close: async () => {
        await client.close().catch(() => undefined);
      },
    };
  }

  const streamableClient = createBaseClient();
  const streamableTransport = new StreamableHTTPClientTransport(
    url,
    requestInit ? { requestInit } : undefined,
  );
  try {
    await streamableClient.connect(streamableTransport, project);
    return {
      client: streamableClient,
      close: async () => {
        await streamableClient.close().catch(() => undefined);
      },
    };
  } catch (streamableErr) {
    await streamableClient.close().catch(() => undefined);
    if (project) throw streamableErr;
    const sseClient = createBaseClient();
    const sseTransport = new SSEClientTransport(url, requestInit ? { requestInit } : undefined);
    try {
      await sseClient.connect(sseTransport);
      return {
        client: sseClient,
        close: async () => {
          await sseClient.close().catch(() => undefined);
        },
      };
    } catch {
      await sseClient.close().catch(() => undefined);
      throw streamableErr;
    }
  }
}

async function connectUpstreamDescriptor(descriptor: McpServerDescriptor, project?: ProjectConnection): Promise<ConnectedUpstream> {
  const type = typeof descriptor.type === "string" ? descriptor.type : undefined;
  const urlString = typeof descriptor.url === "string" ? descriptor.url : undefined;
  const command = typeof descriptor.command === "string" ? descriptor.command : undefined;

  if (type === "sse" || (type === "http" && urlString) || (!type && urlString)) {
    if (!urlString) {
      throw new Error(`MCP server "${descriptor.name}" (${type ?? "http"}) is missing a valid url.`);
    }
    const url = new URL(urlString);
    const headers = normalizeHttpHeaders(descriptor.headers);
    return connectHttpWithSseFallback(url, headers, type === "sse" ? "sse" : "http", project);
  }

  if (type === "stdio" || (!type && command)) {
    if (!command) {
      throw new Error(`MCP stdio server "${descriptor.name}" is missing a valid command.`);
    }
    const baseEnv = project ? {} : omitGatewaySecretEnv(process.env as Record<string, string | undefined>);
    const configuredEnv = omitGatewaySecretEnv(normalizeEnvVars(descriptor.env));
    const mergedEnv = { ...baseEnv, ...configuredEnv };
    const transport = new StdioClientTransport({
      command,
      cwd: project?.root,
      args: normalizeStringArgs(descriptor.args),
      env: mergedEnv,
      stderr: project ? "ignore" : "pipe",
    });
    const client = createBaseClient();
    try {
      await client.connect(transport, project);
    } catch (err) {
      await transport.close().catch(() => undefined);
      throw err;
    }
    return {
      client,
      close: async () => {
        await client.close().catch(() => undefined);
      },
    };
  }

  throw new Error(
    `MCP server "${descriptor.name}" has unsupported transport configuration (type="${String(type ?? "")}").`,
  );
}

/**
 * Shared pool of upstream MCP client connections reused across ACP sessions.
 */
export class UpstreamMcpPool {
  private readonly connections = new Map<string, Promise<ConnectedUpstream>>();
  constructor(private readonly project?: ProjectConnection) {}

  isConnected(descriptor: McpServerDescriptor): boolean {
    return this.connections.has(descriptorCacheKey(descriptor));
  }

  private getOrConnect(descriptor: McpServerDescriptor): Promise<ConnectedUpstream> {
    const key = descriptorCacheKey(descriptor);
    const existing = this.connections.get(key);
    if (existing) {
      return existing;
    }

    const pending = connectUpstreamDescriptor(descriptor, this.project)
      .then((connected) => {
        const previousOnClose = connected.client.onclose;
        connected.client.onclose = () => {
          if (this.connections.get(key) === pending) this.connections.delete(key);
          previousOnClose?.();
        };
        return connected;
      })
      .catch((err) => {
        if (this.connections.get(key) === pending) this.connections.delete(key);
        throw err;
      });

    this.connections.set(key, pending);
    return pending;
  }

  /**
   * Connect (or reuse cached connections) and list tools for each configured upstream descriptor.
   * Individual server failures/timeouts are isolated into `failures` so healthy servers still load.
   */
  async discoverAll(
    descriptors: readonly McpServerDescriptor[],
    timeoutMs: number,
  ): Promise<UpstreamDiscoveryResult> {
    if (descriptors.length === 0) {
      return { tools: [], failures: [] };
    }

    const settled = await Promise.all(
      descriptors.map(async (descriptor) => {
        const serverName =
          typeof descriptor.name === "string" && descriptor.name.trim()
            ? descriptor.name.trim()
            : "unnamed";
        try {
          const discovered = await withTimeout(
            (async () => {
              const upstream = await this.getOrConnect(descriptor);
              const { tools } = await upstream.client.listTools(undefined, this.project);
              return tools.map<UpstreamToolDefinition>((tool) => ({
                serverName,
                descriptor,
                tool,
                readOnly: isReadOnlyUpstreamTool(tool),
              }));
            })(),
            timeoutMs,
            `MCP tools/list for "${serverName}"`,
          );
          return { ok: true as const, tools: discovered };
        } catch (err) {
          const reason = this.project ? "Project MCP unavailable" : err instanceof Error ? err.message : String(err);
          console.warn(`[mcp-upstream] discovery failed for "${serverName}": ${reason}`);
          await this.evictDescriptor(descriptor);
          return {
            ok: false as const,
            failure: {
              serverName,
              descriptor,
              reason,
            },
          };
        }
      }),
    );

    const tools: UpstreamToolDefinition[] = [];
    const failures: UpstreamDiscoveryFailure[] = [];
    for (const entry of settled) {
      if (entry.ok) {
        tools.push(...entry.tools);
      } else {
        failures.push(entry.failure);
      }
    }
    return { tools, failures };
  }

  /**
   * Call a tool on a cached (or freshly connected) upstream MCP server.
   */
  async callTool(
    descriptor: McpServerDescriptor,
    toolName: string,
    args: Record<string, unknown>,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<CallToolResult> {
    if (this.project && !this.isConnected(descriptor)) {
      throw new Error("项目 MCP 已断开，请重新连接会话。");
    }
    try {
      const upstream = await this.getOrConnect(descriptor);
      return await upstream.client.callTool(
        { name: toolName, arguments: args },
        {
          signal: options?.signal,
          timeout: options?.timeoutMs,
        },
      );
    } catch (err) {
      // Evict stale transport on transport-level failure so subsequent calls reconnect cleanly.
      if (!options?.signal?.aborted) {
        await this.evictDescriptor(descriptor);
      }
      if (this.project) throw new Error("项目 MCP 调用失败，请检查服务状态。");
      throw err;
    }
  }

  private async evictDescriptor(descriptor: McpServerDescriptor): Promise<void> {
    const key = descriptorCacheKey(descriptor);
    const pending = this.connections.get(key);
    this.connections.delete(key);
    if (!pending) return;
    if (this.project) {
      void pending.then(connected => connected.close()).catch(() => undefined);
      return;
    }
    try {
      const connected = await pending;
      await connected.close();
    } catch {
      // already failed to connect
    }
  }

  async reset(): Promise<void> {
    await this.disposeAll();
  }

  async disposeAll(): Promise<void> {
    const entries = [...this.connections.values()];
    this.connections.clear();
    await Promise.allSettled(
      entries.map(async (pending) => {
        const connected = await pending;
        await connected.close();
      }),
    );
  }
}
