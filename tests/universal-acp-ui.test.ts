import { describe, expect, test } from "bun:test";
import { AppEventBus } from "../src/application/event-bus";
import { PermissionCoordinator } from "../src/application/permission-coordinator";
import { PermissionService } from "../src/application/permission-service";
import { TurnStreamCoordinator } from "../src/application/turn-stream-coordinator";
import type { SessionRuntimeSnapshot } from "../src/domain/models";
import type { LiveStreamDeltaDto, TurnRecordDto } from "../src/shared/contracts";
import { openBotDatabase } from "../src/storage/db";
import { BotRepository } from "../src/storage/repository";
import {
  extractPendingQuestion,
  extractProposedPlan,
  extractTurnPlan,
} from "../webapp/src/lib/pending-question";

function makeTurn(overrides: Partial<TurnRecordDto> = {}): TurnRecordDto {
  return {
    id: "turn-1",
    sessionId: "sess-1",
    userPrompt: "help",
    answerMarkdown: "",
    thoughtText: "",
    toolsJson: "[]",
    planJson: "[]",
    modelLabel: "test",
    thinkingLabel: "—",
    modeLabel: "Default",
    phase: "done",
    elapsedSec: 2,
    errorMessage: null,
    createdAt: Date.now(),
    ...overrides,
  };
}

