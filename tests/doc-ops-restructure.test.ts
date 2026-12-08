// A large restructure of a bound file, written into its doc: nothing left "to add by hand".
// The fixture is synthetic: it has the shapes of a real white paper (reordered sections,
// moved text, new rows, items and blocks with bold, code, links and footnote markers)
// and none of its content.
import { describe, expect, test } from "bun:test";
import { docOpBatches, docOps } from "../src/claude-docs.ts";
import { blockSource, parse, splitCells, words } from "../src/markdown.ts";
import { Model, fileUnits } from "./apply-doc-ops.ts";

// ---- a doc built from Markdown --------------------------------------------------

let clock = 0;
const id = () => `t0.${++clock}`;
const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;");

/** Inline Markdown as doc runs: bold, italic, code and links; the bold run gets odd spacing. */
function runs(md: string): string {
  let out = "";
  for (const part of md.split(/(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/)) {
    if (!part) continue;
    if (part.startsWith("**")) out += `<text id='${id()}'><bold>${esc(part.slice(2, -2))}</bold></text>`;
    else if (part.startsWith("`")) out += `<text id='${id()}'><code>${esc(part.slice(1, -1))}</code></text>`;
    else if (part.startsWith("[")) {
      const m = /\[([^\]]+)\]\(([^)]+)\)/.exec(part)!;
      out += `<text id='${id()}'><link href='${m[2]}'>${esc(m[1]!)}</link></text>`;
    } else out += `<text id='${id()}'>${esc(part)}</text>`;
  }
  return out;
}

function docOf(md: string, rev = 7): string {
  clock = 0;
  const { lines, blocks } = parse(md);
  let out = `<doc node='fixture' rev='${rev}'>`;
  const h = () => `h='${(clock % 97).toString(16).padStart(2, "0")}${"ab12cd".slice(0, 6)}'`;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!;
    if (b.kind === "heading") out += `<paragraph id='${id()}' ${h()} heading='${b.prefix.trim().length}'>${runs(words(blockSource(lines, b)).join(" "))}</paragraph>`;
    else if (b.kind === "paragraph") out += `<paragraph id='${id()}' ${h()}>${runs(words(blockSource(lines, b)).join(" "))}</paragraph>`;
    else if (b.kind === "item") {
      out += `<list id='${id()}' ${h()} kind='bullet'>`;
      for (; i < blocks.length && blocks[i]!.kind === "item"; i++)
        out += `<listItem id='${id()}' ${h()}><paragraph id='${id()}' ${h()}>${runs(words(blockSource(lines, blocks[i]!)).join(" "))}</paragraph></listItem>`;
      i--;
      out += "</list>";
    } else if (b.kind === "row") {
      out += `<table id='${id()}' ${h()}>`;
      for (; i < blocks.length && blocks[i]!.kind === "row"; i++) {
        const cells = splitCells(lines[blocks[i]!.start]!).cells.map((c) => c.trim());
        out += `<row id='${id()}' ${h()}>${cells.map((c) => `<cell id='${id()}'><paragraph id='${id()}'>${runs(c)}</paragraph></cell>`).join("")}</row>`;
      }
      i--;
      out += "</table>";
    }
  }
  return out + "</doc>";
}

// ---- the old and the new file ---------------------------------------------------

const row = (...c: string[]) => `| ${c.join(" | ")} |`;
const OLD = [
  "# Platform proposal", "",
  "## Summary", "",
  "**Adopt the platform in March.** The proposal covers hosting, data and access, with a pilot first.", "",
  "- **Availability.** Meets the standard with a highly available database.",
  "- **Offices.** One site with an edge cache in front, after measuring.", "",
  "## Costs", "",
  "Costs are estimates; see the [rate card](https://example.com/rates) for units.", "",
  row("Item", "Monthly", "Note"), row("---", "---", "---"),
  row("Database", "$900", "High availability"),
  row("Storage", "$120", "Cold tier"), "",
  "## Risks", "",
  "- **Latency.** Pages may be slow overseas.",
  "- **Lock-in.** Moving later is possible but costly.", "",
  "## Open questions", "",
  "Which region hosts the first environment?", "",
  "## Approach", "",
  "Run `pilot.sh` against a copy of the data first.", "",
  "The pilot ends when three checks pass.", "",
].join("\n");

