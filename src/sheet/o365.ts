// Office 365 through Microsoft Graph. The same rule as Google: a reply that is
// not the recorded shape is refused, and the ledger is not written.
import { Refused } from "../markdown.ts";
import { checkTab, columnLetters, columnNumber, gridFromTable, rangeStart, type Edit, type Grid, type Session } from "./grid.ts";
import { afterEarlierBatch, callJson, cellTable, exact, type Transport } from "./http.ts";

const GRAPH = "https://graph.microsoft.com/v1.0";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const plain = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** A drive path, a Graph item URL, or a sharing link. A query or a token is refused. */
export function o365ItemPath(locator: string): string {
  if (/access_token|refresh_token|client_secret/i.test(locator) || /[\u0000-\u001f]/.test(locator))
    throw new Refused("the Office 365 location looks like it carries a token");
  if (locator.startsWith("/")) {
    if (locator.includes("..") || locator.includes("\\") || locator.includes("?"))
      throw new Refused("the drive path is not one this command will request");
    const path = locator.split("/").filter(Boolean).map((part) => encodeURIComponent(part)).join("/");
    if (!path.toLowerCase().endsWith(".xlsx")) throw new Refused("the drive path must name an .xlsx file");
    return `/me/drive/root:/${path}:`;
  }
  if (locator.startsWith("https://graph.microsoft.com/v1.0/")) {
    if (/[?#\s\\]/.test(locator) || locator.includes("..") || /https:\/\/[^/]*@/.test(locator))
      throw new Refused("the Graph item URL must not carry a query, a fragment, a space, a backslash, or a user name");
    const path = locator.slice(GRAPH.length).replace(/\/$/, "");
    const part = "items/[^/]+|root:/[^/].*:";
    if (!new RegExp(`^/(?:drives/[^/]+|(?:me|users/[^/]+|sites/[^/]+)/(?:drive|drives/[^/]+))/(?:${part})$`).test(path))
      throw new Refused("the Graph URL is not a drive item URL");
    return path;
  }
  if (locator.startsWith("https://")) {
    if (/[?#\s\\]/.test(locator) || /https:\/\/[^/]*@/.test(locator))
      throw new Refused("a sharing link must not carry a query, a fragment, a space, or a backslash; pass a drive path or a Graph item URL");
    return `/shares/u!${Buffer.from(locator, "utf8").toString("base64url")}/driveItem`;
  }
  throw new Refused("the Office 365 location must be a drive path starting with /, a Graph item URL, or an https sharing link");
}

interface Resolved {
  base: string;
  sheets: { id: string; name: string }[];
}

function itemBase(data: unknown): string {
  const item = exact(data, ["id", "name", "file"], ["parentReference"], "the workbook");
  if (typeof item.id !== "string" || !item.id || typeof item.name !== "string")
    throw new Refused("the workbook is not the shape this version reads");
  if (!plain(item.file))
    throw new Refused("the workbook is not the shape this version reads");
  if (item.file.mimeType !== XLSX) throw new Refused("the item is not an xlsx workbook");
  let drive = "";
  if (item.parentReference !== undefined) {
    if (!plain(item.parentReference) || typeof item.parentReference.driveId !== "string" || !item.parentReference.driveId)
      throw new Refused("the workbook is not the shape this version reads");
    drive = item.parentReference.driveId;
  }
  const id = encodeURIComponent(item.id);
  return drive ? `/drives/${encodeURIComponent(drive)}/items/${id}` : `/me/drive/items/${id}`;
}

function updates(grid: Grid, sheetId: string, base: string, edits: Edit[]) {
  let next = grid.rows.reduce((max, row) => Math.max(max, row.number), 1) + 1;
  const requests: { id: string; method: string; url: string; headers: Record<string, string>; body: { values: string[][] } }[] = [];
  const add = (row: number, column: string, value: string) => {
    if (value.startsWith("="))
      throw new Refused("a value that starts with '=' would be read as a formula; remove the leading '='");
    const address = `${columnLetters(columnNumber(grid.headers, column))}${row}`;
    requests.push({
      id: String(requests.length + 1),
      method: "PATCH",
      url: `${base}/workbook/worksheets/${encodeURIComponent(sheetId)}/range(address='${address}')?$select=address,values`,
      headers: { "Content-Type": "application/json" },
      body: { values: [[value]] },
    });
  };
  for (const edit of edits) {
    if (edit.op === "set") add(edit.row, edit.column, edit.value);
    else {
      const row = next++;
      const cells = Object.entries(edit.values)
        .map(([column, value]) => ({ column, value, at: columnNumber(grid.headers, column) }))
        .sort((a, b) => a.at - b.at);
      for (const cell of cells) add(row, cell.column, cell.value);
    }
  }
  return requests;
}

function readBatch(data: unknown, ids: string[]): void {
  const root = exact(data, ["responses"], [], "the update");
  if (!Array.isArray(root.responses) || root.responses.length !== ids.length)
    throw new Refused("the update is not the shape this version reads");
  const seen = new Set<string>();
  const failures: number[] = [];
  let wrote = 0;
  for (const item of root.responses) {
    if (!plain(item) || typeof item.id !== "string" || !ids.includes(item.id) || seen.has(item.id) || typeof item.status !== "number")
      throw new Refused("the update is not the shape this version reads");
    seen.add(item.id);
    if (item.status === 200) wrote += 1;
    else failures.push(item.status);
  }
  if (failures.length) {
    const status = failures[0];
    if (wrote > 0) {
      const cells = wrote === 1 ? "1 cell" : `${wrote} cells`;
      throw new Refused(`a batch wrote ${cells} and then replied ${status}; the ledger was not changed. Look at the sheet before running this again.`);
    }
    throw new Refused(`the sheet service replied ${status}; nothing was written`);
  }
  for (const item of root.responses) {
    const row = exact(item, ["id", "status", "body"], ["headers"], "an update");
    if (row.headers !== undefined) {
      if (!plain(row.headers) || Object.values(row.headers).some((value) => typeof value !== "string"))
        throw new Refused("an update is not the shape this version reads");
    }
    // A live Graph reply may carry the other documented workbookRange fields.
    const body = exact(row.body, ["address", "values"], ["formulas", "text", "numberFormat", "rowCount", "columnCount"], "an updated range");
    if (typeof body.address !== "string") throw new Refused("an updated range is not the shape this version reads");
    cellTable(body.values, "an updated range");
  }
}

export function o365Session(locator: string, transport: Transport, token: string): Session {
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/json;odata.metadata=none" };
  const itemPath = o365ItemPath(locator);
  let resolved: Resolved | undefined;
  const load = (): Resolved => {
    if (resolved) return resolved;
    const item = callJson(transport, { method: "GET", url: `${GRAPH}${itemPath}?$select=id,name,file,parentReference`, headers });
    const base = itemBase(item);
    const listed = callJson(transport, {
      method: "GET", url: `${GRAPH}${base}/workbook/worksheets?$select=id,name`, headers,
    });
    const root = exact(listed, ["value"], [], "the worksheets");
    if (!Array.isArray(root.value) || root.value.length === 0) throw new Refused("the workbook has no worksheets");
    const sheets = root.value.map((entry) => {
      const sheet = exact(entry, ["id", "name"], [], "a worksheet");
      if (typeof sheet.id !== "string" || !sheet.id || typeof sheet.name !== "string" || !sheet.name)
        throw new Refused("a worksheet is not the shape this version reads");
      checkTab(sheet.name);
      return { id: sheet.id, name: sheet.name };
    });
    resolved = { base, sheets };
    return resolved;
  };
  const sheetId = (tab: string) => {
    const found = load().sheets.find((sheet) => sheet.name === tab);
    if (!found) throw new Refused(`the workbook has no worksheet ${tab}; it has ${load().sheets.map((sheet) => sheet.name).join(", ")}`);
    return found.id;
  };
  return {
    notes: ["the Office 365 workbook is a hosted copy; anyone it is shared with can read it"],
    tabs() {
      return load().sheets.map((sheet) => sheet.name);
    },
    read(tab) {
      checkTab(tab);
      const { base } = load();
      const data = callJson(transport, {
        method: "GET",
        url: `${GRAPH}${base}/workbook/worksheets/${encodeURIComponent(sheetId(tab))}/usedRange?$select=address,formulas,values`,
        headers,
      });
      const root = exact(data, ["address", "formulas", "values"], [], "the used range");
      if (typeof root.address !== "string") throw new Refused("the used range is not the shape this version reads");
      const start = rangeStart(root.address);
      const values = cellTable(root.values, "the used range");
      const formulas = cellTable(root.formulas, "the used range");
      if (formulas.length !== values.length || formulas.some((row, index) => row.length !== (values[index] ?? []).length))
        throw new Refused("the used range is not the shape this version reads");
      const marks = formulas.map((row) => row.map((cell) => (typeof cell === "string" && cell.startsWith("=") ? cell : "")));
      return gridFromTable(tab, start.col, start.row, values, marks);
    },
    write(grid, edits) {
      const { base } = load();
      const requests = updates(grid, sheetId(grid.tab), base, edits);
      if (!requests.length) return;
      let sent = false;
      for (let i = 0; i < requests.length; i += 20) {
        const chunk = requests.slice(i, i + 20).map((request, index) => ({ ...request, id: String(index + 1) }));
        try {
          const reply = callJson(transport, {
            method: "POST", url: `${GRAPH}/$batch`,
            headers: { ...headers, "Content-Type": "application/json" },
            body: JSON.stringify({ requests: chunk }),
          });
          sent = true;
          readBatch(reply, chunk.map((request) => request.id));
        } catch (e) {
          if (!sent) throw e;
          throw new Refused(afterEarlierBatch(e));
        }
      }
    },
  };
}
