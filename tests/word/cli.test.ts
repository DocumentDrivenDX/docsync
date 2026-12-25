import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMarks, replaceShared, digest, copies } from "../../src/docx/files.ts";
import { CHAPTER, edit, part, swap } from "./make.ts";

const CLI = join(import.meta.dir, "../../src/cli.ts");

function setup(chapter = CHAPTER) {
  const root = mkdtempSync(join(tmpdir(), "docsync-word-"));
  const repo = join(root, "repo");
  const shared = join(root, "Shared Folder");
  mkdirSync(repo);
  mkdirSync(shared);
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args]);
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    return r.stdout.toString();
  };
  git("init", "-q");
  writeFileSync(join(repo, "chapter.md"), chapter);
  git("add", "-A");
  git("commit", "-qm", "start");
  const run = (...args: string[]) => {
    const r = Bun.spawnSync([process.execPath, CLI, ...args], { cwd: repo });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  const ok = (...args: string[]) => {
    const r = run(...args);
    if (r.code !== 0) throw new Error(`${args.join(" ")}: ${r.out}${r.err}`);
    return r.out;
  };
  const docx = join(shared, "Harbour chapter.docx");
  const md = () => readFileSync(join(repo, "chapter.md"), "utf8");
  const commit = () => {
    git("add", "-A");
    git("commit", "-qm", "sync");
  };
  const bind = () => {
    ok("create", "chapter.md", "--word", docx);
    ok("bind", "chapter.md", "--word", docx, "--name", "harbour");
    commit();
  };
  const theirs = (from: string, to: string) => writeFileSync(docx, swap(readFileSync(docx), from, to));
  const mine = (from: string, to: string) => writeFileSync(join(repo, "chapter.md"), md().replace(from, to));
  return { root, repo, shared, docx, git, run, ok, md, commit, bind, theirs, mine };
}

