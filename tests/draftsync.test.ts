// The tests of HELIX's draftsync (tools/draftsync/tests/test_draftsync.py at commit
// 431c886), ported under their own names. "docsync:" marks an expectation that
// differs by design (docs/design.md). NOT_PORTED lists the rest, with reasons.
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Doc, docOps, editsFromRead, runsToMarkdown, type DocOp } from "../src/claude-docs.ts";
import {
  applyText, blockSource, parse, patchWords, splitFrontMatter, words, type Op,
} from "../src/markdown.ts";
import { Conflicted, merge3 } from "../src/merge.ts";
import { parseXml } from "../src/xml.ts";

export const NOT_PORTED: Record<string, string> = {
  test_hook_is_silent_for_unbound_or_unchanged_files_and_tells_the_agent_otherwise: "docsync has no edit hook",
  test_hook_warns_that_the_draft_wins_when_it_is_the_record: "docsync has no edit hook",
  test_hook_never_fails_on_garbage: "docsync has no edit hook",
  test_the_vendored_table_check_equals_the_skills_copy_and_the_version_follows_the_plugin:
    "no vendored HELIX script; release.test.ts checks that the versions agree",
  test_the_table_guard_uses_the_vendored_check_outside_a_helix_checkout:
    "no vendored HELIX script; a guard is a program named with --guard",
};

const FIXTURES = join(import.meta.dir, "fixtures", "draftsync");
const fix = (name: string) => readFileSync(join(FIXTURES, name), "utf8");
const [OLD, DELTA, PP, UI_OLD, UI_DELTA, WR_OLD, WR_NOW] = [
  "old.xml", "delta.xml", "pp-with-notes.md", "ui-old.xml", "ui-delta.xml", "wr-old.xml", "wr-now.xml",
].map(fix) as [string, string, string, string, string, string, string];

