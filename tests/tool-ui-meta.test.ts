import { describe, expect, test } from "bun:test";
import { normalizeSessionUpdate } from "../src/acp/event-normalizer";
import {
  computeDiffStats,
  resolveToolUiMeta,
  toWorkspaceRelPath,
} from "../webapp/src/lib/tool-ui-meta";

describe("ACP structured tool metadata extraction", () => {
  test("extracts compact diffPreview and filePath from ACP diff content blocks", () => {
    const ev = normalizeSessionUpdate({
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-diff-1",
        kind: "edit",
        status: "completed",
        title: "Edit src/app.ts",
        content: [
          {
            type: "diff",
            path: "/repo/src/app.ts",
            oldText: "const a = 1;\nconst b = 2;\nconst c = 3;",
            newText: "const a = 1;\nconst b = 42;\nconst d = 99;\nconst c = 3;",
          },
        ],
      },
    });

    expect(ev?.type).toBe("tool_call_update");
    if (ev?.type === "tool_call_update") {
      expect(ev.filePath).toBe("/repo/src/app.ts");
      expect(ev.diffPreview).toContain("@@ -2,1 +2,2 @@");
      expect(ev.diffPreview).toContain("-const b = 2;");
      expect(ev.diffPreview).toContain("+const b = 42;");
      expect(ev.diffPreview).toContain("+const d = 99;");
      expect(ev.diffPreview).not.toContain("const a = 1;");
      expect(ev.diffPreview).not.toContain("const c = 3;");
    }
  });

  test("extracts command and exitCode from execute tool calls", () => {
    const start = normalizeSessionUpdate({
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc-cmd-1",
        kind: "execute",
        status: "in_progress",
        title: "Run unit tests",
        rawInput: { command: "bun test", cwd: "/repo" },
      },
    });
    expect(start?.type).toBe("tool_call");
    if (start?.type === "tool_call") {
      expect(start.command).toBe("bun test");
    }

    const done = normalizeSessionUpdate({
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-cmd-1",
        status: "failed",
        rawOutput: { exitCode: 1, stdout: "FAIL test.ts", stderr: "AssertionError" },
      },
    });
    expect(done?.type).toBe("tool_call_update");
    if (done?.type === "tool_call_update") {
      expect(done.exitCode).toBe(1);
      expect(done.detail).toContain("[exit 1]");
    }
  });
});

describe("webapp tool-ui-meta helpers", () => {
  test("resolves structured execute & edit metadata and computes diff stats", () => {
    const editMeta = resolveToolUiMeta({
      toolName: "Edit src/app.ts",
      args: {
        kind: "edit",
        filePath: "/repo/src/app.ts",
        diffPreview: "@@ -2,1 +2,2 @@\n-old\n+new1\n+new2",
      },
      argsText: "diff: /repo/src/app.ts",
      result: "completed · 自动放行",
    });

    expect(editMeta.category).toBe("edit");
    expect(editMeta.filePath).toBe("/repo/src/app.ts");
    expect(editMeta.diffStats).toEqual({ additions: 2, deletions: 1 });
    expect(editMeta.approvalNote).toBe("自动放行");

    const cmdMeta = resolveToolUiMeta({
      toolName: "Run checks",
      args: {},
      argsText: "[exit 2]\nerror: failed",
      result: "failed",
    });
    expect(cmdMeta.category).toBe("execute");
    expect(cmdMeta.exitCode).toBe(2);
    expect(cmdMeta.outputText).toBe("error: failed");
  });

  test("computeDiffStats ignores file header lines", () => {
    expect(computeDiffStats("--- a/foo.ts\n+++ b/foo.ts\n-one\n+two\n+three")).toEqual({
      additions: 2,
      deletions: 1,
    });
  });

  test("toWorkspaceRelPath safely resolves in-workspace paths and rejects escapes", () => {
    expect(toWorkspaceRelPath("/repo/src/index.ts", "/repo")).toBe("src/index.ts");
    expect(toWorkspaceRelPath("file:///repo/webapp/App.tsx", "/repo/")).toBe("webapp/App.tsx");
    expect(toWorkspaceRelPath("./src/a.ts", "/repo")).toBe("src/a.ts");
    expect(toWorkspaceRelPath("/etc/passwd", "/repo")).toBeNull();
    expect(toWorkspaceRelPath("../outside.ts", "/repo")).toBeNull();
  });
});
