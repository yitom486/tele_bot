import { describe, expect, test } from "bun:test";
import { normalizeSessionUpdate } from "../src/acp/event-normalizer";
import { extractOpsCardFromPayload, summarizeOpsCardText } from "../src/shared/ops-card";
import { analyzePermissionOpsRisk } from "../src/shared/ops-risk";
import { extractPendingQuestion } from "../webapp/src/lib/pending-question";
import type { TurnRecordDto } from "../src/shared/contracts";

describe("analyzePermissionOpsRisk", () => {
  test("flags remote SSH service restart as high risk with host, scope, rollback & confirm guard", () => {
    const risk = analyzePermissionOpsRisk({
      title: "Run remote command",
      kind: "execute",
      rawInput: {
        command: "ssh pse 'systemctl restart sip-gateway-freeswitch-linux'",
      },
    });
    expect(risk).toBeDefined();
    expect(risk?.level).toBe("high");
    expect(risk?.targetHost).toBe("pse");
    expect(risk?.impactScope).toContain("sip-gateway-freeswitch-linux");
    expect(risk?.rollbackHint).toBeTruthy();
    expect(risk?.requiresConfirmTap).toBe(true);
  });

  test("marks read-only remote SSH inspection as medium risk without double-tap lock", () => {
    const risk = analyzePermissionOpsRisk({
      title: "Inspect remote logs",
      kind: "execute",
      rawInput: {
        command: "ssh pingcode 'journalctl -u pingcode -n 50 --no-pager'",
      },
    });
    expect(risk).toBeDefined();
    expect(risk?.level).toBe("medium");
    expect(risk?.targetHost).toBe("pingcode");
    expect(risk?.requiresConfirmTap).toBeUndefined();
  });

  test("flags destructive commands and sensitive config edits as high risk", () => {
    const rmRisk = analyzePermissionOpsRisk({
      title: "Clean directory",
      kind: "execute",
      rawInput: { command: "rm -rf /srv/data" },
    });
    expect(rmRisk?.level).toBe("high");
    expect(rmRisk?.requiresConfirmTap).toBe(true);

    const cfgRisk = analyzePermissionOpsRisk({
      title: "Edit Caddyfile",
      kind: "edit",
      rawInput: { path: "/etc/caddy/Caddyfile" },
    });
    expect(cfgRisk?.level).toBe("high");
    expect(cfgRisk?.requiresConfirmTap).toBe(true);
  });

  test("never flags interactive question prompts as ops risk", () => {
    const risk = analyzePermissionOpsRisk({
      title: "Choose deployment target",
      kind: "other",
      requestKind: "question",
      rawInput: { command: "ssh pse 'systemctl restart foo'" },
    });
    expect(risk).toBeUndefined();
  });

  test("flags kubectl/docker mutations with leading flags (--context / -n / -H) as high risk while keeping read-only inspection medium", () => {
    const k8sMutate = analyzePermissionOpsRisk({
      title: "Restart prod deployment",
      kind: "execute",
      rawInput: { command: "kubectl --context prod-ap-east -n api rollout restart deploy/gateway" },
    });
    expect(k8sMutate?.level).toBe("high");
    expect(k8sMutate?.targetHost).toBe("k8s:prod-ap-east");
    expect(k8sMutate?.requiresConfirmTap).toBe(true);

    const dockerMutate = analyzePermissionOpsRisk({
      title: "Stop remote compose stack",
      kind: "execute",
      rawInput: { command: "docker -H ssh://ops@edge-1 compose down" },
    });
    expect(dockerMutate?.level).toBe("high");
    expect(dockerMutate?.targetHost).toBe("docker:ssh://ops@edge-1");
    expect(dockerMutate?.requiresConfirmTap).toBe(true);

    const dockerReadOnly = analyzePermissionOpsRisk({
      title: "Inspect remote containers",
      kind: "execute",
      rawInput: { command: "docker -H ssh://ops@edge-1 ps" },
    });
    expect(dockerReadOnly?.level).toBe("medium");
    expect(dockerReadOnly?.requiresConfirmTap).toBeUndefined();

    const gitClean = analyzePermissionOpsRisk({
      title: "Purge untracked files",
      kind: "execute",
      rawInput: { command: "git clean -fd" },
    });
    expect(gitClean?.level).toBe("high");
    expect(gitClean?.requiresConfirmTap).toBe(true);
  });
});

