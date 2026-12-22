import { McpConnectionHealth } from "@yitom/acp-client";
import type { AppConfig } from "../config/schema";
import type { SessionMcpAttachment, SessionMcpContext, SessionRecord } from "../domain/models";
import type { McpProviderPort } from "../ports/outbound";
import type { ProjectConfigResult, ProjectConfigChange, ProjectResourceDto, ProjectServerDto } from "../shared/project-config";
import { createCodemodeExecutor } from "./codemode-sandbox";
import { PROJECT_PROXY, RULE_BUDGET, scanProject, type ProjectDocument } from "./project-discovery";
import { ProjectDocuments } from "./project-documents";
import { startCodemodeMcpProxy } from "./proxy-server";
import type { ToolPressure } from "./tool-limiter";
import { UpstreamMcpPool } from "./upstream-client";

type Summary = Pick<ProjectServerDto, "id" | "name" | "source"> & { kind: "mcp" | ProjectDocument["kind"]; bytes: number };
type LiveStatus = () => Pick<ProjectServerDto, "status" | "tools" | "listed" | "reason">;

// The runtime host owns both consent and transports. Nothing executable crosses the Worker RPC.
export class ProjectMcp implements McpProviderPort {
  readonly id = "project-mcp";
  private readonly grants = new Map<string, Map<string, Summary>>();
  private readonly live = new Map<string, Map<string, LiveStatus>>();

  constructor(
    private readonly config: AppConfig,
    private readonly pressure: () => ToolPressure,
    private readonly traceMcp?: import("../ports/telemetry").TraceMcp,
  ) {}

  forget(sessionId: string) {
    this.grants.delete(sessionId);
  }

  async inspect(
    session: SessionRecord,
    change: ProjectConfigChange | undefined,
    busy: () => boolean,
    detach: () => Promise<void>,
    documents: () => ProjectDocuments | undefined,
  ): Promise<ProjectConfigResult> {
    const scan = await scanProject(session, this.config).catch(() => ({
      servers: new Array<ProjectServerDto>(), resources: new Array<ProjectResourceDto>(), documents: new Map<string, never>(),
      warnings: ["项目目录不可用或超出允许范围，仍可撤销先前的授权。"],
    }));
    const grants = this.grants.get(session.id) ?? new Map<string, Summary>();
    if (change) {
      if (busy()) return { ok: false, error: "会话正在处理任务或等待审批，请在空闲时修改。" };
      if (change.enabled) {
        const document = scan.documents.get(change.id);
        const item = document ?? scan.servers.find(row => row.id === change.id && row.status === "available");
        if (!item) return { ok: false, error: "配置已变化或无法导入，请刷新后重新检查。" };
        if (grants.has(item.id)) return { ok: false, error: "已授权，请刷新。" };
        const kind = document?.kind ?? "mcp";
        const bytes = document ? Buffer.byteLength(document.text) : 0;
        const existing = [...grants.values()].filter(g => g.kind === kind);
        if (existing.length >= 8) return { ok: false, error: "每类最多授权 8 项，请先撤销不需要的授权。" };
        if (kind === "rule" && existing.reduce((sum, g) => sum + g.bytes, bytes) > RULE_BUDGET) {
          return { ok: false, error: "本会话的项目规则合计不能超过 16 KiB。" };
        }
        grants.set(item.id, { id: item.id, name: item.name, source: item.source, kind, bytes });
      } else if (!grants.delete(change.id)) {
        return { ok: false, error: "该授权已失效，请刷新。" };
      }
      if (grants.size) this.grants.set(session.id, grants);
      else this.forget(session.id);
      // No yield between the busy check and the synchronous detach in releaseConnection.
      await detach();
    }
    for (const grant of grants.values()) {
      const { id, kind, name, source } = grant;
      if (kind !== "mcp") {
        const row = scan.resources.find(r => r.id === id);
        if (row?.status === "available") {
          row.status = documents()?.status(id) ?? "approved";
        } else {
          const stale = { id, kind, name, source, status: "stale", reason: "来源已变化，请撤销旧授权。当前连接仅保留已授权的副本。" } as const;
          if (row) Object.assign(row, stale);
          else scan.resources.push(stale);
        }
        continue;
      }
      const item = scan.servers.find(row => row.id === grant.id);
      if (!item || item.status !== "available") {
        const stale = { id, name, source, status: "stale", reason: "来源已变化。撤销可关闭旧连接，下次连接不会加载变更内容。" } as const;
        if (item) Object.assign(item, stale);
        else scan.servers.push(stale);
        continue;
      }
      const live = this.live.get(session.id)?.get(grant.id);
      Object.assign(item, live?.() ?? { status: "approved" });
    }
    return { ok: true, report: {
      resources: scan.resources, servers: scan.servers, warnings: scan.warnings, busy: busy(),
    } };
  }

