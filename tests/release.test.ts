// The release tree and what publishing will and will not overwrite.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assemble, version } from "../scripts/build.ts";
import { MARKETPLACE, PLUGIN_SOURCE, publishInto } from "../scripts/publish-plugin.ts";

const temporary = () => mkdtempSync(join(tmpdir(), "docsync-release-"));
const write = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value));

function marketplace(plugins: unknown[], name = MARKETPLACE) {
  const dir = temporary();
  mkdirSync(join(dir, ".claude-plugin"));
  write(join(dir, ".claude-plugin/marketplace.json"), { name, plugins });
  mkdirSync(join(dir, "plugins/other"), { recursive: true });
  writeFileSync(join(dir, "plugins/other/file"), "untouched");
  return dir;
}

function release() {
  const dir = join(temporary(), "release");
  assemble(dir);
  return dir;
}

const listed = [{ name: "docsync", source: PLUGIN_SOURCE }];

describe("release", () => {
  test("every stated version agrees, and a mismatch is refused", () => {
    expect(version()).toMatch(/^\d+\.\d+\.\d+$/);
    const tree = release();
    write(join(tree, "package.json"), { version: "9.9.9" });
    expect(() => version(tree)).toThrow("one X.Y.Z version");
  });

  test("the tree runs on its own and holds no tests or development scripts", () => {
    const tree = release();
    expect(existsSync(join(tree, ".antigravity-plugin/plugin.json"))).toBe(true);
    expect(existsSync(join(tree, "docs/sheet.md"))).toBe(true);
    expect(existsSync(join(tree, "src/sheet/xlsx.ts"))).toBe(true);
    expect(existsSync(join(tree, "assets/logo.svg"))).toBe(true);
    expect(existsSync(join(tree, "assets/logo.svg"))).toBe(true);
    for (const path of ["tests", "node_modules", "scripts/dev.sh", "scripts/publish-plugin.ts"])
      expect(existsSync(join(tree, path))).toBe(false);
    expect(readdirSync(join(tree, "skills"))).toEqual(["docsync"]);
    expect([...new Bun.Glob("**/*.py").scanSync({ cwd: tree })]).toEqual([]);
    const run = Bun.spawnSync([process.execPath, "--no-install", join(tree, "src/cli.ts"), "version"]);
    expect(run.stdout.toString().trim()).toBe(version());
  });

  test("publishing writes only its own directory, and again changes nothing", () => {
    const front = marketplace(listed);
    const manifest = readFileSync(join(front, ".claude-plugin/marketplace.json"), "utf8");
    const tree = release();
    expect(publishInto(front, tree).changed).toBe(true);
    expect(publishInto(front, tree).changed).toBe(false);
    expect(readFileSync(join(front, ".claude-plugin/marketplace.json"), "utf8")).toBe(manifest);
    expect(readFileSync(join(front, "plugins/other/file"), "utf8")).toBe("untouched");
  });

  test("changed content needs a new version", () => {
    const front = marketplace(listed);
    const tree = release();
    publishInto(front, tree);
    writeFileSync(join(tree, "LICENSE"), "changed");
    expect(() => publishInto(front, tree)).toThrow("Give the plugin a new version");
    expect(readFileSync(join(front, "plugins/docsync/LICENSE"), "utf8")).not.toBe("changed");
    for (const file of [".claude-plugin/plugin.json", ".antigravity-plugin/plugin.json", "package.json"])
      write(join(tree, file), { ...JSON.parse(readFileSync(join(tree, file), "utf8")), version: "99.0.0" });
    expect(publishInto(front, tree)).toEqual({ version: "99.0.0", changed: true });
    expect(() => publishInto(front, release())).toThrow("older");
    expect(readFileSync(join(front, "plugins/docsync/LICENSE"), "utf8")).toBe("changed");
  });

  test("another marketplace, or one that does not list the plugin, is refused", () => {
    const tree = release();
    for (const front of [marketplace([]), marketplace(listed, "other"), temporary()])
      expect(() => publishInto(front, tree)).toThrow();
  });
});
