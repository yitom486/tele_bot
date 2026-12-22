import { expect, test } from "bun:test";
import { parseMarkdown } from "@tanstack/markdown/parser";
import { workspaceMath } from "../src/lib/workspace-math";
import { normalizeWorkspaceMath } from "../src/lib/markdown-preprocess";

function formulas(md: string) {
  const result = parseMarkdown(normalizeWorkspaceMath(md), { allowHtml: false, extensions: [workspaceMath] });
  return result.children.flatMap(block => {
    if (block.type === "component") return [block.properties];
    if (block.type !== "paragraph") return [];
    return block.children.flatMap(node => node.type === "inlineComponent" ? [node.properties] : []);
  });
}

test("workspace equations support paired LaTeX delimiters and literal subscripts", () => {
  expect(formulas("公式 $a_i*b_j$、\\(a^2\\)\n\n\\[x+y\\]\n\n$$\n\\sum_i i\n$$")).toEqual([
    { formula: "a_i*b_j", display: "inline" }, { formula: "a^2", display: "inline" },
    { formula: "x+y", display: "block" }, { formula: "\\sum_i i", display: "block" },
  ]);
});

test("workspace math leaves prices, escapes, ordinary code and links intact", () => {
  const source = [
    "$5 and $10", "\\$x\\$", "\x60$x$\x60", "\x60\\(raw\\)\x60",
    "~~~ts\nconst formula = '\\[x\\]'; // $x$\n~~~", "[文件](/src/main.ts#L10)",
  ].join("\n\n");
  expect(formulas(source)).toEqual([]);
  expect(normalizeWorkspaceMath(source)).toBe(source);
});

test("workspace display math can contain lines that resemble Markdown lists", () => {
  expect(formulas("\\[\na^2\n- b^2\n\\]")).toEqual([{ formula: "a^2\n- b^2", display: "block" }]);
});
