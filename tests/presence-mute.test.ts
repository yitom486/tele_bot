import { describe, expect, test } from "bun:test";
import { createIntegrationHarness } from "./integration/harness";

async function waitUntil(pred: () => boolean, timeoutMs = 4_000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await Bun.sleep(15);
  }
}

describe("WebApp foreground presence auto-mutes Telegram system notifications", () => {
  test("silences Telegram replies while Mini App WS is foreground, restores alerts when backgrounded or closed", async () => {
    const h = await createIntegrationHarness();
    h.container.config.telegram.quietShortReplies = false;
    h.container.config.telegram.longTaskNotifyAfterSec = 0;

    try {
      const created = await h.container.sessionService.createIsolatedSession({
        chatId: h.ownerId,
        userId: h.ownerId,
        currentThreadId: 0,
        isPrivateChat: true,
        runtimeId: "antigravity-cli",
        workspacePath: h.wsA,
        notifyTelegram: false,
      });
      if (!created.ok) throw new Error(created.error);
      const sessionId = created.record.id;
      const principalId = `telegram:${h.ownerId}`;

      // 1. Connect Mini App WebSocket (defaults to foreground visible=true)
      const ws = new WebSocket(
        `${h.wsUrlBase}/ws?initData=${encodeURIComponent(h.signInitData(h.ownerId))}`,
      );
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve(), { once: true });
        ws.addEventListener("error", () => reject(new Error("ws open failed")), { once: true });
      });
      await waitUntil(() => h.container.httpServer.isPrincipalActiveInWebApp(principalId));

      // Submit turn while Mini App is foreground -> Telegram sendRichMessage / sendMessage MUST have disable_notification: true
      h.acp.nextScript = { answerChunks: ["Foreground silent reply"] };
      h.apiCalls.length = 0;
      const res1 = await h.apiFetch(`/api/sessions/${sessionId}/prompt`, {
        method: "POST",
        body: JSON.stringify({ prompt: "hello while foreground" }),
      });
      expect(res1.status).toBe(202);
      await waitUntil(() =>
        h.apiCalls.some(
          (c) =>
            (c.method === "sendRichMessage" || c.method === "sendMessage") &&
            c.payload.disable_notification === true,
        ),
      );
      await h.waitForSessionIdle(sessionId);

      // 2. Background the Mini App via presence frame -> Telegram notifications MUST resume (disable_notification: false)
      ws.send(JSON.stringify({ type: "presence", visible: false, activeSessionId: sessionId }));
      await waitUntil(() => !h.container.httpServer.isPrincipalActiveInWebApp(principalId));

      h.acp.nextScript = { answerChunks: ["Background audible reply"] };
      h.apiCalls.length = 0;
      const res2 = await h.apiFetch(`/api/sessions/${sessionId}/prompt`, {
        method: "POST",
        body: JSON.stringify({ prompt: "hello while background" }),
      });
      expect(res2.status).toBe(202);
      await waitUntil(() =>
        h.apiCalls.some(
          (c) =>
            (c.method === "sendRichMessage" || c.method === "sendMessage") &&
            c.payload.disable_notification === false,
        ),
      );
      await h.waitForSessionIdle(sessionId);

      // 3. Return to foreground -> active again, then close WS -> inactive again
      ws.send(JSON.stringify({ type: "presence", visible: true, activeSessionId: sessionId }));
      await waitUntil(() => h.container.httpServer.isPrincipalActiveInWebApp(principalId));
      ws.close();
      await waitUntil(() => !h.container.httpServer.isPrincipalActiveInWebApp(principalId));
    } finally {
      await h.dispose();
    }
  });
});
