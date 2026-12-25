// Small .xlsx files for tests. Cells are OOXML, written with the same ZIP writer
// the Word side uses. No spreadsheet library.
import { newEntry, writeZip } from "../../src/docx/zip.ts";
import { escapeXml } from "../../src/docx/xml.ts";
import { columnLetters } from "../../src/sheet/grid.ts";

const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL = "http://schemas.openxmlformats.org/package/2006/relationships";
const OFFICE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

export type Cell =
  | string
  | null
  | { text?: string; formula?: string; style?: string; bool?: boolean; inline?: boolean; rich?: string[] };

export interface SheetSpec {
  name: string;
  rows: Cell[][];
  /** XML inserted after sheetData, so a patch has to leave it standing. */
  tail?: string;
}

export interface WorkbookOptions {
  /** Relationship targets start with /xl/… instead of a relative path. */
  absolute?: boolean;
  strict?: boolean;
  macros?: boolean;
}

const textOf = (cell: Exclude<Cell, null>): string =>
  typeof cell === "string" ? cell : cell.rich ? cell.rich.join("") : cell.text ?? "";

const isShared = (cell: Cell): cell is string | { text?: string; style?: string } => {
  if (cell === null) return false;
  if (typeof cell === "string") return true;
  return !cell.formula && !cell.bool && !cell.inline && !cell.rich;
};

export function workbook(sheets: SheetSpec[], options: WorkbookOptions = {}): Buffer {
  const shared: string[] = [];
  const intern = (value: string) => {
    let at = shared.indexOf(value);
    if (at < 0) {
      shared.push(value);
      at = shared.length - 1;
    }
    return at;
  };
  const rich: string[][] = [];
  for (const sheet of sheets) {
    for (const row of sheet.rows) {
      for (const cell of row) {
        if (typeof cell !== "string" && cell?.rich) {
          const key = JSON.stringify(cell.rich);
          if (!rich.some((item) => JSON.stringify(item) === key)) rich.push(cell.rich);
        } else if (isShared(cell)) intern(textOf(cell));
      }
    }
  }
  const richIndex = (parts: string[]) => shared.length + rich.findIndex((item) => JSON.stringify(item) === JSON.stringify(parts));
  const sheetXml = sheets.map((sheet) => {
    const width = Math.max(...sheet.rows.map((row) => row.length), 1);
    const rows = sheet.rows.map((row, r) => {
      const cells = row.map((cell, c) => {
        if (cell === null) return "";
        const ref = `${columnLetters(c + 1)}${r + 1}`;
        const style = typeof cell === "object" && cell.style ? ` s="${cell.style}"` : "";
        if (typeof cell !== "string" && cell.rich)
          return `<c r="${ref}" t="s"${style}><v>${richIndex(cell.rich)}</v></c>`;
        if (typeof cell !== "string" && cell.formula)
          return `<c r="${ref}"${style}><f>${escapeXml(cell.formula)}</f><v>${escapeXml(cell.text ?? "")}</v></c>`;
        if (typeof cell !== "string" && cell.bool)
          return `<c r="${ref}" t="b"${style}><v>${cell.text === "1" || cell.text === "TRUE" ? "1" : "0"}</v></c>`;
        if (typeof cell !== "string" && cell.inline) {
          const value = cell.text ?? "";
          const space = /^[\s]|[\s]$|\n/.test(value) ? ` xml:space="preserve"` : "";
          return `<c r="${ref}" t="inlineStr"${style}><is><t${space}>${escapeXml(value)}</t></is></c>`;
        }
        return `<c r="${ref}" t="s"${style}><v>${intern(textOf(cell))}</v></c>`;
      }).join("");
      return `<row r="${r + 1}">${cells}</row>`;
    }).join("");
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="${options.strict ? "http://purl.oclc.org/ooxml/spreadsheetml/main" : MAIN}" xmlns:r="${OFFICE}">
  <dimension ref="A1:${columnLetters(width)}${Math.max(sheet.rows.length, 1)}"/>
  <sheetData>${rows}</sheetData>
  ${sheet.tail ?? ""}
</worksheet>`;
  });
  const ns = options.strict ? "http://purl.oclc.org/ooxml/spreadsheetml/main" : MAIN;
  const target = (path: string) => (options.absolute ? `/${path}` : path.replace(/^xl\//, ""));
  const sheetRels = sheets.map((_, i) =>
    `<Relationship Id="rId${i + 1}" Type="${OFFICE}/worksheet" Target="${target(`xl/worksheets/sheet${i + 1}.xml`)}"/>`,
  ).join("");
  const strings = [
    ...shared.map((value) => {
      const space = /^[\s]|[\s]$|\n/.test(value) ? ` xml:space="preserve"` : "";
      return `<si><t${space}>${escapeXml(value)}</t></si>`;
    }),
    ...rich.map((parts) => `<si>${parts.map((part) => `<r><t>${escapeXml(part)}</t></r>`).join("")}</si>`),
  ];
  const parts: Record<string, string> = {
    "[Content_Types].xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml${options.macros ? ".macroEnabled" : ""}"/>
  <Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`,
    "_rels/.rels": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${OFFICE}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    "xl/workbook.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="${ns}" xmlns:r="${OFFICE}"><sheets>${sheets.map((sheet, i) =>
      `<sheet name="${escapeXml(sheet.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`,
    ).join("")}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${REL}">${sheetRels}<Relationship Id="rId${sheets.length + 1}" Type="${OFFICE}/sharedStrings" Target="${target("xl/sharedStrings.xml")}"/><Relationship Id="rId${sheets.length + 2}" Type="${OFFICE}/styles" Target="styles.xml"/></Relationships>`,
    "xl/sharedStrings.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="${MAIN}" count="${strings.length}" uniqueCount="${strings.length}">${strings.join("")}</sst>`,
    "xl/styles.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="${MAIN}"><fonts count="1"><font/></fonts><cellXfs count="5"><xf/><xf/><xf/><xf/><xf numFmtId="0"/></cellXfs></styleSheet>`,
    "xl/comments1.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<comments xmlns="${MAIN}"><authors><author>reviewer-1</author></authors><commentList><comment ref="H2" authorId="0"><text><t>leave this comment</t></text></comment></commentList></comments>`,
  };
  sheets.forEach((_, i) => {
    parts[`xl/worksheets/sheet${i + 1}.xml`] = sheetXml[i]!;
  });
  if (options.macros) parts["xl/vbaProject.bin"] = "not really a macro";
  return writeZip(Object.entries(parts).map(([name, text]) => newEntry(name, text)));
}

