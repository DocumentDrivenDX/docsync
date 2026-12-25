// Pull and push on in-memory files: what lands, what is refused, and that the
// base moves only for what was carried.
import { describe, expect, test } from "bun:test";
import { createDocx } from "../../src/docx/create.ts";
import { readWord } from "../../src/docx/read.ts";
import type { Snapshot } from "../../src/docx/state.ts";
import type { Unit } from "../../src/docx/read.ts";
import { baseUnits, bindSnapshot, known, lostStructure, pull, push } from "../../src/docx/sync.ts";
import { differences, mdUnits } from "../../src/docx/units.ts";
import { readZip } from "../../src/docx/zip.ts";
import { splitFrontMatter } from "../../src/markdown.ts";
import { CHAPTER, docx, edit, p, part, swap, t } from "./make.ts";

const body = splitFrontMatter(CHAPTER)[1];

function start(md = body, bytes: Buffer = createDocx(md)) {
  const { snapshot } = bindSnapshot(md, bytes, "x");
  return { snapshot, bytes, md };
}

const doPull = (s: { snapshot: Snapshot; md: string }, bytes: Buffer, prefer: "ours" | "theirs" = "ours") =>
  pull(s.snapshot, s.md, bytes, "y", prefer);
const doPush = (s: { snapshot: Snapshot; bytes: Buffer }, md: string, bytes = s.bytes, prefer: "ours" | "theirs" = "ours") =>
  push(s.snapshot, md, bytes, prefer);
const change = (text: string, from: string, to: string) => {
  if (!text.includes(from)) throw new Error(`no ${from}`);
  return text.replace(from, to);
};
const converged = (md: string, bytes: Buffer, snapshot: Snapshot) =>
  differences(mdUnits(md), readWord(bytes, known(snapshot)).units);

describe("nothing changed", () => {
  test("neither direction writes or reports a change", () => {
    const s = start();
    const pulled = doPull(s, s.bytes);
    expect(pulled.body).toBe(body);
    expect(pulled.report).toEqual([]);
    expect(baseUnits(pulled.snapshot)).toEqual(baseUnits(s.snapshot));
    const pushed = doPush(s, body);
    expect(pushed.docx).toBeUndefined();
    expect(pushed.changes).toEqual([]);
  });
});

