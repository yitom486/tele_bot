import type { AppConfig } from "../config/schema";
import type { SessionMcpAttachment, SessionMcpContext } from "../domain/models";
import { mergeMcpServerLists } from "../domain/rules";
import type { McpProviderPort } from "../ports/outbound";

/**
 * Default MCP provider resolving static global `config.mcp.servers` and
 * per-runtime `config.runtimes.overrides[runtimeId].mcpServers` (runtime override wins on name collisions).
 */
export class ConfigMcpProvider implements McpProviderPort {
  readonly id = "config-mcp";

  constructor(private readonly config: AppConfig) {}

  resolveForSession(ctx: SessionMcpContext): SessionMcpAttachment {
    const runtimeServers = this.config.runtimes.overrides[ctx.runtimeId]?.mcpServers ?? [];
    const mcpServers = mergeMcpServerLists(this.config.mcp.servers, runtimeServers);
    return { mcpServers };
  }
}
