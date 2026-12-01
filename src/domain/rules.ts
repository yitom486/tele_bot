import type { ChannelId, PrincipalId, WorkspaceQuickEntryDto } from "../shared/contracts";
import type {
  ApprovalMode,
  ChannelTarget,
  McpServerDescriptor,
  RecentWorkspaceStat,
  SessionRecord,
} from "./models";

export function formatPrincipalId(channel: ChannelId, externalUserId: string | number): PrincipalId {
  return `${channel}:${String(externalUserId)}`;
}

export function normalizePrincipalId(
  id: PrincipalId | number,
  defaultChannel: ChannelId = "telegram",
): PrincipalId {
  if (typeof id === "number") {
    return formatPrincipalId(defaultChannel, id);
  }
  const trimmed = id.trim();
  if (trimmed.includes(":")) {
    return trimmed;
  }
  return formatPrincipalId(defaultChannel, trimmed);
}

export function parsePrincipalId(principalId: PrincipalId): {
  channel: ChannelId;
  externalUserId: string;
} {
  const idx = principalId.indexOf(":");
  if (idx <= 0) {
    return { channel: "telegram", externalUserId: principalId };
  }
  return {
    channel: principalId.slice(0, idx) as ChannelId,
    externalUserId: principalId.slice(idx + 1),
  };
}

export function toLegacyNumericId(value: string | number | null | undefined): number {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) ? value : 0;
  }
  if (typeof value !== "string") return 0;
  const trimmed = value.trim();
  if (!trimmed) return 0;
  const idx = trimmed.indexOf(":");
  const raw = idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
  if (!/^-?\d+$/.test(raw)) return 0;
  const num = Number(raw);
  return Number.isSafeInteger(num) ? num : 0;
}

export function sessionToChannelTarget(
  session: Pick<SessionRecord, "channel" | "externalChatId" | "externalThreadId" | "chatId" | "threadId">,
): ChannelTarget {
  return {
    channel: session.channel ?? "telegram",
    chatId: session.externalChatId || String(session.chatId),
    threadId: session.externalThreadId || (session.threadId > 0 ? String(session.threadId) : ""),
    legacyChatId: session.chatId,
    legacyThreadId: session.threadId,
  };
}

export function resolveSessionDisplayTitle(
  session: Pick<SessionRecord, "customTitle" | "agentTitle" | "title">,
): string {
  return session.customTitle || session.agentTitle || session.title;
}

export function formatInitialSessionTitle(runtimeName: string, workspacePath: string): string {
  const clean = workspacePath.replace(/[/\\]+$/, "");
  const parts = clean.split(/[/\\]/).filter(Boolean);
  const wsBase = parts[parts.length - 1] || workspacePath;
  return `[${runtimeName} · ${wsBase}]`;
}

export function nextApprovalModeCycle(current: ApprovalMode): ApprovalMode {
  switch (current) {
    case "auto_all":
      return "auto_readonly";
    case "auto_readonly":
      return "ask";
    case "ask":
      return "auto_all";
  }
}

export function isSessionOwnedByUser(
  session: Pick<SessionRecord, "ownerUserId" | "chatId"> &
    Partial<Pick<SessionRecord, "ownerPrincipalId" | "channel">>,
  userId: PrincipalId | number,
): boolean {
  const normalized = normalizePrincipalId(userId, session.channel ?? "telegram");
  if (session.ownerPrincipalId && session.ownerPrincipalId === normalized) {
    return true;
  }
  if (typeof userId === "number" && (session.channel ?? "telegram") === "telegram") {
    return session.ownerUserId === userId || session.chatId === userId;
  }
  const numeric = toLegacyNumericId(normalized);
  if (
    numeric > 0 &&
    parsePrincipalId(normalized).channel === (session.channel ?? "telegram")
  ) {
    return session.ownerUserId === numeric || session.chatId === numeric;
  }
  return false;
}

