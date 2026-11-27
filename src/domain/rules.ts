import type { ApprovalMode, SessionRecord } from "./models";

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