describe("pull", () => {
  test("changed words land, and every other byte of the Markdown stays", () => {
    const s = start();
    let bytes = swap(s.bytes, "quay was repaired", "quay was mended");
    bytes = swap(bytes, "longer mole", "longer breakwater");
    bytes = swap(bytes, "second point about silt", "second point about sand");
    bytes = swap(bytes, "dates are disputed", "years are disputed", "word/footnotes.xml");
    const out = doPull(s, bytes);
    expect(out.body).toBe(body.replace("repaired in", "mended in").replace("longer mole", "longer breakwater")
      .replace("about silt", "about sand").replace("dates are disputed", "years are disputed"));
    expect(out.report).toEqual([]);
  });

  test("a repeated pull does nothing, and a later git edit to pulled words is no conflict", () => {
    const s = start();
    const bytes = swap(s.bytes, "quay was repaired", "quay was mended");
    const first = doPull(s, bytes);
    const second = pull(first.snapshot, first.body, bytes, "y", "ours");
    expect([second.body, second.report]).toEqual([first.body, []]);
    const edited = change(first.body, "quay was mended", "quay was rebuilt");
    const third = pull(first.snapshot, edited, bytes, "y", "ours");
    expect([third.body, third.report]).toEqual([edited, []]);
    const pushed = push(first.snapshot, edited, bytes, "ours");
    expect(pushed.report).toEqual([]);
    expect(converged(edited, pushed.docx!, pushed.snapshot)).toEqual([]);
  });

  test("repository changes not yet pushed survive a pull and still push", () => {
    const s = start();
    const mine = change(body, "Trade fell afterwards", "Trade collapsed afterwards");
    const bytes = swap(s.bytes, "quay was repaired", "quay was mended");
    const out = pull(s.snapshot, mine, bytes, "y", "ours");
    expect(out.body).toBe(change(mine, "quay was repaired", "quay was mended"));
    const pushed = push(out.snapshot, out.body, bytes, "ours");
    expect(pushed.changes).toHaveLength(1);
    expect(converged(out.body, pushed.docx!, pushed.snapshot)).toEqual([]);
  });

  test("a conflict goes to the chosen side and is listed", () => {
    const s = start();
    const mine = change(body, "repaired in stages", "restored in stages");
    const bytes = swap(s.bytes, "was repaired in", "was patched in");
    for (const [prefer, kept] of [["ours", "restored"], ["theirs", "patched"]] as const) {
      const out = pull(s.snapshot, mine, bytes, "y", prefer);
      expect(out.body).toContain(`${kept} in stages`);
      expect(out.report.join()).toContain("conflict resolved");
    }
  });

  test("added and removed paragraphs, items, rows and quotes", () => {
    const s = start();
    const bytes = edit(s.bytes, (xml) => {
      const paragraphs = xml.match(/<w:p>(?:(?!<\/w:p>).)*<\/w:p>/g)!;
      const find = (text: string) => paragraphs.find((x) => x.includes(text))!;
      const like = (text: string, was: string, now: string) => find(text).replace(was, now);
      const row = xml.match(/<w:tr>(?:(?!<\/w:tr>).)*longer mole.*?<\/w:tr>/)![0];
      return xml
        .replace(find("second point"), find("second point") + like("second point", "second point about silt", "third point about wind"))
        .replace(find("A second quoted"), find("A second quoted") + like("A second quoted", "A second quoted paragraph about the harbour wall.", "A third thought, newly added."))
        .replace(row, row + row.replace("1822", "1830").replace("longer mole", "lamp"))
        .replace(find("first point"), "")
        .replace(find("Trade fell"), find("Trade fell") + "<w:p><w:r><w:t>An entirely new closing paragraph.</w:t></w:r></w:p>");
    });
    const out = doPull(s, bytes);
    expect(out.report).toEqual([]);
    expect(out.body).toContain("- second point about silt\n- third point about wind");
    expect(out.body).not.toContain("first point");
    expect(out.body).toContain("> A third thought, newly added.");
    expect(out.body).toContain("| 1830 | lamp |");
    expect(out.body).toContain("\n\nAn entirely new closing paragraph.\n");
    expect(out.body).toContain('{.quote cite="1"}');
    expect(converged(out.body, bytes, out.snapshot)).toEqual([]);
    expect(pull(out.snapshot, out.body, bytes, "y", "ours").body).toBe(out.body);
  });

  test("a footnote made in Word gets a label and a definition", () => {
    const s = start();
    let bytes = swap(s.bytes, "</w:footnotes>", '<w:footnote w:id="9"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t xml:space="preserve"> A note made in Word.</w:t></w:r></w:p></w:footnote></w:footnotes>', "word/footnotes.xml");
    bytes = edit(bytes, (xml) => xml.replace(/(Trade fell afterwards, according to )/, '$1</w:t></w:r><w:r><w:footnoteReference w:id="9"/></w:r><w:r><w:t xml:space="preserve">'));
    const out = doPull(s, bytes);
    expect(out.body).toContain("according to [^w1]");
    expect(out.body).toContain("[^w1]: A note made in Word.");
    expect(converged(out.body, bytes, out.snapshot)).toEqual([]);
  });

  test("renumbered footnotes keep their labels", () => {
    const s = start();
    let bytes = swap(s.bytes, 'w:footnoteReference w:id="1"', 'w:footnoteReference w:id="41"');
    bytes = swap(bytes, '<w:footnote w:id="1">', '<w:footnote w:id="41">', "word/footnotes.xml");
    const out = doPull(s, bytes);
    expect([out.body, out.report]).toEqual([body, []]);
  });

  test("every removed or altered marker is listed", () => {
    const s = start();
    const bytes = edit(s.bytes, (xml) => xml.replace("page=&quot;41&quot;", "page=&quot;14&quot;").replace("]{.quote cite=&quot;1&quot;}", ""));
    const out = doPull(s, bytes);
    const report = out.report.join("\n");
    expect(report).toContain('marker removed or changed: [@example-1987 page="41"]');
    expect(report).toContain('marker added or changed: [@example-1987 page="14"]');
    expect(report).toContain('marker removed or changed: {.quote cite="1"}');
  });

  test("a moved paragraph is left to a person, again on every pull", () => {
    const s = start();
    const bytes = edit(s.bytes, (xml) => {
      const trade = xml.match(/<w:p>(?:(?!<\/w:p>).)*Trade fell.*?<\/w:p>/)![0];
      return xml.replace(trade, "").replace("<w:body>", `<w:body>${trade}`);
    });
    const out = doPull(s, bytes);
    expect(out.body).toBe(body);
    expect(out.report.join()).toContain("moved");
    expect(pull(out.snapshot, out.body, bytes, "y", "ours").report.join()).toContain("moved");
    const pushed = push(out.snapshot, out.body, bytes, "ours");
    expect(pushed.docx).toBeUndefined();
  });

  test("a pending tracked change lands only once accepted", () => {
    const s = start();
    const pending = edit(s.bytes, (xml) => xml.replace(
      /<w:r><w:t xml:space="preserve">([^<]*)quay was repaired([^<]*)<\/w:t><\/w:r>/,
      '<w:r><w:t xml:space="preserve">$1quay was </w:t></w:r><w:del w:id="5"><w:r><w:delText>repaired</w:delText></w:r></w:del><w:ins w:id="6"><w:r><w:t>mended</w:t></w:r></w:ins><w:r><w:t xml:space="preserve">$2</w:t></w:r>'));
    const out = doPull(s, pending);
    expect(out.body).toBe(body);
    expect(out.report.join()).toContain("pending tracked change");
    const blocked = push(s.snapshot, change(body, "over many years", "over twenty years"), pending, "ours");
    expect(blocked.docx).toBeUndefined();
    expect(blocked.report.join()).toContain("pending tracked change");
    const accepted = edit(pending, (xml) => xml.replace(/<w:del .*?<\/w:del>/, "").replace(/<w:ins [^>]*>(.*?)<\/w:ins>/, "$1"));
    expect(pull(out.snapshot, out.body, accepted, "y", "ours").body).toContain("quay was mended");
  });
});