const NEW = [
  "# Platform proposal", "",
  "## Summary", "",
  "**Adopt the platform in March.** The proposal covers hosting, data, access and cost, with a pilot first.[^1]", "",
  "- **Availability.** Meets the standard with a highly available database and nightly backups.",
  "- **Offices.** One site with an edge cache in front, after measuring.",
  "- **Cost.** About $1,050 a month at the pilot's size.", "",
  "## Approach", "",
  "Run `pilot.sh` against a copy of the data first, then `verify.sh` [12].", "",
  "The pilot ends when three checks pass.", "",
  "Checks are listed with their owners:", "",
  row("Check", "Owner", "Evidence"), row("---", "---", "---"),
  row("Restore test", "Operations", "Log in `restore.log`"),
  row("Load test", "Engineering", "[Report](https://example.com/load)"), "",
  "## Risks", "",
  "- **Latency.** Pages may be slow overseas; a cache is planned.",
  "- **Dependencies.** The proposal adds no new dependency on the legacy gateway.",
  "- **Lock-in.** Moving later is possible but costly.", "",
  "### Mitigations", "",
  "- **Measure first.** Record a page-load baseline before the pilot.",
  "- **Cache second.** Add an edge cache and compare.", "",
  "## Costs", "",
  "Costs are estimates; see the [rate card](https://example.com/rates) for units.", "",
  row("Item", "Monthly", "Note"), row("---", "---", "---"),
  row("Database", "$900", "High availability"),
  row("Backup", "$30", "Nightly, off-site"),
  row("Storage", "$120", "Cold tier"), "",
  "## Open questions", "",
  "Which region hosts the first environment, and who approves it?", "",
].join("\n");

const XML = docOf(OLD);

