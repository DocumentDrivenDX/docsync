// Reserved names must not become ledger keys: assigning them to a plain object
// hits Object.prototype instead of storing the cell or snapshot row.
import { describe, expect, test } from "bun:test";
import { parseLedger } from "../../src/sheet/ledger.ts";
import { COLUMNS } from "./make.ts";

const doc = (columns: unknown[], rows: unknown[]) =>
  JSON.stringify({ schema: "docsync.sheet/1", columns, rows }) + "\n";

describe("ledger reserved names", () => {
  test("reserved names are refused as column ids, extra row keys, and citation_id values", () => {
    for (const name of ["__proto__", "constructor", "prototype"]) {
      // A sheet-owned column named like a reserved name parsed fine before the fix;
      // its cells were then dropped on every assignment.
      const columns = [...COLUMNS.map((column) => ({ ...column })), { id: name, owner: "sheet" }];
      expect(() => parseLedger(doc(columns, [{ citation_id: "c1" }]))).toThrow(/reserved name/);

      // An extra row key named like a reserved name was silently discarded by row[k] = v.
      expect(() => parseLedger(doc([...COLUMNS.map((column) => ({ ...column }))], [{ citation_id: "c1", [name]: "cell" }]))).toThrow(/reserved key/);

      // A citation_id value used as a snapshot table key replaced that table's prototype.
      expect(() => parseLedger(doc([...COLUMNS.map((column) => ({ ...column }))], [{ citation_id: name }]))).toThrow(/reserved name/);
    }
  });
});