const DOC = `---
ddx:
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
const SENTENCE =
  "A paragraph that is hard wrapped at about sixty columns, with a citation [1] and a link [[tech-spike]] and pg_cron.";

const ap = (text: string, ...ops: Op[]) => applyText(text, ops);
const blocksOf = (text: string) => parse(splitFrontMatter(text)[1]);
/** Python's str.replace, which changes every match; the text must hold one, so a typo cannot pass silently. */
function sub(text: string, from: string, to: string): string {
  if (!text.includes(from)) throw new Error(`test text lacks ${from}`);
  return text.replaceAll(from, () => to);
}

describe("parsing and patching", () => {
  test("test_parse_kinds_and_indices", () => {
    expect(blocksOf(DOC).blocks.map((b) => b.kind)).toEqual(
      ["heading", "paragraph", "row", "row", "row", "item", "item", "item", "item", "other"],
    );
  });

  test("test_front_matter_is_never_patched", () => {
    const out = ap(DOC, { op: "replace", block: 0, text: "New title" });
    expect(out.startsWith(DOC.split("# Title")[0]!)).toBe(true);
    expect(out).toContain("# New title");
  });

  test("test_replace_keeps_untouched_wrapping_byte_identical", () => {
    expect(ap(DOC, { op: "replace", block: 1, text: sub(SENTENCE, "[1]", "[2]") }))
      .toBe(sub(DOC, "citation [1]", "citation [2]"));
  });

  test("test_replace_inserted_words_join_with_single_spaces", () => {
    const out = ap(DOC, { op: "replace", block: 1, text: sub(SENTENCE, "a citation", "a very short citation") });
    expect(out).toContain("with a very short citation [1] and a");
    expect(out.split("\n")).toHaveLength(DOC.split("\n").length);
  });

  test("test_identical_text_is_a_no_op", () => {
    expect(ap(DOC, { op: "replace", block: 1, text: SENTENCE })).toBe(DOC);
  });

  test("test_table_cell_replace_and_row_insert_and_delete", () => {
    const out = ap(DOC, { op: "replace", block: 3, cell: 1, text: "two" },
      { op: "insert", after: 3, kind: "row", cells: ["x", "y"] }, { op: "delete", block: 4 });
    expect(out).toContain("| one | two |");
    expect(out).toContain("| x | y |");
    expect(out).not.toContain("| three | four |");
    expect(out).toContain("|---|---|");
  });

  test("test_row_replace_needs_a_cell", () => {
    expect(() => ap(DOC, { op: "replace", block: 2, text: "x" })).toThrow("cell");
  });

  test("test_item_replace_keeps_marker_and_continuation_indent", () => {
    expect(ap(DOC, { op: "replace", block: 5, text: "first item that continues right here" }))
      .toContain("- first item that\n  continues right here\n- second item");
  });

  test("test_insert_paragraph_after_block", () => {
    expect(ap(DOC, { op: "insert", after: 1, kind: "paragraph", text: "Added." }))
      .toContain("pg_cron.\n\nAdded.\n\n| a | b |");
  });

  test("test_numbered_list_refuses_renumbering_edits", () => {
    expect(() => ap(DOC, { op: "delete", block: 7 })).toThrow("renumber");
    expect(() => ap(DOC, { op: "insert", after: 7, kind: "item", text: "x" })).toThrow("renumbering");
    expect(ap(DOC, { op: "insert", after: 8, kind: "item", text: "Source three" }))
      .toContain("2. Source two\n3. Source three\n");
  });

  test("test_other_blocks_and_bad_indices_are_refused", () => {
    expect(() => ap(DOC, { op: "replace", block: 9, text: "x" })).toThrow("in the repository");
    expect(() => ap(DOC, { op: "replace", block: 99, text: "x" })).toThrow("does not exist");
    expect(() => ap(DOC, { op: "delete", block: 1 }, { op: "replace", block: 1, text: "x" })).toThrow("twice");
  });

  test("test_delete_paragraph_removes_one_blank_line", () => {
    expect(ap(DOC, { op: "delete", block: 1 })).toContain("# Title\n\n| a | b |");
  });

  // docsync: the corpus is the Markdown in this repository, HELIX's document among it.
  const root = join(import.meta.dir, "..");
  const corpus = ["README.md", "docs", "skills", "tests/fixtures"].flatMap((entry) =>
    entry.endsWith(".md")
      ? [join(root, entry)]
      : readdirSync(join(root, entry), { recursive: true }).map(String)
          .filter((p) => p.endsWith(".md")).map((p) => join(root, entry, p)));

  test("test_corpus_no_op_replace_is_byte_identical", () => {
    expect(corpus.length).toBeGreaterThan(5);
    for (const path of corpus) {
      const text = readFileSync(path, "utf8");
      const { lines, blocks } = blocksOf(text);
      const ops = blocks.flatMap((b, block): Op[] =>
        ["paragraph", "heading", "item", "quote"].includes(b.kind)
          ? [{ op: "replace", block, text: words(blockSource(lines, b)).join(" ") }] : []);
      expect([path, applyText(text, ops) === text]).toEqual([path, true]);
    }
  });

  test("test_corpus_one_word_edit_touches_only_that_block", () => {
    let edited = 0;
    for (const path of corpus) {
      const text = readFileSync(path, "utf8");
      const [front] = splitFrontMatter(text);
      const { lines, blocks } = blocksOf(text);
      const n = blocks.findIndex((b) => b.kind === "paragraph" && lines[b.start]!.length > 20);
      if (n < 0) continue;
      const b = blocks[n]!;
      const all = words(blockSource(lines, b));
      all[0] += "X";
      const before = text.split("\n");
      const after = applyText(text, [{ op: "replace", block: n, text: all.join(" ") }]).split("\n");
      expect(after).toHaveLength(before.length);
      const changed = before.flatMap((l, i) => (l === after[i] ? [] : [i]));
      expect([path, changed]).toEqual([path, [front.split("\n").length - 1 + b.start]]);
      edited++;
    }
    expect(edited).toBeGreaterThan(3);
  });
});

// ---- a repository to run the command line in ----------------------------------

const CLI = join(import.meta.dir, "..", "src", "cli.ts");

function repository() {
  const dir = mkdtempSync(join(tmpdir(), "docsync-port-"));
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args]);
    if (r.exitCode) throw new Error(r.stderr.toString());
    return r.stdout.toString().trim();
  };
  const run = (...args: string[]) => {
    const r = Bun.spawnSync([process.execPath, "--no-env-file", CLI, ...args], { cwd: dir, env: { ...process.env, DOCSYNC_CWD: "" } });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  const path = (name: string) => join(dir, name);
  const put = (name: string, text: string) => {
    mkdirSync(dirname(path(name)), { recursive: true });
    writeFileSync(path(name), text);
  };
  const get = (name: string) => readFileSync(path(name), "utf8");
  const edits = (...ops: unknown[]) => put("e.json", JSON.stringify({ ops }));
  const commit = (message: string) => {
    git("add", "-A");
    git("commit", "-qm", message);
  };
  git("init", "-q");
  return { dir, git, run, put, get, path, edits, commit };
}

describe("command line", () => {
  test("test_cli_reports_hashes_and_writes", () => {
    const r = repository();
    r.put("d.md", DOC);
    r.edits({ op: "replace", block: 0, text: "New title" });
    const preview = r.run("apply", "d.md", "--edits", "e.json");
    expect(preview.code).toBe(0);
    expect(preview.out).toContain("file hash changed");
    expect(r.get("d.md")).toBe(DOC);
    expect(r.run("apply", "d.md", "--edits", "e.json", "--write").code).toBe(0);
    expect(r.get("d.md")).toContain("# New title");
  });

  test("test_a_hash_report_matches_the_bytes_on_disk", () => {
    const r = repository();
    r.put("d.md", DOC);
    r.edits({ op: "replace", block: 0, text: "New title" });
    const out = r.run("apply", "d.md", "--edits", "e.json", "--write").out;
    expect(out).toContain(`sha256 after  ${new Bun.CryptoHasher("sha256").update(readFileSync(r.path("d.md"))).digest("hex")}`);
  });

  test("test_stale_base_merges_when_clean_and_stops_on_conflict", () => {
    const r = repository();
    r.put("d.md", DOC);
    r.commit("base");
    const base = r.git("rev-parse", "HEAD");
    r.put("d.md", sub(DOC, "Source two", "Source 2"));
    r.edits({ op: "replace", block: 0, text: "New title" });
    const apply = () => r.run("apply", "d.md", "--edits", "e.json", "--base-commit", base, "--write");
    expect(apply().code).toBe(0);
    expect(r.get("d.md")).toContain("# New title");
    expect(r.get("d.md")).toContain("Source 2");
    r.put("d.md", sub(DOC, "# Title", "# Other"));
    const refused = apply();
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("conflict");
    expect(r.get("d.md")).toContain("# Other");
  });

  test("test_base_commit_cannot_be_an_option", () => {
    const r = repository();
    r.put("d.md", DOC);
    r.edits();
    const result = r.run("apply", "d.md", "--edits", "e.json", "--base-commit=--output=zz");
    expect(result.code).toBe(1);
    expect(result.err).toContain("not an option");
    expect(readdirSync(r.dir).filter((f) => f.startsWith("zz"))).toEqual([]);
  });

  test("test_bad_input_is_a_refusal_or_error_not_a_traceback", () => {
    const r = repository();
    r.put("d.md", DOC);
    for (const payload of [
      "[1]", '{"ops": [{"op": "replace", "block": 1, "text": 5}]}',
      '{"ops": [{"op": "insert", "after": 1, "kind": "row", "cells": null}]}', '{"ops": [{"op": "delete", "block": true}]}',
    ]) {
      r.put("e.json", payload);
      const result = r.run("apply", "d.md", "--edits", "e.json");
      expect([payload, [1, 2].includes(result.code)]).toEqual([payload, true]);
      expect(result.err).not.toMatch(/\n\s+at /);
    }
    expect(r.run("apply", "missing.md", "--edits", "e.json").code).toBe(2);
    r.put("o.xml", "<doc");
    expect(r.run("edits", "d.md", "--old", "o.xml", "--delta", "o.xml").code).toBe(2);
  });

  test("test_crlf_is_refused_and_empty_front_matter_is_recognised", () => {
    const r = repository();
    r.put("d.md", "---\r\nddx:\r\n---\r\ntext here\r\n");
    const result = r.run("apply", "d.md", "--edits", "d.md");
    expect(result.code).toBe(1);
    expect(result.err).toContain("CRLF");
    const [front, body] = splitFrontMatter("---\n---\nbody\n\n---\n\nmore\n");
    expect(front).toBe("---\n---\n");
    expect(body.startsWith("body")).toBe(true);
  });

  test("test_cli_edits_prints_json", () => {
    const r = repository();
    r.put("pp.md", PP);
    r.put("old.xml", OLD);
    r.put("delta.xml", DELTA);
    const result = r.run("edits", "pp.md", "--old", "old.xml", "--delta", "delta.xml");
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out).ops.length).toBeGreaterThan(0);
  });

  // docsync: HELIX's generated-table check is a guard program the caller names.
  const guarded = () => {
    const r = repository();
    r.put("PP.md", PP);
    const row = PP.split("\n").find((l) => l.startsWith("|") && l.includes("Script distribution"))
      ?? blocksOf(PP).lines[blocksOf(PP).blocks[15]!.start]!;
    r.put("guard.sh", `#!/bin/sh\ngrep -qxF '${row.replaceAll("'", "'\\''")}' "$1"\n`);
    chmodSync(r.path("guard.sh"), 0o755);
    const apply = () => r.run("apply", "PP.md", "--edits", "e.json", "--guard", "./guard.sh");
    return { r, apply };
  };

  test("test_generated_table_edit_is_refused_and_prose_edit_is_not", () => {
    const { r, apply } = guarded();
    r.edits({ op: "replace", block: 15, cell: 1, text: "Fine" });
    const refused = apply();
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("guard");
    const { lines, blocks } = blocksOf(PP);
    const n = blocks.findIndex((b) => b.kind === "paragraph");
    r.edits({ op: "replace", block: n, text: words(blockSource(lines, blocks[n]!)).join(" ") + " Reviewed." });
    expect(apply().code).toBe(0);
  });

  test("test_a_live_edit_to_a_generated_table_is_refused_end_to_end", () => {
    const { r, apply } = guarded();
    const { ops } = editsFromRead(OLD, DELTA, PP);
    r.edits(...ops);
    expect(apply().code).toBe(1);
    r.edits(...ops.filter((o) => !("block" in o && o.block === 15)));
    expect(apply().code).toBe(0);
  });

  test("test_guard_fails_closed_when_the_table_check_cannot_run", () => {
    const { r, apply } = guarded();
    r.put("guard.sh", "#!/bin/sh\necho 'a library is missing' >&2\nexit 2\n");
    r.edits({ op: "replace", block: 0, text: "Other title" });
    const result = apply();
    expect(result.code).toBe(1);
    expect(result.err).toContain("could not run");
  });

  test("test_apply_with_a_moved_base_merges_by_word_and_honours_prefer", () => {
    const r = repository();
    const text = "# Title\n\nalpha beta gamma delta\nepsilon zeta\n";
    r.put("d.md", text);
    r.commit("base");
    const base = r.git("rev-parse", "HEAD");
    r.put("d.md", sub(text, "beta", "BETA"));
    const body = { op: "replace", block: 1, text: "alpha beta gamma delta epsilon ZETA" };
    r.edits(body);
    const apply = (...more: string[]) => r.run("apply", "d.md", "--edits", "e.json", "--base-commit", base, "--write", ...more);
    expect(apply().code).toBe(0);
    expect(r.get("d.md")).toContain("alpha BETA gamma delta\nepsilon ZETA");
    r.edits(body, { op: "replace", block: 0, text: "Draft title" });
    r.put("d.md", sub(text, "# Title", "# Git title"));
    const refused = apply();
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("--prefer");
    const settled = apply("--prefer", "git");
    expect(settled.code).toBe(0);
    expect(r.get("d.md")).toContain("# Git title");
    expect(r.get("d.md")).toContain("ZETA");
    expect(settled.err).toContain("conflict resolved for git");
  });
});

