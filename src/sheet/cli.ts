// sheet bind, status, pull and push. A local workbook is read where it sits.
// Google and Office 365 are the only calls that leave the machine.
import { realpathSync, writeFileSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import {
  bodySha, committedBodySha, loadBindings, locate, mark, marked, read, saveBinding, tryGit, type Binding, type SheetBackend,
} from "../binding.ts";
import { Refused, refuseCrlf } from "../markdown.ts";
import { digest, readWorkbook, replaceWorkbook } from "./files.ts";
import { googleSession } from "./google.ts";
import { checkTab, indexRows, type Grid, type Session } from "./grid.ts";
import { fixtureTransport, liveTransport, type Transport } from "./http.ts";
import { KEY, VERDICTS, cell, fileColumns, keyOf, ledgerText, parseLedger, pick, sheetColumns, show, type Ledger } from "./ledger.ts";
import { o365Session } from "./o365.ts";
import { planPull, planPush, snapshotAfterPull, snapshotAfterPush } from "./plan.ts";
import {
  READER, TOOL, accessToken, backupDir, checkName, loadSnapshot, location, nameOf, remoteTarget, saveState, setRemoteTarget, setLocation, snapshotPath, staleReader, tableDigest,
  type Snapshot,
} from "./state.ts";
import { listTabs, patchXlsx, readXlsx } from "./xlsx.ts";

export class SheetUsage extends Error {}

export interface SheetFlags {
  xlsx?: string;
  google?: string;
  o365?: string;
  name?: string;
  tab?: string;
  write?: boolean;
  /** A flag that belongs to another command, if the caller passed one. */
  foreign?: string;
}

const lines = (list: string[]) => {
  for (const line of list) console.log(`- ${line}`);
};

const slug = (path: string) =>
  basename(path, extname(path)).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 63) || "ledger";

function transport(): Transport {
  const fixture = process.env.DOCSYNC_SHEET_FIXTURE;
  if (fixture) return fixtureTransport(fixture);
  return liveTransport();
}

function xlsxSession(path: string, root: string): Session {
  const shared = readWorkbook(path);
  let bytes = shared.bytes;
  let sha = shared.sha;
  const notes = [...shared.notes];
  return {
    notes,
    tabs: () => listTabs(bytes),
    read: (tab) => readXlsx(bytes, tab),
    write(grid, edits) {
      if (!edits.length) return;
      const next = patchXlsx(bytes, grid.tab, edits);
      const backup = replaceWorkbook(path, next, sha, backupDir(root));
      bytes = Buffer.from(next);
      sha = digest(next);
      notes.push(`wrote ${path}`, `the file it replaced is kept at ${backup}`);
    },
  };
}

function open(entry: Binding, root: string): Session {
  if (entry.backend === "xlsx") return xlsxSession(location(root, nameOf(entry)), root);
  const backend = entry.backend === "o365" ? "o365" : "google";
  const target = remoteTarget(root, nameOf(entry), backend);
  const token = accessToken(backend);
  if (entry.backend === "google") return googleSession(target, transport(), token);
  if (entry.backend === "o365") return o365Session(target, transport(), token);
  throw new Refused("the binding has no sheet backend");
}

interface BoundFile {
  root: string;
  path: string;
  file: string;
  entry: Binding;
  text: string;
  ledger: Ledger;
}

function bound(file: string): BoundFile {
  const text = read(file);
  refuseCrlf(text);
  const { root, path } = locate(file);
  const entry = loadBindings(root).find((item) => item.path === path);
  if (!entry || entry.tool !== TOOL) throw new Refused(`${path} is not bound to a spreadsheet`);
  if (!marked(root, path)) throw new Refused(`${path} has no docsync git attribute; restore .gitattributes`);
  if (!entry.backend || !entry.tab) throw new Refused(`${path} has no sheet backend`);
  return { root, path, file, entry, text, ledger: parseLedger(text) };
}

