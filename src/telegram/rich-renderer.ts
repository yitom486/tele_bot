import { formatToolActivity, summarizeTools } from "../shared/tool-activity";
import type { ToolTraceItemDto } from "../shared/contracts";
import { InputFile } from "grammy";
import type { AcpAgentQuota } from "@yitom/acp-client";
import type {
  InputRichBlock,
  InputRichMessage,
  InputRichMessageMedia,
  RichBlockTableCell,
  RichText,
} from "@grammyjs/types";
import type { SessionRuntimeSnapshot } from "../domain/models";
import type { ContextUsageDto as ContextUsageInfo, QuotaInfoDto } from "../shared/contracts";
import { formatFileCitations } from "../shared/file-citations";
import { formatLocalFileLink, isWebOrAllowedLinkUrl } from "../shared/markdown-links";
import {
  formatQuotaResetTime,
  formatQuotaStatusLabel,
  formatQuotaWindowTitle,
} from "../shared/quota-format";
import type { ApprovalMode } from "../config/schema";
import { TELEGRAM_RICH_MAX_CHARS } from "./bot-api-10";
import { extractMermaidBlocks, type MermaidRenderer } from "../media/mermaid-renderer";

export type ToolTraceItem = ToolTraceItemDto;

export interface PlanTraceItem {
  content: string;
  status: string;
  priority?: string;
}

export interface RichTurnSnapshot {
  runtimeId: string;
  runtimeName: string;
  workspaceRoot?: string;
  sessionName?: string;
  modelLabel: string;
  thinkingLabel: string;
  modeLabel: string;
  approvalMode: ApprovalMode;
  contextUsage?: { used: number; size?: number } | null;
  phase: "thinking" | "tooling" | "answering" | "done" | "stopped" | "interrupted" | "error";
  elapsedSec: number;
  thoughtText: string;
  answerMarkdown: string;
  tools: ToolTraceItem[];
  plan: PlanTraceItem[];
  showThinking: boolean;
  showTools: boolean;
  errorMessage?: string;
}

export interface BuiltFinalRichOutput {
  messages: InputRichMessage<InputFile>[];
  fallbackHtmls: string[];
  fallbackPlains: string[];
  attachments: Array<{ filename: string; content: Buffer; caption?: string }>;
}

export interface FinalRichRenderOptions {
  mermaidMedia?: Map<string, { png: Buffer; filename: string }>;
  webAppTurnUrl?: string;
}

const ALLOWED_RICH_HTML_TAG_REGEX =
  /^<\/?(?:a|b|strong|i|em|u|ins|s|strike|del|code|mark|sub|sup|tg-spoiler|tg-reference|tg-emoji|tg-time|tg-math|tg-math-block|h[1-6]|p|pre|footer|hr|ul|ol|li|input|blockquote|cite|aside|img|video|audio|tg-document|figure|figcaption|tg-map|tg-collage|tg-slideshow|table|caption|tr|th|td|details|summary|tg-button|tg-button-row|br)\b/i;

export function escapeBasicHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Sanitizes LLM Markdown before sending via `InputRichMessage.markdown`:
 * - Preserves fenced code blocks and inline code spans untouched.
 * - Escapes unknown `<...>` tags outside code so Telegram's Rich Markdown HTML parser
 *   doesn't reject JSX/XML tags like `<Component>` or `<div>` emitted by coding agents.
 * - Balances unclosed triple-backtick fences (helpful during streaming drafts).
 */
