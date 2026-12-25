// Which cells move. Nothing here writes.
import { describe, expect, test } from "bun:test";
import { parseLedger } from "../../src/sheet/ledger.ts";
import { planPull, planPush, snapshotAfterPush } from "../../src/sheet/plan.ts";
import { type Snapshot } from "../../src/sheet/state.ts";
import { indexRows, type Grid } from "../../src/sheet/grid.ts";
import { ledger, type RowInput } from "./make.ts";

const rows = (items: RowInput[]) => parseLedger(ledger(items));

const grid = (items: RowInput[], extras: { id: string; chapter?: string; formula?: string[] }[] = []): Grid => ({
  tab: "Citations",
  headers: ["citation_id", "chapter", "status", "verdict", "fix", "reviewer", "note"],
  rows: [...items.map((row, index) => ({
    number: index + 2,
    cells: {
      citation_id: row.citation_id, chapter: row.chapter ?? "", status: row.status ?? "",
      verdict: row.verdict ?? "", fix: row.fix ?? "", reviewer: row.reviewer ?? "", note: row.note ?? "",
    },
    formulas: [],
  })), ...extras.map((row, index) => ({
    number: items.length + index + 2,
    cells: { citation_id: row.id, chapter: row.chapter ?? "", status: "current", verdict: "", fix: "", reviewer: "reviewer-1", note: "" },
    formulas: row.formula ?? [],
  }))],
});

const base = (items: RowInput[]): Snapshot => ({
  version: 1, reader: 1, tab: "Citations",
  file: Object.fromEntries(items.map((row) => [row.citation_id, { citation_id: row.citation_id, chapter: row.chapter ?? "", status: row.status ?? "" }])),
  sheet: Object.fromEntries(items.map((row) => [row.citation_id, { verdict: row.verdict ?? "", fix: row.fix ?? "", reviewer: row.reviewer ?? "", note: row.note ?? "" }])),
});

