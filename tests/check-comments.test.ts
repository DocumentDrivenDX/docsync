import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const uv = Bun.which("uv");
if (!uv && !process.env.CI) console.warn("skipping the comment checker test: uv is not on PATH; install it from https://docs.astral.sh/uv/");

const checker = resolve(import.meta.dir, "../skills/helix/scripts/check-comments.py");

const probe = [
  "const o = {a:// note",
  "x = c ? a :// note",
  "case 1:// note",
  "n / 2; // c",
  "(a) / (b) / c; // c",
  "f(a, b / c) // c",
  "const r = /a\\/b/g;",
  's.replace(/^xl\\//, "");',
  "const list = [/a\\/\\/b/, 1];",
  "const t = `first line",
  "see https://example.com/x for more`;",
  's.replace(/^xl\\//, ""); // note',
];

function run(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync(args, { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } });
  return { code: result.exitCode, out: result.stdout.toString() };
}

test.skipIf(!uv && !process.env.CI)("the comment checker reads a comment after a colon, and URLs, divisions and regex literals as code", () => {
  const dir = mkdtempSync(join(tmpdir(), "docsync-check-comments-"));
  writeFileSync(join(dir, "probe.ts"), probe.join("\n") + "\n");
  run(dir, "git", "init", "-q");
  run(dir, "git", "add", "probe.ts");
  run(dir, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "probe");
  const { code, out } = run(dir, uv ?? "uv", "run", "--script", checker, "--repo-wide");
  const flagged = [...out.matchAll(/^probe\.ts:(\d+):/gm)].map((match) => Number(match[1]));
  expect(flagged).toEqual([1, 2, 3, 4, 5, 6, 12]);
  expect(code).toBe(1);
});
