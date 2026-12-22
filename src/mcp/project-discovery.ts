import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { validateWorkspacePath } from "../config/loader";
import type { AppConfig } from "../config/schema";
import type { McpServerDescriptor, SessionRecord } from "../domain/models";
import type { ProjectResourceDto, ProjectResourceKind, ProjectServerDto } from "../shared/project-config";
import { parseServers, projectDescriptor, projectSources } from "./project-descriptor";
import { parseProjectCommand } from "./project-commands";

export const PROJECT_PROXY = "tele_bot_project";
export const SKILL_PROXY = "tele_bot_skills";
export const RULE_BUDGET = 16 * 1024;
const MAX_FILE = 256 * 1024;
const MAX_ITEMS = 128;

export type ProjectDocument = {
  id: string;
  source: string;
  name: string;
  text: string;
} & ({ kind: "rule" | "skill" } | { kind: "agent" | "workflow"; command: string; nativeAgent: boolean });

function nativeDocument(runtime: string, file: string) {
  if (/^(antigravity-cli|agy)$/.test(runtime)) {
    return file.startsWith(".agents/") || file === "AGENTS.md" || file === "GEMINI.md";
  }
  if (/^codex($|-)/.test(runtime)) return file === "AGENTS.md" || file.startsWith(".agents/skills/");
  if (/^claude($|-)/.test(runtime)) return file === "CLAUDE.md" || file.startsWith(".claude/skills/");
  if (/^opencode($|-)/.test(runtime)) return file === "AGENTS.md" || file === "CLAUDE.md" || file.includes("/skills/");
  if (/^cursor($|-)/.test(runtime)) {
    return file === "AGENTS.md" || file.startsWith(".agents/skills/") || file.startsWith(".claude/skills/");
  }
  return false;
}

async function checked(path: string, directory = false) {
  const stat = await lstat(path).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
  });
  if (!stat) return false;
  if ((directory ? !stat.isDirectory() : !stat.isFile()) || await realpath(path) !== path) {
    throw new Error("unsafe path");
  }
  return true;
}

async function readConfig(path: string, limit = MAX_FILE) {
  if (!await checked(path)) return;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit) throw new Error("invalid file");
    const buf = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(buf);
    if (bytesRead !== stat.size) throw new Error("file changed");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf.subarray(0, bytesRead));
  } finally {
    await file.close();
  }
}

async function directories(workspace: string, config: AppConfig) {
  const valid = validateWorkspacePath(workspace, config);
  if (!valid.ok || valid.path !== resolve(workspace)) throw new Error("invalid workspace");
  const paths = [valid.path];
  for (let dir = valid.path; paths.length <= 24; dir = dirname(dir)) {
    if (await lstat(join(dir, ".git")).catch(() => null) || await lstat(join(dir, ".jj")).catch(() => null)) {
      return paths;
    }
    const parent = dirname(dir);
    if (dir === parent) break;
    const allowed = validateWorkspacePath(parent, config);
    if (!allowed.ok || allowed.path !== parent) break;
    paths.push(parent);
  }
  return [valid.path];
}

async function collectResources(root: string, session: SessionRecord, resources: ProjectResourceDto[],
  documents: Map<string, ProjectDocument>, warnings: Set<string>) {
  const workspace = session.workspaceRoot;
  const add = async (kind: ProjectResourceKind, file: string, name = file, directory = false) => {
    if (resources.length >= MAX_ITEMS) return;
    const path = join(root, file);
    if (!await checked(path, directory)) return;
    const source = relative(workspace, path);
    const row: ProjectResourceDto = { kind, name, source, status: "discovered" };
    resources.push(row);
    if (kind !== "skill" && kind !== "rule" && kind !== "agent" && kind !== "workflow") return;
    if ((kind === "rule" || kind === "skill") && nativeDocument(session.runtimeId, file)) {
      row.status = "native";
      return;
    }
    const text = await readConfig(path, kind === "skill" ? 64 * 1024 : RULE_BUDGET).catch(() => undefined);
    if (!text?.trim() || text.includes("\0") || (kind === "skill" && !/^[\w.-]{1,96}$/.test(name))) {
      row.status = "blocked";
      row.reason = "请检查资源名称、文件大小和 UTF-8 正文。";
      return;
    }
    const id = createHash("sha256").update(JSON.stringify([
      kind, session.ownerPrincipalId, session.id, session.runtimeId, workspace, source, text,
    ])).digest("hex");
    if (kind === "agent" || kind === "workflow") {
      try {
        const parsed = parseProjectCommand(kind, session.runtimeId, file, name.replace(/\.md$/i, ""), text);
        row.command = parsed.command;
        row.nativeAgent = parsed.nativeAgent;
        documents.set(id, { id, kind, source, ...parsed });
      } catch {
        row.status = "blocked";
        row.reason = "请检查名称、YAML 文件头及启用状态。跨运行时无法应用工具权限、模型和执行策略。";
        return;
      }
    } else {
      documents.set(id, { id, kind, source, name, text });
    }
    row.id = id;
    row.status = "available";
  };
  const warn = () => warnings.add("部分资源不可读、为符号链接或超过扫描上限。");
  for (const file of ["AGENTS.md", "GEMINI.md", "CLAUDE.md", ".agents/AGENTS.md", ".agents/GEMINI.md"]) {
    await add("rule", file).catch(warn);
  }
  await add("hook", ".agents/hooks.json").catch(warn);
  for (const key of ["rules", "agents", "skills", "plugins"]) {
    await add("manifest", ".agents/" + key + ".json").catch(warn);
  }
  for (const folder of [".agents/rules", ".agents/agents", ".agents/skills", ".agents/plugins",
    ".agents/workflows", ".claude/skills", ".opencode/skills", ".claude/agents", ".opencode/agents"]) {
    const key = folder.split("/")[1];
    try {
      if (!await checked(join(root, folder), true)) continue;
      let count = 0;
      for await (const entry of await opendir(join(root, folder))) {
        if (++count > MAX_ITEMS || resources.length >= MAX_ITEMS) { warn(); break; }
        const name = entry.name;
        if (name.startsWith(".") || name.length > 128 || /[\x00-\x1f]/.test(name)) continue;
        const file = join(folder, name);
        if (entry.isDirectory()) {
          if (key === "skills") await add("skill", join(file, "SKILL.md"), name).catch(warn);
          if (folder === ".agents/agents") await add("agent", join(file, "agent.md"), name).catch(warn);
          if (key === "plugins") await add("plugin", file, name, true);
        } else if (entry.isFile() && name.endsWith(".md")) {
          if (key === "agents") await add("agent", file, name);
          if (key === "rules") await add("rule", file, name);
          if (key === "workflows") await add("workflow", file, name);
        }
      }
    } catch { warn(); }
  }
}

