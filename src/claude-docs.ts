// The Claude Docs adapter: changed-blocks reads to file edits, and file changes to doc edits.
import { alignSignatures, likeness } from "./align.ts";
import { opcodes } from "./difflib.ts";
import { escapeFootnotes, literal, plainAndSpans, unescapeMarkdown } from "./markers.ts";
import {
  blockSource, normWord, parse, Refused, splitCells, splitFrontMatter, words,
  type Block, type Kind, type Op,
} from "./markdown.ts";
import { merge3 } from "./merge.ts";
import { elements, innerText, parseXml, type Element } from "./xml.ts";

// ---- reading a doc ------------------------------------------------------------

/**
 * The doc as it says today: comment marks and suggestion lists removed, proposed
 * insertions left out and proposed deletions kept. Returns the open suggestion ids.
 */
export function readDoc(xml: string): { root: Element; suggestions: Set<string> } {
  const root = parseXml(xml);
  const suggestions = new Set<string>();
  const count = (e: Element) => {
    if (e.attrs.s && (e.tag === "ins" || e.tag === "del")) suggestions.add(e.attrs.s);
    elements(e).forEach(count);
  };
  count(root);
  const clean = (e: Element) => {
    e.children = e.children.flatMap((c): (Element | string)[] => {
      if (typeof c === "string") return [c];
      if (["comment", "pending-suggestions", "suggestions", "ins"].includes(c.tag)) return [];
      if (c.attrs.suggest === "ins") return [];
      clean(c);
      return c.tag === "del" ? c.children : [c];
    });
  };
  clean(root);
  return { root, suggestions };
}

const MARKS: Record<string, string> = { bold: "**", italic: "*", code: "`", strike: "~~" };

type Token = { text: string } | { raw: string } | { mark: string; inner: Token[] };

function tokens(e: Element, into: Token[] = []): Token[] {
  for (const c of e.children) {
    if (typeof c === "string") into.push({ text: c });
    else if (c.tag === "text") tokens(c, into);
    else if (c.tag === "code") {
      const raw = innerText(c);
      const fence = raw.includes("`") ? "``" : "`";
      into.push({ raw: fence + raw + fence });
    } else if (c.tag in MARKS) {
      // The doc can split one marked phrase into several runs.
      const last = into.at(-1);
      if (last && "mark" in last && last.mark === c.tag) tokens(c, last.inner);
      else into.push({ mark: c.tag, inner: tokens(c) });
    } else if (c.tag === "link") {
      into.push({ raw: `[${render(tokens(c))}](${c.attrs.href ?? ""})` });
    } else {
      throw new Refused(`the doc has <${c.tag}> inside a paragraph, which has no Markdown form here`);
    }
  }
  return into;
}

function render(list: Token[]): string {
  let out = "";
  let plain = "";
  // Neighbouring plain runs are joined first: a marker can span two of them.
  const flush = () => {
    out += literal(plain);
    plain = "";
  };
  for (const t of list) {
    if ("text" in t) {
      plain += t.text;
      continue;
    }
    flush();
    if ("raw" in t) out += t.raw;
    else {
      const [, lead, core, trail] = /^(\s*)([\s\S]*?)(\s*)$/.exec(render(t.inner))!;
      const mark = MARKS[t.mark]!;
      out += lead! + (core ? mark + core + mark : "") + trail!;
    }
  }
  flush();
  return out;
}

export const runsToMarkdown = (e: Element) => render(tokens(e));

/** A read prints a session's first id in full and later ones short (`.90`). */
function fullIds(root: Element): void {
  let session = "";
  const walk = (e: Element) => {
    const id = e.attrs.id;
    if (id && !["comment", "s"].includes(e.tag)) {
      if (id.startsWith(".")) {
        if (!session) throw new Refused(`id ${id} is short and no full id came before it, so its session is unknown`);
        e.attrs.id = session + id;
      } else session = id.split(".")[0]!;
    }
    elements(e).forEach(walk);
  };
  walk(root);
}

const alnum = (text: string) => (text.match(/[\p{L}\p{N}]/gu) ?? []).join("");

interface Cell {
  id: string;
  md: string;
  plain: string;
}

/** A full read of a doc: its tree of ids, and its units numbered like a file's blocks. */
export class Doc {
  rev: string | undefined;
  node: string | undefined;
  suggestions: number;
  kids = new Map<string, string[]>([["root", []]]);
  tag = new Map<string, string>();
  src = new Map<string, number>();
  first = new Map<string, number>();
  last = new Map<string, number>();
  attrs = new Map<string, Record<string, string>>();
  md = new Map<string, string>();
  plain = new Map<string, string>();
  cells = new Map<string, Cell[]>();
  hash = new Map<string, string>();
  top = new Map<string, string>();
  tableOf = new Map<string, string>();
  quoteOf = new Map<string, string>();
  order: string[] = [];

