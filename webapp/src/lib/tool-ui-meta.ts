import type { OpsCardDto, SubagentMetaDto } from "@shared/contracts";

export type SemanticToolCategory =
  | "execute"
  | "edit"
  | "read"
  | "search"
  | "fetch"
  | "subagent"
  | "other";

export interface ResolvedToolUiMeta {
  category: SemanticToolCategory;
  command?: string;
  exitCode?: number;
  filePath?: string;
  diffPreview?: string;
  diffStats?: { additions: number; deletions: number };
  opsCard?: OpsCardDto;
  subagentMeta?: SubagentMetaDto;
  approvalNote?: string;
  outputText?: string;
}

function asNonEmptyString(val: unknown): string | undefined {
  return typeof val === "string" && val.trim() ? val.trim() : undefined;
}

export function inferToolCategory(
  kind: string | undefined,
  toolName: string,
  meta: { command?: string; diffPreview?: string; filePath?: string },
): SemanticToolCategory {
  const k = (kind ?? "").toLowerCase();
  if (k === "execute" || k === "command" || k === "terminal" || k === "shell" || k === "bash") {
    return "execute";
  }
  if (k === "edit" || k === "write" || k === "delete" || k === "move" || k === "patch") {
    return "edit";
  }
  if (k === "read" || k === "view") return "read";
  if (k === "search" || k === "grep" || k === "find") return "search";
  if (k === "fetch" || k === "web" || k === "http") return "fetch";
  if (k === "subagent" || k === "agent") return "subagent";

  if (meta.diffPreview) return "edit";
  if (meta.command) return "execute";

  const lower = toolName.toLowerCase();
  if (/(^|\b)(run|exec|bash|shell|cmd|terminal|test|build)\b|命令|终端/.test(lower)) {
    return "execute";
  }
  if (/(^|\b)(edit|write|patch|replace|create|delete|modify|diff)\b|编辑|修改|写入/.test(lower)) {
    return "edit";
  }
  if (/(^|\b)(read|view|cat|open|inspect)\b|读取|查看/.test(lower)) {
    return "read";
  }
  if (/(^|\b)(search|grep|find|glob|rg|list)\b|搜索|查找/.test(lower)) {
    return "search";
  }
  if (/(^|\b)(fetch|curl|web|http|browse)\b|抓取|请求/.test(lower)) {
    return "fetch";
  }
  if (/(^|\b)(subagent|agent|delegate)\b|子代理/.test(lower)) {
    return "subagent";
  }
  return "other";
}

export function computeDiffStats(
  diffPreview: string,
): { additions: number; deletions: number } | undefined {
  let additions = 0;
  let deletions = 0;
  for (const line of diffPreview.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) additions += 1;
    else if (line.startsWith("-")) deletions += 1;
  }
  if (additions === 0 && deletions === 0) return undefined;
  return { additions, deletions };
}

export function toWorkspaceRelPath(
  rawPath: string | undefined,
  workspaceRoot: string | undefined,
): string | null {
  if (!rawPath) return null;
  const cleaned = rawPath.trim().replace(/^file:\/\//, "").replace(/\\/g, "/");
  if (!cleaned) return null;

  if (workspaceRoot) {
    const normRoot = workspaceRoot.replace(/\\/g, "/").replace(/\/+$/, "");
    if (cleaned === normRoot) return null;
    if (cleaned.startsWith(`${normRoot}/`)) {
      const rel = cleaned.slice(normRoot.length + 1);
      if (rel && !rel.startsWith("..") && !rel.includes("/../")) {
        return rel;
      }
      return null;
    }
  }

  // Allow clean relative paths inside workspace (reject absolute external paths & traversal)
  if (!cleaned.startsWith("/") && !/^[A-Za-z]:\//.test(cleaned)) {
    const normalized = cleaned.replace(/^\.\//, "");
    if (normalized && !normalized.startsWith("..") && !normalized.includes("/../")) {
      return normalized;
    }
  }

  return null;
}

export function getDisplayBasename(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = normalized.split("/");
  return parts[parts.length - 1] || normalized;
}

export function resolveToolUiMeta(input: {
  toolName: string;
  args?: Record<string, unknown>;
  argsText?: string;
  result?: unknown;
}): ResolvedToolUiMeta {
  const args = input.args ?? {};
  const argsText = input.argsText?.trim() ?? "";

  let command = asNonEmptyString(args.command);
  let exitCode = typeof args.exitCode === "number" ? args.exitCode : undefined;
  let filePath = asNonEmptyString(args.filePath);
  let diffPreview = asNonEmptyString(args.diffPreview);
  let approvalNote = asNonEmptyString(args.approvalNote);
  const rawOpsCard = args.opsCard;
  const opsCard =
    rawOpsCard && typeof rawOpsCard === "object" && "kind" in rawOpsCard
      ? (rawOpsCard as OpsCardDto)
      : undefined;
  const rawSubagentMeta = args.subagentMeta;
  const subagentMeta =
    rawSubagentMeta && typeof rawSubagentMeta === "object" && "agentId" in rawSubagentMeta
      ? (rawSubagentMeta as SubagentMetaDto)
      : undefined;

  if (!approvalNote && typeof input.result === "string") {
    const idx = input.result.indexOf(" · ");
    if (idx !== -1) {
      const note = input.result.slice(idx + 3).trim();
      if (note) approvalNote = note;
    }
  }

  let outputText = argsText || undefined;

  // Lightweight fallback parsing for historical turns stored before structured metadata fields
  if (argsText) {
    if (!command && argsText.startsWith("$ ")) {
      const firstLine = argsText.split("\n", 1)[0] ?? "";
      command = firstLine.slice(2).trim() || undefined;
    }
    if (exitCode === undefined) {
      const m = argsText.match(/^\[exit (-?\d+)\](?:\n|$)/);
      if (m) {
        const parsed = Number.parseInt(m[1], 10);
        if (Number.isFinite(parsed)) {
          exitCode = parsed;
          const stripped = argsText.slice(m[0].length).trim();
          outputText = stripped || undefined;
        }
      }
    }
    if (!filePath && argsText.startsWith("diff: ")) {
      const firstLine = argsText.split("\n", 1)[0] ?? "";
      filePath = firstLine.slice(6).trim() || undefined;
    }
    if (
      !diffPreview &&
      /(^|\n)@@\s+-\d+/.test(argsText) &&
      /(^|\n)[+-]/.test(argsText)
    ) {
      diffPreview = argsText;
    }
  }

  const category = inferToolCategory(asNonEmptyString(args.kind), input.toolName, {
    command,
    diffPreview,
    filePath,
  });

  const diffStats = diffPreview ? computeDiffStats(diffPreview) : undefined;

  return {
    category,
    ...(command ? { command } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(filePath ? { filePath } : {}),
    ...(diffPreview ? { diffPreview } : {}),
    ...(diffStats ? { diffStats } : {}),
    ...(opsCard ? { opsCard } : {}),
    ...(subagentMeta ? { subagentMeta } : {}),
    ...(approvalNote ? { approvalNote } : {}),
    ...(outputText ? { outputText } : {}),
  };
}
