import type { WorkspaceQuickEntryDto } from "../shared/contracts";
import type { ApprovalMode, RecentWorkspaceStat, SessionRecord } from "./models";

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
  session: Pick<SessionRecord, "ownerUserId" | "chatId">,
  userId: number,
): boolean {
  return session.ownerUserId === userId || session.chatId === userId;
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