describe("binding", () => {
  const TEXT = "# Title\n\nalpha beta gamma delta\nepsilon zeta\n";

  function bound(front = "---\nid: X-1\n---\n", record?: "doc") {
    const r = repository();
    r.put("d.md", front + TEXT);
    r.commit("base");
    const result = r.run("bind", "d.md", "--origin", "https://example.com/doc", "--synced-rev", "7", ...(record ? ["--record", record] : []));
    expect(result.code).toBe(0);
    const status = () => JSON.parse(r.run("status", "d.md").out);
    return { ...r, status };
  }

  test("test_bind_writes_the_sidecar_and_the_attribute_and_status_reads_them", () => {
    const r = bound();
    expect(r.get(".gitattributes")).toContain("/d.md docsync");
    expect(r.get(".docsync.json")).toContain('"syncedRev": "7"');
    expect(r.status()).toMatchObject({ bound: true, tool: "claude-docs", record: "git", fileChangedSinceBase: false });
    r.put("d.md", sub(r.get("d.md"), "beta", "BETA"));
    expect(r.status().fileChangedSinceBase).toBe(true);
    r.put("o.md", "x\n");
    expect(JSON.parse(r.run("status", "o.md").out).bound).toBe(false);
  });

  test("test_front_matter_edits_do_not_count_as_changes_since_the_base", () => {
    const r = bound();
    r.put("d.md", sub(r.get("d.md"), "id: X-1", "id: X-1\ntags: [a]"));
    expect(r.status().fileChangedSinceBase).toBe(false);
  });

  // docsync: the record is in the binding, not in front matter.
  test("test_the_record_follows_authoring_home", () => {
    expect(bound("", "doc").status().record).toBe("doc");
  });

  test("test_apply_from_binding_finds_the_base_in_history_and_follows_the_record", () => {
    const r = bound();
    r.put("d.md", sub(r.get("d.md"), "alpha beta", "alpha BETA"));
    r.commit("git change");
    r.edits({ op: "replace", block: 1, text: "alpha beta gamma delta epsilon ZETA" });
    const apply = () => r.run("apply", "d.md", "--edits", "e.json", "--from-binding", "--write");
    expect(apply().code).toBe(0);
    expect(r.get("d.md")).toContain("alpha BETA gamma delta\nepsilon ZETA");
    r.put("d.md", sub(r.get("d.md"), "# Title", "# Git title"));
    r.edits({ op: "replace", block: 0, text: "Draft title" });
    const settled = apply();
    expect(settled.code).toBe(0);
    expect(r.get("d.md")).toContain("# Git title");
    expect(settled.err).toContain("conflict resolved for git");
  });

  test("test_apply_from_binding_lets_the_draft_win_when_it_is_the_record", () => {
    const r = bound("", "doc");
    r.put("d.md", sub(r.get("d.md"), "# Title", "# Git title"));
    r.edits({ op: "replace", block: 0, text: "Draft title" });
    const result = r.run("apply", "d.md", "--edits", "e.json", "--from-binding", "--write");
    expect(result.code).toBe(0);
    expect(r.get("d.md")).toContain("# Draft title");
    expect(result.err).toContain("conflict resolved for doc");
  });

  test("test_a_missing_base_or_binding_is_a_refusal", () => {
    const r = bound();
    const data = JSON.parse(r.get(".docsync.json"));
    data.bindings[0].baseSha256 = "0".repeat(64);
    r.put(".docsync.json", JSON.stringify(data));
    r.edits();
    const apply = () => r.run("apply", "d.md", "--edits", "e.json", "--from-binding");
    expect(apply().err).toContain("bind it again");
    unlinkSync(r.path(".docsync.json"));
    const gone = apply();
    expect(gone.code).toBe(1);
    expect(gone.err).toContain("no entry");
  });

  test("test_rebind_needs_the_draft_to_equal_a_committed_file", () => {
    const r = bound();
    r.put("old.xml", "<doc node='n' rev='9'><paragraph id='s.0' heading='1'><text id='.1'>Title</text></paragraph>" +
      "<paragraph id='.2'><text id='.3'>alpha beta gamma delta epsilon zeta</text></paragraph></doc>");
    const rebind = (rev: string) => r.run("rebind", "d.md", "--synced-rev", rev, "--old", "old.xml");
    r.put("d.md", sub(r.get("d.md"), "beta", "BETA"));
    expect(rebind("9").err).toContain("commit it first");
    r.commit("git change");
    expect(rebind("9").err).toContain("different text");
    r.put("d.md", sub(r.get("d.md"), "BETA", "beta"));
    r.commit("back");
    expect(rebind("5").err).toContain("not the revision");
    expect(rebind("9").code).toBe(0);
    expect(r.status().syncedRev).toBe("9");
  });

  test("test_bind_handles_odd_file_names_and_existing_attributes", () => {
    const r = repository();
    r.put(".gitattributes", "*.png binary");
    for (const name of ["my file.md", "[draft].md", "a: b.md", "#x.md"]) {
      r.put(name, "# T\n\ntext here\n");
      r.commit(name);
      const bind = () => r.run("bind", name, "--origin", "u", "--synced-rev", "1");
      expect([name, bind().code]).toEqual([name, 0]);
      expect([name, JSON.parse(r.run("status", name).out).bound]).toEqual([name, true]);
      bind();
    }
    const attributes = r.get(".gitattributes");
    expect(attributes.startsWith("*.png binary\n")).toBe(true);
    expect(attributes.match(/ docsync$/gm)).toHaveLength(4);
    r.put("sub/my file.md", "x\n");
    expect(JSON.parse(r.run("status", "sub/my file.md").out).bound).toBe(false);
  });

  test("test_bind_needs_a_committed_body_and_bindings_file_errors_are_clean", () => {
    const r = repository();
    r.put("d.md", "# T\n\nwords here\n");
    const bind = () => r.run("bind", "d.md", "--origin", "u", "--synced-rev", "1");
    expect(bind().err).toContain("commit it first");
    r.commit("x");
    expect(bind().code).toBe(0);
    // docsync: the binding file is JSON, and a revision stays the string it was given as.
    const numeric = { version: 1, bindings: [{ path: "d.md", tool: "claude-docs", origin: "u", syncedRev: 10, baseSha256: "0", record: "git" }] };
    for (const bad of ["{", '{"version":1,"bindings":[{"tool":"x"}]}', JSON.stringify(numeric), "null"]) {
      r.put(".docsync.json", bad);
      const result = r.run("status", "d.md");
      expect([bad, result.code]).toEqual([bad, 1]);
      expect(result.err).not.toMatch(/\n\s+at /);
    }
  });

  test("a word binding still loads, and sheet fields stay on sheet bindings", () => {
    const r = repository();
    r.put("d.md", "# T\n\nwords here\n");
    r.commit("x");
    const word = { version: 1, bindings: [{ path: "d.md", tool: "word", origin: "word:d", syncedRev: "abc", baseSha256: "def", record: "doc" }] };
    r.put(".docsync.json", JSON.stringify(word));
    const loaded = r.run("status", "d.md");
    expect(loaded.err).not.toContain("backend");
    expect(loaded.err).not.toContain("worksheet");
    r.put(".docsync.json", JSON.stringify({ version: 1, bindings: [{ path: "d.md", tool: "sheet", origin: "sheet:d", syncedRev: "abc", baseSha256: "def", record: "git" }] }));
    expect(r.run("status", "d.md").err).toContain("needs backend");
    r.put(".docsync.json", JSON.stringify({ version: 1, bindings: [{ ...word.bindings[0], backend: "xlsx", tab: "Citations" }] }));
    expect(r.run("status", "d.md").err).toContain("not a sheet");
  });
});

