// A small model of how the Claude Docs server applies `update` ops, enough to check
// that doc-ops carries every change of a file into a doc. It is a test double, not a
// reimplementation of the server: it takes the ops docsync emits and nothing else.
import { Doc, type DocOp } from "../src/claude-docs.ts";
import { plainAndSpans } from "../src/markers.ts";
import { blockSource, parse, splitCells, splitFrontMatter, words, type Block } from "../src/markdown.ts";

type Node = { id: string; pid?: string; tag: string; heading?: boolean; text?: string; cells?: string[]; kids: Node[] };
export type Unit = [kind: string, text: string];

const alnum = (t: string) => (t.match(/[\p{L}\p{N}]/gu) ?? []).join("");
let serial = 0;
const fresh = () => `new.${++serial}`;

export class Model {
  root: Node[] = [];
  rev = 0;
  constructor(xml: string) {
    const doc = new Doc(xml);
    const build = (id: string): Node => {
      const tag = doc.tag.get(id)!;
      const node: Node = { id, tag, kids: [] };
      if (doc.attrs.get(id)?.heading) node.heading = true;
      if (tag === "listItem") node.pid = doc.kids.get(id)!.find((k) => doc.tag.get(k) === "paragraph");
      if (tag === "row") node.cells = doc.cells.get(id)!.map((c) => c.plain);
      else if (tag === "paragraph" || tag === "listItem") node.text = doc.plain.get(id) ?? "";
      for (const k of doc.kids.get(id)!) {
        if (tag === "row") continue;
        if (tag === "listItem" && doc.tag.get(k) === "paragraph") continue;
        node.kids.push(build(k));
      }
      return node;
    };
    this.root = doc.kids.get("root")!.map(build);
  }

  private find(id: string, list = this.root): { list: Node[]; at: number } | undefined {
    for (let i = 0; i < list.length; i++) {
      if (list[i]!.id === id || list[i]!.pid === id) return { list, at: i };
      const inner = this.find(id, list[i]!.kids);
      if (inner) return inner;
    }
    return undefined;
  }

  /** Every text a `find` can match, in document order. */
  private texts(): { text: string; set: (t: string) => void; cell?: [string, number, number] }[] {
    const out: ReturnType<Model["texts"]> = [];
    const walk = (list: Node[]) => {
      for (const n of list) {
        if (n.tag === "table") {
          n.kids.forEach((row, r) => row.cells!.forEach((c, col) => out.push({
            text: c, set: (t) => (row.cells![col] = t), cell: [n.id, r, col],
          })));
        } else if (n.text !== undefined) out.push({ text: n.text, set: (t) => (n.text = t) });
        if (n.tag !== "table") walk(n.kids);
      }
    };
    walk(this.root);
    return out;
  }