describe("a whole round", () => {
  test("create, bind, edit in Word, pull, edit in git, push", () => {
    const s = setup();
    s.bind();
    expect(JSON.parse(s.ok("status", "chapter.md"))).toMatchObject({
      bound: true, tool: "word", name: "harbour", fileChangedSinceBase: false, wordChangedSinceBase: false,
    });
    for (const file of [".docsync.json", ".gitattributes", ".docsync/word/harbour.json"])
      expect(readFileSync(join(s.repo, file), "utf8")).not.toContain(s.root);
    expect(s.git("ls-files")).not.toContain(".docx");

    s.theirs("quay was repaired", "quay was mended");
    expect(JSON.parse(s.ok("status", "chapter.md")).wordChangedSinceBase).toBe(true);
    const preview = s.ok("pull", "chapter.md");
    expect(preview).toContain("nothing written");
    expect(preview).toContain("+> The quay was mended");
    expect(s.md()).toBe(CHAPTER);
    s.ok("pull", "chapter.md", "--write");
    expect(s.md()).toBe(CHAPTER.replace("quay was repaired", "quay was mended"));
    expect(s.md().startsWith("---\nid: CH-1\n---\n")).toBe(true);
    expect(s.ok("pull", "chapter.md", "--write")).toContain("file unchanged");
    s.commit();

    s.mine("over many years", "over twelve years");
    expect(s.run("push", "chapter.md").err).toContain("commit it before pushing");
    s.commit();
    const before = readFileSync(s.docx);
    expect(s.ok("push", "chapter.md")).toContain("nothing written");
    expect(readFileSync(s.docx).equals(before)).toBe(true);
    const pushed = s.ok("push", "chapter.md", "--write");
    expect(pushed).toContain("now say the same thing");
    expect(part(readFileSync(s.docx))).toContain("twelve");
    const backups = join(s.repo, ".git/docsync-backups");
    expect(readFileSync(join(backups, readdirSync(backups)[0]!)).equals(before)).toBe(true);
    expect(readdirSync(s.shared)).toEqual(["Harbour chapter.docx"]);
    s.commit();
    expect(s.ok("push", "chapter.md", "--write")).toContain("needs no change");
    expect(s.git("status", "--porcelain")).toBe("");
  });

  test("push needs the base committed, so a discarded pull cannot undo Word's words unseen", () => {
    const s = setup();
    s.bind();
    s.theirs("quay was repaired", "quay was mended");
    s.ok("pull", "chapter.md", "--write");
    s.git("checkout", "--", "chapter.md");
    expect(s.run("push", "chapter.md").err).toContain("differs from the committed one");
    s.git("checkout", "--", ".");
    expect(s.ok("push", "chapter.md")).toContain("needs no change");
  });

  test("a copy saved without its structure is not written from or into without being told", () => {
    const s = setup();
    s.bind();
    const flat = edit(readFileSync(s.docx), (xml) => xml.replace(/<w:pStyle [^>]*\/>|<w:numPr>.*?<\/w:numPr>|<w:r><w:rPr><w:rStyle [^>]*\/><\/w:rPr><w:footnoteReference [^>]*\/><\/w:r>/g, ""));
    writeFileSync(s.docx, flat);
    expect(s.ok("pull", "chapter.md")).toContain("WARNING");
    expect(s.run("pull", "chapter.md", "--write").err).toContain("lost its structure");
    expect(s.md()).toBe(CHAPTER);
    s.mine("over many years", "over twelve years");
    s.commit();
    expect(s.run("push", "chapter.md", "--write").err).toContain("lost its structure");
    expect(readFileSync(s.docx).equals(flat)).toBe(true);
    s.ok("pull", "chapter.md", "--write", "--accept-loss");
    expect(s.md()).not.toBe(CHAPTER);
  });

  test("a snapshot and binding that disagree are refused", () => {
    const s = setup();
    s.bind();
    writeFileSync(join(s.repo, ".docsync/word/harbour.json"), "{}\n");
    expect(s.run("pull", "chapter.md").err).toContain("do not agree");
  });

  test("a snapshot written by a different reader version is refused until the file is bound again", () => {
    const s = setup();
    s.bind();
    const snapshot = join(s.repo, ".docsync/word/harbour.json");
    const old = readFileSync(snapshot, "utf8");
    const changed = old.replace(/"reader": [^,\n]+/, '"reader": 0');
    expect(changed).not.toBe(old);
    writeFileSync(snapshot, changed);
    const binding = join(s.repo, ".docsync.json");
    writeFileSync(binding, readFileSync(binding, "utf8").replace(createHash("sha256").update(old).digest("hex"), createHash("sha256").update(changed).digest("hex")));
    s.commit();
    const original = readFileSync(s.docx);
    s.theirs("quay was repaired", "quay was mended");
    const files = ["chapter.md", ".docsync/word/harbour.json", ".docsync.json"];
    const state = () => files.map((file) => readFileSync(join(s.repo, file)));
    const docx = readFileSync(s.docx);
    const before = state();
    for (const command of [["pull"], ["push"], ["status"], ["pull", "--write"], ["push", "--write"]]) {
      const refused = s.run(...command, "chapter.md");
      expect(refused.code).toBe(1);
      expect(refused.err).toContain("bind the file again");
    }
    expect(state()).toEqual(before);
    expect(readFileSync(s.docx).equals(docx)).toBe(true);
    writeFileSync(s.docx, original);
    s.ok("bind", "chapter.md", "--word", s.docx, "--name", "harbour");
    s.commit();
    expect(s.run("pull", "chapter.md").code).toBe(0);
  });

  test("a conflicting edit goes to the side named by prefer on pull", () => {
    const sides: [string[], string, string, string][] = [
      [[], "git", "rebuilt", "mended"],
      [["--prefer", "doc"], "doc", "mended", "rebuilt"],
      [["--prefer", "git"], "git", "rebuilt", "mended"],
    ];
    for (const [extra, side, kept, lost] of sides) {
      const s = setup();
      s.bind();
      s.mine("quay was repaired", "quay was rebuilt");
      s.theirs("quay was repaired", "quay was mended");
      expect(s.ok("pull", "chapter.md", "--write", ...extra)).toContain(`conflict resolved for ${side}`);
      expect(s.md()).toContain(`quay was ${kept}`);
      expect(s.md()).not.toContain(`quay was ${lost}`);
    }
  });

  test("a conflicting edit goes to the side named by prefer on push", () => {
    const sides: [string[], string, string, string][] = [
      [[], "git", "rebuilt", "mended"],
      [["--prefer", "doc"], "doc", "mended", "rebuilt"],
      [["--prefer", "git"], "git", "rebuilt", "mended"],
    ];
    for (const [extra, side, kept, lost] of sides) {
      const s = setup();
      s.bind();
      s.mine("quay was repaired", "quay was rebuilt");
      s.commit();
      s.theirs("quay was repaired", "quay was mended");
      expect(s.ok("push", "chapter.md", "--write", ...extra)).toContain(`conflict resolved for ${side}`);
      expect(part(readFileSync(s.docx))).toContain(`quay was ${kept}`);
      expect(part(readFileSync(s.docx))).not.toContain(`quay was ${lost}`);
      expect(s.md()).toContain("quay was rebuilt");
    }
  });

  test("a conflicting edit goes to the side recorded when the file was bound", () => {
    const s = setup();
    s.ok("create", "chapter.md", "--word", s.docx);
    s.ok("bind", "chapter.md", "--word", s.docx, "--name", "harbour", "--record", "doc");
    s.commit();
    s.mine("quay was repaired", "quay was rebuilt");
    s.theirs("quay was repaired", "quay was mended");
    expect(s.ok("pull", "chapter.md", "--write")).toContain("conflict resolved for doc");
    expect(s.md()).toContain("quay was mended");
    expect(s.md()).not.toContain("quay was rebuilt");
  });

  test("status reports a pending tracked change in its notes", () => {
    const s = setup();
    s.bind();
    expect(JSON.parse(s.ok("status", "chapter.md")).notes).toEqual([]);
    writeFileSync(s.docx, edit(readFileSync(s.docx), (xml) => xml.replace("</w:p>", '<w:ins w:id="90" w:author="A"><w:r><w:t>added</w:t></w:r></w:ins></w:p>')));
    expect(JSON.parse(s.ok("status", "chapter.md")).notes.join()).toContain("1 pending tracked change");
  });

  test("another clone says where its own copy is, and a different document is refused", () => {
    const s = setup();
    s.bind();
    s.git("config", "--unset", "docsync.harbour.path");
    expect(s.run("pull", "chapter.md").err).toContain("locate");
    const other = setup("# Other\n\nNothing alike at all here.\n\nNor here either.\n");
    other.ok("create", "chapter.md", "--word", other.docx);
    expect(s.run("locate", "chapter.md", "--word", other.docx).err).toContain("different document");
    s.ok("locate", "chapter.md", "--word", s.docx);
    expect(s.ok("pull", "chapter.md")).toContain("file unchanged");
  });

  test("bind lists how the two differ and writes nothing", () => {
    const s = setup();
    s.ok("create", "chapter.md", "--word", s.docx);
    s.theirs("quay was repaired", "quay was mended");
    const r = s.run("bind", "chapter.md", "--word", s.docx);
    expect([r.code, r.err.includes("do not say the same thing"), r.err.includes("mended")]).toEqual([1, true, true]);
    expect(existsSync(join(s.repo, ".docsync.json"))).toBe(false);
  });

  test("import starts a project from a .docx", () => {
    const s = setup();
    s.ok("create", "chapter.md", "--word", s.docx);
    writeFileSync(join(s.repo, "taken.md"), s.ok("import", s.docx));
    s.commit();
    s.ok("bind", "taken.md", "--word", s.docx);
    expect(readFileSync(join(s.repo, ".docsync.json"), "utf8")).toContain("word:taken");
  });

  test("a file has one binding, and each kind of command refuses the other kind", () => {
    const s = setup();
    s.bind();
    expect(s.run("bind", "chapter.md", "--origin", "https://example.invalid/d", "--synced-rev", "1").err).toContain("one binding");
    expect(s.run("edits", "chapter.md", "--from-binding", "--old", "chapter.md", "--delta", "chapter.md").err).toContain("use pull and push");
    expect(s.run("rebind", "chapter.md", "--synced-rev", "1", "--old", "chapter.md").err).toContain("use pull and push");
  });

  test("a guard that starts failing stops a pull", () => {
    const s = setup();
    s.bind();
    const guard = join(s.root, "guard.sh");
    writeFileSync(guard, '#!/bin/sh\n! grep -q mended "$1"\n', { mode: 0o755 });
    s.theirs("quay was repaired", "quay was mended");
    expect(s.run("pull", "chapter.md", "--guard", guard, "--write").err).toContain("guard");
    expect(s.md()).toBe(CHAPTER);
  });
});