  constructor(xml: string, file?: { lines: string[]; blocks: Block[] }) {
    const { root, suggestions } = readDoc(xml);
    fullIds(root);
    this.rev = root.attrs.rev;
    this.node = root.attrs.node;
    this.suggestions = suggestions.size;
    const kinds: Kind[] = [];
    const seen: string[] = [];

    const unit = (e: Element, kind: Kind, id: string) => {
      this.src.set(id, kinds.length);
      kinds.push(kind);
      this.order.push(id);
      this.hash.set(id, e.attrs.h ?? "");
      if (kind === "row") {
        const cells = elements(e, "cell").map((c) => {
          const paragraphs = elements(c, "paragraph");
          return {
            id: c.attrs.id!,
            md: unescapeMarkdown(paragraphs.map(runsToMarkdown).join(" ")),
            plain: paragraphs.map(innerText).join(" "),
          };
        });
        this.cells.set(id, cells);
        seen.push(alnum(cells.map((c) => c.md).join(" ")));
      } else if (kind === "other") {
        this.plain.set(id, innerText(e));
        seen.push("");
      } else {
        const paragraph = e.tag === "paragraph" ? e : elements(e, "paragraph")[0];
        const md = paragraph ? runsToMarkdown(paragraph) : "";
        this.md.set(id, unescapeMarkdown(md));
        this.plain.set(id, paragraph ? innerText(paragraph) : "");
        seen.push(alnum(md));
      }
    };

    const leaf = (e: Element, parent: string) => {
      const id = e.attrs.id!;
      this.kids.get(parent)!.push(id);
      this.tag.set(id, e.tag);
      this.kids.set(id, []);
      this.top.set(id, parent === "root" ? id : this.top.get(parent)!);
      this.hash.set(id, e.attrs.h ?? "");
      return id;
    };

    const walk = (e: Element, parent: string) => {
      const id = leaf(e, parent);
      if (e.tag === "row") this.tableOf.set(id, parent);
      const { id: _id, rev: _rev, h: _h, ...rest } = e.attrs;
      this.attrs.set(id, rest);
      const before = kinds.length;
      const quoted = elements(e);
      if (e.tag === "paragraph") unit(e, e.attrs.heading ? "heading" : "paragraph", id);
      else if (e.tag === "list") elements(e, "listItem").forEach((li) => walk(li, id));
      else if (e.tag === "table") elements(e, "row").forEach((r) => walk(r, id));
      else if (e.tag === "blockquote" && quoted.every((c) => c.tag === "paragraph" && !c.attrs.heading)) {
        for (const p of quoted) {
          const pid = leaf(p, id);
          this.quoteOf.set(pid, id);
          unit(p, "quote", pid);
          this.first.set(pid, kinds.length - 1);
          this.last.set(pid, kinds.length - 1);
        }
      } else if (e.tag === "listItem") {
        unit(e, "item", id);
        for (const c of elements(e)) {
          if (c.tag === "paragraph") leaf(c, id);
          else if (c.tag === "list") walk(c, id);
        }
        if (elements(e, "paragraph").length !== 1) kinds[this.src.get(id)!] = "other";
      } else if (e.tag === "row") {
        unit(e, "row", id);
        elements(e, "cell").forEach((c) => leaf(c, id));
      } else unit(e, "other", id);
      if (kinds.length > before) {
        this.first.set(id, before);
        this.last.set(id, kinds.length - 1);
      }
    };

    for (const e of elements(root)) walk(e, "root");
    if (!file) return;
    const want = file.blocks.map((b) => b.kind);
    if (kinds.length !== want.length || kinds.some((k, i) => k !== want[i])) {
      let at = kinds.findIndex((k, i) => k !== want[i]);
      if (at < 0) at = kinds.length;
      throw new Refused(
        `the doc at the synced revision and the file do not line up: block ${at} is ` +
          `${kinds[at] ?? "missing"} in the doc and ${want[at] ?? "missing"} in the file`,
      );
    }
    file.blocks.forEach((b, i) => {
      if (b.kind === "other") return;
      if (alnum(blockSource(file.lines, b)) !== seen[i])
        throw new Refused(
          `block ${i} has different text in the doc at the synced revision and in the file ` +
            "(was the doc made from another version of the file?)",
        );
    });
  }
}

// ---- doc -> git ---------------------------------------------------------------