export function sanitizeRichMarkdown(
  raw: string,
  closeOpenFences = false,
  workspaceRoot?: string,
): string {
  if (!raw) return "";
  const lines = formatFileCitations(raw).split(/\r?\n/);
  const out: string[] = [];
  let inFence = false;
  let fenceChar = "`";
  let fenceLen = 3;

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
      }
      out.push(line);
      continue;
    }

    if (inFence) {
      out.push(line);
      continue;
    }

    // Outside fenced code blocks: normalize standalone \[ / \] math fence lines
    if (/^\s*\\\[\s*$/.test(line) || /^\s*\\\]\s*$/.test(line)) {
      out.push("$$");
      continue;
    }

    // Rewrite backticked local links `[`path`](file://...)` before splitting inline code spans
    const withCleanBacktickLinks = line.replace(
      /(?<!!)\[(`[^`\n]+`)\]\(([^)\s]+)\)/g,
      (full, label: string, url: string) => {
        if (isWebOrAllowedLinkUrl(url)) return full;
        return formatLocalFileLink(label, url, workspaceRoot);
      },
    );

    // Preserve inline code `...`, normalize inline LaTeX \(...\)/\[...\], rewrite local links, escape unknown tags
    const parts = withCleanBacktickLinks.split(/(`[^`]*`)/g);
    const sanitizedLine = parts
      .map((part, idx) => {
        if (idx % 2 === 1) return part; // inline code
        const mathNormalized = part
          .replace(/\\\[([\s\S]*?)\\\]/g, (_m, inner: string) => `$$${inner}$$`)
          .replace(/\\\((.+?)\\\)/g, (_m, inner: string) => `$${inner}$`)
          .replace(/(?<!!)\[([^\]]+)\]\(([^)\s]+)\)/g, (full, label: string, url: string) => {
            if (isWebOrAllowedLinkUrl(url)) return full;
            return formatLocalFileLink(label, url, workspaceRoot);
          });
        return mathNormalized.replace(/<\/?[A-Za-z][^>\n]*>/g, (tag) => {
          if (ALLOWED_RICH_HTML_TAG_REGEX.test(tag)) return tag;
          return tag.replace(/</g, "&lt;").replace(/>/g, "&gt;");
        });
      })
      .join("");
    out.push(sanitizedLine);
  }

  if (closeOpenFences && inFence) {
    out.push(fenceChar.repeat(fenceLen));
  }

  return out.join("\n");
}

export function formatApprovalModeBadge(mode: ApprovalMode): string {
  switch (mode) {
    case "auto_all":
      return "⚡ 全自动";
    case "auto_readonly":
      return "🔍 只读自动";
    case "ask":
      return "🛡️ 人工审批";
  }
}

function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function formatContextUsageText(usage?: ContextUsageInfo | null): string | null {
  if (!usage || typeof usage.used !== "number") return null;
  if (typeof usage.size === "number" && usage.size > 0) {
    const pct = Math.min(100, Math.round((usage.used / usage.size) * 100));
    return `${formatTokenCount(usage.used)} / ${formatTokenCount(usage.size)} (${pct}%)`;
  }
  return `${formatTokenCount(usage.used)} tokens`;
}

export function formatFooterLine(snapshot: RichTurnSnapshot): string {
  const ctxText = formatContextUsageText(snapshot.contextUsage);
  const stats = summarizeTools(snapshot.tools);
  const compactToolsBadge = !snapshot.showTools && stats.total
    ? `🛠️ ${stats.total}${stats.peak > 1 ? ` · 峰值 ${stats.peak}` : ""}`
    : null;
  const parts = [
    snapshot.sessionName ? `💬 ${snapshot.sessionName}` : null,
    snapshot.runtimeName,
    snapshot.modelLabel !== "—" ? snapshot.modelLabel : null,
    snapshot.thinkingLabel !== "—" ? `thinking: ${snapshot.thinkingLabel}` : null,
    snapshot.modeLabel !== "—" ? `mode: ${snapshot.modeLabel}` : null,
    formatApprovalModeBadge(snapshot.approvalMode),
    ctxText ? `ctx: ${ctxText}` : null,
    compactToolsBadge,
    `${snapshot.elapsedSec}s`,
  ].filter(Boolean);
  return parts.join(" · ");
}