export async function scanProject(session: SessionRecord, config: AppConfig, scope: "all" | "servers" | "resources" = "all") {
  const documents = new Map<string, ProjectDocument>();
  const resources: ProjectResourceDto[] = [];
  const servers: ProjectServerDto[] = [];
  const warnings = new Set<string>();
  const candidates = new Map<string, McpServerDescriptor>();
  const names = new Set(["tele_bot_files", "tele_bot_ops", "tele_bot_mcp", PROJECT_PROXY, SKILL_PROXY, "app-skills"]);
  const conflicts = new Set<string>();
  let unsafe = false;
  let skillProxyBlocked = false;
  for (const item of [...config.mcp.servers, ...config.runtimes.overrides[session.runtimeId]?.mcpServers ?? []]) {
    if (typeof item.name !== "string") continue;
    const name = item.name.trim();
    names.add(name);
    if (name === SKILL_PROXY) skillProxyBlocked = true;
    if (name === PROJECT_PROXY) {
      unsafe = true;
      warnings.add("网关已占用项目代理名称，无法导入。");
    }
  }
  const workspace = session.workspaceRoot;
  for (const root of await directories(workspace, config)) {
    if (scope !== "servers") await collectResources(root, session, resources, documents, warnings);
    for (const source of projectSources) {
      const native = source.native.test(session.runtimeId);
      if (scope === "resources" && !native) continue;
      const path = join(root, source.file);
      const file = relative(workspace, path);
      try {
        const content = await readConfig(path);
        if (content === undefined) continue;
        const entries = parseServers(source, content);
        if (native) {
          if (Object.hasOwn(entries, SKILL_PROXY)) skillProxyBlocked = true;
          if (Object.hasOwn(entries, PROJECT_PROXY)) unsafe = true;
        }
        if (scope === "resources") continue;
        const fingerprint = createHash("sha256").update(content).digest("hex");
        for (const [name, raw] of Object.entries(entries)) {
          if (servers.length >= MAX_ITEMS) {
            unsafe = true;
            warnings.add("服务数量超限，已停止导入。");
            break;
          }
          if (!/^[a-zA-Z0-9_.-]{1,96}$/.test(name)) {
            warnings.add(file + " 含不支持的服务名称");
            continue;
          }
          if (names.has(name)) conflicts.add(name);
          names.add(name);
          const id = createHash("sha256").update(JSON.stringify([
            session.ownerPrincipalId, session.id, session.runtimeId, workspace, file, fingerprint, name,
          ])).digest("hex");
          const base = { id, name, source: file };
          if (native) {
            servers.push({ ...base, status: "native" });
            continue;
          }
          const parsed = projectDescriptor(name, source, raw);
          if (!parsed) {
            servers.push({ ...base, status: "blocked", reason: "服务已禁用或包含不支持的参数、地址或变量引用" });
            continue;
          }
          candidates.set(id, parsed.descriptor);
          servers.push({ ...base, status: "available", target: parsed.target });
        }
      } catch {
        if (native) {
          unsafe = true;
          skillProxyBlocked = true;
        }
        warnings.add(file + " 无法读取或解析，请检查格式、大小和链接。");
      }
    }
  }
  for (const item of servers) {
    if (conflicts.has(item.name)) {
      item.status = "conflict";
      item.reason = "与其他来源或保留名称重复";
    } else if (unsafe && item.status === "available") {
      item.status = "blocked";
      item.reason = "无法排除原生配置冲突";
    }
    if (item.status !== "available") candidates.delete(item.id);
  }
  if (resources.length >= MAX_ITEMS) warnings.add("仅显示前 128 项资源。");
  const commands = resources.filter(r => r.command);
  for (const row of commands) {
    if (row.id && commands.some(other => other !== row && other.command === row.command)) {
      row.status = "conflict";
      row.reason = "多个文件声明了相同的项目命令，请先消除重名。";
      documents.delete(row.id);
    }
  }
  const skills = resources.filter(r => r.kind === "skill");
  for (const skill of skills) {
    if (!skill.id) continue;
    if (skillProxyBlocked || skills.some(other => other !== skill && other.name.toLowerCase() === skill.name.toLowerCase())) {
      skill.status = skillProxyBlocked ? "blocked" : "conflict";
      skill.reason = skillProxyBlocked ? "请检查原生 MCP 配置和技能代理名称冲突" : "与其他来源的技能重名";
      documents.delete(skill.id);
    }
  }
  return { servers, resources, warnings: [...warnings], candidates, documents };
}