function fileChanged(ledger: Ledger, base: Snapshot): boolean {
  const ids = ledger.rows.map((row) => keyOf(ledger, row));
  const known = Object.keys(base.file);
  if (ids.length !== known.length || ids.some((id) => !base.file[id])) return true;
  for (const row of ledger.rows) {
    const id = keyOf(ledger, row);
    for (const column of fileColumns(ledger)) if (cell(row, column.id) !== (base.file[id]?.[column.id] ?? "")) return true;
    for (const column of sheetColumns(ledger)) if (cell(row, column.id) !== (base.sheet[id]?.[column.id] ?? "")) return true;
  }
  return false;
}

function sheetChanged(ledger: Ledger, grid: Grid, base: Snapshot): boolean {
  const noted: string[] = [];
  const index = indexRows(ledger, grid, noted);
  if (noted.length) return true;
  for (const id of Object.keys(base.file)) {
    const sheetRow = index.get(id);
    if (!sheetRow) return true;
    for (const column of ledger.columns) {
      const there = sheetRow.cells[column.id] ?? "";
      const was = (column.owner === "sheet" ? base.sheet[id]?.[column.id] : base.file[id]?.[column.id]) ?? "";
      if (there !== was) return true;
    }
  }
  const status = ledger.columns.find((column) => column.id === "status" && column.owner === "file");
  for (const [id, sheetRow] of index) {
    if (base.file[id]) continue;
    if (status && (sheetRow.cells.status ?? "") === "retired") continue;
    return true;
  }
  return false;
}