describe("push", () => {
  test("only the changed words move; comments, bookmarks, footnote references and other parts stay", () => {
    const s = start();
    const marked = swap(s.bytes, "<w:t xml:space=\"preserve\">The quay", '<w:t xml:space="preserve">The quay</w:t></w:r><w:commentRangeStart w:id="0"/><w:bookmarkStart w:id="3" w:name="here"/><w:r><w:t xml:space="preserve">');
    const mine = change(change(body, "over many years", "over twelve years"), "The dates are disputed", "The dates remain disputed");
    const out = push(s.snapshot, mine, marked, "ours");
    expect(out.report).toEqual([]);
    const xml = part(out.docx!);
    expect(xml).toContain("twelve");
    expect(xml).toContain('<w:commentRangeStart w:id="0"/><w:bookmarkStart w:id="3" w:name="here"/>');
    const before = readZip(marked);
    for (const entry of readZip(out.docx!)) {
      if (["word/document.xml", "word/footnotes.xml"].includes(entry.name)) continue;
      expect(Buffer.from(entry.packed).equals(Buffer.from(before.find((e) => e.name === entry.name)!.packed))).toBe(true);
    }
    expect(converged(mine, out.docx!, out.snapshot)).toEqual([]);
    expect(out.snapshot.markdown).toBe(mine);
  });

  test("replacement text keeps the formatting of the run it replaces, across run boundaries", () => {
    const md = "The *old stone* wall stood.\n";
    const bytes = docx(p(t("The ") + t("old ", "<w:i/><w:color w:val=\"FF0000\"/>") + t("sto", "<w:i/>") + t("ne", "<w:i/>") + t(" wall stood.")));
    const s = start(md, bytes);
    const out = push(s.snapshot, "The *old brick* wall stood.\n", bytes, "ours");
    expect(out.report).toEqual([]);
    expect(part(out.docx!)).toContain('<w:i/><w:color w:val="FF0000"/>');
    expect(readWord(out.docx!).units[0]!.text).toBe("The *old brick* wall stood.");
  });

  test("new paragraphs, items and rows copy their neighbours' style; removals remove", () => {
    const s = start();
    let mine = change(body, "- second point about silt", "- second point about silt\n- third point about wind");
    mine = change(mine, "| 1822 | longer mole |", "| 1822 | longer mole |\n| 1830 | lamp |");
    mine = change(mine, "Trade fell afterwards,", "A *new* paragraph.\n\nTrade fell afterwards,");
    mine = change(mine, "- first point about tides\n", "");
    const out = push(s.snapshot, mine, s.bytes, "ours");
    expect(out.report).toEqual([]);
    expect(converged(mine, out.docx!, out.snapshot)).toEqual([]);
    expect(out.snapshot.markdown).toBe(mine);
    const again = push(out.snapshot, mine, out.docx!, "ours");
    expect([again.docx, again.changes]).toEqual([undefined, []]);
    expect(pull(out.snapshot, mine, out.docx!, "y", "ours").body).toBe(mine);
  });

  test("Word's own changes are kept, are not marked as synced, and then pull", () => {
    const s = start();
    const theirs = swap(swap(s.bytes, "quay was repaired", "quay was mended"), "second point about silt", "second point about sand");
    const mine = change(body, "over many years", "over twelve years");
    const out = push(s.snapshot, mine, theirs, "ours");
    expect(readWord(out.docx!).units.map((u) => u.text).join()).toContain("mended in stages over twelve years");
    const pulled = pull(out.snapshot, mine, out.docx!, "y", "ours");
    expect(pulled.body).toBe(change(change(mine, "repaired", "mended"), "about silt", "about sand"));
  });

  test("what cannot be pushed is listed and keeps its old base", () => {
    const s = start();
    let mine = change(body, "kept *two* ledgers", "kept **two** ledgers");
    mine = change(mine, "over many years", "over twelve years");
    mine = change(mine, "[^dates]\n", "\n");
    const out = push(s.snapshot, mine, s.bytes, "ours");
    expect(out.report.join("\n")).toContain("make this change in Word");
    expect(out.changes).toHaveLength(1);
    expect(out.snapshot.markdown).toBe(change(body, "over many years", "over twelve years"));
    // The refused change is still a repository change afterwards.
    const again = push(out.snapshot, mine, out.docx!, "ours");
    expect(again.report.join("\n")).toContain("make this change in Word");
    expect(pull(out.snapshot, mine, out.docx!, "y", "ours").body).toBe(mine);
  });

  test("fields are not edited", () => {
    const md = "See page 12 for the plan.\n";
    const bytes = docx(p(`${t("See page ")}<w:fldSimple w:instr="PAGEREF x">${t("12")}</w:fldSimple>${t(" for the plan.")}`));
    const out = push(start(md, bytes).snapshot, "See page 13 for the plan.\n", bytes, "ours");
    expect(out.docx).toBeUndefined();
    expect(out.report.join()).toContain("field");
  });

  test("a block removed in git but edited in Word stays, whichever side wins", () => {
    const s = start();
    const theirs = swap(s.bytes, "second point about silt", "second point about sand");
    const mine = change(body, "- second point about silt\n", "");
    const kept = push(s.snapshot, mine, theirs, "theirs");
    expect(kept.docx).toBeUndefined();
    expect(kept.report.join()).toContain("that text stays");
    expect(push(s.snapshot, mine, theirs, "ours").docx).toBeUndefined();
  });

  test("randomized word edits on both sides converge", () => {
    const words = "tide silt quay mole harbour stair basin wall ledger stone".split(" ");
    let seed = 11;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const lines = Array.from({ length: 6 }, (_, k) => `Paragraph ${k} ${Array.from({ length: 14 }, () => words[next(10)]).join(" ")}.`);
    for (let round = 0; round < 150; round++) {
      const md = lines.join("\n\n") + "\n";
      // Words split into runs at random places.
      const bytes = docx(lines.map((line) => {
        let out = "";
        for (let at = 0; at < line.length; ) {
          const n = 1 + next(12);
          out += t(line.slice(at, at + n));
          at += n;
        }
        return p(out);
      }).join(""));
      const s = start(md, bytes);
      const mutate = (list: string[], which: number) => list.map((line, k) => {
        if (k % 2 !== which || next(3) === 0) return line;
        const w = line.slice(0, -1).split(" ");
        for (let m = 0; m <= next(3); m++) {
          const at = 2 + next(w.length - 2);
          const kind = next(3);
          if (kind === 0) w[at] = `new${round}`;
          else if (kind === 1) w.splice(at, 0, "added");
          else if (w.length > 8) w.splice(at, 1);
        }
        return w.join(" ") + ".";
      });
      const wordLines = mutate(lines, 1);
      const theirs = edit(docx(wordLines.map((l) => p(t(l))).join("")), (xml) => xml.replace("<w:sectPr/>", "<w:sectPr></w:sectPr>"));
      const mine = mutate(lines, 0).join("\n\n") + "\n";
      const pushed = push(s.snapshot, mine, theirs, "ours");
      const inWord = pushed.docx ?? theirs;
      const pulled = pull(pushed.snapshot, mine, inWord, "y", "ours");
      const expected = mine.trimEnd().split("\n\n").map((l, k) => (k % 2 ? wordLines[k]! : l));
      expect([round, pulled.body.trimEnd().split("\n\n")]).toEqual([round, expected]);
      expect(converged(pulled.body, inWord, pulled.snapshot)).toEqual([]);
    }
  });
});