export function clampTurnPagination(
  limit?: number,
  offset?: number,
): { limit: number; offset: number } {
  const safeLimit = Math.min(100, Math.max(1, Number.isFinite(limit) ? Number(limit) : 30));
  const safeOffset = Math.max(0, Number.isFinite(offset) ? Number(offset) : 0);
  return { limit: safeLimit, offset: safeOffset };
}

function shortWorkspaceLabel(absPath: string, duplicateBases: Set<string>): string {
  const clean = absPath.replace(/[/\\]+$/, "");
  const parts = clean.split(/[/\\]/).filter(Boolean);
  const base = parts[parts.length - 1] || absPath;
  if (duplicateBases.has(base) && parts.length >= 2) {
    return `${parts[parts.length - 2]}/${base}`;
  }
  return base;
}

export function buildQuickWorkspaceEntries(
  pinnedPaths: string[],
  recentStats: RecentWorkspaceStat[],
): WorkspaceQuickEntryDto[] {
  const pinnedSet = new Set(pinnedPaths);
  const recentMap = new Map(recentStats.map((s) => [s.workspaceRoot, s]));
  const orderedPaths: string[] = [];
  const seen = new Set<string>();

  for (const p of pinnedPaths) {
    if (!seen.has(p)) {
      seen.add(p);
      orderedPaths.push(p);
    }
  }
  for (const stat of recentStats) {
    if (!seen.has(stat.workspaceRoot)) {
      seen.add(stat.workspaceRoot);
      orderedPaths.push(stat.workspaceRoot);
    }
  }

  const baseCounts = new Map<string, number>();
  for (const p of orderedPaths) {
    const clean = p.replace(/[/\\]+$/, "");
    const parts = clean.split(/[/\\]/).filter(Boolean);
    const base = parts[parts.length - 1] || p;
    baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
  }
  const duplicateBases = new Set(
    [...baseCounts.entries()].filter(([, c]) => c > 1).map(([b]) => b),
  );

  return orderedPaths.map((p) => {
    const stat = recentMap.get(p);
    return {
      path: p,
      label: shortWorkspaceLabel(p, duplicateBases),
      pinned: pinnedSet.has(p),
      ...(stat ? { useCount: stat.useCount, lastUsedAt: stat.lastUsedAt } : {}),
    };
  });
}

const WELL_KNOWN_PROJECT_DIRS = [
  "projects",
  "Projects",
  "workspace",
  "workspaces",
  "code",
  "dev",
] as const;

function normalizePosixPath(value: string): string {
  const trimmed = value.trim().replace(/\/+/g, "/");
  if (!trimmed) return "";
  if (trimmed === "/") return "/";
  return trimmed.replace(/\/+$/, "");
}

function isSameOrUnder(target: string, root: string): boolean {
  if (!target || !root) return false;
  if (root === "/") return target.startsWith("/");
  return target === root || target.startsWith(`${root}/`);
}

function parentPosix(p: string): string | null {
  const norm = normalizePosixPath(p);
  if (!norm || norm === "/") return null;
  const idx = norm.lastIndexOf("/");
  if (idx <= 0) return norm.startsWith("/") ? "/" : null;
  return norm.slice(0, idx);
}

function commonAncestorPosix(paths: string[]): string | null {
  if (paths.length === 0) return null;
  const splitParts = paths.map((p) => p.split("/").filter(Boolean));
  const first = splitParts[0]!;
  let commonLen = first.length;
  for (let i = 1; i < splitParts.length; i++) {
    const cur = splitParts[i]!;
    let match = 0;
    const limit = Math.min(commonLen, cur.length);
    while (match < limit && cur[match] === first[match]) {
      match += 1;
    }
    commonLen = match;
    if (commonLen === 0) break;
  }
  if (commonLen === 0) return paths[0]!.startsWith("/") ? "/" : null;
  const prefix = paths[0]!.startsWith("/") ? "/" : "";
  return `${prefix}${first.slice(0, commonLen).join("/")}`;
}

