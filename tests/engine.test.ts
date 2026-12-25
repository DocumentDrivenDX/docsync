// Parsing, patching, merging and markers. The first group ports draftsync's tests.
import { describe, expect, test } from "bun:test";
import { escapeFootnotes, hasFormatting, literal } from "../src/markers.ts";
import { applyText, parse, patchWords, prepare, Refused, splitFrontMatter, type Op } from "../src/markdown.ts";
import { opcodes } from "../src/difflib.ts";
import { Conflicted, merge3 } from "../src/merge.ts";
import { parseXml, XmlError } from "../src/xml.ts";

const DOC = `---
id: X-1
---
# Title

A paragraph that is hard wrapped at about
sixty columns, with a citation [1] and a
link [[tech-spike]] and pg_cron.

| a | b |
|---|---|
| one | two words |
| three | four |

- first item that
  continues here
- second item

1. Source one
2. Source two

\`\`\`
code stays
\`\`\`
`;

const apply = (text: string, ...ops: Op[]) => applyText(text, ops);
const unwrapped =
  "A paragraph that is hard wrapped at about sixty columns, with a citation [1] and a link [[tech-spike]] and pg_cron.";

describe("ported from draftsync", () => {
  test("blocks are parsed in order", () => {
    expect(parse(splitFrontMatter(DOC)[1]).blocks.map((b) => b.kind)).toEqual(
      ["heading", "paragraph", "row", "row", "row", "item", "item", "item", "item", "other"],
    );
  });

  test("front matter is never patched", () => {
    const out = apply(DOC, { op: "replace", block: 0, text: "New title" });
    expect(out.startsWith(DOC.split("# Title")[0]!)).toBe(true);
    expect(out).toContain("# New title");
  });

  test("a replace keeps untouched wrapping, and identical text changes nothing", () => {
    expect(apply(DOC, { op: "replace", block: 1, text: unwrapped.replace("[1]", "[2]") })).toBe(
      DOC.replace("citation [1]", "citation [2]"),
    );
    expect(apply(DOC, { op: "replace", block: 1, text: unwrapped })).toBe(DOC);
  });

  test("table cells and rows", () => {
    const out = apply(DOC,
      { op: "replace", block: 3, cell: 1, text: "two" },
      { op: "insert", after: 3, kind: "row", cells: ["x", "y"] },
      { op: "delete", block: 4 });
    expect(out).toContain("| one | two |\n| x | y |\n\n- first");
    expect(() => apply(DOC, { op: "replace", block: 2, text: "x" })).toThrow(Refused);
    expect(apply("| H1 | H2 |\n|----|----|\n| a | b |\n", { op: "insert", after: 0, kind: "row", cells: ["x", "y"] }))
      .toBe("| H1 | H2 |\n|----|----|\n| x | y |\n| a | b |\n");
    expect(apply("| a b | c d |\n", { op: "replace", block: 0, cell: 0, text: "a x" }, { op: "replace", block: 0, cell: 1, text: "c y" }))
      .toBe("| a x | c y |\n");
  });

  test("a table goes with its separator, and a lone header is refused", () => {
    const table = "intro\n\n| H1 | H2 |\n|----|----|\n| a | b |\n";
    expect(apply(table, { op: "delete", block: 1 }, { op: "delete", block: 2 })).not.toContain("|");
    expect(() => apply(table, { op: "delete", block: 1 })).toThrow("header row");
  });

  test("list items", () => {
    expect(apply(DOC, { op: "replace", block: 5, text: "first item that continues right here" }))
      .toContain("- first item that\n  continues right here\n- second item");
    expect(apply(DOC, { op: "insert", after: 6, kind: "item", like: 5, text: "inserted item" }))
      .toContain("- second item\n- inserted item\n");
    expect(() => apply(DOC, { op: "delete", block: 7 })).toThrow("renumber");
    expect(() => apply(DOC, { op: "insert", after: 7, kind: "item", text: "x" })).toThrow("renumbering");
    expect(apply(DOC, { op: "insert", after: 8, kind: "item", text: "Source three" }))
      .toContain("2. Source two\n3. Source three\n");
  });

  test("inserted blocks keep their order and spacing", () => {
    expect(apply(DOC, { op: "insert", after: 1, text: "First." }, { op: "insert", after: 1, kind: "heading", level: 2, text: "Second" }))
      .toContain("pg_cron.\n\nFirst.\n\n## Second\n\n| a | b |");
    expect(apply("## H\ntext here\n", { op: "insert", after: 0, text: "NEW" })).toBe("## H\n\nNEW\n\ntext here\n");
    expect(apply(DOC, { op: "delete", block: 1 })).toContain("# Title\n\n| a | b |");
  });

  test("bad blocks and operations are refused", () => {
    for (const ops of [
      [{ op: "replace", block: 9, text: "x" }],
      [{ op: "replace", block: 99, text: "x" }],
      [{ op: "delete", block: 1 }, { op: "replace", block: 1, text: "x" }],
      [{ op: "replace", block: 1, text: "x" }, { op: "delete", block: 1 }],
      [{ op: "replace", block: 1, text: 5 }],
      [{ op: "insert", after: 1, kind: "row", cells: null }],
      [{ op: "delete", block: true }],
      [{ op: "move", block: 1 }],
      [1],
    ])
      expect(() => applyText(DOC, ops)).toThrow(Refused);
    expect(() => apply("plain\n", { op: "replace", block: 0, text: "# now heading" })).toThrow(Refused);
    expect(() => apply("plain\n", { op: "insert", after: 0, text: "- a list now" })).toThrow(Refused);
    expect(() => applyText("a\r\n", [])).toThrow("CRLF");
  });

  test("patching words keeps spaces, escapes and pipes", () => {
    expect(patchWords("text here", "New text here")).toBe("New text here");
    expect(patchWords("   indented para text", "indented para text now")).toBe("   indented para text now");
    expect(apply("| a \\| b c | z |\n", { op: "replace", block: 0, cell: 0, text: "a | b d" })).toBe("| a \\| b d | z |\n");
    expect(apply("Use \\*args and 2 \\* 3 here.\n", { op: "replace", block: 0, text: "Use *args and 2 * 3 there." }))
      .toBe("Use \\*args and 2 \\* 3 there.\n");
  });

  test("merge keeps both sides and stops where they clash", () => {
    expect(merge3("one two three", "one 2 three", "one two 3").text).toBe("one 2 3");
    expect(() => merge3("a title", "a header", "a heading")).toThrow(Conflicted);
    expect(merge3("a title", "a header", "a heading", "theirs").text).toBe("a heading");
    expect(merge3("a title", "a header", "a heading", "ours").conflicts).toHaveLength(1);
  });
});

