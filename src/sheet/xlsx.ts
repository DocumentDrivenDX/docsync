// Read and patch an .xlsx workbook as OOXML: a ZIP of XML parts. Cells this
// command changes become inline strings. Every other part is copied through,
// compressed bytes and all, so comments, styles, formulas and other tabs stay.
import { Refused } from "../markdown.ts";
import { escapeXml, parsePart, splice, textOf, type Node, type Splice } from "../docx/xml.ts";
import { entryText, readZip, replaceParts, writeZip, type Entry } from "../docx/zip.ts";
import { XmlError } from "../xml.ts";
import { columnLetters, columnNumber, type Edit, type Grid, type GridRow } from "./grid.ts";

const NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const STRICT = "purl.oclc.org/ooxml";

const local = (name: string) => (name.includes(":") ? name.slice(name.lastIndexOf(":") + 1) : name);
const elements = (node: Node | undefined, name: string): Node[] =>
  node ? node.children.filter((child): child is Node => typeof child !== "string" && local(child.name) === name) : [];

function damaged(why: string): never {
  throw new Refused(`the workbook is damaged or not a workbook this version can read: ${why}`);
}

function entriesOf(bytes: Uint8Array): Entry[] {
  try {
    return readZip(bytes);
  } catch (e) {
    if (e instanceof Refused)
      damaged(e.message.replace(/^the Word file is damaged, partly written or not supported: /, ""));
    throw e;
  }
}

function parsed(entries: Entry[], name: string): { text: string; root: Node } | undefined {
  const text = entryText(entries, name);
  if (text === undefined) return undefined;
  try {
    return { text, root: parsePart(text) };
  } catch (e) {
    if (e instanceof XmlError) damaged(`${name} is not well-formed XML`);
    throw e;
  }
}

function attr(node: Node, name: string): string | undefined {
  if (node.attrs[name] !== undefined) return node.attrs[name];
  const found = Object.entries(node.attrs).find(([key]) => key.endsWith(`:${name}`));
  return found?.[1];
}

interface WorkbookMap {
  entries: Entry[];
  sheets: { name: string; path: string }[];
  shared: string[];
}

function resolveTarget(base: string, target: string): string {
  if (target.includes("\\") || target.split("/").includes(".."))
    damaged(`a relationship target ${target} is not inside the workbook`);
  if (target.startsWith("/")) {
    const path = target.replace(/^\/+/, "");
    if (!path || path.split("/").includes("..")) damaged(`a relationship target ${target} is not inside the workbook`);
    return path;
  }
  const parts = base.split("/");
  parts.pop();
  for (const part of target.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== "." && part !== "") parts.push(part);
  }
  const path = parts.join("/");
  if (!path || path.split("/").includes("..")) damaged(`a relationship target ${target} is not inside the workbook`);
  return path;
}

function sharedText(item: Node): string {
  let out = "";
  for (const text of elements(item, "t")) out += textOf(text);
  for (const run of elements(item, "r")) for (const text of elements(run, "t")) out += textOf(text);
  return out;
}

function load(bytes: Uint8Array): WorkbookMap {
  const entries = entriesOf(bytes);
  if (entries.some((entry) => /vbaProject\.bin$/i.test(entry.name)))
    throw new Refused("the workbook holds macros, which docsync does not open");
  const types = entryText(entries, "[Content_Types].xml");
  if (types === undefined) damaged("it has no [Content_Types].xml");
  if (/macroEnabled|vbaProject/i.test(types)) throw new Refused("the workbook holds macros, which docsync does not open");
  const book = parsed(entries, "xl/workbook.xml");
  if (!book) damaged("it has no xl/workbook.xml");
  if ((book.root.attrs.xmlns ?? "").includes(STRICT))
    throw new Refused("the workbook uses Strict Open XML, which this version does not read");
  const rels = parsed(entries, "xl/_rels/workbook.xml.rels");
  if (!rels) damaged("it has no xl/_rels/workbook.xml.rels");
  const targets = new Map<string, string>();
  for (const rel of elements(rels.root, "Relationship")) {
    const id = rel.attrs.Id;
    const target = rel.attrs.Target;
    if (!id || !target) damaged("a workbook relationship has no target");
    targets.set(id, target);
  }
  const sheets = elements(elements(book.root, "sheets")[0], "sheet").map((sheet) => {
    const name = sheet.attrs.name;
    const id = attr(sheet, "id");
    if (!name || !id) damaged("a worksheet has no name");
    const target = targets.get(id);
    if (!target) damaged(`the worksheet ${name} has no file`);
    return { name, path: resolveTarget("xl/workbook.xml", target) };
  });
  if (!sheets.length) damaged("it has no worksheets");
  if (new Set(sheets.map((sheet) => sheet.name)).size !== sheets.length) damaged("two worksheets have one name");
  let shared: string[] = [];
  const sharedTarget = [...elements(rels.root, "Relationship")].find((rel) => (rel.attrs.Type ?? "").endsWith("/sharedStrings"));
  if (sharedTarget?.attrs.Target) {
    const table = parsed(entries, resolveTarget("xl/workbook.xml", sharedTarget.attrs.Target));
    if (!table) damaged("the shared strings table is missing");
    shared = elements(table.root, "si").map(sharedText);
  }
  return { entries, sheets, shared };
}

