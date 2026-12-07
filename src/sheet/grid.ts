// A worksheet reduced to text cells. Row identity is citation_id, never position.
import { Refused } from "../markdown.ts";
import { KEY, type Ledger } from "./ledger.ts";

export interface GridRow {
  /** 1-based worksheet row. Row 1 is the header. */
  number: number;
  cells: Record<string, string>;
  /** Column ids whose cells hold a formula. Those cells are not overwritten. */
  formulas: string[];
}

export interface Grid {
  tab: string;
  /** Index 0 is column A. An empty string is a column with no header. */
  headers: string[];
  rows: GridRow[];
}

export type Edit =
  | { op: "set"; row: number; column: string; value: string }
  | { op: "append"; values: Record<string, string> };

export interface Session {
  notes: string[];
  tabs(): string[];
  read(tab: string): Grid;
  write(grid: Grid, edits: Edit[]): void;
}

const TAB = /^[^'\\/?*[\]:]{1,100}$/;

/** Excel's own limit on a worksheet name, and the characters that break a range address. */
export function checkTab(tab: string): void {
  if (tab !== tab.trim() || !TAB.test(tab))
    throw new Refused("a worksheet name is up to 100 characters and cannot contain ' \\ / ? * [ ] :");
}

export function rangeStart(range: string): { col: number; row: number } {
  const bang = range.lastIndexOf("!");
  const ref = (bang >= 0 ? range.slice(bang + 1) : range).split(":")[0] ?? "";
  const match = /^([A-Z]+)([1-9][0-9]*)$/.exec(ref);
  if (!match) throw new Refused(`the range ${range} is not a cell range this version reads`);
  let col = 0;
  for (const ch of match[1]!) col = col * 26 + (ch.charCodeAt(0) - 64);
  return { col, row: Number(match[2]) };
}

export function columnNumber(headers: string[], id: string): number {
  const index = headers.indexOf(id);
  if (index < 0) throw new Refused(`the sheet has no column ${id}`);
  return index + 1;
}

export function columnLetters(n: number): string {
  let out = "";
  let left = n;
  while (left > 0) {
    const m = (left - 1) % 26;
    out = String.fromCharCode(65 + m) + out;
    left = Math.floor((left - 1) / 26);
  }
  return out;
}

/** Rows keyed by citation_id. A repeated key, or a missing ledger column, is refused. */
export function indexRows(ledger: Ledger, grid: Grid, lines: string[]): Map<string, GridRow> {
  for (const column of ledger.columns) {
    if (!grid.headers.includes(column.id)) throw new Refused(`the sheet has no column ${column.id}`);
  }
  const seen = new Set(grid.headers.filter(Boolean));
  if (seen.size !== grid.headers.filter(Boolean).length) throw new Refused("the sheet repeats a column name");
  const out = new Map<string, GridRow>();
  for (const row of grid.rows) {
    const id = row.cells[KEY] ?? "";
    if (!id) {
      if (Object.values(row.cells).some((value) => value !== ""))
        lines.push(`row ${row.number} has no ${KEY}; it was left`);
      continue;
    }
    if (out.has(id)) throw new Refused(`the sheet has two rows for ${id}`);
    out.set(id, row);
  }
  return out;
}

const CELL = /^(string|number|boolean|null)$/;

/** A cell from a service reply: text, a number, a boolean, or null. */
export function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  throw new Refused(`a cell is ${CELL.test(typeof value) ? typeof value : "not text"}, which this version does not read`);
}

export function gridFromTable(tab: string, startColumn: number, startRow: number, rows: unknown[][], formulas: unknown[][]): Grid {
  if (startColumn !== 1 || startRow !== 1)
    throw new Refused("the sheet's used cells do not start at A1; put the header in row 1, starting at column A");
  if (rows.length > 5_000) throw new Refused("the sheet has more than 5000 rows, which this version does not read");
  if (rows.length === 0) throw new Refused("the sheet has no header row");
  const width = Math.max(...rows.map((row) => row.length), 0);
  if (width > 702) throw new Refused("the sheet has more columns than this version reads");
  const header = rows[0] ?? [];
  const headers: string[] = [];
  for (let i = 0; i < Math.max(width, header.length); i++) headers.push(cellText(header[i]).trim());
  const body: GridRow[] = [];
  for (let r = 1; r < rows.length; r++) {
    const values = rows[r] ?? [];
    const marks = formulas[r] ?? [];
    const cells: Record<string, string> = {};
    const formulaCols: string[] = [];
    for (let c = 0; c < headers.length; c++) {
      const id = headers[c];
      if (!id) continue;
      const formula = typeof marks[c] === "string" && (marks[c] as string).startsWith("=");
      cells[id] = cellText(values[c]);
      if (formula) formulaCols.push(id);
    }
    body.push({ number: r + 1, cells, formulas: formulaCols });
  }
  return { tab, headers, rows: body };
}
