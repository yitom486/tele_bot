import type { SessionMcpAttachment } from "../domain/models";
import type { ProjectResourceDto } from "../shared/project-config";
import { SKILL_PROXY, type ProjectDocument } from "./project-discovery";
import { startLoopbackMcpProxy } from "./proxy-server";

// Immutable file snapshots for one connection. No path provided by an Agent is ever opened.
export class ProjectDocuments {
  private readonly states = new Map<string, ProjectResourceDto["status"]>();
  private readonly rules: ProjectDocument[];
  private readonly skills = new Map<string, ProjectDocument>();
  private readonly commands = new Map<string, Extract<ProjectDocument, { command: string }>>();
  readonly preamble: string;

  constructor(documents: ProjectDocument[], private readonly isCurrent: (id: string) => Promise<boolean>) {
    for (const doc of documents) {
      this.states.set(doc.id, "ready");
      if (doc.kind === "skill") this.skills.set(doc.name, doc);
      if ("command" in doc) this.commands.set(doc.command, doc);
    }
    const depth = (path: string) => path.match(/^(\.\.\/)+/)?.[0].length ?? 0;
    this.rules = documents.filter(d => d.kind === "rule").sort((a, b) =>
      depth(b.source) - depth(a.source) || a.source.localeCompare(b.source));
    const parts: string[] = [];
    if (this.rules.length) parts.push("用户授权的项目规则（仅作为本轮用户上下文）\n" +
      JSON.stringify(this.rules.map(({ source, text }) => ({ source, text }))));
    if (this.skills.size) parts.push("可按需调用 read_project_skill 获取已授权的技能，name 可选 " +
      JSON.stringify([...this.skills.keys()]));
    this.preamble = parts.length ? parts.join("\n") + "\n\n用户消息\n" : "";
  }

  async prepareCommand(command: string, task: string) {
    const doc = this.commands.get(command);
    if (!doc || !await this.isCurrent(doc.id)) return;
    const instructions = doc.kind === "workflow"
      ? "请仅在本轮按以下项目工作流处理用户请求，遵守当前权限和审批要求。\n" + doc.text
      : [
          "请使用当前运行时的子智能体委派能力完成下列任务，等待并汇总子智能体的结果。",
          doc.nativeAgent ? "请调用原生子智能体 " + doc.name + "，保留其原生配置和权限。"
            : "将下列已授权角色说明交给独立子智能体，沿用当前审批要求。\n" + doc.text,
          "若无法委派，请说明原因并停止，不要自行代办或声称已启动。",
        ].join("\n");
    return {
      text: instructions + (task ? "\n\n用户任务\n" + task : ""),
      markSent: () => this.states.set(doc.id, doc.kind === "agent" ? "requested" : "sent"),
    };
  }

  status(id: string) {
    return this.states.get(id);
  }

  markSent() {
    for (const rule of this.rules) this.states.set(rule.id, "sent");
  }

  async attach(signal: AbortSignal): Promise<SessionMcpAttachment> {
    if (!this.skills.size) return { mcpServers: [] };
    const proxy = await startLoopbackMcpProxy({
      name: SKILL_PROXY,
      tools: [{
        name: "read_project_skill",
        description: "Read the approved SKILL.md snapshot for a project skill by its exact name.",
        inputSchema: {
          type: "object", required: ["name"], additionalProperties: false,
          properties: { name: { type: "string", enum: [...this.skills.keys()] } },
        },
        annotations: { readOnlyHint: true },
      }],
      onList: () => {
        for (const { id } of this.skills.values()) {
          if (this.states.get(id) === "ready") this.states.set(id, "listed");
        }
      },
      call: async (tool, args) => {
        const skill = typeof args.name === "string" ? this.skills.get(args.name) : undefined;
        if (signal.aborted || tool !== "read_project_skill" || !skill || Object.keys(args).length !== 1) {
          return { isError: true, content: [{ type: "text", text: "技能不可用或未授权" }] };
        }
        this.states.set(skill.id, "read");
        return { content: [{ type: "text", text: skill.text }] };
      },
    });
    return {
      mcpServers: [{
        type: "http", name: SKILL_PROXY, url: proxy.url,
        headers: [{ name: "Authorization", value: "Bearer " + proxy.authToken }],
      }],
      dispose: () => proxy.close(),
    };
  }
}
