// The committed JSON ledger. Columns and their owners live in the file, so this
// tool does not know a project's fields beyond the key and two cells it is told
// to treat specially: verdict and status.
import { Refused } from "../markdown.ts";

export const SCHEMA = "docsync.sheet/1";
export const KEY = "citation_id";
export const VERDICTS = new Set(["", "supported", "partly_supported", "unsupported"]);
export const STATUSES = new Set(["not_checked", "current", "stale", "retired"]);

const ID = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

/** Names that would hit Object.prototype instead of storing a cell or snapshot row. */
const RESERVED = new Set(["__proto__", "constructor", "prototype"]);

export interface Column {
  id: string;
  owner: "file" | "sheet";
  key?: boolean;
}

export interface Ledger {
  schema: typeof SCHEMA;
  columns: Column[];
  rows: Record<string, string>[];
}

const plain = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

export function show(value: string): string {
  return `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'").replaceAll("\n", "\\n")}'`;
}

export const cell = (row: Record<string, string>, id: string) => row[id] ?? "";

export const fileColumns = (ledger: Ledger) => ledger.columns.filter((c) => c.owner === "file");
export const sheetColumns = (ledger: Ledger) => ledger.columns.filter((c) => c.owner === "sheet");

export function keyOf(ledger: Ledger, row: Record<string, string>): string {
  return cell(row, KEY);
}

export function pick(row: Record<string, string>, columns: Column[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const column of columns) out[column.id] = cell(row, column.id);
  return out;
}

/** The ledger as it is written back. Column order is the file's order. */
export function ledgerText(ledger: Ledger): string {
  const columns = ledger.columns.map((column) => {
    const out: Record<string, unknown> = { id: column.id, owner: column.owner };
    if (column.key) out.key = true;
    for (const [k, v] of Object.entries(column)) if (!(k in out)) out[k] = v;
    return out;
  });
  const rows = ledger.rows.map((row) => {
    const out: Record<string, string> = {};
    for (const column of ledger.columns) out[column.id] = cell(row, column.id);
    for (const [k, v] of Object.entries(row)) if (!(k in out) && typeof v === "string") out[k] = v;
    return out;
  });
  return JSON.stringify({ schema: SCHEMA, columns, rows }, null, 2) + "\n";
}

export function parseLedger(text: string): Ledger {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new Refused(`the ledger is not valid JSON: ${(e as Error).message}`);
  }
  if (!plain(data)) throw new Refused("the ledger must be a JSON object");
  const unknown = Object.keys(data).filter((k) => k !== "schema" && k !== "columns" && k !== "rows");
  if (unknown.length) throw new Refused(`the ledger has ${unknown.join(", ")}, which this version does not read`);
  if (data.schema !== SCHEMA) throw new Refused(`the ledger schema must be ${SCHEMA}`);
  if (!Array.isArray(data.columns) || data.columns.length === 0) throw new Refused("the ledger needs a list of columns");
  if (!Array.isArray(data.rows)) throw new Refused("the ledger needs a list of rows");

  const columns: Column[] = [];
  const seen = new Set<string>();
  for (const entry of data.columns) {
    if (!plain(entry)) throw new Refused("a column must be an object");
    const id = entry.id;
    const owner = entry.owner;
    if (typeof id !== "string" || !ID.test(id)) throw new Refused(`a column id must match ${ID}`);
    if (RESERVED.has(id)) throw new Refused(`the column ${show(id)} is a reserved name`);
    if (seen.has(id)) throw new Refused(`the column ${id} is repeated`);
    seen.add(id);
    if (owner !== "file" && owner !== "sheet") throw new Refused(`the column ${id} must be owned by file or sheet`);
    if (entry.key !== undefined && entry.key !== true) throw new Refused(`the column ${id} marks key only with true`);
    const column: Column = { id, owner, ...(entry.key === true ? { key: true } : {}) };
    for (const [k, v] of Object.entries(entry)) if (!(k in column)) (column as unknown as Record<string, unknown>)[k] = v;
    columns.push(column);
  }
  const keys = columns.filter((c) => c.key);
  if (keys.length !== 1 || keys[0]!.id !== KEY || keys[0]!.owner !== "file")
    throw new Refused(`${KEY} is the only key, and the file owns it`);
  const verdict = columns.find((c) => c.id === "verdict");
  if (verdict && verdict.owner !== "sheet") throw new Refused("verdict is written by the sheet");
  const status = columns.find((c) => c.id === "status");
  if (status && status.owner !== "file") throw new Refused("status is written by the file");

  const rows: Record<string, string>[] = [];
  const ids = new Set<string>();
  for (const entry of data.rows) {
    if (!plain(entry)) throw new Refused("a row must be an object");
    const row: Record<string, string> = {};
    for (const column of columns) {
      const value = entry[column.id];
      if (value === undefined) row[column.id] = "";
      else if (typeof value !== "string") throw new Refused(`${column.id} must be text`);
      else row[column.id] = value;
    }
    for (const [k, v] of Object.entries(entry)) {
      if (seen.has(k)) continue;
      if (RESERVED.has(k)) throw new Refused(`${show(k)} is a reserved key`);
      if (typeof v !== "string") throw new Refused(`${k} must be text`);
      row[k] = v;
    }
    const id = row[KEY] ?? "";
    if (!id) throw new Refused(`a row has no ${KEY}`);
    if (RESERVED.has(id)) throw new Refused(`a row has ${KEY} ${show(id)}, which is a reserved name`);
    if (ids.has(id)) throw new Refused(`two rows have ${KEY} ${show(id)}`);
    ids.add(id);
    if (status && row.status !== "" && !STATUSES.has(row.status ?? ""))
      throw new Refused(`status ${show(row.status ?? "")} is not not_checked, current, stale, or retired`);
    if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(Object.values(row).join("")))
      throw new Refused("a cell has a character XML cannot hold");
    rows.push(row);
  }
  return { schema: SCHEMA, columns, rows };
}
