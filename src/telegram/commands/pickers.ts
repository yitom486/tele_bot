import { randomBytes } from "node:crypto";
import { InlineKeyboard } from "grammy";
import type { AcpAvailableCommand, AcpConfigOption } from "@yitom/acp-client";
import { formatConfigOptionCurrentLabel } from "../../shared/acp-format";
import type { AppConfig } from "../../config/schema";
import type { SessionRecord, SessionRuntimeSnapshot } from "../../domain/models";
import type { QueuedPromptDto, RuntimeEntryDto, WorkspaceQuickEntryDto } from "../../shared/contracts";
import { formatApprovalModeBadge } from "../rich-renderer";

export type ShortActionPayload =
  | { kind: "new_rt"; runtimeId: string }
  | { kind: "new_ws"; runtimeId: string; workspacePath: string }
  | { kind: "new_custom_ws"; runtimeId: string }
  | { kind: "cfg_open"; sessionId: string; configId: string }
  | {
      kind: "cfg_set";
      sessionId: string;
      configId: string;
      value: string | boolean;
      panelKind?: "unified" | "config";
    }
  | { kind: "auth_do"; sessionId: string; methodId: string }
  | { kind: "auth_logout"; sessionId: string }
  | { kind: "cmd_run"; sessionId: string; commandName: string }
  | { kind: "sess_switch"; sessionId: string }
  | { kind: "queue_steer"; sessionId: string; queueId: string }
  | { kind: "queue_cancel"; sessionId: string; queueId: string }
  | { kind: "queue_clear"; sessionId: string };

/**
 * Telegram `callback_data` is strictly limited to 64 bytes.
 * ShortTokenRegistry maps compact 12-char tokens to full action payloads with bounded TTL.
 */
export class ShortTokenRegistry {
  private readonly items = new Map<string, { payload: ShortActionPayload; expiresAt: number }>();

  put(payload: ShortActionPayload, ttlMs = 30 * 60_000): string {
    this.prune();
    const token = randomBytes(6).toString("hex");
    this.items.set(token, { payload, expiresAt: Date.now() + ttlMs });
    return token;
  }

  get(token: string): ShortActionPayload | null {
    const item = this.items.get(token);
    if (!item) return null;
    if (Date.now() > item.expiresAt) {
      this.items.delete(token);
      return null;
    }
    return item.payload;
  }

  private prune(): void {
    const now = Date.now();
    for (const [k, v] of this.items) {
      if (now > v.expiresAt) this.items.delete(k);
    }
    if (this.items.size > 1000) {
      const oldest = [...this.items.keys()].slice(0, 200);
      for (const k of oldest) this.items.delete(k);
    }
  }
}

export function buildRuntimePickerKeyboard(
  runtimes: readonly RuntimeEntryDto[],
  tokens: ShortTokenRegistry,
  showAll = false,
): InlineKeyboard {
  const entries = runtimes.filter((r) => showAll || r.enabled);
  const kb = new InlineKeyboard();

  for (const entry of entries) {
    const icon =
      entry.availability === "blocked"
        ? "🚫"
        : !entry.commandFound
          ? "⚠️"
          : entry.authReady
            ? "✅"
            : "🔐";
    const def = entry.isDefault ? " ★" : "";
    const tok = tokens.put({ kind: "new_rt", runtimeId: entry.id });
    kb.text(`${icon} ${entry.name}${def}`, `tok:${tok}`).row();
  }

  if (!showAll) {
    kb.text("➕ 查看全部 ACP 运行时", "new:all_runtimes");
  }
  return kb;
}

export function formatWorkspaceListMarkdown(
  config: AppConfig,
  runtimeName: string,
  quickWorkspaces?: WorkspaceQuickEntryDto[],
): string {
  const lines = [`### 📂 已选运行时：**${runtimeName}**`, `请选择工作区目录：`];
  const shown = new Set<string>();
  lines.push(`- **默认**: \`${config.workspaces.defaultWorkspace}\``);
  shown.add(config.workspaces.defaultWorkspace);
  for (const item of quickWorkspaces ?? []) {
    if (shown.has(item.path)) continue;
    shown.add(item.path);
    lines.push(`- ${item.pinned ? "⭐" : "🕒"} **${item.label}**: \`${item.path}\``);
  }
  for (const [alias, dir] of Object.entries(config.workspaces.presets)) {
    if (shown.has(dir)) continue;
    shown.add(dir);
    lines.push(`- **${alias}**: \`${dir}\``);
  }
  return lines.join("\n");
}

