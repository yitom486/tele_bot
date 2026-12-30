import { describe, expect, test } from "bun:test";
import { formatFileCitations } from "../src/shared/file-citations";
import { prepareReaderCitations, normalizeStreamdownMarkdown } from "../webapp/src/lib/markdown-preprocess";
import { markdownToPlainText } from "../webapp/src/lib/markdown-to-plain";

const root = "/home/user/repo";
function cite(path: string) {
  return ':codex-file-citation{path="' + path + '" purpose="output"}';
}

describe("Codex workspace file citations", () => {
  test("keeps absolute output links distinct across directories and normalizes file URLs once", () => {
    const png = "/home/user/.local/state/reports/主题 1.png";
    const html = "/tmp/reports/index.html";
    const md = "![主题](file://" + encodeURI(png) + ") [报告](" + html + ") " + cite("/tmp/other/index.html");
    const parsed = prepareReaderCitations(md, root);
    expect(parsed.referencedFiles.map(f => f.relPath)).toEqual([png, html]);
    expect([...parsed.files.values()].map(f => f.relPath)).toEqual(["/tmp/other/index.html"]);
    expect(normalizeStreamdownMarkdown(md, root)).toContain("![主题](" + encodeURI(png) + ")");
  });

  test("standalone and inline citations keep literal paths and never put them in link targets", () => {
    const name = "验收 {新} #1 (最终版) 100%20完整.pdf";
    const input = [
      cite(root + "/.tele_bot_uploads/" + name),
      "正文 ::codex-file-citation{purpose='output' path='file:///home/user/repo/%E6%A0%B7%E4%BE%8B%20A.zip'}。",
      cite(".tele_bot_uploads/" + name), cite("./样例 A.zip"), "[目录](#tele-file-0)",
    ].join("\r\n");
    const { markdown, files } = prepareReaderCitations(input, root);
    expect([...files.values()].map((f) => f.relPath)).toEqual([".tele_bot_uploads/" + name, "样例 A.zip"]);
    expect(files.has("#tele-file-0")).toBeFalse();
    expect(markdown).toContain("正文 [附件](");
    expect(markdown).toContain("[目录](#tele-file-0)");
    expect(markdown).not.toContain(".tele_bot_uploads");
    for (const copy of [formatFileCitations(input), markdownToPlainText(input), normalizeStreamdownMarkdown(input)]) {
      expect(copy).toContain(name);
      expect(copy).toContain("样例 A.zip");
      expect(copy).not.toContain("codex-file-citation");
      expect(copy).not.toContain("/home/");
    }
  });

  test("literal code examples survive beside real citations", () => {
    const tag = cite("./example.zip");
    const example = [
      "`" + tag + "`", "``literal ` " + tag + "``",
      "````md", "```", tag, "````", "> ~~~", "> " + tag, "> ~~~",
    ].join("\n");
    const prepared = prepareReaderCitations(example + "\n" + cite("./real.pdf"), root);
    expect(prepared.markdown.startsWith(example)).toBeTrue();
    expect([...prepared.files.values()].map((f) => f.relPath)).toEqual(["real.pdf"]);
    expect(formatFileCitations(example)).toBe(example);
  });

  test("malformed or unsupported directives cannot turn into actions", () => {
    for (const path of [
      root + "-copy/secrets", "../private.pdf", "./../private.pdf", root + "/a/../../private.pdf",
      "https://host/file.pdf", "file://host/file.pdf", "file:///home/user/repo/%2e%2e/file.pdf",
      "file:///home/user/repo/%00x", "C:/repo/file.pdf", "//host/file.pdf", "a//file.pdf", "x\u202efdp.exe",
    ]) {
      const result = prepareReaderCitations(cite(path), root);
      expect(result.files.size).toBe(0);
      expect(result.markdown).not.toContain(path);
    }
    expect(prepareReaderCitations(cite(root + "/private.pdf")).files.size).toBe(0);
    expect(prepareReaderCitations(cite("./a").replace('"output"', '"input"'), root).files.size).toBe(0);
    const invalid = ':codex-file-citation{path="first" path="/home/user/repo/second"}';
    expect(prepareReaderCitations(invalid, root).files.size).toBe(0);
    expect(formatFileCitations(invalid)).not.toContain(root);
  });

  test("every streaming prefix hides partial attributes and keeps file operations disabled", () => {
    for (const tag of [cite(root + "/.tele_bot_uploads/{reports}/secret.pdf"),
      ':codex-file-citation{\n  purpose="output"\n  path="' + root + '/.tele_bot_uploads/file.zip"\n}']) {
      for (let i = ":codex-".length; i <= tag.length; i++) {
        const { files, markdown } = prepareReaderCitations("开头 " + tag.slice(0, i), root, true);
        expect(files.size).toBe(0);
        expect(markdown).not.toMatch(/codex-|purpose=|path=|\/home|\.tele_bot_uploads|\/secret/);
      }
      expect(prepareReaderCitations(tag, root).files.size).toBe(1);
    }
  });

  test("the gallery and ordinary file links share the action limit with output cards", () => {
    const input = [cite("./shot.png"), "![截图](./shot.png)", "[下载](./shot.png)",
      ...Array.from({ length: 20 }, (_, i) => "[文档](./" + i + ".md)")];
    const { files, footerFiles, referencedFiles } = prepareReaderCitations(input.join("\n"), root);
    expect(files.size + footerFiles.length).toBe(12);
    expect(footerFiles.some((file) => file.fileName === "shot.png")).toBeFalse();
    expect(referencedFiles[0].imageAlt).toBe("截图");
  });

  test("a malicious label cannot inject a second link or an image", () => {
    const tag = cite(root + "/`![bad](x)`.pdf");
    const { markdown, files } = prepareReaderCitations(tag, root);
    expect(markdown).not.toContain("![bad]");
    expect(files.size).toBe(1);
    expect(files.values().next().value?.fileName).toBe("`![bad](x)`.pdf");
    expect(prepareReaderCitations(Array.from({ length: 20 }, (_, i) => cite("./" + i)).join("\n"), root).files.size).toBe(12);
  });
});
