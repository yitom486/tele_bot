import type { MarkdownExtension } from "@tanstack/markdown";

const maxFormula = 8192;

// Parse before Markdown emphasis so subscripts, stars and backslashes reach KaTeX intact.
export const workspaceMath: MarkdownExtension = {
  name: "workspace-math",
  parseBlock({ lines, index, consume }) {
    if (lines[index].trim() !== "$$") return;
    let size = 0;
    for (let i = index + 1; i < lines.length && size <= maxFormula; i++) {
      if (lines[i].trim() === "$$") {
        const formula = lines.slice(index + 1, i).join("\n").trim();
        if (!formula) return;
        consume(i - index + 1);
        return {
          type: "component", name: "formula", tagName: "workspace-formula",
          properties: { formula, display: "block" }, attributes: {}, children: [],
        };
      }
      if (/^\s*(?:`{3,}|~{3,})/.test(lines[i])) return;
      size += lines[i].length + 1;
    }
  },
  inlineParser: {
    markers: "$",
    parse({ source, index }) {
      const block = source[index + 1] === "$";
      const size = block ? 2 : 1;
      const start = index + size;
      if (!block && /\s/.test(source[start] ?? "")) return;
      const limit = Math.min(source.length, start + maxFormula);
      for (let i = start; i < limit; i++) {
        if (source[i] === "\\") { i++; continue; }
        if (!block && source[i] === "\n") return;
        if (source[i] !== "$" || (block && source[i + 1] !== "$")) continue;
        if (!block && (/\s/.test(source[i - 1]) || /\d/.test(source[i + 1] ?? ""))) return;
        const formula = source.slice(start, i).trim();
        if (!formula) return;
        return {
          length: i + size - index,
          node: {
            type: "inlineComponent", name: "formula", tagName: "workspace-formula",
            properties: { formula, display: block ? "block" : "inline" }, attributes: {}, children: [],
          },
        };
      }
    },
  },
};
