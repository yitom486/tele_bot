import { describe, expect, test } from "bun:test";
import type { SessionRuntimeView } from "../src/acp/session-manager";
import {
  buildDraftRichMessage,
  buildFinalRichMessages,
  buildStatusRichMessage,
  sanitizeRichMarkdown,
  type RichTurnSnapshot,
} from "../src/telegram/rich-renderer";
import { TELEGRAM_RICH_MAX_CHARS } from "../src/telegram/bot-api-10";
import { formatTopicTitle } from "../src/telegram/status-card";
import { buildUnifiedModelAndConfigPanel, ShortTokenRegistry } from "../src/telegram/commands/pickers";

function makeSnapshot(overrides: Partial<RichTurnSnapshot> = {}): RichTurnSnapshot {
  return {
    runtimeId: "antigravity-cli",
    runtimeName: "Antigravity",
    modelLabel: "Gemini Pro",
    thinkingLabel: "High",
    modeLabel: "Code",
    approvalMode: "auto_all",
    phase: "done",
    elapsedSec: 12,
    thoughtText: "Checking project layout...",
    answerMarkdown: "# Result\n\n| Key | Val |\n|---|---|\n| Ok | Yes |",
    tools: [{ id: "t1", title: "read_file", kind: "read", status: "completed", approvalNote: "⚡ 自动放行" }],
    plan: [{ content: "Inspect codebase", status: "completed" }],
    showThinking: true,
    showTools: true,
    ...overrides,
  };
}