describe("OTel OpsCard extraction & normalization", () => {
  test("extracts ops_metrics from MCP structuredContent and clamps point count", () => {
    const points = Array.from({ length: 80 }, (_, i) => ({ t: `01:${String(i).padStart(2, "0")}`, v: i * 1.5 }));
    const card = extractOpsCardFromPayload({
      structuredContent: {
        kind: "ops_metrics",
        title: "API P95 延迟",
        unit: "ms",
        timeRange: "近 1 小时",
        threshold: { value: 100, label: "SLA 100ms", level: "critical" },
        series: [{ name: "p95", points }],
      },
    });
    expect(card?.kind).toBe("ops_metrics");
    if (card?.kind === "ops_metrics") {
      expect(card.series[0].points.length).toBe(60);
      expect(card.threshold?.value).toBe(100);
      expect(summarizeOpsCardText(card)).toContain("API P95 延迟");
    }
  });

  test("normalizes tool_call_update containing ops_health JSON string and provides Telegram text summary", () => {
    const payload = JSON.stringify({
      opsCard: {
        kind: "ops_health",
        title: "PSE 节点健康快照",
        host: "pse",
        services: [
          { name: "freeswitch", status: "active" },
          { name: "caddy-tls", status: "degraded", detail: "cert expires soon" },
        ],
        gauges: [{ label: "CPU", percent: 42.3 }, { label: "Memory", percent: 78 }],
      },
    });
    const ev = normalizeSessionUpdate({
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-ops-1",
        status: "completed",
        rawOutput: { stdout: payload },
      },
    });
    expect(ev?.type).toBe("tool_call_update");
    if (ev?.type === "tool_call_update") {
      expect(ev.opsCard?.kind).toBe("ops_health");
      expect(ev.detail).toContain("PSE 节点健康快照");
      expect(ev.detail).toContain("freeswitch:ok");
      expect(ev.detail).toContain("caddy-tls:warn");
    }
  });

  test("extracts ops_trace and ops_logs cleanly", () => {
    const trace = extractOpsCardFromPayload({
      kind: "ops_trace",
      title: "SIP Invite 慢调用",
      rootService: "sip-gateway",
      totalDurationMs: 420,
      spans: [
        { name: "POST /invite", service: "sip-gateway", startMs: 0, durationMs: 420, status: "ok" },
        { name: "redis.get", service: "cache", startMs: 50, durationMs: 280, status: "error" },
      ],
    });
    expect(trace?.kind).toBe("ops_trace");
    if (trace?.kind === "ops_trace") {
      expect(summarizeOpsCardText(trace)).toContain("1 异常");
    }

    const logs = extractOpsCardFromPayload({
      kind: "ops_logs",
      title: "PingCode 错误日志聚类",
      totalCount: 37,
      clusters: [
        { level: "error", count: 31, fingerprint: "ECONNREFUSED 127.0.0.1:5432" },
        { level: "warn", count: 6, fingerprint: "slow query > 1000ms" },
      ],
    });
    expect(logs?.kind).toBe("ops_logs");
    if (logs?.kind === "ops_logs") {
      expect(summarizeOpsCardText(logs)).toContain("×31");
    }
  });
});

function makeTurn(overrides: Partial<TurnRecordDto>): TurnRecordDto {
  return {
    id: "turn-1",
    sessionId: "s1",
    userPrompt: "继续",
    thoughtText: "",
    answerMarkdown: "",
    toolsJson: "[]",
    planJson: "[]",
    modelLabel: "default",
    thinkingLabel: "—",
    modeLabel: "default",
    phase: "done",
    elapsedSec: 1,
    errorMessage: null,
    createdAt: Date.now(),
    ...overrides,
  };
}

describe("extractPendingQuestion (antigravity-cli ask_question fix)", () => {
  test("detects pending Run ask_question turn with numbered options and multi-select flag", () => {
    const turn = makeTurn({
      id: "turn-1",
      answerMarkdown:
        "你想先把哪几项落地？（可多选）\n- [1] (Recommended) OTel 运维卡片\n- [2] 高危审批增强\n- [3] 告警 Webhook",
      toolsJson: JSON.stringify([
        { id: "call-1", title: "Run ask_question", kind: "other", status: "pending" },
      ]),
    });

    const parsed = extractPendingQuestion(turn);
    expect(parsed).not.toBeNull();
    expect(parsed?.isMultiSelect).toBe(true);
    expect(parsed?.options).toEqual([
      { index: "1", label: "OTel 运维卡片", recommended: true },
      { index: "2", label: "高危审批增强", recommended: false },
      { index: "3", label: "告警 Webhook", recommended: false },
    ]);
  });

  test("returns null when ask_question tool is already completed", () => {
    const turn = makeTurn({
      id: "turn-2",
      userPrompt: "1",
      answerMarkdown: "- [1] Option A\n- [2] Option B",
      toolsJson: JSON.stringify([
        { id: "call-1", title: "Run ask_question", kind: "other", status: "completed" },
      ]),
    });
    expect(extractPendingQuestion(turn)).toBeNull();
  });
});
