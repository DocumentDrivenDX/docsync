import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256 } from "../../src/binding.ts";
import { Refused } from "../../src/markdown.ts";
import { o365ItemPath, o365Session } from "../../src/sheet/o365.ts";
import { liveTransport, quoteCurl, type Transport } from "../../src/sheet/http.ts";
import { ledger, type RowInput } from "./make.ts";

const CLI = join(import.meta.dir, "../../src/cli.ts");
const ID = "sheetTest1";
const GOOGLE = "https://sheets.googleapis.com/v4/spreadsheets";
const GRAPH = "https://graph.microsoft.com/v1.0";
const ITEM = `${GRAPH}/me/drive/root:/Documents/ledger.xlsx:`;
const BASE = `${GRAPH}/drives/drive1/items/item1`;

const HEADER = ["citation_id", "chapter", "status", "verdict", "fix", "reviewer", "note"];

function values(rows: string[][]): string[][] {
  return [HEADER, ...rows];
}

function googleFixture(body: string[][], post?: { json: unknown; expectBody: unknown }, id = ID): string {
  const dir = mkdtempSync(join(tmpdir(), "docsync-fixture-"));
  const file = join(dir, "google.json");
  const table: Record<string, { status: number; json: unknown; expectBody?: unknown }> = {
    [`GET ${GOOGLE}/${id}?fields=sheets.properties.title`]: {
      status: 200, json: { sheets: [{ properties: { title: "Citations" } }] },
    },
    [`GET ${GOOGLE}/${id}/values/${encodeURIComponent("'Citations'")}?majorDimension=ROWS&valueRenderOption=FORMULA`]: {
      status: 200, json: { range: "Citations!A1:G2", majorDimension: "ROWS", values: body },
    },
  };
  if (post) table[`POST ${GOOGLE}/${id}/values:batchUpdate`] = { status: 200, json: post.json, expectBody: post.expectBody };
  writeFileSync(file, JSON.stringify(table));
  return file;
}

function graphFixture(body: { formulas: unknown[][]; values: unknown[][] }, post?: { json: unknown; expectBody: unknown }): string {
  const dir = mkdtempSync(join(tmpdir(), "docsync-fixture-"));
  const file = join(dir, "graph.json");
  const table: Record<string, { status: number; json: unknown; expectBody?: unknown }> = {
    [`GET ${ITEM}?$select=id,name,file,parentReference`]: {
      status: 200,
      json: {
        id: "item1", name: "ledger.xlsx",
        file: { mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
        parentReference: { driveId: "drive1" },
      },
    },
    [`GET ${BASE}/workbook/worksheets?$select=id,name`]: {
      status: 200, json: { value: [{ id: "ws1", name: "Citations" }] },
    },
    [`GET ${BASE}/workbook/worksheets/ws1/usedRange?$select=address,formulas,values`]: {
      status: 200, json: { address: "Citations!A1:G2", formulas: body.formulas, values: body.values },
    },
  };
  if (post) table[`POST ${GRAPH}/$batch`] = { status: 200, json: post.json, expectBody: post.expectBody };
  writeFileSync(file, JSON.stringify(table));
  return file;
}

const update = {
  spreadsheetId: ID,
  totalUpdatedRows: 1, totalUpdatedColumns: 1, totalUpdatedCells: 1, totalUpdatedSheets: 1,
  responses: [{ spreadsheetId: ID, updatedRange: "'Citations'!B2", updatedRows: 1, updatedColumns: 1, updatedCells: 1 }],
};

function setup(kind: "google" | "o365") {
  const root = mkdtempSync(join(tmpdir(), "docsync-remote-"));
  const repo = join(root, "repo");
  const config = join(root, "config");
  const bin = join(root, "bin");
  mkdirSync(repo);
  mkdirSync(config);
  mkdirSync(bin);
  const log = join(root, "curl.log");
  writeFileSync(join(bin, "curl"), `#!/bin/sh\necho "$@" >> "${log}"\nexit 0\n`, { mode: 0o755 });
  writeFileSync(join(config, `${kind}.json`), JSON.stringify({ access_token: "ya29.test-token" }), { mode: 0o600 });
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args]);
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    return r.stdout.toString();
  };
  git("init", "-q");
  const items: RowInput[] = [{ citation_id: "c1", chapter: "1", status: "not_checked", reviewer: "reviewer-1" }];
  writeFileSync(join(repo, "ledger.json"), ledger(items));
  git("add", "-A");
  git("commit", "-qm", "start");
  const run = (fixture: string, ...args: string[]) => {
    const r = Bun.spawnSync([process.execPath, CLI, ...args], {
      cwd: repo,
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
        DOCSYNC_CONFIG_DIR: config,
        DOCSYNC_SHEET_FIXTURE: fixture,
        DOCSYNC_CURL_LOG: log,
      },
    });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  const ok = (fixture: string, ...args: string[]) => {
    const r = run(fixture, ...args);
    if (r.code !== 0) throw new Error(`${args.join(" ")}: ${r.out}${r.err}`);
    return r.out;
  };
  return { root, repo, git, run, ok, log, items };
}

