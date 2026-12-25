import { cpSync, existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { version } from "./build.ts";

export const PLUGIN = "docsync";
export const MARKETPLACE = "documentdrivendx";
export const PLUGIN_SOURCE = `./plugins/${PLUGIN}`;

function contents(dir: string): string {
  return readdirSync(dir, { recursive: true })
    .map(String)
    .filter((path) => statSync(join(dir, path)).isFile())
    .sort()
    .map((path) => `${path.replaceAll("\\", "/")} ${new Bun.CryptoHasher("sha256").update(readFileSync(join(dir, path))).digest("hex")}`)
    .join("\n");
}

export function publishInto(marketplaceDir: string, tree: string): { version: string; changed: boolean } {
  const manifest = join(marketplaceDir, ".claude-plugin/marketplace.json");
  if (!existsSync(manifest)) throw new Error(`${marketplaceDir} holds no marketplace file.`);
  const marketplace = JSON.parse(readFileSync(manifest, "utf8"));
  const entry = marketplace.plugins?.find((p: { name: string }) => p.name === PLUGIN);
  if (marketplace.name !== MARKETPLACE || entry?.source !== PLUGIN_SOURCE) {
    throw new Error(`The marketplace file must be named ${MARKETPLACE} and list ${PLUGIN} at ${PLUGIN_SOURCE}.`);
  }
  const target = join(marketplaceDir, "plugins", PLUGIN);
  const next = version(tree);
  if (existsSync(target)) {
    if (contents(target) === contents(tree)) return { version: next, changed: false };
    const published: string = JSON.parse(readFileSync(join(target, ".claude-plugin/plugin.json"), "utf8")).version;
    if (published === next) {
      throw new Error(`Version ${next} is already published with different content. Give the plugin a new version.`);
    }
    if (Bun.semver.order(next, published) < 0) {
      throw new Error(`Version ${next} is older than the published ${published}.`);
    }
    rmSync(target, { recursive: true });
  }
  cpSync(tree, target, { recursive: true });
  return { version: next, changed: true };
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (!dir) {
    console.error("usage: publish-plugin <path to a checkout of the plugin marketplace repository>");
    process.exit(2);
  }
  const done = publishInto(dir, join(import.meta.dir, "..", "dist/release"));
  console.log(`${done.changed ? "wrote" : "unchanged:"} plugins/${PLUGIN} ${done.version}. Nothing was committed or pushed.`);
}