export function buildWorkspacePickerKeyboard(
  config: AppConfig,
  runtimeId: string,
  tokens: ShortTokenRegistry,
  quickWorkspaces?: WorkspaceQuickEntryDto[],
): InlineKeyboard {
  const kb = new InlineKeyboard();
  const seenPaths = new Set<string>();
  const items: Array<{ label: string; path: string }> = [];

  const pushWs = (label: string, path: string) => {
    if (seenPaths.has(path)) return;
    seenPaths.add(path);
    items.push({ label, path });
  };

  for (const item of (quickWorkspaces ?? []).slice(0, 8)) {
    pushWs(`${item.pinned ? "⭐" : "🕒"} ${item.label}`, item.path);
  }
  pushWs("📁 默认", config.workspaces.defaultWorkspace);
  for (const [alias, dir] of Object.entries(config.workspaces.presets)) {
    pushWs(`📂 ${alias}`, dir);
  }

  items.forEach((item, idx) => {
    const tok = tokens.put({ kind: "new_ws", runtimeId, workspacePath: item.path });
    kb.text(item.label.slice(0, 28), `tok:${tok}`);
    if (idx % 2 === 1 || idx === items.length - 1) kb.row();
  });

  if (config.workspaces.allowCustomPaths) {
    const customTok = tokens.put({ kind: "new_custom_ws", runtimeId });
    kb.text("✍️ 输入自定义目录路径", `tok:${customTok}`).row();
  }

  return kb;
}

function shortThinkingButtonLabel(name: string, value: string): string {
  const lower = value.toLowerCase();
  if (lower === "xhigh") return "Extra";
  if (lower === "medium") return "Med";
  return name.slice(0, 12);
}

/**
 * Combined one-screen live Model + Thinking Level + Mode selector.
 * Returns fresh Markdown text AND InlineKeyboard so edits update both in place.
 */
