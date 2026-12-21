// What a sheet binding keeps: the base snapshot, which is committed, and, per
// clone, the workbook path or the remote target, which are not.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { type Binding, git, read, saveBinding, sha256, tryGit, writeInRepo } from "../binding.ts";
import { Refused } from "../markdown.ts";

export const TOOL = "sheet";
export const READER = 1;

export interface Snapshot {
  version: 1;
  reader: number;
  tab: string;
  /** Sheet-owned cells at the last sync, keyed by citation_id. */
  sheet: Record<string, Record<string, string>>;
  /** File-owned cells at that same sync, so a later push can see both sides move. */
  file: Record<string, Record<string, string>>;
}

const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

export function checkName(name: string): string {
  if (!NAME.test(name))
    throw new Refused("a binding name is 1 to 63 lowercase letters, digits and hyphens, and starts with a letter or digit");
  return name;
}

export const nameOf = (entry: Binding): string => {
  if (!entry.origin.startsWith("sheet:")) throw new Refused(`the origin ${entry.origin} is not sheet:<name>`);
  return checkName(entry.origin.slice(6));
};

export const snapshotPath = (name: string) => `.docsync/sheet/${name}.json`;

function sorted(table: Record<string, Record<string, string>>): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  for (const key of Object.keys(table).sort()) {
    const cells = table[key] ?? {};
    const inner: Record<string, string> = {};
    for (const column of Object.keys(cells).sort()) inner[column] = cells[column] ?? "";
    out[key] = inner;
  }
  return out;
}

/** Digest of a cell table. The binding's baseSha256 is this digest of the sheet-owned cells. */
export const tableDigest = (table: Record<string, Record<string, string>>) => sha256(JSON.stringify(sorted(table)));

const serialize = (snapshot: Snapshot) =>
  JSON.stringify(
    { version: 1, reader: READER, tab: snapshot.tab, sheet: sorted(snapshot.sheet), file: sorted(snapshot.file) },
    null,
    2,
  ) + "\n";

function isTable(value: unknown): value is Record<string, Record<string, string>> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.values(value).every(
    (row) => !!row && typeof row === "object" && !Array.isArray(row) && Object.values(row).every((cell) => typeof cell === "string"),
  );
}

export function loadSnapshot(root: string, entry: Binding): Snapshot {
  const path = snapshotPath(nameOf(entry));
  if (!existsSync(join(root, path))) throw new Refused(`the base snapshot ${path} is missing; restore it from git`);
  const text = read(join(root, path));
  if (sha256(text) !== entry.syncedRev)
    throw new Refused(`${path} and .docsync.json do not agree; restore both from the same commit`);
  let snapshot: Snapshot;
  try {
    snapshot = JSON.parse(text) as Snapshot;
  } catch (e) {
    throw new Refused(`${path} is not valid JSON: ${(e as Error).message}`);
  }
  if (snapshot.version !== 1 || typeof snapshot.tab !== "string" || !isTable(snapshot.sheet) || !isTable(snapshot.file))
    throw new Refused(`${path} is not a snapshot this version reads`);
  if (snapshot.reader !== READER)
    throw new Refused(`${path} was made by reader ${snapshot.reader}, and this is reader ${READER}; bind the ledger again`);
  if (snapshot.tab !== entry.tab) throw new Refused(`${path} and .docsync.json do not name the same worksheet`);
  if (tableDigest(snapshot.sheet) !== entry.baseSha256) throw new Refused(`${path} does not hold the recorded base`);
  return snapshot;
}

/** Writes the snapshot and the binding that names it. `allowStoredTarget` lets an older .docsync.json be rewritten once. */
export function saveState(root: string, entry: Omit<Binding, "syncedRev" | "baseSha256">, snapshot: Snapshot, allowStoredTarget = false): void {
  const text = serialize({ ...snapshot, reader: READER, sheet: sorted(snapshot.sheet), file: sorted(snapshot.file) });
  writeInRepo(root, snapshotPath(nameOf(entry as Binding)), text);
  saveBinding(root, { ...entry, syncedRev: sha256(text), baseSha256: tableDigest(snapshot.sheet) }, allowStoredTarget);
}

const configKey = (name: string) => `docsync.sheet.${name}.path`;

export const setLocation = (root: string, name: string, workbook: string) => {
  git(root, "config", "--local", configKey(name), workbook);
};

/** The path comes only from this clone's own git configuration. */
export function location(root: string, name: string): string {
  const r = tryGit(root, "config", "--local", "--get", configKey(name));
  if (!r.ok || !r.out.trim())
    throw new Refused(`this clone does not know where the workbook is; run \`sheet bind <ledger> --xlsx <path>\` again`);
  return r.out.replace(/\n$/, "");
}

const targetKey = (name: string) => `docsync.sheet.${name}.target`;

export const setRemoteTarget = (root: string, name: string, target: string) => {
  git(root, "config", "--local", targetKey(name), target);
};

/** The remote target comes only from this clone's own git configuration, never from the repository. */
export function remoteTarget(root: string, name: string, backend: "google" | "o365"): string {
  const r = tryGit(root, "config", "--local", "--get", targetKey(name));
  if (!r.ok || !r.out.trim())
    throw new Refused(
      backend === "google"
        ? "this clone does not know which Google Sheet this ledger is bound to; run `sheet bind <ledger> --google <spreadsheet-id>` again"
        : "this clone does not know which Office 365 workbook this ledger is bound to; run `sheet bind <ledger> --o365 <location>` again",
    );
  return r.out.replace(/\n$/, "");
}

export function backupDir(root: string): string {
  return resolve(root, git(root, "rev-parse", "--git-path", "docsync-backups").replace(/\n$/, ""));
}

/** Tokens stay outside the repository. Tests point this at a temporary directory. */
export function configDir(): string {
  if (process.env.DOCSYNC_CONFIG_DIR) return process.env.DOCSYNC_CONFIG_DIR;
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg) return join(xdg, "docsync");
  return join(homedir(), ".config", "docsync");
}

export function accessToken(backend: "google" | "o365"): string {
  const path = join(configDir(), `${backend}.json`);
  if (!existsSync(path)) throw new Refused(`there is no ${backend} token at ${path}; docs/sheet.md says how to sign in`);
  let data: unknown;
  try {
    data = JSON.parse(read(path));
  } catch {
    throw new Refused(`${path} is not valid JSON`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Refused(`${path} must hold an access_token`);
  const keys = Object.keys(data);
  const token = (data as { access_token?: unknown }).access_token;
  if (keys.length !== 1 || keys[0] !== "access_token" || typeof token !== "string" || !token)
    throw new Refused(`${path} must hold only an access_token`);
  if (/\s/.test(token) || /["\\]/.test(token)) throw new Refused(`${path} has an access_token this command will not send`);
  return token;
}
