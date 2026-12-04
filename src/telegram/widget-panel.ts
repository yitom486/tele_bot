import { basename } from "node:path";
import type { SessionRuntimeSnapshot } from "../domain/models";
import type { ApprovalMode } from "../config/schema";
import { formatQuotaResetTime } from "../shared/quota-format";
import {
  measureWidgetHtml,
  TELEGRAM_WIDGET_MAX_DATA_BYTES,
  type WidgetMeasurement,
} from "./bot-api-10";

export interface CompactWidgetState {
  sid: string;
  rt: string;
  st: "c" | "r" | "w" | "e" | "i";
  ws: string;
  md: string;
  ef: string;
  mo: string;
  ap: ApprovalMode;
  q5?: number;
  q5r?: string;
  qw?: number;
  cm: string;
}

export type WidgetAction = "ap:next" | "q:ref" | "m:open" | "c:open" | "t:stop" | "s:reconn";

const WIDGET_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
:root{--bg:var(--tg-theme-bg-color,#18222d);--sec:var(--tg-theme-secondary-bg-color,#222e3a);--fg:var(--tg-theme-text-color,#fff);--mut:var(--tg-theme-hint-color,#8fa2b7);--btn:var(--tg-theme-button-color,#3390ec);--btf:var(--tg-theme-button-text-color,#fff)}
*{box-sizing:border-box;margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif}
body{background:var(--bg);color:var(--fg);padding:10px;font-size:12px;line-height:1.4}
.hd{display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;gap:6px}
.rt{font-weight:700;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bd{font-size:11px;padding:2px 7px;border-radius:10px;background:var(--sec);white-space:nowrap}
.g{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:8px}
.c{background:var(--sec);border-radius:8px;padding:6px 8px;min-width:0}
.k{font-size:10px;color:var(--mut);text-transform:uppercase}
.v{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.q{background:var(--sec);border-radius:8px;padding:6px 8px;margin-bottom:8px}
.bar{height:5px;border-radius:3px;background:rgba(128,128,128,.25);margin-top:4px;overflow:hidden}
.fill{height:100%;background:var(--btn);transition:width .2s}
.acts{display:grid;grid-template-columns:repeat(3,1fr);gap:5px}
button{border:0;border-radius:8px;padding:7px 4px;font-size:11px;font-weight:600;background:var(--sec);color:var(--fg);cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
button.pri{background:var(--btn);color:var(--btf)}
button:disabled{opacity:.45;cursor:default}
.msg{margin-top:6px;font-size:11px;color:var(--mut);min-height:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
</style></head><body>
<div class="hd"><div class="rt" id="rt">Agent</div><div class="bd" id="st">Idle</div></div>
<div class="g">
<div class="c"><div class="k">Model</div><div class="v" id="md">—</div></div>
<div class="c"><div class="k">Thinking</div><div class="v" id="ef">—</div></div>
<div class="c"><div class="k">Workspace</div><div class="v" id="ws">—</div></div>
<div class="c"><div class="k">Approval</div><div class="v" id="ap">⚡ Auto</div></div>
</div>
<div class="q" id="qb" style="display:none"><div style="display:flex;justify-content:space-between"><span id="ql">Quota</span><span id="qr"></span></div><div class="bar"><div class="fill" id="qf" style="width:0%"></div></div></div>
<div class="acts">
<button class="pri" onclick="act('ap:next')">⚡ 审批</button>
<button id="bm" onclick="act('m:open')">🧠 模型</button>
<button onclick="act('c:open')">⚙️ 配置</button>
<button id="bq" onclick="act('q:ref')">📊 配额</button>
<button id="bs" onclick="act('t:stop')">⏹ 停止</button>
<button onclick="act('s:reconn')">🔄 重连</button>
</div>
<div class="msg" id="msg"></div>
<script>
var S={c:'🟢 已连接',r:'🔄 生成中',w:'🔐 待认证',e:'🔴 异常',i:'⚪ 待机'};
var A={auto_all:'⚡ 全自动',auto_readonly:'🔍 只读自动',ask:'🛡️ 人工确认'};
function E(id){return document.getElementById(id)}
function R(){
var d=TelegramWidget.chatData||{};
if(typeof d==='string'){try{d=JSON.parse(d)}catch(x){d={}}}
E('rt').textContent=(d.rt||'Agent')+(d.mo&&d.mo!=='—'?' · '+d.mo:'');
E('st').textContent=S[d.st]||S.i;
E('md').textContent=d.md||'—';
E('ef').textContent=d.ef||'—';
E('ws').textContent=d.ws||'—';
E('ap').textContent=A[d.ap]||d.ap||'—';
var qb=E('qb');
if(typeof d.q5==='number'){
qb.style.display='block';
E('ql').textContent='5h: '+d.q5+'%'+(typeof d.qw==='number'?' · 周: '+d.qw+'%':'');
E('qr').textContent=d.q5r||'';
E('qf').style.width=Math.max(0,Math.min(100,d.q5))+'%';
}else{qb.style.display='none'}
var cm=d.cm||'';
E('bm').disabled=cm.indexOf('m')<0;
E('bq').disabled=cm.indexOf('q')<0;
E('bs').disabled=d.st!=='r';
}
function act(k){
E('msg').textContent='处理中...';
TelegramWidget.request(k).then(function(r){
E('msg').textContent=(r&&r.result)?r.result:'已更新';
}).catch(function(e){
E('msg').textContent=(e&&e.name)||'操作失败';
});
}
window.addEventListener('chatDataChanged',R);
R();
</script></body></html>`;

export function getControlPanelWidgetHtml(): string {
  return WIDGET_HTML;
}

export function measureControlPanelWidget(): WidgetMeasurement {
  return measureWidgetHtml(WIDGET_HTML);
}

function trunc(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(1, max - 1))}…`;
}

export function encodeWidgetState(view: SessionRuntimeSnapshot): string {
  const st: CompactWidgetState["st"] = view.isTurnRunning
    ? "r"
    : view.connectionStatus === "connected"
      ? "c"
      : view.connectionStatus === "awaiting_auth"
        ? "w"
        : view.connectionStatus === "error"
          ? "e"
          : "i";

  let cm = "c";
  if (view.capabilities.supportsModelSwitch) cm += "m";
  if (view.capabilities.supportsThinkingSwitch) cm += "t";
  if (view.capabilities.supportsQuota) cm += "q";

  const state: CompactWidgetState = {
    sid: view.record.id,
    rt: trunc(view.runtimeName, 24),
    st,
    ws: trunc(basename(view.record.workspaceRoot) || view.record.workspaceRoot, 24),
    md: trunc(view.meta.modelLabel, 36),
    ef: trunc(view.meta.thinkingLabel, 20),
    mo: trunc(view.meta.modeLabel, 20),
    ap: view.record.approvalMode,
    cm,
    ...(view.quota?.primaryWindow ? { q5: Math.round(view.quota.primaryWindow.percentLeft) } : {}),
    ...(view.quota?.primaryWindow?.resetsAt
      ? { q5r: trunc(formatQuotaResetTime(view.quota.primaryWindow.resetsAt, { compact: true }), 24) }
      : {}),
    ...(view.quota?.secondaryWindow ? { qw: Math.round(view.quota.secondaryWindow.percentLeft) } : {}),
  };

  let json = JSON.stringify(state);
  if (Buffer.byteLength(json, "utf8") > TELEGRAM_WIDGET_MAX_DATA_BYTES) {
    state.md = trunc(state.md, 20);
    state.ws = trunc(state.ws, 16);
    delete state.q5r;
    json = JSON.stringify(state);
  }
  return json;
}

export function nextApprovalMode(current: ApprovalMode): ApprovalMode {
  if (current === "auto_all") return "auto_readonly";
  if (current === "auto_readonly") return "ask";
  return "auto_all";
}

export function isValidWidgetAction(data: string): data is WidgetAction {
  return (
    data === "ap:next" ||
    data === "q:ref" ||
    data === "m:open" ||
    data === "c:open" ||
    data === "t:stop" ||
    data === "s:reconn"
  );
}
