import type {
  AcpDisconnectOptions,
  AcpMcpHealthMonitor,
  AcpMcpProcessRestartInput,
  AcpSessionOpenReport,
} from "@yitom/acp-client";
import type { AppConfig } from "../config/schema";
import type { McpServerDescriptor, SessionMcpAttachment, SessionRecord } from "../domain/models";
import type { ProjectDocuments } from "../mcp/project-documents";
import type { ProjectMcp } from "../mcp/project-mcp";
import { SKILL_PROXY } from "../mcp/project-discovery";
import { mergeMcpServerLists } from "../domain/rules";
import type { McpProviderPort, SessionRepositoryPort } from "../ports/outbound";

async function disposeAttachment(attachment: SessionMcpAttachment): Promise<void> {
  await attachment.dispose?.();
}

// Each connection attempt owns its resources, including providers that finish after disconnect.
export class SessionResources {
  documents?: ProjectDocuments;
  private readonly attachments: SessionMcpAttachment[] = [];
  private readonly hints: NonNullable<SessionMcpAttachment["promptHint"]>[] = [];
  private readonly lifetime = new AbortController();
  private disposed = false;

  get closed(): boolean {
    return this.disposed;
  }

  sessionOpened(servers: readonly McpServerDescriptor[], status?: AcpSessionOpenReport["mcpStatus"]): void {
    if (this.closed) return;
    for (const attachment of this.attachments) {
      if (!attachment.onSessionOpen && !attachment.promptHint) continue;
      // Only the winning descriptors survive a same-name override.
      const included = attachment.mcpServers.length > 0 && attachment.mcpServers.every(s => servers.includes(s));
      if (!included || status === "not_accepted" || status === "none") {
        attachment.onSessionOpen?.("rejected");
        continue;
      }
      attachment.onSessionOpen?.(status ?? "unconfirmed");
      if (attachment.promptHint) this.hints.push(attachment.promptHint);
    }
  }

  promptHint(text: string): string {
    if (this.closed || !text || /^\s*\//.test(text)) return "";
    return this.hints.map(hint => hint(text)).filter(Boolean).join("\n");
  }

  async close(
    client: { disconnect(reason: string, options?: AcpDisconnectOptions): Promise<void> } | null,
    reason: string,
    options?: AcpDisconnectOptions,
  ): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.hints.length = 0;
    this.lifetime.abort();
    try {
      await client?.disconnect(reason, options);
    } catch {
      // A failed runtime must not prevent independent providers from closing.
    }
    await Promise.allSettled(this.attachments.splice(0).map(disposeAttachment));
  }

  async resolveMcp({ record, providers, project, config, repo }: {
    project?: ProjectMcp;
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

    for (const provider of project ? [...providers, project] : providers) {
      if (provider === project && !serverLists.length) {
        serverLists.push(config.mcp.servers, override?.mcpServers ?? []);
      }
      if (this.closed) break;
      try {
        const attachment = await provider.resolveForSession(ctx, this.lifetime.signal);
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

    if (project && !this.closed) {
      try {
        const docs = await project.resolveDocuments(record, this.lifetime.signal);
        if (docs && !this.closed) {
          const attachment = await docs.attach(this.lifetime.signal);
          if (this.closed || (attachment.mcpServers.length && mcpServers.some(s => s.name === SKILL_PROXY))) {
            await disposeAttachment(attachment);
            if (!this.closed) throw new Error("reserved proxy name");
          } else {
            this.attachments.push(attachment);
            mcpServers.push(...attachment.mcpServers);
            this.documents = docs;
          }
        }
      } catch {
        if (!this.closed) repo.appendEventLog({
          sessionId: record.id, kind: "mcp:error", summary: "项目规则或技能加载失败，请检查项目配置。",
        });
      }
    }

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
