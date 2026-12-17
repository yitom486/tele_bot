import { expect, test } from "bun:test";
import { TelegramSession } from "../webapp/src/lib/telegram-session";
import { TELEGRAM_LOGIN_EXPIRED } from "../src/shared/web-auth";

test("renewal is shared, never mixes Telegram launches and survives temporary failure", async () => {
  let now = 0;
  const calls: Headers[] = [];
  const session = new TelegramSession(async (url, init) => {
    expect(url).toBe("/api/auth/renew");
    expect(init.redirect).toBe("error");
    calls.push(new Headers(init.headers));
    if (calls.length === 2) throw new Error("offline");
    return Response.json({
      access: "access-" + calls.length, refresh: "refresh-" + calls.length,
      expiresInSec: 600, canRenew: true,
    });
  }, () => now);
  await Promise.all([session.check("A"), session.check("A")]);
  expect(calls).toHaveLength(1);
  expect(session.accessFor("A")).toBe("access-1");
  expect(session.accessFor("B")).toBeUndefined();
  now = 299_000;
  await session.check("A");
  expect(calls).toHaveLength(1);
  now = 301_000;
  await session.check("A");
  expect(calls[1].get("x-telegram-refresh")).toBe("refresh-1");
  expect(session.accessFor("A")).toBe("access-1");
  expect(session.notice).toBeNull();
  now += 61_000;
  await session.check("A");
  expect(session.accessFor("A")).toBe("access-3");
  await session.check("B");
  expect(calls[3].get("x-telegram-init-data")).toBe("B");
  expect(calls[3].has("x-telegram-refresh")).toBe(false);
  expect(session.accessFor("A")).toBeUndefined();
});

test("a final session window expires with Chinese guidance and no repeated requests", async () => {
  let now = 0;
  let count = 0;
  const session = new TelegramSession(async () => {
    count++;
    return Response.json({ access: "a", refresh: "b", expiresInSec: 60, canRenew: false });
  }, () => now);
  await session.check("A");
  now = 61_000;
  await session.check("A");
  expect(session.notice).toBe(TELEGRAM_LOGIN_EXPIRED);
  expect(session.accessFor("A")).toBeUndefined();
  expect(count).toBe(1);
});

test("a rejected renewal stops automatic retries", async () => {
  let count = 0;
  const session = new TelegramSession(async () => {
    count++;
    return Response.json({ error: "initData expired" }, { status: 401 });
  });
  await session.check("A");
  await session.check("A");
  expect(session.notice).toBe(TELEGRAM_LOGIN_EXPIRED);
  expect(count).toBe(1);
});

test("a signature error is not reported as an expired session", async () => {
  const session = new TelegramSession(async () =>
    Response.json({ error: "initData signature mismatch" }, { status: 401 }));
  await session.check("A");
  expect(session.notice).toContain("无法验证");
});
