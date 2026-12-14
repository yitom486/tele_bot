import { describe, expect, test } from "bun:test";
import type { AcpClientOptions } from "@yitom/acp-client";
import { SessionManager, type SessionLifecycleListener } from "../src/acp/session-manager";
import { AppConfigSchema, type ApprovalMode } from "../src/config/schema";
import { openBotDatabase } from "../src/storage/db";
import { BotRepository } from "../src/storage/repository";
import { FakeAcpController } from "./integration/harness";

type Callbacks = NonNullable<AcpClientOptions["callbacks"]>;

async function withSession(
  listener: SessionLifecycleListener,
  check: (session: {
    request: NonNullable<Callbacks["onPermissionRequest"]>;
    terminal: NonNullable<Callbacks["onBeforeTerminalCreate"]>;
    setMode: (mode: ApprovalMode) => void;
  }) => Promise<void>,
) {
  const db = openBotDatabase(":memory:");
  const repo = new BotRepository(db);
  const config = AppConfigSchema.parse({ telegram: { botToken: "t", allowedUserIds: [1] } });
  const factory = new FakeAcpController().createFactory();
  let callbacks: AcpClientOptions["callbacks"];
  const manager = new SessionManager(config, repo, listener, (opts) => {
    callbacks = opts.callbacks;
    return factory(opts);
  });
  try {
    const { id } = repo.createSessionRecord({
      chatId: 1,
      threadId: 1,
      runtimeId: "codex-native",
      workspaceRoot: process.cwd(),
      title: "approval",
      approvalMode: "auto_all",
    });
    const opened = await manager.openOrRestoreSession(id);
    if (!opened.ok || !callbacks?.onPermissionRequest || !callbacks.onBeforeTerminalCreate) {
      throw new Error("Missing permission callbacks");
    }
    await check({
      request: callbacks.onPermissionRequest,
      terminal: callbacks.onBeforeTerminalCreate,
      setMode: (mode) => manager.setApprovalMode(id, mode),
    });
  } finally {
    await manager.disposeAll();
    db.close();
  }
}

const read = {
  toolCall: { id: "read-1", kind: "read" },
  params: { options: [{ optionId: "once", kind: "allow_once", name: "Allow" }] },
  signal: new AbortController().signal,
};

describe("SessionManager ACP permission policy", () => {
  test("requires explicit confirmation for a standalone security warning in both automatic modes", async () => {
    const warning = { title: "Sensitive content", message: "Confirm before reading" };
    const prompts: unknown[] = [];
    await withSession({
      onPermissionPrompt: async (req) => {
        prompts.push([req.nonAutoApprovable, req.securityWarning]);
        return { outcome: "cancelled" };
      },
    }, async ({ request, setMode }) => {
      for (const mode of ["auto_all", "auto_readonly"] as const) {
        setMode(mode);
        expect(await request({ ...read, securityWarning: warning })).toEqual({ outcome: "cancelled" });
      }
      expect(prompts).toEqual([[true, warning], [true, warning]]);
    });
  });

  test("auto_readonly without a prompt handler allows reads and cancels writes", async () => {
    await withSession({}, async ({ request, setMode }) => {
      setMode("auto_readonly");
      expect(await request(read)).toEqual({ outcome: "selected", optionId: "once" });
      expect(await request({ ...read, toolCall: { kind: "edit" } })).toEqual({ outcome: "cancelled" });
    });
  });

  test("uses the live approval mode and cancels an outstanding prompt on abort", async () => {
    const abort = new AbortController();
    let promptCount = 0;
    await withSession({
      onPermissionPrompt: async () => {
        promptCount++;
        return new Promise(() => {});
      },
    }, async ({ request, setMode }) => {
      expect(await request(read)).toEqual({ outcome: "selected", optionId: "once" });
      setMode("ask");
      const pending = request({ ...read, signal: abort.signal });
      expect(promptCount).toBe(1);
      abort.abort();
      expect(await pending).toEqual({ outcome: "cancelled" });
      setMode("auto_readonly");
      expect(await request(read)).toEqual({ outcome: "selected", optionId: "once" });
    });
  });

  test("refuses a cancelled terminal request even in auto_all", async () => {
    await withSession({}, async ({ terminal }) => {
      const result = await terminal({
        sessionId: "acp-sess-1",
        command: "ls",
        workspaceRoot: process.cwd(),
        signal: AbortSignal.abort(),
      });
      expect(result?.allowed).toBe(false);
    });
  });

  test("cancels elicitation requests and security warnings when nobody can answer", async () => {
    await withSession({}, async ({ request }) => {
      expect(await request({ ...read, kind: "elicitation" })).toEqual({ outcome: "cancelled" });
      const securityWarning = { title: "Warning", message: "Confirm" };
      expect(await request({ ...read, securityWarning })).toEqual({ outcome: "cancelled" });
    });
  });

  test("cancels a prompt when the handler throws synchronously", async () => {
    await withSession({
      onPermissionPrompt: () => { throw new Error("UI unavailable"); },
    }, async ({ request, setMode }) => {
      setMode("ask");
      expect(await request(read)).toEqual({ outcome: "cancelled" });
    });
  });

  test("ignores already aborted requests before auto-approval or prompting", async () => {
    let prompted = false;
    await withSession({
      onPermissionPrompt: async () => {
        prompted = true;
        return { outcome: "selected", optionId: "once" };
      },
    }, async ({ request, setMode }) => {
      for (const mode of ["auto_all", "ask"] as const) {
        setMode(mode);
        expect(await request({ ...read, signal: AbortSignal.abort() })).toEqual({ outcome: "cancelled" });
      }
      expect(prompted).toBe(false);
    });
  });
});