describe("Universal cross-agent ACP UI upgrades", () => {
  test("extractPendingQuestion parses multi-question markdown prompts & persisted plans", () => {
    const turn = makeTurn({
      toolsJson: JSON.stringify([
        { id: "tc-1", title: "Run ask_question", kind: "other", status: "pending" },
        {
          id: "plan:proposed",
          title: "提议执行计划",
          kind: "plan_proposed",
          status: "completed",
          detail: "1. 更新协议\n2. 升级组件",
        },
      ]),
      planJson: JSON.stringify([
        { content: "更新后端 DTO", status: "completed" },
        { content: "升级前端卡片", status: "in_progress" },
      ]),
      answerMarkdown: [
        "问题 1：选择部署目标环境？（可多选）",
        "- [1] (Recommended) 本地开发机",
        "- [2] 香港 R1 生产机",
        "",
        "问题 2：是否立即重启 worker？",
        "- [1] 立即重启",
        "- [2] 稍后手动重启",
      ].join("\n"),
    });

    const parsed = extractPendingQuestion(turn);
    expect(parsed).not.toBeNull();
    expect(parsed?.questions).toHaveLength(2);
    expect(parsed?.questions[0]?.isMultiSelect).toBe(true);
    expect(parsed?.questions[0]?.options[0]?.recommended).toBe(true);
    expect(parsed?.questions[1]?.isMultiSelect).toBe(false);
    expect(parsed?.questions[1]?.options).toHaveLength(2);

    const plan = extractTurnPlan(turn);
    expect(plan).toHaveLength(2);
    expect(plan[0]?.status).toBe("completed");
    expect(plan[1]?.content).toBe("升级前端卡片");

    expect(extractProposedPlan(turn)).toBe("1. 更新协议\n2. 升级组件");
  });

  test("PermissionCoordinator handles native multi-question answers (Claude & Codex shapes)", async () => {
    const db = openBotDatabase(":memory:");
    const repo = new BotRepository(db);
    const bus = new AppEventBus();
    const coordinator = new PermissionCoordinator({ repo, eventBus: bus });
    const service = new PermissionService({ repo, bridge: coordinator });

    const session = repo.createSessionRecord({
      chatId: 100,
      ownerUserId: 100,
      threadId: 1,
      runtimeId: "codex-native",
      workspaceRoot: process.cwd(),
      title: "q-test",
    });

    const ac = new AbortController();
    const pendingPromise = coordinator.promptUser({
      sessionId: session.id,
      toolCall: { id: "interaction_1", title: "Choose stack", kind: "other" },
      requestKind: "question",
      nonAutoApprovable: true,
      params: {
        options: [{ optionId: "Bun", name: "Bun" }],
        toolCall: {
          name: "AskUserQuestion",
          rawInput: {
            questions: [
              {
                id: "q_runtime",
                header: "运行时",
                question: "优先使用哪个运行时？",
                options: [
                  { label: "Bun", description: "快速内置 SQLite" },
                  { label: "Node", description: "经典生态" },
                ],
              },
              {
                header: "部署",
                question: "需要同步哪些节点？",
                multiSelect: true,
                options: [{ label: "agent" }, { label: "r1-1" }],
              },
            ],
          },
        },
      },
      signal: ac.signal,
    });

    const pending = service.listPendingForSession(session.id, session.ownerPrincipalId);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.requestKind).toBe("question");
    expect(pending[0]?.questions).toHaveLength(2);
    expect(pending[0]?.questions?.[0]?.id).toBe("q_runtime");
    expect(pending[0]?.questions?.[1]?.id).toBe("需要同步哪些节点？");
    expect(pending[0]?.questions?.[1]?.multiSelect).toBe(true);

    const resolved = service.respondToPermission(
      session.id,
      pending[0]!.token,
      {
        answers: {
          q_runtime: ["Bun"],
          "需要同步哪些节点？": ["agent", "自定义节点"],
        },
      },
      session.ownerPrincipalId,
    );
    expect(resolved.ok).toBe(true);

    const outcome = await pendingPromise;
    expect(outcome).toEqual({
      outcome: "selected",
      optionId: "Bun",
      answers: {
        q_runtime: ["Bun"],
        "需要同步哪些节点？": ["agent", "自定义节点"],
      },
    });
  });

  test("PermissionCoordinator parses elicitation form schema, validates required fields, and resolves formContent", async () => {
    const db = openBotDatabase(":memory:");
    const repo = new BotRepository(db);
    const coordinator = new PermissionCoordinator({ repo });
    const service = new PermissionService({ repo, bridge: coordinator });

    const session = repo.createSessionRecord({
      chatId: 101,
      ownerUserId: 101,
      threadId: 2,
      runtimeId: "claude",
      workspaceRoot: process.cwd(),
      title: "elicit-form-test",
    });

    const ac = new AbortController();
    const pendingPromise = coordinator.promptUser({
      sessionId: session.id,
      toolCall: { id: "elicit:1", title: "表单信息确认", kind: "elicitation_form" },
      requestKind: "elicitation",
      nonAutoApprovable: true,
      params: {
        options: [
          { optionId: "accept", name: "✅ 提交表单" },
          { optionId: "decline", name: "🚫 拒绝" },
        ],
        elicitation: {
          mode: "form",
          message: "请补充 OTel 上报配置",
          requestedSchema: {
            type: "object",
            required: ["endpoint"],
            properties: {
              endpoint: { type: "string", title: "OTLP Endpoint" },
              sampleRate: { type: "number", title: "采样率", default: 1 },
              enableLogs: { type: "boolean", title: "开启日志", default: true },
              env: { type: "string", title: "环境", enum: ["staging", "prod"] },
            },
          },
        },
      },
      signal: ac.signal,
    });

    const pending = service.listPendingForSession(session.id, session.ownerPrincipalId);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.elicitation?.mode).toBe("form");
    expect(pending[0]?.elicitation?.fields).toHaveLength(4);
    expect(pending[0]?.preview).toBeUndefined();

    // Missing required field fails validation with 400
    const badRes = service.respondToPermission(
      session.id,
      pending[0]!.token,
      { optionId: "accept", formContent: { sampleRate: 0.5 } },
      session.ownerPrincipalId,
    );
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) {
      expect(badRes.status).toBe(400);
      expect(badRes.error).toContain("OTLP Endpoint");
    }

    // Valid submission resolves structured formContent
    const okRes = service.respondToPermission(
      session.id,
      pending[0]!.token,
      {
        optionId: "accept",
        formContent: {
          endpoint: "https://otel.internal:4318",
          sampleRate: 0.5,
          enableLogs: true,
          env: "prod",
        },
      },
      session.ownerPrincipalId,
    );
    expect(okRes.ok).toBe(true);

    const outcome = await pendingPromise;
    expect(outcome).toEqual({
      outcome: "selected",
      optionId: "accept",
      formContent: {
        endpoint: "https://otel.internal:4318",
        sampleRate: 0.5,
        enableLogs: true,
        env: "prod",
      },
    });
  });

  test("TurnStreamCoordinator emits liveNotice, proposedPlan, and subagentMeta", async () => {
    const db = openBotDatabase(":memory:");
    const repo = new BotRepository(db);
    const session = repo.createSessionRecord({
      chatId: 102,
      ownerUserId: 102,
      threadId: 3,
      runtimeId: "codex-native",
      workspaceRoot: process.cwd(),
      title: "stream-meta",
    });

    const view = {
      record: session,
      runtimeName: "ChatGPT (Codex)",
      connectionStatus: "connected",
      isTurnRunning: true,
      capabilities: {
        supportsResume: true,
        supportsLoad: true,
        supportsImages: true,
        supportsCodeMode: true,
        supportsModelSwitch: true,
        supportsThinkingSwitch: true,
        supportsModeSwitch: true,
        supportsQuota: true,
      },
      configOptions: [],
      meta: {
        otherOptions: [],
        modelLabel: "gpt-5.4",
        thinkingLabel: "High",
        modeLabel: "Plan",
      },
      availableCommands: [],
      quota: null,
      contextUsage: null,
      lastActivityAt: Date.now(),
    } as SessionRuntimeSnapshot;

    const deltas: LiveStreamDeltaDto[] = [];
    const coord = new TurnStreamCoordinator({
      view,
      userPrompt: "plan this upgrade",
      repo,
      persistWithinMs: 0,
      thinkingTickMs: 0,
      onLiveDelta: (d) => deltas.push(d),
    });

    coord.start();
    const futureReset = Date.now() + 45_000;
    coord.onEvent({
      type: "notice",
      sessionId: session.id,
      text: "Rate limited, retrying shortly",
      level: "rate_limit",
      resetsAt: futureReset,
    });
    coord.onEvent({
      type: "subagent_update",
      sessionId: session.id,
      agentId: "researcher-1",
      label: "Codebase Audit",
      state: "running",
      childActivity: "Scanning src/acp",
      tokens: 1840,
    });
    coord.onEvent({
      type: "plan_proposed",
      sessionId: session.id,
      text: "1. Add multi-question DTO\n2. Render form elicitation",
    });

    const latest = deltas[deltas.length - 1]!;
    expect(latest.liveNotice).toEqual({
      text: "Rate limited, retrying shortly",
      level: "rate_limit",
      resetsAt: futureReset,
    });
    expect(latest.proposedPlan).toBe("1. Add multi-question DTO\n2. Render form elicitation");
    const subTool = latest.tools?.find((t) => t.id === "subagent:researcher-1");
    expect(subTool?.subagentMeta).toEqual({
      agentId: "researcher-1",
      state: "running",
      childActivity: "Scanning src/acp",
      tokens: 1840,
    });

    const saved = await coord.finish({ ok: true });
    expect(saved).not.toBeNull();
    expect(extractProposedPlan(saved!)).toBe(
      "1. Add multi-question DTO\n2. Render form elicitation",
    );
  });
});