/** A path from this machine. A missing file is left for readWorkbook to name. */
function resolveWorkbook(cwd: string, raw: string): string {
  const requested = resolve(cwd, raw);
  try {
    return realpathSync(requested);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  readWorkbook(requested);
  return requested;
}

function moved(before: Snapshot, after: Snapshot): boolean {
  return tableDigest(before.sheet) !== tableDigest(after.sheet) || tableDigest(before.file) !== tableDigest(after.file) || before.tab !== after.tab;
}

function bind(file: string, flags: SheetFlags, cwd: string): number {
  if (flags.write) throw new SheetUsage("sheet bind does not take --write");
  const chosen = [flags.xlsx, flags.google, flags.o365].filter((value) => value !== undefined);
  if (chosen.length !== 1) throw new SheetUsage("sheet bind needs one of --xlsx, --google or --o365");
  const text = read(file);
  refuseCrlf(text);
  const ledger = parseLedger(text);
  const { root, path } = locate(file);
  if (committedBodySha(root, path) !== bodySha(text))
    throw new Refused("the ledger differs from the committed one; commit it first");
  const existing = loadBindings(root, true);
  const held = existing.find((entry) => entry.path === path);
  if (held && held.tool !== TOOL)
    throw new Refused(`${path} is bound to a ${held.tool === "word" ? "Word file" : held.tool}; a file has one binding. Remove that entry first`);
  const backend: SheetBackend = flags.xlsx !== undefined ? "xlsx" : flags.google !== undefined ? "google" : "o365";
  const name = checkName(flags.name ?? (held?.tool === TOOL ? nameOf(held) : slug(path)));
  if (existing.some((entry) => entry.path !== path && entry.origin === `sheet:${name}`))
    throw new Refused(`the name ${name} is used by another file; pass --name`);
  if (flags.tab) checkTab(flags.tab);

  const bound = held?.tool === TOOL ? held : undefined;
  if (bound && bound.backend !== backend)
    throw new Refused(`this ledger is bound to a ${bound.backend} sheet as ${nameOf(bound)}; remove its entry from .docsync.json to bind it to another kind of sheet`);
  if (bound && flags.name && flags.name !== nameOf(bound))
    throw new Refused(`this ledger is already bound as ${nameOf(bound)}; leave --name off to set this machine's ${backend === "xlsx" ? "path" : "target"}`);
  if (bound && flags.tab && flags.tab !== bound.tab) throw new Refused(`this ledger is bound to worksheet ${bound.tab}`);
  const rebuilt = bound !== undefined && staleReader(root, bound);
  const rebind = bound && !rebuilt ? bound : undefined;
  if (rebind) loadSnapshot(root, rebind);

  let target: string | undefined;
  let workbookPath: string | undefined;
  let session: Session;
  if (backend === "xlsx") {
    workbookPath = resolveWorkbook(cwd, flags.xlsx!);
    session = xlsxSession(workbookPath, root);
  } else if (backend === "google") {
    target = flags.google!;
    session = googleSession(target, transport(), accessToken("google"));
  } else {
    target = flags.o365!;
    session = o365Session(target, transport(), accessToken("o365"));
  }
  const where = backend === "xlsx" ? "The workbook is not committed." : "The target and the token stay on this machine.";
  const tabs = session.tabs();
  if (rebind) {
    const boundTab = rebind.tab!;
    if (!tabs.includes(boundTab))
      throw new Refused(`the workbook has no worksheet ${boundTab}; it has ${tabs.join(", ") || "none"}`);
    const noted: string[] = [];
    indexRows(ledger, session.read(boundTab), noted);
    mark(root, path);
    if (rebind.target !== undefined) saveBinding(root, { ...rebind, target: undefined }, true);
    if (workbookPath) setLocation(root, nameOf(rebind), workbookPath);
    else setRemoteTarget(root, nameOf(rebind), target!);
    lines([...session.notes, ...noted]);
    console.log(`this clone will use ${workbookPath ?? target} for ${path} (sheet:${nameOf(rebind)}, worksheet ${boundTab})\nThe base is unchanged; sheet status says what changed since it. ${where}`);
    return 0;
  }
  const tab = flags.tab ?? (held?.tool === TOOL ? held.tab : undefined) ?? tabs[0];
  if (!tab || !tabs.includes(tab))
    throw new Refused(`the workbook has no worksheet ${flags.tab ?? tab}; it has ${tabs.join(", ") || "none"}`);
  const grid = session.read(tab);
  const noted: string[] = [];
  const index = indexRows(ledger, grid, noted);
  const verdict = ledger.columns.find((column) => column.id === "verdict" && column.owner === "sheet");
  for (const row of ledger.rows) {
    const id = keyOf(ledger, row);
    const sheetRow = index.get(id);
    if (!sheetRow) {
      noted.push(`${id} is not on the sheet yet; push appends it`);
      continue;
    }
    const formulas = sheetRow.formulas.filter((column) => sheetColumns(ledger).some((item) => item.id === column));
    if (formulas.length) throw new Refused(`${id} ${formulas.join(", ")} holds a formula; put the value in as text`);
    if (verdict && !VERDICTS.has(sheetRow.cells.verdict ?? ""))
      throw new Refused(`verdict ${show(sheetRow.cells.verdict ?? "")} on ${id} is not blank, supported, partly_supported, or unsupported`);
    for (const column of sheetColumns(ledger)) {
      const there = sheetRow.cells[column.id] ?? "";
      if (there !== cell(row, column.id)) noted.push(`${id} ${column.id} on the sheet is ${show(there)}; pull brings it into the ledger`);
    }
    for (const column of fileColumns(ledger)) {
      if (column.id === KEY) continue;
      const there = sheetRow.cells[column.id] ?? "";
      if (there !== cell(row, column.id))
        noted.push(`${id} ${column.id} on the sheet is ${show(there)}; the ledger has ${show(cell(row, column.id))}`);
    }
  }
  const snapshot: Snapshot = { version: 1, reader: READER, tab, sheet: {}, file: {} };
  for (const row of ledger.rows) {
    const id = keyOf(ledger, row);
    snapshot.file[id] = pick(row, fileColumns(ledger));
    snapshot.sheet[id] = pick(row, sheetColumns(ledger));
  }
  const entry: Omit<Binding, "syncedRev" | "baseSha256"> = {
    path, tool: TOOL, origin: `sheet:${name}`, backend, tab, record: held?.record ?? "git",
  };
  mark(root, path);
  saveState(root, entry, snapshot, true);
  if (workbookPath) setLocation(root, name, workbookPath);
  else if (target) setRemoteTarget(root, name, target);
  if (rebuilt) noted.push(`${snapshotPath(name)} was made by an older reader; the base is rebuilt from the ledger`);
  lines([...session.notes, ...noted]);
  console.log(`bound ${path} to the ${backend} sheet as sheet:${name}, worksheet ${tab}\ncommit .docsync.json, .gitattributes and ${snapshotPath(name)} together. ${where}`);
  return 0;
}

function status(file: string): number {
  const { root, path, entry, ledger } = bound(file);
  const base = loadSnapshot(root, entry);
  const out: Record<string, unknown> = {
    path, bound: true, tool: TOOL, backend: entry.backend, name: nameOf(entry), tab: entry.tab,
    fileChangedSinceBase: fileChanged(ledger, base),
  };
  try {
    const session = open(entry, root);
    const grid = session.read(entry.tab!);
    out.sheetChangedSinceBase = sheetChanged(ledger, grid, base);
    out.notes = session.notes;
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    out.problem = e.message;
  }
  console.log(JSON.stringify(out, null, 2));
  return 0;
}

function pull(file: string, flags: SheetFlags): number {
  const { root, path, entry, text, ledger } = bound(file);
  const base = loadSnapshot(root, entry);
  const session = open(entry, root);
  const grid = session.read(entry.tab!);
  const plan = planPull(ledger, grid);
  lines([...session.notes, ...plan.lines]);
  const nextRows = plan.rows;
  const changedLedger = ledger.rows.some((row, index) =>
    ledger.columns.some((column) => cell(row, column.id) !== cell(nextRows[index] ?? {}, column.id)),
  );
  const next = snapshotAfterPull(ledger, nextRows, base, plan.accepted);
  const baseMoves = moved(base, next);
  console.log(`ledger ${changedLedger ? "changes" : "unchanged"}`);
  if (!flags.write) {
    console.log("nothing written; pass --write to apply this");
    return 0;
  }
  if (changedLedger || baseMoves) {
    if (read(file) !== text) throw new Refused("the ledger changed during the pull; run it again");
    if (changedLedger) writeFileSync(file, ledgerText({ ...ledger, rows: nextRows }));
    saveState(root, entry, next);
    console.log(`wrote ${changedLedger ? `${basename(file)} and ` : ""}${snapshotPath(nameOf(entry))}; commit or discard them together`);
  }
  return 0;
}

function push(file: string, flags: SheetFlags): number {
  const { root, path, entry, text, ledger } = bound(file);
  if (committedBodySha(root, path) !== bodySha(text))
    throw new Refused("the ledger differs from the committed one; commit it before pushing");
  const base = loadSnapshot(root, entry);
  const snap = snapshotPath(nameOf(entry));
  const committed = tryGit(root, "show", `HEAD:${snap}`);
  if (!committed.ok || committed.out !== read(join(root, snap)))
    throw new Refused(`${snap} differs from the committed one; commit it with the ledger before pushing`);
  const session = open(entry, root);
  const grid = session.read(entry.tab!);
  const plan = planPush(ledger, grid, base);
  lines([...session.notes, ...plan.lines]);
  if (!plan.lines.length) console.log("the sheet needs no change");
  const next = snapshotAfterPush(ledger, base, plan);
  if (!flags.write) {
    console.log("nothing written; pass --write to apply this");
    return 0;
  }
  if (plan.edits.length) session.write(grid, plan.edits);
  if (moved(base, next)) {
    saveState(root, entry, next);
    console.log(`updated the base in ${snap} and .docsync.json; commit them`);
  } else if (!plan.edits.length) console.log("nothing written");
  lines(session.notes.filter((note) => note.startsWith("wrote ") || note.startsWith("the file it replaced")));
  return 0;
}

export function sheetMain(args: string[], flags: SheetFlags, cwd: string): number {
  if (flags.foreign) throw new SheetUsage(`sheet does not take ${flags.foreign}`);
  const [sub, name, extra] = args;
  if (!sub || !name || extra) throw new SheetUsage("sheet needs a command and a ledger");
  const ledger = resolve(cwd, name);
  if (sub === "bind") return bind(ledger, flags, cwd);
  if (sub === "status" || sub === "pull" || sub === "push") {
    if (flags.xlsx !== undefined || flags.google !== undefined || flags.o365 !== undefined || flags.name !== undefined || flags.tab !== undefined)
      throw new SheetUsage(`sheet ${sub} takes the ledger${sub === "status" ? "" : " and --write"}`);
    if (sub === "status" && flags.write) throw new SheetUsage("sheet status does not take --write");
    if (sub === "status") return status(ledger);
    if (sub === "pull") return pull(ledger, flags);
    return push(ledger, flags);
  }
  throw new SheetUsage(`unknown sheet command ${sub}`);
}
