import { parseDocument } from "yaml";
import { z } from "zod";

const commandName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/);
const metadata = z.object({
  name: commandName.optional(),
  description: z.string().optional(),
  subagent: z.boolean().optional(),
  mode: z.enum(["subagent", "all"]).optional(),
  disable: z.boolean().optional(),
}).passthrough();

function splitDocument(text: string) {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  if (lines[0]?.trim() !== "---") return { header: {}, body: normalized.trim() };
  const end = lines.findIndex((line, index) => index > 0 && /^---[ \t]*$/.test(line));
  if (end < 0) throw new Error("unclosed header");
  const doc = parseDocument(lines.slice(1, end).join("\n"), { schema: "core", strict: true });
  if (doc.errors.length || doc.warnings.length) throw new Error("invalid header");
  const header: unknown = doc.toJS({ maxAliasCount: 0 });
  return { header: header ?? {}, body: lines.slice(end + 1).join("\n").trim() };
}

export function parseProjectCommand(kind: "agent" | "workflow", runtime: string, file: string, stem: string, text: string) {
  const { header, body } = splitDocument(text);
  const meta = metadata.parse(header);
  if (!body || meta.subagent === false || meta.disable) throw new Error("disabled or empty");
  const agy = file.startsWith(".agents/agents/") && /^(antigravity-cli|agy)$/.test(runtime);
  const claude = file.startsWith(".claude/agents/") && /^claude($|-)/.test(runtime);
  const openCode = file.startsWith(".opencode/agents/") && /^opencode($|-)/.test(runtime);
  const nativeAgent = kind === "agent" && (agy || claude || openCode);
  if (nativeAgent && !openCode && (!meta.name || !meta.description?.trim())) throw new Error("missing identity");
  // Only native runtimes can enforce their own tool restrictions and execution policies.
  if (!nativeAgent) {
    const allowed = kind === "agent" ? ["name", "description", "subagent", "mode"] : ["name", "description"];
    if (Object.keys(meta).some(key => !allowed.includes(key))) throw new Error("unsupported policy");
  }
  const name = commandName.parse(openCode ? stem : meta.name ?? stem);
  const prefix = kind === "agent" ? "/p-agent-" : "/p-flow-";
  return { name, command: prefix + name.toLowerCase(), nativeAgent, text: nativeAgent ? "" : body };
}