describe("doc reads to edits, on HELIX's recorded reads", () => {
  const ops = () => editsFromRead(OLD, DELTA, PP).ops;
  const read = (body: string) => () => editsFromRead(OLD, `<doc rev='3' sinceRev='1'>${body}</doc>`, PP);

  test("test_translates_a_recorded_read_into_ops", () => {
    const all = ops();
    expect(all).toContainEqual({ op: "replace", block: 11, cell: 1, text: "Familiarity favours Node.js for that team; the thesis assumes the repository's existing runtime is Python" });
    expect(all).toContainEqual({ op: "delete", block: 12 });
    expect(all).toContainEqual({ op: "insert", after: 20, kind: "row", cells: ["TA-002", "Technology assessment", "draft", "Objections"] });
    expect(all).toContainEqual({ op: "insert", after: 16, kind: "paragraph", text: "A new paragraph about **scope** and `code` between the sections." });
    expect(all).toContainEqual({ op: "replace", block: 25, text: "Nested item b (edited)" });
    // docsync: an underscore inside a word is not escaped.
    expect(all.find((o) => "block" in o && o.block === 22)).toMatchObject({
      text: "Configure `app.yaml` and see [the guide](https://example.com/guide) and [[tech-spike]] for pg_cron configuration.",
    });
  });

  test("test_recorded_read_lands_with_only_the_edits_in_the_diff", () => {
    const out = applyText(PP, ops().filter((o) => !(o.op === "replace" && o.block === 15)));
    const before = PP.split("\n");
    const after = new Set(out.split("\n"));
    expect(out).toContain("a repository adds installation and maintenance for every contributor.");
    expect(out).toContain("| TA-002 | Technology assessment | draft | Objections |");
    expect(out).not.toContain("Distribution of a single script");
    expect(before.filter((l) => after.has(l)).length).toBeGreaterThan(before.length - 12);
    expect(out).toContain("|-----------|--------|----------|");
    expect(out).toContain("Argument step 1 |");
  });

  test("test_doc_and_file_that_do_not_line_up_are_refused", () => {
    const text = sub(PP, "\n## Notes\n", "\n## Notes\n\nExtra paragraph.\n");
    expect(() => editsFromRead(OLD, DELTA, text)).toThrow("do not line up");
  });

  test("test_a_whole_doc_read_is_refused", () => {
    expect(() => editsFromRead(OLD, "<doc node='n' rev='3' since='unavailable'></doc>", PP)).toThrow("whole doc");
  });

  test("test_new_blocks_that_cannot_be_written_as_markdown_are_refused", () => {
    expect(read("<gap blocks='3'/><table id='m9gc498ep5e.9999'><row id='.9998'><cell id='.9997'><paragraph id='.9996'><text id='.9995'>x</text></paragraph></cell></row></table>")).toThrow("new <table>");
    expect(read("<gap blocks='4'/><paragraph id='m9gc498ep5e.259'><text id='.1'>a</text><mention id='.2' user='u'/></paragraph>")).toThrow("mention");
  });

  test("test_a_short_id_with_no_full_id_before_it_is_refused", () => {
    expect(read("<gap blocks='1'/><paragraph id='.1'>x</paragraph>")).toThrow("short");
  });

  test("test_translator_refuses_a_deleted_cell_a_big_gap_and_a_moved_block", () => {
    expect(read("<gap blocks='9'/><gone id='m9gc498ep5e.722'/>")).toThrow();
    expect(read("<gap blocks='99'/><paragraph id='m9gc498ep5e.9999'>x</paragraph>")).toThrow("longer");
    expect(read("<gap blocks='2'/><paragraph id='m9gc498ep5e.259'><text id='.1'>x</text></paragraph>")).toThrow("not where");
  });

  test("test_heading_level_change_and_a_stale_draft_are_refused", () => {
    expect(read("<gap blocks='1'/><paragraph id='m9gc498ep5e.56' heading='3'><text id='.57'>Thesis</text></paragraph>")).toThrow("heading level");
    expect(() => editsFromRead(OLD, DELTA, sub(PP, "Maintainers choosing", "Reviewers choosing"))).toThrow("different text");
  });

  test("test_attribute_changes_and_empty_blocks_are_refused_not_dropped", () => {
    expect(read("<gap blocks='6'/><list id='m9gc498ep5e.410' kind='bullet'><gap blocks='3'/></list>")).toThrow("kind");
    expect(read("<gap blocks='4'/><paragraph id='m9gc498ep5e.259'></paragraph>")).toThrow("empty");
    expect(() => editsFromRead(OLD, "<doc node='other' rev='3' sinceRev='1'></doc>", PP)).toThrow("same doc");
    expect(read("<gap blocks='-1'/>")).toThrow("bad gap");
  });

  test("test_blocks_born_and_deleted_after_the_draft_opened_are_ignored", () => {
    const delta = "<doc rev='9' sinceRev='1'><gap blocks='9'/><gone id='zz.1' rev='3'/><gone id='.2' rev='4' was='x'/></doc>";
    expect(editsFromRead(OLD, delta, PP).ops).toEqual([]);
  });

  test("test_ui_edits_by_several_editors_translate_and_land", () => {
    const all = editsFromRead(UI_OLD, UI_DELTA, PP).ops;
    expect(all).toContainEqual({ op: "delete", block: 12 });
    expect(all).toContainEqual({ op: "insert", after: 26, kind: "item", like: 26, indent: 4, text: "A new subitem." });
    expect(all.some((o) => "text" in o && o.text?.startsWith("Maintainers choosing a runtime for a new tooling script. A THIRD runtime"))).toBe(true);
    const out = applyText(PP, all);
    expect(out).toContain("A THIRD runtime in\na repository adds installation and upkeep for every contributors.");
    expect(out).toContain("- Outer item two\n    - A new subitem.\n    - New Bullet\n");
    expect(out).not.toContain("Distribution of a single script");
    expect(out.split("\n")).toHaveLength(PP.split("\n").length - 1 + 2);
  });
});