function joinPosix(base: string, child: string): string {
  const cleanChild = child.replace(/^\/+/, "");
  if (base === "/") return `/${cleanChild}`;
  return `${base}/${cleanChild}`;
}

export function resolveDefaultBrowsePath(params: {
  homePath: string;
  rootPaths: string[];
  defaultWorkspace?: string;
  presets?: Record<string, string>;
  resolveRealDirectory: (absPath: string) => string | null;
}): string | undefined {
  const normRoots = params.rootPaths
    .map((r) => normalizePosixPath(r))
    .filter(Boolean);
  if (normRoots.length === 0) return undefined;

  const normHome = normalizePosixPath(params.homePath);
  const primaryRoot = normRoots[0]!;
  if (primaryRoot !== normHome) {
    return primaryRoot;
  }

  const resolveAllowedSubdir = (candidate: string | null): string | null => {
    if (!candidate) return null;
    const real = params.resolveRealDirectory(candidate);
    if (!real) return null;
    const norm = normalizePosixPath(real);
    if (
      norm !== normHome &&
      isSameOrUnder(norm, normHome) &&
      normRoots.some((r) => isSameOrUnder(norm, r))
    ) {
      return norm;
    }
    return null;
  };

  const rawConfigured = [
    ...(params.defaultWorkspace ? [params.defaultWorkspace] : []),
    ...Object.values(params.presets ?? {}),
  ];
  const configuredDirs = Array.from(
    new Set(
      rawConfigured
        .map((p) => {
          const real = params.resolveRealDirectory(p);
          return real ? normalizePosixPath(real) : null;
        })
        .filter(
          (p): p is string => Boolean(p && p !== normHome && isSameOrUnder(p, normHome)),
        ),
    ),
  );

  // 1. LCA of configured workspaces under $HOME
  if (configuredDirs.length >= 2) {
    const lca = commonAncestorPosix(configuredDirs);
    const allowedLca = resolveAllowedSubdir(lca);
    if (allowedLca) return allowedLca;
  }

  const realDefaultRaw = params.defaultWorkspace
    ? params.resolveRealDirectory(params.defaultWorkspace)
    : null;
  const realDefault = realDefaultRaw ? normalizePosixPath(realDefaultRaw) : null;

  // 2. Well-known project ancestor of defaultWorkspace
  if (realDefault) {
    for (const name of WELL_KNOWN_PROJECT_DIRS) {
      const resolvedCandidate = resolveAllowedSubdir(joinPosix(normHome, name));
      if (resolvedCandidate && isSameOrUnder(realDefault, resolvedCandidate)) {
        return resolvedCandidate;
      }
    }

    // 3. Parent directory of defaultWorkspace
    const allowedParent = resolveAllowedSubdir(parentPosix(realDefault));
    if (allowedParent) return allowedParent;
  }

  // 4. Any existing well-known project directory under $HOME
  for (const name of WELL_KNOWN_PROJECT_DIRS) {
    const resolvedCandidate = resolveAllowedSubdir(joinPosix(normHome, name));
    if (resolvedCandidate) return resolvedCandidate;
  }

  // 5. Fallback to $HOME
  return primaryRoot;
}

/**
 * Merge MCP server descriptor lists in precedence order.
 * Entries sharing a non-empty string `name` replace earlier entries in place; nameless entries append in order.
 */
export function mergeMcpServerLists(
  ...lists: ReadonlyArray<ReadonlyArray<McpServerDescriptor>>
): McpServerDescriptor[] {
  const merged: McpServerDescriptor[] = [];
  const indexByName = new Map<string, number>();

  for (const list of lists) {
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const rawName = item.name;
      const name = typeof rawName === "string" ? rawName.trim() : "";
      if (name) {
        const existingIdx = indexByName.get(name);
        if (existingIdx !== undefined) {
          merged[existingIdx] = item;
        } else {
          indexByName.set(name, merged.length);
          merged.push(item);
        }
      } else {
        merged.push(item);
      }
    }
  }

  return merged;
}
