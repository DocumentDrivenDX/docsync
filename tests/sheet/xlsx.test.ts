import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readZip, replaceParts, writeZip } from "../../src/docx/zip.ts";
import { copies, openMarks, readWorkbook } from "../../src/sheet/files.ts";
import { checkTab, gridFromTable } from "../../src/sheet/grid.ts";
import { listTabs, patchXlsx, readXlsx, worksheetXml } from "../../src/sheet/xlsx.ts";
import { workbook, type Cell } from "./make.ts";

const packed = (bytes: Uint8Array, name: string) => readZip(bytes).find((entry) => entry.name === name)?.packed;

const cite = (chapter: string, extra: Cell[] = []): Cell[][] => [
  ["citation_id", "chapter", "status", "verdict", "fix", "reviewer", "note", "scratch"],
  ["c1", chapter, "not_checked", "", "", { text: "reviewer-1", style: "4" }, { rich: ["see", " note"] }, "keep-me", ...extra],
];

describe("xlsx", () => {
  test("a patch changes one cell and leaves the rest of the package", () => {
    const bytes = workbook([
      {
        name: "Citations",
        rows: [
          ["citation_id", "chapter", "status", "verdict"],
          ["c1", null, "not_checked", { formula: "1+1", text: "2" }],
        ],
        tail: "<!-- keep-comment --><legacyDrawing r:id=\"rId9\"/>",
      },
      { name: "Notes", rows: [["leave this tab"]] },
    ]);
    const next = patchXlsx(bytes, "Citations", [{ op: "set", row: 2, column: "chapter", value: "4" }]);
    const grid = readXlsx(next, "Citations");
    expect(grid.rows[0]?.cells).toMatchObject({ citation_id: "c1", chapter: "4", status: "not_checked", verdict: "2" });
    expect(grid.rows[0]?.formulas).toEqual(["verdict"]);
    expect(listTabs(next)).toEqual(["Citations", "Notes"]);
    const xml = worksheetXml(next, "Citations");
    expect(xml).toContain("<!-- keep-comment -->");
    expect(xml).toContain("<legacyDrawing r:id=\"rId9\"/>");
    expect(xml).toContain("<f>1+1</f>");
    expect(xml).toContain('t="inlineStr"');
    expect(xml.indexOf('r="A2"')).toBeLessThan(xml.indexOf('r="B2"'));
    expect(xml.indexOf('r="B2"')).toBeLessThan(xml.indexOf('r="C2"'));
    for (const name of ["xl/sharedStrings.xml", "xl/styles.xml", "xl/comments1.xml", "xl/worksheets/sheet2.xml", "xl/workbook.xml"])
      expect(Buffer.from(packed(next, name)!).equals(Buffer.from(packed(bytes, name)!))).toBe(true);
    expect(worksheetXml(next, "Citations")).toContain('ref="A1:D2"');
  });

  test("a formula is not overwritten, and a boolean reads as text", () => {
    const bytes = workbook([{
      name: "Citations",
      rows: [
        ["citation_id", "chapter"],
        ["c1", { formula: "1+1", text: "2", style: "4" }],
        ["c2", { bool: true, text: "1" }],
      ],
    }]);
    expect(readXlsx(bytes, "Citations").rows[1]?.cells.chapter).toBe("TRUE");
    expect(() => patchXlsx(bytes, "Citations", [{ op: "set", row: 2, column: "chapter", value: "9" }])).toThrow(/formula/);
    expect(readXlsx(bytes, "Citations").rows[0]?.cells.chapter).toBe("2");
  });

  test("appending a row does not shrink a dimension that reaches past the header", () => {
    const bytes = workbook([{ name: "Citations", rows: cite("1") }]);
    const widen = (quote: "\"" | "'") => {
      const xml = worksheetXml(bytes, "Citations").replace('ref="A1:H2"', `ref=${quote}A1:J2${quote}`);
      return writeZip(replaceParts(readZip(bytes), new Map([["xl/worksheets/sheet1.xml", xml]])));
    };
    const append = { op: "append" as const, values: { citation_id: "c2", chapter: "3", status: "current", verdict: "", fix: "", reviewer: "", note: "" } };
    expect(worksheetXml(patchXlsx(widen("\""), "Citations", [append]), "Citations")).toContain('ref="A1:J3"');
    expect(worksheetXml(patchXlsx(widen("'"), "Citations", [append]), "Citations")).toContain("ref='A1:J3'");
  });

  test("a column past XFD, or a sheet wider than this version reads, is refused", () => {
    const bytes = workbook([{ name: "Citations", rows: [["citation_id"], ["c1"]] }]);
    const withHeaderCell = (ref: string) => {
      const xml = worksheetXml(bytes, "Citations").replace(
        "</row>",
        `<c r="${ref}" t="inlineStr"><is><t>x</t></is></c></row>`,
      );
      return writeZip(replaceParts(readZip(bytes), new Map([["xl/worksheets/sheet1.xml", xml]])));
    };
    expect(() => readXlsx(withHeaderCell("AAAA1"), "Citations")).toThrow(/past XFD/);
    expect(() => readXlsx(withHeaderCell("XFE1"), "Citations")).toThrow(/past XFD/);
    expect(() => readXlsx(withHeaderCell("AAA1"), "Citations")).toThrow(/more columns/);
  });

  test("an appended row keeps an extra column and expands the dimension", () => {
    const bytes = workbook([{
      name: "Citations",
      rows: cite("1"),
    }]);
    const next = patchXlsx(bytes, "Citations", [{
      op: "append",
      values: { citation_id: "c2", chapter: "3", status: "current", verdict: "supported", fix: "", reviewer: "reviewer-2", note: "" },
    }]);
    const grid = readXlsx(next, "Citations");
    expect(grid.rows.map((row) => row.cells.citation_id)).toEqual(["c1", "c2"]);
    expect(grid.rows[0]?.cells.scratch).toBe("keep-me");
    expect(grid.rows[0]?.cells.note).toBe("see note");
    expect(grid.rows[0]?.cells.reviewer).toBe("reviewer-1");
    expect(worksheetXml(next, "Citations")).toContain('s="4"');
    expect(worksheetXml(next, "Citations")).toContain('ref="A1:H3"');
    expect(worksheetXml(bytes, "Citations")).toContain('ref="A1:H2"');
  });

  test("a worksheet whose rows are not in order still has a header", () => {
    const bytes = workbook([{ name: "Citations", rows: cite("1") }]);
    const xml = worksheetXml(bytes, "Citations").replace("<row r=\"2\">", "<row r=\"2\"><!-- moved -->").replace(
      /<sheetData>([\s\S]*)<\/sheetData>/,
      (_all, inner: string) => {
        const rows = [...inner.matchAll(/<row r="\d+">[\s\S]*?<\/row>/g)].map((match) => match[0]);
        return `<sheetData>${rows.reverse().join("")}</sheetData>`;
      },
    );
    const next = writeZip(replaceParts(readZip(bytes), new Map([["xl/worksheets/sheet1.xml", xml]])));
    expect(readXlsx(next, "Citations").rows[0]?.cells).toMatchObject({ citation_id: "c1", chapter: "1", note: "see note" });
  });

  test("package-absolute relationships resolve, and strict OOXML and macros are refused", () => {
    const rows: Cell[][] = [["citation_id"], ["c1"]];
    expect(readXlsx(workbook([{ name: "Citations", rows }], { absolute: true }), "Citations").rows[0]?.cells.citation_id).toBe("c1");
    expect(() => readXlsx(workbook([{ name: "Citations", rows }], { strict: true }), "Citations")).toThrow(/Strict Open XML/);
    expect(() => readXlsx(workbook([{ name: "Citations", rows }], { macros: true }), "Citations")).toThrow(/macros/);
  });

  test("a damaged workbook is refused and nothing is returned to write", () => {
    expect(() => readXlsx(Buffer.from("not a zip"), "Citations")).toThrow(/damaged or not a workbook/);
    expect(() => patchXlsx(Buffer.from("not a zip"), "Citations", [{ op: "set", row: 2, column: "chapter", value: "9" }])).toThrow(/damaged or not a workbook/);
    const bytes = workbook([{ name: "Citations", rows: [["citation_id"], ["c1"], ["c1"]] }]);
    expect(readXlsx(bytes, "Citations").rows).toHaveLength(2);
  });

  test("a used range that does not start at A1, or is past the row limit, is refused", () => {
    expect(() => gridFromTable("Citations", 2, 1, [["citation_id"]], [[""]])).toThrow(/A1/);
    const wide = [Array.from({ length: 703 }, () => "x")];
    expect(() => gridFromTable("Citations", 1, 1, wide, [[]])).toThrow(/more columns/);
    const tall = [["citation_id"], ...Array.from({ length: 5000 }, () => ["c"])];
    expect(() => gridFromTable("Citations", 1, 1, tall, tall)).toThrow(/5000/);
  });

  test("the local file is read where it sits, and copies and owner files are only named", () => {
    const dir = mkdtempSync(join(tmpdir(), "docsync-xlsx-"));
    const path = join(dir, "Citations ledger.xlsx");
    expect(() => readWorkbook(path)).toThrow(/no file/);
    writeFileSync(join(dir, ".Citations ledger.xlsx.icloud"), "");
    expect(() => readWorkbook(path)).toThrow(/iCloud/);
    writeFileSync(join(dir, "Book.xlsm"), "x");
    expect(() => readWorkbook(join(dir, "Book.xlsm"))).toThrow(/macro workbook/);
    writeFileSync(path, workbook([{ name: "Citations", rows: [["citation_id"], ["c1"]] }]));
    writeFileSync(join(dir, "~$Citations ledger.xlsx"), "x");
    writeFileSync(join(dir, "Citations ledger-LAPTOP.xlsx"), "x");
    writeFileSync(join(dir, "Other.xlsx"), "x");
    expect(openMarks(path)).toEqual(["~$Citations ledger.xlsx"]);
    expect(copies(path)).toEqual(["Citations ledger-LAPTOP.xlsx"]);
    const book = readWorkbook(path);
    expect(book.notes.join("\n")).toContain("appears to be open");
    expect(book.notes.join("\n")).toContain("Citations ledger-LAPTOP.xlsx");
    expect(book.notes.join("\n")).not.toContain("Other.xlsx");
  });
});

test("a worksheet name with a character the sheet services refuse, or none, or too long for its backend, is refused", () => {
  for (const bad of ["a'b", "a[b", "a:b", "a/b", "a\\b", "a?b", "a*b", "", " a", "x".repeat(101)])
    expect(() => checkTab(bad, "google")).toThrow("a worksheet name is up to 100 characters");
  for (const good of ["Citations", "Sheet 2", "x".repeat(31), "x".repeat(100)]) expect(() => checkTab(good, "google")).not.toThrow();
  for (const backend of ["xlsx", "o365"] as const) {
    for (const bad of ["a:b", "", "x".repeat(32), "x".repeat(100)])
      expect(() => checkTab(bad, backend)).toThrow("a worksheet name is up to 31 characters");
    for (const good of ["Citations", "x".repeat(31)]) expect(() => checkTab(good, backend)).not.toThrow();
  }
});