const QUOTED = `Before.

> First quoted line,
> second quoted line.
>
> Another paragraph.
{.quote}

After.
`;

describe("block quotes", () => {
  test("each quoted paragraph is a block, and the attribute line is not", () => {
    expect(parse(QUOTED).blocks.map((b) => b.kind)).toEqual(["paragraph", "quote", "quote", "paragraph"]);
  });

  test("an edit keeps the quote marks, wrapping and attribute line", () => {
    expect(apply(QUOTED, { op: "replace", block: 1, text: "First quoted line, second changed line." }))
      .toBe(QUOTED.replace("second quoted", "second changed"));
  });

  test("deleting one paragraph leaves a whole quote; deleting all removes it", () => {
    expect(apply(QUOTED, { op: "delete", block: 1 })).toBe("Before.\n\n> Another paragraph.\n{.quote}\n\nAfter.\n");
    expect(apply(QUOTED, { op: "delete", block: 2 }))
      .toBe("Before.\n\n> First quoted line,\n> second quoted line.\n{.quote}\n\nAfter.\n");
    expect(apply(QUOTED, { op: "delete", block: 1 }, { op: "delete", block: 2 })).toBe("Before.\n\nAfter.\n");
  });

  test("insertions go inside the quote or after the whole of it", () => {
    expect(apply(QUOTED, { op: "insert", after: 2, kind: "quote", text: "Third." }))
      .toContain("> Another paragraph.\n>\n> Third.\n{.quote}\n");
    expect(apply(QUOTED, { op: "insert", after: 2, text: "Outside." })).toContain("{.quote}\n\nOutside.\n\nAfter.");
    expect(() => apply(QUOTED, { op: "insert", after: 1, text: "Inside." })).toThrow("inside the quote");
    expect(apply(QUOTED, { op: "insert", after: 0, kind: "blockquote", paragraphs: ["New.", "More."] }))
      .toStartWith("Before.\n\n> New.\n>\n> More.\n\n> First");
  });

  test("a quote with structure or a lazy line is not edited", () => {
    for (const text of ["> - a list\n> item\n", "> > nested\n", "> quoted\nlazy line\n"]) {
      expect(parse(text).blocks.map((b) => b.kind)).toEqual(["other"]);
      expect(() => apply(text, { op: "replace", block: 0, text: "x" })).toThrow(Refused);
    }
  });
});

