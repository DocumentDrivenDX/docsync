// Assembles the release tree dist/release/ that the organization marketplace
// publishes. The command line has no packages, so its source ships as it is.
// dist/ is not committed.
import { cpSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

const root = join(import.meta.dir, "..");

/** Everything the plugin ships. Tests, development scripts and notes stay behind. */
export const SHIPPED = [
  ".claude-plugin/plugin.json",
  ".antigravity-plugin/plugin.json",
  "assets/logo.svg",
  "LICENSE",
  "README.md",
  "docs/design.md",
  "docs/word.md",
  "docs/sheet.md",
  "package.json",
  "scripts/docsync.sh",
  "skills/docsync",
  "src",
];

/** The one version of this tree. Fails where the files that state it disagree. */
export function version(tree: string = root): string {
  const stated = (file: string): unknown => JSON.parse(readFileSync(join(tree, file), "utf8")).version;
  const [plugin, agy, pkg] = [
    stated(".claude-plugin/plugin.json"),
    stated(".antigravity-plugin/plugin.json"),
    stated("package.json"),
  ];
  if (typeof plugin !== "string" || !/^\d+\.\d+\.\d+$/.test(plugin) || plugin !== agy || plugin !== pkg)
    throw new Error(`.claude-plugin/plugin.json says ${plugin}, .antigravity-plugin/plugin.json says ${agy}, and package.json says ${pkg}; give all three one X.Y.Z version.`);
  return plugin;
}

export function assemble(release: string): void {
  version();
  rmSync(release, { recursive: true, force: true });
  for (const path of SHIPPED) {
    mkdirSync(dirname(join(release, path)), { recursive: true });
    cpSync(join(root, path), join(release, path), { recursive: true });
  }
}

if (import.meta.main) {
  const release = join(root, "dist/release");
  assemble(release);
  console.log(`release tree ${release}, version ${version(release)}`);
}
