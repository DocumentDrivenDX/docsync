import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Refused } from "../../src/markdown.ts";
import { accessToken, configDir } from "../../src/sheet/state.ts";

const KEYS = ["DOCSYNC_CONFIG_DIR", "XDG_CONFIG_HOME", "HOME"] as const;
const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

const STATE = join(import.meta.dir, "../../src/sheet/state.ts");

beforeEach(() => {
  process.env.HOME = mkdtempSync(join(tmpdir(), "docsync-home-"));
  process.env.DOCSYNC_CONFIG_DIR = mkdtempSync(join(tmpdir(), "docsync-config-"));
  delete process.env.XDG_CONFIG_HOME;
});

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

function refusal(run: () => unknown): string {
  try {
    run();
  } catch (e) {
    expect(e).toBeInstanceOf(Refused);
    return (e as Error).message;
  }
  throw new Error("expected a refusal");
}

function tokenDir(text?: string, backend: "google" | "o365" = "google"): string {
  const dir = mkdtempSync(join(tmpdir(), "docsync-token-"));
  if (text !== undefined) writeFileSync(join(dir, `${backend}.json`), text, { mode: 0o600 });
  process.env.DOCSYNC_CONFIG_DIR = dir;
  return dir;
}

describe("the access-token file", () => {
  test("a file holding only a plain access_token is read for its backend", () => {
    tokenDir(JSON.stringify({ access_token: "ya29.test-token" }));
    expect(accessToken("google")).toBe("ya29.test-token");
    const dir = tokenDir(JSON.stringify({ access_token: "eyJ0.o365-token_x" }), "o365");
    expect(accessToken("o365")).toBe("eyJ0.o365-token_x");
    expect(refusal(() => accessToken("google"))).toBe(`there is no google token at ${join(dir, "google.json")}; docs/sheet.md says how to sign in`);
  });

  test("a file that is not JSON or not an object is refused", () => {
    const dir = tokenDir("access_token=ya29.test-token");
    const path = join(dir, "google.json");
    expect(refusal(() => accessToken("google"))).toBe(`${path} is not valid JSON`);
    for (const text of ["null", "[]", "\"ya29.test-token\"", "[{\"access_token\":\"ya29.test-token\"}]"]) {
      writeFileSync(path, text);
      expect(refusal(() => accessToken("google"))).toBe(`${path} must hold an access_token`);
    }
  });

  test("a file with another key, or a token that is not a non-empty string, is refused", () => {
    const dir = tokenDir();
    const path = join(dir, "google.json");
    for (const data of [
      { access_token: "ya29.test-token", refresh_token: "1//refresh" },
      { token: "ya29.test-token" },
      {},
      { access_token: "" },
      { access_token: 42 },
      { access_token: null },
      { access_token: ["ya29.test-token"] },
    ]) {
      writeFileSync(path, JSON.stringify(data));
      expect(refusal(() => accessToken("google"))).toBe(`${path} must hold only an access_token`);
    }
  });

  test("a token with whitespace, a quote, or a backslash is refused", () => {
    const dir = tokenDir();
    const path = join(dir, "google.json");
    for (const token of ["ya29 test", "ya29\ttest", "ya29.test\n", "ya29\"test", "ya29\\test"]) {
      writeFileSync(path, JSON.stringify({ access_token: token }));
      expect(refusal(() => accessToken("google"))).toBe(`${path} has an access_token this command will not send`);
    }
  });
});

describe("the config directory", () => {
  test("DOCSYNC_CONFIG_DIR comes first, then XDG_CONFIG_HOME/docsync, then ~/.config/docsync", () => {
    const home = join(homedir(), ".config", "docsync");
    process.env.XDG_CONFIG_HOME = "/xdg/example";
    process.env.DOCSYNC_CONFIG_DIR = "/config/example";
    expect(configDir()).toBe("/config/example");
    process.env.DOCSYNC_CONFIG_DIR = "";
    expect(configDir()).toBe("/xdg/example/docsync");
    delete process.env.DOCSYNC_CONFIG_DIR;
    expect(configDir()).toBe("/xdg/example/docsync");
    process.env.XDG_CONFIG_HOME = "";
    expect(configDir()).toBe(home);
    delete process.env.XDG_CONFIG_HOME;
    expect(configDir()).toBe(home);
  });

  test("the token is read from the directory that wins", () => {
    const xdg = mkdtempSync(join(tmpdir(), "docsync-xdg-"));
    process.env.XDG_CONFIG_HOME = xdg;
    delete process.env.DOCSYNC_CONFIG_DIR;
    expect(refusal(() => accessToken("o365"))).toContain(join(xdg, "docsync", "o365.json"));
    const home = process.env.HOME!;
    const { DOCSYNC_CONFIG_DIR: _config, XDG_CONFIG_HOME: _xdg, ...rest } = process.env;
    const child = Bun.spawnSync(
      [process.execPath, "-e", `import { accessToken } from ${JSON.stringify(STATE)}; try { accessToken("o365"); } catch (e) { console.log(e.message); }`],
      { env: { ...rest, HOME: home } },
    );
    expect(child.stdout.toString()).toContain(join(home, ".config", "docsync", "o365.json"));
  });
});
