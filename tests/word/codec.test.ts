// The container, the XML reader, inline Markdown, and reading and creating .docx.
import { describe, expect, test } from "bun:test";
import { parseInline, render, same, type Atom } from "../../src/docx/inline.ts";
import { createDocx, toMarkdown } from "../../src/docx/create.ts";
import { readWord } from "../../src/docx/read.ts";
import { bindSnapshot } from "../../src/docx/sync.ts";
import { differences, mdUnits } from "../../src/docx/units.ts";
import { escapeXml, parsePart, splice } from "../../src/docx/xml.ts";
import { readZip, writeZip, ZIP_LIMITS } from "../../src/docx/zip.ts";
import { splitFrontMatter } from "../../src/markdown.ts";
import { CHAPTER, docx, newEntry, p, part, t } from "./make.ts";

const body = splitFrontMatter(CHAPTER)[1];

describe("zip", () => {
  test("rewriting keeps every entry's compressed bytes", () => {
    const entries = readZip(createDocx(CHAPTER));
    const again = readZip(writeZip(entries));
    expect(again.map((e) => [e.name, Buffer.from(e.packed).toString("hex")])).toEqual(
      entries.map((e) => [e.name, Buffer.from(e.packed).toString("hex")]));
  });

  test("damaged, cut, oversized and doubled archives are refused", () => {
    const good = createDocx(CHAPTER);
    expect(() => readZip(good.subarray(0, good.length - 40))).toThrow("damaged");
    expect(() => readZip(Buffer.from("not a zip at all, only some text"))).toThrow("damaged");
    const flipped = Buffer.from(good);
    flipped[80] = flipped[80]! ^ 0xff;
    expect(() => readZip(flipped)).toThrow("damaged");
    expect(() => readZip(good, { ...ZIP_LIMITS, entryBytes: 100 })).toThrow("size limit");
    expect(() => readZip(good, { ...ZIP_LIMITS, entries: 2 })).toThrow("too many");
    expect(() => readZip(writeZip([newEntry("a", "1"), newEntry("a", "2")]))).toThrow("two entries");
  });

  const withComment = (zip: Buffer, comment: Buffer) => {
    zip.writeUInt16LE(comment.length, zip.length - 2);
    return Buffer.concat([zip, comment]);
  };

  test("an end record comment beginning with an end record signature is skipped", () => {
    const good = createDocx(CHAPTER);
    const tricky = withComment(Buffer.from(good), Buffer.concat([Buffer.from([0x50, 0x4b, 0x05, 0x06]), Buffer.alloc(30, 0x41)]));
    expect(readZip(tricky).map((e) => e.name)).toEqual(readZip(good).map((e) => e.name));
  });

  test("a plain end record comment still reads", () => {
    const good = createDocx(CHAPTER);
    const plain = withComment(Buffer.from(good), Buffer.from("a plain comment"));
    expect(readZip(plain).map((e) => e.name)).toEqual(readZip(good).map((e) => e.name));
  });
});

describe("xml", () => {
  test("offsets name the source, and a splice changes only its range", () => {
    const source = '<?xml version="1.0"?>\n<a x="1 &amp; 2"><!-- note --><b>one</b><b/>tail</a>';
    const root = parsePart(source);
    const [first, second] = root.children.filter((c) => typeof c !== "string") as ReturnType<typeof parsePart>[];
    expect(source.slice(first!.start, first!.end)).toBe("<b>one</b>");
    expect(source.slice(second!.start, second!.end)).toBe("<b/>");
    expect(root.attrs.x).toBe("1 & 2");
    expect(splice(source, [{ start: first!.inner, end: first!.close, text: "two" }])).toBe(source.replace("one", "two"));
  });

  test("document types, unknown entities and broken markup are refused", () => {
    for (const bad of ['<!DOCTYPE a [<!ENTITY x "y">]><a>&x;</a>', "<a>&x;</a>", "<a><b></a>", "<a/><a/>", "<a>".repeat(300)])
      expect(() => parsePart(bad)).toThrow();
  });
});