describe("plan", () => {
  test("a push writes file-owned cells, appends a new key, and retires a missing one", () => {
    const ledgerRows = rows([
      { citation_id: "c1", chapter: "2", status: "current", reviewer: "reviewer-1" },
      { citation_id: "c3", chapter: "9", status: "not_checked", verdict: "supported", reviewer: "reviewer-2" },
    ]);
    const sheet = grid(
      [{ citation_id: "c1", chapter: "1", status: "not_checked", reviewer: "reviewer-1" }],
      [{ id: "c9", chapter: "4" }],
    );
    const plan = planPush(ledgerRows, sheet, base([
      { citation_id: "c1", chapter: "1", status: "not_checked", reviewer: "reviewer-1" },
      { citation_id: "c9", chapter: "4", status: "current", reviewer: "reviewer-1" },
    ]));
    expect(plan.lines.join("\n")).toContain("c1 chapter: '1' -> '2'");
    expect(plan.lines.join("\n")).toContain("c1 status: 'not_checked' -> 'current'");
    expect(plan.lines.join("\n")).toContain("append c3");
    expect(plan.lines.join("\n")).toContain("c9 status: 'current' -> 'retired'");
    expect(plan.edits.some((edit) => edit.op === "append" && edit.values.reviewer === "reviewer-2" && edit.values.verdict === "supported")).toBe(true);
    expect(plan.retired).toEqual(["c9"]);
    const next = snapshotAfterPush(ledgerRows, base([
      { citation_id: "c1", chapter: "1", status: "not_checked", reviewer: "reviewer-1" },
      { citation_id: "c9", chapter: "4", status: "current", reviewer: "reviewer-1" },
    ]), plan);
    expect(next.file.c9).toBeUndefined();
    expect(next.sheet.c3).toMatchObject({ verdict: "supported", reviewer: "reviewer-2" });
    expect(next.sheet.c1).toMatchObject({ reviewer: "reviewer-1" });
  });

  test("a missing key whose sheet status changed since the base holds instead of retiring", () => {
    const ledgerRows = rows([]);
    const sheet = grid([{ citation_id: "c1", chapter: "1", status: "stale" }]);
    const snap = base([{ citation_id: "c1", chapter: "1", status: "current" }]);
    const plan = planPush(ledgerRows, sheet, snap);
    const text = plan.lines.join("\n");
    expect(text).toContain("hold c1");
    expect(text).toContain("changed on both sides: status (");
    expect(plan.edits.some((edit) => edit.op === "set" && edit.column === "status")).toBe(false);
    expect(plan.retired).toEqual([]);
    const next = snapshotAfterPush(ledgerRows, snap, plan);
    expect(next.file.c1).toMatchObject({ status: "current" });
    expect(next.sheet.c1).toBeDefined();
  });

  test("a file-owned cell changed on both sides holds that row and still updates the other", () => {
    const ledgerRows = rows([
      { citation_id: "c1", chapter: "git", status: "current" },
      { citation_id: "c2", chapter: "only-git", status: "current" },
    ]);
    const sheet = grid([
      { citation_id: "c1", chapter: "sheet", status: "not_checked" },
      { citation_id: "c2", chapter: "1", status: "not_checked" },
    ]);
    const plan = planPush(ledgerRows, sheet, base([
      { citation_id: "c1", chapter: "1", status: "not_checked" },
      { citation_id: "c2", chapter: "1", status: "not_checked" },
    ]));
    expect(plan.lines.join("\n")).toContain("hold c1");
    expect(plan.lines.join("\n")).toContain("changed on both sides");
    expect(plan.edits.some((edit) => edit.op === "set" && edit.column === "chapter" && edit.value === "only-git")).toBe(true);
    expect(plan.edits.some((edit) => edit.op === "set" && edit.value === "git")).toBe(false);
    expect(plan.advanced.map((item) => item.id)).toEqual(["c2"]);
  });

  test("a row with no base keeps the ledger's sheet-owned cells", () => {
    const ledgerRows = rows([{ citation_id: "c1", chapter: "2", status: "current", reviewer: "" }]);
    const sheet = grid([{ citation_id: "c1", chapter: "1", status: "not_checked", reviewer: "reviewer-1" }]);
    const empty: Snapshot = { version: 1, reader: 1, tab: "Citations", file: {}, sheet: {} };
    const plan = planPush(ledgerRows, sheet, empty);
    const next = snapshotAfterPush(ledgerRows, empty, plan);
    expect(next.sheet.c1).toMatchObject({ reviewer: "" });
    expect(next.file.c1).toMatchObject({ chapter: "2", status: "current" });
  });

  test("when both sides already agree, the base catches up and the sheet is not written", () => {
    const ledgerRows = rows([{ citation_id: "c1", chapter: "same", status: "current" }]);
    const sheet = grid([{ citation_id: "c1", chapter: "same", status: "current" }]);
    const plan = planPush(ledgerRows, sheet, base([{ citation_id: "c1", chapter: "1", status: "not_checked" }]));
    expect(plan.edits).toEqual([]);
    expect(plan.advanced).toEqual([{ id: "c1", resetSheet: false }]);
  });

  test("a formula in a cell that would be written holds the row", () => {
    const ledgerRows = rows([{ citation_id: "c1", chapter: "2", status: "current" }]);
    const sheet = grid([{ citation_id: "c1", chapter: "1", status: "not_checked" }]);
    sheet.rows[0]!.formulas = ["chapter"];
    const plan = planPush(ledgerRows, sheet, base([{ citation_id: "c1", chapter: "1", status: "not_checked" }]));
    expect(plan.lines.join("\n")).toContain("chapter holds a formula");
    expect(plan.edits).toEqual([]);
  });

  test("a pull takes sheet-owned cells, keeps file-owned ones, and holds an unknown verdict", () => {
    const ledgerRows = rows([
      { citation_id: "c1", chapter: "1", status: "not_checked", verdict: "supported", label: "keep" },
      { citation_id: "c2", chapter: "1", status: "not_checked" },
    ]);
    const sheet = grid([
      { citation_id: "c1", chapter: "9", status: "stale", verdict: "", fix: "cite p. 4", reviewer: "reviewer-1" },
      { citation_id: "c2", chapter: "1", status: "not_checked", verdict: "maybe" },
    ], [{ id: "c9" }]);
    const plan = planPull(ledgerRows, sheet);
    const text = plan.lines.join("\n");
    expect(text).toContain("c1 verdict: 'supported' -> ''");
    expect(text).toContain("c1 fix: '' -> 'cite p. 4'");
    expect(text).toContain("the sheet has '9'");
    expect(text).toContain("the ledger keeps '1'");
    expect(text).toContain("hold c2");
    expect(text).toContain("c9 is on the sheet and not in the ledger");
    expect(plan.accepted).toEqual(["c1"]);
    expect(plan.rows[0]).toMatchObject({ chapter: "1", status: "not_checked", verdict: "", reviewer: "reviewer-1", label: "keep" });
    expect(plan.rows[1]?.verdict).toBe("");
  });

  test("a sheet-owned formula holds the row, and a file-owned formula does not", () => {
    const ledgerRows = rows([
      { citation_id: "c1", chapter: "1", status: "not_checked" },
      { citation_id: "c2", chapter: "1", status: "not_checked", verdict: "" },
    ]);
    const sheet = grid([
      { citation_id: "c1", chapter: "1", verdict: "supported" },
      { citation_id: "c2", chapter: "1", verdict: "supported" },
    ]);
    sheet.rows[0]!.formulas = ["verdict"];
    sheet.rows[1]!.formulas = ["chapter"];
    const plan = planPull(ledgerRows, sheet);
    expect(plan.lines.join("\n")).toContain("hold c1: verdict holds a formula");
    expect(plan.lines.join("\n")).toContain("c2 chapter: the sheet holds a formula; the ledger keeps '1'");
    expect(plan.accepted).toEqual(["c2"]);
    expect(plan.rows[1]?.verdict).toBe("supported");
    expect(plan.rows[0]?.verdict).toBe("");
  });

  test("a row with no citation id is listed, and a repeated id is refused", () => {
    const ledgerRows = rows([{ citation_id: "c1", chapter: "1" }]);
    const sheet = grid([{ citation_id: "c1", chapter: "1" }]);
    sheet.rows.push({ number: 9, cells: { chapter: "orphan" }, formulas: [] });
    const lines: string[] = [];
    const index = indexRows(ledgerRows, sheet, lines);
    expect(lines.join("\n")).toContain("row 9 has no citation_id");
    expect(index.size).toBe(1);
    sheet.rows.push({ number: 10, cells: { citation_id: "c1" }, formulas: [] });
    expect(() => indexRows(ledgerRows, sheet, [])).toThrow(/two rows/);
  });
});
