import { describe, expect, test } from "bun:test";
import { createStreamdownMarkdownNormalizer, normalizeStreamdownMarkdown } from "../webapp/src/lib/markdown-preprocess";

describe("normalizeStreamdownMarkdown", () => {
  test("preserves absolute output paths while preserving web images and code", () => {
    const root = "/home/user/project";
    const md = [
      "![今日](./.tele_bot_uploads/a%20b.png)",
      "![今日](file:///home/user/project/.tele_bot_uploads/a%20b.png)",
      "![阅读](/home/user/Downloads/private.png)",
      "![链接](https://example.org/a.png)", "`![示例](./a.png)`",
    ].join("\n");
    const normalized = normalizeStreamdownMarkdown(md, root);
    expect(normalized.split("\n")[0]).toBe(normalized.split("\n")[1]);
    expect(normalized).toContain("![阅读](/home/user/Downloads/private.png)");
    expect(normalized).toContain("![链接](https://example.org/a.png)");
    expect(normalized).toContain("`![示例](./a.png)`");
  });

  test("reuses complete lines while preserving fence state, CRLF, and rewritten tails", () => {
    const normalize = createStreamdownMarkdownNormalizer();
    const chunks = [
      "See [link](file:///tmp/src.ts#L2)\r\n``",
      "`md\r\n[inside](file:///tmp/foo.ts)\r",
      "\n```\r\n\\(x",
      "^2\\)",
    ];
    let text = "";
    for (const chunk of chunks) {
      text += chunk;
      expect(normalize(text)).toBe(normalizeStreamdownMarkdown(text));
    }
    const rewritten = "[new](file:///tmp/new.ts)\r\n";
    expect(normalize(rewritten)).toBe(normalizeStreamdownMarkdown(rewritten));
    expect(normalize("")).toBe("");
  });

  test("rewrites local file:// links into clean inline code citations with optional line ranges", () => {
    const input = [
      "Updated [session.ts](file:///home/tty123/src/session.ts#L41-L78),",
      "[api-reference.md](file:///home/tty123/docs/api-reference.md),",
      "[`router.ts`](file:///home/tty123/src/router.ts#L12),",
      "and [相关实现](file:///home/tty123/src/handlers.ts#L190-L234).",
    ].join(" ");

    const out = normalizeStreamdownMarkdown(input);
    expect(out).toContain("`session.ts:41-78`");
    expect(out).toContain("`api-reference.md`");
    expect(out).toContain("`router.ts:12`");
    expect(out).toContain("相关实现 (`handlers.ts:190-234`)");
    expect(out).not.toContain("file://");
  });

  test("preserves web links, images, inline code, fenced code blocks, and normalizes LaTeX", () => {
    const input = [
      "See [GitHub](https://github.com/yitom486/acp-client) and `keep [a.ts](file:///tmp/a.ts)` and \\(x^2\\).",
      "![pic](file:///tmp/a.png)",
      "```md",
      "[inside-fence.ts](file:///tmp/inside.ts#L1)",
      "```",
    ].join("\n");

    const out = normalizeStreamdownMarkdown(input);
    expect(out).toContain("[GitHub](https://github.com/yitom486/acp-client)");
    expect(out).toContain("`keep [a.ts](file:///tmp/a.ts)`");
    expect(out).toContain("$x^2$");
    expect(out).toContain("![pic](file:///tmp/a.png)");
    expect(out).toContain("[inside-fence.ts](file:///tmp/inside.ts#L1)");
  });

  test("rewrites Codex/Claude bare POSIX paths with :line suffixes while keeping web routes intact", () => {
    const input = [
      "查看 [SDK 会话选项](/home/tty123/projects/montree/docs/api-reference.md:50)",
      "和 [`runner.ts`](/Users/dev/app/src/runner.ts:12-28)",
      "以及 [Web Docs](/docs/getting-started).",
    ].join(" ");

    const outNoRoot = normalizeStreamdownMarkdown(input);
    expect(outNoRoot).toContain("SDK 会话选项 (`api-reference.md:50`)");
    expect(outNoRoot).toContain("`runner.ts:12-28`");
    expect(outNoRoot).toContain("[Web Docs](/docs/getting-started)");
    expect(outNoRoot).not.toContain("/home/tty123/");
    expect(outNoRoot).not.toContain("/Users/dev/");

    const outWithRoot = normalizeStreamdownMarkdown(input, "/home/tty123/projects/montree");
    expect(outWithRoot).toContain("SDK 会话选项 (`docs/api-reference.md:50`)");
  });

  test("shows the report and archive names instead of Codex directives or machine paths in copied replies", () => {
    const root = "/home/user/lexdistill";
    const answer = ["pdf", "zip"].map((ext) =>
      ':codex-file-citation{path="' + root + '/.tele_bot_uploads/LexDistill-Beta-20261217.' + ext + '" purpose="output"}'
    ).join("\n\n");
    const copied = normalizeStreamdownMarkdown(answer, root);
    expect(copied).not.toContain("codex-file-citation");
    expect(copied).not.toContain("/home/");
    expect(copied).not.toContain(".tele_bot_uploads");
    expect(copied).toContain("LexDistill-Beta-20261217.pdf");
    expect(copied).toContain("LexDistill-Beta-20261217.zip");
  });
});