describe("markers", () => {
  test("nothing inside a citation, footnote or attribute list is escaped", () => {
    for (const text of [
      '[@van_der_hoek_1911 page="14"; @quist_1902 prefix="see *also* "]',
      "a note.[^n_1]",
      '[words]{.quote cite="1" x="_a_"}',
      "# Title {#sec_one}",
      "snake_case and two__marks",
      "a < b",
    ])
      expect(literal(text)).toBe(text);
  });

  test("text a doc holds literally is escaped where Markdown would read it", () => {
    expect(literal("*stars* _under_ `tick` <tag> a\\b")).toBe("\\*stars\\* \\_under\\_ \\`tick\\` \\<tag> a\\\\b");
  });

  test("formatting is told apart from markers", () => {
    for (const text of ['[@a_b page="1"]', "[x]{.claim ids=\"clm-a\"}", "[^n1]", "snake_case", "\\[bracket\\]"])
      expect(hasFormatting(text)).toBe(false);
    for (const text of ["*a*", "_a_", "`a`", "[a](http://x)", "<br>", "**a**"]) expect(hasFormatting(text)).toBe(true);
  });

  test("footnotes become literal text outside code", () => {
    expect(escapeFootnotes("a[^1] and `[^2]`")).toBe("a\\[\\^1\\] and `[^2]`");
  });

  test("footnote definitions on adjacent lines are separate blocks", () => {
    const text = "[^a]: one\n    more\n[^b]: two\n";
    expect(parse(text).blocks).toHaveLength(2);
    expect(prepare(text)).toBe("\\[\\^a\\]: one more\n\n\\[\\^b\\]: two\n");
    expect(apply(text, { op: "replace", block: 1, text: "[^b]: three" })).toBe("[^a]: one\n    more\n[^b]: three\n");
  });

  test("prepare drops front matter and quote attribute lines and unwraps", () => {
    expect(prepare("---\nid: x\n---\n" + QUOTED))
      .toBe("Before.\n\n> First quoted line, second quoted line.\n>\n> Another paragraph.\n\nAfter.\n");
  });
});

describe("XML", () => {
  test("reads attributes in either quote and decodes entities", () => {
    expect(parseXml(`<a x='1 &lt; 2' y="&#x41;"><b/>t &amp; u</a>`)).toEqual({
      tag: "a", attrs: { x: "1 < 2", y: "A" }, children: [{ tag: "b", attrs: {}, children: [] }, "t & u"],
    });
  });

  test("refuses document types, unknown entities and broken input", () => {
    for (const xml of ['<!DOCTYPE a><a/>', "<a>&nbsp;</a>", "<a>&constructor;</a>", "<a>&__proto__;</a>", "<a>&toString;</a>", "<a>", "<a></b>", "<a/><b/>", "<a>x & y</a>"])
      expect(() => parseXml(xml)).toThrow(XmlError);
  });

  test("still decodes a predefined entity", () => {
    expect(parseXml("<a>&amp;</a>")).toEqual({ tag: "a", attrs: {}, children: ["&"] });
  });
});

test("the matcher does not junk popular words, as SequenceMatcher with autojunk off does not", () => {
  const many = Array<string>(300).fill("the");
  expect(opcodes(many, many)).toEqual([["equal", 0, 300, 0, 300]]);
});
