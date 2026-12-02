import { describe, expect, test } from "bun:test";
import {
  consumeEarlyBootstrap,
  parseTelegramHashInitData,
  resolveEarlyBootstrapTarget,
  type EarlyBootstrapEntry,
} from "../webapp/src/lib/early-bootstrap";

describe("early-bootstrap helper", () => {
  test("parseTelegramHashInitData decodes %26/%3D and preserves literal + characters", () => {
    const hash =
      "#tgWebAppData=query_id%3DAAH%2Btest%26user%3D%257B%2522id%2522%253A123%257D%26hash%3Dabc&tgWebAppVersion=8.0";
    expect(parseTelegramHashInitData(hash)).toBe(
      'query_id=AAH+test&user=%7B%22id%22%3A123%7D&hash=abc',
    );
    expect(parseTelegramHashInitData("#tgWebAppVersion=8.0")).toBe("");
    expect(parseTelegramHashInitData("")).toBe("");
    expect(parseTelegramHashInitData("#tgWebAppData=%E0%A4%A")).toBe("");
  });

  test("resolveEarlyBootstrapTarget enforces SDK > hash > query > devBypass precedence", () => {
    expect(resolveEarlyBootstrapTarget({ search: "", hash: "" })).toBeNull();

    const fromSdk = resolveEarlyBootstrapTarget(
      { search: "?initData=query-val&session=sess-1", hash: "#tgWebAppData=hash-val" },
      "sdk-val",
    );
    expect(fromSdk).toEqual({
      url: "/api/bootstrap?sessionId=sess-1",
      initData: "sdk-val",
      devBypass: false,
    });

    const fromHash = resolveEarlyBootstrapTarget({
      search: "?initData=query-val&session=s+2",
      hash: "#tgWebAppData=hash%2Bval",
    });
    expect(fromHash).toEqual({
      url: "/api/bootstrap?sessionId=s%202",
      initData: "hash+val",
      devBypass: false,
    });

    const fromDevBypass = resolveEarlyBootstrapTarget({
      search: "?devBypass=1",
      hash: "",
    });
    expect(fromDevBypass).toEqual({
      url: "/api/bootstrap",
      initData: "",
      devBypass: true,
    });
  });

  test("consumeEarlyBootstrap is strictly one-shot and rejects mismatched url or credentials", async () => {
    const win: { __teleBotEarlyBootstrap?: EarlyBootstrapEntry } = {
      __teleBotEarlyBootstrap: {
        url: "/api/bootstrap?sessionId=s1",
        initData: "init-1",
        devBypass: false,
        promise: Promise.resolve({ ok: true }),
      },
    };

    const matched = consumeEarlyBootstrap<{ ok: boolean }>("/api/bootstrap?sessionId=s1", "init-1", false, win);
    expect(matched).not.toBeNull();
    expect(await matched!).toEqual({ ok: true });
    expect(win.__teleBotEarlyBootstrap).toBeUndefined();
    expect(consumeEarlyBootstrap("/api/bootstrap?sessionId=s1", "init-1", false, win)).toBeNull();

    const winMismatchUrl: { __teleBotEarlyBootstrap?: EarlyBootstrapEntry } = {
      __teleBotEarlyBootstrap: {
        url: "/api/bootstrap",
        initData: "init-1",
        devBypass: false,
        promise: Promise.resolve({ ok: true }),
      },
    };
    expect(consumeEarlyBootstrap("/api/bootstrap?sessionId=s2", "init-1", false, winMismatchUrl)).toBeNull();
    expect(winMismatchUrl.__teleBotEarlyBootstrap).toBeUndefined();

    const winMismatchCreds: { __teleBotEarlyBootstrap?: EarlyBootstrapEntry } = {
      __teleBotEarlyBootstrap: {
        url: "/api/bootstrap",
        initData: "init-1",
        devBypass: false,
        promise: Promise.resolve({ ok: true }),
      },
    };
    expect(consumeEarlyBootstrap("/api/bootstrap", "init-2", false, winMismatchCreds)).toBeNull();
    expect(consumeEarlyBootstrap("/api/bootstrap", "init-1", true, {
      __teleBotEarlyBootstrap: {
        url: "/api/bootstrap",
        initData: "init-1",
        devBypass: false,
        promise: Promise.resolve({ ok: true }),
      },
    })).toBeNull();
  });
});