describe("inline Markdown", () => {
  const plain = (md: string) => parseInline(md).map((a) => a.c).join("");

  test("markers, escapes, underscores in words and code stay as text", () => {
    expect(plain('[@a_b page="*4*"] and snake_case and `*x*`')).toBe('[@a_b page="*4*"] and snake_case and `*x*`');
    expect(plain("a \\* b * c")).toBe("a * b * c");
    expect(parseInline("see[^n1].").filter((a) => a.fn === "n1")).toHaveLength(1);
  });

  test("the rule of three keeps strong around emphasis as written", () => {
    const flags = (md: string) => parseInline(md).map((a) => `${a.c}${+a.b}${+a.i}`).join("");
    expect(flags("**a*b***")).toBe("a10b11");
    expect(flags(render(parseInline("**a*b***")))).toBe("a10b11");
  });

  test("characters XML 1.0 cannot hold are dropped before escaping", () => {
    expect(escapeXml("a\u0001b\uFFFE")).toBe("ab");
    expect(escapeXml("a\tb\n<&\"")).toBe("a\tb\n&lt;&amp;&quot;");
  });

  test("emphasis spellings and nesting compare alike", () => {
    expect(same("_one_ __two__", "*one* **two**")).toBe(true);
    expect(same("***both*** here", "**_both_** here")).toBe(true);
    expect(same("*one*", "one")).toBe(false);
    expect(same("[the book](http://a.example)", "the book")).toBe(false);
    expect(same("a  `code`  span", "a \\`code\\` span")).toBe(true);
  });

  const key = (list: Atom[]) => list.map((a) => a.c + (/\s/.test(a.c) ? "" : `${+a.b}${+a.i}`)).join("");
  function random(seed: number) {
    return (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  }

  test("formatting on whole words always survives render and parse", () => {
    const next = random(7);
    const words = ["a", "word", "x_y", "*", "_", "\\", "[1]", ".", "<b>", '"q"', "5*4", "(see)"];
    for (let round = 0; round < 3000; round++) {
      const atoms: Atom[] = [];
      for (let n = 0; n <= next(7); n++) {
        const style = { b: next(3) === 0, i: next(3) === 0 };
        if (n) atoms.push({ c: " ", b: false, i: false });
        for (const c of words[next(words.length)]!) atoms.push({ c, ...style });
      }
      let unsaid = false;
      const md = render(atoms, () => (unsaid = true));
      expect([md, unsaid, key(parseInline(md))]).toEqual([md, false, key(atoms)]);
    }
  });

  test("any formatting keeps its characters, and says so when Markdown cannot hold it", () => {
    const next = random(11);
    const alphabet = ["a", "b", "word", " ", " ", "*", "_", "\\", "[", "]", ".", "<", "x_y", '"'];
    for (let round = 0; round < 3000; round++) {
      const atoms: Atom[] = [];
      for (let run = 0; run <= next(4); run++) {
        const style = { b: next(3) === 0, i: next(3) === 0 };
        for (let k = 0; k <= next(5); k++) for (const c of alphabet[next(alphabet.length)]!) atoms.push({ c, ...style });
      }
      let unsaid = false;
      const md = render(atoms, () => (unsaid = true));
      const got = parseInline(md);
      expect([md, got.map((a) => a.c).join("")]).toEqual([md, atoms.map((a) => a.c).join("")]);
      if (!unsaid) expect([md, key(got)]).toEqual([md, key(atoms)]);
    }
  });
});

describe("create and read", () => {
  test("a created file says what the Markdown says", () => {
    const word = readWord(createDocx(CHAPTER));
    expect(word.units.map((u) => u.kind)).toEqual([
      "heading", "paragraph", "quote", "quote", "item", "item", "item", "item", "row", "row", "row", "paragraph", "footnote",
    ]);
    const { word: bound } = bindSnapshot(body, createDocx(CHAPTER), "x");
    expect(differences(mdUnits(body), bound.units)).toEqual([]);
    expect(bound.units.at(-1)).toMatchObject({ kind: "footnote", label: "dates" });
    expect(bound.units.filter((u) => u.ordered).length).toBe(2);
  });

  test("creating is deterministic", () => {
    expect(createDocx(CHAPTER).equals(createDocx(CHAPTER))).toBe(true);
  });

  test("a footnote Word cannot hold is refused", () => {
    expect(() => createDocx("a[^1] b[^1]\n\n[^1]: x\n")).toThrow("twice");
    expect(() => createDocx("a\n\n[^1]: x\n")).toThrow("never referred");
  });

  test("import gives Markdown that binds to the same file", () => {
    const bytes = createDocx(CHAPTER);
    const md = toMarkdown(readWord(bytes));
    expect(() => bindSnapshot(md, bytes, "x")).not.toThrow();
    const odd = docx(["# not a heading", "- not a list", "1. not numbered", "> not a quote", "| not a row", "--- ", "a *star*"].map((s) => p(t(s))).join(""));
    const imported = toMarkdown(readWord(odd));
    expect(mdUnits(imported).map((u) => u.kind)).toEqual(Array(7).fill("paragraph"));
    expect(() => bindSnapshot(imported, odd, "x")).not.toThrow();
  });

  test("split runs, proofing marks, hyperlinks and content controls read as one text", () => {
    const word = readWord(docx(p(
      `${t("The mo")}<w:proofErr w:type="spellStart"/>${t("le was ")}<w:sdt><w:sdtPr><w:tag w:val="c1"/></w:sdtPr><w:sdtContent>${t("[@key")}${t(" page=“4”]")}</w:sdtContent></w:sdt>${t(" ")}${t("rebuilt ", "<w:i/>")}${t("twice", "<w:i/>")}${t(".")}`)));
    expect(word.units[0]!.text).toBe('The mole was [@key page="4"] *rebuilt twice*.');
  });

  test("curly quotation marks outside markers stay curly", () => {
    expect(readWord(docx(p(t("He said “no” [@k prefix=“see “here””].")))).units[0]!.text).toContain("He said “no”");
  });

  test("pending changes are left out of insertions and kept in deletions", () => {
    const word = readWord(docx(p(
      `${t("The wall was ")}<w:del w:id="1" w:author="A"><w:r><w:delText>old</w:delText></w:r></w:del><w:ins w:id="2" w:author="A">${t("new")}</w:ins>${t(".")}`)));
    expect(word.units[0]!.text).toBe("The wall was old.");
    expect(word.places[0]!.locked).toBe("a pending tracked change");
    expect(word.notes.join()).toContain("2 pending tracked change");
  });

  test("content with no Markdown form is reported and left out", () => {
    const word = readWord(docx(
      p("<m:oMath><m:r><m:t>x</m:t></m:r></m:oMath>" + t(" is the mean.")) + p("<w:r><w:drawing/></w:r>") +
      `<w:sdt><w:sdtPr><w:docPartObj/></w:sdtPr><w:sdtContent>${p(t("Contents"))}</w:sdtContent></w:sdt>` + p(t("Kept."))));
    expect(word.units.map((u) => u.text)).toEqual(["Kept."]);
    expect(word.notes.join(" ")).toContain("an equation");
    expect(word.notes.join(" ")).toContain("picture");
  });

  test("macros and other forms of the format are refused", () => {
    const entries = readZip(createDocx("x\n"));
    expect(() => readWord(writeZip([...entries, newEntry("word/vbaProject.bin", "m")]))).toThrow("macros");
    const strict = part(createDocx("x\n")).replace("http://schemas.openxmlformats.org/wordprocessingml/2006/main", "http://purl.oclc.org/ooxml/wordprocessingml/main");
    expect(() => readWord(docx("", { "word/document.xml": strict }))).toThrow("does not read");
  });
});

test("a generated table of contents is not read as the author's text", () => {
  const bytes = docx(p(t("Harbours 3"), "TOC1") + p(t("Moles 4"), "TOC2") + p(t("The text.")));
  expect(readWord(bytes).units.map((u) => u.text)).toEqual(["The text."]);
});