describe("the shared folder", () => {
  test("an open file is not replaced, whatever the owner file is called", () => {
    for (const owner of ["~$Harbour chapter.docx", "~$rbour chapter.docx", ".~lock.Harbour chapter.docx#"]) {
      const s = setup();
      s.bind();
      s.mine("over many years", "over twelve years");
      s.commit();
      writeFileSync(join(s.shared, owner), "x");
      expect(openMarks(s.docx)).toEqual([owner]);
      const before = readFileSync(s.docx);
      expect(s.run("push", "chapter.md", "--write").err).toContain("appears to be open");
      expect(readFileSync(s.docx).equals(before)).toBe(true);
      expect(s.ok("pull", "chapter.md")).toContain("appears to be open");
    }
  });

  test("conflict copies are named and left alone", () => {
    const s = setup();
    s.bind();
    const names = [
      "Harbour chapter-LAPTOP.docx", "Harbour chapter (Sam's conflicted copy 2026-11-26).docx", "Harbour chapter 2.docx",
    ];
    for (const name of [...names, "Harbour chapters.docx", "Unrelated.docx"]) writeFileSync(join(s.shared, name), "x");
    expect(copies(s.docx)).toEqual([...names].sort());
    expect(s.ok("pull", "chapter.md")).toContain("conflict copies");
    expect(readdirSync(s.shared)).toHaveLength(6);
  });

  test("a missing, iCloud-only, partly written or macro file is explained", () => {
    const s = setup();
    s.bind();
    const bytes = readFileSync(s.docx);
    writeFileSync(s.docx, bytes.subarray(0, bytes.length / 2));
    expect(s.run("pull", "chapter.md").err).toContain("damaged, partly written");
    rmSync(s.docx);
    expect(s.run("pull", "chapter.md").err).toContain("no file");
    writeFileSync(join(s.shared, ".Harbour chapter.docx.icloud"), "x");
    expect(s.run("pull", "chapter.md").err).toContain("iCloud");
    expect(JSON.parse(s.ok("status", "chapter.md")).problem).toContain("iCloud");
    writeFileSync(join(s.shared, "m.docm"), bytes);
    expect(s.run("import", join(s.shared, "m.docm")).err).toContain("macro");
  });

  test("a file that changed since it was read is not replaced", () => {
    const s = setup();
    s.bind();
    const read = digest(readFileSync(s.docx));
    s.theirs("quay was repaired", "quay was mended");
    const now = readFileSync(s.docx);
    expect(() => replaceShared(s.docx, Buffer.from("new"), read, join(s.root, "backups"))).toThrow("changed during the push");
    expect(readFileSync(s.docx).equals(now)).toBe(true);
    expect(readdirSync(s.shared)).toEqual(["Harbour chapter.docx"]);
  });

  test("create never overwrites", () => {
    const s = setup();
    s.ok("create", "chapter.md", "--word", s.docx);
    expect(s.run("create", "chapter.md", "--word", s.docx).err).toContain("never overwrites");
    renameSync(s.docx, join(s.shared, "kept.docx"));
  });
});
