import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readZip } from "../../src/docx/zip.ts";
import { readXlsx, worksheetXml } from "../../src/sheet/xlsx.ts";
import { ledger, sheetRows, workbook, type RowInput } from "./make.ts";

const CLI = join(import.meta.dir, "../../src/cli.ts");

function setup(items: RowInput[] = [
  { citation_id: "c1", chapter: "1", status: "not_checked", reviewer: "reviewer-1", label: "keep" },
  { citation_id: "c2", chapter: "1", status: "not_checked" },
]) {
  const root = mkdtempSync(join(tmpdir(), "docsync-sheet-"));
  const repo = join(root, "repo");
  const shared = join(root, "Shared Folder");
  mkdirSync(repo);
  mkdirSync(shared);
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args]);
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    return r.stdout.toString();
  };
  git("init", "-q");
  const xlsx = join(shared, "Citations ledger.xlsx");
  const book = (rows: RowInput[] = items) => writeFileSync(xlsx, workbook([
    { name: "Citations", rows: sheetRows(rows), tail: "<!-- keep-comment --><legacyDrawing r:id=\"rId9\"/>" },
    { name: "Notes", rows: [["leave this tab"]] },
  ]));
  book();
  const file = join(repo, "ledger.json");
  writeFileSync(file, ledger(items));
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
  const text = () => readFileSync(file, "utf8");
  const data = () => JSON.parse(text()) as { columns: { id: string; label?: string }[]; rows: Record<string, string>[] };
  const put = (rows: RowInput[]) => writeFileSync(file, ledger(rows));
  const commit = () => {
    git("add", "-A");
    git("commit", "-qm", "sync");
  };
  const bind = () => {
    ok("sheet", "bind", "ledger.json", "--xlsx", xlsx, "--name", "cites");
    commit();
  };
  return { root, repo, shared, xlsx, git, run, ok, text, data, put, commit, bind, book, items };
}

const packed = (bytes: Uint8Array, name: string) => readZip(bytes).find((entry) => entry.name === name)?.packed;

function nothingWritten(s: ReturnType<typeof setup>) {
  for (const path of [".docsync/sheet", ".docsync.json", ".gitattributes"]) expect(existsSync(join(s.repo, path))).toBe(false);
  const config = Bun.spawnSync(["git", "-C", s.repo, "config", "--local", "--get-regexp", "docsync"]);
  expect(config.stdout.toString()).toBe("");
}