describe("a copy that lost its structure", () => {
  const unit = (kind: Unit["kind"], text: string): Unit => ({ kind, text });
  const notes = (n: number) => Array.from({ length: n }, (_, i) => unit("footnote", `note number ${i} about the harbour`));
  const flatten = (units: Unit[], count: number) => {
    let left = count;
    return units.map((u) => (left > 0 && u.kind !== "paragraph" ? (left--, { ...u, kind: "paragraph" as const }) : u));
  };
  const structured = (n: number) =>
    Array.from({ length: n }, (_, i) => unit(i % 3 === 0 ? "heading" : i % 3 === 1 ? "quote" : "item", `structured block ${i} of the chapter`));
  const prose = [unit("paragraph", "The first plain paragraph about the quay."), unit("paragraph", "The second plain paragraph about silt.")];

  test("all footnotes gone is reported", () => {
    const base = [...prose, ...notes(2)];
    expect(lostStructure(base, prose)).toContain("2 footnote(s) and the Word file has none");
  });

  test("more than half of four or more footnotes gone is reported", () => {
    const base = [...prose, ...notes(4)];
    expect(lostStructure(base, [...prose, ...notes(1)])).toContain("3 of 4 footnotes are gone");
  });

  test("half of the footnotes kept, or fewer than four, is not reported", () => {
    expect(lostStructure([...prose, ...notes(4)], [...prose, ...notes(2)])).toBeUndefined();
    expect(lostStructure([...prose, ...notes(3)], [...prose, ...notes(1)])).toBeUndefined();
  });

  test("all tables gone is reported, and one table kept is not", () => {
    const rows = [{ kind: "row" as const, text: "", cells: ["a", "b"], table: 0 }, { kind: "row" as const, text: "", cells: ["c", "d"], table: 0 }];
    expect(lostStructure([...prose, ...rows], prose)).toBe("the base has a table and the Word file has none");
    expect(lostStructure([...prose, ...rows], [...prose, rows[0]!])).toBeUndefined();
  });

  test("three or more blocks, at least half of the structured ones, flattened to paragraphs is reported", () => {
    const base = structured(6);
    expect(lostStructure(base, flatten(base, 3))).toContain("3 of 6 headings, quotes and list items are now plain paragraphs");
  });

  test("two flattened blocks, or fewer than half, are not reported", () => {
    expect(lostStructure(structured(3), flatten(structured(3), 2))).toBeUndefined();
    expect(lostStructure(structured(8), flatten(structured(8), 3))).toBeUndefined();
  });
});

describe("deleting a paragraph", () => {
  const three = (middle: string) => docx(p(t("One.")) + p(middle) + p(t("Three.")));
  const deleteMiddle = (bytes: Buffer) => {
    const s = start("One.\n\nTwo.\n\nThree.\n", bytes);
    return push(s.snapshot, "One.\n\nThree.\n", bytes, "ours");
  };

  test("Word's _GoBack bookmark goes with the paragraph", () => {
    const out = deleteMiddle(three('<w:bookmarkStart w:id="0" w:name="_GoBack"/>' + t("Two.") + '<w:bookmarkEnd w:id="0"/>'));
    expect(out.report).toEqual([]);
    expect(part(out.docx!)).not.toContain("Two.");
  });

  test("another bookmark, or half of _GoBack, keeps the paragraph", () => {
    for (const middle of [
      '<w:bookmarkStart w:id="0" w:name="here"/>' + t("Two.") + '<w:bookmarkEnd w:id="0"/>',
      '<w:bookmarkStart w:id="0" w:name="_GoBack"/>' + t("Two."),
    ]) {
      const out = deleteMiddle(three(middle));
      expect(out.report.join()).toContain("bookmark");
      if (out.docx) expect(part(out.docx)).toContain("Two.");
    }
  });
});
