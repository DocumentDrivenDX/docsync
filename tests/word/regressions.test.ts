// Ways text was lost or damaged in an earlier draft, found in review before the
// first release, and a randomized check that neither side's words go missing.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeInRepo } from "../../src/binding.ts";
import { createDocx } from "../../src/docx/create.ts";
import { readWord } from "../../src/docx/read.ts";
import type { Snapshot } from "../../src/docx/state.ts";
import { bindSnapshot, pull, push } from "../../src/docx/sync.ts";
import { mdUnits } from "../../src/docx/units.ts";
import { edit, part, swap } from "./make.ts";

function start(md: string, bytes: Buffer = createDocx(md)) {
  return { md, bytes, snapshot: bindSnapshot(md, bytes, "x").snapshot as Snapshot };
}
const paragraph = (xml: string, text: string) => xml.match(/<w:p>(?:(?!<\/w:p>).)*<\/w:p>/g)!.find((x) => x.includes(text))!;
const plain = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
const texts = (bytes: Uint8Array) => readWord(bytes).units.map((u) => u.cells?.join("|") ?? u.text);

const FOUR = "Apples ripen slowly in cold orchards.\n\nBridges carried freight over muddy rivers.\n\nClerks copied every deed by candlelight.\n\nDockers struck twice during that winter.\n";

describe("matching blocks", () => {
  test("a co-author's new paragraph is never overwritten because of where it stands", () => {
    const s = start(FOUR);
    const bytes = edit(s.bytes, (x) => {
      const moved = paragraph(x, "Bridges");
      return x.replace(moved, plain("Reviewer: a wholly new remark of mine.")).replace("<w:sectPr", `${moved}<w:sectPr`);
    });
    const out = push(s.snapshot, FOUR.replace("muddy", "wide"), bytes, "ours");
    expect(texts(out.docx!)).toContain("Reviewer: a wholly new remark of mine.");
    expect(texts(out.docx!).filter((t) => t.startsWith("Bridges"))).toEqual(["Bridges carried freight over wide rivers."]);
  });

  test("a move in the file is reported, and nothing is deleted or doubled", () => {
    const s = start(FOUR);
    const lines = FOUR.trimEnd().split("\n\n");
    const moved = [lines[3], lines[0], lines[1], lines[2]].join("\n\n") + "\n";
    const out = push(s.snapshot, moved, s.bytes, "ours");
    expect(out.docx).toBeUndefined();
    expect(out.report.join()).toContain("moved");
    expect(out.snapshot.markdown).toBe(FOUR);
  });

  test("a removal and the addition that replaces it are written together or not at all", () => {
    const s = start(FOUR);
    const next = FOUR.replace("Bridges carried freight over muddy rivers.", "See [the register](https://example.org/r), which says nothing of the kind.");
    const out = push(s.snapshot, next.replace("Apples ripen slowly in cold orchards.\n\nSee", "Apples ripen slowly in cold orchards.\n\n## Part two\n\nSee"), s.bytes, "ours");
    expect(texts(out.docx ?? s.bytes)).toContain("Bridges carried freight over muddy rivers.");
    expect(texts(out.docx ?? s.bytes)).not.toContain("## Part two");
  });

  test("a paragraph rewritten in Word is not combined with an edit of the old one", () => {
    const md = "Silt ship stair cargo tide.\n\nThe end.\n";
    const s = start(md);
    const bytes = swap(s.bytes, "Silt ship stair cargo tide.", "Stair cargo wall rope.");
    const mine = md.replace("ship", "barge");
    const pulled = pull(s.snapshot, mine, bytes, "y", "ours");
    expect(pulled.body).toBe(mine);
    expect(pulled.report.join()).toContain("combine them by hand");
    expect(push(pulled.snapshot, pulled.body, bytes, "ours").docx).toBeUndefined();
  });

  test("both sides adding at one place keeps both, through later rounds", () => {
    const s = start("# T\n\nAlpha paragraph.\n\nOmega paragraph.\n");
    const mine = `${s.md}\nThe author's closing thought.\n`;
    const theirs = edit(s.bytes, (x) => x.replace("<w:sectPr", `${plain("A reviewer wrote something else.")}<w:sectPr`));
    for (const prefer of ["ours", "theirs"] as const) {
      const pulled = pull(s.snapshot, mine, theirs, "y", prefer);
      const pushed = push(pulled.snapshot, pulled.body, theirs, prefer);
      for (const text of ["The author's closing thought.", "A reviewer wrote something else."]) {
        expect(pulled.body).toContain(text);
        expect(texts(pushed.docx!)).toContain(text);
      }
    }
  });
});