describe("sheet commands", () => {
  test("bind, pull a verdict, and push a chapter without touching the rest of the workbook", () => {
    const s = setup();
    s.bind();
    const status = JSON.parse(s.ok("sheet", "status", "ledger.json"));
    expect(status).toMatchObject({
      bound: true, tool: "sheet", backend: "xlsx", name: "cites", tab: "Citations",
      fileChangedSinceBase: false, sheetChangedSinceBase: false,
    });
    for (const file of [".docsync.json", ".gitattributes", ".docsync/sheet/cites.json"]) {
      const text = readFileSync(join(s.repo, file), "utf8");
      expect(text).not.toContain(s.root);
      expect(text).not.toContain("access_token");
    }
    expect(readFileSync(join(s.repo, ".docsync.json"), "utf8")).not.toContain("target");
    expect(s.git("ls-files")).not.toContain(".xlsx");
    expect(s.git("config", "--local", "--get", "docsync.sheet.cites.path").trim()).toBe(realpathSync(s.xlsx));

    s.book([
      { citation_id: "c1", chapter: "9", status: "stale", verdict: "supported", fix: "cite p. 4", reviewer: "reviewer-1", label: "keep" },
      { citation_id: "c2", chapter: "1", status: "not_checked", verdict: "maybe" },
    ]);
    const before = readFileSync(s.xlsx);
    const preview = s.ok("sheet", "pull", "ledger.json");
    expect(preview).toContain("nothing written");
    expect(preview).toContain("c1 verdict: '' -> 'supported'");
    expect(preview).toContain("hold c2");
    expect(preview).toContain("the sheet has '9'");
    expect(s.text()).toContain('"verdict": ""');
    expect(readFileSync(s.xlsx).equals(before)).toBe(true);

    const pulled = s.ok("sheet", "pull", "ledger.json", "--write");
    expect(pulled).toContain("wrote ledger.json and .docsync/sheet/cites.json");
    const data = s.data();
    expect(data.rows[0]).toMatchObject({ citation_id: "c1", chapter: "1", status: "not_checked", verdict: "supported", fix: "cite p. 4", reviewer: "reviewer-1", label: "keep" });
    expect(data.rows[1]?.verdict).toBe("");
    expect(data.columns.find((column) => column.id === "verdict")?.label).toBe("Verdict");
    s.commit();
    s.book([
      { citation_id: "c1", chapter: "1", status: "not_checked", verdict: "supported", fix: "cite p. 4", reviewer: "reviewer-1" },
      { citation_id: "c2", chapter: "1", status: "not_checked", verdict: "maybe" },
    ]);

    const pulledRows = s.data().rows;
    s.put([
      { ...pulledRows[0], chapter: "2" },
      pulledRows[1] ?? { citation_id: "c2" },
    ] as unknown as RowInput[]);
    expect(s.run("sheet", "push", "ledger.json").err).toContain("commit it before pushing");
    s.commit();
    const intact = readFileSync(s.xlsx);
    expect(s.ok("sheet", "push", "ledger.json")).toContain("nothing written");
    expect(readFileSync(s.xlsx).equals(intact)).toBe(true);
    const pushed = s.ok("sheet", "push", "ledger.json", "--write");
    expect(pushed).toContain("c1 chapter: '1' -> '2'");
    expect(pushed).toContain("wrote ");
    expect(pushed).toContain("docsync-backups");
    const after = readFileSync(s.xlsx);
    expect(readXlsx(after, "Citations").rows[0]?.cells).toMatchObject({ chapter: "2", verdict: "supported", reviewer: "reviewer-1", scratch: "keep-me" });
    expect(readXlsx(after, "Citations").rows[1]?.cells.verdict).toBe("maybe");
    expect(readXlsx(after, "Notes").rows[0]?.cells).toBeUndefined();
    expect(listNote(after)).toContain("leave this tab");
    const xml = worksheetXml(after, "Citations");
    expect(xml).toContain("<!-- keep-comment -->");
    expect(xml).toContain("<legacyDrawing r:id=\"rId9\"/>");
    for (const name of ["xl/sharedStrings.xml", "xl/styles.xml", "xl/comments1.xml", "xl/worksheets/sheet2.xml"])
      expect(Buffer.from(packed(after, name)!).equals(Buffer.from(packed(intact, name)!))).toBe(true);
    s.commit();
    expect(s.git("status", "--porcelain")).toBe("");
  });

  test("a conflicting row is held and the other row is still pushed", () => {
    const s = setup();
    s.bind();
    s.put([
      { citation_id: "c1", chapter: "git", status: "current", reviewer: "reviewer-1", label: "keep" },
      { citation_id: "c2", chapter: "only-git", status: "current" },
    ]);
    s.commit();
    s.book([
      { citation_id: "c1", chapter: "sheet", status: "not_checked", reviewer: "reviewer-1" },
      { citation_id: "c2", chapter: "1", status: "not_checked" },
    ]);
    const before = readFileSync(s.xlsx);
    const preview = s.ok("sheet", "push", "ledger.json");
    expect(preview).toContain("hold c1");
    expect(preview).toContain("changed on both sides");
    expect(preview).toContain("c2 chapter: '1' -> 'only-git'");
    expect(readFileSync(s.xlsx).equals(before)).toBe(true);
    s.ok("sheet", "push", "ledger.json", "--write");
    const grid = readXlsx(readFileSync(s.xlsx), "Citations");
    expect(grid.rows.find((row) => row.cells.citation_id === "c1")?.cells.chapter).toBe("sheet");
    expect(grid.rows.find((row) => row.cells.citation_id === "c2")?.cells.chapter).toBe("only-git");
    expect(grid.rows.find((row) => row.cells.citation_id === "c2")?.cells.status).toBe("current");
  });

  test("a key that left the ledger is retired and its reviewer cell stays", () => {
    const s = setup([{ citation_id: "c1", chapter: "1", status: "current", reviewer: "reviewer-1" }]);
    s.bind();
    s.put([]);
    s.commit();
    const out = s.ok("sheet", "push", "ledger.json", "--write");
    expect(out).toContain("c1 status: 'current' -> 'retired'");
    const row = readXlsx(readFileSync(s.xlsx), "Citations").rows[0];
    expect(row?.cells.status).toBe("retired");
    expect(row?.cells.reviewer).toBe("reviewer-1");
  });

  test("a new key is appended with the reviewer cells the ledger already has", () => {
    const s = setup([{ citation_id: "c1", chapter: "1", status: "not_checked" }]);
    s.bind();
    s.put([
      { citation_id: "c1", chapter: "1", status: "not_checked" },
      { citation_id: "c3", chapter: "4", status: "not_checked", verdict: "supported", reviewer: "reviewer-2" },
    ]);
    s.commit();
    expect(s.ok("sheet", "push", "ledger.json", "--write")).toContain("append c3");
    const added = readXlsx(readFileSync(s.xlsx), "Citations").rows.find((row) => row.cells.citation_id === "c3");
    expect(added?.cells).toMatchObject({ chapter: "4", verdict: "supported", reviewer: "reviewer-2" });
  });

  test("a blank verdict is stored, and a damaged workbook writes nothing", () => {
    const s = setup([{ citation_id: "c1", chapter: "1", status: "not_checked", verdict: "supported" }]);
    s.bind();
    s.book([{ citation_id: "c1", chapter: "1", status: "not_checked", verdict: "" }]);
    s.ok("sheet", "pull", "ledger.json", "--write");
    expect(s.data().rows[0]?.verdict).toBe("");
    s.commit();
    const damaged = Buffer.from("not a zip");
    writeFileSync(s.xlsx, damaged);
    const refused = s.run("sheet", "push", "ledger.json", "--write");
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("damaged");
    expect(readFileSync(s.xlsx).equals(damaged)).toBe(true);
    expect(s.data().rows[0]?.verdict).toBe("");
    writeFileSync(s.xlsx, workbook([{
      name: "Citations",
      rows: [
        ["citation_id", "chapter", "status", "verdict", "fix", "reviewer", "note"],
        ["c1", "1", "not_checked", "", "", "reviewer-1", ""],
        ["c1", "9", "not_checked", "", "", "reviewer-1", ""],
      ],
    }]));
    const dup = s.run("sheet", "pull", "ledger.json", "--write");
    expect(dup.code).toBe(1);
    expect(dup.err).toContain("two rows");
    expect(s.data().rows).toHaveLength(1);
  });

  test("binding again only sets this clone's path", () => {
    const s = setup();
    s.bind();
    const snap = readFileSync(join(s.repo, ".docsync/sheet/cites.json"));
    s.git("config", "--unset", "docsync.sheet.cites.path");
    expect(s.run("sheet", "pull", "ledger.json").err).toContain("sheet bind");
    const other = join(s.shared, "Other.xlsx");
    writeFileSync(other, readFileSync(s.xlsx));
    const out = s.ok("sheet", "bind", "ledger.json", "--xlsx", other);
    expect(out).toContain("this clone will use");
    expect(s.git("config", "--local", "--get", "docsync.sheet.cites.path").trim()).toBe(realpathSync(other));
    expect(readFileSync(join(s.repo, ".docsync/sheet/cites.json")).equals(snap)).toBe(true);
    expect(s.run("sheet", "bind", "ledger.json", "--xlsx", other, "--name", "other").err).toContain("already bound as cites");
  });

  test("an open file is not replaced, and a conflict copy is only named", () => {
    const s = setup();
    s.bind();
    s.put([{ citation_id: "c1", chapter: "2", status: "not_checked", reviewer: "reviewer-1", label: "keep" }, { citation_id: "c2", chapter: "1", status: "not_checked" }]);
    s.commit();
    writeFileSync(join(s.shared, "~$Citations ledger.xlsx"), "x");
    const before = readFileSync(s.xlsx);
    expect(s.run("sheet", "push", "ledger.json", "--write").err).toContain("appears to be open");
    expect(readFileSync(s.xlsx).equals(before)).toBe(true);
    rmSync(join(s.shared, "~$Citations ledger.xlsx"));
    writeFileSync(join(s.shared, "Citations ledger-LAPTOP.xlsx"), "x");
    expect(s.ok("sheet", "status", "ledger.json")).toContain("Citations ledger-LAPTOP.xlsx");
  });

  test("a missing workbook is a status problem, and a broken snapshot is a refusal", () => {
    const s = setup();
    s.bind();
    rmSync(s.xlsx);
    const status = JSON.parse(s.ok("sheet", "status", "ledger.json"));
    expect(status.problem).toContain("no file");
    writeFileSync(join(s.repo, ".docsync/sheet/cites.json"), "{}\n");
    expect(s.run("sheet", "status", "ledger.json").code).toBe(1);
  });

  test("a file has one binding, and the commands refuse each other's flags", () => {
    const s = setup();
    writeFileSync(join(s.repo, ".docsync.json"), JSON.stringify({
      version: 1,
      bindings: [{ path: "ledger.json", tool: "word", origin: "word:ledger", syncedRev: "abc", baseSha256: "def", record: "doc" }],
    }));
    expect(s.run("sheet", "bind", "ledger.json", "--xlsx", s.xlsx).err).toContain("one binding");
    expect(existsSync(join(s.repo, ".docsync/sheet"))).toBe(false);
    rmSync(join(s.repo, ".docsync.json"));
    s.bind();
    expect(s.run("pull", "ledger.json").err).toContain("use sheet pull");
    expect(s.run("push", "ledger.json").err).toContain("use sheet push");
    expect(s.run("bind", "ledger.json", "--origin", "https://example.invalid/d", "--synced-rev", "1").err).toContain("one binding");
    expect(s.run("bind", "ledger.json", "--xlsx", s.xlsx).err).toContain("start with sheet");
    expect(s.run("sheet", "pull", "ledger.json", "--word", s.xlsx).code).toBe(2);
    expect(s.run("sheet", "pull", "ledger.json", "--word", "").code).toBe(2);
    expect(s.run("sheet", "status", "ledger.json", "--xlsx", "").code).toBe(2);
    expect(s.run("sheet").code).toBe(2);
    expect(s.run("sheet", "bind").code).toBe(2);
    expect(s.run("sheet", "dance", "ledger.json").code).toBe(2);
    const fresh = setup();
    expect(fresh.run("sheet", "status", "ledger.json").code).toBe(1);
  });

  test("bind records the ledger, so an unpulled sheet cell is a sheet change", () => {
    const s = setup([{ citation_id: "c1", chapter: "1", status: "not_checked", verdict: "" }]);
    s.book([{ citation_id: "c1", chapter: "1", status: "not_checked", verdict: "supported" }]);
    s.bind();
    const status = JSON.parse(s.ok("sheet", "status", "ledger.json"));
    expect(status.fileChangedSinceBase).toBe(false);
    expect(status.sheetChangedSinceBase).toBe(true);
    const snap = JSON.parse(readFileSync(join(s.repo, ".docsync/sheet/cites.json"), "utf8")) as {
      sheet: Record<string, { verdict?: string }>;
    };
    expect(snap.sheet.c1?.verdict).toBe("");
  });

  test("a ledger-only edit is not a sheet change, and a retired row does not stay dirty", () => {
    const s = setup([{ citation_id: "c1", chapter: "1", status: "current", reviewer: "reviewer-1" }]);
    s.bind();
    s.put([]);
    s.commit();
    const pending = JSON.parse(s.ok("sheet", "status", "ledger.json"));
    expect(pending.fileChangedSinceBase).toBe(true);
    expect(pending.sheetChangedSinceBase).toBe(false);
    s.ok("sheet", "push", "ledger.json", "--write");
    const after = JSON.parse(s.ok("sheet", "status", "ledger.json"));
    expect(after.fileChangedSinceBase).toBe(false);
    expect(after.sheetChangedSinceBase).toBe(false);
    expect(readXlsx(readFileSync(s.xlsx), "Citations").rows[0]?.cells.status).toBe("retired");
  });

  test("a relative workbook path uses the caller's directory, and a missing one is refused", () => {
    const s = setup();
    const missing = s.run("sheet", "bind", "ledger.json", "--xlsx", join(s.shared, "missing.xlsx"), "--name", "cites");
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("no file");
    writeFileSync(join(s.shared, ".missing.xlsx.icloud"), "");
    const placeholder = s.run("sheet", "bind", "ledger.json", "--xlsx", join(s.shared, "missing.xlsx"), "--name", "cites");
    expect(placeholder.code).toBe(1);
    expect(placeholder.err).toContain("iCloud");
    const relative = join("..", "Shared Folder", "Citations ledger.xlsx");
    const bound = Bun.spawnSync([process.execPath, CLI, "sheet", "bind", "ledger.json", "--xlsx", relative, "--name", "cites"], {
      cwd: s.root,
      env: { ...process.env, DOCSYNC_CWD: s.repo },
    });
    expect(bound.exitCode).toBe(0);
    expect(bound.stdout.toString()).toContain("bound");
    expect(s.git("config", "--local", "--get", "docsync.sheet.cites.path").trim()).toBe(realpathSync(s.xlsx));
    rmSync(join(s.repo, ".docsync/sheet/cites.json"));
    const pushed = s.run("sheet", "push", "ledger.json");
    expect(pushed.code).toBe(1);
    expect(pushed.err).toContain("base snapshot");
    expect(pushed.err).toContain("missing");
  });

  test("bind refuses a ledger that differs from the committed one", () => {
    const s = setup();
    s.put([{ citation_id: "c1", chapter: "7", status: "not_checked" }]);
    const refused = s.run("sheet", "bind", "ledger.json", "--xlsx", s.xlsx, "--name", "cites");
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("commit it first");
    nothingWritten(s);
  });

  test("bind refuses a sheet-owned cell that holds a formula", () => {
    const s = setup([{ citation_id: "c1", chapter: "1", status: "not_checked" }]);
    const rows = sheetRows([{ citation_id: "c1", chapter: "1", status: "not_checked" }]);
    rows[1]![5] = { formula: "1+1", text: "2" };
    writeFileSync(s.xlsx, workbook([{ name: "Citations", rows }]));
    const refused = s.run("sheet", "bind", "ledger.json", "--xlsx", s.xlsx, "--name", "cites");
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("c1 reviewer holds a formula");
    nothingWritten(s);
  });

  test("bind refuses a verdict that is not blank, supported, partly_supported or unsupported", () => {
    const s = setup([{ citation_id: "c1", chapter: "1", status: "not_checked" }]);
    s.book([{ citation_id: "c1", chapter: "1", status: "not_checked", verdict: "maybe" }]);
    const refused = s.run("sheet", "bind", "ledger.json", "--xlsx", s.xlsx, "--name", "cites");
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("is not blank, supported, partly_supported, or unsupported");
    nothingWritten(s);
  });

  test("bind refuses a worksheet name longer than the 31 characters Excel allows", () => {
    const s = setup();
    const refused = s.run("sheet", "bind", "ledger.json", "--xlsx", s.xlsx, "--name", "cites", "--sheet", "x".repeat(32));
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("a worksheet name is up to 31 characters");
    nothingWritten(s);
  });

  test("push refuses when the snapshot differs from the committed one", () => {
    const s = setup();
    s.bind();
    s.book([
      { citation_id: "c1", chapter: "1", status: "not_checked", verdict: "supported", reviewer: "reviewer-1" },
      { citation_id: "c2", chapter: "1", status: "not_checked" },
    ]);
    s.ok("sheet", "pull", "ledger.json", "--write");
    s.git("add", "ledger.json");
    s.git("commit", "-qm", "ledger only");
    const files = [s.xlsx, ...["ledger.json", ".docsync/sheet/cites.json", ".docsync.json"].map((name) => join(s.repo, name))];
    const before = files.map((file) => readFileSync(file));
    const refused = s.run("sheet", "push", "ledger.json", "--write");
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("commit it with the ledger before pushing");
    expect(files.map((file) => readFileSync(file))).toEqual(before);
    expect(existsSync(join(s.repo, ".git/docsync-backups"))).toBe(false);
  });

  test("push --write leaves a copy of the old workbook under .git/docsync-backups", () => {
    const s = setup();
    s.bind();
    const original = readFileSync(s.xlsx);
    s.put([{ citation_id: "c1", chapter: "2", status: "not_checked", reviewer: "reviewer-1", label: "keep" }, { citation_id: "c2", chapter: "1", status: "not_checked" }]);
    s.commit();
    expect(existsSync(join(s.repo, ".git/docsync-backups"))).toBe(false);
    s.ok("sheet", "push", "ledger.json", "--write");
    const dir = join(s.repo, ".git/docsync-backups");
    const copies = readdirSync(dir);
    expect(copies).toHaveLength(1);
    expect(copies[0]).toContain("Citations ledger.xlsx");
    expect(readFileSync(join(dir, copies[0]!)).equals(original)).toBe(true);
    expect(readFileSync(s.xlsx).equals(original)).toBe(false);
    const first = readFileSync(s.xlsx);
    s.put([{ citation_id: "c1", chapter: "3", status: "not_checked", reviewer: "reviewer-1", label: "keep" }, { citation_id: "c2", chapter: "1", status: "not_checked" }]);
    s.commit();
    s.ok("sheet", "push", "ledger.json", "--write");
    const after = readdirSync(dir).sort();
    expect(after).toHaveLength(2);
    expect(after).toContain(copies[0]!);
    const second = after.find((name) => name !== copies[0])!;
    expect(readFileSync(join(dir, second)).equals(first)).toBe(true);
  });

  test("an xlsx binding that stores a path in .docsync.json is refused", () => {
    const s = setup();
    s.bind();
    const file = join(s.repo, ".docsync.json");
    const stored = JSON.parse(readFileSync(file, "utf8")) as { bindings: Record<string, unknown>[] };
    stored.bindings[0]!.target = s.xlsx;
    writeFileSync(file, JSON.stringify(stored));
    for (const command of ["status", "pull", "push"]) {
      const refused = s.run("sheet", command, "ledger.json");
      expect(refused.code).toBe(1);
      expect(refused.err).toContain("an xlsx binding must not store a path");
    }
  });

  test("the docs status command refuses a sheet-bound ledger and points to sheet status", () => {
    const s = setup();
    s.bind();
    const status = s.run("status", "ledger.json");
    expect(status.code).toBe(1);
    expect(status.err).toContain("bound to a spreadsheet; use sheet status");
  });
});

function listNote(bytes: Uint8Array): string {
  const grid = readXlsx(bytes, "Notes");
  return JSON.stringify(grid);
}