describe("regressions from draftsync's reviews", () => {
  test("test_two_inserts_at_one_spot_keep_their_order_and_headings_and_items_insert", () => {
    const out = ap(DOC, { op: "insert", after: 1, kind: "paragraph", text: "First." },
      { op: "insert", after: 1, kind: "heading", level: 2, text: "Second" },
      { op: "insert", after: 6, kind: "item", like: 5, text: "inserted item" });
    expect(out).toContain("pg_cron.\n\nFirst.\n\n## Second\n\n| a | b |");
    expect(out).toContain("- second item\n- inserted item\n");
  });

  test("test_a_word_added_at_the_start_keeps_its_space", () => {
    expect(patchWords("text here", "New text here")).toBe("New text here");
    expect(ap("- item text\n", { op: "replace", block: 0, text: "New item text" })).toBe("- New item text\n");
    expect(ap("## Title here\n", { op: "replace", block: 0, text: "The Title here" })).toBe("## The Title here\n");
    expect(patchWords("   indented para text", "indented para text now")).toBe("   indented para text now");
  });

  test("test_row_inserted_after_the_header_lands_after_the_separator", () => {
    expect(ap("| H1 | H2 |\n|----|----|\n| a | b |\n", { op: "insert", after: 0, kind: "row", cells: ["x", "y"] }))
      .toBe("| H1 | H2 |\n|----|----|\n| x | y |\n| a | b |\n");
  });

  test("test_pipes_are_escaped_and_escapes_survive_edits", () => {
    expect(ap("| a \\| b c | z |\n", { op: "replace", block: 0, cell: 0, text: "a | b d" })).toBe("| a \\| b d | z |\n");
    expect(ap("| a | b |\n", { op: "insert", after: 0, kind: "row", cells: ["x|y", "z"] })).toBe("| a | b |\n| x\\|y | z |\n");
    expect(ap("Use \\*args and 2 \\* 3 here.\n", { op: "replace", block: 0, text: "Use *args and 2 * 3 there." }))
      .toBe("Use \\*args and 2 \\* 3 there.\n");
    expect(() => ap("plain\n", { op: "replace", block: 0, text: "# now heading" })).toThrow("read as");
    expect(() => ap("plain\n", { op: "insert", after: 0, kind: "paragraph", text: "- a list now" })).toThrow("read as");
  });

  test("test_deleting_a_table_takes_its_separator_and_a_lone_header_is_refused", () => {
    const t = "intro\n\n| H1 | H2 |\n|----|----|\n| a | b |\n";
    expect(ap(t, { op: "delete", block: 1 }, { op: "delete", block: 2 })).not.toContain("|");
    expect(() => ap(t, { op: "delete", block: 1 })).toThrow("header row");
  });

  test("test_an_inserted_paragraph_is_followed_by_a_blank_line", () => {
    expect(ap("## H\ntext here\n", { op: "insert", after: 0, kind: "paragraph", text: "NEW" })).toBe("## H\n\nNEW\n\ntext here\n");
    expect(ap("Intro:\n- a\n", { op: "insert", after: 0, kind: "paragraph", text: "NEW" })).toBe("Intro:\n\nNEW\n\n- a\n");
  });

  test("test_two_cells_of_one_row_can_be_edited", () => {
    const t = "| a b | c d |\n";
    expect(ap(t, { op: "replace", block: 0, cell: 0, text: "a x" }, { op: "replace", block: 0, cell: 1, text: "c y" }))
      .toBe("| a x | c y |\n");
    expect(() => ap(t, { op: "replace", block: 0, cell: 0, text: "a x" }, { op: "replace", block: 0, cell: 0, text: "a z" })).toThrow("twice");
  });

  test("test_numbered_inserts_count_up_and_deleted_neighbours_block_them", () => {
    const t = "1. one\n2. two\n";
    expect(ap(t, { op: "insert", after: 1, kind: "item", like: 1, text: "three" }, { op: "insert", after: 1, kind: "item", like: 1, text: "four" }))
      .toBe("1. one\n2. two\n3. three\n4. four\n");
    expect(() => ap(t, { op: "delete", block: 1 }, { op: "insert", after: 1, kind: "item", like: 1, text: "deux" })).toThrow();
    expect(ap(t, { op: "delete", block: 0 }, { op: "delete", block: 1 }).trim()).toBe("");
  });

  test("test_small_things_row_pipes_checkboxes_bold_runs_and_ordering", () => {
    expect(ap("| a | b\n", { op: "replace", block: 0, cell: 0, text: "z" })).toBe("| z | b\n");
    expect(ap("- [ ] do thing\n", { op: "replace", block: 0, text: "do the thing" })).toBe("- [ ] do the thing\n");
    expect(runsToMarkdown(parseXml("<paragraph><text><bold>Intro </bold></text><text>para</text><text><bold>graph.</bold></text></paragraph>")))
      .toBe("**Intro** para**graph.**");
    const t = "a\n\nb\n";
    const out = ap(t, { op: "insert", after: 0, kind: "paragraph", text: "X" }, { op: "replace", block: 1, text: "bee" },
      { op: "insert", after: 0, kind: "paragraph", text: "Y" });
    expect(out.indexOf("X")).toBeLessThan(out.indexOf("Y"));
    expect(out.indexOf("Y")).toBeLessThan(out.indexOf("bee"));
    expect(() => applyText(t, [{ op: "delete", block: true }])).toThrow("integer");
  });

  test("test_adjacent_tables_are_separate_for_deletes", () => {
    const t = "| a |\n|---|\n| 1 |\n\n| b |\n|---|\n| 2 |\n\nend\n";
    const out = ap(t, { op: "delete", block: 2 }, { op: "delete", block: 3 });
    expect(out).not.toContain("| b |");
    expect(out.split("|---|")).toHaveLength(2);
    expect(() => ap(t, { op: "delete", block: 2 })).toThrow("header row");
    expect(ap(t, { op: "delete", block: 0 }, { op: "delete", block: 1 })).not.toContain("| a |");
  });

  test("test_equivalent_spellings_of_untouched_words_stay_as_written", () => {
    expect(patchWords("an _old_ word here", "an *old* word there")).toBe("an _old_ word there");
    expect(patchWords("see <http://x.y> now", "see [http://x.y](http://x.y) later")).toBe("see <http://x.y> later");
    expect(patchWords("foo\\\nbar baz", "foo bar bazz")).toBe("foo\\\nbar bazz");
  });

  test("test_literal_markdown_in_the_doc_is_escaped_and_code_is_not", () => {
    const paragraph = parseXml("<paragraph><text>A *lit* _x_ &lt;b&gt; pg_cron </text><text><code>a_b</code></text></paragraph>");
    // docsync: the underscore inside pg_cron starts no emphasis and is left alone.
    expect(runsToMarkdown(paragraph)).toBe("A \\*lit\\* \\_x\\_ \\<b> pg_cron `a_b`");
  });

  test("test_row_inserts_are_checked_and_new_tasks_start_unchecked", () => {
    expect(() => ap("| a | b |\n", { op: "insert", after: 0, kind: "row", cells: ["x\ny", "z"] })).toThrow("line breaks");
    expect(() => ap("| a | b |\n", { op: "insert", after: 0, kind: "row", cells: ["x"] })).toThrow("2 cells");
    expect(ap("- [ ] a\n- [x] b\n", { op: "insert", after: 1, kind: "item", like: 1, text: "new" }))
      .toBe("- [ ] a\n- [x] b\n- [ ] new\n");
  });

  test("test_empty_text_and_block_lookalikes_are_refused", () => {
    const ops: Op[] = [
      { op: "replace", block: 0, text: "  " }, { op: "replace", block: 0, text: "---" },
      { op: "insert", after: 0, kind: "heading", level: 0, text: "x" }, { op: "insert", after: 0, kind: "paragraph", text: "" },
    ];
    for (const op of ops) expect(() => ap("plain\n", op)).toThrow();
    expect(() => ap("- a\n", { op: "replace", block: 0, text: "- nested" })).toThrow("read as");
    expect(() => ap("plain\n", { op: "replace", block: 0, cell: 1, text: "x" })).toThrow("not a table row");
  });

  test("test_deleting_the_last_paragraph_keeps_the_trailing_newline_and_eof_front_matter_is_found", () => {
    expect(ap("# H\nB\n", { op: "delete", block: 1 })).toBe("# H\n");
    expect(splitFrontMatter("---\na: 1\n---")).toEqual(["---\na: 1\n---", ""]);
  });

  test("test_a_cell_with_only_spaces_gets_normal_padding", () => {
    expect(ap("|   | b |\n", { op: "replace", block: 0, cell: 0, text: "x" })).toBe("| x | b |\n");
  });
});

/** A repeatable random source, so a failing case can be run again. */
function random(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const below = (n: number) => Math.floor(next() * n);
  return { below, between: (a: number, b: number) => a + below(b - a + 1), pick: <T>(list: T[]): T => list[below(list.length)]! };
}