function cellValue(cell: Node, shared: string[]): { text: string; formula: boolean } {
  const formula = elements(cell, "f").length > 0;
  const type = cell.attrs.t ?? "n";
  if (type === "inlineStr") {
    const inline = elements(cell, "is")[0];
    return { text: inline ? sharedText(inline) : "", formula };
  }
  const value = elements(cell, "v")[0];
  const raw = value ? textOf(value) : "";
  if (type === "s") {
    if (!/^(0|[1-9][0-9]*)$/.test(raw)) damaged("a shared string index is not a number");
    const index = Number(raw);
    if (index >= shared.length) damaged("a shared string index is past the table");
    return { text: shared[index] ?? "", formula };
  }
  if (type === "b") return { text: raw === "1" ? "TRUE" : raw === "0" ? "FALSE" : raw, formula };
  if (type === "n" || type === "str" || type === "d" || type === "e") return { text: raw, formula };
  throw new Refused(`a cell is type ${type}, which this version does not read`);
}

const MAX_COLUMN = 16_384;

function columnNumberOf(letters: string): number {
  if (letters.length > 3) damaged(`column ${letters} is past XFD`);
  let col = 0;
  for (const ch of letters) col = col * 26 + (ch.charCodeAt(0) - 64);
  if (col < 1 || col > MAX_COLUMN) damaged(`column ${letters} is past XFD`);
  return col;
}

function columnIndex(ref: string): { col: number; row: number } {
  const match = /^([A-Z]+)([1-9][0-9]*)$/.exec(ref);
  if (!match) damaged(`a cell reference ${ref} is not a column and a row`);
  return { col: columnNumberOf(match[1]!), row: Number(match[2]) };
}

function readSheet(book: WorkbookMap, tab: string): { grid: Grid; xml: string; path: string } {
  const sheet = book.sheets.find((item) => item.name === tab) ?? (() => {
    throw new Refused(`the workbook has no worksheet ${tab}; it has ${book.sheets.map((item) => item.name).join(", ")}`);
  })();
  const part = parsed(book.entries, sheet.path);
  if (!part) damaged(`the worksheet ${tab} has no file`);
  if ((part.root.attrs.xmlns ?? "").includes(STRICT))
    throw new Refused("the workbook uses Strict Open XML, which this version does not read");
  const data = elements(part.root, "sheetData");
  if (data.length !== 1) damaged("the worksheet has no single sheetData");
  const seenRows = new Set<number>();
  const rows = elements(data[0], "row");
  if (rows.length > 5_000) throw new Refused("the sheet has more than 5000 rows, which this version does not read");
  const readRow = (row: Node) => {
    const number = Number(row.attrs.r);
    if (!/^[1-9][0-9]*$/.test(row.attrs.r ?? "") || seenRows.has(number)) damaged("a row has no unique number");
    seenRows.add(number);
    const seenCells = new Set<string>();
    const values = new Map<number, { text: string; formula: boolean }>();
    for (const cell of elements(row, "c")) {
      const ref = cell.attrs.r;
      if (!ref || seenCells.has(ref)) damaged("a row repeats a cell");
      seenCells.add(ref);
      const at = columnIndex(ref);
      if (at.row !== number) damaged(`${ref} is not on row ${number}`);
      values.set(at.col, cellValue(cell, book.shared));
    }
    return { number, values };
  };
  const decoded = rows.map(readRow);
  const headerRow = decoded.find((row) => row.number === 1);
  if (!headerRow) throw new Refused("the sheet has no header row");
  const header: string[] = [];
  for (const [col, value] of headerRow.values) {
    if (value.formula) throw new Refused(`the header in column ${columnLetters(col)} is a formula`);
    header[col - 1] = value.text.trim();
  }
  if (header.length > 702) throw new Refused("the sheet has more columns than this version reads");
  for (let i = 0; i < header.length; i++) if (header[i] === undefined) header[i] = "";
  const names = header.filter(Boolean);
  if (new Set(names).size !== names.length) throw new Refused("the sheet repeats a column name");
  const body: GridRow[] = [];
  for (const row of decoded) {
    if (row.number === 1) continue;
    const cells: Record<string, string> = {};
    const formulas: string[] = [];
    for (const [col, value] of row.values) {
      const id = header[col - 1];
      if (!id) continue;
      cells[id] = value.text;
      if (value.formula) formulas.push(id);
    }
    body.push({ number: row.number, cells, formulas });
  }
  return { grid: { tab, headers: header, rows: body }, xml: part.text, path: sheet.path };
}