function formatToolsSummaryText(tools: ToolTraceItem[]): string {
  return tools
    .slice(-20)
    .map((t, i) => {
      const icon =
        t.status === "completed"
          ? "✅"
          : t.status === "failed"
            ? "❌"
            : t.status === "cancelled" || t.status === "canceled" || t.status === "interrupted"
              ? "⏹"
              : "⏳";
      const kind = t.kind ? `[${t.kind}] ` : "";
      const duration = t.durationMs === undefined ? "" : ` · ${t.durationMs} ms`;
      const note = t.approvalNote ? ` (${t.approvalNote})` : "";
      const detail = t.detail ? `\n  > ${t.detail.replace(/\n/g, " ").slice(0, 140)}` : "";
      return `${i + 1}. ${icon} ${kind}\`${t.title.replace(/`/g, "'")}\`${duration}${note}${detail}`;
    })
    .join("\n");
}

function formatPlanSummaryText(plan: PlanTraceItem[]): string {
  return plan
    .map((p) => {
      const box = p.status === "completed" ? "[x]" : "[ ]";
      return `- ${box} ${p.content}`;
    })
    .join("\n");
}

/** Build streaming `InputRichMessage` for `sendRichMessageDraft`. */
export function buildDraftRichMessage(snapshot: RichTurnSnapshot): {
  richMessage: InputRichMessage<never>;
  plainFallback: string;
} {
  const sections: string[] = [];

  if (snapshot.phase === "thinking" || snapshot.phase === "tooling" || !snapshot.answerMarkdown.trim()) {
    const activity = formatToolActivity(summarizeTools(snapshot.tools));
    const elapsedSuffix = snapshot.elapsedSec >= 1 ? ` (${snapshot.elapsedSec}s)` : "";
    let statusLabel: string;
    if (snapshot.phase === "tooling") {
      statusLabel = `🛠️ ${activity || "处理中"}${elapsedSuffix}`;
    } else if (snapshot.phase === "thinking") {
      statusLabel = `💭 思考中…${elapsedSuffix}`;
    } else {
      statusLabel = `✍️ 生成回复中…${elapsedSuffix}`;
    }
    sections.push(`<tg-thinking>${escapeBasicHtml(statusLabel)}</tg-thinking>`);
  }

  if (snapshot.showThinking && snapshot.thoughtText.trim()) {
    const preview = snapshot.thoughtText.trim().slice(-1200);
    sections.push(
      `<details><summary>💭 思考过程 (${snapshot.thoughtText.length} 字)</summary>\n\n${escapeBasicHtml(preview)}\n\n</details>`,
    );
  }

  if (snapshot.showTools && snapshot.tools.length > 0) {
    const toolList = formatToolsSummaryText(snapshot.tools.slice(-8));
    sections.push(
      `<details><summary>🛠️ 活动记录 (${snapshot.tools.length} 项)</summary>\n\n${toolList}\n\n</details>`,
    );
  }

  if (snapshot.showTools && snapshot.plan.length > 0) {
    sections.push(
      `<details><summary>📋 任务计划 (${snapshot.plan.length} 步)</summary>\n\n${formatPlanSummaryText(snapshot.plan)}\n\n</details>`,
    );
  }

  const answer = formatFileCitations(snapshot.answerMarkdown, undefined, true);
  const hasAnswer = Boolean(answer.trim());
  if (hasAnswer) {
    const maxBody = 22_000;
    const rawBody =
      answer.length > maxBody
        ? `…(前文已省略，完成后完整发送)\n\n${answer.slice(-maxBody)}`
        : answer;
    sections.push(sanitizeRichMarkdown(rawBody, true, snapshot.workspaceRoot));
  } else {
    sections.push(`<footer>${escapeBasicHtml(formatFooterLine(snapshot))}</footer>`);
  }

  let markdown = sections.join("\n\n");
  if (markdown.length > TELEGRAM_RICH_MAX_CHARS - 512) {
    markdown = markdown.slice(-(TELEGRAM_RICH_MAX_CHARS - 512));
  }

  const plainParts: string[] = [];
  if (snapshot.phase !== "answering" && !hasAnswer) {
    const plainElapsed = snapshot.elapsedSec >= 1 ? ` (${snapshot.elapsedSec}s)` : "";
    plainParts.push(`⏳ ${snapshot.phase === "tooling" ? "工具执行中" : "思考中"}${plainElapsed}...`);
  }
  if (hasAnswer) {
    plainParts.push(answer.slice(-3800));
  } else {
    plainParts.push(`\n[${formatFooterLine(snapshot)}]`);
  }

  return {
    richMessage: { markdown },
    plainFallback: plainParts.join("\n"),
  };
}

