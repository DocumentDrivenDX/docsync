import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { editsBetween, type Edit, FORMAT } from "../src/proposal.ts";
import { applyText, Refused } from "../src/markdown.ts";
import { editsFromRead } from "../src/claude-docs.ts";
import { CHAPTER as WORD_CHAPTER, swap } from "./word/make.ts";

const fixture = (name: string) => readFileSync(join(import.meta.dir, "fixtures", name), "utf8");
const CHAPTER = fixture("chapter.md");
const [OLD, DELTA] = ["old.xml", "delta.xml"].map(fixture) as [string, string];
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

const occurrences = (text: string, part: string) => text.split(part).length - 1;

function replay(before: string, edits: Edit[]): string {
  let text = before;
  for (const e of edits) {
    expect(e.old).not.toBe("");
    expect(occurrences(before, e.old)).toBe(1);
    expect(occurrences(text, e.old)).toBe(1);
    text = text.replace(e.old, () => e.new);
  }
  let at = 0;
  for (const e of edits) {
    const found = before.indexOf(e.old);
    expect(found).toBeGreaterThanOrEqual(at);
    at = found + e.old.length;
  }
  return text;
}

describe("edits between two texts", () => {
  const cases: [string, string, string][] = [
    ["no change", "a b c\n", "a b c\n"],
    ["one word", "The quay was repaired.\n", "The quay was mended.\n"],
    ["a repeated word", "a a a a a\n", "a a b a a\n"],
    ["repeated lines", "| x |\n| x |\n| x |\n", "| x |\n| y |\n| x |\n"],
    ["an insertion at the start", "same\nsame\n", "new\nsame\nsame\n"],
    ["an insertion at the end", "same\nsame\n", "same\nsame\nnew\n"],
    ["everything removed", "one two\n", ""],
    ["a trailing newline added", "end", "end\n"],
    ["an edit that recreates a later old", "ab ab\ncd\n", "cd cd\nab\n"],
    ["non-ASCII and a byte-order mark", "\uFEFFcafé — “quoted”\n", "\uFEFFcafé — “cited”\n"],
  ];
  for (const [name, before, after] of cases)
    test(name, () => {
      const edits = editsBetween(before, after);
      expect(replay(before, edits)).toBe(after);
      if (before === after) expect(edits).toEqual([]);
    });

  test("an empty file is refused, since no edit could match", () => {
    expect(() => editsBetween("", "one\n")).toThrow(Refused);
  });

  test("untouched text is not carried in the edits", () => {
    const after = CHAPTER.replace("before 1890", "before 1892");
    const edits = editsBetween(CHAPTER, after);
    expect(edits).toHaveLength(1);
    expect(edits[0]!.old.length).toBeLessThan(40);
  });

  test("random edits on a repetitive text replay exactly", () => {
    let seed = 7;
    const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const words = ["the", "quay", "wall", "|", "-", "\n", " ", "[@k]", "\n\n"];
    for (let round = 0; round < 300; round++) {
      const pick = () => Array.from({ length: Math.floor(next() * 40) }, () => words[Math.floor(next() * words.length)]).join(" ");
      const before = pick() || "x";
      const parts = before.split(" ");
      for (let k = 0; k < 3; k++) {
        const at = Math.floor(next() * (parts.length + 1));
        if (next() < 0.5) parts.splice(at, 1);
        else parts.splice(at, 0, words[Math.floor(next() * words.length)]!);
      }
      const after = parts.join(" ");
      expect(replay(before, editsBetween(before, after))).toBe(after);
    }
  });
});