export function editsFromRead(oldXml: string, deltaXml: string, text: string): { ops: Op[]; report: string[] } {
  const file = parse(splitFrontMatter(text)[1]);
  const { blocks } = file;
  const old = new Doc(oldXml, file);
  const { root: delta, suggestions } = readDoc(deltaXml);
  fullIds(delta);
  if (delta.attrs.since === "unavailable")
    throw new Refused("the read is the whole doc (since='unavailable'), not the changes; compare it with the file by hand");
  if (
    (delta.attrs.node && old.node && delta.attrs.node !== old.node) ||
    (delta.attrs.sinceRev && old.rev && delta.attrs.sinceRev !== old.rev)
  )
    throw new Refused("the read of changes and the read at the synced revision are not of the same doc and revision");
  const ops: Op[] = [];

  const blockText = (p: Element) => {
    const out = runsToMarkdown(p);
    if (!out.trim()) throw new Refused("a paragraph is empty in the doc; delete the block in the repository instead");
    return out;
  };

  const insertAfter = (previous: string | undefined, make: Omit<Extract<Op, { op: "insert" }>, "op" | "after">) => {
    const at = previous === undefined ? undefined : old.last.get(previous);
    if (at === undefined) throw new Refused("a new block has nothing before it to anchor to; add it in the repository");
    ops.push({ op: "insert", after: at, ...make });
  };

  const container = (e: Element, oldId: string) => {
    const olds = old.kids.get(oldId)!;
    let pointer = 0;
    for (const c of elements(e)) {
      const id = c.attrs.id!;
      if (c.tag === "gap") {
        const n = Number(c.attrs.blocks);
        if (!Number.isInteger(n) || n < 0) throw new Refused("the read has a bad gap");
        pointer += n;
      } else if (c.tag === "gone") {
        if (!old.tag.has(id)) continue; // made and deleted after the synced revision
        if (olds.indexOf(id) !== pointer) throw new Refused(`deleted block ${id} is not where the synced doc had it`);
        const first = old.first.get(id);
        if (first === undefined)
          throw new Refused(`deleted block ${id} is a cell or a paragraph inside another block; edit it in the repository`);
        pointer++;
        for (let i = first; i <= old.last.get(id)!; i++) ops.push({ op: "delete", block: i });
      } else if (olds.includes(id)) {
        if (olds.indexOf(id) !== pointer)
          throw new Refused(`block ${id} is not where the synced doc had it (moved, or the gaps do not add up)`);
        pointer++;
        changed(c, id, oldId);
      } else {
        if (pointer > olds.length) throw new Refused("the read's gaps are longer than the synced doc");
        inserted(c, oldId, pointer ? olds[pointer - 1] : undefined);
      }
    }
  };

  const changed = (c: Element, id: string, parent: string) => {
    const was = old.attrs.get(id) ?? {};
    const { id: _id, rev: _rev, h: _h, ...now } = c.attrs;
    for (const k of new Set([...Object.keys(now), ...Object.keys(was)]))
      if (k !== "heading" && now[k] !== was[k])
        throw new Refused(`${c.tag} ${id} changed its \`${k}\` (${was[k]} to ${now[k]}); change it in the repository`);
    if (c.tag === "paragraph" && parent !== "root") {
      // The paragraph of a quote is its own block; that of a list item is the item.
      const n = old.quoteOf.has(id) ? old.src.get(id)! : old.src.get(parent)!;
      ops.push({ op: "replace", block: n, text: blockText(c) });
    } else if (c.tag === "paragraph") {
      const b = blocks[old.src.get(id)!]!;
      if ((b.kind === "heading") !== Boolean(c.attrs.heading))
        throw new Refused(`block ${old.src.get(id)} changed between heading and paragraph; change it in the repository`);
      if (c.attrs.heading && Number(c.attrs.heading) !== b.prefix.trim().length)
        throw new Refused(`block ${old.src.get(id)} changed heading level; change it in the repository`);
      ops.push({ op: "replace", block: old.src.get(id)!, text: blockText(c) });
    } else if (["list", "table", "listItem", "row"].includes(c.tag) || (c.tag === "blockquote" && !old.src.has(id))) {
      container(c, id);
    } else if (c.tag === "cell") {
      const only = elements(c);
      if (only.length !== 1 || only[0]!.tag !== "paragraph")
        throw new Refused(`cell ${id} has more than one paragraph or other content; edit it in the repository`);
      ops.push({
        op: "replace",
        block: old.src.get(parent)!,
        cell: old.kids.get(parent)!.indexOf(id),
        text: runsToMarkdown(only[0]!),
      });
    } else throw new Refused(`block ${id} is a <${c.tag}>; edit it in the repository`);
  };

  const inserted = (c: Element, parent: string, previous: string | undefined) => {
    const parentTag = old.tag.get(parent);
    if (c.tag === "paragraph" && parent === "root") {
      const level = c.attrs.heading;
      insertAfter(previous, level
        ? { kind: "heading", level: Number(level), text: blockText(c) }
        : { kind: "paragraph", text: blockText(c) });
    } else if (c.tag === "paragraph" && parentTag === "blockquote" && !c.attrs.heading) {
      insertAfter(previous, { kind: "quote", text: blockText(c) });
    } else if (c.tag === "blockquote" && parent === "root") {
      const paragraphs = elements(c);
      if (!paragraphs.every((p) => p.tag === "paragraph" && !p.attrs.heading))
        throw new Refused("a new quote holding anything but paragraphs is not supported; add it in the repository");
      insertAfter(previous, { kind: "blockquote", paragraphs: paragraphs.map(blockText) });
    } else if (c.tag === "row") {
      const cells = elements(c, "cell").map((cell) => {
        if (elements(cell).some((x) => x.tag !== "paragraph"))
          throw new Refused("a new row has a cell with a list or other content; add it in the repository");
        return elements(cell, "paragraph").map(runsToMarkdown).join(" ");
      });
      insertAfter(previous, { kind: "row", cells });
    } else if (c.tag === "list" && parentTag === "listItem") {
      if (c.attrs.kind !== "bullet" || old.kids.get(parent)!.some((k) => old.tag.get(k) === "list"))
        throw new Refused("a new nested list must be a bullet list under an item with no nested list; add it in the repository");
      for (const li of elements(c, "listItem")) {
        if (elements(li, "list").length || elements(li, "paragraph").length !== 1)
          throw new Refused("a new nested item with nested items or several paragraphs is not supported");
        ops.push({
          op: "insert", after: old.last.get(parent)!, kind: "item", like: old.src.get(parent)!, indent: 4,
          text: blockText(elements(li, "paragraph")[0]!),
        });
      }
    } else if (c.tag === "listItem") {
      if (elements(c, "list").length || elements(c, "paragraph").length !== 1)
        throw new Refused("a new list item with nested items or several paragraphs is not supported; add it in the repository");
      const like = previous === undefined ? undefined : old.src.get(previous);
      insertAfter(previous, {
        kind: "item", ...(like === undefined ? {} : { like }), text: blockText(elements(c, "paragraph")[0]!),
      });
    } else throw new Refused(`a new <${c.tag}> is not supported; add it in the repository`);
  };

  container(delta, "root");
  const open = suggestions.size;
  return {
    ops,
    report: open ? [`${open} suggestion(s) in the doc are not accepted, so their changes were left out`] : [],
  };
}

// ---- git -> doc ---------------------------------------------------------------

