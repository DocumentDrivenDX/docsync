// Installs the plugin from a marketplace into a fresh HOME and
// CLAUDE_CONFIG_DIR with no bun on the search path, then lets the plugin set
// itself up and run. The marketplace is a local directory laid out like
// DocumentDrivenDX/plugins and filled by the publish script, or the checkout
// named on the command line. The Claude command-line tool is a test harness
// only; it signs in nowhere and makes no model call. Nothing is published.
//   sh scripts/dev.sh plugin-check [<DocumentDrivenDX/plugins checkout>]
// Setup fetches the pinned Bun from the npm registry. DOCSYNC_BUN_ARCHIVE may
// name a local copy of that archive instead.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { MARKETPLACE, PLUGIN, PLUGIN_SOURCE, publishInto } from "./publish-plugin.ts";

const root = join(import.meta.dir, "..");
const release = join(root, "dist/release");
const base = mkdtempSync(join(tmpdir(), "docsync-plugin-check-"));
const home = join(base, "home");
const config = join(base, "claude-config");
mkdirSync(home);
mkdirSync(config);

const claude = Bun.which("claude");
if (!claude) {
  console.error("plugin-check: the claude command is not on the search path, so nothing was checked.");
  process.exit(4);
}
// A minimal environment: no credentials or settings from the caller's session,
// and a search path that holds only the system's own tools.
const env: Record<string, string> = {
  PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home, CLAUDE_CONFIG_DIR: config, TMPDIR: tmpdir(),
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1",
  ...(process.env.DOCSYNC_BUN_ARCHIVE ? { DOCSYNC_BUN_ARCHIVE: process.env.DOCSYNC_BUN_ARCHIVE } : {}),
};

function fail(message: string): never {
  console.error(`FAILED: ${message}`);
  process.exit(1);
}

function run(command: string[], cwd = base): string {
  const done = Bun.spawnSync(command, { cwd, env });
  const out = done.stdout.toString() + done.stderr.toString();
  console.log(`\n$ ${command.join(" ").replaceAll(claude!, "claude").replaceAll(base, "$CHECK").replaceAll(root, ".")}\n${out.trimEnd()}\n[exit ${done.exitCode}]`);
  if (done.exitCode !== 0) fail("expected exit 0");
  return out;
}

if (Bun.spawnSync(["/bin/sh", "-c", "command -v bun"], { env }).exitCode === 0) fail("bun is on the clean search path");
console.log(`Isolated profile: ${config}\nSearch path: ${env.PATH} (no bun on it)`);

let front: string;
if (process.argv[2]) {
  front = resolve(process.argv[2]);
} else {
  // A local stand-in for the organization marketplace, filled as a release fills it.
  front = join(base, "plugins");
  mkdirSync(join(front, ".claude-plugin"), { recursive: true });
  writeFileSync(join(front, ".claude-plugin/marketplace.json"), `${JSON.stringify({
    name: MARKETPLACE, description: "A stand-in.", owner: { name: "DocumentDrivenDX" },
    plugins: [{ name: PLUGIN, description: "docsync, as built here.", source: PLUGIN_SOURCE }],
  }, null, 2)}\n`);
  publishInto(front, release);
}

for (const tree of [root, release]) run([claude, "plugin", "validate", join(tree, ".claude-plugin/plugin.json")]);
run([claude, "plugin", "validate", join(front, ".claude-plugin/marketplace.json")]);
const id = `${PLUGIN}@${MARKETPLACE}`;
run([claude, "plugin", "marketplace", "add", front]);
run([claude, "plugin", "install", id]);
const listed = JSON.parse(run([claude, "plugin", "list", "--json"])) as { id: string; installPath: string; enabled: boolean; errors?: unknown[] }[];
const entry = listed.find((p) => p.id === id) ?? fail(`${id} is not listed`);
if (!entry.enabled || entry.errors?.length) fail("the plugin is listed as disabled or with errors");
const installed = entry.installPath;
if (relative(config, installed).startsWith("..")) fail("the installed copy is outside the isolated profile");
run([claude, "plugin", "details", id]);

const skills = readdirSync(join(installed, "skills"));
if (skills.length !== 1 || skills[0] !== PLUGIN) fail(`expected one skill, found ${skills.join(", ")}`);
const files = readdirSync(installed, { recursive: true }).map(String);
if (files.some((f) => f.includes("node_modules") || existsSync(join(installed, "tests"))))
  fail("the installed plugin holds packages or tests");
for (const file of files.filter((f) => f.startsWith("src/") && f.endsWith(".ts")))
  if (!readFileSync(join(installed, file)).equals(readFileSync(join(release, file)))) fail(`${file} differs from the build`);

// What the skill tells Claude to run, from a directory outside the plugin. The
// data directory stands in for the one the host substitutes.
const data = join(config, `plugins/data/${PLUGIN}-${MARKETPLACE}`);
const launcher = ["/bin/sh", join(installed, `scripts/${PLUGIN}.sh`), data];
run([...launcher, "setup"]);
if (run([...launcher, "setup"]).includes("one-time setup")) fail("a second run set up again");
const work = join(base, "work");
mkdirSync(work);
writeFileSync(join(work, "chapter.md"), readFileSync(join(root, "tests/fixtures/chapter.md")));
const expected = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
if (!run([...launcher, "version", "chapter.md"], work).includes(expected)) fail("the installed version differs");
if (!run([...launcher, "prepare", "chapter.md"], work).includes("\\[\\^n1\\]")) fail("prepare did not run");
if (readdirSync(home).some((name) => name.startsWith(".bun") || /profile|rc$/.test(name))) fail("something was written to the home directory");

console.log(`
PASSED on this machine with the Claude command-line tool: both manifests validate, the
plugin installs from ${process.argv[2] ? "the named marketplace checkout" : "a local stand-in for the DocumentDrivenDX marketplace"}
into an empty profile with one skill, and with no bun on the search path the
launcher fetches the pinned Bun into the plugin data directory and runs the installed
command line. Not checked here: installation from GitHub, the desktop app, whether a
live session loads and follows the skill, Windows and Linux.`);
