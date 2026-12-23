import { describe, expect, test } from "bun:test";
import { parseLedger } from "../../src/sheet/ledger.ts";
import { COLUMNS } from "./make.ts";

const doc = (columns: unknown[], rows: unknown[]) =>
  JSON.stringify({ schema: "docsync.sheet/1", columns, rows }) + "\n";

describe("ledger reserved names", () => {
  test("reserved names are refused as column ids, extra row keys, and citation_id values", () => {
    for (const name of ["__proto__", "constructor", "prototype"]) {
      const columns = [...COLUMNS.map((column) => ({ ...column })), { id: name, owner: "sheet" }];
      expect(() => parseLedger(doc(columns, [{ citation_id: "c1" }]))).toThrow(/reserved name/);

      expect(() => parseLedger(doc([...COLUMNS.map((column) => ({ ...column }))], [{ citation_id: "c1", [name]: "cell" }]))).toThrow(/reserved key/);

      expect(() => parseLedger(doc([...COLUMNS.map((column) => ({ ...column }))], [{ citation_id: name }]))).toThrow(/reserved name/);
    }
  });
});