/** A block's text as the doc holds it: unwrapped words, or a row's cells. */
function blockTexts(lines: string[], b: Block): string[] {
  if (b.kind === "row") return splitCells(lines[b.start]!).cells.map((c) => c.trim().replaceAll("\\|", "|"));
  const text = words(blockSource(lines, b)).join(" ");
  return [b.kind === "heading" ? text.replace(/\s+#+$/, "") : text];
}

type File = { lines: string[]; blocks: Block[] };
const signature = (f: File, b: Block) => `${b.kind}\0${alnum(blockTexts(f.lines, b).join(" "))}`;

/** Which base block each surviving file block was, and the file blocks that are new. */
function alignBlocks(base: File, now: File) {
  return alignSignatures(base.blocks.map((b) => signature(base, b)), now.blocks.map((x) => signature(now, x)));
}

function prefixSignature(b: Block): string {
  if (b.kind === "heading") return b.prefix.trim();
  if (b.kind !== "item") return "";
  const m = /^(\s*)([-*+]|\d+[.)])\s+(\[[ xX]\])?/.exec(b.prefix)!;
  return `${m[1]!.length} ${/\d/.test(m[2]!) ? "1" : m[2]} ${(m[3] ?? "").toLowerCase()}`;
}

/** How often `needle` occurs: the doc matches a quoted phrase without regard to case, so this does too. */
function occurrences(haystack: string, needle: string): number {
  const text = haystack.toLowerCase();
  const word = needle.toLowerCase();
  let n = 0;
  for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + 1)) n++;
  return n;
}

const sameText = (a: string, b: string) => {
  const x = words(a).map(normWord);
  const y = words(b).map(normWord);
  return x.length === y.length && x.every((w, i) => w === y[i]);
};

export type DocOp = Record<string, unknown> & { op: "replace" | "delete" | "insert" | "move" };

/** One `update` worth of ops. `mayRefuse` marks block rewrites, which the doc refuses when a comment hangs on the words. */
export interface Batch {
  n: number;
  of: number;
  mayRefuse?: true;
  ops: DocOp[];
}

/**
 * Splits ops into batches in order. Every op addresses its block by id or its words by
 * quote, never by position, so a batch is valid whether or not the ones before it
 * landed. The whole-block rewrites form batches of their own, last, so that one the
 * doc refuses cannot hold back the rest.
 */
function batch(ops: DocOp[], rewrites: DocOp[], size: number): Batch[] {
  if (!Number.isInteger(size) || size < 1) throw new Refused("--batch-size must be a whole number of 1 or more");
  const groups: [DocOp[], boolean][] = [];
  for (const [list, risky] of [[ops, false], [rewrites, true]] as const)
    for (let i = 0; i < list.length; i += size) groups.push([list.slice(i, i + size), risky]);
  return groups.map(([chunk, risky], i) => ({
    n: i + 1, of: groups.length, ...(risky ? { mayRefuse: true as const } : {}), ops: chunk,
  }));
}

/**
 * The doc `update` ops that bring the file's changes since the base into the doc as
 * it is now. `record` wins where both changed the same words. Anything that cannot
 * be written as plain words with certainty is named in the report. Send the ops in
 * the order given.
 */
export function docOps(
  baseText: string, fileText: string, oldXml: string, nowXml: string, record: "git" | "doc",
): { ops: DocOp[]; report: string[] } {
  const { ops, rewrites, report } = planDocOps(baseText, fileText, oldXml, nowXml, record);
  return { ops: [...ops, ...rewrites], report };
}

/** The same ops in ordered batches of at most `size`, each one `update` (see `batch`). */
export function docOpBatches(
  baseText: string, fileText: string, oldXml: string, nowXml: string, record: "git" | "doc", size: number,
): { rev?: string; batches: Batch[]; report: string[] } {
  const { rev, ops, rewrites, report } = planDocOps(baseText, fileText, oldXml, nowXml, record);
  return { ...(rev ? { rev } : {}), batches: batch(ops, rewrites, size), report };
}