describe("content docsync cannot read", () => {
  const md = "# Title\n\nThe long argument about harbours that took a week.[^a]\n\nLast one.\n\n[^a]: Temperature was 40 degrees.\n";

  test("a paragraph or footnote that gains it is not taken to be removed", () => {
    const s = start(md);
    const symbol = '<w:r><w:sym w:font="Symbol" w:char="F0B0"/></w:r>';
    const cases = [
      swap(s.bytes, "took a week.</w:t></w:r>", `took a week.</w:t></w:r>${symbol}`),
      swap(s.bytes, "40 degrees.</w:t></w:r>", `40 degrees.</w:t></w:r>${symbol}`, "word/footnotes.xml"),
      edit(s.bytes, (x) => x.replace(/<w:r><w:t[^>]*>The long argument.*?<\/w:t><\/w:r>/, "<w:unknownWrapper>$&</w:unknownWrapper>")),
      edit(s.bytes, (x) => x.replace(/<w:r>(<w:t[^>]*>The long)/, "<w:r><w:rPr><w:vanish/></w:rPr>$1")),
    ];
    for (const bytes of cases) {
      const out = pull(s.snapshot, md, bytes, "y", "ours");
      expect(out.body).toBe(md);
      expect(out.report.join()).toContain("not synced");
      expect(push(out.snapshot, out.body, bytes, "ours").docx).toBeUndefined();
    }
  });

  test("wrappers that hold ordinary text are read through", () => {
    const s = start(md);
    const wrap = (open: string, close: string) =>
      edit(s.bytes, (x) => x.replace(/<w:r><w:t[^>]*>The long argument.*?<\/w:t><\/w:r>/, `${open}$&${close}`));
    for (const bytes of [
      wrap('<w:dir w:val="ltr">', "</w:dir>"), wrap('<w:bdo w:val="ltr">', "</w:bdo>"),
      edit(s.bytes, (x) => x.replace(/<w:r>(<w:t[^>]*>The long)/, '<w:r><w:rPr><w:vanish w:val="0"/></w:rPr>$1')),
    ]) expect(pull(s.snapshot, md, bytes, "y", "ours")).toMatchObject({ body: md });
  });

  test("table rows and cells inside content controls are read, and an empty cell is not a crash", () => {
    const table = "Intro.\n\n| Year | Work |\n| --- | --- |\n| 1804 | new stair |\n\nEnd.\n";
    const s = start(table);
    const row = /<w:tr>(?:(?!<\/w:tr>).)*1804.*?<\/w:tr>/;
    const cell = /<w:tc>(<w:p>(?:(?!<\/w:p>).)*1804.*?<\/w:p>)<\/w:tc>/;
    for (const bytes of [
      edit(s.bytes, (x) => x.replace(row, "<w:sdt><w:sdtContent>$&</w:sdtContent></w:sdt>")),
      edit(s.bytes, (x) => x.replace(cell, "<w:tc><w:sdt><w:sdtContent>$1</w:sdtContent></w:sdt></w:tc>")),
      edit(s.bytes, (x) => x.replace(cell, "<w:tc/>")),
      swap(s.bytes, "new stair</w:t></w:r></w:p>", `new stair</w:t></w:r></w:p>${plain("second line")}`),
    ]) expect(pull(s.snapshot, table, bytes, "y", "ours").body).toBe(table);
  });

  test("italics given by a character style are read", () => {
    const s = start("Read *Tides* now.\n");
    const styled = swap(swap(s.bytes, "<w:rPr><w:i/></w:rPr>", '<w:rPr><w:rStyle w:val="Emphasis"/></w:rPr>'),
      "</w:styles>", '<w:style w:type="character" w:styleId="Emphasis"><w:name w:val="Emphasis"/><w:rPr><w:i/></w:rPr></w:style></w:styles>', "word/styles.xml");
    expect(texts(styled)).toEqual(["Read *Tides* now."]);
  });
});

describe("the base", () => {
  test("a change that could not be pushed is still reported next time", () => {
    const s = start("# Title\n\n## Sub\n\nSome words to quote.\n");
    const mine = s.md.replace("## Sub", "### Sub").replace("Some words", "> Some words");
    const first = push(s.snapshot, mine, s.bytes, "ours");
    expect(first.snapshot.markdown).toBe(s.md);
    expect(push(first.snapshot, mine, s.bytes, "ours").report).toEqual(first.report);
  });

  test("it only ever describes blocks in the order its Markdown has them", () => {
    const s = start(FOUR);
    const bytes = edit(s.bytes, (x) => {
      const moved = paragraph(x, "Clerks");
      return x.replace(moved, "").replace(paragraph(x, "Apples"), `${moved}${paragraph(x, "Apples")}`).replace(paragraph(x, "Bridges"), "");
    });
    const first = pull(s.snapshot, FOUR, bytes, "y", "ours");
    const mine = first.body.replace("every deed", "each deed");
    const pushed = push(first.snapshot, mine, bytes, "ours");
    expect(pull(pushed.snapshot, mine, pushed.docx ?? bytes, "y", "ours").body).toContain("each deed");
  });
});

