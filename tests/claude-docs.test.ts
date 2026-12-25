import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { Doc, docOps, editsFromRead, readDoc, runsToMarkdown } from "../src/claude-docs.ts";
import { applyText, parse, prepare, Refused } from "../src/markdown.ts";
import { parseXml } from "../src/xml.ts";
import { ledger, sheetRows, workbook } from "./sheet/make.ts";

const fixture = (name: string) => readFileSync(join(import.meta.dir, "fixtures", name), "utf8");
const CHAPTER = fixture("chapter.md");
const EDITED = fixture("chapter-edited.md");
const [OLD, DELTA, NOW, AFTER] = ["old.xml", "delta.xml", "now.xml", "after.xml"].map(fixture) as [string, string, string, string];

const landed = () => applyText(CHAPTER, editsFromRead(OLD, DELTA, CHAPTER).ops);

describe("doc to file", () => {
  test("the recorded edits land and nothing else changes", () => {
    const expected = CHAPTER
      .replace("A second sentence cites two works", "A later sentence cites three works")
      .replace('prefix="see "].\n', 'prefix="see "; @van_der_hoek_1911 page="14"].\n')
      .replace("no other hour", "no other time")
      .replace("may touch it", "may wind it")
      .replace("| 1874 | Marren |", "| 1874 | Oda Marren |")
      .replace("before 1890.\n", 'before 1890.\n\nNo ledger records who did it [@van_der_hoek_1911 page="15"].\n')
      .replace("[^n1]: See", "[^n1]: Compare");
    expect(landed()).toBe(expected);
  });

  test("a doc made from another version of the file is refused", () => {
    expect(() => editsFromRead(OLD, DELTA, CHAPTER + "\nAn extra paragraph.\n")).toThrow("do not line up");
    expect(() => editsFromRead(OLD, DELTA, CHAPTER.replace("keeper winds", "keeper stops"))).toThrow("different text");
  });

  const change = (body: string) => () => editsFromRead(OLD, `<doc rev='6' sinceRev='1'>${body}</doc>`, CHAPTER);

  test("what has no certain Markdown form is refused", () => {
    expect(() => editsFromRead(OLD, "<doc rev='6' since='unavailable'></doc>", CHAPTER)).toThrow("whole doc");
    expect(change("<gap blocks='1'/><paragraph id='mv6pq327cck.37'><text id='.1'>a</text><mention id='.2' user='u'/></paragraph>")).toThrow("mention");
    expect(change("<gap blocks='1'/><table id='mv6pq327cck.9999'><row id='.9998'><cell id='.9997'/></row></table>")).toThrow("new <table>");
    expect(change("<gap blocks='1'/><paragraph id='.1'>x</paragraph>")).toThrow("short");
    expect(change("<gap blocks='99'/><paragraph id='mv6pq327cck.9999'>x</paragraph>")).toThrow("longer");
    expect(change("<gap blocks='4'/><paragraph id='mv6pq327cck.37'>x</paragraph>")).toThrow("not where");
  });

  test("an unaccepted suggestion is left out and reported", () => {
    const delta = `<doc rev='7' sinceRev='1'><pending-suggestions>text</pending-suggestions><gap blocks='1'/><paragraph id='mv6pq327cck.37'><text id='.38'>Changed </text><ins s='1'>proposed</ins><del s='1'>kept</del><text id='.9'>.</text></paragraph><paragraph id='mv6pq327cck.9000' suggest='ins'><ins s='2'>New.</ins></paragraph><suggestions><s n='1' id='sg_1'/></suggestions></doc>`;
    const read = editsFromRead(OLD, delta, CHAPTER);
    expect(read.ops).toEqual([{ op: "replace", block: 1, text: "Changed kept." }]);
    expect(read.report[0]).toContain("2 suggestion(s)");
  });

  test("a new quote and a new quoted paragraph become quote operations", () => {
    const added = change("<gap blocks='2'/><blockquote id='mv6pq327cck.246'><gap blocks='2'/><paragraph id='.900'><text id='.901'>Third.</text></paragraph></blockquote><blockquote id='.902'><paragraph id='.903'><text id='.904'>Fresh.</text></paragraph></blockquote>")();
    expect(added.ops).toEqual([
      { op: "insert", after: 3, kind: "quote", text: "Third." },
      { op: "insert", after: 3, kind: "blockquote", paragraphs: ["Fresh."] },
    ]);
    expect(applyText(CHAPTER, added.ops)).toContain("> No other hand may touch it.\n>\n> Third.\n{.quote}\n\n> Fresh.\n\n[The keepers");
  });
});