describe("three-way merge", () => {
  const merged = (base: string, ours: string, theirs: string, prefer?: "ours" | "theirs") =>
    merge3(base, ours, theirs, prefer).text;

  test("test_merge3_applies_both_sides_changes_on_different_words_of_one_line", () => {
    const base = "the quick brown fox\njumps over the lazy dog\n";
    expect(merge3(base, sub(base, "brown", "red"), sub(base, "lazy", "sleepy")))
      .toEqual({ text: "the quick red fox\njumps over the sleepy dog\n", conflicts: [] });
  });

  test("test_merge3_identical_changes_are_not_a_conflict_and_keep_wrapping", () => {
    const base = "a b c\nd e f\n";
    const both = "a b X\nd e f\n";
    expect(merge3(base, both, both)).toEqual({ text: both, conflicts: [] });
    expect(merged(base, both, base)).toBe(both);
  });

  test("test_merge3_conflict_stops_or_follows_the_record", () => {
    const [base, ours, theirs] = ["one two three\n", "one 2 three\n", "one deux three\n"];
    let caught: unknown;
    try {
      merge3(base, ours, theirs);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Conflicted);
    expect((caught as Conflicted).conflicts[0]).toMatchObject({ ours: "2", theirs: "deux" });
    const kept = merge3(base, ours, theirs, "ours");
    expect(kept.text).toBe(ours);
    expect(kept.conflicts).toHaveLength(1);
    expect(merged(base, ours, theirs, "theirs")).toBe(theirs);
  });

  test("test_merge3_adjacent_edits_merge_and_two_insertions_at_one_spot_conflict", () => {
    const base = "a b c d\n";
    expect(merged(base, "a B c d\n", "a b C d\n")).toBe("a B C d\n");
    expect(() => merge3(base, "a b X c d\n", "a b Y c d\n")).toThrow(Conflicted);
    expect(merged(base, "a b X c d\n", "a b X c d\n")).toBe("a b X c d\n");
  });

  test("test_merge3_a_deletion_against_an_edit_in_it_is_a_conflict", () => {
    const base = "keep\n| a | b |\n| c | d |\nend\n";
    const ours = "keep\n| a | b |\nend\n";
    const theirs = "keep\n| a | b |\n| c | D |\nend\n";
    expect(() => merge3(base, ours, theirs)).toThrow(Conflicted);
    expect(merged(base, ours, theirs, "ours")).toBe(ours);
  });

  test("test_merge3_keeps_structure_around_changes_at_the_edges_of_text_and_blocks", () => {
    expect(merged("B b", "New B b", "B b")).toBe("New B b");
    expect(merged("Old text\n", "# New\n\nOld text\n", "Old text\n")).toBe("# New\n\nOld text\n");
    expect(merged("A.\n\nB b.\n", "A.\n\nNew B b.\n", "A.\n\nB b.\n")).toBe("A.\n\nNew B b.\n");
    expect(merged("A.\n\nB b c.\n", "A.\n\nb c.\n", "A.\n\nB b c.\n")).toBe("A.\n\nb c.\n");
    expect(merged("A.\n\nB b c.\n", "A.\n\nB b c.\n", "A.\n\nB b.\n")).toBe("A.\n\nB b.\n");
    expect(merged("Intro\n\n| a | b |\n| a | d |\n", "Intro\n\n| a | d |\n", "Intro\n\n| a | b |\n| a | d |\n"))
      .toBe("Intro\n\n| a | d |\n");
  });

  test("test_merge3_keeps_whitespace_only_changes_and_rewraps", () => {
    expect(merged("a b c d\n", "a b\n\nc d\n", "a b c D\n")).toBe("a b\n\nc D\n");
    expect(merged("- a\n- b\n", "- a\n  - b\n", "- a\n- b\n")).toBe("- a\n  - b\n");
    expect(merged("one two three four\n", "one two\nthree four\n", "one two three FOUR\n")).toBe("one two\nthree FOUR\n");
  });

  test("test_merge3_a_change_next_to_one_already_on_both_sides_is_not_a_conflict", () => {
    expect(merge3("a X Z b", "a Y Z b", "a Y W b", "ours")).toEqual({ text: "a Y W b", conflicts: [] });
  });

  test("test_merge3_reviewer_cases", () => {
    expect(merged("one\ntwo three\n", "one two\nthree\n", "one\nthree\n")).toBe("one\nthree\n");
    expect(merged("S0 w0\n\nS1\n\n", "S0 S1\n\n", "S0 w0 S1\n\n")).toBe("S0 S1\n\n");
    expect(words(merged("S0\nw0\n\nw1 S1\n", "S0\nw0\nw1 S1\n", "S0 T0\nw1 T2 T3\n"))).toEqual(["S0", "T0", "w1", "T2", "T3"]);
    expect(merged("w0\nw1", "w0\n\nw1", "w0\nX1")).toBe("w0\n\nX1");
    expect(words(merged("a b c d", "a b X d", "a b Y c d", "ours"))).toEqual(["a", "b", "Y", "X", "d"]);
    const out = merged("S0 w0\n\nw1 w2 S1\n\n", "S0 w1 w2 S1\n\n", "S0 w0\n\nw1 w2 T3 S1\n\n");
    expect(words(out)).toEqual(["S0", "w1", "w2", "T3", "S1"]);
    expect(out).toContain("\n\n");
  });

  test("test_merge3_fuzz_keeps_every_word_and_never_glues_or_duplicates", () => {
    const r = random(11);
    const gaps = [" ", " ", "\n", "\n\n", "  "];
    const sides = ["ours", "theirs"] as const;
    for (let round = 0; round < 3000; round++) {
      const n = r.between(4, 14);
      const all = Array.from({ length: n }, (_, i) => `w${i}`);
      const spacing = all.map(() => r.pick(gaps));
      const spots = all.flatMap((_, i) => (i % 2 ? [] : [i]));
      for (let i = spots.length - 1; i > 0; i--) {
        const j = r.below(i + 1);
        [spots[i], spots[j]] = [spots[j]!, spots[i]!];
      }
      const edits = { ours: new Map<number, string>(), theirs: new Map<number, string>() };
      for (const i of spots.slice(0, r.between(0, 4))) edits[r.pick([...sides])].set(i, r.pick(["sub", "ins", "del"]));
      const render = (side?: (typeof sides)[number]) => {
        let out = "";
        all.forEach((w, i) => {
          const kind = side && edits[side].get(i);
          if (kind === "ins") out += spacing[i]! + `${side![0]}${i}new`;
          if (kind !== "del") out += spacing[i]! + (kind === "sub" ? `${side![0]}${i}sub` : w);
        });
        return out.trimStart() + "\n";
      };
      const expected = all.flatMap((w, i) => {
        const inserted = sides.filter((s) => edits[s].get(i) === "ins").map((s) => `${s[0]}${i}new`);
        if (sides.some((s) => edits[s].get(i) === "del")) return inserted;
        const changed = sides.find((s) => edits[s].get(i) === "sub");
        return [...inserted, changed ? `${changed[0]}${i}sub` : w];
      });
      const [base, ours, theirs] = [render(), render("ours"), render("theirs")];
      const one = merge3(base, ours, theirs);
      expect(one.conflicts).toEqual([]);
      expect({ base, ours, theirs, got: words(one.text) }).toEqual({ base, ours, theirs, got: expected });
      expect(words(merged(base, theirs, ours))).toEqual(expected);
    }
  });
});

// ---- git -> draft ---------------------------------------------------------------

/** A doc of plain paragraphs; ids as a read prints them, the first in full. */
const draft = (paragraphs: string[]) =>
  "<doc node='n' rev='1'>" +
  paragraphs.map((t, i) => `<paragraph id='${i ? "" : "s"}.${i * 10}'><text id='.${i * 10 + 1}'>${t}</text></paragraph>`).join("") +
  "</doc>";

type AnyOp = DocOp & { target: any; with?: any; source?: any; ifHash?: string; ifRev?: number };
const sync = (base: string, file: string, old: string, now: string, record: "git" | "doc" = "git") =>
  docOps(base, file, old, now, record) as { ops: AnyOp[]; report: string[] };
const writer = (file: string, now = OLD, record: "git" | "doc" = "git") => sync(PP, file, OLD, now, record);
const inserted = (out: { ops: AnyOp[] }) =>
  out.ops.filter((o) => o.op === "insert").map((o) => [o.target.ids, o.source.from.content]);

const ROW = "| Distribution of a single script may differ | The assessment has no finding on distribution; the thesis does not rely on it | TA-001, Contradictions and Gaps |\n";
const withParagraph = (text: string) => sub(text, "## Limits of the Position\n", "## Limits of the Position\n\nA new paragraph from git.\n");

