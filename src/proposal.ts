import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { read, sha256 } from "./binding.ts";
import { opcodes } from "./difflib.ts";
import { merge3 } from "./merge.ts";
import { Refused, refuseCrlf } from "./markdown.ts";

export const FORMAT = "docsync-proposal/1";

export interface Edit {
  old: string;
  new: string;
}

export interface ProposalFile {
  format: typeof FORMAT;
  path: string;
  base_sha256: string;
  sha256: string;
  edits: Edit[];
  bytes_base64: string;
  source: { tool: string; origin: string; synced_rev?: string };
  onto: "working-tree" | "proposal";
  report: string[];
}

interface Span {
  start: number;
  end: number;
  text: string;
}

const count = (text: string, part: string): number => {
  let n = 0;
  for (let at = text.indexOf(part); at >= 0; at = text.indexOf(part, at + 1)) if (++n > 1) break;
  return n;
};

const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
const tokens = (text: string) => text.match(/\s+|[^\s]+/g) ?? [];

function spans(before: string, after: string): Span[] {
  const out: Span[] = [];
  const a = lines(before);
  const b = lines(after);
  const offsets = (parts: string[]) => parts.reduce<number[]>((acc, p) => (acc.push(acc.at(-1)! + p.length), acc), [0]);
  const aAt = offsets(a);
  const bAt = offsets(b);
  for (const [tag, a1, a2, b1, b2] of opcodes(a, b)) {
    if (tag === "equal") continue;
    const from = before.slice(aAt[a1]!, aAt[a2]!);
    const to = after.slice(bAt[b1]!, bAt[b2]!);
    const x = tokens(from);
    const y = tokens(to);
    const xAt = offsets(x);
    const yAt = offsets(y);
    for (const [t, x1, x2, y1, y2] of opcodes(x, y)) {
      if (t === "equal") continue;
      out.push({ start: aAt[a1]! + xAt[x1]!, end: aAt[a1]! + xAt[x2]!, text: to.slice(yAt[y1]!, yAt[y2]!) });
    }
  }
  return out;
}

interface Window {
  start: number;
  end: number;
  cores: Span[];
}

const space = (c: string | undefined) => c !== undefined && /\s/.test(c);

function grow(before: string, w: Window, by = 1): Window {
  let start = w.start;
  let end = w.end;
  for (let k = 0; k < by && start > 0; k++) {
    const kind = space(before[start - 1]);
    while (start > 0 && space(before[start - 1]) === kind) start--;
  }
  for (let k = 0; k < by && end < before.length; k++) {
    const kind = space(before[end]);
    while (end < before.length && space(before[end]) === kind) end++;
  }
  return { ...w, start, end };
}

function render(before: string, w: Window): string {
  let out = "";
  let at = w.start;
  for (const c of w.cores) {
    out += before.slice(at, c.start) + c.text;
    at = c.end;
  }
  return out + before.slice(at, w.end);
}

function merge(windows: Window[]): Window[] {
  const out: Window[] = [];
  for (const w of windows) {
    const last = out.at(-1);
    if (last && w.start <= last.end) out[out.length - 1] = { start: last.start, end: Math.max(last.end, w.end), cores: [...last.cores, ...w.cores] };
    else out.push(w);
  }
  return out;
}

const unique = (text: string, part: string) => part !== "" && count(text, part) === 1;

const apply = (text: string, edits: Edit[]): string | undefined => {
  for (const e of edits) {
    if (!unique(text, e.old)) return undefined;
    text = text.replace(e.old, () => e.new);
  }
  return text;
};

export function editsBetween(before: string, after: string): Edit[] {
  if (before === after) return [];
  if (before === "") throw new Refused("an empty file has no text an edit could match; send the whole file instead");
  let windows: Window[] = spans(before, after).map((s) => ({ start: s.start, end: s.end, cores: [s] }));
  for (;;) {
    windows = merge(windows.map((w) => {
      for (let by = 1; !unique(before, before.slice(w.start, w.end)); by = Math.min(by * 2, 4096)) w = grow(before, w, by);
      return w;
    }));
    let text = before;
    const stuck = windows.findIndex((w) => {
      const old = before.slice(w.start, w.end);
      if (!unique(text, old)) return true;
      text = text.replace(old, () => render(before, w));
      return false;
    });
    if (stuck < 0) break;
    windows[stuck] = grow(before, windows[stuck]!);
  }
  const edits = windows.map((w) => ({ old: before.slice(w.start, w.end), new: render(before, w) }));
  if (apply(before, edits) !== after) throw new Error("the proposal edits do not reproduce the result");
  return edits;
}

export function writeProposal(root: string, out: string, file: ProposalFile): void {
  const where = join(realpathSync(dirname(resolve(out))), basename(out));
  const inside = relative(realpathSync(root), where);
  if (inside === "" || (!inside.startsWith("..") && !isAbsolute(inside)))
    throw new Refused("write the proposal file outside the repository");
  writeFileSync(where, JSON.stringify(file, null, 2) + "\n");
}

export function proposal(
  path: string,
  onto: string,
  result: string,
  source: ProposalFile["source"],
  from: ProposalFile["onto"],
  report: string[],
): ProposalFile {
  return {
    format: FORMAT, path, base_sha256: sha256(onto), sha256: sha256(result),
    edits: editsBetween(onto, result), bytes_base64: Buffer.from(result, "utf8").toString("base64"), source, onto: from, report,
  };
}

export function sinceText(path: string, file: string): string {
  let data: Partial<ProposalFile>;
  try {
    data = JSON.parse(read(file));
  } catch (e) {
    throw new Refused(`${file} is not a proposal file: ${(e as Error).message}`);
  }
  if (data?.format !== FORMAT || typeof data.bytes_base64 !== "string" || typeof data.sha256 !== "string")
    throw new Refused(`${file} is not a ${FORMAT} file`);
  if (data.path !== path) throw new Refused(`${file} is for ${data.path}, not ${path}`);
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.from(data.bytes_base64, "base64"));
  if (sha256(text) !== data.sha256) throw new Refused(`${file} does not hold the text its sha256 names`);
  return text;
}

export function ontoProposal(
  path: string,
  current: string,
  result: string,
  record: "git" | "doc",
  conflicts: string[],
  ontoFile?: string,
  sinceFile?: string,
): { onto: string; result: string; conflicts: string[] } {
  if (ontoFile === undefined) return { onto: current, result, conflicts };
  if (!existsSync(ontoFile)) throw new Refused(`${ontoFile} does not exist`);
  const onto = read(ontoFile);
  refuseCrlf(onto);
  const ancestor = sinceFile === undefined ? current : sinceText(path, sinceFile);
  const merged = merge3(ancestor, onto, result, record === "git" ? "ours" : "theirs");
  return {
    onto, result: merged.text,
    conflicts: [...conflicts, ...merged.conflicts.map((c) => `conflict resolved for ${record}: proposal '${c.ours}' / doc '${c.theirs}'`)],
  };
}
