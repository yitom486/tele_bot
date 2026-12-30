import { describe, expect, test } from "bun:test";
import { inspectHtmlPreview, resolveWorkspaceMarkdownLink, workspacePreviewFormat } from "../webapp/src/lib/workspace-preview";

test("offers attachment previews only for supported workspace formats", () => {
  expect(workspacePreviewFormat("source.md")).toBe("markdown");
  expect(workspacePreviewFormat("view.htm")).toBe("html");
  expect(workspacePreviewFormat("report.html")).toBe("html");
  expect(workspacePreviewFormat("image.PNG")).toBe("image");
  expect(workspacePreviewFormat("target/gp4/demo.MP4")).toBe("video");
  expect(workspacePreviewFormat("demo.mp4.txt")).toBe("text");
  expect(workspacePreviewFormat("brief.txt")).toBe("text");
  expect(workspacePreviewFormat("src/app.tsx")).toBe("code");
  expect(workspacePreviewFormat("sidecars/relay/main.go")).toBe("code");
  expect(workspacePreviewFormat("Dockerfile")).toBe("code");
  expect(workspacePreviewFormat("report.pdf")).toBe("pdf");
  for (const ext of ["mp3", "M4A", "wav", "ogg"]) expect(workspacePreviewFormat("music." + ext)).toBe("audio");
  for (const ext of ["mov", "WebM"]) expect(workspacePreviewFormat("clip." + ext)).toBe("video");
  expect(workspacePreviewFormat("report.pdf.zip")).toBeNull();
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

describe("inspectHtmlPreview", () => {
  test("treats self-contained HTML and external HTTPS scripts as standalone", () => {
    const html = `<!doctype html><html><head>
      <script src="https://cdn.example.com/lib.js"></script>
      <style>body { color: #111; }</style>
    </head><body><h1>Report</h1><script>const x = '<script src="./fake.js"></script>';</script></body></html>`;
    expect(inspectHtmlPreview(html)).toEqual({ kind: "standalone", refs: [] });
  });

  test("detects Vite / SPA unbundled source entry scripts", () => {
    const html = `<!doctype html><html><body><div id="root">Loading…</div><script type="module" src="/src/main.tsx"></script></body></html>`;
    expect(inspectHtmlPreview(html)).toEqual({ kind: "bundler_entry", refs: ["/src/main.tsx"] });
  });

  test("recognizes local images and CSS backgrounds without treating inline data as a file", () => {
    const html = `<style>.cover { background: url('./cover.png') }</style>
      <img src="./figures/one.png"><img loading="lazy" src="data:image/png;base64,AA==">
      <img src="https://example.org/s.png"><script>const example = '<img src="./ignore.jpg">'</script>`;
    expect(inspectHtmlPreview(html)).toEqual({ kind: "local_assets", refs: ["./cover.png", "./figures/one.png"] });
  });

  test("detects local relative JS/CSS assets while ignoring HTML comments", () => {
    const html = `<!doctype html><html><head>
      <!-- <script src="/src/ignored.tsx"></script> -->
      <link rel="stylesheet" href="./styles.css">
      <script src="./app.js"></script>
    </head><body><p>Hello</p></body></html>`;
    expect(inspectHtmlPreview(html)).toEqual({ kind: "local_assets", refs: ["./app.js", "./styles.css"] });
  });
});