describe("runs as the doc returns them", () => {
  test("one marked phrase split into neighbouring runs reads as one", () => {
    const split = parseXml("<paragraph><text><bold>Intro </bold></text><text><bold>graph</bold></text></paragraph>");
    expect(runsToMarkdown(split)).toBe("**Intro graph**");
  });

  test("a marker split across two plain runs is read as a marker and not escaped", () => {
    const split = parseXml('<paragraph><text>Claim {.claim ids="c*</text><text>1"}</text></paragraph>');
    expect(runsToMarkdown(split)).toBe('Claim {.claim ids="c*1"}');
  });
});

describe("file to doc", () => {
  const sync = () => docOps(CHAPTER, EDITED, OLD, NOW, "git");

  test("only the file's own changes are written back", () => {
    const { ops, report } = sync();
    const brief = ops.map((o: any) => [o.op, o.target.text ?? o.target.ids[0], o.with?.from.content ?? o.source?.from.content]);
    expect(brief).toEqual([
      ["replace", "Consult", "Contrast"],
      ["replace", "1890.", "1891."],
      ["replace", 'page="9"].]{.claim', 'page="10"].]{.claim'],
      ["replace", "water,", "tide,"],
      ["delete", "mv6pq327cck.574", undefined],
      ["insert", "mv6pq327cck.519", 'Both were copied later [@van_der_hoek_1911 page="3"].\\[\\^n1\\]'],
    ]);
    expect(report).toEqual(["conflict in mv6pq327cck.702 resolved for git: git 'Contrast' / doc 'Consult'"]);
  });

  test("a block the doc added and git already holds is not inserted again", () => {
    expect(JSON.stringify(sync().ops)).not.toContain("No ledger records");
  });

  test("a doc-side block that git then reworded is left to a person", () => {
    const { ops, report } = docOps(CHAPTER, EDITED.replace("records who did it", "records who did so"), OLD, NOW, "git");
    expect(JSON.stringify(ops)).not.toContain("No ledger");
    expect(report.join()).toContain("much like it");
  });

  test("the doc wins when it is the record", () => {
    const { ops, report } = docOps(CHAPTER, EDITED, OLD, NOW, "doc");
    expect(JSON.stringify(ops)).not.toContain("Contrast");
    expect(report[0]).toContain("resolved for doc");
  });

  test("after the write-back the doc equals the file and nothing is left", () => {
    expect(() => new Doc(AFTER, parse(EDITED))).not.toThrow();
    expect(docOps(EDITED, EDITED, AFTER, AFTER, "git")).toEqual({ ops: [], report: [] });
  });

  test("formatting in new words rewrites the block, last and apart", () => {
    const { ops, report } = docOps(CHAPTER, CHAPTER.replace("before 1890", "*well* before 1890"), OLD, OLD, "git");
    expect(report).toEqual([]);
    expect(ops).toHaveLength(1);
    expect((ops[0] as any).with.as).toBe("markdown");
    expect((ops[0] as any).ifHash).toBeString();
  });

  test("a whole new quote is inserted as one quote", () => {
    const next = CHAPTER.replace("## What the ledgers show\n", "## What the ledgers show\n\n> One.\n>\n> Two.\n{.quote}\n");
    const { ops } = docOps(CHAPTER, next, OLD, OLD, "git");
    expect(ops.map((o: any) => o.source.from.content)).toEqual(["> One.\n>\n> Two."]);
  });

  test("deleting every paragraph of a quote deletes the quote", () => {
    const next = CHAPTER.replace(/> The keeper[\s\S]*\{\.quote\}\n\n/, "");
    expect(docOps(CHAPTER, next, OLD, OLD, "git").ops.map((o: any) => o.target.ids)).toEqual([["mv6pq327cck.246"]]);
  });

  test("comments are not part of the doc's text", () => {
    expect(JSON.stringify(readDoc(NOW).root)).not.toContain("comment");
  });
});

