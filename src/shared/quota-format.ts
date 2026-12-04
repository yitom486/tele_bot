/**
 * Pure TypeScript quota formatting helpers shared between backend (`src/`) and frontend (`webapp/`).
 * Keep zero Node/Bun/framework/other-layer imports in this file.
 */

const ISO_OR_RFC_DATE_RE =
  /^(?:\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s+\d{1,2}\s+[A-Za-z]{3}\s+\d{4}\s+\d{2}:\d{2}(?::\d{2})?\s+(?:GMT|UTC|[+-]\d{4}))$/i;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * Parse an ISO-8601/RFC timestamp string or Unix epoch (seconds/ms) into epoch milliseconds.
 * Returns `null` for plain clock strings like `"14:30"` or already-formatted labels like `"Resets in 2h 15m"`.
 */
export function parseResetTimestampMs(resetsAt?: string | number | null): number | null {
  if (typeof resetsAt === "number") {
    if (!Number.isFinite(resetsAt) || resetsAt <= 0) return null;
    if (resetsAt > 1e9 && resetsAt < 1e12) return Math.round(resetsAt * 1000);
    return Math.round(resetsAt);
  }
  if (typeof resetsAt !== "string") return null;
  const trimmed = resetsAt.trim();
  if (!trimmed) return null;
  if (!ISO_OR_RFC_DATE_RE.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return ms;
}

/**
 * Format an epoch millisecond timestamp as local `HH:mm` or `MM-DD HH:mm`.
 */
export function formatLocalDateTime(ms: number, includeDate: boolean): string {
  const d = new Date(ms);
  const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (!includeDate) return hhmm;
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hhmm}`;
}

/**
 * Format quota reset timestamps (ISO-8601, Unix seconds/ms, or legacy labels) into concise countdowns.
 */
export function formatQuotaResetTime(
  resetsAt?: string | number | null,
  options?: { compact?: boolean; nowMs?: number },
): string {
  if (resetsAt === undefined || resetsAt === null) return "";
  const rawStr = typeof resetsAt === "string" ? resetsAt.trim() : "";
  if (typeof resetsAt === "string" && !rawStr) return "";

  const ms = parseResetTimestampMs(resetsAt);
  if (ms === null) {
    return rawStr;
  }

  const compact = options?.compact === true;
  const nowMs = options?.nowMs ?? Date.now();
  const diffMs = ms - nowMs;

  if (diffMs <= 0) {
    return compact ? "已重置" : "即将重置";
  }
  if (diffMs < 60_000) {
    return compact ? "<1m" : "1分钟内重置";
  }
  if (diffMs < 86_400_000) {
    const totalMin = Math.max(1, Math.round(diffMs / 60_000));
    const hrs = Math.floor(totalMin / 60);
    const mins = totalMin % 60;
    const rel = hrs > 0 ? (mins > 0 ? `${hrs}h${mins}m` : `${hrs}h`) : `${mins}m`;
    return compact ? rel : `${rel}后 (${formatLocalDateTime(ms, false)})`;
  }

  const days = Math.floor(diffMs / 86_400_000);
  const remHrs = Math.floor((diffMs % 86_400_000) / 3_600_000);
  if (compact) {
    return remHrs > 0 ? `${days}d${remHrs}h` : `${days}d`;
  }
  const rel = remHrs > 0 ? `${days}天${remHrs}小时` : `${days}天`;
  return `${rel}后 (${formatLocalDateTime(ms, true)})`;
}

/**
 * Format a quota window title, prepending its pool/group name when present.
 */
export function formatQuotaWindowTitle(win: { label: string; group?: string }): string {
  return win.group ? `${win.group} · ${win.label}` : win.label;
}

const QUOTA_STATUS_LABELS: Record<string, string> = {
  ok: "正常",
  warning: "预警",
  exhausted: "已耗尽",
  unauthorized: "未登录",
  unavailable: "暂不可用",
  banned: "已受限",
  unknown: "未知",
};

/**
 * Map `AcpQuotaStatus` into a concise localized status label.
 */
export function formatQuotaStatusLabel(status?: string): string {
  if (!status) return "正常";
  return QUOTA_STATUS_LABELS[status] ?? status;
}