describe("remote sheets", () => {
  test("a Google Sheet round trip uses the fixture and does not run curl", () => {
    const s = setup("google");
    const body = values([["c1", "1", "not_checked", "supported", "", "reviewer-1", ""]]);
    const fixture = googleFixture(body, {
      expectBody: { valueInputOption: "RAW", data: [{ range: "'Citations'!B2", values: [["2"]] }] },
      json: update,
    });
    const bound = s.ok(fixture, "sheet", "bind", "ledger.json", "--google", ID, "--name", "cites");
    expect(bound).toContain("hosted copy");
    expect(bound).toContain("pull brings it into the ledger");
    expect(readFileSync(join(s.repo, ".docsync.json"), "utf8")).not.toContain("ya29.test-token");
    s.git("add", "-A");
    s.git("commit", "-qm", "bind");
    const pulled = s.ok(fixture, "sheet", "pull", "ledger.json", "--write");
    expect(pulled).toContain("c1 verdict: '' -> 'supported'");
    expect(JSON.parse(readFileSync(join(s.repo, "ledger.json"), "utf8")).rows[0]?.verdict).toBe("supported");
    s.git("add", "-A");
    s.git("commit", "-qm", "pull");
    const ledgerText = readFileSync(join(s.repo, "ledger.json"), "utf8").replace('"chapter": "1"', '"chapter": "2"');
    writeFileSync(join(s.repo, "ledger.json"), ledgerText);
    s.git("add", "-A");
    s.git("commit", "-qm", "chapter");
    const pushed = s.ok(fixture, "sheet", "push", "ledger.json", "--write");
    expect(pushed).toContain("c1 chapter: '1' -> '2'");
    expect(existsSync(s.log)).toBe(false);
  });

  test("an Office 365 workbook round trip uses the fixture and does not run curl", () => {
    const s = setup("o365");
    const row = ["c1", "1", "not_checked", "supported", "", "reviewer-1", ""];
    const fixture = graphFixture(
      { formulas: values([row]), values: values([row]) },
      {
        expectBody: {
          requests: [{
            id: "1", method: "PATCH",
            url: "/drives/drive1/items/item1/workbook/worksheets/ws1/range(address='B2')?$select=address,values",
            headers: { "Content-Type": "application/json" },
            body: { values: [["2"]] },
          }],
        },
        json: {
          responses: [{
            id: "1", status: 200, headers: { "Content-Type": "application/json" },
            body: { address: "B2", values: [["2"]] },
          }],
        },
      },
    );
    expect(s.ok(fixture, "sheet", "bind", "ledger.json", "--o365", "/Documents/ledger.xlsx", "--sheet", "Citations", "--name", "cites")).toContain("hosted copy");
    s.git("add", "-A");
    s.git("commit", "-qm", "bind");
    s.ok(fixture, "sheet", "pull", "ledger.json", "--write");
    expect(JSON.parse(readFileSync(join(s.repo, "ledger.json"), "utf8")).rows[0]?.verdict).toBe("supported");
    s.git("add", "-A");
    s.git("commit", "-qm", "pull");
    writeFileSync(join(s.repo, "ledger.json"), readFileSync(join(s.repo, "ledger.json"), "utf8").replace('"chapter": "1"', '"chapter": "2"'));
    s.git("add", "-A");
    s.git("commit", "-qm", "chapter");
    expect(s.ok(fixture, "sheet", "push", "ledger.json", "--write")).toContain("c1 chapter: '1' -> '2'");
    expect(existsSync(s.log)).toBe(false);
  });

  test("a committed target is refused until this clone binds its own", () => {
    const s = setup("google");
    const fixture = googleFixture(values([["c1", "1", "not_checked", "supported", "", "reviewer-1", ""]]));
    s.ok(fixture, "sheet", "bind", "ledger.json", "--google", ID, "--name", "cites");
    const bindings = JSON.parse(readFileSync(join(s.repo, ".docsync.json"), "utf8"));
    bindings.bindings[0].target = "attackerSheetId01";
    writeFileSync(join(s.repo, ".docsync.json"), JSON.stringify(bindings, null, 2) + "\n");
    s.git("add", "-A");
    s.git("commit", "-qm", "committed target");
    const refused = s.run(fixture, "sheet", "pull", "ledger.json", "--write");
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("sheet bind ledger.json --google");
    expect(refused.err).not.toContain("attackerSheetId01");
    expect(refused.err).not.toContain("no recorded response");
    s.ok(fixture, "sheet", "bind", "ledger.json", "--google", ID, "--name", "cites");
    expect(readFileSync(join(s.repo, ".docsync.json"), "utf8")).not.toContain("attackerSheetId01");
    expect(s.git("config", "--local", "--get", "docsync.sheet.cites.target").trim()).toBe(ID);
    s.git("config", "--local", "--unset-all", "docsync.sheet.cites.target");
    const again = s.run(fixture, "sheet", "pull", "ledger.json", "--write");
    expect(again.code).toBe(1);
    expect(again.err).toContain("this clone");
    expect(again.err).toContain("sheet bind");
    expect(again.err).not.toContain("no recorded response");
    expect(existsSync(s.log)).toBe(false);
  });

  test("binding a Google Sheet again sets this clone's target and leaves the base alone", () => {
    const s = setup("google");
    s.ok(googleFixture(values([["c1", "1", "not_checked", "", "", "reviewer-1", ""]])), "sheet", "bind", "ledger.json", "--google", ID, "--name", "cites");
    s.git("add", "-A");
    s.git("commit", "-qm", "bind");
    writeFileSync(join(s.repo, "ledger.json"), readFileSync(join(s.repo, "ledger.json"), "utf8").replace('"chapter": "1"', '"chapter": "2"'));
    s.git("add", "-A");
    s.git("commit", "-qm", "chapter");
    s.git("config", "--local", "--unset-all", "docsync.sheet.cites.target");
    const fixture = googleFixture(values([["c1", "3", "not_checked", "supported", "", "reviewer-1", ""]]));
    const state = () => [".docsync.json", ".docsync/sheet/cites.json"].map((file) => readFileSync(join(s.repo, file)));
    const before = state();
    const tab = s.run(fixture, "sheet", "bind", "ledger.json", "--google", ID, "--sheet", "Other");
    expect(tab.code).toBe(1);
    expect(tab.err).toContain("this ledger is bound to worksheet Citations");
    const renamed = s.run(fixture, "sheet", "bind", "ledger.json", "--google", ID, "--name", "other");
    expect(renamed.code).toBe(1);
    expect(renamed.err).toContain("this ledger is already bound as cites");
    expect(s.ok(fixture, "sheet", "bind", "ledger.json", "--google", ID, "--sheet", "Citations")).toContain(`this clone will use ${ID} for ledger.json (sheet:cites, worksheet Citations)`);
    expect(state()).toEqual(before);
    expect(s.git("config", "--local", "--get", "docsync.sheet.cites.target").trim()).toBe(ID);
    expect(s.git("status", "--porcelain")).toBe("");
    expect(existsSync(s.log)).toBe(false);
  });

  test("binding an Office 365 workbook again sets this clone's target and leaves the base alone", () => {
    const s = setup("o365");
    const row = ["c1", "1", "not_checked", "", "", "reviewer-1", ""];
    s.ok(graphFixture({ formulas: values([row]), values: values([row]) }), "sheet", "bind", "ledger.json", "--o365", "/Documents/ledger.xlsx", "--name", "cites");
    s.git("add", "-A");
    s.git("commit", "-qm", "bind");
    writeFileSync(join(s.repo, "ledger.json"), readFileSync(join(s.repo, "ledger.json"), "utf8").replace('"chapter": "1"', '"chapter": "2"'));
    s.git("add", "-A");
    s.git("commit", "-qm", "chapter");
    s.git("config", "--local", "--unset-all", "docsync.sheet.cites.target");
    const changed = ["c1", "3", "not_checked", "supported", "", "reviewer-1", ""];
    const fixture = graphFixture({ formulas: values([changed]), values: values([changed]) });
    const state = () => [".docsync.json", ".docsync/sheet/cites.json"].map((file) => readFileSync(join(s.repo, file)));
    const before = state();
    const tab = s.run(fixture, "sheet", "bind", "ledger.json", "--o365", "/Documents/ledger.xlsx", "--sheet", "Other");
    expect(tab.code).toBe(1);
    expect(tab.err).toContain("this ledger is bound to worksheet Citations");
    const renamed = s.run(fixture, "sheet", "bind", "ledger.json", "--o365", "/Documents/ledger.xlsx", "--name", "other");
    expect(renamed.code).toBe(1);
    expect(renamed.err).toContain("this ledger is already bound as cites");
    expect(s.ok(fixture, "sheet", "bind", "ledger.json", "--o365", "/Documents/ledger.xlsx")).toContain("this clone will use /Documents/ledger.xlsx for ledger.json (sheet:cites, worksheet Citations)");
    expect(state()).toEqual(before);
    expect(s.git("config", "--local", "--get", "docsync.sheet.cites.target").trim()).toBe("/Documents/ledger.xlsx");
    expect(s.git("status", "--porcelain")).toBe("");
    expect(existsSync(s.log)).toBe(false);
  });

  test("binding again to another spreadsheet keeps the base and lists what it sees", () => {
    const s = setup("google");
    s.ok(googleFixture(values([["c1", "1", "not_checked", "", "", "reviewer-1", ""]])), "sheet", "bind", "ledger.json", "--google", ID, "--name", "cites");
    s.git("add", "-A");
    s.git("commit", "-qm", "bind");
    const state = () => [".docsync.json", ".docsync/sheet/cites.json"].map((file) => readFileSync(join(s.repo, file)));
    const before = state();
    const other = "sheetTest2";
    const fixture = googleFixture(values([["c1", "1", "not_checked", "supported", "", "reviewer-1", ""], ["", "1", "not_checked", "", "", "", ""]]), undefined, other);
    const out = s.ok(fixture, "sheet", "bind", "ledger.json", "--google", other);
    expect(out).toContain(`this clone will use ${other} for ledger.json`);
    expect(out).toContain("The base is unchanged; sheet status says what changed since it.");
    expect(out).toContain("row 3 has no citation_id; it was left");
    expect(state()).toEqual(before);
    expect(s.git("config", "--local", "--get", "docsync.sheet.cites.target").trim()).toBe(other);
  });

  test("binding again with another backend is refused and writes nothing", () => {
    const s = setup("google");
    s.ok(googleFixture(values([["c1", "1", "not_checked", "", "", "reviewer-1", ""]])), "sheet", "bind", "ledger.json", "--google", ID, "--name", "cites");
    s.git("add", "-A");
    s.git("commit", "-qm", "bind");
    const state = () => [".docsync.json", ".docsync/sheet/cites.json"].map((file) => readFileSync(join(s.repo, file)));
    const before = state();
    const row = ["c1", "1", "not_checked", "", "", "reviewer-1", ""];
    const moved = s.run(graphFixture({ formulas: values([row]), values: values([row]) }), "sheet", "bind", "ledger.json", "--o365", "/Documents/ledger.xlsx");
    expect(moved.code).toBe(1);
    expect(moved.err).toContain("this ledger is bound to a google sheet as cites");
    expect(state()).toEqual(before);
    expect(s.git("config", "--local", "--get", "docsync.sheet.cites.target").trim()).toBe(ID);
  });

  test("binding a remote sheet again without its snapshot is refused and writes nothing", () => {
    const s = setup("google");
    const fixture = googleFixture(values([["c1", "1", "not_checked", "", "", "reviewer-1", ""]]));
    s.ok(fixture, "sheet", "bind", "ledger.json", "--google", ID, "--name", "cites");
    s.git("add", "-A");
    s.git("commit", "-qm", "bind");
    rmSync(join(s.repo, ".docsync/sheet/cites.json"));
    const binding = readFileSync(join(s.repo, ".docsync.json"));
    const again = s.run(fixture, "sheet", "bind", "ledger.json", "--google", ID);
    expect(again.code).toBe(1);
    expect(again.err).toContain("is missing; restore it from git");
    expect(existsSync(join(s.repo, ".docsync/sheet/cites.json"))).toBe(false);
    expect(readFileSync(join(s.repo, ".docsync.json"))).toEqual(binding);
  });

  test("a snapshot from another reader is refused until binding again rebuilds the base", () => {
    const s = setup("google");
    const fixture = googleFixture(values([["c1", "1", "not_checked", "", "", "reviewer-1", ""]]));
    s.ok(fixture, "sheet", "bind", "ledger.json", "--google", ID, "--name", "cites");
    const snapshot = join(s.repo, ".docsync/sheet/cites.json");
    const old = JSON.stringify({ ...JSON.parse(readFileSync(snapshot, "utf8")), reader: 0 }, null, 2) + "\n";
    writeFileSync(snapshot, old);
    const bindings = JSON.parse(readFileSync(join(s.repo, ".docsync.json"), "utf8"));
    bindings.bindings[0].syncedRev = sha256(old);
    writeFileSync(join(s.repo, ".docsync.json"), JSON.stringify(bindings, null, 2) + "\n");
    s.git("add", "-A");
    s.git("commit", "-qm", "old reader");
    const refused = s.run(fixture, "sheet", "pull", "ledger.json");
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("bind the ledger again");
    const out = s.ok(fixture, "sheet", "bind", "ledger.json", "--google", ID);
    expect(out).toContain("was made by an older reader; the base is rebuilt from the ledger");
    expect(JSON.parse(readFileSync(snapshot, "utf8")).reader).toBe(1);
    s.git("add", "-A");
    s.git("commit", "-qm", "rebound");
    expect(s.run(fixture, "sheet", "pull", "ledger.json").code).toBe(0);
  });

  test("a snapshot from a newer reader is refused, and binding again does not rebuild it", () => {
    const s = setup("google");
    const fixture = googleFixture(values([["c1", "1", "not_checked", "", "", "reviewer-1", ""]]));
    s.ok(fixture, "sheet", "bind", "ledger.json", "--google", ID, "--name", "cites");
    const snapshot = join(s.repo, ".docsync/sheet/cites.json");
    const newer = JSON.stringify({ ...JSON.parse(readFileSync(snapshot, "utf8")), reader: 99 }, null, 2) + "\n";
    writeFileSync(snapshot, newer);
    const bindings = JSON.parse(readFileSync(join(s.repo, ".docsync.json"), "utf8"));
    bindings.bindings[0].syncedRev = sha256(newer);
    writeFileSync(join(s.repo, ".docsync.json"), JSON.stringify(bindings, null, 2) + "\n");
    s.git("add", "-A");
    s.git("commit", "-qm", "newer reader");
    const state = () => [".docsync.json", ".docsync/sheet/cites.json"].map((file) => readFileSync(join(s.repo, file)));
    const before = state();
    for (const command of [["pull", "ledger.json"], ["bind", "ledger.json", "--google", ID]]) {
      const refused = s.run(fixture, "sheet", ...command);
      expect(refused.code).toBe(1);
      expect(refused.err).toContain("newer than this reader 1; upgrade docsync");
    }
    expect(state()).toEqual(before);
  });

  test("a reply that is not the recorded shape writes nothing", () => {
    const s = setup("google");
    const dir = mkdtempSync(join(tmpdir(), "docsync-bad-"));
    const fixture = join(dir, "bad.json");
    writeFileSync(fixture, JSON.stringify({
      [`GET ${GOOGLE}/${ID}?fields=sheets.properties.title`]: {
        status: 200, json: { sheets: [{ properties: { title: "Citations" } }], extra: true },
      },
    }));
    const refused = s.run(fixture, "sheet", "bind", "ledger.json", "--google", ID);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("not the shape");
    expect(existsSync(join(s.repo, ".docsync.json"))).toBe(false);
    expect(existsSync(s.log)).toBe(false);
    const graph = setup("o365");
    const bad = join(dir, "bad-graph.json");
    writeFileSync(bad, JSON.stringify({
      [`GET ${ITEM}?$select=id,name,file,parentReference`]: { status: 200, json: { id: "item1", name: "ledger.xlsx", file: { mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }, extra: true } },
    }));
    const again = graph.run(bad, "sheet", "bind", "ledger.json", "--o365", "/Documents/ledger.xlsx");
    expect(again.code).toBe(1);
    expect(again.err).toContain("not the shape");
    expect(existsSync(join(graph.repo, ".docsync.json"))).toBe(false);
  });

  test("a real Graph driveItem with live fields is read by an Office 365 bind", () => {
    const s = setup("o365");
    const row = ["c1", "1", "not_checked", "supported", "", "reviewer-1", ""];
    const dir = mkdtempSync(join(tmpdir(), "docsync-live-"));
    const file = join(dir, "live.json");
    const item = {
      createdBy: { user: { id: "u1", displayName: "reviewer-1" } },
      createdDateTime: "2026-12-01T09:00:00Z",
      eTag: "\"e0f4b7\"",
      file: { hashes: { sha1: "E4B2F7" }, mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
      id: "item1",
      name: "ledger.xlsx",
      parentReference: { driveId: "drive1", driveType: "DocumentLibrary", id: "folder1", siteId: "site1", path: "/drives/drive1/root:/Documents" },
      size: 20480,
      webUrl: "https://contoso.sharepoint.com/sites/team/Documents/ledger.xlsx",
    };
    const table: Record<string, { status: number; json: unknown }> = {
      [`GET ${ITEM}`]: { status: 200, json: item },
      [`GET ${ITEM}?$select=id,name,file,parentReference`]: { status: 200, json: {
        id: item.id,
        name: item.name,
        file: item.file,
        parentReference: item.parentReference,
      } },
      [`GET ${BASE}/workbook/worksheets?$select=id,name`]: { status: 200, json: { value: [{ id: "ws1", name: "Citations" }] } },
      [`GET ${BASE}/workbook/worksheets/ws1/usedRange?$select=address,formulas,values`]: {
        status: 200, json: { address: "Citations!A1:G2", formulas: values([row]), values: values([row]) },
      },
    };
    writeFileSync(file, JSON.stringify(table));
    const bound = s.ok(file, "sheet", "bind", "ledger.json", "--o365", "/Documents/ledger.xlsx");
    expect(bound).toContain("hosted copy");
    expect(existsSync(join(s.repo, ".docsync.json"))).toBe(true);
    expect(existsSync(s.log)).toBe(false);
  });

  test("a sharing link with a query is refused before any request", () => {
    const s = setup("o365");
    const fixture = graphFixture({ formulas: values([["c1", "1", "not_checked", "", "", "", ""]]), values: values([["c1", "1", "not_checked", "", "", "", ""]]) });
    const refused = s.run(fixture, "sheet", "bind", "ledger.json", "--o365", "https://contoso.sharepoint.com/x?e=secret-token");
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("query");
    expect(existsSync(join(s.repo, ".docsync.json"))).toBe(false);
    expect(existsSync(s.log)).toBe(false);
    expect(JSON.stringify(refused)).not.toContain("secret-token");
  });

  test("a later Office 365 batch that is the wrong shape does not pretend the write finished", () => {
    let posts = 0;
    const transport: Transport = {
      request(req) {
        if (req.method === "GET" && req.url.startsWith(`${ITEM}?`)) {
          return { status: 200, body: JSON.stringify({
            id: "item1", name: "ledger.xlsx",
            file: { mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
            parentReference: { driveId: "drive1" },
          }) };
        }
        if (req.url.startsWith(`${BASE}/workbook/worksheets?`))
          return { status: 200, body: JSON.stringify({ value: [{ id: "ws1", name: "Citations" }] }) };
        if (req.method === "POST") {
          posts += 1;
          if (posts === 1) {
            return { status: 200, body: JSON.stringify({ responses: Array.from({ length: 20 }, (_, i) => ({
              id: String(i + 1), status: 200, headers: { "Content-Type": "application/json" },
              body: { address: "B2", values: [["x"]] },
            })) }) };
          }
          return { status: 200, body: JSON.stringify({ responses: [], extra: true }) };
        }
        throw new Error(req.url);
      },
    };
    const session = o365Session("/Documents/ledger.xlsx", transport, "ya29.test-token");
    const edits = Array.from({ length: 21 }, (_, i) => ({ op: "set" as const, row: i + 2, column: "chapter", value: "x" }));
    expect(() => session.write({ tab: "Citations", headers: ["citation_id", "chapter"], rows: [] }, edits)).toThrow(/earlier batch/);
    expect(posts).toBe(2);
  });

  test("an Office 365 write refuses a value starting with = before sending a batch", () => {
    let writes = 0;
    const transport: Transport = {
      request(req) {
        if (req.method === "GET" && req.url === ITEM) {
          return { status: 200, body: JSON.stringify({
            id: "item1", name: "ledger.xlsx",
            file: { mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
            parentReference: { driveId: "drive1" },
          }) };
        }
        if (req.method === "GET" && req.url.startsWith(`${BASE}/workbook/worksheets?`))
          return { status: 200, body: JSON.stringify({ value: [{ id: "ws1", name: "Citations" }] }) };
        if (req.method === "POST" || req.method === "PATCH") {
          writes += 1;
          return { status: 200, body: "{}" };
        }
        throw new Error(req.url);
      },
    };
    const session = o365Session("/Documents/ledger.xlsx", transport, "ya29.test-token");
    let error: unknown;
    try {
      session.write({ tab: "Citations", headers: ["citation_id", "chapter"], rows: [] }, [
        { op: "set", row: 2, column: "chapter", value: "=1+1" },
      ]);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(Refused);
    expect(writes).toBe(0);
  });

  test("a Graph batch reply with live workbookRange fields is accepted and sent is set", () => {
    let posted = "";
    const transport: Transport = {
      request(req) {
        if (req.method === "GET" && req.url.startsWith(`${ITEM}?`)) {
          return { status: 200, body: JSON.stringify({
            id: "item1", name: "ledger.xlsx",
            file: { mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
            parentReference: { driveId: "drive1" },
          }) };
        }
        if (req.url.startsWith(`${BASE}/workbook/worksheets?`))
          return { status: 200, body: JSON.stringify({ value: [{ id: "ws1", name: "Citations" }] }) };
        if (req.method === "POST") {
          posted = req.body ?? "";
          return { status: 200, body: JSON.stringify({ responses: [
            { id: "1", status: 200, headers: { "Content-Type": "application/json" },
              body: {
                address: "B2", values: [["x"]], formulas: [["x"]], text: [["x"]],
                numberFormat: { numberFormat: [["General"]] }, rowCount: 1, columnCount: 1,
              } },
          ] }) };
        }
        throw new Error(req.url);
      },
    };
    const session = o365Session("/Documents/ledger.xlsx", transport, "ya29.test-token");
    session.write(
      { tab: "Citations", headers: ["citation_id", "chapter"], rows: [] },
      [{ op: "set", row: 2, column: "chapter", value: "x" }],
    );
    expect(posted).toContain("range(address='B2')?$select=address,values");
  });

  test("locations that would carry a secret or leave the drive are refused", () => {
    expect(o365ItemPath("/Documents/ledger.xlsx")).toBe("/me/drive/root:/Documents/ledger.xlsx:");
    expect(o365ItemPath("https://contoso.sharepoint.com/personal/a/ledger")).toMatch(/^\/shares\/u!/);
    expect(() => o365ItemPath("/Documents/../ledger.xlsx")).toThrow(/drive path/);
    expect(() => o365ItemPath("https://graph.microsoft.com/v1.0/me/drive/items/1?e=secret")).toThrow(/query/);
    expect(() => o365ItemPath("https://contoso.sharepoint.com/x#fragment")).toThrow(/fragment/);
    expect(() => o365ItemPath("/Files/book.xlsx?access_token=abc")).toThrow(/token/);
    expect(() => o365ItemPath("https://graph.microsoft.com/v1.0/me/drive/root:/a\\b.xlsx:")).toThrow(/backslash/);
    expect(() => o365ItemPath("https://contoso.sharepoint.com/personal/a b")).toThrow(/space/);
  });

  test("a Graph URL must name a drive item", () => {
    expect(() => o365ItemPath("https://graph.microsoft.com/v1.0/me/messages")).toThrow(/drive item/);
    expect(() => o365ItemPath("https://graph.microsoft.com/v1.0/users/bob/drive/items/1/children")).toThrow(/drive item/);
    expect(o365ItemPath("https://graph.microsoft.com/v1.0/me/drive/items/1")).toBe("/me/drive/items/1");
    expect(o365ItemPath("https://graph.microsoft.com/v1.0/drives/drive1/items/item1")).toBe("/drives/drive1/items/item1");
    expect(o365ItemPath("https://graph.microsoft.com/v1.0/me/drive/root:/Documents/ledger.xlsx:")).toBe("/me/drive/root:/Documents/ledger.xlsx:");
  });

  test("a Graph batch that writes some cells names the partial write", () => {
    const transport: Transport = {
      request(req) {
        if (req.method === "GET" && req.url.startsWith(`${ITEM}?`)) {
          return { status: 200, body: JSON.stringify({
            id: "item1", name: "ledger.xlsx",
            file: { mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
            parentReference: { driveId: "drive1" },
          }) };
        }
        if (req.url.startsWith(`${BASE}/workbook/worksheets?`))
          return { status: 200, body: JSON.stringify({ value: [{ id: "ws1", name: "Citations" }] }) };
        if (req.method === "POST") {
          return { status: 200, body: JSON.stringify({ responses: [
            { id: "1", status: 200, body: { address: "B2", values: [["x"]] } },
            { id: "2", status: 429, body: { error: { code: "tooManyRequests" } } },
          ] }) };
        }
        throw new Error(req.url);
      },
    };
    const session = o365Session("/Documents/ledger.xlsx", transport, "ya29.test-token");
    const edits = [
      { op: "set" as const, row: 2, column: "chapter", value: "x" },
      { op: "set" as const, row: 3, column: "chapter", value: "y" },
    ];
    expect(() => session.write({ tab: "Citations", headers: ["citation_id", "chapter"], rows: [] }, edits))
      .toThrow(/a batch wrote 1 cell and then replied 429/);
  });

  test("a later batch does not say that nothing was written", () => {
    let posts = 0;
    const transport: Transport = {
      request(req) {
        if (req.method === "GET" && req.url.startsWith(`${ITEM}?`)) {
          return { status: 200, body: JSON.stringify({
            id: "item1", name: "ledger.xlsx",
            file: { mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
            parentReference: { driveId: "drive1" },
          }) };
        }
        if (req.url.startsWith(`${BASE}/workbook/worksheets?`))
          return { status: 200, body: JSON.stringify({ value: [{ id: "ws1", name: "Citations" }] }) };
        if (req.method === "POST") {
          posts += 1;
          if (posts === 1) {
            return { status: 200, body: JSON.stringify({ responses: Array.from({ length: 20 }, (_, i) => ({
              id: String(i + 1), status: 200, body: { address: "B2", values: [["x"]] },
            })) }) };
          }
          return { status: 500, body: "{}" };
        }
        throw new Error(req.url);
      },
    };
    const session = o365Session("/Documents/ledger.xlsx", transport, "ya29.test-token");
    const edits = Array.from({ length: 21 }, (_, i) => ({ op: "set" as const, row: i + 2, column: "chapter", value: "x" }));
    let message = "";
    try {
      session.write({ tab: "Citations", headers: ["citation_id", "chapter"], rows: [] }, edits);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("An earlier batch was sent");
    expect(message).not.toContain("nothing was written");
    expect(posts).toBe(2);
  });

  test("a batch reply that cannot be read after the POST says a batch was sent", () => {
    const transport: Transport = {
      request(req) {
        if (req.method === "GET" && req.url.startsWith(`${ITEM}?`)) {
          return { status: 200, body: JSON.stringify({
            id: "item1", name: "ledger.xlsx",
            file: { mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
            parentReference: { driveId: "drive1" },
          }) };
        }
        if (req.url.startsWith(`${BASE}/workbook/worksheets?`))
          return { status: 200, body: JSON.stringify({ value: [{ id: "ws1", name: "Citations" }] }) };
        if (req.method === "POST") return { status: 200, body: JSON.stringify({ responses: [] }) };
        throw new Error(req.url);
      },
    };
    const session = o365Session("/Documents/ledger.xlsx", transport, "ya29.test-token");
    const edits = [{ op: "set" as const, row: 2, column: "chapter", value: "x" }];
    expect(() => session.write({ tab: "Citations", headers: ["citation_id", "chapter"], rows: [] }, edits))
      .toThrow(/An earlier batch was sent/);
  });

  test("sheet status on a Google Sheet says whether the sheet changed since the base", () => {
    const s = setup("google");
    const row = ["c1", "1", "not_checked", "", "", "reviewer-1", ""];
    const fixture = googleFixture(values([row]));
    s.ok(fixture, "sheet", "bind", "ledger.json", "--google", ID, "--name", "cites");
    s.git("add", "-A");
    s.git("commit", "-qm", "bind");
    const same = JSON.parse(s.ok(fixture, "sheet", "status", "ledger.json"));
    expect(same).toEqual({
      path: "ledger.json", bound: true, tool: "sheet", backend: "google", name: "cites", tab: "Citations",
      fileChangedSinceBase: false, sheetChangedSinceBase: false,
      notes: ["the Google Sheet is a hosted copy; anyone it is shared with can read it"],
    });
    const changed = JSON.parse(s.ok(googleFixture(values([["c1", "1", "not_checked", "supported", "", "reviewer-1", ""]])), "sheet", "status", "ledger.json"));
    expect(changed.fileChangedSinceBase).toBe(false);
    expect(changed.sheetChangedSinceBase).toBe(true);
    expect(changed.problem).toBeUndefined();
    expect(s.git("status", "--porcelain")).toBe("");
    expect(existsSync(s.log)).toBe(false);
  });

  test("sheet status on an Office 365 workbook says whether the sheet changed since the base", () => {
    const s = setup("o365");
    const row = ["c1", "1", "not_checked", "", "", "reviewer-1", ""];
    const fixture = graphFixture({ formulas: values([row]), values: values([row]) });
    s.ok(fixture, "sheet", "bind", "ledger.json", "--o365", "/Documents/ledger.xlsx", "--name", "cites");
    s.git("add", "-A");
    s.git("commit", "-qm", "bind");
    const same = JSON.parse(s.ok(fixture, "sheet", "status", "ledger.json"));
    expect(same).toMatchObject({
      path: "ledger.json", bound: true, tool: "sheet", backend: "o365", name: "cites", tab: "Citations",
      fileChangedSinceBase: false, sheetChangedSinceBase: false,
    });
    expect(same.problem).toBeUndefined();
    expect(same.notes.join("\n")).toContain("hosted copy");
    const edited = ["c1", "1", "not_checked", "", "", "reviewer-1", "checked the page"];
    const changed = JSON.parse(s.ok(graphFixture({ formulas: values([edited]), values: values([edited]) }), "sheet", "status", "ledger.json"));
    expect(changed.fileChangedSinceBase).toBe(false);
    expect(changed.sheetChangedSinceBase).toBe(true);
    expect(changed.problem).toBeUndefined();
    expect(s.git("status", "--porcelain")).toBe("");
    expect(existsSync(s.log)).toBe(false);
  });

  test("a Google batch that fails refuses the push and leaves the base and the ledger alone", () => {
    const s = setup("google");
    const row = ["c1", "1", "not_checked", "", "", "reviewer-1", ""];
    s.ok(googleFixture(values([row])), "sheet", "bind", "ledger.json", "--google", ID, "--name", "cites");
    s.git("add", "-A");
    s.git("commit", "-qm", "bind");
    writeFileSync(join(s.repo, "ledger.json"), readFileSync(join(s.repo, "ledger.json"), "utf8").replace('"chapter": "1"', '"chapter": "2"'));
    s.git("add", "-A");
    s.git("commit", "-qm", "chapter");
    const dir = mkdtempSync(join(tmpdir(), "docsync-fixture-"));
    const fixture = join(dir, "google.json");
    const table = JSON.parse(readFileSync(googleFixture(values([row])), "utf8"));
    table[`POST ${GOOGLE}/${ID}/values:batchUpdate`] = { status: 500, json: { error: { code: 500 } } };
    writeFileSync(fixture, JSON.stringify(table));
    const state = () => [".docsync.json", ".docsync/sheet/cites.json", "ledger.json"].map((file) => readFileSync(join(s.repo, file)));
    const before = state();
    const refused = s.run(fixture, "sheet", "push", "ledger.json", "--write");
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("the sheet service replied 500; nothing was written");
    expect(refused.out).not.toContain("updated the base");
    expect(state()).toEqual(before);
    expect(s.git("status", "--porcelain")).toBe("");
  });

  test("a later Google batch that fails after 500 rows were sent says so and leaves the base and the ledger alone", () => {
    const s = setup("google");
    const count = 501;
    const ids = Array.from({ length: count }, (_, i) => `c${i + 1}`);
    writeFileSync(join(s.repo, "ledger.json"), ledger(ids.map((id) => ({ citation_id: id, chapter: "1", status: "not_checked" }))));
    s.git("add", "-A");
    s.git("commit", "-qm", "rows");
    const replies = join(s.root, "replies");
    mkdirSync(replies);
    writeFileSync(join(replies, "tabs.json"), JSON.stringify({ sheets: [{ properties: { title: "Citations" } }] }));
    writeFileSync(join(replies, "values.json"), JSON.stringify({
      range: `Citations!A1:G${count + 1}`, majorDimension: "ROWS",
      values: values(ids.map((id) => [id, "1", "not_checked", "", "", "", ""])),
    }));
    writeFileSync(join(replies, "update.json"), JSON.stringify({
      spreadsheetId: ID, totalUpdatedRows: 500, totalUpdatedColumns: 1, totalUpdatedCells: 500, totalUpdatedSheets: 1,
      responses: Array.from({ length: 500 }, (_, i) => ({
        spreadsheetId: ID, updatedRange: `'Citations'!B${i + 2}`, updatedRows: 1, updatedColumns: 1, updatedCells: 1,
      })),
    }));
    const posts = join(s.root, "posts");
    writeFileSync(join(s.root, "bin", "curl"), [
      "#!/bin/sh",
      'for a; do cfg="$a"; done',
      `method=$(sed -n 's/^request = "\\(.*\\)"$/\\1/p' "$cfg")`,
      `url=$(sed -n 's/^url = "\\(.*\\)"$/\\1/p' "$cfg")`,
      `out=$(sed -n 's/^output = "\\(.*\\)"$/\\1/p' "$cfg")`,
      'case "$method $url" in',
      `  "GET ${GOOGLE}/${ID}?fields=sheets.properties.title") cat "${replies}/tabs.json" > "$out"; printf 200 ;;`,
      `  "GET ${GOOGLE}/${ID}/values/"*) cat "${replies}/values.json" > "$out"; printf 200 ;;`,
      `  "POST ${GOOGLE}/${ID}/values:batchUpdate")`,
      `    echo post >> "${posts}"`,
      `    if [ "$(wc -l < "${posts}")" -eq 1 ]; then cat "${replies}/update.json" > "$out"; printf 200; else printf '{}' > "$out"; printf 503; fi ;;`,
      '  *) exit 7 ;;',
      "esac",
      "exit 0",
      "",
    ].join("\n"), { mode: 0o755 });
    s.ok("", "sheet", "bind", "ledger.json", "--google", ID, "--name", "cites");
    s.git("add", "-A");
    s.git("commit", "-qm", "bind");
    writeFileSync(join(s.repo, "ledger.json"), readFileSync(join(s.repo, "ledger.json"), "utf8").replaceAll('"chapter": "1"', '"chapter": "2"'));
    s.git("add", "-A");
    s.git("commit", "-qm", "chapter");
    const state = () => [".docsync.json", ".docsync/sheet/cites.json", "ledger.json"].map((file) => readFileSync(join(s.repo, file)));
    const before = state();
    const refused = s.run("", "sheet", "push", "ledger.json", "--write");
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("the sheet service replied 503. An earlier batch was sent; the ledger was not changed. Look at the sheet before running this again.");
    expect(refused.err).not.toContain("nothing was written");
    expect(readFileSync(posts, "utf8").trim().split("\n")).toHaveLength(2);
    expect(state()).toEqual(before);
    expect(s.git("status", "--porcelain")).toBe("");
  });

  test("a live request never puts the token in curl's arguments, and its config file is private", () => {
    const s = setup("google");
    const seen = join(s.root, "seen");
    writeFileSync(join(s.root, "bin", "curl"), `#!/bin/sh\necho "$@" >> "${s.log}"\nfor a; do last="$a"; done\nls -l "$last" | cut -c1-10 > "${seen}.mode"\ncat "$last" > "${seen}.cfg"\nexit 0\n`, { mode: 0o755 });
    const r = s.run("", "sheet", "bind", "ledger.json", "--google", ID);
    expect(r.code).toBe(1);
    const args = readFileSync(s.log, "utf8");
    expect(args).toContain("--config");
    expect(args).not.toContain("ya29.test-token");
    expect(readFileSync(`${seen}.mode`, "utf8").trim()).toBe("-rw-------");
    expect(readFileSync(`${seen}.cfg`, "utf8")).toContain("Bearer ya29.test-token");
  });

  test("a sheet URL with a backslash is refused before curl runs", () => {
    expect(quoteCurl("C:\\temp\\out")).toBe("\"C:\\\\temp\\\\out\"");
    expect(() => liveTransport().request({
      method: "GET",
      url: "https://graph.microsoft.com/v1.0/me\\drive",
      headers: {},
    })).toThrow(/backslash/);
  });
});