describe("writing Markdown", () => {
  test("a change Markdown would read another way is refused, not written broken", () => {
    for (const [md, from, to] of [
      ["He kept _two ledgers_ and a diary.\n", "two", "three"],
      ['The <span class="x">old stone</span> pier.\n', "stone", "brick"],
      ["See <https://example.org/a> for the data.\n", "example.org/a", "example.org/b"],
      ["First line of verse\\\nsecond line of verse.\n", "second line", "next line"],
      ["Alpha.\n\nBeta.\n", "Beta.", "[^x]: Beta."],
      ["Alpha.\n\nBeta.\n", "Beta.", "==="],
    ] as const) {
      const s = start(md);
      const out = pull(s.snapshot, md, swap(s.bytes, from, to), "y", "ours");
      expect([out.body, out.report.length > 0]).toEqual([md, true]);
      expect(out.snapshot.markdown).toBe(md);
    }
  });

  test("an HTML comment never reaches Word, and its block is not rewritten", () => {
    const md = "The pier stood <!-- private: check 1804 --> for years.\n";
    const s = start(md);
    expect(part(s.bytes)).not.toContain("private");
    const out = push(s.snapshot, md.replace("years", "decades"), s.bytes, "ours");
    expect(out.docx).toBeUndefined();
    const pulled = pull(s.snapshot, md, swap(s.bytes, "years", "months"), "y", "ours");
    expect(pulled.body).toBe(md);
    expect(part(createDocx("<!--\nprivate note\n-->\n\nText.\n"))).not.toContain("private");
  });
});

describe("changes made of two", () => {
  test("splitting the first paragraph never loses the half that cannot be placed", () => {
    const whole = "The harbour was surveyed in 1804. The engineer said the quay had failed twice.\n\nTrade fell afterwards.\n";
    const split = whole.replace("1804. The", "1804.\n\nThe");
    const s = start(whole);
    const pushed = push(s.snapshot, split, s.bytes, "ours");
    expect(texts(pushed.docx ?? s.bytes).join(" ")).toContain("surveyed in 1804");
    const bytes = createDocx(split);
    const pulled = pull(s.snapshot, whole, bytes, "y", "ours");
    expect(pulled.body).toBe(whole);
    expect(pulled.report.join()).toContain("held back");
  });

  test("a split of a numbered item that is not last keeps every sentence", () => {
    const md = "Steps:\n\n1. Dredge the basin. Then rebuild the old stair completely.\n2. Open the gate.\n";
    const s = start(md);
    const bytes = createDocx(md.replace("1. Dredge the basin. Then", "1. Dredge the basin.\n2. Then"));
    expect(pull(s.snapshot, md, bytes, "y", "ours").body).toContain("Dredge the basin.");
  });

  test("joining paragraphs never deletes one whose words cannot be added to the other", () => {
    const md = "One survey calls the old quay a patched wall that nobody ever trusted.\n\nSee *The Tides*.\n\nEnd.\n";
    const s = start(md);
    const out = push(s.snapshot, md.replace("trusted.\n\nSee", "trusted. See"), s.bytes, "ours");
    expect(texts(out.docx ?? s.bytes).join(" ")).toContain("Tides");
  });

  test("a block moved and rewritten beyond recognition is not deleted when its new text is refused", () => {
    const md = "Alpha opening paragraph.\n\nThe survey of 1804 found that the quay had failed twice in a decade.\n\nGamma closing thought.\n";
    const s = start(md);
    const revised = "Within ten years of the 1804 survey the quay is said to have given way two times, per [the register](https://example.org/r).";
    const next = `Alpha opening paragraph.\n\nGamma closing thought.\n\n${revised}\n`;
    const pushed = push(s.snapshot, next, s.bytes, "ours");
    expect(texts(pushed.docx ?? s.bytes).join(" ")).toContain("survey of 1804");
    const top = createDocx(`${revised}\n\nAlpha opening paragraph.\n\nGamma closing thought.\n`);
    expect(pull(s.snapshot, md, top, "y", "ours").body).toContain("survey of 1804");
  });

  test("a footnote the file still refers to keeps its text", () => {
    const md = "The quay was <u>repaired</u> twice.[^a]\n\nOther text.\n\n[^a]: Board minutes, folio 22.\n";
    const plainMd = md.replace("<u>repaired</u>", "repaired");
    const bytes = createDocx(plainMd.replace("twice.[^a]", "once.").replace("\n\n[^a]: Board minutes, folio 22.", ""));
    const snapshot = { ...start(plainMd).snapshot, markdown: md };
    expect(pull(snapshot, md, bytes, "y", "ours").body).toContain("[^a]: Board minutes, folio 22.");
  });

  test("one citation is never edited into another that replaced it", () => {
    const md = "Claim about the quay.[^a]\n\nClaim about the mole.\n\n[^a]: Author, Harbour Records, vol. 2, p. 41.\n";
    const s = start(md);
    const other = "Claim about the quay.\n\nClaim about the mole.[^a]\n\n[^a]: Author, Harbour Letters, vol. 7, p. 41.\n";
    const bytes = createDocx(other);
    const mine = md.replace("p. 41.", "p. 43.");
    for (const prefer of ["ours", "theirs"] as const) {
      const pushed = push(s.snapshot, mine, bytes, prefer);
      expect(texts(pushed.docx ?? bytes).join(" ")).not.toContain("vol. 7, p. 43");
      expect(pull(s.snapshot, mine, bytes, "y", prefer).body).not.toContain("vol. 7, p. 43");
    }
  });

  test("a footnote changed on both sides is never combined", () => {
    const md = "A claim.[^a]\n\n[^a]: Author, Harbour Records, vol. 2, p. 41.\n";
    const s = start(md);
    const bytes = swap(s.bytes, "vol. 2", "vol. 3", "word/footnotes.xml");
    const mine = md.replace("p. 41", "p. 43");
    for (const prefer of ["ours", "theirs"] as const) {
      expect(pull(s.snapshot, mine, bytes, "y", prefer).body).toBe(mine);
      expect(push(s.snapshot, mine, bytes, prefer).docx).toBeUndefined();
    }
  });

  test("two tables are not joined by removing everything between them", () => {
    const md = "| h |\n| - |\n| x |\n\nFirst words between.\n\nSecond words between.\n\n| k |\n| - |\n| y |\n";
    const s = start(md);
    const out = push(s.snapshot, md.replace("First words between.\n\nSecond words between.\n\n", ""), s.bytes, "ours");
    expect(out.docx).toBeUndefined();
  });
});