const preserveSpace = (value: string) => (/^[\s]|[\s]$|\n/.test(value) ? ` xml:space="preserve"` : "");

function cellXml(ref: string, existing: Node | undefined, value: string): string {
  const attrs = [`r="${ref}"`, `t="inlineStr"`];
  if (existing?.attrs.s !== undefined) attrs.push(`s="${escapeXml(existing.attrs.s)}"`);
  if (existing) {
    for (const [key, attrValue] of Object.entries(existing.attrs)) {
      if (key === "r" || key === "t" || key === "s") continue;
      attrs.push(`${key}="${escapeXml(attrValue)}"`);
    }
  }
  return `<c ${attrs.join(" ")}><is><t${preserveSpace(value)}>${escapeXml(value)}</t></is></c>`;
}

function selfClosing(node: Node): boolean {
  return node.inner === node.end;
}

function patchXml(xml: string, headers: string[], edits: Edit[]): string {
  let root: Node;
  try {
    root = parsePart(xml);
  } catch (e) {
    if (e instanceof XmlError) damaged("the worksheet is not well-formed XML");
    throw e;
  }
  const data = elements(root, "sheetData");
  if (data.length !== 1) damaged("the worksheet has no single sheetData");
  const sheetData = data[0]!;
  const rows = elements(sheetData, "row");
  const splices: Splice[] = [];
  const sets = edits.filter((edit): edit is Extract<Edit, { op: "set" }> => edit.op === "set");
  const appends = edits.filter((edit): edit is Extract<Edit, { op: "append" }> => edit.op === "append");
  const byRow = new Map<number, Extract<Edit, { op: "set" }>[]>();
  for (const edit of sets) {
    const list = byRow.get(edit.row) ?? [];
    list.push(edit);
    byRow.set(edit.row, list);
  }
  for (const [number, rowEdits] of byRow) {
    const row = rows.find((item) => Number(item.attrs.r) === number);
    if (!row) damaged(`row ${number} is not in the sheet`);
    const cells = elements(row, "c");
    if (selfClosing(row)) {
      const inner = [...rowEdits]
        .sort((a, b) => columnNumber(headers, a.column) - columnNumber(headers, b.column))
        .map((edit) => cellXml(`${columnLetters(columnNumber(headers, edit.column))}${number}`, undefined, edit.value))
        .join("");
      const attrs = Object.entries(row.attrs).map(([key, value]) => `${key}="${escapeXml(value)}"`).join(" ");
      splices.push({ start: row.start, end: row.end, text: `<row ${attrs}>${inner}</row>` });
      continue;
    }
    const inserts: { at: number; text: string; order: number }[] = [];
    for (const edit of rowEdits) {
      const col = columnNumber(headers, edit.column);
      const ref = `${columnLetters(col)}${number}`;
      const cell = cells.find((item) => item.attrs.r === ref);
      if (cell && elements(cell, "f").length)
        throw new Refused(`${ref} holds a formula, so it was not changed and nothing was written`);
      const text = cellXml(ref, cell, edit.value);
      if (cell) splices.push({ start: cell.start, end: cell.end, text });
      else {
        const before = cells.filter((item) => columnIndex(item.attrs.r ?? "").col < col).at(-1);
        inserts.push({ at: before ? before.end : row.inner, text, order: col });
      }
    }
    for (const insert of inserts.sort((a, b) => a.order - b.order)) splices.push({ start: insert.at, end: insert.at, text: insert.text });
  }
  if (appends.length) {
    let next = rows.reduce((max, row) => Math.max(max, Number(row.attrs.r) || 0), 1) + 1;
    const built: string[] = [];
    for (const edit of appends) {
      const cells = Object.entries(edit.values)
        .map(([id, value]) => ({ col: columnNumber(headers, id), value }))
        .sort((a, b) => a.col - b.col)
        .map((item) => cellXml(`${columnLetters(item.col)}${next}`, undefined, item.value))
        .join("");
      built.push(`<row r="${next}">${cells}</row>`);
      next++;
    }
    const text = built.join("");
    if (selfClosing(sheetData)) splices.push({ start: sheetData.start, end: sheetData.end, text: `<sheetData>${text}</sheetData>` });
    else splices.push({ start: sheetData.close, end: sheetData.close, text });
  }
  const dimension = elements(root, "dimension")[0];
  const span = /^([A-Z]+)([1-9][0-9]*):([A-Z]+)([1-9][0-9]*)$/.exec(dimension?.attrs.ref ?? "");
  if (appends.length && dimension && span) {
    const last = rows.reduce((max, row) => Math.max(max, Number(row.attrs.r) || 0), 1) + appends.length;
    const width = Math.max(headers.length, 1);
    const nextRef = `${span[1]}${span[2]}:${columnLetters(Math.max(columnNumberOf(span[3]!), width))}${Math.max(Number(span[4]), last)}`;
    const raw = xml.slice(dimension.start, dimension.end);
    const replaced = raw.replace(/ref=(["'])[^"']*\1/, `ref=$1${nextRef}$1`);
    if (replaced !== raw) splices.push({ start: dimension.start, end: dimension.end, text: replaced });
  }
  try {
    return splice(xml, splices);
  } catch (e) {
    if (e instanceof XmlError) damaged("the worksheet could not be patched");
    throw e;
  }
}

export function listTabs(bytes: Uint8Array): string[] {
  return load(bytes).sheets.map((sheet) => sheet.name);
}

export function readXlsx(bytes: Uint8Array, tab: string): Grid {
  return readSheet(load(bytes), tab).grid;
}

/** A new workbook, still in memory. The caller writes it only after it reads back. */
export function patchXlsx(bytes: Uint8Array, tab: string, edits: Edit[]): Uint8Array {
  if (!edits.length) return Buffer.from(bytes);
  const book = load(bytes);
  const sheet = readSheet(book, tab);
  let xml: string;
  try {
    xml = patchXml(sheet.xml, sheet.grid.headers, edits);
  } catch (e) {
    if (e instanceof Refused) throw e;
    damaged("the worksheet could not be patched");
  }
  const next = writeZip(replaceParts(book.entries, new Map([[sheet.path, xml]])));
  const again = readXlsx(next, tab);
  for (const edit of edits) {
    if (edit.op === "set") {
      const row = again.rows.find((item) => item.number === edit.row);
      if (!row || (row.cells[edit.column] ?? "") !== edit.value || row.formulas.includes(edit.column))
        throw new Refused("the patched workbook did not read back as intended, so nothing was written");
    } else {
      const id = edit.values.citation_id;
      const row = again.rows.find((item) => (item.cells.citation_id ?? "") === id);
      if (!row) throw new Refused("the patched workbook did not read back as intended, so nothing was written");
      for (const [column, value] of Object.entries(edit.values)) {
        if ((row.cells[column] ?? "") !== value) throw new Refused("the patched workbook did not read back as intended, so nothing was written");
      }
    }
  }
  return next;
}

/** The worksheet XML, for tests that check an untouched part of it. */
export function worksheetXml(bytes: Uint8Array, tab: string): string {
  return readSheet(load(bytes), tab).xml;
}