  private nodes(md: string): Node[] {
    const { lines, blocks } = parse(md);
    const out: Node[] = [];
    let list: Node | undefined;
    let table: Node | undefined;
    let quote: Node | undefined;
    const text = (b: Block) => plainAndSpans(words(blockSource(lines, b)).join(" ")).plain;
    for (const b of blocks) {
      if (b.kind !== "item") list = undefined;
      if (b.kind !== "row") table = undefined;
      if (b.kind !== "quote") quote = undefined;
      if (b.kind === "item") {
        if (!list) out.push((list = { id: fresh(), tag: "list", kids: [] }));
        list.kids.push({ id: fresh(), tag: "listItem", text: text(b), kids: [] });
      } else if (b.kind === "row") {
        if (!table) out.push((table = { id: fresh(), tag: "table", kids: [] }));
        const cells = splitCells(lines[b.start]!).cells.map((c) => plainAndSpans(c.trim()).plain);
        table.kids.push({ id: fresh(), tag: "row", cells, kids: [] });
      } else if (b.kind === "quote") {
        if (!quote) out.push((quote = { id: fresh(), tag: "blockquote", kids: [] }));
        quote.kids.push({ id: fresh(), tag: "paragraph", text: text(b), kids: [] });
      } else if (b.kind === "heading") {
        out.push({ id: fresh(), tag: "paragraph", heading: true, text: plainAndSpans(words(blockSource(lines, b)).join(" ").replace(/\s+#+$/, "")).plain, kids: [] });
      } else out.push({ id: fresh(), tag: "paragraph", text: text(b), kids: [] });
    }
    return out;
  }

  apply(ops: DocOp[]): void {
    for (const op of ops) {
      const target = op.target as Record<string, unknown>;
      if (op.op === "replace" && target.kind === "find") {
        const needle = target.text as string;
        const nth = (target.nth as number | undefined) ?? 1;
        const within = target.within as { table: string; row: number; col: number } | undefined;
        const texts = this.texts().filter((t) => !within || (t.cell && t.cell[0] === within.table && t.cell[1] === within.row && t.cell[2] === within.col));
        let seen = 0;
        let done = false;
        for (const t of texts) {
          // The doc matches a quoted phrase without regard to case, across the whole doc.
          const lower = t.text.toLowerCase();
          for (let at = lower.indexOf(needle.toLowerCase()); at >= 0 && !done; at = lower.indexOf(needle.toLowerCase(), at + 1)) {
            if (++seen === nth) {
              const content = ((op.with as Record<string, unknown>).from as { content: string }).content;
              t.set(t.text.slice(0, at) + content + t.text.slice(at + needle.length));
              done = true;
            }
          }
          if (done) break;
        }
        if (!done) throw new Error(`find_none: ${JSON.stringify(needle)} (nth ${nth})`);
      } else if (op.op === "replace" && target.kind === "cell") {
        const table = this.find(target.table as string)!.list[this.find(target.table as string)!.at]!;
        const content = ((op.with as Record<string, unknown>).from as { content: string }).content;
        table.kids[target.row as number]!.cells![target.col as number] = plainAndSpans(content).plain;
      } else if (op.op === "replace" && target.kind === "blocks") {
        const ids = target.ids as string[];
        const spot = this.find(ids[0]!);
        if (!spot) throw new Error(`block_gone ${ids[0]}`);
        const node = spot.list[spot.at]!;
        const content = ((op.with as Record<string, unknown>).from as { content: string }).content;
        node.text = plainAndSpans(content.replace(/^#+\s+/, "")).plain;
        // A listItem holds its paragraph's text.
      } else if (op.op === "delete") {
        for (const id of (target.ids as string[])) {
          const spot = this.find(id);
          if (!spot) throw new Error(`block_gone ${id}`);
          spot.list.splice(spot.at, 1);
        }
        this.root = this.root.filter((n) => !((n.tag === "list" || n.tag === "table" || n.tag === "blockquote") && n.kids.length === 0));
        const prune = (list: Node[]) => {
          for (const n of list) {
            n.kids = n.kids.filter((k) => !(k.tag === "list" && k.kids.length === 0));
            prune(n.kids);
          }
        };
        prune(this.root);
      } else if (op.op === "move") {
        const spot = this.find((target.ids as string[])[0]!);
        if (!spot) throw new Error(`block_gone ${(target.ids as string[])[0]}`);
        const to = op.to as { target: { ids: string[] }; side: string };
        const near = this.find(to.target.ids[0]!);
        if (!near) throw new Error(`block_gone ${to.target.ids[0]}`);
        if (near.list === spot.list && near.at + (to.side === "before" ? -1 : 1) === spot.at) throw new Error("no_op: already there");
        const [node] = spot.list.splice(spot.at, 1);
        const at = this.find(to.target.ids[0]!)!;
        at.list.splice(at.at + (to.side === "before" ? 0 : 1), 0, node!);
      } else if (op.op === "insert") {
        const spot = this.find((target.ids as string[])[0]!);
        if (!spot) throw new Error(`block_gone ${(target.ids as string[])[0]}`);
        const source = op.source as { as: string; from: { content: unknown } };
        let made: Node[];
        if (source.as === "blocks") {
          made = (source.from.content as { content: { content: { content: { text: string }[] }[] }[] }[]).map((r) => ({
            id: fresh(), tag: "row", kids: [], cells: r.content.map((c) => c.content[0]!.content.map((t) => t.text).join("")),
          }));
          if (spot.list[spot.at]!.tag !== "row") throw new Error("rows go after a row");
        } else {
          made = this.nodes(source.from.content as string);
          const anchor = spot.list[spot.at]!;
          // Items go beside an item: into its list.
          if (anchor.tag !== "listItem" && made.some((n) => n.tag === "list") && false) throw new Error("unreachable");
          if (anchor.tag === "listItem") {
            if (made.length !== 1 || made[0]!.tag !== "list") throw new Error("only items go after an item");
            made = made[0]!.kids;
          }
        }
        spot.list.splice(spot.at + (op.side === "before" ? 0 : 1), 0, ...made);
      } else throw new Error(`unsupported op ${JSON.stringify(op).slice(0, 80)}`);
    }
    this.rev++;
  }

  /** The doc as a read prints it now (words only), so doc-ops can be run again on it. */
  xml(): string {
    const e = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;");
    const para = (n: Node, id = n.id) =>
      `<paragraph id='${id}' h='${(n.text ?? "").length.toString(16).padStart(4, "0")}${"0".repeat(4)}'${n.heading ? " heading='2'" : ""}><text id='${id}.t'>${e(n.text ?? "")}</text></paragraph>`;
    const one = (n: Node): string => {
      if (n.tag === "table")
        return `<table id='${n.id}' h='tbl00000'>${n.kids.map((r) => `<row id='${r.id}' h='row00000'>${r.cells!.map((c, i) => `<cell id='${r.id}.c${i}'><paragraph id='${r.id}.p${i}'><text id='${r.id}.x${i}'>${e(c)}</text></paragraph></cell>`).join("")}</row>`).join("")}</table>`;
      if (n.tag === "list") return `<list id='${n.id}' h='lst00000' kind='bullet'>${n.kids.map(one).join("")}</list>`;
      if (n.tag === "listItem")
        return `<listItem id='${n.id}' h='itm00000'>${para({ ...n, heading: false }, `${n.id}.p`)}${n.kids.map(one).join("")}</listItem>`;
      if (n.tag === "blockquote") return `<blockquote id='${n.id}' h='quo00000'>${n.kids.map(one).join("")}</blockquote>`;
      return para(n);
    };
    return `<doc node='fixture' rev='${8 + this.rev}'>${this.root.map(one).join("")}</doc>`;
  }

  units(): Unit[] {
    const out: Unit[] = [];
    const walk = (list: Node[], inQuote = false) => {
      for (const n of list) {
        if (n.tag === "table") n.kids.forEach((r) => out.push(["row", r.cells!.map((c) => alnum(c)).join(" | ")]));
        else if (n.tag === "listItem") {
          out.push(["item", alnum(n.text ?? "")]);
          walk(n.kids);
        } else if (n.tag === "paragraph") out.push([inQuote ? "quote" : n.heading ? "heading" : "paragraph", alnum(n.text ?? "")]);
        else walk(n.kids, n.tag === "blockquote");
      }
    };
    walk(this.root);
    return out;
  }
}

/** The file's blocks as the same kind and letters-and-digits pairs. */
export function fileUnits(text: string): Unit[] {
  const { lines, blocks } = parse(splitFrontMatter(text)[1]);
  return blocks.filter((b) => b.kind !== "other").map((b): Unit => {
    if (b.kind === "row") return ["row", splitCells(lines[b.start]!).cells.map((c) => alnum(plainAndSpans(c.trim().replaceAll("\\|", "|")).plain)).join(" | ")];
    const t = words(blockSource(lines, b)).join(" ").replace(b.kind === "heading" ? /\s+#+$/ : /$^/, "");
    return [b.kind, alnum(plainAndSpans(t).plain)];
  });
}
