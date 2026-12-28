// Page-local only. Never accept error strings, SDP, candidate values or identifiers.
const labels = {
  warmEntry: "开始预热公网入口", observing: "观察 WebRTC 稳定性", verified: "WebRTC 稳定性复测通过",
  confirmProbe: "复核网关测速", receipt: "实时同步已确认发送", unconfirmed: "发送结果未确认",
  start: "开始握手", connected: "握手成功", failed: "握手失败", timeout: "握手超时",
  offer: "信令应答", candidate: "提交候选", candidates: "获取候选", rejected: "候选添加失败",
  waitAnswer: "超时 · 等待信令应答", waitAddress: "超时 · 等待对端地址",
  waitPath: "超时 · 等待路径连通", waitChannel: "超时 · 等待数据通道",
  direct: "P2P 直连", relay: "TURN 中继", probe: "网关测速", mismatch: "网关实例不匹配",
  heartbeatTimeout: "心跳超时", recovered: "心跳复核通过", closed: "通道关闭",
  iceLost: "ICE 连接失效", requestFailed: "直连接口请求失败", socketLost: "实时连接中断",
  retry: "安排重试", retrying: "开始自动重试", socketOnline: "浏览器报离线，聊天在线，重试", offline: "等待网络恢复", deferred: "页面在后台，推迟重试",
  restarting: "重启 ICE", restarted: "ICE 已恢复", network: "网络变化，重新探测",
} as const;

type Fields = { ms?: number; status?: number; attempt?: number; count?: number; outcome?: "timeout" | "error" };
type Entry = Fields & { at: number; kind: keyof typeof labels };
export type RtcReporter = (kind: Entry["kind"], data?: Fields) => void;

export class RtcJournal {
  private rows: Entry[] = [];
  constructor(private readonly now: () => number = Date.now) {}

  readonly record: RtcReporter = (kind, data = {}) => {
    if (!Object.hasOwn(labels, kind)) return;
    const row: Entry = { at: this.now(), kind };
    for (const key of ["ms", "status", "attempt", "count"] as const) {
      const value = data[key];
      if (typeof value === "number" && Number.isFinite(value)) row[key] = Math.max(0, Math.round(value));
    }
    if (data.outcome === "timeout" || data.outcome === "error") row.outcome = data.outcome;
    this.rows.push(row);
    if (this.rows.length > 64) this.rows.shift();
    this.prune();
  };

  private prune() {
    const cutoff = this.now() - 15 * 60_000;
    while (this.rows.length && this.rows[0].at <= cutoff) this.rows.shift();
  }

  clear() { this.rows = []; }

  entries(): readonly Readonly<Entry>[] {
    this.prune();
    return this.rows.slice();
  }
}

export function formatRtcEvent(row: Readonly<Entry>) {
  const parts: string[] = [labels[row.kind]];
  if (row.attempt != null) parts.push("第" + row.attempt + "次");
  if (row.status != null) parts.push("HTTP " + row.status);
  if (row.count != null) parts.push(row.count + " 个候选");
  if (row.outcome) parts.push(row.outcome === "timeout" ? "超时" : "失败");
  if (row.ms != null) parts.push(row.ms + " ms");
  return parts.join(" · ");
}