describe("write-back", () => {
  test("test_writer_carries_a_git_word_change_into_an_untouched_draft", () => {
    const out = writer(sub(PP, "less to install", "far less to install"));
    expect(out.report).toEqual([]);
    expect(out.ops).toHaveLength(1);
    const op = out.ops[0]!;
    expect(op).toMatchObject({ op: "replace", with: { as: "text" } });
    expect(op.with.from.content).toBe(sub(op.target.text, "has less", "has far less"));
  });

  test("test_writer_merges_with_the_drafts_own_edit_in_the_same_paragraph_and_reports_conflicts", () => {
    const now = sub(OLD, "adds installation and upkeep for every contributor", "adds installation and maintenance for every contributor");
    let out = writer(sub(PP, "A second runtime", "A third runtime"), now);
    expect(out.report).toEqual([]);
    expect(out.ops).toHaveLength(1);
    expect(out.ops[0]!.target.text).toContain("second");
    expect(out.ops[0]!.with.from.content).toContain("third");
    const clash = sub(PP, "upkeep", "care");
    out = writer(clash, now);
    expect(out.report.some((x) => x.includes("conflict") && x.includes("resolved for git"))).toBe(true);
    expect(out.ops[0]!.with.from.content).toContain("care");
    out = writer(clash, now, "doc");
    expect(out.report.join()).toContain("resolved for doc");
    expect(out.ops).toEqual([]);
  });

  test("test_writer_deletes_blocks_the_file_deleted_and_inserts_new_ones_after_their_neighbour", () => {
    const out = writer(withParagraph(sub(PP, ROW, "")));
    expect(out.ops.map((o) => o.op)).toEqual(["delete", "insert"]);
    expect(out.ops[0]!).toMatchObject({ target: { ids: ["m9gc498ep5e.913"] }, ifHash: "d9e9ecc8" });
    expect(inserted(out)).toEqual([[["m9gc498ep5e.1288"], "A new paragraph from git."]]);
  });

  test("test_writer_edits_a_cell_with_a_within_target_and_rewrites_the_cell_for_markup_changes", () => {
    const out = writer(sub(PP, "Familiarity favors", "Familiarity favours"));
    expect(out.ops[0]!.target.within).toEqual({ kind: "cell", table: "m9gc498ep5e.720", row: 1, col: 1 });
    expect(out.ops[0]!.target.text).toContain("favors");
    const marked = writer(sub(PP, "upkeep", "**upkeep**"));
    expect(marked.report).toEqual([]);
    expect(marked.ops).toHaveLength(1);
    expect(marked.ops[0]!.target.kind).toBe("blocks");
    expect(marked.ops[0]!.with.as).toBe("markdown");
    expect(marked.ops[0]!.with.from.content).toContain("**upkeep**");
    expect(marked.ops[0]!.ifRev).toBeNumber();
  });

  test("test_writer_has_nothing_to_do_when_the_file_has_not_changed_and_cli_runs", () => {
    expect(writer(PP)).toEqual({ ops: [], report: [] });
    const r = repository();
    r.put("PP.md", PP);
    r.put("old.xml", OLD);
    r.commit("base");
    r.put("PP.md", sub(PP, "less to install", "far less to install"));
    const printed = r.run("doc-ops", "PP.md", "--old", "old.xml", "--now", "old.xml", "--base-commit", "HEAD");
    expect(JSON.parse(printed.out).ops).toHaveLength(1);
    const result = r.run("doc-ops", "PP.md", "--old", "old.xml", "--now", "old.xml", "--base-commit=--x");
    expect(result.code).toBe(1);
    expect(result.err).toContain("not an option");
  });

  test("test_writer_on_reads_recorded_from_a_live_draft_with_merged_and_conflicting_edits", () => {
    const file = withParagraph(
      [["A second runtime", "A third runtime"], ["Familiarity favors", "Familiarity prefers"],
        ["has less to install", "has far less to install"], [ROW, ""]]
        .reduce((text, [from, to]) => sub(text, from!, to!), PP));
    const out = sync(PP, file, WR_OLD, WR_NOW);
    expect(out.ops.map((o) => [o.op, o.target.text ?? o.target.ids[0]])).toEqual([
      ["replace", "favours"], ["replace", "runtime has less"], ["replace", "second"],
      ["delete", "mmgx2r82dhj.913"], ["insert", "mmgx2r82dhj.1288"],
    ]);
    expect(out.ops[0]!.target.within).toEqual({ kind: "cell", table: "mmgx2r82dhj.720", row: 1, col: 1 });
    expect(out.ops.filter((o) => o.op === "replace").every((o) => o.target.nth >= 1)).toBe(true);
    expect(out.ops[3]!).toMatchObject({ ifHash: "c677e51c", ifRev: 3 });
    expect(out.report).toEqual(["conflict in mmgx2r82dhj.788 resolved for git: git 'prefers' / doc 'favours'"]);
    const other = sync(PP, file, WR_OLD, WR_NOW, "doc");
    expect(other.ops.filter((o) => o.op === "replace").every((o) => !("within" in o.target))).toBe(true);
    expect(other.report.join()).toContain("resolved for doc");
  });

  /** Apply replacements to plain paragraphs, counting `nth` over the whole doc. */
  function simulate(ops: AnyOp[], blocks: string[]): string[] {
    const out = [...blocks];
    for (const op of ops) {
      expect(op.op).toBe("replace");
      const { text, nth } = op.target;
      let seen = 0;
      let done = false;
      for (let i = 0; i < out.length && !done; i++)
        for (let at = out[i]!.indexOf(text); at >= 0 && !done; at = out[i]!.indexOf(text, at + 1))
          if (++seen === nth) {
            expect(op.with.from.content).toBeTruthy();
            out[i] = out[i]!.slice(0, at) + op.with.from.content + out[i]!.slice(at + text.length);
            done = true;
          }
      if (!done) throw new Error(`find ${text} nth ${nth} matches nothing in ${JSON.stringify(out)}`);
    }
    return out;
  }

  test("test_writer_edits_land_exactly_on_random_drafts_with_repeated_words", () => {
    const r = random(7);
    const vocabulary = ["cat", "dog", "the", "a", "very", "TBD", "is", "ship"];
    for (let round = 0; round < 400; round++) {
      const base = Array.from({ length: r.between(1, 4) }, () =>
        Array.from({ length: r.between(2, 9) }, () => r.pick(vocabulary)).join(" "));
      const next = base.map((paragraph) => {
        const w = paragraph.split(" ");
        for (let k = r.pick([0, 0, 1, 2]); k > 0; k--) {
          const at = r.below(w.length + 1);
          const kind = r.pick(["sub", "ins", "del"]);
          if (kind === "sub") w[Math.min(at, w.length - 1)] = r.pick([...vocabulary, "NEW"]);
          else if (kind === "ins") w.splice(at, 0, r.pick([...vocabulary, "NEW"]));
          else if (w.length > 1) w.splice(Math.min(at, w.length - 1), 1);
        }
        return w.join(" ");
      });
      const out = sync(base.join("\n\n") + "\n", next.join("\n\n") + "\n", draft(base), draft(base));
      expect({ base, next, report: out.report }).toEqual({ base, next, report: [] });
      expect({ base, got: simulate(out.ops, base) }).toEqual({ base, got: next });
    }
  });

  test("test_writer_anchors_on_the_docs_own_spacing_and_leaves_unsafe_cases_to_a_person", () => {
    const spaced = draft(["Intro para here.", "Second  para here."]);
    let out = sync("Intro para here.\n\nSecond para here.\n", "Intro para here.\n\nSecond para there.\n", spaced, spaced);
    expect(out.report).toEqual([]);
    expect(out.ops).toHaveLength(1);
    expect(out.ops[0]!.target.text).toBe("Second  para here.");
    const code = draft(["Intro para here."]).replace("</doc>", "<codeBlock id='.90'><text id='.91'>code</text></codeBlock></doc>");
    out = sync("Intro para here.\n\n```\ncode\n```\n", "Intro para here.\n", code, code);
    expect(out.ops).toEqual([]);
    expect(out.report.join()).toContain("sync it by hand");
    const plain = draft(["Intro para here."]).replace("<paragraph id=", "<paragraph h='ab12cd34' id=");
    out = sync("Intro para here.\n", "Intro para _really_ here.\n", plain, plain);
    expect(out.report).toEqual([]);
    expect(out.ops).toHaveLength(1);
    expect(out.ops[0]!.with.as).toBe("markdown");
  });

  test("test_writer_inserts_a_run_of_new_blocks_as_one_op_and_not_between_list_items", () => {
    const xml = draft(["Alpha one.", "Beta two."]);
    const out = sync("Alpha one.\n\nBeta two.\n", "Alpha one.\n\nFirst new.\n\nSecond new.\n\nBeta two.\n", xml, xml);
    expect(inserted(out).map((x) => x[1])).toEqual(["First new.\n\nSecond new."]);
    const list = "<doc node='n' rev='1'><list id='s.0' kind='bullet'><listItem id='.1'><paragraph id='.2'><text id='.3'>a</text></paragraph></listItem><listItem id='.4'><paragraph id='.5'><text id='.6'>b</text></paragraph></listItem></list></doc>";
    expect(sync("- a\n- b\n", "- a\n\nBetween.\n\n- b\n", list, list).ops).toEqual([]);
  });

  test("test_writer_will_not_delete_what_it_cannot_delete_cleanly", () => {
    const nested = "<doc node='n' rev='1'><list id='s.0' kind='bullet'><listItem id='.1'><paragraph id='.2'><text id='.3'>parent</text></paragraph><list id='.4' kind='bullet'><listItem id='.5'><paragraph id='.6'><text id='.7'>child one</text></paragraph></listItem></list></listItem></list></doc>";
    let out = sync("- parent\n  - child one\n", "- child one\n", nested, nested);
    expect(out.ops.filter((o) => o.op === "delete")).toEqual([]);
    expect(out.report.join()).toContain("nested");
    const table = "<doc node='n' rev='1'><table id='s.0'><row id='.1'><cell id='.2'><paragraph id='.3'><text id='.4'>x</text></paragraph></cell></row><row id='.5'><cell id='.6'><paragraph id='.7'><text id='.8'>same</text></paragraph></cell></row><row id='.9'><cell id='.10'><paragraph id='.11'><text id='.12'>same</text></paragraph></cell></row></table></doc>";
    out = sync("| x |\n|---|\n| same |\n| same |\n", "| x |\n|---|\n| same |\n", table, table);
    expect(out.ops.filter((o) => o.op === "delete")).toEqual([]);
    expect(out.report.join()).toContain("identical");
  });

  test("test_writer_pairs_blocks_by_content_not_position", () => {
    const xml = draft(["Alpha one two.", "Beta three four.", "Gamma five six."]);
    const now = draft(["Alpha one two.", "Beta three FOUR.", "Gamma five six."]);
    const out = sync("Alpha one two.\n\nBeta three four.\n\nGamma five six.\n",
      "Beta three four.\n\nGamma five six.\n\nDelta seven eight nine.\n", xml, now);
    // The doc's own edit of "four" is kept and named.
    expect(out.report.length).toBe(1);
    expect(out.report[0]).toContain("differs from the file");
    expect(out.ops.map((o) => o.op)).toEqual(["delete", "insert"]);
  });

  test("test_writer_pairs_an_edited_short_block_when_the_block_count_changes", () => {
    const base = "Intro stays.\n\nDue TBD\n\nTail stays.\n";
    const file = "Intro stays.\n\nDue Friday\n\nTail stays.\n\nExtra.\n";
    const xml = draft(["Intro stays.", "Due TBD", "Tail stays."]);
    let out = sync(base, file, xml, xml);
    expect(out.ops.map((o) => o.op)).toEqual(["replace", "insert"]);
    expect(out.ops[0]!.with.from.content).toContain("Friday");
    out = sync(base, file, xml, draft(["Intro stays.", "Tail stays."]));
    expect(inserted(out).every((x) => x[1] === "Extra.")).toBe(true);
  });

  test("test_writer_reports_prefix_only_changes_and_does_not_delete_unanchored_blocks", () => {
    const heading = "<doc node='n' rev='1'><paragraph id='s.0' heading='2'><text id='.1'>Title</text></paragraph><paragraph id='.2'><text id='.3'>Body here.</text></paragraph></doc>";
    let out = sync("## Title\n\nBody here.\n", "### Title\n\nBody here.\n", heading, heading);
    expect(out.ops).toEqual([]);
    expect(out.report.join()).toContain("heading level");
    const task = "<doc node='n' rev='1'><list id='s.0' kind='bullet'><listItem id='.1'><paragraph id='.2'><text id='.3'>task one</text></paragraph></listItem></list></doc>";
    out = sync("- [ ] task one\n", "- [x] task one\n", task, task);
    expect(out.ops).toEqual([]);
    expect(out.report.length).toBeGreaterThan(0);
    const scope = "<doc node='n' rev='1'><paragraph id='s.0' heading='1'><text id='.1'>Scope</text></paragraph><paragraph id='.2'><text id='.3'>Body here.</text></paragraph></doc>";
    out = sync("# Scope\n\nBody here.\n", "# Goals\n\nNew para.\n\nBody here.\n", scope, scope);
    // The new blocks go before the first block that stays, so the old heading may go.
    expect(out.report).toEqual([]);
    expect(out.ops.filter((o) => o.op === "insert").map((o) => o.side)).toEqual(["before"]);
  });

  test("test_writer_deletes_a_whole_table_with_one_op_and_checks_row_widths", () => {
    const xml = "<doc node='n' rev='1'><paragraph id='s.0'><text id='.1'>Intro here.</text></paragraph><table id='.2' h='tt'><row id='.3'><cell id='.4'><paragraph id='.5'><text id='.6'>a</text></paragraph></cell></row><row id='.7'><cell id='.8'><paragraph id='.9'><text id='.10'>b</text></paragraph></cell></row></table></doc>";
    const base = "Intro here.\n\n| a |\n|---|\n| b |\n";
    const deletes = sync(base, "Intro here.\n", xml, xml).ops.filter((o) => o.op === "delete");
    expect(deletes.map((d) => d.target.ids)).toEqual([["s.2"]]);
    const wide = sync(base, base + "| c | d |\n", xml, xml);
    expect(inserted(wide)).toEqual([]);
    expect(wide.report.join()).toContain("by hand");
  });
});