export function buildUnifiedModelAndConfigPanel(
  view: SessionRuntimeSnapshot,
  tokens: ShortTokenRegistry,
): {
  markdown: string;
  plainFallback: string;
  keyboard: InlineKeyboard;
} {
  const sid = view.record.id;
  const kb = new InlineKeyboard();

  const modelOpt = view.meta.modelOption;
  const thinkingOpt = view.meta.thinkingOption;
  const modeOpt = view.meta.modeOption;

  const sessionTitle = view.record.customTitle || view.record.agentTitle;
  const currentModelRaw = modelOpt?.currentValue ? String(modelOpt.currentValue) : "";
  const isOrchestratorActive = currentModelRaw.toLowerCase().includes("orchestrator");

  const lines = [
    `### 🧠 模型与思考控制 · ${view.runtimeName}`,
    sessionTitle ? `- **会话**: ${sessionTitle}` : null,
    `- **当前模型**: **${view.meta.modelLabel}**`,
    `- **思考等级**: \`${view.meta.thinkingLabel}\``,
    `- **运行模式**: \`${view.meta.modeLabel}\``,
    `- **审批策略**: ${formatApprovalModeBadge(view.record.approvalMode)}`,
    view.meta.otherOptions.length > 0
      ? `- **其他选项**: ${view.meta.otherOptions
          .map((o) => `${o.name}=${formatConfigOptionCurrentLabel(o)}`)
          .join(" · ")}`
      : null,
    isOrchestratorActive && !thinkingOpt
      ? `\n> ℹ️ 当前 **Orchestrator** 模式的思考等级由 \`agy acp\` 服务端固定（不开放单独调节）；点击下方任意单模型后，思考等级选项会自动出现。`
      : null,
  ].filter(Boolean) as string[];

  // 1. Model options (2 columns)
  if (modelOpt?.options?.length) {
    const curVal = modelOpt.currentValue !== undefined ? String(modelOpt.currentValue) : "";
    const opts = modelOpt.options.slice(0, 24);
    opts.forEach((opt, idx) => {
      const active = opt.value === curVal;
      const isOrch = opt.value.toLowerCase().includes("orchestrator");
      const icon = active ? "✅ " : isOrch ? "🎭 " : "🧠 ";
      const tok = tokens.put({
        kind: "cfg_set",
        sessionId: sid,
        configId: modelOpt.configId,
        value: opt.value,
        panelKind: "unified",
      });
      kb.text(`${icon}${opt.name}`.slice(0, 28), `tok:${tok}`);
      if (idx % 2 === 1 || idx === opts.length - 1) kb.row();
    });
  }

  // 2. Thinking Level 1-row quick selector (when supported by current model/runtime)
  if (thinkingOpt?.options?.length) {
    const curThink = thinkingOpt.currentValue !== undefined ? String(thinkingOpt.currentValue) : "";
    for (const opt of thinkingOpt.options.slice(0, 6)) {
      const active = opt.value === curThink;
      const tok = tokens.put({
        kind: "cfg_set",
        sessionId: sid,
        configId: thinkingOpt.configId,
        value: opt.value,
        panelKind: "unified",
      });
      const label = shortThinkingButtonLabel(opt.name, opt.value);
      kb.text(active ? `✅ ${label}` : `💭 ${label}`, `tok:${tok}`);
    }
    kb.row();
  }

  // 3. Mode 1-row quick selector (Default / Accept edits / Plan)
  if (modeOpt?.options?.length) {
    const curMode = modeOpt.currentValue !== undefined ? String(modeOpt.currentValue) : "";
    for (const opt of modeOpt.options.slice(0, 4)) {
      const active = opt.value === curMode;
      const tok = tokens.put({
        kind: "cfg_set",
        sessionId: sid,
        configId: modeOpt.configId,
        value: opt.value,
        panelKind: "unified",
      });
      kb.text(active ? `✅ ${opt.name}` : `🧭 ${opt.name}`, `tok:${tok}`);
    }
    kb.row();
  }

  kb.text("⚙️ 更多配置", `sess:config:${sid}`)
    .text("⚡ 审批", `sess:ap_menu:${sid}`)
    .text("✏️ 重命名", `sess:rename:${sid}`);

  const markdown = lines.join("\n");
  return {
    markdown,
    plainFallback: markdown.replace(/[#`*]/g, ""),
    keyboard: kb,
  };
}

export function buildConfigMenuPanel(
  view: SessionRuntimeSnapshot,
  tokens: ShortTokenRegistry,
): {
  markdown: string;
  plainFallback: string;
  keyboard: InlineKeyboard;
} {
  const sid = view.record.id;
  const sessionTitle = view.record.customTitle || view.record.agentTitle;
  const lines = [
    `### ⚙️ 会话配置中心 · ${view.runtimeName}`,
    sessionTitle ? `- **会话名称**: ${sessionTitle}` : null,
    `- **模型**: \`${view.meta.modelLabel}\``,
    `- **思考等级**: \`${view.meta.thinkingLabel}\``,
    `- **运行模式**: \`${view.meta.modeLabel}\``,
    `- **审批策略**: ${formatApprovalModeBadge(view.record.approvalMode)}`,
    `- **显示设置**: 思考=${view.record.showThinking ? "开(详情)" : "关(仅状态)"} · 工具=${view.record.showTools ? "开(详情)" : "关(仅状态)"}`,
    view.configOptions.length === 0
      ? "\n> ℹ️ 该运行时当前未暴露额外的 ACP 动态配置项，以下提供审批与显示开关。"
      : null,
  ].filter(Boolean) as string[];

  const kb = buildConfigMenuKeyboard(view, tokens);
  const markdown = lines.join("\n");
  return {
    markdown,
    plainFallback: markdown.replace(/[#`*]/g, ""),
    keyboard: kb,
  };
}

export function buildConfigMenuKeyboard(
  view: SessionRuntimeSnapshot,
  tokens: ShortTokenRegistry,
): InlineKeyboard {
  const kb = new InlineKeyboard();
  const sid = view.record.id;

  for (const opt of view.configOptions) {
    if (opt.type === "boolean") {
      const nextVal = !(opt.currentValue === true || opt.currentValue === "true");
      const tok = tokens.put({
        kind: "cfg_set",
        sessionId: sid,
        configId: opt.configId,
        value: nextVal,
        panelKind: "config",
      });
      kb.text(`${opt.name}: ${nextVal ? "OFF→ON" : "ON→OFF"}`, `tok:${tok}`).row();
    } else {
      const tok = tokens.put({ kind: "cfg_open", sessionId: sid, configId: opt.configId });
      kb.text(`🎛️ ${opt.name}: ${formatConfigOptionCurrentLabel(opt)}`.slice(0, 48), `tok:${tok}`).row();
    }
  }

  kb.text(
    `💭 思考详情: ${view.record.showThinking ? "开" : "关"}`,
    `sess:toggle_think:${sid}`,
  ).text(
    `🛠️ 工具详情: ${view.record.showTools ? "开" : "关"}`,
    `sess:toggle_tools:${sid}`,
  ).row();

  if (view.capabilities.supportsCodeMode) {
    kb.text(
      `🧩 Code Mode (PTC): ${view.record.codeMode === "on" ? "开" : "关"}`,
      `sess:toggle_cm:${sid}`,
    ).row();
  }

  kb.text("🧠 模型/思考", `sess:models:${sid}`)
    .text("⚡ 审批", `sess:ap_menu:${sid}`)
    .text("✏️ 重命名", `sess:rename:${sid}`)
    .row()
    .text("🔙 刷新主面板", `sess:refresh:${sid}`);
  return kb;
}

export function buildOptionValuesKeyboard(
  sessionId: string,
  option: AcpConfigOption,
  tokens: ShortTokenRegistry,
): InlineKeyboard {
  const kb = new InlineKeyboard();
  const values = option.options ?? [];
  const current = option.currentValue !== undefined ? String(option.currentValue) : "";

  for (const v of values.slice(0, 30)) {
    const prefix = v.value === current ? "✅ " : "";
    const tok = tokens.put({
      kind: "cfg_set",
      sessionId,
      configId: option.configId,
      value: v.value,
      panelKind: "config",
    });
    kb.text(`${prefix}${v.name}`.slice(0, 48), `tok:${tok}`).row();
  }
  kb.text("⬅️ 返回配置列表", `sess:config:${sessionId}`);
  return kb;
}

export function buildSlashCommandsKeyboard(
  sessionId: string,
  commands: AcpAvailableCommand[],
  tokens: ShortTokenRegistry,
): InlineKeyboard {
  const kb = new InlineKeyboard();
  for (const cmd of commands.slice(0, 20)) {
    const tok = tokens.put({ kind: "cmd_run", sessionId, commandName: cmd.name });
    kb.text(`/${cmd.name} — ${cmd.description}`.slice(0, 48), `tok:${tok}`).row();
  }
  return kb;
}

export function buildSessionsListKeyboard(
  sessions: SessionRecord[],
  activeSessionId: string | null,
  botUsername: string | undefined,
  tokens: ShortTokenRegistry,
): InlineKeyboard {
  const kb = new InlineKeyboard();
  for (const s of sessions.slice(0, 8)) {
    const isCurrent = s.id === activeSessionId;
    const label = s.customTitle || s.agentTitle || s.title;
    const tok = tokens.put({ kind: "sess_switch", sessionId: s.id });
    kb.text(`${isCurrent ? "✅ " : "💬 "}${label}`.slice(0, 26), `tok:${tok}`);
    if (botUsername && s.threadId > 0) {
      kb.url("🚀 打开话题", `https://t.me/${botUsername}/${s.threadId}`);
    }
    kb.text("✏️ 改名", `sess:rename:${s.id}`).row();
  }
  return kb;
}

export function buildQueuePanel(
  sessionId: string,
  items: QueuedPromptDto[],
  tokens: ShortTokenRegistry,
): { markdown: string; plainFallback: string; keyboard?: InlineKeyboard } {
  if (items.length === 0) {
    const empty = "📭 当前会话暂无排队中的指令。";
    return { markdown: empty, plainFallback: empty };
  }

  const lines = items.map((item, idx) => {
    const tag = item.mode === "steer" ? "⚡ 插队" : "⏳ 排队";
    const att = item.attachmentCount > 0 ? ` 📎${item.attachmentCount}` : "";
    const preview = item.displayPrompt.replace(/\s+/g, " ").slice(0, 80);
    return `${idx + 1}. ${tag}${att} — ${preview}${item.displayPrompt.length > 80 ? "…" : ""}`;
  });
  const markdown = [
    `### 📋 当前会话排队队列（${items.length} 条）`,
    ...lines,
    "",
    "点击下方按钮可单条插队 / 取消排队或一键清空（也可发送 `/queue clear`）。",
  ].join("\n");

  const kb = new InlineKeyboard();
  for (const [idx, item] of items.slice(0, 8).entries()) {
    const steerTok = tokens.put({ kind: "queue_steer", sessionId, queueId: item.id });
    const cancelTok = tokens.put({ kind: "queue_cancel", sessionId, queueId: item.id });
    kb.text(`⚡ 插队 #${idx + 1}`, `tok:${steerTok}`)
      .text(`✕ 取消 #${idx + 1}`, `tok:${cancelTok}`)
      .row();
  }
  const clearTok = tokens.put({ kind: "queue_clear", sessionId });
  kb.text("🧹 清空全部排队", `tok:${clearTok}`);

  return {
    markdown,
    plainFallback: markdown.replace(/[#`*]/g, ""),
    keyboard: kb,
  };
}