describe("Telegram Rich Renderer", () => {
  test("sanitizes unknown HTML tags and local file links outside code fences while keeping code and web links intact", () => {
    const input = [
      "Use <MyWidget /> here and see [README](/home/user/README.md) or [local](./a.ts) or [doc](file:///tmp/a.md).",
      "Also [README.md](file:///home/tty123/projects/acp-client/README.md), [`src/index.ts`](file:///home/tty123/projects/acp-client/src/index.ts#L10-L25), and [architecture-boundaries.test.ts](file:///home/tty123/projects/acp-client/src/architecture-boundaries.test.ts#L21-L217).",
      "Keep [Web](https://example.com) and ![Img](https://example.com/a.png).",
      "```tsx",
      "return <MyWidget />; // [Keep](/home/user/raw.ts)",
      "```",
      "And <details open><summary>S</summary>ok</details>",
    ].join("\n");
    const out = sanitizeRichMarkdown(input, true, "/home/tty123/projects/acp-client");
    expect(out).toContain("&lt;MyWidget /&gt;");
    expect(out).toContain("README (`README.md`)");
    expect(out).toContain("local (`./a.ts`)");
    expect(out).toContain("doc (`a.md`)");
    expect(out).toContain("`README.md`");
    expect(out).toContain("`src/index.ts:10-25`");
    expect(out).toContain("`src/architecture-boundaries.test.ts:21-217`");
    expect(out).not.toContain("file:///");
    expect(out).not.toContain("/home/tty123");
    expect(out).toContain("[Web](https://example.com)");
    expect(out).toContain("![Img](https://example.com/a.png)");
    expect(out).toContain("return <MyWidget />; // [Keep](/home/user/raw.ts)");
    expect(out).toContain("<details open>");
  });

  test("builds streaming draft with collapsed <details> when enabled, omits 0s label and stops footer jitter during answer streaming", () => {
    const initialZero = buildDraftRichMessage(
      makeSnapshot({ phase: "thinking", answerMarkdown: "", elapsedSec: 0, showThinking: false, showTools: false }),
    );
    expect(initialZero.richMessage.markdown).toContain("<tg-thinking>💭 思考中…</tg-thinking>");
    expect(initialZero.richMessage.markdown).not.toContain("(0s)");

    const detailed = buildDraftRichMessage(
      makeSnapshot({ phase: "thinking", answerMarkdown: "", elapsedSec: 15, showThinking: true, showTools: true }),
    );
    expect(detailed.richMessage.markdown).toContain("<tg-thinking>");
    expect(detailed.richMessage.markdown).toContain("(15s)");
    expect(detailed.richMessage.markdown).toContain("<footer>");
    expect(detailed.richMessage.markdown).toContain("thinking: High");
    expect(detailed.richMessage.markdown).toContain("<details><summary>💭 思考过程");
    expect(detailed.richMessage.markdown).not.toContain("<details open>");

    // During active answer streaming, omit ticking <footer> to minimize draft reflow
    const answeringDraft = buildDraftRichMessage(
      makeSnapshot({ phase: "answering", answerMarkdown: "Hello stream", elapsedSec: 4, showThinking: false, showTools: false }),
    );
    expect(answeringDraft.richMessage.markdown).toContain("Hello stream");
    expect(answeringDraft.richMessage.markdown).not.toContain("<footer>");

    // Status-only default (showThinking=false, showTools=false): no raw thought or tool details leaked
    const statusOnlyDraft = buildDraftRichMessage(
      makeSnapshot({
        phase: "tooling",
        answerMarkdown: "",
        elapsedSec: 20,
        showThinking: false,
        showTools: false,
        thoughtText: "SECRET_THOUGHT_DETAIL",
        tools: [{ id: "t1", title: "secret_tool_name", kind: "execute", status: "in_progress" }],
        plan: [{ content: "secret plan step", status: "pending" }],
      }),
    );
    expect(statusOnlyDraft.richMessage.markdown).toContain("<tg-thinking>🛠️ 已调用 1 项 · 1 项执行中 · 并发峰值 1 (20s)</tg-thinking>");
    expect(statusOnlyDraft.richMessage.markdown).not.toContain("SECRET_THOUGHT_DETAIL");
    expect(statusOnlyDraft.richMessage.markdown).not.toContain("secret_tool_name");
    expect(statusOnlyDraft.richMessage.markdown).not.toContain("<details>");

    const statusOnlyFinal = buildFinalRichMessages(
      makeSnapshot({
        showThinking: false,
        showTools: false,
        thoughtText: "SECRET_THOUGHT_DETAIL",
        tools: [{ id: "t1", title: "secret_tool_name", kind: "read", status: "completed" }],
        plan: [{ content: "secret plan step", status: "completed" }],
        answerMarkdown: "Clean final body.",
      }),
    );
    expect(statusOnlyFinal.messages[0].markdown).toContain("Clean final body.");
    expect(statusOnlyFinal.messages[0].markdown).not.toContain("<details>");
    expect(statusOnlyFinal.messages[0].markdown).not.toContain("SECRET_THOUGHT_DETAIL");
    expect(statusOnlyFinal.messages[0].markdown).not.toContain("secret_tool_name");
    expect(statusOnlyFinal.messages[0].markdown).toContain("🛠️ 1");
  });

  test("normalizes LaTeX delimiters, injects anchor TOC for long docs, and adds web_app button row", () => {
    const md = "Inline \\(x^2 + 1\\) and block:\n\\[\nE = mc^2\n\\]\n`keep \\(raw\\) in code`";
    const sanitized = sanitizeRichMarkdown(md, true);
    expect(sanitized).toContain("$x^2 + 1$");
    expect(sanitized).toContain("$$\nE = mc^2\n$$");
    expect(sanitized).toContain("`keep \\(raw\\) in code`");

    const longBody = [
      "## Section One",
      "A".repeat(1000),
      "## Section Two",
      "B".repeat(1000),
      "### Sub Section",
      "C".repeat(800),
    ].join("\n\n");

    const built = buildFinalRichMessages(
      makeSnapshot({ showThinking: false, showTools: false, answerMarkdown: longBody }),
      { webAppTurnUrl: "https://agent.example.com/?turn=t1&session=s1" },
    );
    expect(built.messages[0].markdown).toContain("📑 目录跳转 (3 节)");
    expect(built.messages[0].markdown).toContain('<a name="sec-1"></a>');
    const lastMd = built.messages[built.messages.length - 1].markdown ?? "";
    expect(lastMd).toContain('<tg-button type="web_app" style="primary" url="https://agent.example.com/?turn=t1&amp;session=s1">');
  });

  test("splits huge outputs cleanly under 32,768 chars and extracts attachments for >60k chars", () => {
    const huge = "line\n".repeat(15_000); // ~75,000 chars
    const built = buildFinalRichMessages(makeSnapshot({ answerMarkdown: huge }));
    expect(built.attachments.length).toBe(1);
    expect(built.attachments[0].filename).toBe("full-response.md");
    for (const msg of built.messages) {
      expect(Buffer.byteLength(msg.markdown ?? "", "utf8")).toBeLessThanOrEqual(TELEGRAM_RICH_MAX_CHARS);
    }
  });

  test("splits medium long markdown across multiple messages under limit", () => {
    const medium = Array.from({ length: 900 }, (_, i) => `Paragraph ${i}: ` + "x".repeat(35)).join("\n\n");
    const built = buildFinalRichMessages(makeSnapshot({ answerMarkdown: medium }));
    expect(built.messages.length).toBeGreaterThan(1);
    for (const msg of built.messages) {
      expect(Buffer.byteLength(msg.markdown ?? "", "utf8")).toBeLessThanOrEqual(TELEGRAM_RICH_MAX_CHARS);
    }
  });

  test("formats Topic titles with session name first and renders unified model/thinking panel", () => {
    const tokens = new ShortTokenRegistry();
    const baseView: SessionRuntimeView = {
      record: {
        id: "sess-ui-1",
        channel: "telegram",
        externalChatId: "1",
        externalThreadId: "100",
        ownerPrincipalId: "telegram:1",
        channelMetaJson: null,
        chatId: 1,
        ownerUserId: 1,
        threadId: 100,
        runtimeId: "antigravity-cli",
        workspaceRoot: "/home/user/projects/demo-project",
        acpSessionId: "acp-1",
        title: "init",
        approvalMode: "auto_all",
        codeMode: "off",
        showThinking: true,
        showTools: true,
        configSnapshotJson: null,
        capabilitiesJson: null,
        statusMessageId: 1,
        widgetMessageId: null,
        archived: false,
        customTitle: "调试数据库",
        agentTitle: "Agent Name",
        titleLocked: true,
        createdAt: 0,
        updatedAt: 0,
      },
      runtimeName: "Antigravity",
      connectionStatus: "connected",
      isTurnRunning: false,
      capabilities: {
        runtimeId: "antigravity-cli",
        protocolVersion: 1,
        supportsResume: true,
        supportsLoad: true,
        supportsImages: true,
        supportsAudio: false,
        supportsEmbeddedContext: true,
        supportsCodeMode: false,
        supportsConfigOptions: true,
        supportsModelSwitch: true,
        supportsThinkingSwitch: true,
        supportsModeSwitch: true,
        supportsSlashCommands: true,
        supportsQuota: true,
        authMethods: [],
      },
      configOptions: [],
      meta: {
        modelOption: {
          configId: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "gemini-4-neon",
          options: [
            { value: "gemini-4-neon", name: "Gemini 4 Neon" },
            { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
          ],
        },
        thinkingOption: {
          configId: "thought_level",
          name: "Thinking Level",
          category: "thought_level",
          type: "select",
          currentValue: "high",
          options: [
            { value: "low", name: "Low" },
            { value: "high", name: "High" },
            { value: "xhigh", name: "Extra" },
          ],
        },
        modeOption: {
          configId: "mode",
          name: "Mode",
          category: "mode",
          type: "select",
          currentValue: "default",
          options: [{ value: "default", name: "Default" }],
        },
        otherOptions: [],
        modelLabel: "Gemini 4 Neon",
        thinkingLabel: "High",
        modeLabel: "Default",
      },
      availableCommands: [],
      quota: null,
      contextUsage: { used: 25000, size: 1000000 },
      resourceReport: null,
      lastActivityAt: 0,
    };

    expect(formatTopicTitle(baseView)).toBe("调试数据库 · Antigravity (demo-project)");
    const status = buildStatusRichMessage(baseView);
    expect(status.fallbackPlain).toContain("调试数据库");
    expect(status.fallbackPlain).toContain("25.0k / 1.0M (3%)");

    const panel = buildUnifiedModelAndConfigPanel(baseView, tokens);
    expect(panel.markdown).toContain("Gemini 4 Neon");
    const buttonTexts = panel.keyboard.inline_keyboard.flat().map((b) => b.text);
    expect(buttonTexts).toContain("💭 Low");
    expect(buttonTexts).toContain("✅ High");
    expect(buttonTexts).toContain("💭 Extra");

    // Orchestrator mode without thinkingOption shows clear server-fixed explanation
    const orchView: SessionRuntimeView = {
      ...baseView,
      meta: {
        ...baseView.meta,
        modelOption: {
          ...baseView.meta.modelOption!,
          currentValue: "gemini-pro-orchestrator-neon",
        },
        thinkingOption: undefined,
        modelLabel: "Orchestrator (Neon)",
        thinkingLabel: "—",
      },
    };
    const orchPanel = buildUnifiedModelAndConfigPanel(orchView, tokens);
    expect(orchPanel.markdown).toContain("Orchestrator");
    expect(orchPanel.markdown).toContain("服务端固定");
  });
});

test("draft, plain fallback and final messages replace output citations before truncation", () => {
  const tag = ':codex-file-citation{path="/home/user/work/out/report.pdf" purpose="output"}';
  const snapshot = makeSnapshot({ answerMarkdown: "结果 " + tag });
  const draft = buildDraftRichMessage(snapshot);
  const final = buildFinalRichMessages(snapshot);
  for (const text of [draft.richMessage.markdown, draft.plainFallback, final.messages[0].markdown,
    final.fallbackHtmls[0], final.fallbackPlains[0]]) {
    expect(text).not.toContain("codex-file-citation");
    expect(text).not.toContain("/home/");
    expect(text).toContain("report.pdf");
  }
  expect(final.attachments).toHaveLength(0);
  for (const length of [3_800, 22_000]) {
    const long = buildDraftRichMessage({ ...snapshot, answerMarkdown: tag + "x".repeat(length - 39) });
    expect(long.plainFallback).not.toContain("/work/");
    expect(long.richMessage.markdown).not.toContain("/work/");
  }
  const huge = buildFinalRichMessages({ ...snapshot, answerMarkdown: "x".repeat(61_000) + tag });
  expect(huge.attachments[0].content.toString()).not.toContain("/home/");
});