describe("blocks the draft added that git already holds", () => {
  type Unit = [id: string, text: string];
  const paragraphs = (...units: Unit[]) =>
    "<doc node='n' rev='1'>" + units.map(([i, t]) => `<paragraph id='${i}'><text id='${i}t'>${t}</text></paragraph>`).join("") + "</doc>";
  const FIRST: Unit = ["s.1", "First paragraph here."];
  const LAST: Unit = ["s.2", "Last paragraph here."];
  const ADDED: Unit = ["s.3", "A reviewer added this one."];
  const file = (...blocks: string[]) => [FIRST[1], ...blocks, LAST[1]].join("\n\n") + "\n";
  const landed = (blocks: string[], ...added: Unit[]) =>
    sync(file(), file(...blocks), paragraphs(FIRST, LAST), paragraphs(FIRST, ...added, LAST));

  test("test_writer_does_not_insert_a_block_the_draft_added_and_git_already_holds", () => {
    expect(landed([ADDED[1]], ADDED)).toEqual({ ops: [], report: [] });
  });

  test("test_writer_leaves_a_draft_added_block_that_git_reworded_to_a_person", () => {
    const out = landed(["A reviewer added that one."], ADDED);
    expect(out.ops).toEqual([]);
    expect(out.report).toHaveLength(1);
    expect(out.report[0]).toContain("much like it");
  });

  test("test_writer_pairs_every_exact_landed_block_before_any_near_one", () => {
    const out = landed(["A reviewer added that one.", ADDED[1]], ADDED);
    expect(out.report).toEqual([]);
    expect(inserted(out)).toEqual([[["s.1"], "A reviewer added that one."]]);
  });

  test("test_writer_pairs_each_draft_added_block_only_once", () => {
    expect(inserted(landed([ADDED[1], ADDED[1]], ADDED)).map((x) => x[1])).toEqual([ADDED[1]]);
  });

  test("test_writer_puts_a_git_block_after_the_landed_block_it_follows", () => {
    const out = landed([ADDED[1], "Git wrote something else entirely."], ADDED);
    expect(out.report).toEqual([]);
    expect(inserted(out)).toEqual([[["s.3"], "Git wrote something else entirely."]]);
  });

  test("test_writer_still_inserts_a_block_that_repeats_one_the_draft_already_had", () => {
    expect(inserted(landed([LAST[1]]))).toEqual([[["s.2"], LAST[1]]]);
  });

  test("test_writer_does_not_insert_a_table_row_the_draft_added_and_git_already_holds", () => {
    type Row = [string, string, string];
    const table = (...rows: Row[]) => {
      const cell = (i: string, t: string) => `<cell id='${i}'><paragraph id='${i}p'><text id='${i}t'>${t}</text></paragraph></cell>`;
      return "<doc node='n' rev='1'><table id='s.9' h='tt'>" +
        rows.map(([i, a, b]) => `<row id='${i}'>${cell(i + "a", a)}${cell(i + "b", b)}</row>`).join("") + "</table></doc>";
    };
    const HEAD: Row = ["s.1", "name", "role"];
    const KEEPER: Row = ["s.2", "reviewer-1", "keeper"];
    const base = "| name | role |\n|---|---|\n| reviewer-1 | keeper |\n";
    const old = table(HEAD, KEEPER);
    const now = table(HEAD, KEEPER, ["s.3", "guest-1", "visiting engineer"]);
    expect(sync(base, base + "| guest-1 | visiting engineer |\n", old, now)).toEqual({ ops: [], report: [] });
    const near = sync(base, base + "| guest-1 | visiting engineers |\n", old, now);
    expect(near.ops).toEqual([]);
    expect(near.report).toHaveLength(1);
    expect(near.report[0]).toContain("much like it");
    const more = sync(base, base + "| guest-1 | visiting engineer |\n| guest-2 | chemist |\n", old, now);
    expect(more.report).toEqual([]);
    expect(more.ops.map((o) => o.target.ids)).toEqual([["s.3"]]);
  });
});

test("the synced reads still line up with the fixtures", () => {
  for (const xml of [OLD, UI_OLD, WR_OLD]) expect(() => new Doc(xml, blocksOf(PP))).not.toThrow();
});