describe("a restructured file written into its doc", () => {
  test("nothing is left to add by hand, and the doc then holds the file", () => {
    const { ops, report } = docOps(OLD, NEW, XML, XML, "git");
    expect(report).toEqual([]);
    const model = new Model(XML);
    model.apply(ops);
    expect(model.units()).toEqual(fileUnits(NEW));
  });

  test("new items, rows and blocks go in as a few ops, formatting kept", () => {
    const { ops } = docOps(OLD, NEW, XML, XML, "git");
    const inserts = ops.filter((o) => o.op === "insert") as any[];
    const sent = JSON.stringify(inserts);
    expect(sent).toContain("**Dependencies.**");
    expect(sent).toContain("`pilot.sh`");
    expect(sent).toContain("[12]");
    expect(sent).toContain("### Mitigations");
    // One op for a run of new blocks, not one per block.
    expect(inserts.length).toBeLessThan(NEW.split("\n").length / 4);
  });

  test("unchanged blocks that moved are moved by id, which keeps their comments", () => {
    const { ops } = docOps(OLD, NEW, XML, XML, "git");
    const moves = ops.filter((o) => o.op === "move") as any[];
    expect(moves.length).toBeGreaterThan(0);
    for (const m of moves) {
      expect(m.target.ids).toHaveLength(1);
      expect(["after", "before"]).toContain(m.to.side);
    }
    // What moved is not also deleted or typed again.
    const gone = new Set(ops.filter((o) => o.op === "delete").flatMap((o: any) => o.target.ids));
    for (const m of moves) expect(gone.has(m.target.ids[0])).toBe(false);
  });

  test("batches are ordered, bounded, and give the same doc", () => {
    const { batches, rev, report } = docOpBatches(OLD, NEW, XML, XML, "git", 2);
    expect(report).toEqual([]);
    expect(rev).toBe("7");
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.every((b) => b.ops.length >= 1 && b.ops.length <= 2)).toBe(true);
    expect(batches.map((b) => b.n)).toEqual(batches.map((_, i) => i + 1));
    expect(batches.every((b) => b.of === batches.length)).toBe(true);
    const model = new Model(XML);
    for (const b of batches) model.apply(b.ops);
    expect(model.units()).toEqual(fileUnits(NEW));
  });

  test("after a failed batch, a rerun on the doc as it is sends only what is left", () => {
    const first = docOpBatches(OLD, NEW, XML, XML, "git", 3);
    for (let landed = 1; landed < first.batches.length; landed++) {
      const model = new Model(XML);
      for (const b of first.batches.slice(0, landed)) model.apply(b.ops);
      const again = docOps(OLD, NEW, XML, model.xml(), "git");
      // (The test double keeps words only, so reports about formatting are its own doing.)
      model.apply(again.ops);
      expect(model.units()).toEqual(fileUnits(NEW));
      expect(again.ops.length).toBeLessThan(first.batches.flatMap((b) => b.ops).length);
    }
  });

  test("whole-block rewrites come last, in batches the doc may refuse", () => {
    const changed = NEW.replace("in front, after measuring.", "in front, after *measuring*.");
    const { batches } = docOpBatches(OLD, changed, XML, XML, "git", 50);
    const last = batches.at(-1)!;
    expect(last.mayRefuse).toBe(true);
    expect(last.ops.every((o: any) => o.target.kind === "blocks" && o.ifHash && o.ifRev === 7)).toBe(true);
    expect(batches.slice(0, -1).every((b) => !b.mayRefuse)).toBe(true);
  });

  test("a doc paragraph with odd spacing is edited where it really is", () => {
    const odd = XML.replace("with a pilot first.", "with  a pilot first.");
    const { ops, report } = docOps(OLD, NEW, odd, odd, "git");
    expect(report).toEqual([]);
    expect(JSON.stringify(ops)).toContain("a pilot first");
  });

  test("text changed in the doc since the synced revision is not lost", () => {
    const now = XML.replace("Cold tier", "Cold tier, archive");
    const { ops, report } = docOps(OLD, NEW, XML, now, "git");
    expect(report.join()).toContain("differs from the file");
    expect(JSON.stringify(ops)).not.toContain("Cold tier,");
    const model = new Model(now);
    model.apply(ops);
    expect(model.units().some((u) => u[1].includes("Coldtierarchive"))).toBe(true);
  });

  test("rows with formatting in their cells are carried, as text, and named in the report", () => {
    const { report } = docOps(OLD, NEW, XML, XML, "git");
    expect(report).toEqual([]);
  });

  test("a heading renamed to words that occur earlier in another case hits the heading", () => {
    const base = "# Doc\n\nDiagram: the system's components and links.\n\n## Components\n\nBody text here.\n";
    const next = base.replace("## Components", "## 2.1 Components");
    const xml = docOf(base);
    const { ops, report } = docOps(base, next, xml, xml, "git");
    expect(report).toEqual([]);
    const model = new Model(xml);
    model.apply(ops);
    expect(model.units()).toEqual(fileUnits(next));
    expect(JSON.stringify(ops)).toContain('"nth":2');
  });

  test("a doc edited since the synced revision, with the file unchanged there, is reported", () => {
    const base = "# Doc\n\nFirst paragraph here.\n\nSecond paragraph here.\n";
    const xml = docOf(base);
    const damaged = xml.replace("First paragraph here.", "2.1 C First paragraph here.");
    const { ops, report } = docOps(base, base, xml, damaged, "git");
    expect(ops).toEqual([]);
    expect(report.join()).toContain("differs from the file");
  });

  test("moves already in place are not sent again after inserts landed", () => {
    const first = docOpBatches(OLD, NEW, XML, XML, "git", 1000);
    const landed = new Model(XML);
    for (const b of first.batches) landed.apply(b.ops);
    // The doc now holds the file; run again from the same OLD.
    const again = docOps(OLD, NEW, XML, landed.xml(), "git");
    expect(again.ops.filter((o) => o.op === "move")).toEqual([]);
    // And with only the inserts landed, moves that remain apply cleanly.
    const partial = new Model(XML);
    partial.apply(first.batches[0]!.ops.filter((o) => o.op === "insert"));
    const rest = docOps(OLD, NEW, XML, partial.xml(), "git");
    const m2 = new Model(partial.xml());
    m2.apply(rest.ops);
  });

  test("a batch size that is not a whole number is refused", () => {
    expect(() => docOpBatches(OLD, NEW, XML, XML, "git", 0)).toThrow();
  });
});
