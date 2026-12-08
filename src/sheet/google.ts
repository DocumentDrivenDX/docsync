// Google Sheets. The reads and the update use only the fields the fixtures
// record. A reply with any other field is refused, and nothing is written.
import { Refused } from "../markdown.ts";
import { checkTab, columnLetters, columnNumber, gridFromTable, rangeStart, type Edit, type Grid, type Session } from "./grid.ts";
import { callJson, cellTable, exact, type Transport } from "./http.ts";

const BASE = "https://sheets.googleapis.com/v4/spreadsheets";
const ID = /^[A-Za-z0-9_-]{8,128}$/;

const auth = (token: string) => ({ Authorization: `Bearer ${token}`, Accept: "application/json" });

function quoteTab(tab: string): string {
  return `'${tab.replaceAll("'", "''")}'`;
}

interface RangeUpdate {
  range: string;
  values: string[][];
}

function ranges(grid: Grid, edits: Edit[]): RangeUpdate[] {
  let next = grid.rows.reduce((max, row) => Math.max(max, row.number), 1) + 1;
  const out: RangeUpdate[] = [];
  for (const edit of edits) {
    if (edit.op === "set") {
      out.push({
        range: `${quoteTab(grid.tab)}!${columnLetters(columnNumber(grid.headers, edit.column))}${edit.row}`,
        values: [[edit.value]],
      });
    } else {
      const row = next++;
      const cells = Object.entries(edit.values)
        .map(([column, value]) => ({ column: columnNumber(grid.headers, column), value }))
        .sort((a, b) => a.column - b.column);
      for (const cell of cells) {
        out.push({ range: `${quoteTab(grid.tab)}!${columnLetters(cell.column)}${row}`, values: [[cell.value]] });
      }
    }
  }
  return out;
}

function readUpdate(data: unknown, count: number): void {
  const root = exact(data, [
    "spreadsheetId", "totalUpdatedRows", "totalUpdatedColumns", "totalUpdatedCells", "totalUpdatedSheets", "responses",
  ], [], "the update");
  if (typeof root.spreadsheetId !== "string") throw new Refused("the update is not the shape this version reads");
  for (const key of ["totalUpdatedRows", "totalUpdatedColumns", "totalUpdatedCells", "totalUpdatedSheets"])
    if (typeof root[key] !== "number") throw new Refused("the update is not the shape this version reads");
  if (!Array.isArray(root.responses) || root.responses.length !== count)
    throw new Refused("the update is not the shape this version reads");
  for (const item of root.responses) {
    const row = exact(item, ["spreadsheetId", "updatedRange", "updatedRows", "updatedColumns", "updatedCells"], [], "an updated range");
    if (typeof row.spreadsheetId !== "string" || typeof row.updatedRange !== "string")
      throw new Refused("an updated range is not the shape this version reads");
    if (typeof row.updatedRows !== "number" || typeof row.updatedColumns !== "number" || typeof row.updatedCells !== "number")
      throw new Refused("an updated range is not the shape this version reads");
  }
}

export function googleSession(id: string, transport: Transport, token: string): Session {
  if (!ID.test(id)) throw new Refused("the spreadsheet id is not one this command will request");
  const headers = auth(token);
  return {
    notes: ["the Google Sheet is a hosted copy; anyone it is shared with can read it"],
    tabs() {
      const data = callJson(transport, {
        method: "GET", url: `${BASE}/${encodeURIComponent(id)}?fields=sheets.properties.title`, headers,
      });
      const root = exact(data, ["sheets"], [], "the spreadsheet");
      if (!Array.isArray(root.sheets) || root.sheets.length === 0)
        throw new Refused("the spreadsheet has no worksheets");
      return root.sheets.map((sheet) => {
        const item = exact(sheet, ["properties"], [], "a worksheet");
        const props = exact(item.properties, ["title"], [], "a worksheet");
        if (typeof props.title !== "string" || !props.title) throw new Refused("a worksheet has no title");
        checkTab(props.title);
        return props.title;
      });
    },
    read(tab) {
      checkTab(tab);
      const data = callJson(transport, {
        method: "GET",
        url: `${BASE}/${encodeURIComponent(id)}/values/${encodeURIComponent(tab)}?majorDimension=ROWS&valueRenderOption=FORMULA`,
        headers,
      });
      const root = exact(data, ["range", "majorDimension"], ["values"], "the sheet");
      if (root.majorDimension !== "ROWS" || typeof root.range !== "string")
        throw new Refused("the sheet is not the shape this version reads");
      const start = rangeStart(root.range);
      const raw = root.values === undefined ? [] : cellTable(root.values, "the sheet");
      const formulas = raw.map((row) => row.map((cell) => (typeof cell === "string" && cell.startsWith("=") ? cell : "")));
      return gridFromTable(tab, start.col, start.row, raw, formulas);
    },
    write(grid, edits) {
      const data = ranges(grid, edits);
      if (!data.length) return;
      let sent = false;
      for (let i = 0; i < data.length; i += 500) {
        const chunk = data.slice(i, i + 500);
        const body = JSON.stringify({ valueInputOption: "RAW", data: chunk });
        try {
          const reply = callJson(transport, {
            method: "POST", url: `${BASE}/${encodeURIComponent(id)}/values:batchUpdate`,
            headers: { ...headers, "Content-Type": "application/json" }, body,
          });
          readUpdate(reply, chunk.length);
          sent = true;
        } catch (e) {
          if (!sent) throw e;
          throw new Refused(`${(e as Error).message} An earlier batch was sent; the ledger was not changed. Look at the sheet before running this again.`);
        }
      }
    },
  };
}
