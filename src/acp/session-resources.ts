import type {
  AcpDisconnectOptions,
  AcpMcpHealthMonitor,
  AcpMcpProcessRestartInput,
} from "@yitom/acp-client";
import type { AppConfig } from "../config/schema";
import type { SessionMcpAttachment, SessionRecord } from "../domain/models";
import { mergeMcpServerLists } from "../domain/rules";
import type { McpProviderPort, SessionRepositoryPort } from "../ports/outbound";

async function disposeAttachment(attachment: SessionMcpAttachment): Promise<void> {
  await attachment.dispose?.();
}

// Each connection attempt owns its resources, including providers that finish after disconnect.
export class SessionResources {
  private readonly attachments: SessionMcpAttachment[] = [];
  private disposed = false;

  get closed(): boolean {
    return this.disposed;
  }

  async close(
    client: { disconnect(reason: string, options?: AcpDisconnectOptions): Promise<void> } | null,
    reason: string,
    options?: AcpDisconnectOptions,
  ): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    try {
      await client?.disconnect(reason, options);
    } catch {
      // A failed runtime must not prevent independent providers from closing.
    }
    await Promise.allSettled(this.attachments.splice(0).map(disposeAttachment));
  }

  async resolveMcp({ record, providers, config, repo }: {
    record: SessionRecord;
    providers: readonly McpProviderPort[];
    config: AppConfig;
    repo: Pick<SessionRepositoryPort, "appendEventLog">;
  }): Promise<{
    mcpServers: Record<string, unknown>[];
    mcpHealth?: AcpMcpHealthMonitor;
    onColdRestart?: (input: AcpMcpProcessRestartInput) => Promise<void>;
  }> {
    const override = config.runtimes.overrides[record.runtimeId];
    if (providers.length === 0) {
      return {
        mcpServers: mergeMcpServerLists(config.mcp.servers, override?.mcpServers ?? []),
      };
    }

    const serverLists: Array<ReadonlyArray<Record<string, unknown>>> = [];
    let mcpHealth: AcpMcpHealthMonitor | undefined;
    let healthWarned = false;
    const coldRestartHandlers: Array<(input: unknown) => Promise<void>> = [];

    const ctx = {
      session: record,
      runtimeId: record.runtimeId,
      workspaceRoot: record.workspaceRoot,
      codeMode: record.codeMode,
      orchestrationMode: config.mcp.orchestrationMode,
    };

    for (const provider of providers) {
      if (this.closed) break;
      try {
        const attachment = await provider.resolveForSession(ctx);
        if (!attachment) continue;
        if (this.closed) {
          await disposeAttachment(attachment);
          break;
        }
        this.attachments.push(attachment);
        if (attachment.mcpServers.length > 0) {
          serverLists.push(attachment.mcpServers);
        }
        if (attachment.mcpHealth) {
          if (!mcpHealth) {
            mcpHealth = attachment.mcpHealth as AcpMcpHealthMonitor;
          } else if (!healthWarned) {
            healthWarned = true;
            repo.appendEventLog({
              sessionId: record.id,
              kind: "mcp:warn",
              summary: `Multiple MCP health monitors returned; keeping first monitor and ignoring monitor from ${provider.id}`,
            });
          }
        }
        if (attachment.onColdRestart) {
          coldRestartHandlers.push(attachment.onColdRestart);
        }
      } catch (err) {
        if (this.closed) break;
        repo.appendEventLog({
          sessionId: record.id,
          kind: "mcp:error",
          summary: `MCP provider ${provider.id} failed: ${err instanceof Error ? err.message : String(err)}`.slice(
            0,
            400,
          ),
        });
      }
    }

    const mcpServers =
      serverLists.length > 0
        ? mergeMcpServerLists(...serverLists)
        : mergeMcpServerLists(config.mcp.servers, override?.mcpServers ?? []);

    const onColdRestart =
      coldRestartHandlers.length > 0
        ? async (input: AcpMcpProcessRestartInput) => {
            for (const fn of coldRestartHandlers) {
              if (this.closed) return;
              await fn(input);
            }
          }
        : undefined;

    return { mcpServers, mcpHealth, onColdRestart };
  }
}
