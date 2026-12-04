import { describe, expect, test } from "bun:test";
import type { PendingPermissionDto, TurnAttachmentDto, TurnOutputImageDto } from "../src/shared/contracts";
import { createIntegrationHarness } from "./integration/harness";

const TINY_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF3kAAAAASUVORK5CYII=",
  "base64",
);

describe("Mini App 5 runtimes, attachments, output images, and inline tool permissions", () => {
  test("exposes all 5 default runtimes, supports image/file uploads, routing, output images, and enforces security", async () => {
    const h = await createIntegrationHarness({ extraAllowedUserIds: [2002] });
    try {
      // 1. Bootstrap lists all 5 primary enabled runtimes including claude & cursor-cli
      const bootRes = await h.apiFetch("/api/bootstrap");
      expect(bootRes.status).toBe(200);
      const boot = (await bootRes.json()) as {
        runtimes: Array<{ id: string; enabled: boolean }>;
      };
      const enabledIds = boot.runtimes.filter((r) => r.enabled).map((r) => r.id);
      expect(enabledIds).toEqual([
        "antigravity-cli",
        "opencode",
        "codex-native",
        "claude",
        "cursor-cli",
      ]);

      // 2. Create an isolated session
      const createRes = await h.apiFetch("/api/sessions", {
        method: "POST",
        body: JSON.stringify({ runtimeId: "claude", workspacePath: h.wsA }),
      });
      expect(createRes.status).toBe(200);
      const { session } = (await createRes.json()) as { session: { id: string } };

      // 3. Upload a PNG image & a text document & an SVG file
      const pngForm = new FormData();
      pngForm.append("file", new File([TINY_PNG_BYTES], "screen.png", { type: "image/png" }));
      const pngUploadRes = await fetch(`${h.baseUrl}/api/sessions/${session.id}/attachments`, {
        method: "POST",
        headers: { "x-telegram-init-data": h.signInitData(h.ownerId) },
        body: pngForm,
      });
      expect(pngUploadRes.status).toBe(201);
      const { attachment: pngAtt } = (await pngUploadRes.json()) as {
        ok: true;
        attachment: TurnAttachmentDto;
      };
      expect(pngAtt.kind).toBe("image");
      expect(pngAtt.mimeType).toBe("image/png");
      expect(pngAtt.id.startsWith("att_")).toBe(true);

      const docForm = new FormData();
      docForm.append(
        "file",
        new File([Buffer.from("hello from uploaded log\n")], "error.log", { type: "text/plain" }),
      );
      const docUploadRes = await fetch(`${h.baseUrl}/api/sessions/${session.id}/attachments`, {
        method: "POST",
        headers: { "x-telegram-init-data": h.signInitData(h.ownerId) },
        body: docForm,
      });
      expect(docUploadRes.status).toBe(201);
      const { attachment: docAtt } = (await docUploadRes.json()) as {
        ok: true;
        attachment: TurnAttachmentDto;
      };
      expect(docAtt.kind).toBe("file");

      // SVG must be served as attachment (never inline XSS)
      const svgForm = new FormData();
      svgForm.append(
        "file",
        new File([Buffer.from("<svg><script>alert(1)</script></svg>")], "evil.svg", {
          type: "image/svg+xml",
        }),
      );
      const svgUploadRes = await fetch(`${h.baseUrl}/api/sessions/${session.id}/attachments`, {
        method: "POST",
        headers: { "x-telegram-init-data": h.signInitData(h.ownerId) },
        body: svgForm,
      });
      expect(svgUploadRes.status).toBe(201);
      const { attachment: svgAtt } = (await svgUploadRes.json()) as {
        ok: true;
        attachment: TurnAttachmentDto;
      };
      expect(svgAtt.kind).toBe("file");

      // 4. Verify preview headers + cross-user 403 + traversal 404
      const pngGet = await h.apiFetch(`/api/sessions/${session.id}/attachments/${pngAtt.id}`);
      expect(pngGet.status).toBe(200);
      expect(pngGet.headers.get("content-type")).toBe("image/png");
      expect(pngGet.headers.get("content-disposition")).toContain("inline");
      expect(pngGet.headers.get("x-content-type-options")).toBe("nosniff");

      const svgGet = await h.apiFetch(`/api/sessions/${session.id}/attachments/${svgAtt.id}`);
      expect(svgGet.status).toBe(200);
      expect(svgGet.headers.get("content-disposition")).toContain("attachment");
      expect(svgGet.headers.get("content-security-policy")).toBe("sandbox");

      const otherUserGet = await h.apiFetch(
        `/api/sessions/${session.id}/attachments/${pngAtt.id}`,
        undefined,
        2002,
      );
      expect(otherUserGet.status).toBe(403);

      const badIdGet = await h.apiFetch(`/api/sessions/${session.id}/attachments/..%2FREADME.md`);
      expect(badIdGet.status).toBe(404);

      // 5. Send prompt with ONLY attachments (empty text) + scripted agent output image
      h.acp.nextScript = {
        answerChunks: ["Received image and log file."],
        outputImage: {
          mimeType: "image/png",
          data: TINY_PNG_BYTES.toString("base64"),
        },
      };

      const promptRes = await h.apiFetch(`/api/sessions/${session.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ prompt: "", attachmentIds: [pngAtt.id, docAtt.id] }),
      });
      expect(promptRes.status).toBe(202);
      await h.waitForSessionIdle(session.id);

      // Verify ACP client received native base64 image + workspace path reference for log file
      const client = h.acp.spawned[0];
      expect(client.promptImages[0]).toHaveLength(1);
      expect(client.promptImages[0][0].mimeType).toBe("image/png");
      expect(client.prompts[0]).toContain("[用户上传文件已保存至:");
      expect(client.prompts[0]).toContain("error.log");

      // Verify persisted turn stores clean display prompt, attachments_json, and output_images_json
      const turnsRes = await h.apiFetch(`/api/sessions/${session.id}/turns`);
      const { turns } = (await turnsRes.json()) as {
        turns: Array<{
          userPrompt: string;
          attachmentsJson?: string;
          outputImagesJson?: string;
        }>;
      };
      expect(turns[0].userPrompt).toBe("请查看附图");
      const savedAtts = JSON.parse(turns[0].attachmentsJson ?? "[]") as TurnAttachmentDto[];
      expect(savedAtts.map((a) => a.id)).toEqual([pngAtt.id, docAtt.id]);
      const savedOutImgs = JSON.parse(turns[0].outputImagesJson ?? "[]") as TurnOutputImageDto[];
      expect(savedOutImgs).toHaveLength(1);
      expect(savedOutImgs[0].id.startsWith("out_")).toBe(true);

      const outImgGet = await h.apiFetch(
        `/api/sessions/${session.id}/attachments/${savedOutImgs[0].id}`,
      );
      expect(outImgGet.status).toBe(200);
      expect(outImgGet.headers.get("content-type")).toBe("image/png");
    } finally {
      await h.dispose();
    }
  });

  test("pushes tool permission requests over WS and allows approving from Mini App API", async () => {
    const h = await createIntegrationHarness({ approvalMode: "ask", extraAllowedUserIds: [2002] });
    const ws = await h.connectWs(h.ownerId);
    try {
      const createRes = await h.apiFetch("/api/sessions", {
        method: "POST",
        body: JSON.stringify({ runtimeId: "cursor-cli", workspacePath: h.wsA }),
      });
      const { session } = (await createRes.json()) as { session: { id: string } };

      h.acp.nextScript = {
        toolCall: {
          id: "tc-perm-1",
          title: "Run destructive command",
          kind: "execute",
          requirePermission: true,
        },
        answerChunks: ["Command executed after Mini App approval."],
      };

      const promptRes = await h.apiFetch(`/api/sessions/${session.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ prompt: "run cleanup" }),
      });
      expect(promptRes.status).toBe(202);

      const permEv = (await ws.waitForEvent(
        (ev) => ev.type === "permission_requested" && ev.payload.sessionId === session.id,
      )) as { type: "permission_requested"; payload: PendingPermissionDto };
      expect(permEv.payload.title).toBe("Run destructive command");
      expect(permEv.payload.options.some((o) => o.optionId === "allow_once")).toBe(true);

      // Cross-user cannot approve another user's session permission
      const forbiddenRes = await h.apiFetch(
        `/api/sessions/${session.id}/permissions/${permEv.payload.token}`,
        {
          method: "POST",
          body: JSON.stringify({ optionId: "allow_once" }),
        },
        2002,
      );
      expect(forbiddenRes.status).toBe(403);

      // Owner approves via Mini App HTTP API
      const approveRes = await h.apiFetch(
        `/api/sessions/${session.id}/permissions/${permEv.payload.token}`,
        {
          method: "POST",
          body: JSON.stringify({ optionId: "allow_once" }),
        },
      );
      expect(approveRes.status).toBe(200);

      await ws.waitForEvent(
        (ev) => ev.type === "permission_resolved" && ev.token === permEv.payload.token,
      );
      await h.waitForSessionIdle(session.id);

      const turnsRes = await h.apiFetch(`/api/sessions/${session.id}/turns`);
      const { turns } = (await turnsRes.json()) as { turns: Array<{ answerMarkdown: string }> };
      expect(turns[0].answerMarkdown).toContain("Command executed after Mini App approval.");
    } finally {
      ws.close();
      await h.dispose();
    }
  });
});
