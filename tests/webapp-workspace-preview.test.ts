import { describe, expect, test } from "bun:test";
import { resolveWorkspaceMarkdownLink, workspacePreviewFormat } from "../webapp/src/lib/workspace-preview";

test("offers attachment previews only for supported workspace formats", () => {
  expect(workspacePreviewFormat("source.md")).toBe("markdown");
  expect(workspacePreviewFormat("view.htm")).toBe("html");
  expect(workspacePreviewFormat("image.PNG")).toBe("image");
  expect(workspacePreviewFormat("brief.txt")).toBe("text");
  expect(workspacePreviewFormat("report.pdf")).toBeNull();
  expect(workspacePreviewFormat("report.html.zip")).toBeNull();
});

describe("workspace Markdown links", () => {
  test("resolves local files and heading anchors relative to the opened file", () => {
    expect(resolveWorkspaceMarkdownLink("docs/README.md", "../notes/my%20file.md#使用方法")).toEqual({
      kind: "file", path: "notes/my file.md", fragment: "使用方法",
    });
    expect(resolveWorkspaceMarkdownLink("docs/README.md", "/src/index.ts")).toEqual({
      kind: "file", path: "src/index.ts", fragment: "",
    });
    expect(resolveWorkspaceMarkdownLink("docs/README.md", "#%E6%A6%82%E8%A7%88")).toEqual({
      kind: "anchor", fragment: "概览",
    });
  });

  test("allows ordinary web links and rejects executable or escaping targets", () => {
    expect(resolveWorkspaceMarkdownLink("README.md", "https://example.org/docs")).toEqual({
      kind: "external", href: "https://example.org/docs",
    });
    for (const href of [
      "javascript:alert(1)", "java%73cript:alert(1)", "file:///etc/passwd",
      "//example.org/docs", "../outside.md", "%2E%2E/outside.md", "foo%5c../outside.md",
    ]) {
      expect(resolveWorkspaceMarkdownLink("README.md", href)).toBeNull();
    }
  });
});