function planDocOps(
  baseText: string,
  fileText: string,
  oldXml: string,
  nowXml: string,
  record: "git" | "doc",
): { rev: string | undefined; ops: DocOp[]; rewrites: DocOp[]; report: string[] } {
  const base = parse(splitFrontMatter(baseText)[1]);
  const file = parse(splitFrontMatter(fileText)[1]);
  const old = new Doc(oldXml, base);
  const now = new Doc(nowXml);
  const aligned = alignBlocks(base, file);
  const mapping = aligned.mapping;
  let added = aligned.added;
  const unitOf = new Map([...old.src].map(([id, n]) => [n, id]));
  const prefer = record === "git" ? "ours" : "theirs";
  const present = new Set(now.order);
  const report: string[] = [];
  if (now.suggestions)
    report.push(`${now.suggestions} suggestion(s) in the doc are open; an edit touching one is refused by the doc`);
  const replaces: [number, DocOp][] = [];
  const deletes: DocOp[] = [];
  const inserts: [number, DocOp][] = [];

  const signatures = new Map<string, number>();
  for (const b of base.blocks) {
    const s = signature(base, b);
    signatures.set(s, (signatures.get(s) ?? 0) + 1);
  }

  // Blocks that moved whole: a paragraph, heading, list or table, untouched in the doc and in the
  // file's text, that the alignment saw as gone from one place and new in another. They are moved
  // by id, which keeps the comments on their words, instead of deleted and typed again.
  const moves: { id: string; first: number }[] = [];
  {
    const newSignatures = new Map<string, number[]>();
    for (const m of added) {
      const s = signature(file, file.blocks[m]!);
      newSignatures.set(s, [...(newSignatures.get(s) ?? []), m]);
    }
    const addedSet = new Set(added);
    const claimed = new Set<number>();
    const untouched = (n: number) => {
      const id = unitOf.get(n);
      if (id === undefined || !present.has(id) || base.blocks[n]!.kind === "other") return false;
      return base.blocks[n]!.kind === "row"
        ? JSON.stringify(now.cells.get(id)) === JSON.stringify(old.cells.get(id))
        : now.md.get(id) === old.md.get(id);
    };
    for (const top of old.kids.get("root")!) {
      const first = old.first.get(top);
      const last = old.last.get(top);
      if (first === undefined || last === undefined) continue;
      if (!["paragraph", "list", "table"].includes(old.tag.get(top)!)) continue;
      const span = Array.from({ length: last - first + 1 }, (_, i) => first + i);
      if (span.some((n) => mapping.has(n) || !untouched(n) || base.blocks[n]!.kind === "other")) continue;
      if (now.hash.get(top) !== old.hash.get(top) && old.tag.get(top) !== "paragraph") continue;
      const sigs = span.map((n) => signature(base, base.blocks[n]!));
      if (sigs.some((x) => signatures.get(x)! > 1)) continue;
      const candidates = newSignatures.get(sigs[0]!) ?? [];
      const at = candidates.find((m0) => {
        if (claimed.has(m0)) return false;
        return span.every((n, i) => {
          const m = m0 + i;
          const f = file.blocks[m];
          return f !== undefined && addedSet.has(m) && !claimed.has(m) && signature(file, f) === sigs[i] &&
            prefixSignature(f) === prefixSignature(base.blocks[n]!) &&
            (i === 0 || f.kind !== "row" || f.start - file.blocks[m - 1]!.end <= 1);
        });
      });
      if (at === undefined) continue;
      span.forEach((n, i) => {
        mapping.set(n, at + i);
        claimed.add(at + i);
      });
      moves.push({ id: top, first: at });
    }
    added = added.filter((m) => !claimed.has(m));
    moves.sort((a, b) => a.first - b.first);
  }

  // Every text the doc can be searched in, in document order.
  const flat: [string, string][] = [];
  for (const id of now.order) {
    const cells = now.cells.get(id);
    if (cells) flat.push(...cells.map((c): [string, string] => [c.id, c.plain]));
    else if (now.plain.has(id)) flat.push([id, now.plain.get(id)!]);
  }
  const position = new Map(flat.map(([k], i) => [k, i]));
  const codeText = now.order
    .filter((id) => now.plain.has(id) && !["paragraph", "listItem"].includes(now.tag.get(id)!))
    .map((id) => now.plain.get(id)!);

  // Whole-block rewrites, for the changes that carry formatting: they go last and apart.
  const rewrites: DocOp[] = [];
  const sorted = (xs: string[]) => [...xs].sort().join("\0");

  const replaceIn = (
    key: string,
    baseMd: string,
    targetMd: string,
    current: string,
    currentPlain: string,
    within?: Record<string, unknown>,
    rewrite?: (md: string) => DocOp | string,
  ) => {
    const merged = merge3(baseMd, targetMd, current, prefer);
    for (const c of merged.conflicts)
      report.push(`conflict in ${key} resolved for ${record}: git '${c.ours}' / doc '${c.theirs}'`);
    const seen = (t: string) => words(plainAndSpans(t).plain).map(normWord).join(" ");
    if (sameText(merged.text, current)) {
      // The doc's words win here, and they are not the file's: someone edited the doc.
      if (seen(current) !== seen(targetMd) && seen(current) !== seen(baseMd))
        report.push(`${key}: the doc's text differs from the file's (edited in the doc since the synced revision); pull the doc's change or the two stay apart`);
      return;
    }
    const cur = plainAndSpans(current);
    const mer = plainAndSpans(merged.text);
    // Words are found where the doc really has them: its own text and spacing.
    const tok = [...currentPlain.matchAll(/\S+/g)].map((m) => ({ w: m[0], s: m.index, e: m.index + m[0].length }));
    const cw = tok.map((t) => t.w);
    const mw = words(mer.plain);
    if (cw.map(normWord).join(" ") !== words(cur.plain).map(normWord).join(" ")) {
      report.push(`${key}: the doc's text does not read as its own formatting says; sync it by hand`);
      return;
    }
    if (sorted(cur.spans) !== sorted(mer.spans)) {
      // Formatting differs, which a text edit cannot carry: write the block again.
      const made = rewrite?.(escapeFootnotes(merged.text));
      if (made === undefined || typeof made === "string") {
        report.push(`${key}: ${made ?? "changed in the file with formatting the doc cannot take in place; sync it by hand"}`);
      } else rewrites.push(made);
      return;
    }
    const changes = opcodes(cw.map(normWord), mw.map(normWord)).filter((c) => c[0] !== "equal");
    if (!changes.length) return;
    let [lo, hi] = [changes[0]![1], changes.at(-1)![2]];
    let replacement = mw.slice(changes[0]![3], changes.at(-1)![4]);
    if (lo === hi && !cw.length) {
      report.push(`${key}: empty in the doc; sync it by hand`);
      return;
    }
    if (lo === hi) {
      // A pure insertion needs an anchor word.
      if (lo > 0) replacement = [cw[--lo]!, ...replacement];
      else replacement = [...replacement, cw[hi++]!];
    } else if (!replacement.length) {
      // A pure deletion keeps a neighbour, so the new text is not empty.
      if (lo > 0) replacement = [cw[--lo]!];
      else if (hi < cw.length) replacement = [cw[hi++]!];
      else {
        report.push(`${key}: the file empties it; delete the block by hand`);
        return;
      }
    }
    const span = (a: number, b: number) => (b > a ? currentPlain.slice(tok[a]!.s, tok[b - 1]!.e) : "");
    // Widen the quoted words until they are unique.
    let [start, end] = [lo, hi];
    for (;;) {
      const quoted = span(start, end);
      const unique =
        occurrences(currentPlain, quoted) <= 1 &&
        (within !== undefined || flat.reduce((n, [, t]) => n + occurrences(t, quoted), 0) <= 1);
      if (unique || (start === 0 && end === cw.length)) break;
      if (start > 0) start--;
      if (end < cw.length) end++;
    }
    const find = span(start, end);
    if (codeText.some((t) => t.includes(find))) {
      report.push(`${key}: the words to change also appear in a block docsync does not edit; sync it by hand`);
      return;
    }
    const text = [span(start, lo), ...replacement, span(hi, end)].filter(Boolean).join(" ");
    const offset = start ? tok[start]!.s : 0;
    const inside = offset ? Math.max(occurrences(currentPlain.slice(0, offset + find.length - 1), find) - 1, 0) : 0;
    const before = within ? 0 : flat.slice(0, position.get(key)!).reduce((n, [, t]) => n + occurrences(t, find), 0);
    replaces.push([position.get(key)!, {
      op: "replace",
      target: { kind: "find", text: find, nth: before + inside + 1, ...(within ? { within } : {}) },
      with: { from: { kind: "inline", content: text }, as: "text" },
    }]);
  };

  const blockDelete = (id: string): DocOp => ({
    op: "delete",
    target: { kind: "blocks", ids: [id] },
    ifHash: now.hash.get(id),
    ifRev: Number(now.rev ?? 0),
  });

  const textOf = (f: File, i: number) => JSON.stringify(blockTexts(f.lines, f.blocks[i]!));

  for (const [n, id] of [...unitOf].sort((x, y) => x[0] - y[0])) {
    const target = mapping.get(n);
    const b = base.blocks[n]!;
    const fileChanged = target !== undefined && textOf(base, n) !== textOf(file, target);
    if (b.kind === "other") {
      if (target === undefined || fileChanged) report.push(`block ${n}: changed in the file; sync it by hand`);
      continue;
    }
    if (!present.has(id)) {
      if (fileChanged) report.push(`block ${n}: deleted in the doc and changed in the file; left deleted`);
      continue;
    }
    if (target === undefined) {
      if (signatures.get(signature(base, b))! > 1) {
        report.push(`block ${n}: one of several identical blocks is gone from the file; sync it by hand`);
        continue;
      }
      if (now.tag.get(id) === "listItem" && now.kids.get(id)!.some((k) => now.tag.get(k) === "list")) {
        report.push(`block ${n}: a list item with nested items was deleted in the file; sync it by hand`);
        continue;
      }
      const untouched =
        b.kind === "row"
          ? JSON.stringify(now.cells.get(id)) === JSON.stringify(old.cells.get(id))
          : now.md.get(id) === old.md.get(id);
      if (untouched || record === "git") deletes.push(blockDelete(id));
      if (!untouched)
        report.push(`block ${n}: deleted in the file but edited in the doc; the ${record === "git" ? "file" : "doc"} wins`);
      continue;
    }
    if (prefixSignature(b) !== prefixSignature(file.blocks[target]!))
      report.push(`block ${n}: its heading level, list marker, checkbox or indent changed in the file; sync it by hand`);
    const goal = blockTexts(file.lines, file.blocks[target]!);
    if (b.kind === "row") {
      const was = old.cells.get(id)!;
      const is = now.cells.get(id)!;
      if (goal.length !== was.length || is.length !== was.length) {
        report.push(`block ${n}: the row's cells differ in number; edit it by hand`);
        continue;
      }
      const table = now.tableOf.get(id)!;
      const row = now.kids.get(table)!.indexOf(id);
      was.forEach((cell, col) => {
        replaceIn(cell.id, cell.md, goal[col]!, is[col]!.md, is[col]!.plain, { kind: "cell", table, row, col }, (md) => ({
          op: "replace",
          target: { kind: "cell", table, row, col },
          with: { from: { kind: "inline", content: md }, as: "markdown" },
          ifRev: Number(now.rev ?? 0),
        }));
      });
    } else {
      // The doc block that holds the words: the paragraph itself, or a list item's own.
      const holder = now.tag.get(id) === "listItem" ? now.kids.get(id)!.find((k) => now.tag.get(k) === "paragraph")! : id;
      const prefix = b.kind === "heading" ? b.prefix.trim() + " " : "";
      replaceIn(id, old.md.get(id)!, goal[0]!, now.md.get(id)!, now.plain.get(id)!, undefined, (md) =>
        now.quoteOf.has(id) || !now.hash.get(holder) ? "its formatting changed in the file; sync it by hand" : {
          op: "replace",
          target: { kind: "blocks", ids: [holder] },
          ifHash: now.hash.get(holder),
          ifRev: Number(now.rev ?? 0),
          with: { from: { kind: "inline", content: prefix + md }, as: "markdown" },
        });
    }
  }

  const anchors = new Map<number, string>();
  for (const [n, target] of mapping) {
    const id = unitOf.get(n);
    if (id !== undefined && present.has(id)) anchors.set(target, id);
  }
  const isNew = new Set(added);
  const insertAt = (m: number, id: string, side: "after" | "before", source: Record<string, unknown>) =>
    inserts.push([m, { op: "insert", target: { kind: "blocks", ids: [id] }, side, source }]);
  const markdown = (content: string) => ({ as: "markdown", from: { kind: "inline", content } });

  // A block added in the doc and since landed in the file is new on both sides.
  const bornInDoc = new Set(now.order.filter((id) => !old.tag.has(id)));
  // Compared as the words a reader sees, so formatting does not hide a block that landed.
  const docWords = (id: string) => plainAndSpans(now.cells.get(id)?.map((c) => c.md).join(" ") ?? now.md.get(id) ?? "").plain;
  const fileWords = (m: number) => plainAndSpans(blockTexts(file.lines, file.blocks[m]!).join(" ")).plain;
  // A table row can only be a table row.
  const sameShape = (id: string, m: number) => now.cells.has(id) === (file.blocks[m]!.kind === "row");
  const landed = new Map<number, string>();
  // Every exact pair is found before any near one is guessed.
  for (const m of added) {
    const id = [...bornInDoc].find(
      (x) => sameShape(x, m) && alnum(fileWords(m)) !== "" && sameText(docWords(x), fileWords(m)),
    );
    if (id === undefined) continue;
    bornInDoc.delete(id);
    landed.set(m, id);
  }
  const nearly = new Map<number, string>();
  for (const id of bornInDoc) {
    let best: number | undefined;
    let bestRatio = 0.8;
    for (const m of added) {
      if (landed.has(m) || nearly.has(m) || !sameShape(id, m)) continue;
      if (!alnum(docWords(id)) || !alnum(fileWords(m))) continue;
      const r = likeness(alnum(docWords(id)), alnum(fileWords(m)));
      if (r >= bestRatio) [best, bestRatio] = [m, r];
    }
    if (best !== undefined) nearly.set(best, id);
  }
  const inDoc = (m: number) => landed.has(m) || nearly.has(m);
  // Where each file block sits in the doc, so that a new one goes after its neighbour.
  const placed = new Map([...anchors, ...landed, ...nearly]);

  // Moves go in file order, each after the block that precedes it in the file.
  const moveCandidates: { id: string; anchor: string; side: "after" | "before" }[] = [];
  for (const { id, first } of moves) {
    let previous: string | undefined;
    for (let k = first - 1; k >= 0 && previous === undefined; k--) previous = placed.get(k);
    const span = (old.last.get(id)! - old.first.get(id)!) + 1;
    let next: string | undefined;
    for (let k = first + span; k < file.blocks.length && next === undefined; k++) next = placed.get(k);
    const anchor = previous !== undefined ? now.top.get(previous) ?? previous : next !== undefined ? now.top.get(next) ?? next : undefined;
    if (anchor === undefined || anchor === id) continue;
    moveCandidates.push({ id, anchor, side: previous !== undefined ? "after" : "before" });
  }

  // New blocks that follow one another go in together, as one insert, after the doc block
  // that precedes them in the file. They are placed by id, so they never depend on the
  // position or count of anything inserted before them.
  const indentOf = (b: Block) => /^\s*/.exec(b.prefix)![0].length;
  const listy = (k?: Kind) => k === "item" || k === "row";
  const skip = new Set<number>();
  for (const m of added) {
    const b = file.blocks[m]!;
    const members = b.quote ? file.blocks.flatMap((x, i) => (x.quote === b.quote ? [i] : [])) : [];
    const wholeQuote = members.length > 0 && members.every((i) => isNew.has(i));
    const partly = wholeQuote && members.some(inDoc) && !members.every((i) => landed.has(i));
    if (nearly.has(m))
      report.push(`file block ${m}: the doc added a block much like it, with different text; compare them by hand`);
    if (partly && members[0] === m)
      report.push(`file block ${m}: the doc already has part of this new quote; compare them and add the rest by hand`);
    if (inDoc(m) || partly) skip.add(m);
    if (b.kind === "other") {
      report.push(`file block ${m} (other): new in the file and not a paragraph, list or table; add it to the doc by hand`);
      skip.add(m);
    }
  }
  const firstPlacedAfter = (m: number) => {
    for (let k = m + 1; k < file.blocks.length; k++) if (placed.has(k)) return k;
    return undefined;
  };
  const rowCells = (b: Block) => blockTexts(file.lines, b).map((c) => c.trim());
  const rowMd = (cells: string[]) => "| " + cells.map((c) => escapeFootnotes(c).replaceAll("|", "\\|")).join(" | ") + " |";
  const rowJson = (cells: string[]) => ({
    type: "row",
    content: cells.map((c) => {
      const plain = plainAndSpans(c).plain;
      return { type: "cell", content: [{ type: "paragraph", content: [{ type: "text", text: plain }] }] };
    }),
  });
  const addedRun = (m: number) => added.includes(m) && !skip.has(m);
  for (let m = 0; m < file.blocks.length; m++) {
    if (!addedRun(m)) continue;
    let n = m;
    while (addedRun(n + 1)) n++;
    const run = Array.from({ length: n - m + 1 }, (_, i) => m + i);
    let from = m;
    let previous: string | undefined;
    let previousAt = -1;
    for (let k = m - 1; k >= 0 && previous === undefined; k--) {
      previous = placed.get(k);
      previousAt = k;
    }
    const nextAt = firstPlacedAfter(n);
    const next = nextAt === undefined ? undefined : placed.get(nextAt);
    m = n;
    // The new blocks that carry on the list or table of the block before them.
    let lead: number[] = [];
    if (previous !== undefined && now.tag.get(previous) === "listItem") {
      const was = file.blocks[previousAt]!;
      while (from <= n && file.blocks[from]!.kind === "item" && was.kind === "item" && indentOf(file.blocks[from]!) === indentOf(was)) lead.push(from++);
      if (from <= n && file.blocks[from]!.kind === "item" && !lead.length) {
        report.push(`file block ${from} (item): a new list item at another depth than its neighbour; add it to the doc by hand`);
        continue;
      }
    } else if (previous !== undefined && now.tag.get(previous) === "row") {
      let was = file.blocks[previousAt]!;
      while (from <= n && file.blocks[from]!.kind === "row" && was.kind === "row" && file.blocks[from]!.start - was.end <= 1) {
        lead.push(from);
        was = file.blocks[from]!;
        from++;
      }
    }
    const rest = run.filter((i) => i >= from);
    const container = previous === undefined ? undefined : now.top.get(previous) ?? previous;
    if (rest.length && previous !== undefined && listy(now.tag.get(previous) === "row" ? "row" : now.tag.get(previous) === "listItem" ? "item" : undefined) &&
        next !== undefined && (now.top.get(next) ?? next) === container && rest.some((i) => !listy(file.blocks[i]!.kind))) {
      report.push(`file block ${rest[0]}: new text between the items of one list or rows of one table; add it to the doc by hand`);
      continue;
    }
    if (lead.length) {
      const first = file.blocks[lead[0]!]!;
      if (first.kind === "row") {
        const width = now.cells.get(previous!)!.length;
        const rows = lead.map((i) => rowCells(file.blocks[i]!));
        if (rows.some((r) => r.length !== width)) {
          report.push(`file block ${lead[0]}: a new table row with a different number of cells than its table; add it by hand`);
        } else {
          for (const r of rows)
            if (r.some((c) => plainAndSpans(c).spans.length))
              report.push(`file block ${lead[0]}: a new table row (${r[0]!.slice(0, 30)}…) was added without bold, code or link formatting in its cells; apply it by hand`);
          insertAt(lead[0]!, previous!, "after", {
            as: "blocks", from: { kind: "inline", content: rows.map(rowJson) },
          });
        }
      } else {
        const lines = lead.map((i) => file.blocks[i]!.prefix.trimStart() + escapeFootnotes(blockTexts(file.lines, file.blocks[i]!)[0]!));
        insertAt(lead[0]!, previous!, "after", markdown(lines.join("\n")));
      }
    }
    if (!rest.length) continue;
    // The rest becomes Markdown of its own, tables with a header and a rule.
    let md = "";
    let last: Block | undefined;
    for (let i = 0; i < rest.length; i++) {
      const j = rest[i]!;
      const b = file.blocks[j]!;
      if (b.quote) {
        const members = file.blocks.flatMap((x, q) => (x.quote === b.quote ? [q] : []));
        if (members[0] !== j) continue;
        md += (md ? "\n\n" : "") + members.map((q) => "> " + escapeFootnotes(blockTexts(file.lines, file.blocks[q]!)[0]!)).join("\n>\n");
        last = b;
        continue;
      }
      const tight = last && ((last.kind === "item" && b.kind === "item") || (last.kind === "row" && b.kind === "row" && b.start - last.end <= 1));
      md += md ? (tight ? "\n" : "\n\n") : "";
      if (b.kind === "row") {
        const cells = rowCells(b);
        md += rowMd(cells);
        if (!tight) md += "\n" + rowMd(cells.map(() => "---"));
      } else if (b.kind === "item") md += b.prefix.trimEnd() + " " + escapeFootnotes(blockTexts(file.lines, b)[0]!);
      else if (b.kind === "heading") md += b.prefix.trim() + " " + escapeFootnotes(blockTexts(file.lines, b)[0]!);
      else md += escapeFootnotes(blockTexts(file.lines, b)[0]!);
      last = b;
    }
    if (previous !== undefined) insertAt(rest[0]!, container!, "after", markdown(md));
    else if (next !== undefined) insertAt(rest[0]!, now.top.get(next) ?? next, "before", markdown(md));
    else report.push(`file block ${rest[0]}: new, with nothing in the doc to anchor to; add it by hand`);
  }

  // Deleting every row of a table, or paragraph of a quote, deletes the whole block.
  const groups = new Map<string, DocOp[]>();
  const idOf = (d: DocOp) => (d.target as { ids: string[] }).ids[0]!;
  for (const d of deletes) {
    const parent = now.tableOf.get(idOf(d)) ?? now.quoteOf.get(idOf(d)) ?? "";
    groups.set(parent, [...(groups.get(parent) ?? []), d]);
  }
  const finalDeletes: DocOp[] = [];
  for (const [parent, group] of groups) {
    const gone = new Set(group.map(idOf));
    const members = parent ? now.kids.get(parent)! : [];
    if (!parent) finalDeletes.push(...group);
    else if (members.every((k) => gone.has(k))) finalDeletes.push(blockDelete(parent));
    else if (now.tag.get(parent) === "table" && gone.has(members[0]!)) {
      report.push(`table ${parent}: the file removes its header row but keeps other rows; sync it by hand`);
      finalDeletes.push(...group.filter((d) => idOf(d) !== members[0]));
    } else finalDeletes.push(...group);
  }
  const lastFirst = (list: [number, DocOp][]) => list.sort((x, y) => y[0] - x[0]).map((x) => x[1]);
  // A block already where it belongs, once the deletes are done, is not moved: the doc refuses a no-op.
  const gone = new Set(finalDeletes.flatMap((d) => (d.target as { ids: string[] }).ids));
  const sequence = now.kids.get("root")!.filter((x) => !gone.has(x));
  const moveOps: DocOp[] = [];
  for (const { id, anchor, side } of moveCandidates) {
    const at = sequence.indexOf(id);
    const to = sequence.indexOf(anchor);
    if (at < 0 || to < 0) continue;
    if (side === "after" ? at === to + 1 : at === to - 1) continue;
    moveOps.push({ op: "move", target: { kind: "blocks", ids: [id] }, to: { target: { kind: "blocks", ids: [anchor] }, side } });
    sequence.splice(at, 1);
    sequence.splice(sequence.indexOf(anchor) + (side === "after" ? 1 : 0), 0, id);
  }
  const ops = [...lastFirst(replaces), ...finalDeletes, ...moveOps, ...lastFirst(inserts)];
  return { rev: now.rev, ops, rewrites, report };
}