  async resolveDocuments(session: SessionRecord, signal: AbortSignal) {
    const grants = this.grants.get(session.id);
    if (!grants || ![...grants.values()].some(g => g.kind !== "mcp")) return;
    const { documents } = await scanProject(session, this.config, "resources");
    const selected = [...documents.values()].filter(doc => grants.has(doc.id));
    if (signal.aborted || !selected.length || this.grants.get(session.id) !== grants) return;
    return new ProjectDocuments(selected, async id => {
      if (signal.aborted || !grants.has(id)) return false;
      const current = await scanProject(session, this.config, "resources");
      return !signal.aborted && this.grants.get(session.id) === grants && grants.has(id) && current.documents.has(id);
    });
  }

  async resolveForSession({ session, orchestrationMode }: SessionMcpContext, signal?: AbortSignal): Promise<SessionMcpAttachment | null> {
    const grants = this.grants.get(session.id);
    if (!grants || ![...grants.values()].some(g => g.kind === "mcp")) return null;
    const { candidates } = await scanProject(session, this.config, "servers");
    const selected = [...candidates].filter(([id]) => grants.has(id));
    if (signal?.aborted || !selected.length || this.grants.get(session.id) !== grants) return null;

    const timeout = this.config.mcp.codemode.discoveryTimeoutMs;
    const pool = new UpstreamMcpPool({ root: session.workspaceRoot, signal, timeout });
    const live = new Map<string, LiveStatus>();
    const health = new McpConnectionHealth();
    const dispose = async () => {
      if (this.live.get(session.id) === live) this.live.delete(session.id);
      await pool.disposeAll();
    };
    try {
      const { tools } = await pool.discoverAll(selected.map(([, d]) => d), timeout);
      signal?.throwIfAborted();
      for (const [id, descriptor] of selected) {
        const names = tools.filter(t => t.descriptor === descriptor).map(t => t.tool.name);
        live.set(id, () => {
          if (!pool.isConnected(descriptor)) return { status: "failed", reason: "连接失败或已断开，请检查配置后重连。" };
          if (!names.length) return { status: "failed", reason: "服务未返回可用工具。" };
          return { status: "connected", tools: names.slice(0, 64).map(n => n.slice(0, 96)), listed: health.hasDiscoveredClient };
        });
      }
      if (!tools.length) {
        this.live.set(session.id, live);
        return { mcpServers: [], dispose };
      }
      // Even with orchestration off, use an authenticated, session-local proxy so an
      // Agent never inherits a project command or executes it a second time.
      const executor = createCodemodeExecutor({
        traceCall: name => this.traceMcp?.(session.id, name),
        pressure: this.pressure, mode: orchestrationMode, allTools: tools, upstreamPool: pool, codemodeConfig: this.config.mcp.codemode,
      });
      const proxy = await startCodemodeMcpProxy({ executor, health });
      this.live.set(session.id, live);
      return {
        mcpServers: [{
          type: "http", name: PROJECT_PROXY, url: proxy.url,
          headers: [{ name: "Authorization", value: "Bearer " + proxy.authToken }],
        }],
        dispose: async () => {
          await proxy.close();
          await dispose();
        },
      };
    } catch {
      await dispose();
      throw new Error("无法初始化项目 MCP");
    }
  }
}