describe("blocks added in the doc and since landed in the file", () => {
  type Part = string | { quote: string[] } | { rows: string[][] };
  const doc = (...parts: Part[]) => {
    const id = (text: string) => "s." + text.replace(/[^A-Za-z0-9]/g, "");
    const p = (t: string) => `<paragraph id='${id(t)}' h='h'><text id='${id(t)}t'>${t}</text></paragraph>`;
    const row = (cells: string[]) =>
      `<row id='${id(cells.join(""))}r' h='h'>${cells.map((c) => `<cell id='${id(c)}c' h='h'>${p(c)}</cell>`).join("")}</row>`;
    const render = (x: Part) =>
      typeof x === "string" ? p(x)
        : "quote" in x ? `<blockquote id='${id(x.quote[0]!)}q' h='h'>${x.quote.map(p).join("")}</blockquote>`
        : `<table id='${id(x.rows[0]!.join(""))}t' h='h'>${x.rows.map(row).join("")}</table>`;
    return `<doc node='n' rev='2'>${parts.map(render).join("")}</doc>`;
  };
  const FIRST = "First paragraph here.";
  const LAST = "Last paragraph here.";
  const ADDED = "A reviewer added this one.";
  const MORE = "Then git added another thing entirely.";
  const file = (...blocks: string[]) => blocks.join("\n\n") + "\n";
  const sync = (base: string, next: string, old: string, now: string) => {
    const { ops, report } = docOps(base, next, old, now, "git");
    return {
      inserted: ops.map((o: any) => [o.target.ids[0], o.source.from.content]),
      report,
    };
  };
  const old = doc(FIRST, LAST);
  const now = doc(FIRST, ADDED, LAST);

  test("a new block after a landed one goes after it in the doc", () => {
    expect(sync(file(FIRST, LAST), file(FIRST, ADDED, MORE, LAST), old, now))
      .toEqual({ inserted: [["s.Arevieweraddedthisone", MORE]], report: [] });
  });

  test("a new block before a landed one stays before it", () => {
    expect(sync(file(FIRST, LAST), file(FIRST, MORE, ADDED, LAST), old, now))
      .toEqual({ inserted: [["s.Firstparagraphhere", MORE]], report: [] });
  });

  test("a new block after one that git reworded also goes after it", () => {
    const result = sync(file(FIRST, LAST), file(FIRST, ADDED.replace("one.", "one!!"  ).replace("this", "that"), MORE, LAST), old, now);
    expect(result.inserted).toEqual([["s.Arevieweraddedthisone", MORE]]);
    expect(result.report.join()).toContain("much like it");
  });

  test("a deletion beside a landed block still happens", () => {
    const { ops } = docOps(file(FIRST, LAST), file(FIRST, ADDED, MORE), old, now, "git");
    expect(ops.map((o) => o.op)).toEqual(["delete", "insert"]);
  });

  test("blocks without letters or digits are not taken for one another", () => {
    const result = sync(file(FIRST, LAST), file(FIRST, "?!", LAST), old, doc(FIRST, "...", LAST));
    expect(result).toEqual({ inserted: [["s.Firstparagraphhere", "?!"]], report: [] });
  });

  test("a table row is matched only with a table row", () => {
    const head = "| Year | Keeper |\n|---|---|";
    const base = file(FIRST, head);
    const table = { rows: [["Year", "Keeper"]] };
    const result = sync(base, file(FIRST, head + "\n| 1874 | Marren |"), doc(FIRST, table), doc(FIRST, "1874 Marren", table));
    expect(result.inserted).toHaveLength(1);
  });

  test("a quote only partly in the doc is left to a person, never dropped or doubled", () => {
    const base = file(FIRST, LAST);
    const [one, two] = ["Quoted by the reviewer.", "Added to the quote in git."];
    for (const [had, next] of [[one, `> ${one}\n>\n> ${two}`], [two, `> ${one}\n>\n> ${two}`]] as const) {
      const result = sync(base, file(FIRST, next, LAST), old, doc(FIRST, { quote: [had] }, LAST));
      expect(result.inserted).toEqual([]);
      expect(result.report.join()).toContain("add the rest by hand");
    }
    const whole = sync(base, file(FIRST, `> ${one}\n>\n> ${two}`, MORE, LAST), old, doc(FIRST, { quote: [one, two] }, LAST));
    expect(whole).toEqual({ inserted: [["s.Quotedbythereviewerq", MORE]], report: [] });
  });
});

