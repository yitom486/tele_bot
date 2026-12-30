import { expect, test } from "bun:test";
import { symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createIntegrationHarness } from "./harness";

test("workspace MP4 streams seekable ranges only for the authorized file and session", async () => {
  const h = await createIntegrationHarness({ extraAllowedUserIds: [99] });
  try {
    const name = "示例 1.MP4";
    const path = join(h.wsA, name);
    const header = Buffer.from("00000018667479706d703432000000006d70343269736f6d", "hex");
    const size = 18 * 1024 * 1024;
    writeFileSync(path, header);
    truncateSync(path, size);
    writeFileSync(join(h.wsA, "bad.mp4"), "not an MP4 file");
    writeFileSync(join(h.wsB, "outside.mp4"), header);
    symlinkSync(join(h.wsB, "outside.mp4"), join(h.wsA, "escape.mp4"));
    await h.sendTelegramMessage(h.ownerId, "/new antigravity-cli " + h.wsA);
    const [session] = h.container.repo.listSessions({ chatId: h.ownerId });
    const issue = (path = name, user = h.ownerId) => h.apiFetch("/api/sessions/" + session.id + "/file/video",
      { method: "POST", body: JSON.stringify({ path }) }, user);
    const res = await issue();
    expect(res.status).toBe(200);
    const { id } = await res.json() as { id: string };
    expect(id).toMatch(/^[a-f0-9-]{36}$/);
    const url = h.baseUrl + "/api/video/" + id;
    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Path=/api/video/" + id);
    const read = (range?: string, method = "GET") => fetch(url, {
      method, headers: { cookie: cookie.split(";")[0], ...(range ? { range } : {}) },
    });
    expect((await fetch(url)).status).toBe(403);
    expect((await issue(name, 99)).status).toBe(403);
    expect((await issue("escape.mp4")).status).toBe(403);
    expect((await issue("../ws-beta/outside.mp4")).status).toBe(403);
    expect((await issue("bad.mp4")).ok).toBe(false);
    const head = await read(undefined, "HEAD");
    expect(head.headers.get("content-length")).toBe(String(size));
    const first = await read("bytes=0-7");
    expect(first.status).toBe(206);
    expect(first.headers.get("content-type")).toBe("video/mp4");
    expect(first.headers.get("accept-ranges")).toBe("bytes");
    expect(first.headers.get("cache-control")).toContain("no-store");
    expect(first.headers.get("content-range")).toBe("bytes 0-7/" + size);
    expect(await first.bytes()).toEqual(new Uint8Array(header.subarray(0, 8)));
    expect((await (await read("bytes=-16")).bytes()).length).toBe(16);
    expect((await (await read("bytes=" + (size - 3) + "-")).bytes()).length).toBe(3);
    for (const r of ["bytes=5-1", "bytes=-0", "bytes=1-4,6-8", "bytes=" + size + "-"]) {
      const invalid = await read(r);
      expect(invalid.status).toBe(416);
      expect(invalid.headers.get("content-range")).toBe("bytes */" + size);
    }
    const whole = await read();
    expect(whole.status).toBe(200);
    await whole.body?.cancel();
    writeFileSync(path, header);
    expect((await read("bytes=0-7")).status).toBe(409);
    const another = await issue();
    const newUrl = h.baseUrl + "/api/video/" + (await another.json() as {id: string}).id;
    const headers = { cookie: another.headers.get("set-cookie")!.split(";")[0] };
    h.container.repo.archiveSessionRecord(session.id);
    expect((await fetch(newUrl, { headers })).status).toBe(404);
  } finally {
    await h.dispose();
  }
});

test("stream previews share authenticated ranges, validate formats, and isolate grants", async () => {
  const h = await createIntegrationHarness();
  try {
    await h.sendTelegramMessage(h.ownerId, "/new antigravity-cli " + h.wsA);
    const [session] = h.container.repo.listSessions({ chatId: h.ownerId });
    const open = (path: string) => h.apiFetch("/api/sessions/" + session.id + "/file/preview",
      { method: "POST", body: JSON.stringify({ path }) });
    let previous = "";
    for (const [name, mime, bytes] of [
      ["song.mp3", "audio/mpeg", "ID3\x04\x00\x00\x00\x00\x00\x04test"],
      ["music.m4a", "audio/mp4", "\x00\x00\x00\x18ftypM4A "],
      ["sound.WAV", "audio/wav", "RIFF1234WAVEfmt "],
      ["voice.ogg", "audio/ogg", "OggS\x00\x02abcdef"],
      ["movie.webm", "video/webm", "\x1a\x45\xdf\xa3abcdefgh"],
      ["movie.mov", "video/quicktime", "\x00\x00\x00\x18ftypqt  "],
      ["report.PDF", "application/pdf", "%PDF-1.7\n1 0 obj"],
    ]) {
      writeFileSync(join(h.wsA, name), Buffer.from(bytes, "latin1"));
      const res = await open(name);
      expect(res.status).toBe(200);
      const { id, size } = await res.json() as { id: string; size: number };
      expect(size).toBe(bytes.length);
      const url = h.baseUrl + "/api/preview/" + id;
      const cookie = res.headers.get("set-cookie")!.split(";")[0];
      const part = await fetch(url, { headers: { cookie, range: "bytes=0-3" } });
      expect(part.status).toBe(206);
      expect(part.headers.get("content-type")).toBe(mime);
      expect(await part.bytes()).toEqual(new Uint8Array(Buffer.from(bytes.slice(0, 4), "latin1")));
      expect((await fetch(url, { headers: { cookie: previous } })).status).toBe(403);
      previous = cookie;
      expect((await fetch(url, { method: "DELETE", headers: { cookie } })).status).toBe(204);
      expect((await fetch(url, { headers: { cookie } })).status).toBe(403);
      writeFileSync(join(h.wsA, name), "<html>invalid</html>");
      expect((await open(name)).ok).toBe(false);
    }
    expect((await open("README.md")).ok).toBe(false);
  } finally {
    await h.dispose();
  }
});
