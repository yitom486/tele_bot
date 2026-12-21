import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { TurnAttachmentDto } from "../src/shared/contracts";
import {
  buildComposerCreateAttachment,
  MAX_ATTACHMENTS_PER_SESSION,
  MAX_PERSISTED_ATTACHMENT_SESSIONS,
  pruneComposerAttachmentsMap,
  removeComposerAttachmentFromList,
  upsertComposerAttachmentList,
} from "../webapp/src/lib/composer-drafts";

function makeAttachment(id: string, kind: "image" | "file" = "image"): TurnAttachmentDto {
  return {
    id,
    kind,
    name: kind === "image" ? `${id}.jpg` : `${id}.txt`,
    mimeType: kind === "image" ? "image/jpeg" : "text/plain",
    size: 1024,
    relPath: `.tele_bot_uploads/${id}`,
  };
}

describe("composer attachment draft persistence helpers", () => {
  test("deduplicates by id, caps per-session attachments, and removes cleanly", () => {
    let list: TurnAttachmentDto[] = [];
    for (let i = 1; i <= MAX_ATTACHMENTS_PER_SESSION + 3; i += 1) {
      list = upsertComposerAttachmentList(list, makeAttachment(`att-${i}`));
    }
    expect(list).toHaveLength(MAX_ATTACHMENTS_PER_SESSION);
    expect(list[0]?.id).toBe("att-4");
    expect(list.at(-1)?.id).toBe(`att-${MAX_ATTACHMENTS_PER_SESSION + 3}`);

    const deduped = upsertComposerAttachmentList(list, makeAttachment("att-5"));
    expect(deduped).toHaveLength(MAX_ATTACHMENTS_PER_SESSION);
    expect(deduped.at(-1)?.id).toBe("att-5");

    const removed = removeComposerAttachmentFromList(deduped, "att-5");
    expect(removed).toHaveLength(MAX_ATTACHMENTS_PER_SESSION - 1);
    expect(removed.some((a) => a.id === "att-5")).toBe(false);
  });

  test("prunes empty session entries and retains most recent sessions up to cap", () => {
    const map: Record<string, TurnAttachmentDto[]> = { empty: [] };
    for (let i = 1; i <= MAX_PERSISTED_ATTACHMENT_SESSIONS + 4; i += 1) {
      map[`sess-${i}`] = [makeAttachment(`a-${i}`)];
    }
    const pruned = pruneComposerAttachmentsMap(map);
    expect("empty" in pruned).toBe(false);
    expect(Object.keys(pruned)).toHaveLength(MAX_PERSISTED_ATTACHMENT_SESSIONS);
    expect("sess-1" in pruned).toBe(false);
    expect(`sess-${MAX_PERSISTED_ATTACHMENT_SESSIONS + 4}` in pruned).toBe(true);
  });

  test("builds native @assistant-ui CreateAttachment payloads for image and file drafts", () => {
    const img = buildComposerCreateAttachment(makeAttachment("img-1", "image"), {
      viewUrl: "/api/sessions/s1/attachments/img-1",
      downloadUrl: "/api/sessions/s1/attachments/img-1?download=1",
    });
    expect(img).toEqual({
      id: "img-1",
      type: "image",
      name: "img-1.jpg",
      contentType: "image/jpeg",
      content: [{ type: "image", image: "/api/sessions/s1/attachments/img-1", filename: "img-1.jpg" }],
    });

    const doc = buildComposerCreateAttachment(makeAttachment("doc-1", "file"), {
      viewUrl: "/api/sessions/s1/attachments/doc-1",
      downloadUrl: "/api/sessions/s1/attachments/doc-1?download=1",
    });
    expect(doc).toEqual({
      id: "doc-1",
      type: "file",
      name: "doc-1.txt",
      contentType: "text/plain",
      content: [
        {
          type: "file",
          data: "/api/sessions/s1/attachments/doc-1?download=1",
          mimeType: "text/plain",
          filename: "doc-1.txt",
        },
      ],
    });
  });
});

describe("UI lifecycle decoupling invariants", () => {
  const rootDir = resolve(import.meta.dir, "..");
  const appSrc = readFileSync(resolve(rootDir, "webapp/src/App.tsx"), "utf8");
  const storeSrc = readFileSync(resolve(rootDir, "webapp/src/stores/workbench-store.ts"), "utf8");
  const controlsSrc = readFileSync(
    resolve(rootDir, "webapp/src/components/turn-reader/ComposerControls.tsx"),
    "utf8",
  );
  const terminalSrc = readFileSync(
    resolve(rootDir, "webapp/src/components/WorkspaceTerminal.tsx"),
    "utf8",
  );
  const queueStripSrc = readFileSync(
    resolve(rootDir, "webapp/src/components/turn-reader/QueueStrip.tsx"),
    "utf8",
  );
  const adapterSrc = readFileSync(
    resolve(rootDir, "webapp/src/lib/attachment-adapter.ts"),
    "utf8",
  );
  const submissionSrc = readFileSync(
    resolve(rootDir, "webapp/src/hooks/use-turn-submission.ts"),
    "utf8",
  );
  const historySrc = readFileSync(
    resolve(rootDir, "webapp/src/hooks/use-turn-history.ts"),
    "utf8",
  );
  const turnMessagesSrc = readFileSync(
    resolve(rootDir, "webapp/src/lib/turn-messages.ts"),
    "utf8",
  );
  const threadAuiSrc = readFileSync(
    resolve(rootDir, "webapp/src/components/assistant-ui/elements/thread.aui.tsx"),
    "utf8",
  );

  test("persists composerAttachments and terminalDrafts in Zustand and keeps TurnReaderView mounted", () => {
    expect(storeSrc).toContain("composerAttachments: state.composerAttachments");
    expect(storeSrc).toContain("terminalDrafts: state.terminalDrafts");
    expect(appSrc).toContain('activeTab === "reader"');
    expect(appSrc).not.toContain('{activeTab === "reader" && (');
  });

  test("hydrates persisted attachments, guards busy uploads, supports queue clear, and auto-reconnects terminal", () => {
    expect(controlsSrc).toContain("toCreateAttachment");
    expect(controlsSrc).toContain("resolveServerAttachmentId");
    expect(controlsSrc).toContain("hasUploadingAttachment");
    expect(controlsSrc).toContain("supportsNativeSteer");
    expect(adapterSrc).toContain("awaitAttachmentIds");
    expect(adapterSrc).toContain("isValidServerAttachmentId");
    expect(submissionSrc).toContain("awaitAttachmentIds");
    expect(queueStripSrc).toContain("onClearQueue");
    expect(queueStripSrc).toContain("清空队列");
    expect(turnMessagesSrc).toContain('turn.phase === "stopped"');
    expect(turnMessagesSrc).toContain("本轮已停止");
    expect(historySrc).toContain("const liveBaseId = liveStream.turnId || `live-${liveStream.sessionId}`");
    expect(threadAuiSrc).toContain("s.thread.capabilities.switchToBranch");
    expect(terminalSrc).toContain("terminalDrafts[sessionId]");
    expect(terminalSrc).toContain("visibilitychange");
    expect(terminalSrc).toContain("setReconnectSeq");
  });
});
