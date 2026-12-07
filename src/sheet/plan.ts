// What a pull or a push would change. A file-owned cell edited on both sides
// holds its whole row back. Other rows still move. Nothing here writes.
import { indexRows, type Edit, type Grid } from "./grid.ts";
import {
  KEY, VERDICTS, cell, fileColumns, keyOf, pick, sheetColumns, show, type Ledger,
} from "./ledger.ts";
import { type Snapshot } from "./state.ts";

export interface PushPlan {
  edits: Edit[];
  lines: string[];
  /** Rows whose file-owned base should move to the ledger. Appended rows also reset sheet-owned cells. */
  advanced: { id: string; resetSheet: boolean }[];
  /**
   * Sheet-owned cells for a row that had no base, copied from the sheet.
   * An appended row does not use this: its sheet-owned cells come from the ledger, which was just written.
   */
  adopted: Record<string, Record<string, string>>;
  /** Keys that left the ledger and were marked retired, or were already retired. */
  retired: string[];
}

export interface PullPlan {
  rows: Record<string, string>[];
  lines: string[];
  /** Keys whose sheet-owned cells were taken from the sheet. */
  accepted: string[];
}

export function planPush(ledger: Ledger, grid: Grid, base: Snapshot): PushPlan {
  const lines: string[] = [];
  const index = indexRows(ledger, grid, lines);
  const edits: Edit[] = [];
  const advanced: PushPlan["advanced"] = [];
  const adopted: PushPlan["adopted"] = {};
  const retired: string[] = [];
  const owned = fileColumns(ledger).filter((column) => column.id !== KEY);
  const present = new Set(ledger.rows.map((row) => keyOf(ledger, row)));

  for (const row of ledger.rows) {
    const id = keyOf(ledger, row);
    const sheetRow = index.get(id);
    if (!sheetRow) {
      const values = pick(row, ledger.columns);
      edits.push({ op: "append", values });
      advanced.push({ id, resetSheet: true });
      lines.push(`append ${id}`);
      continue;
    }
    const was = base.file[id];
    const conflicts: string[] = [];
    if (was) {
      for (const column of owned) {
        const before = was[column.id] ?? "";
        const now = cell(row, column.id);
        const there = sheetRow.cells[column.id] ?? "";
        if (now !== before && there !== before && now !== there)
          conflicts.push(`${column.id} (ledger ${show(now)}, sheet ${show(there)}, last synced ${show(before)})`);
      }
    }
    const writing = owned.filter((column) => cell(row, column.id) !== (sheetRow.cells[column.id] ?? ""));
    const formulas = writing.filter((column) => sheetRow.formulas.includes(column.id)).map((column) => column.id);
    if (conflicts.length || formulas.length) {
      const why = [
        conflicts.length ? `changed on both sides: ${conflicts.join("; ")}` : "",
        formulas.length ? `${formulas.join(", ")} holds a formula` : "",
      ].filter(Boolean).join("; ");
      lines.push(`hold ${id}: ${why}`);
      continue;
    }
    for (const column of writing) {
      edits.push({ op: "set", row: sheetRow.number, column: column.id, value: cell(row, column.id) });
      lines.push(`${id} ${column.id}: ${show(sheetRow.cells[column.id] ?? "")} -> ${show(cell(row, column.id))}`);
    }
    // Both sides may already agree on a new value. The base still has to catch up, or status stays dirty.
    const fileMoved = !!was && owned.some((column) => cell(row, column.id) !== (was[column.id] ?? ""));
    if (!was) adopted[id] = pick(sheetRow.cells, sheetColumns(ledger));
    if (writing.length || !was || fileMoved) advanced.push({ id, resetSheet: false });
  }

  const status = ledger.columns.find((column) => column.id === "status");
  for (const [id, sheetRow] of index) {
    if (present.has(id)) continue;
    if (!status || status.owner !== "file") {
      lines.push(`${id} is not in the ledger, and there is no file-owned status column, so the row was left`);
      continue;
    }
    if (sheetRow.formulas.includes("status")) {
      lines.push(`hold ${id}: status holds a formula, so it was not marked retired`);
      continue;
    }
    const current = sheetRow.cells.status ?? "";
    retired.push(id);
    if (current === "retired") {
      lines.push(`${id} is not in the ledger and is already retired`);
      continue;
    }
    edits.push({ op: "set", row: sheetRow.number, column: "status", value: "retired" });
    lines.push(`${id} status: ${show(current)} -> 'retired'`);
  }
  return { edits, lines, advanced, adopted, retired };
}