describe("writing Word", () => {
  test("tables a blank line apart stay two, and a new one is left to a person", () => {
    const two = "| a | b |\n| --- | --- |\n| 1 | 2 |\n\n| c | d |\n| --- | --- |\n| 3 | 4 |\n";
    expect(new Set(mdUnits(two).map((u) => u.table)).size).toBe(2);
    expect(part(createDocx(two)).match(/<w:tbl>/g)).toHaveLength(2);
    const s = start("Intro.\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\nEnd.\n");
    const out = push(s.snapshot, s.md.replace("\n\nEnd.", "\n\n| Name | Cost |\n| --- | --- |\n| pier | 40 |\n\nEnd."), s.bytes, "ours");
    expect(out.docx).toBeUndefined();
    expect(out.report.join()).toContain("new table");
  });

  test("new italics go only into a run that has them", () => {
    const s = start("See and go.\n");
    const out = push(s.snapshot, "See *Tides* and go.\n", s.bytes, "ours");
    expect(out.docx).toBeUndefined();
    expect(out.report.join()).toContain("formatting");
  });

  test("paragraphs holding half a bookmark, a permission or a table gap are not deleted", () => {
    const md = "Alpha stays.\n\nBravo goes away.\n\nCharlie stays.\n";
    for (const tail of ['<w:bookmarkEnd w:id="3"/>', '<w:permEnd w:id="3"/>']) {
      const s = start(md);
      const out = push(s.snapshot, md.replace("Bravo goes away.\n\n", ""), swap(s.bytes, "goes away.</w:t></w:r>", `goes away.</w:t></w:r>${tail}`), "ours");
      expect(out.docx).toBeUndefined();
    }
    const between = "| h |\n| - |\n| x |\n\nBravo goes away.\n\n| k |\n| - |\n| y |\n";
    const s = start(between);
    expect(push(s.snapshot, between.replace("Bravo goes away.\n\n", ""), s.bytes, "ours").docx).toBeUndefined();
  });
});

