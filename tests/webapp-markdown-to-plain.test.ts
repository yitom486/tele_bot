import { describe, expect, test } from "bun:test";
import { markdownToPlainText } from "../webapp/src/lib/markdown-to-plain";

describe("markdownToPlainText", () => {
  test("strips markdown syntax while keeping readable structure, code contents, and tables", () => {
    const md = [
      "### 总结结论",
      "",
      "已完成 **核心修复** 与 `app.ts` 瘦身，详见 [GitHub](https://github.com/yitom486/tele_bot) 和 [路由](/home/tty123/proj/src/app.ts:42)。",
      "",
      "- [x] 历史消息冻结",
      "- 普通要点 *强调*",
      "",
      "> 引用说明",
      "",
      "| 项 | 结果 |",
      "| :--- | :--- |",
      "| 速度 | **快很多** |",
      "",
      "```ts",
      "const x = 1;",
      "```",
    ].join("\n");

    const plain = markdownToPlainText(md);
    expect(plain).toContain("总结结论");
    expect(plain).not.toContain("###");
    expect(plain).toContain("已完成 核心修复 与 app.ts 瘦身");
    expect(plain).toContain("GitHub (https://github.com/yitom486/tele_bot)");
    expect(plain).toContain("路由 (app.ts:42)");
    expect(plain).not.toContain("/home/tty123/");
    expect(plain).toContain("☑ 历史消息冻结");
    expect(plain).toContain("• 普通要点 强调");
    expect(plain).toContain("引用说明");
    expect(plain).toContain("项 | 结果");
    expect(plain).toContain("速度 | 快很多");
    expect(plain).not.toContain(":---");
    expect(plain).toContain("const x = 1;");
    expect(plain).not.toContain("```");
  });
});