export function planPull(ledger: Ledger, grid: Grid): PullPlan {
  const lines: string[] = [];
  const index = indexRows(ledger, grid, lines);
  const rows = ledger.rows.map((row) => ({ ...row }));
  const accepted: string[] = [];
  const present = new Set<string>();
  const verdict = ledger.columns.find((column) => column.id === "verdict" && column.owner === "sheet");
  const owned = sheetColumns(ledger);

  for (const row of rows) {
    const id = keyOf(ledger, row);
    present.add(id);
    const sheetRow = index.get(id);
    if (!sheetRow) {
      lines.push(`${id} has no row on the sheet`);
      continue;
    }
    const formulaCols = sheetRow.formulas.filter((column) => owned.some((ownedColumn) => ownedColumn.id === column));
    if (formulaCols.length) {
      lines.push(`hold ${id}: ${formulaCols.join(", ")} holds a formula`);
      continue;
    }
    if (verdict) {
      const value = sheetRow.cells.verdict ?? "";
      if (!VERDICTS.has(value)) {
        lines.push(`hold ${id}: verdict ${show(value)} is not blank, supported, partly_supported, or unsupported`);
        continue;
      }
    }
    for (const column of owned) {
      const value = sheetRow.cells[column.id] ?? "";
      if (cell(row, column.id) !== value) {
        lines.push(`${id} ${column.id}: ${show(cell(row, column.id))} -> ${show(value)}`);
        row[column.id] = value;
      }
    }
    for (const column of fileColumns(ledger)) {
      const here = cell(row, column.id);
      if (sheetRow.formulas.includes(column.id)) {
        lines.push(`${id} ${column.id}: the sheet holds a formula; the ledger keeps ${show(here)}`);
        continue;
      }
      const there = sheetRow.cells[column.id] ?? "";
      if (there !== here) lines.push(`${id} ${column.id}: the sheet has ${show(there)}; the ledger keeps ${show(here)}`);
    }
    accepted.push(id);
  }
  for (const id of index.keys()) if (!present.has(id)) lines.push(`${id} is on the sheet and not in the ledger`);
  return { rows, lines, accepted };
}

export function snapshotAfterPush(ledger: Ledger, base: Snapshot, plan: PushPlan): Snapshot {
  const next: Snapshot = {
    version: 1, reader: base.reader, tab: base.tab,
    sheet: { ...base.sheet }, file: { ...base.file },
  };
  for (const id of plan.retired) {
    delete next.sheet[id];
    delete next.file[id];
  }
  for (const item of plan.advanced) {
    const row = ledger.rows.find((candidate) => keyOf(ledger, candidate) === item.id);
    if (!row) continue;
    next.file[item.id] = pick(row, fileColumns(ledger));
    if (item.resetSheet) next.sheet[item.id] = pick(row, sheetColumns(ledger));
    else if (!next.sheet[item.id]) next.sheet[item.id] = plan.adopted[item.id] ?? pick(row, sheetColumns(ledger));
  }
  return next;
}

export function snapshotAfterPull(ledger: Ledger, rows: Record<string, string>[], base: Snapshot, accepted: string[]): Snapshot {
  const next: Snapshot = {
    version: 1, reader: base.reader, tab: base.tab,
    sheet: { ...base.sheet }, file: { ...base.file },
  };
  const taken = new Set(accepted);
  for (const row of rows) {
    const id = keyOf(ledger, row);
    if (!taken.has(id)) continue;
    next.sheet[id] = pick(row, sheetColumns(ledger));
    if (!next.file[id]) next.file[id] = pick(row, fileColumns(ledger));
  }
  return next;
}
