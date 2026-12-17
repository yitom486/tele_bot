import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdir, readFile, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createIntegrationHarness } from "./integration/harness";

const block = 1024 * 1024;
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const first = Buffer.alloc(block, 42);
const last = Buffer.from("end");
const data = Buffer.concat([first, last]);
const name = JSON.stringify({ name: "标准日语.pdf" });

async function fixture() {
  const h = await createIntegrationHarness({ extraAllowedUserIds: [2002] });
  const create = async () => {
    const res = await h.apiFetch("/api/sessions", {
      method: "POST", body: JSON.stringify({ runtimeId: "claude", workspacePath: h.wsA }),
    });
    return (await res.json()).session.id as string;
  };
  const session = await create();
  function send(path: string, body: string | Buffer = name, id = session, user = h.ownerId, digest = hash(data)) {
    return h.apiFetch(`/api/sessions/${id}/uploads/${digest}/${data.length}/${path}`, {
      method: "POST", body: typeof body === "string" ? body : new Uint8Array(body), headers: { "content-type": typeof body === "string" ? "application/json" : "application/octet-stream" },
    }, user);
  }
  return { h, create, session, send, dir: join(h.wsA, ".tele_bot_uploads") };
}
const part = (offset: number, bytes: Buffer) => "part?offset=" + offset + "&hash=" + hash(bytes);

test("upload verifies chunks, resumes in its session and commits once", async () => {
  const { h, create, session, send, dir } = await fixture();
  try {
    expect((await send("begin", name, session, 2002)).status).toBe(403);
    expect(await (await send("begin")).json()).toMatchObject({ offset: 0 });
    expect((await send(part(block, last), last)).ok).toBe(false);
    expect((await send(part(0, last), first)).ok).toBe(false);
    expect((await send(part(0, first), first)).ok).toBe(true);
    expect((await send(part(0, first), first)).ok).toBe(true);
    expect((await send("finish")).ok).toBe(false);
    const other = await create();
    expect(await (await send("begin", name, other)).json()).toMatchObject({ offset: 0 });
    expect((await send("cancel", "", other)).ok).toBe(true);
    expect(await (await send("begin")).json()).toMatchObject({ offset: block });
    expect((await send(part(block, last), last)).ok).toBe(true);
    const receipt = await (await send("finish")).json();
    expect(receipt.attachment).toMatchObject({ kind: "file", name: "标准日语.pdf", size: data.length });
    expect(await (await send("finish")).json()).toEqual(receipt);
    expect(hash(await readFile(join(h.wsA, receipt.attachment.relPath)))).toBe(hash(data));
    expect((await readdir(dir)).filter(f => f.startsWith("att_"))).toHaveLength(1);
    const download = await h.apiFetch(`/api/sessions/${session}/attachments/${receipt.attachment.id}`);
    expect(hash(Buffer.from(await download.arrayBuffer()))).toBe(hash(data));
  } finally { await h.dispose(); }
});

test("whole-file mismatch, cancellation and symlinked workspaces do not publish data", async () => {
  const { h, send, dir } = await fixture();
  try {
    const wrong = Buffer.from("bad");
    expect((await send("begin")).ok).toBe(true);
    await send(part(0, first), first);
    await send(part(block, wrong), wrong);
    expect((await send("finish")).ok).toBe(false);
    expect(await readdir(dir)).toEqual([]);
    await send("begin");
    await send(part(0, first), first);
    expect((await send("cancel", "")).ok).toBe(true);
    expect((await send(part(0, first), first)).ok).toBe(false);
    expect(await readdir(dir)).toEqual([]);
    await send("begin");
    const partial = (await readdir(dir))[0]!;
    const sentinel = join(h.wsA, "keep");
    await writeFile(sentinel, "original");
    const { unlink } = await import("node:fs/promises");
    await unlink(join(dir, partial));
    await symlink(sentinel, join(dir, partial));
    expect((await send(part(0, first), first)).ok).toBe(false);
    expect(await readFile(sentinel, "utf8")).toBe("original");
  } finally { await h.dispose(); }
});

test("workspace bounds pending uploads and reclaims only stale partials", async () => {
  const { h, send, session, dir } = await fixture();
  try {
    const start = (i: number) => send("begin", name, session, h.ownerId, hash(Buffer.from([i])));
    const attempts = await Promise.all([0, 1, 2, 3, 4].map(start));
    expect(attempts.filter(result => result.ok)).toHaveLength(4);
    const names = await readdir(dir);
    expect(names).toHaveLength(4);
    const old = new Date(Date.now() - 25 * 3600 * 1000);
    const stale = names[0]!;
    await utimes(join(dir, stale), old, old);
    const keep = join(dir, "att_0123456789abcdef__keep.pdf");
    await writeFile(keep, "original");
    await utimes(keep, old, old);
    expect((await start(5)).ok).toBe(true);
    const after = await readdir(dir);
    expect(after).not.toContain(stale);
    expect(after.filter(f => f.startsWith(".partial-"))).toHaveLength(4);
    expect(await readFile(keep, "utf8")).toBe("original");
  } finally { await h.dispose(); }
});

test("reselect never overwrites a modified attachment, even with the same length", async () => {
  const { h, send } = await fixture();
  try {
    await send("begin");
    await send(part(0, first), first);
    await send(part(block, last), last);
    const receipt = await (await send("finish")).json();
    const target = join(h.wsA, receipt.attachment.relPath);
    const changed = Buffer.alloc(data.length, 73);
    await writeFile(target, changed);
    expect((await send("begin")).ok).toBe(false);
    expect((await send("finish")).ok).toBe(false);
    expect((await send("cancel", "")).ok).toBe(true);
    expect(hash(await readFile(target))).toBe(hash(changed));
  } finally { await h.dispose(); }
});

test("storage errors do not expose absolute server paths", async () => {
  const { h, send, dir } = await fixture();
  try {
    await writeFile(dir, "keep");
    const response = await send("begin");
    expect(response.ok).toBe(false);
    const error = (await response.json()).error;
    expect(error).not.toContain(h.wsA);
    expect(error).toContain("上传目录");
    expect(await readFile(dir, "utf8")).toBe("keep");
  } finally { await h.dispose(); }
});