/** A ledger column set small enough for tests and shaped like the citation ledger. */
export const COLUMNS = [
  { id: "citation_id", owner: "file", key: true },
  { id: "chapter", owner: "file" },
  { id: "status", owner: "file" },
  { id: "verdict", owner: "sheet" },
  { id: "fix", owner: "sheet" },
  { id: "reviewer", owner: "sheet" },
  { id: "note", owner: "sheet" },
] as const;

export interface RowInput {
  citation_id: string;
  chapter?: string;
  status?: string;
  verdict?: string;
  fix?: string;
  reviewer?: string;
  note?: string;
  /** An extra string kept on the row and never named by a column. */
  label?: string;
}

export function ledger(rows: RowInput[]): string {
  const columns = COLUMNS.map((column) => {
    const out: Record<string, unknown> = { id: column.id, owner: column.owner };
    if ("key" in column && column.key) out.key = true;
    if (column.id === "verdict") out.label = "Verdict";
    return out;
  });
  const body = rows.map((row) => {
    const out: Record<string, string> = {};
    for (const column of COLUMNS) out[column.id] = row[column.id] ?? "";
    if (row.label) out.label = row.label;
    return out;
  });
  return JSON.stringify({ schema: "docsync.sheet/1", columns, rows: body }, null, 2) + "\n";
}

/** Header row plus data rows. `scratch` is a column the ledger does not name. */
export function sheetRows(rows: RowInput[], scratch = "keep-me"): Cell[][] {
  const header = [...COLUMNS.map((column) => column.id), "scratch"];
  const body = rows.map((row) => [...COLUMNS.map((column) => (row[column.id] ?? "") as string), scratch]);
  return [header, ...body];
}