/** Split markdown cleanly into chunks under `maxLen`, preserving fenced code blocks. */
export function splitMarkdownSmart(markdown: string, maxLen: number): string[] {
  if (markdown.length <= maxLen) return [markdown];
  const chunks: string[] = [];
  let remaining = markdown;

  while (remaining.length > maxLen) {
    let splitAt = remaining.lastIndexOf("\n\n", maxLen);
    if (splitAt < maxLen * 0.35) {
      splitAt = remaining.lastIndexOf("\n", maxLen);
    }
    if (splitAt < maxLen * 0.25) {
      splitAt = maxLen;
    }

    let slice = remaining.slice(0, splitAt);
    let rest = remaining.slice(splitAt).trimStart();

    // Check if slice leaves an open code fence
    const fences = slice.match(/^```.*$/gm) ?? [];
    if (fences.length % 2 === 1) {
      const lastOpenFence = fences[fences.length - 1];
      slice += "\n```";
      rest = `${lastOpenFence}\n${rest}`;
    }

    chunks.push(slice);
    remaining = rest;
  }

  if (remaining.length > 0) chunks.push(remaining);
  return chunks;
}

/** Inject collapsible `<a name="sec-N">` anchor TOC for long multi-section responses. */
export function injectAnchorTocIfLong(markdown: string): string {
  if (!markdown || markdown.length <= 2500) return markdown;
  const lines = markdown.split(/\r?\n/);
  const out: string[] = [];
  const toc: Array<{ level: number; title: string; anchor: string }> = [];
  let inFence = false;
  let fenceChar = "`";
  let fenceLen = 3;
  let detailsDepth = 0;

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
      }
      out.push(line);
      continue;
    }

    if (!inFence) {
      if (/<details\b/i.test(line)) detailsDepth += 1;
      if (/<\/details>/i.test(line)) detailsDepth = Math.max(0, detailsDepth - 1);
      if (detailsDepth === 0) {
        const headingMatch = line.match(/^(#{2,3})\s+(.+?)\s*$/);
        if (headingMatch) {
          const level = headingMatch[1].length;
          const cleanTitle = headingMatch[2].replace(/[`*_\[\]()#]/g, "").trim();
          if (cleanTitle) {
            const anchor = `sec-${toc.length + 1}`;
            toc.push({ level, title: cleanTitle, anchor });
            out.push(`<a name="${anchor}"></a>`);
          }
        }
      }
    }
    out.push(line);
  }

  if (toc.length < 3) return markdown;
  const tocLines = toc.map((entry) => `${"  ".repeat(entry.level - 2)}- [${entry.title}](#${entry.anchor})`);
  return `<details><summary>📑 目录跳转 (${toc.length} 节)</summary>\n\n${tocLines.join("\n")}\n\n</details>\n\n${out.join("\n")}`;
}

/** Render Mermaid blocks to PNGs and embed in-place via `tg://photo?id=...` + collapsed source. */
export async function inlineMermaidDiagrams(
  markdown: string,
  renderer: MermaidRenderer,
): Promise<{ markdown: string; mediaById: Map<string, { png: Buffer; filename: string }> }> {
  const mediaById = new Map<string, { png: Buffer; filename: string }>();
  const blocks = extractMermaidBlocks(markdown);
  if (blocks.length === 0) {
    return { markdown, mediaById };
  }

  const rendered = await Promise.all(blocks.map((b) => renderer.renderToPng(b.source)));
  let cursor = 0;
  let diagramNum = 0;
  const parts: string[] = [];

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    const result = rendered[i];
    parts.push(markdown.slice(cursor, block.startOffset));
    cursor = block.endOffset;

    if (result.ok) {
      diagramNum += 1;
      const id = `mermaid-${diagramNum}`;
      mediaById.set(id, { png: result.png, filename: `${id}.png` });
      parts.push(
        [
          `![](tg://photo?id=${id} "架构图 ${diagramNum}")`,
          "",
          `<details><summary>📐 查看 Mermaid 源码 (图 ${diagramNum})</summary>`,
          "",
          "```mermaid",
          block.source,
          "```",
          "",
          "</details>",
        ].join("\n"),
      );
    } else {
      parts.push(markdown.slice(block.startOffset, block.endOffset));
    }
  }
  parts.push(markdown.slice(cursor));

  return { markdown: parts.join(""), mediaById };
}

/** Build final persisted `InputRichMessage` list + oversized attachments. */
export function buildFinalRichMessages(
  snapshot: RichTurnSnapshot,
  options?: FinalRichRenderOptions,
): BuiltFinalRichOutput {
  const attachments: BuiltFinalRichOutput["attachments"] = [];
  const headerPreamble: string[] = [];

  if (snapshot.phase === "stopped") {
    headerPreamble.push("> ⏹ **已由用户中断生成**");
  } else if (snapshot.phase === "error" && snapshot.errorMessage) {
    headerPreamble.push(`> ❌ **执行出错**：${escapeBasicHtml(snapshot.errorMessage)}`);
  }

  if (snapshot.showThinking && snapshot.thoughtText.trim()) {
    const thought = snapshot.thoughtText.trim();
    if (thought.length > 8_000) {
      attachments.push({
        filename: "thinking-trace.md",
        content: Buffer.from(`# Thinking Trace (${snapshot.runtimeName})\n\n${thought}\n`, "utf8"),
        caption: "完整思考过程记录",
      });
      headerPreamble.push(
        `<details><summary>💭 思考过程 (${thought.length} 字，完整版见附件)</summary>\n\n${escapeBasicHtml(thought.slice(0, 3_500))}\n…\n\n</details>`,
      );
    } else {
      headerPreamble.push(
        `<details><summary>💭 思考过程 (${thought.length} 字)</summary>\n\n${escapeBasicHtml(thought)}\n\n</details>`,
      );
    }
  }

  if (snapshot.showTools && snapshot.tools.length > 0) {
    const toolSummary = formatToolsSummaryText(snapshot.tools);
    headerPreamble.push(
      `<details><summary>🛠️ ${formatToolActivity(summarizeTools(snapshot.tools), false) || "活动记录"}</summary>\n\n${toolSummary}\n\n</details>`,
    );
  }

  if (snapshot.showTools && snapshot.plan.length > 0) {
    headerPreamble.push(
      `<details><summary>📋 任务计划 (${snapshot.plan.length} 步)</summary>\n\n${formatPlanSummaryText(snapshot.plan)}\n\n</details>`,
    );
  }

  let body = formatFileCitations(snapshot.answerMarkdown.trim());
  if (!body) {
    body =
      snapshot.phase === "stopped"
        ? "_生成已停止（无正文输出）。_"
        : snapshot.phase === "error"
          ? "_本次执行未能产生正文回复。_"
          : "_已完成（无文本输出）。_";
  }

  // Extract huge output (> 60,000 chars) as a clean .md attachment while keeping preview inline
  if (body.length > 60_000) {
    attachments.push({
      filename: "full-response.md",
      content: Buffer.from(body, "utf8"),
      caption: `完整输出 (${body.length} 字符)`,
    });
    body = `${body.slice(0, 24_000)}\n\n---\n\n> 📎 完整回复共 **${body.length}** 字符，已拆分为附件 \`full-response.md\` 发送。`;
  }

  const sanitizedBody = injectAnchorTocIfLong(
    sanitizeRichMarkdown(body, true, snapshot.workspaceRoot),
  );
  const footer = `<footer>${escapeBasicHtml(formatFooterLine(snapshot))}</footer>`;
  const webAppBtnRow = options?.webAppTurnUrl?.startsWith("https://")
    ? `<tg-button-row align="left"><tg-button type="web_app" style="primary" url="${escapeBasicHtml(options.webAppTurnUrl)}">📖 全屏阅读与代码视图</tg-button></tg-button-row>`
    : "";
  const preambleStr = headerPreamble.join("\n\n");

  const maxChunkLen = TELEGRAM_RICH_MAX_CHARS - 2_000;
  const bodyChunks = splitMarkdownSmart(sanitizedBody, maxChunkLen);

  const messages: InputRichMessage<InputFile>[] = [];
  const fallbackHtmls: string[] = [];
  const fallbackPlains: string[] = [];

  for (let i = 0; i < bodyChunks.length; i++) {
    const parts: string[] = [];
    if (i === 0 && preambleStr) parts.push(preambleStr);
    parts.push(bodyChunks[i]);
    if (i === bodyChunks.length - 1) {
      if (webAppBtnRow) parts.push(webAppBtnRow);
      parts.push(footer);
    }

    const combined = parts.join("\n\n");
    const mediaList: InputRichMessageMedia<InputFile>[] = [];
    if (options?.mermaidMedia?.size) {
      const seenIds = new Set<string>();
      for (const m of combined.matchAll(/tg:\/\/photo\?id=(mermaid-\d+)/g)) {
        const mediaId = m[1];
        if (seenIds.has(mediaId)) continue;
        seenIds.add(mediaId);
        const item = options.mermaidMedia.get(mediaId);
        if (item) {
          mediaList.push({
            id: mediaId,
            media: {
              type: "photo",
              media: new InputFile(item.png, item.filename),
            },
          });
        }
      }
    }

    messages.push(mediaList.length > 0 ? { markdown: combined, media: mediaList } : { markdown: combined });

    const htmlTitle = `<b>${escapeBasicHtml(snapshot.runtimeName)}</b> · <code>${escapeBasicHtml(snapshot.modelLabel)}</code>`;
    const plainChunk = `${i === 0 ? `[${formatFooterLine(snapshot)}]\n\n` : ""}${bodyChunks[i]}`;
    fallbackPlains.push(plainChunk);
    fallbackHtmls.push(`${i === 0 ? `${htmlTitle}\n\n` : ""}${escapeBasicHtml(bodyChunks[i].slice(0, 3600))}`);
  }

  return { messages, fallbackHtmls, fallbackPlains, attachments };
}

function tableCell(text: RichText, isHeader = false): RichBlockTableCell {
  return {
    text,
    ...(isHeader ? { is_header: true as const } : {}),
    align: "left",
    valign: "middle",
  };
}

/** Build structured `InputRichBlock[]` status card (for fallback or `/status`). */
export function buildStatusRichMessage(view: SessionRuntimeSnapshot): {
  richMessage: InputRichMessage<never>;
  fallbackHtml: string;
  fallbackPlain: string;
} {
  const shortWs = view.record.workspaceRoot;
  const primaryReset = view.quota?.primaryWindow?.resetsAt
    ? formatQuotaResetTime(view.quota.primaryWindow.resetsAt, { compact: true })
    : "";
  const quotaText = view.quota?.primaryWindow
    ? `${formatQuotaWindowTitle(view.quota.primaryWindow)}: ${view.quota.primaryWindow.percentLeft}% 剩余${
        primaryReset ? ` (${primaryReset})` : ""
      }`
    : view.quota
      ? view.quota.message || formatQuotaStatusLabel(view.quota.status)
      : view.capabilities.supportsQuota
        ? "尚未探针获取（点击刷新配额）"
        : "当前运行时不支持配额查询";

  const statusBadge =
    view.isTurnRunning
      ? "🔄 生成中"
      : view.connectionStatus === "connected"
        ? "🟢 已连接"
        : view.connectionStatus === "awaiting_auth"
          ? "🔐 待认证"
          : view.connectionStatus === "error"
            ? "🔴 异常"
            : "⚪ 待机（发送消息自动唤醒）";

  const displaySessionName = view.record.customTitle || view.record.agentTitle;
  const sessionNameText = displaySessionName
    ? `${displaySessionName}${view.record.titleLocked ? " (🔒 已自定义)" : ""}`
    : "未命名（首轮对话自动命名或点下方重命名）";
  const ctxText = formatContextUsageText(view.contextUsage);

  const blocks: InputRichBlock<never>[] = [
    {
      type: "heading",
      size: 3,
      text: displaySessionName
        ? `${displaySessionName} · ${view.runtimeName}`
        : `${view.runtimeName} · 会话面板`,
    },
    {
      type: "table",
      is_bordered: true,
      is_compact: true,
      cells: [
        [tableCell("项目", true), tableCell("当前状态", true)],
        [tableCell("会话名称"), tableCell(sessionNameText)],
        [tableCell("连接状态"), tableCell(statusBadge)],
        [tableCell("运行时 ID"), tableCell({ type: "code", text: view.record.runtimeId })],
        [
          tableCell("Agent 版本"),
          tableCell(
            view.capabilities.agentName
              ? `${view.capabilities.agentName} ${view.capabilities.agentVersion ?? ""}`.trim()
              : "未连接/未声明",
          ),
        ],
        [tableCell("工作区"), tableCell({ type: "code", text: shortWs })],
        [tableCell("当前模型"), tableCell({ type: "bold", text: view.meta.modelLabel })],
        [tableCell("思考等级"), tableCell(view.meta.thinkingLabel)],
        [tableCell("运行模式"), tableCell(view.meta.modeLabel)],
        [tableCell("审批策略"), tableCell(formatApprovalModeBadge(view.record.approvalMode))],
        [
          tableCell("思考 / 工具显示"),
          tableCell(`${view.record.showThinking ? "显示思考详情" : "仅状态"} · ${view.record.showTools ? "显示工具详情" : "仅状态"}`),
        ],
        ...(ctxText ? [[tableCell("上下文窗口"), tableCell(ctxText)]] : []),
        [tableCell("配额"), tableCell(quotaText)],
        [
          tableCell("ACP 会话 ID"),
          tableCell({ type: "code", text: view.record.acpSessionId ?? "尚未建立（首条消息自动创建）" }),
        ],
      ],
    },
    {
      type: "footer",
      text: `Topic #${view.record.threadId} · Resume=${view.capabilities.supportsResume ? "✓" : "✗"} · Load=${view.capabilities.supportsLoad ? "✓" : "✗"} · Image=${view.capabilities.supportsImages ? "✓" : "✗"}`,
    },
  ];

  const fallbackPlain = [
    `${view.runtimeName} · 会话面板`,
    `会话名称: ${sessionNameText}`,
    `状态: ${statusBadge}`,
    `工作区: ${shortWs}`,
    `模型: ${view.meta.modelLabel} | 思考: ${view.meta.thinkingLabel} | 模式: ${view.meta.modeLabel}`,
    `审批: ${formatApprovalModeBadge(view.record.approvalMode)}`,
    ...(ctxText ? [`上下文: ${ctxText}`] : []),
    `配额: ${quotaText}`,
    `ACP Session: ${view.record.acpSessionId ?? "未创建"}`,
  ].join("\n");

  const fallbackHtml = [
    `<b>${escapeBasicHtml(view.runtimeName)} · 会话面板</b>`,
    `• 会话: ${escapeBasicHtml(sessionNameText)}`,
    `• 状态: ${escapeBasicHtml(statusBadge)}`,
    `• 工作区: <code>${escapeBasicHtml(shortWs)}</code>`,
    `• 模型: <b>${escapeBasicHtml(view.meta.modelLabel)}</b> | 思考: ${escapeBasicHtml(view.meta.thinkingLabel)}`,
    `• 审批: ${escapeBasicHtml(formatApprovalModeBadge(view.record.approvalMode))}`,
    `• 配额: ${escapeBasicHtml(quotaText)}`,
  ].join("\n");

  return {
    richMessage: { blocks },
    fallbackHtml,
    fallbackPlain,
  };
}

export function buildQuotaRichMessage(
  runtimeName: string,
  quota: QuotaInfoDto | AcpAgentQuota | null,
  quotaSupported: boolean,
): {
  richMessage: InputRichMessage<never>;
  fallbackHtml: string;
  fallbackPlain: string;
} {
  if (!quota) {
    const msg = quotaSupported
      ? `${runtimeName} 暂未获取到配额数据（可能需先发送一轮对话，或本地 IDE/CLI 未登录）。`
      : `${runtimeName} 的 ACP 适配器当前未声明配额探针支持。`;
    return {
      richMessage: {
        blocks: [
          { type: "heading", size: 3, text: `📊 ${runtimeName} 配额信息` },
          { type: "paragraph", text: msg },
        ],
      },
      fallbackHtml: `<b>📊 ${escapeBasicHtml(runtimeName)} 配额信息</b>\n${escapeBasicHtml(msg)}`,
      fallbackPlain: msg,
    };
  }

  const rows: RichBlockTableCell[][] = [[tableCell("窗口", true), tableCell("剩余 / 详情", true)]];
  if (quota.account?.plan || quota.account?.email) {
    rows.push([
      tableCell("账号"),
      tableCell([quota.account.plan, quota.account.email].filter(Boolean).join(" · ")),
    ]);
  }
  if (quota.primaryWindow) {
    const reset = quota.primaryWindow.resetsAt
      ? formatQuotaResetTime(quota.primaryWindow.resetsAt)
      : "";
    rows.push([
      tableCell(formatQuotaWindowTitle(quota.primaryWindow)),
      tableCell(`${quota.primaryWindow.percentLeft}% 剩余${reset ? ` · ${reset}` : ""}`),
    ]);
  }
  if (quota.secondaryWindow) {
    const reset = quota.secondaryWindow.resetsAt
      ? formatQuotaResetTime(quota.secondaryWindow.resetsAt)
      : "";
    rows.push([
      tableCell(formatQuotaWindowTitle(quota.secondaryWindow)),
      tableCell(`${quota.secondaryWindow.percentLeft}% 剩余${reset ? ` · ${reset}` : ""}`),
    ]);
  }
  for (const w of quota.extraWindows ?? []) {
    const reset = w.resetsAt ? formatQuotaResetTime(w.resetsAt) : "";
    rows.push([
      tableCell(formatQuotaWindowTitle(w)),
      tableCell(`${w.percentLeft}% 剩余${reset ? ` · ${reset}` : ""}`),
    ]);
  }
  if (quota.credits) {
    rows.push([
      tableCell("积分 / 余额"),
      tableCell(
        quota.credits.unlimited
          ? "无限 (unlimited)"
          : `${quota.credits.balance ?? "—"} ${quota.credits.currency ?? ""}`.trim(),
      ),
    ]);
  }
  if (quota.message) {
    rows.push([tableCell("提示"), tableCell(quota.message)]);
  }

  const plainLines = rows.slice(1).map((r) => `${String(r[0].text)}: ${String(r[1].text)}`);
  return {
    richMessage: {
      blocks: [
        { type: "heading", size: 3, text: `📊 ${runtimeName} 配额与速率限制` },
        { type: "table", is_bordered: true, is_compact: true, cells: rows },
        {
          type: "footer",
          text: `状态: ${formatQuotaStatusLabel(quota.status)} · 更新于 ${new Date(quota.updatedAt).toLocaleTimeString()}`,
        },
      ],
    },
    fallbackHtml: `<b>📊 ${escapeBasicHtml(runtimeName)} 配额</b>\n${plainLines.map(escapeBasicHtml).join("\n")}`,
    fallbackPlain: `📊 ${runtimeName} 配额\n${plainLines.join("\n")}`,
  };
}
