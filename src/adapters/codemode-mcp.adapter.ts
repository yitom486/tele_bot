import { hostToolPressure } from "../acp/session-memory";
import { McpConnectionHealth } from "@yitom/acp-client";
import type { AppConfig } from "../config/schema";
import { mergeMcpServerLists } from "../domain/rules";
import type { McpServerDescriptor } from "../domain/models";
import { createCodemodeExecutor, partitionOrchestratedTools } from "../mcp/codemode-sandbox";
import { type CodemodeMcpProxyHandle, startCodemodeMcpProxy } from "../mcp/proxy-server";
import { UpstreamMcpPool } from "../mcp/upstream-client";
import type { McpProviderPort, SessionMcpAttachment, SessionMcpContext } from "../ports/outbound";

/**
 * Lazy-activated MCP Aggregator + QuickJS-WASM Code Mode orchestrator (`McpProviderPort`).
 *
 * When `orchestrationMode === "off"` or zero servers apply to the session,
 * behaves with zero overhead identically to raw descriptor passthrough.
 * When active (`"read-only"` or `"full"`), connects to upstream MCP servers through a
 * shared `UpstreamMcpPool`, partitions read-only vs mutating tools, and exposes a local
 * per-session authenticated HTTP MCP proxy (`tele_bot_mcp`) offering the `codemode` tool
 * plus any passthrough write tools.
 */
export class CodemodeMcpProvider implements McpProviderPort {
  readonly id = "codemode-mcp";
  private readonly upstreamPool: UpstreamMcpPool;
  private readonly activeProxies = new Set<CodemodeMcpProxyHandle>();

  constructor(
    private readonly config: AppConfig,
    private readonly options?: {
      upstreamPool?: UpstreamMcpPool;
      pressure?: typeof hostToolPressure;
      traceMcp?: import("../ports/telemetry").TraceMcp;
    },
  ) {
    this.upstreamPool = options?.upstreamPool ?? new UpstreamMcpPool();
  }

  async resolveForSession(context: SessionMcpContext): Promise<SessionMcpAttachment> {
    const runtimeServers = this.config.runtimes.overrides[context.runtimeId]?.mcpServers ?? [];
    const merged = mergeMcpServerLists(
      this.config.mcp.servers as unknown as McpServerDescriptor[],
      runtimeServers as unknown as McpServerDescriptor[],
    );

    const mode = context.orchestrationMode ?? this.config.mcp.orchestrationMode;
    if (mode === "off" || merged.length === 0) {
      return {
        mcpServers: merged,
      };
    }

    const discovery = await this.upstreamPool.discoverAll(
      merged,
      this.config.mcp.codemode.discoveryTimeoutMs,
    );

    const { orchestrated } = partitionOrchestratedTools(discovery.tools, mode);
    if (orchestrated.length === 0) {
      // Zero orchestrated tools (e.g., all upstream servers failed or all tools are non-read-only in read-only mode)
      return {
        mcpServers: merged,
      };
    }

    const mcpHealth = new McpConnectionHealth();
    const healthClientMarker = { sessionId: context.session.id, proxy: "tele_bot_mcp" };

    const executor = createCodemodeExecutor({
      mode,
      allTools: discovery.tools,
      upstreamPool: this.upstreamPool,
      traceCall: name => this.options?.traceMcp?.(context.session.id, name),
      codemodeConfig: this.config.mcp.codemode,
      pressure: this.options?.pressure ?? hostToolPressure,
    });

    const proxy = await startCodemodeMcpProxy({
      executor,
      health: mcpHealth,
      healthClientMarker,
      idleTimeoutSec: Math.ceil(this.config.mcp.codemode.timeoutMs / 1000) + 30,
    });
    this.activeProxies.add(proxy);

    const proxyDescriptor: McpServerDescriptor = {
      type: "http",
      name: proxy.serverName,
      url: proxy.url,
      headers: [{ name: "Authorization", value: `Bearer ${proxy.authToken}` }],
    };

    const fallbackFailedDescriptors = discovery.failures.map((failure) => failure.descriptor);

    return {
      mcpServers: [proxyDescriptor, ...fallbackFailedDescriptors],
      mcpHealth,
      onColdRestart: async () => {
        await this.upstreamPool.reset();
      },
      dispose: async () => {
        this.activeProxies.delete(proxy);
        await proxy.close();
      },
    };
  }

  async disposeAll(): Promise<void> {
    const proxies = [...this.activeProxies];
    this.activeProxies.clear();
    await Promise.allSettled([
      ...proxies.map((proxy) => proxy.close()),
      this.upstreamPool.disposeAll(),
    ]);
  }
}