describe("repository safety", () => {
  test("state is never written through a symbolic link", () => {
    const root = mkdtempSync(join(tmpdir(), "docsync-link-"));
    const outside = join(mkdtempSync(join(tmpdir(), "docsync-outside-")), "victim");
    writeFileSync(outside, "untouched");
    symlinkSync(outside, join(root, ".docsync.json"));
    expect(() => writeInRepo(root, ".docsync.json", "new")).toThrow("symbolic link");
    symlinkSync(join(outside, ".."), join(root, ".docsync"));
    expect(() => writeInRepo(root, ".docsync/word/x.json", "new")).toThrow("symbolic link");
    expect(readFileSync(outside, "utf8")).toBe("untouched");
  });
});

// Random Word-side edits beside a git-side edit, over several rounds. Whatever
// is refused, neither side may lose, repeat or take back the other's words.
test("random edits on both sides never lose or double a block", () => {
  let seed = 1;
  const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const vocabulary = "harbour quay mole silt tide ledger stair wall year diary pier ship cargo rope".split(" ");
  const sentence = () => `${Array.from({ length: 4 + next(6) }, () => vocabulary[next(vocabulary.length)]).join(" ")}.`;
  const block = () => {
    const kind = next(6);
    if (kind === 0) return `- ${sentence()}\n- ${sentence()}`;
    if (kind === 1) return `| a | b |\n| --- | --- |\n| ${sentence()} | ${sentence()} |\n| ${sentence()} | ${sentence()} |`;
    if (kind === 2) return `> ${sentence()}\n>\n> ${sentence()}`;
    return kind === 3 ? `## ${sentence()}` : sentence();
  };
  const wordEdit = (xml: string) => xml.replace(/(<w:body>)(.*)(<w:sectPr>)/s, (_, open, body: string, close) => {
    const elements = body.match(/<w:tbl>.*?<\/w:tbl>|<w:p\/>|<w:p>(?:(?!<\/w:p>).)*<\/w:p>/gs)!;
    for (let n = 1 + next(3); n > 0 && elements.length; n--) {
      const at = next(elements.length);
      const kind = next(4);
      if (kind === 0) elements[at] = elements[at]!.replace(/\b(harbour|quay|mole|silt|tide|ledger|wall)\b/, `changed${next(99)}`);
      else if (kind === 1) elements.splice(at, 1);
      else if (kind === 2) elements.splice(at, 0, plain(sentence()));
      else elements.splice(next(elements.length), 0, elements.splice(at, 1)[0]!);
    }
    return open + elements.join("") + close;
  });
  const count = (list: string[]) => list.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<string, number>());
  const inFile = (md: string) => mdUnits(md).map((u) => u.cells?.join("|") ?? u.text);
  for (let round = 0; round < 700; round++) {
    seed = round * 7919 + 17;
    const lines = [`# ${sentence()}`, block(), block(), block(), block(), block()];
    const md = `${lines.join("\n\n")}\n`;
    const s = start(md);
    let bytes: Buffer;
    try {
      bytes = edit(s.bytes, wordEdit);
    } catch {
      continue;
    }
    const added = `Added by the author ${round}.`;
    const at = 1 + next(lines.length - 1);
    const mine = `${[...lines.slice(0, at), added, ...lines.slice(at)].join("\n\n")}\n`;
    const prefer = round % 2 ? "ours" : "theirs";
    let snapshot = s.snapshot;
    let file = mine;
    let doc = bytes;
    let lost = false;
    for (let k = 0; k < 3 && !lost; k++) {
      const pulled = pull(snapshot, file, doc, "y", prefer);
      lost = Boolean(pulled.lost);
      if (lost) break;
      file = pulled.body;
      const pushed = push(pulled.snapshot, file, doc, prefer);
      doc = pushed.docx ?? doc;
      snapshot = pushed.snapshot;
    }
    if (lost) continue;
    const [base, word, got, kept] = [count(inFile(md)), count(texts(bytes)), count(inFile(file)), count(texts(doc))];
    const problems: string[] = [];
    if (!file.includes(added)) problems.push("the author's paragraph left the file");
    for (const [text, n] of word) if (!base.has(text) && (kept.get(text) ?? 0) < n) problems.push(`Word lost its new text: ${text}`);
    for (const [text, n] of base)
      if ((word.get(text) ?? 0) >= n && ((got.get(text) ?? 0) < n || (kept.get(text) ?? 0) < n)) problems.push(`untouched text lost: ${text}`);
    for (const [text, n] of [...got, ...kept])
      if (text !== added && n > Math.max(base.get(text) ?? 0, word.get(text) ?? 0)) problems.push(`doubled: ${text}`);
    expect([round, problems]).toEqual([round, []]);
  }
}, 60_000);