describe("command line", () => {
  const cli = join(import.meta.dir, "..", "src", "cli.ts");

  function repository(text = CHAPTER, name = "ch.md") {
    const top = mkdtempSync(join(tmpdir(), "docsync-proposal-"));
    const dir = join(top, "repo");
    const out = join(top, "out");
    mkdirSync(dir);
    mkdirSync(out);
    const git = (...args: string[]) => {
      const r = Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args]);
      if (r.exitCode) throw new Error(r.stderr.toString());
    };
    const run = (...args: string[]) => {
      const r = Bun.spawnSync([process.execPath, "--no-env-file", cli, ...args], { cwd: dir, env: { ...process.env, DOCSYNC_CWD: "" } });
      return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
    };
    const put = (file: string, body: string) => writeFileSync(join(dir, file), body);
    const get = (file: string) => readFileSync(join(dir, file), "utf8");
    const proposal = (file = "p.json") => JSON.parse(readFileSync(join(out, file), "utf8"));
    git("init", "-q");
    put(name, text);
    git("add", name);
    git("commit", "-qm", "base");
    return { top, dir, out, git, run, put, get, proposal };
  }

  const landed = () => applyText(CHAPTER, editsFromRead(OLD, DELTA, CHAPTER).ops);

  test("a doc round lands as a proposal file and leaves the working tree alone", () => {
    const r = repository();
    expect(r.run("bind", "ch.md", "--origin", "https://example.com/doc", "--synced-rev", "1", "--lands", "proposal").code).toBe(0);
    expect(JSON.parse(r.run("status", "ch.md").out)).toMatchObject({ lands: "proposal" });
    r.put("old.xml", OLD);
    r.put("delta.xml", DELTA);
    r.put("edits.json", r.run("edits", "ch.md", "--old", "old.xml", "--delta", "delta.xml", "--from-binding").out);

    const refused = r.run("apply", "ch.md", "--edits", "edits.json", "--from-binding", "--write");
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("lands in proposals");
    expect(r.get("ch.md")).toBe(CHAPTER);

    const done = r.run("apply", "ch.md", "--edits", "edits.json", "--from-binding", "--proposal", join(r.out, "p.json"));
    expect(done.code).toBe(0);
    expect(r.get("ch.md")).toBe(CHAPTER);
    const p = r.proposal();
    expect(p).toMatchObject({
      format: FORMAT, path: "ch.md", base_sha256: sha(CHAPTER), sha256: sha(landed()), onto: "working-tree",
      source: { tool: "claude-docs", origin: "https://example.com/doc", synced_rev: "1" },
    });
    expect(replay(CHAPTER, p.edits)).toBe(landed());
  });

  test("a later round onto the proposal's text carries only what is new", () => {
    const r = repository();
    r.run("bind", "ch.md", "--origin", "u", "--synced-rev", "1");
    r.put("old.xml", OLD);
    r.put("delta.xml", DELTA);
    r.put("edits.json", r.run("edits", "ch.md", "--old", "old.xml", "--delta", "delta.xml", "--from-binding").out);
    const first = landed();
    writeFileSync(join(r.out, "same.md"), first);
    expect(r.run("apply", "ch.md", "--edits", "edits.json", "--from-binding", "--proposal", join(r.out, "p.json"),
      "--onto", join(r.out, "same.md")).code).toBe(0);
    expect(r.proposal()).toMatchObject({ base_sha256: sha(first), sha256: sha(first), edits: [], onto: "proposal" });

    const elsewhere = first.replace("before 1890", "before 1892");
    expect(elsewhere).not.toBe(first);
    writeFileSync(join(r.out, "moved.md"), elsewhere);
    expect(r.run("apply", "ch.md", "--edits", "edits.json", "--from-binding", "--proposal", join(r.out, "p2.json"),
      "--onto", join(r.out, "moved.md"), "--since", join(r.out, "p.json")).code).toBe(0);
    expect(r.proposal("p2.json")).toMatchObject({ base_sha256: sha(elsewhere), sha256: sha(elsewhere), edits: [] });

    const more = JSON.parse(r.get("edits.json"));
    more.ops.push({ op: "replace", block: 0, text: "The tide clocks of Wim {#sec-tides}" });
    r.put("more.json", JSON.stringify(more));
    expect(r.run("apply", "ch.md", "--edits", "more.json", "--from-binding", "--proposal", join(r.out, "p3.json"),
      "--onto", join(r.out, "moved.md"), "--since", join(r.out, "p.json")).code).toBe(0);
    const third = r.proposal("p3.json");
    expect(third.edits).toEqual([{ old: "Vell", new: "Wim" }]);
    expect(replay(elsewhere, third.edits)).toBe(elsewhere.replace("of Vell", "of Wim"));
    expect(Buffer.from(third.bytes_base64, "base64").toString("utf8")).toBe(elsewhere.replace("of Vell", "of Wim"));

    const forged = { ...r.proposal(), sha256: sha("other") };
    writeFileSync(join(r.out, "forged.json"), JSON.stringify(forged));
    const refused = r.run("apply", "ch.md", "--edits", "more.json", "--from-binding", "--proposal", join(r.out, "p4.json"),
      "--onto", join(r.out, "moved.md"), "--since", join(r.out, "forged.json"));
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("sha256");
    expect(r.get("ch.md")).toBe(CHAPTER);
  });

  test("a proposal is refused inside the repository and with --write", () => {
    const r = repository();
    r.run("bind", "ch.md", "--origin", "u", "--synced-rev", "1");
    r.put("e.json", JSON.stringify({ ops: [{ op: "replace", block: 0, text: "The tide clocks of Wim {#sec-tides}" }] }));
    const inside = r.run("apply", "ch.md", "--edits", "e.json", "--from-binding", "--proposal", "p.json");
    expect(inside.code).toBe(1);
    expect(inside.err).toContain("outside the repository");
    expect(r.run("apply", "ch.md", "--edits", "e.json", "--from-binding", "--proposal", join(r.out, "p.json"), "--write").code).toBe(2);
    expect(r.run("apply", "ch.md", "--edits", "e.json", "--proposal", join(r.out, "p.json")).code).toBe(2);
    expect(r.run("apply", "ch.md", "--edits", "e.json", "--from-binding", "--onto", "ch.md").code).toBe(2);
    expect(r.run("bind", "ch.md", "--origin", "u", "--synced-rev", "1", "--lands", "git").code).toBe(2);
    expect(r.get("ch.md")).toBe(CHAPTER);
  });

  test("a doc edit that loses to the proposal's text is reported on stderr and in the report", () => {
    for (const [prefer, wins] of [[[], "of Zed"], [["--prefer", "doc"], "of Wim"]] as const) {
      const r = repository();
      r.run("bind", "ch.md", "--origin", "u", "--synced-rev", "1");
      r.put("e.json", JSON.stringify({ ops: [{ op: "replace", block: 0, text: "The tide clocks of Wim {#sec-tides}" }] }));
      const proposed = CHAPTER.replace("of Vell", "of Zed");
      writeFileSync(join(r.out, "proposed.md"), proposed);
      const done = r.run("apply", "ch.md", "--edits", "e.json", "--from-binding", "--proposal", join(r.out, "p.json"),
        "--onto", join(r.out, "proposed.md"), ...prefer);
      expect(done.code).toBe(0);
      const winner = prefer.length ? "doc" : "git";
      expect(done.err).toContain(`conflict resolved for ${winner}: proposal 'Zed' / doc 'Wim'`);
      const p = r.proposal();
      expect(p.report).toEqual([`conflict resolved for ${winner}: proposal 'Zed' / doc 'Wim'`]);
      expect(replay(proposed, p.edits)).toContain(wins);
    }
  });

  test("--since alone takes the earlier round's text as the proposal's", () => {
    const r = repository();
    r.run("bind", "ch.md", "--origin", "u", "--synced-rev", "1");
    r.put("e.json", JSON.stringify({ ops: [{ op: "replace", block: 0, text: "The tide clocks of Wim {#sec-tides}" }] }));
    expect(r.run("apply", "ch.md", "--edits", "e.json", "--from-binding", "--proposal", join(r.out, "p.json")).code).toBe(0);
    const first = Buffer.from(r.proposal().bytes_base64, "base64").toString("utf8");
    r.put("e2.json", JSON.stringify({ ops: [{ op: "replace", block: 0, text: "The tide clocks of Wim and Zed {#sec-tides}" }] }));
    expect(r.run("apply", "ch.md", "--edits", "e2.json", "--from-binding", "--proposal", join(r.out, "p2.json"),
      "--since", join(r.out, "p.json")).code).toBe(0);
    const second = r.proposal("p2.json");
    expect(second).toMatchObject({ onto: "proposal", base_sha256: sha(first) });
    expect(replay(first, second.edits)).toBe(CHAPTER.replace("of Vell", "of Wim and Zed"));
  });

  test("a proposal file is not written through a symbolic link or into a missing directory", () => {
    const r = repository();
    r.run("bind", "ch.md", "--origin", "u", "--synced-rev", "1");
    r.put("e.json", JSON.stringify({ ops: [{ op: "replace", block: 0, text: "The tide clocks of Wim {#sec-tides}" }] }));
    symlinkSync(join(r.dir, "link.json"), join(r.out, "sym.json"));
    const linked = r.run("apply", "ch.md", "--edits", "e.json", "--from-binding", "--proposal", join(r.out, "sym.json"));
    expect(linked.code).toBe(1);
    expect(linked.err).toContain("symbolic link");
    expect(existsSync(join(r.dir, "link.json"))).toBe(false);
    const missing = r.run("apply", "ch.md", "--edits", "e.json", "--from-binding", "--proposal", join(r.out, "none", "p.json"));
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("does not exist");
  });

  test("a binding without lands keeps writing the working tree, and a bad lands is refused", () => {
    const r = repository();
    r.run("bind", "ch.md", "--origin", "u", "--synced-rev", "1");
    expect(r.get(".docsync.json")).not.toContain("lands");
    r.put("e.json", JSON.stringify({ ops: [{ op: "replace", block: 0, text: "The tide clocks of Wim {#sec-tides}" }] }));
    expect(r.run("apply", "ch.md", "--edits", "e.json", "--from-binding", "--write").code).toBe(0);
    expect(r.get("ch.md")).toContain("of Wim");
    const bindings = JSON.parse(r.get(".docsync.json"));
    bindings.bindings[0].lands = "elsewhere";
    r.put(".docsync.json", JSON.stringify(bindings));
    const refused = r.run("status", "ch.md");
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("lands");
  });

  test("a Word pull lands as a proposal file; the file and the snapshot stay", () => {
    const r = repository(WORD_CHAPTER, "chapter.md");
    const docx = join(r.top, "Shared", "chapter.docx");
    mkdirSync(join(r.top, "Shared"));
    expect(r.run("create", "chapter.md", "--word", docx).code).toBe(0);
    expect(r.run("bind", "chapter.md", "--word", docx, "--name", "harbour", "--lands", "proposal").code).toBe(0);
    r.git("add", "-A");
    r.git("commit", "-qm", "bind");
    const snapshot = r.get(".docsync/word/harbour.json");
    writeFileSync(docx, swap(readFileSync(docx), "quay was repaired", "quay was mended"));

    const refused = r.run("pull", "chapter.md", "--write");
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("lands in proposals");

    const done = r.run("pull", "chapter.md", "--proposal", join(r.out, "w.json"));
    expect(done.code).toBe(0);
    expect(r.get("chapter.md")).toBe(WORD_CHAPTER);
    expect(r.get(".docsync/word/harbour.json")).toBe(snapshot);
    const expected = WORD_CHAPTER.replace("quay was repaired", "quay was mended");
    const p = r.proposal("w.json");
    expect(p).toMatchObject({ path: "chapter.md", base_sha256: sha(WORD_CHAPTER), sha256: sha(expected), source: { tool: "word", origin: "word:harbour" } });
    expect(replay(WORD_CHAPTER, p.edits)).toBe(expected);

    writeFileSync(join(r.out, "proposed.md"), expected.replace("two* ledgers", "three* ledgers"));
    expect(r.run("pull", "chapter.md", "--proposal", join(r.out, "w2.json"), "--onto", join(r.out, "proposed.md")).code).toBe(0);
    expect(r.proposal("w2.json")).toMatchObject({ onto: "proposal", edits: [] });
    expect(r.run("pull", "chapter.md", "--proposal", join(r.out, "w3.json"), "--onto", join(r.out, "proposed.md"),
      "--since", join(r.out, "w.json")).code).toBe(0);
    expect(r.proposal("w3.json")).toMatchObject({ onto: "proposal", edits: [] });
    expect(JSON.parse(r.run("status", "chapter.md").out)).toMatchObject({ lands: "proposal" });
  });
});
