import { describe, expect, test } from "bun:test";
import {
  classifyInterimNarrationIndices,
  formatChainOfThoughtSummary,
  isBriefInterimNarrationText,
  isLikelyMidTurnProgressNote,
  summarizeChainOfThoughtGroup,
} from "../webapp/src/lib/assistant-parts";
import {
  isTransientUploadError,
  planImageCompression,
} from "../webapp/src/lib/image-compression";

describe("assistant-parts interim classification & chain-of-thought summary", () => {
  test("classifies brief plain pre-tool narrations as interim while protecting substantive answers before trailing tools", () => {
    const parts = [
      { type: "tool-call" },
      { type: "reasoning", text: "planning" },
      {
        type: "text",
        text: "已完成通用 Select 的限高、宽度防截断与细滚动条优化。接下来实现 ModelPicker 并接入面板。",
      },
      { type: "tool-call" },
      {
        type: "text",
        text: [
          "### 验证与当前状态",
          "- bun run typecheck / bun run web:typecheck：0 错误",
          "- bun test：全量通过",
          "",
          "体验满意的话，告诉我一声我再帮你提交推送并部署到 R1。",
        ].join("\n"),
      },
      { type: "tool-call" }, // e.g. trailing update_steps
      { type: "text", text: "本机直接刷新 Mini App 即可试用新版模型选择器。" },
    ];

    const interim = classifyInterimNarrationIndices(parts);
    // Index 2 is a brief plain progress note before tools -> interim
    expect(interim.has(2)).toBe(true);
    // Index 4 is a structured substantive summary followed by update_steps -> MUST stay primary answer
    expect(interim.has(4)).toBe(false);
    // Index 6 is the final text -> primary answer
    expect(interim.has(6)).toBe(false);

    expect(isBriefInterimNarrationText("我先看一下 Pi 上游的定位，再结合源码判断。")).toBe(true);
    expect(isBriefInterimNarrationText("```ts\nconst a = 1;\n```")).toBe(false);
    expect(isBriefInterimNarrationText("a".repeat(250))).toBe(false);
  });

  test("summarizes multi-step execution traces vs single-block chains accurately", () => {
    const multiParts = [
      { type: "tool-call" },
      { type: "tool-call" },
      { type: "reasoning", text: "step 1" },
      { type: "text", text: "继续处理下一项。" },
      { type: "tool-call" },
      { type: "text", text: "### 最终结论\n\n全部搞定。" },
    ];
    const multiStats = summarizeChainOfThoughtGroup(multiParts, [0, 1, 2, 3, 4]);
    expect(multiStats.toolCount).toBe(3);
    expect(multiStats.reasoningCount).toBe(1);
    expect(multiStats.narrationCount).toBe(1);
    expect(multiStats.distinctSubBlocks).toBe(4);
    expect(multiStats.hasSubstantiveAfter).toBe(true);
    expect(formatChainOfThoughtSummary(multiStats, false)).toBe(
      "已完成执行过程 · 1 段思考 · 3 项工具",
    );
    expect(formatChainOfThoughtSummary(multiStats, true)).toBe(
      "正在执行过程 · 1 段思考 · 3 项工具…",
    );

    // Single tool-call block stays distinctSubBlocks=1 (avoids redundant double collapsible)
    const singleToolStats = summarizeChainOfThoughtGroup(
      [{ type: "tool-call" }, { type: "tool-call" }, { type: "text", text: "完成" }],
      [0, 1],
    );
    expect(singleToolStats.distinctSubBlocks).toBe(1);
  });

  test("treats trailing mid-turn progress notes as interim while running and avoids premature completed CoT label", () => {
    const progressText =
      "已完成 domain/ 与 ports/ 中的 RuntimeDialectCapability 和标准事件契约定义，接下来在应用层（PermissionCoordinator、ClientSessions、ClientSessionEvents）及 Sidecar 权限转发中接入方言 Hook。";
    expect(isLikelyMidTurnProgressNote(progressText)).toBe(true);
    expect(isLikelyMidTurnProgressNote("### 最终结论\n\n接下来你可以直接刷新页面。")).toBe(false);

    const parts = [
      { type: "reasoning", text: "step 1" },
      { type: "tool-call" },
      { type: "text", text: progressText },
    ];

    const whileRunning = classifyInterimNarrationIndices(parts, { isMessageRunning: true });
    expect(whileRunning.has(2)).toBe(true);

    const runningStats = summarizeChainOfThoughtGroup(parts, [0, 1], { isMessageRunning: true });
    expect(runningStats.hasSubstantiveAfter).toBe(false);
    expect(formatChainOfThoughtSummary(runningStats, false, true)).toBe(
      "执行过程 · 1 段思考 · 1 项工具（本轮生成中…）",
    );

    // Once the turn actually completes, the trailing text is no longer hidden as interim
    const afterFinish = classifyInterimNarrationIndices(parts, { isMessageRunning: false });
    expect(afterFinish.has(2)).toBe(false);
    const finishedStats = summarizeChainOfThoughtGroup(parts, [0, 1], { isMessageRunning: false });
    expect(finishedStats.hasSubstantiveAfter).toBe(true);
    expect(formatChainOfThoughtSummary(finishedStats, false, false)).toBe(
      "已完成执行过程 · 1 段思考 · 1 项工具",
    );
  });
});

describe("image-compression planning & transient upload retry detection", () => {
  test("compresses normal mobile screenshots while skipping tall rolling screenshots to prevent GPU canvas blanking", () => {
    // Typical 320 KB phone screenshot -> compress to maxDim 1600
    const normal = planImageCompression({ width: 1080, height: 2400, sizeBytes: 320 * 1024 });
    expect(normal.shouldCompress).toBe(true);
    expect(normal.width).toBe(720);
    expect(normal.height).toBe(1600);

    // Tall rolling screenshot (1080x7500, aspect ratio 6.94) -> skip canvas compression
    const rolling = planImageCompression({ width: 1080, height: 7500, sizeBytes: 900 * 1024 });
    expect(rolling.shouldCompress).toBe(false);
    expect(rolling.reason).toBe("skip_extreme_aspect_or_size");

    // Compact small image -> skip compression
    const compact = planImageCompression({ width: 800, height: 600, sizeBytes: 90 * 1024 });
    expect(compact.shouldCompress).toBe(false);
    expect(compact.reason).toBe("already_compact");
  });

  test("identifies retryable transient HTTP 502/503/504 and network errors", () => {
    expect(isTransientUploadError(new Error("上传失败 (HTTP 502)"))).toBe(true);
    expect(isTransientUploadError(new Error("上传失败 (HTTP 504)"))).toBe(true);
    expect(isTransientUploadError(new Error("网络异常，附件上传失败"))).toBe(true);
    expect(isTransientUploadError(new Error("上传超时，请检查网络后重试"))).toBe(true);
    expect(isTransientUploadError(new Error("上传失败 (HTTP 413)"))).toBe(false);
    expect(isTransientUploadError(new Error("上传失败 (HTTP 400)"))).toBe(false);
  });
});