describe("command line", () => {
  const cli = join(import.meta.dir, "..", "src", "cli.ts");

  function repository() {
    const dir = mkdtempSync(join(tmpdir(), "docsync-test-"));
    const git = (...args: string[]) => {
      const r = Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args]);
      if (r.exitCode) throw new Error(r.stderr.toString());
    };
    const run = (...args: string[]) => {
      const r = Bun.spawnSync([process.execPath, "--no-env-file", cli, ...args], { cwd: dir, env: { ...process.env, DOCSYNC_CWD: "" } });
      return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
    };
    const put = (name: string, text: string) => writeFileSync(join(dir, name), text);
    const get = (name: string) => readFileSync(join(dir, name), "utf8");
    git("init", "-q");
    put("ch.md", CHAPTER);
    git("add", "ch.md");
    git("commit", "-qm", "base");
    return { dir, git, run, put, get };
  }

  test("bind, land, write back and rebind", () => {
    const r = repository();
    expect(r.run("prepare", "ch.md").out).toBe(prepare(CHAPTER));
    expect(r.run("bind", "ch.md", "--origin", "https://example.com/doc", "--synced-rev", "1").code).toBe(0);
    expect(JSON.parse(r.run("status", "ch.md").out)).toMatchObject({ bound: true, record: "git", fileChangedSinceBase: false });
    r.put("old.xml", OLD);
    r.put("delta.xml", DELTA);
    r.put("edits.json", r.run("edits", "ch.md", "--old", "old.xml", "--delta", "delta.xml", "--from-binding").out);
    const preview = r.run("apply", "ch.md", "--edits", "edits.json", "--from-binding");
    expect(preview.out).toContain("file hash changed");
    expect(r.get("ch.md")).toBe(CHAPTER);
    expect(r.run("apply", "ch.md", "--edits", "edits.json", "--from-binding", "--write").code).toBe(0);
    expect(r.get("ch.md")).toBe(landed());
    expect(r.run("rebind", "ch.md", "--synced-rev", "11", "--old", "old.xml").code).toBe(1);

    r.put("ch.md", EDITED);
    r.git("add", "-A");
    r.git("commit", "-qm", "edited");
    r.put("now.xml", NOW);
    const back = JSON.parse(r.run("doc-ops", "ch.md", "--old", "old.xml", "--now", "now.xml", "--from-binding").out);
    expect(back.ops).toHaveLength(6);
    r.put("after.xml", AFTER);
    expect(r.run("rebind", "ch.md", "--synced-rev", "11", "--old", "after.xml").code).toBe(0);
    expect(JSON.parse(r.run("status", "ch.md").out)).toMatchObject({ syncedRev: "11", fileChangedSinceBase: false });
  });

  test("a stale base merges cleanly or stops on a conflict", () => {
    const r = repository();
    r.run("bind", "ch.md", "--origin", "u", "--synced-rev", "1");
    const edit = { ops: [{ op: "replace", block: 0, text: "The tide clocks of Wim {#sec-tides}" }] };
    r.put("e.json", JSON.stringify(edit));
    r.put("ch.md", CHAPTER.replace("before 1890", "before 1892"));
    expect(r.run("apply", "ch.md", "--edits", "e.json", "--base-commit", "HEAD", "--write").code).toBe(0);
    expect(r.get("ch.md")).toContain("of Wim");
    expect(r.get("ch.md")).toContain("before 1892");
    const clash = CHAPTER.replace("of Vell", "of Zed");
    r.put("ch.md", clash);
    const refused = r.run("apply", "ch.md", "--edits", "e.json", "--base-commit", "HEAD", "--write");
    expect(refused).toMatchObject({ code: 1 });
    expect(refused.err).toContain("conflict");
    expect(r.get("ch.md")).toBe(clash);
    const settled = r.run("apply", "ch.md", "--edits", "e.json", "--from-binding", "--write");
    expect(settled.err).toContain("conflict resolved for git");
    expect(r.get("ch.md")).toBe(clash);
  });

  test("a guard refuses an edit that breaks it, and fails closed", () => {
    const r = repository();
    r.put("guard.sh", '#!/bin/sh\n! grep -q Wim "$1"\n');
    r.put("broken.sh", "#!/bin/sh\nexit 3\n");
    chmodSync(join(r.dir, "guard.sh"), 0o755);
    chmodSync(join(r.dir, "broken.sh"), 0o755);
    r.put("e.json", JSON.stringify({ ops: [{ op: "replace", block: 0, text: "Wim {#sec-tides}" }] }));
    const refused = r.run("apply", "ch.md", "--edits", "e.json", "--guard", "./guard.sh", "--write");
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("guard");
    expect(r.run("apply", "ch.md", "--edits", "e.json", "--guard", "./broken.sh", "--write").err).toContain("could not run");
    expect(r.get("ch.md")).toBe(CHAPTER);
  });

  test("bad input is a refusal or an error, never a stack trace", () => {
    const r = repository();
    r.put("bad.xml", "<doc");
    r.put("e.json", "[1]");
    r.put("crlf.md", "a\r\n");
    r.put("latin1.md", "");
    writeFileSync(join(r.dir, "latin1.md"), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
    for (const [args, code] of [
      [["edits", "ch.md", "--old", "bad.xml", "--delta", "bad.xml"], 2],
      [["apply", "ch.md", "--edits", "e.json"], 1],
      [["apply", "missing.md", "--edits", "e.json"], 2],
      [["blocks", "crlf.md"], 1],
      [["blocks", "latin1.md"], 2],
      [["apply", "ch.md"], 2],
      [["bind", "ch.md", "--origin", "u", "--synced-rev", "1", "--record", "both"], 2],
      [["nonsense", "ch.md"], 2],
    ] as const) {
      const result = r.run(...args);
      expect([args, result.code]).toEqual([args, code]);
      expect(result.err).not.toMatch(/\n\s+at /);
    }
    expect(() => applyText(CHAPTER, null)).toThrow(Refused);
  });

  test("apply refuses a prefer value other than git or doc as a usage error", () => {
    const r = repository();
    r.put("ops.json", '{"ops":[]}');
    r.put("ch.md", EDITED);
    r.git("add", "-A");
    r.git("commit", "-qm", "edited");
    const result = r.run("apply", "ch.md", "--edits", "ops.json", "--base-commit", "HEAD~1", "--prefer", "both");
    expect(result.code).toBe(2);
    expect(result.err).toContain("--prefer is git or doc");
  });

  test("bind stores the connector name on the binding", () => {
    const r = repository();
    expect(r.run("bind", "ch.md", "--origin", "https://example.com/doc", "--synced-rev", "1", "--connector", "docs-main").code).toBe(0);
    const [entry] = JSON.parse(r.get(".docsync.json")).bindings;
    expect(entry).toMatchObject({ path: "ch.md", tool: "claude-docs", connector: "docs-main" });
  });

  test("the doc commands refuse a file bound to a Word file or a spreadsheet", () => {
    const word = repository();
    word.put("old.xml", OLD);
    word.put("e.json", "[]");
    expect(word.run("create", "ch.md", "--word", join(word.dir, "ch.docx")).code).toBe(0);
    expect(word.run("bind", "ch.md", "--word", join(word.dir, "ch.docx")).code).toBe(0);

    const sheet = repository();
    sheet.put("old.xml", OLD);
    sheet.put("e.json", "[]");
    sheet.put("ledger.json", ledger([{ citation_id: "a" }]));
    writeFileSync(join(sheet.dir, "ledger.xlsx"), workbook([{ name: "Citations", rows: sheetRows([{ citation_id: "a" }]) }]));
    sheet.git("add", "-A");
    sheet.git("commit", "-qm", "ledger");
    expect(sheet.run("sheet", "bind", "ledger.json", "--xlsx", join(sheet.dir, "ledger.xlsx")).code).toBe(0);

    const tree = (dir: string) => Object.fromEntries(
      readdirSync(dir, { recursive: true, encoding: "utf8" })
        .filter((name) => (name === join(".git", "config") || !name.split(sep).includes(".git")) && statSync(join(dir, name)).isFile())
        .sort()
        .map((name) => [name, readFileSync(join(dir, name)).toString("base64")]),
    );
    for (const [r, file, other] of [[word, "ch.md", "Word file"], [sheet, "ledger.json", "spreadsheet"]] as const) {
      const before = tree(r.dir);
      expect(Object.keys(before)).toEqual(expect.arrayContaining([file, ".docsync.json", join(".git", "config")]));
      for (const args of [
        ["edits", file, "--old", "old.xml", "--delta", "old.xml", "--from-binding"],
        ["apply", file, "--edits", "e.json", "--from-binding"],
        ["doc-ops", file, "--old", "old.xml", "--now", "old.xml", "--from-binding"],
        ["rebind", file, "--synced-rev", "2", "--old", "old.xml"],
      ]) {
        const result = r.run(...args);
        expect([args[0], result.code, result.err]).toEqual([args[0], 1, expect.stringContaining(`is bound to a ${other}`)]);
        expect(tree(r.dir)).toEqual(before);
      }
    }
  });
});
