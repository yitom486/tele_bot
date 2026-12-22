import type { AppConfig, OperationsConfig } from "../config/schema";
import { normalizePrincipalId } from "../domain/rules";
import type {
  McpProviderPort,
  SessionMcpContext,
  SessionRepositoryPort,
  SessionMcpAttachment,
} from "../ports/outbound";
import type { OperationsDiagnosis } from "../shared/operations";
import { startLoopbackMcp, type LoopbackMcpHandle } from "../mcp/loopback-server";
import { createOperationsServer, OPS_GUIDANCE, OPS_SERVER } from "../mcp/operations-server";

// Some clients omit the MCP initialize instructions. Remind them only on relevant turns.
function isHealthQuery(text: string, ops: OperationsConfig): boolean {
  const query = text.slice(0, 1024).toLowerCase();
  if (/巡检|tele_ops_check/.test(query)) return true;
  const intent = /检查|检测|查看|看看|看一下|看下|查一下|查询|排查|怎么样|如何|正常吗|多少|多高|还剩|状态|运行情况|健康|占用|可用|剩余|使用率|满了|宕机|异常|卡顿|过期|\b(check|inspect|health|status|usage|capacity|available|overloaded|down|slow|how much)\b/;
  if (!intent.test(query)) return false;
  const target = /设备|服务|主机|机器|节点|网关|进程|内存|磁盘|硬盘|负载|证书|\b(host|device|server|machine|node|gateway|worker|service|cpu|ram|memory|disk|load|tls|redis|systemd|docker)s?\b/;
  const mentions = ({ name }: { name: string }) => query.includes(name.toLowerCase());
  return target.test(query) || mentions(ops) || ops.peers.some(mentions) || ops.services.some(mentions);
}

export class OperationsMcpProvider implements McpProviderPort {
  readonly id = "tele-bot-ops";
  private readonly servers = new Set<LoopbackMcpHandle>();
  constructor(
    private readonly config: AppConfig,
    private readonly repo: Pick<SessionRepositoryPort, "getSessionById" | "appendEventLog">,
    private readonly read: (minutes: number) => OperationsDiagnosis,
  ) {}
  resolveForSession({ session }: SessionMcpContext, signal?: AbortSignal): SessionMcpAttachment | null {
    const { id, ownerPrincipalId } = session;
    const allowed = () => {
      const { operations, webapp } = this.config;
      if (!operations?.mcp || signal?.aborted || !operations.principals.includes(ownerPrincipalId))
        return false;
      const bypass =
        webapp.devBypassPrincipalId?.trim() ||
        (webapp.devBypassUserId ? "telegram:" + webapp.devBypassUserId : "");
      if (bypass && normalizePrincipalId(bypass, "telegram") === ownerPrincipalId) return false;
      const current = this.repo.getSessionById(id);
      return (
        !!current &&
        !current.archived &&
        current.ownerPrincipalId === ownerPrincipalId &&
        current.channel === "telegram" &&
        ownerPrincipalId === "telegram:" + current.externalChatId &&
        current.chatId > 0
      );
    };
    if (!allowed()) return null;
    const seen = new Set<string>();
    const record = (stage: "attached" | "rejected" | "listed" | "called", summary: string) => {
      if (seen.has(stage)) return;
      try {
        this.repo.appendEventLog({ sessionId: id, kind: "ops_mcp:" + stage, summary });
        seen.add(stage);
      } catch {
        // Observability must not break the connection or a successful read.
      }
    };
    const handle = startLoopbackMcp(OPS_SERVER, () => createOperationsServer(
      (minutes) => {
        if (!allowed()) return null;
        const result = this.read(minutes);
        record("called", "First successful read");
        return result;
      },
      () => {
        if (!allowed()) return false;
        record("listed", "Tool list requested");
        return true;
      },
    ));
    this.servers.add(handle);
    return {
      onSessionOpen(status) {
        if (allowed()) record(status === "rejected" ? "rejected" : "attached", status);
      },
      promptHint: (text) => {
        const ops = this.config.operations;
        return ops && isHealthQuery(text, ops) && allowed() ? OPS_GUIDANCE : undefined;
      },
      mcpServers: [
        {
          type: "http",
          name: handle.serverName,
          url: handle.url,
          headers: [{ name: "Authorization", value: "Bearer " + handle.authToken }],
        },
      ],
      dispose: async () => {
        this.servers.delete(handle);
        await handle.close();
      },
    };
  }
  async disposeAll() {
    const servers = [...this.servers];
    this.servers.clear();
    await Promise.allSettled(servers.map((server) => server.close()));
  }
}
