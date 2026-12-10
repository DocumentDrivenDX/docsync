// HTTPS for Google Sheets and Microsoft Graph. Tests pass a recorded transport
// and never open a socket. The live transport is curl, so the token is not a
// command argument.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Refused } from "../markdown.ts";

export interface HttpRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

export interface HttpResult {
  status: number;
  body: string;
}

export interface Transport {
  request(req: HttpRequest): HttpResult;
}

const HOSTS = ["https://sheets.googleapis.com/", "https://graph.microsoft.com/"];

export function exact(value: unknown, required: string[], optional: string[], what: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Refused(`${what} is not the shape this version reads`);
  const got = Object.keys(value);
  const allowed = new Set([...required, ...optional]);
  if (required.some((key) => !got.includes(key)) || got.some((key) => !allowed.has(key)))
    throw new Refused(`${what} is not the shape this version reads`);
  return value as Record<string, unknown>;
}

/** A recorded reply table: keys are `METHOD url`. */
export function fixtureTransport(file: string): Transport {
  let table: Record<string, { status?: unknown; json?: unknown; expectBody?: unknown }>;
  try {
    table = JSON.parse(readFileSync(file, "utf8")) as typeof table;
  } catch (e) {
    throw new Refused(`the HTTP fixture could not be read (${(e as Error).message})`);
  }
  return {
    request(req) {
      const found = table[`${req.method} ${req.url}`];
      if (!found || typeof found.status !== "number") throw new Refused(`no recorded response for ${req.method} ${req.url}`);
      if (found.expectBody !== undefined && !same(found.expectBody, req.body === undefined ? undefined : JSON.parse(req.body)))
        throw new Refused(`the request for ${req.method} ${req.url} did not match the recorded body`);
      return { status: found.status, body: JSON.stringify(found.json ?? null) };
    },
  };
}

function same(expected: unknown, got: unknown): boolean {
  return JSON.stringify(canon(expected)) === JSON.stringify(canon(got));
}

function canon(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canon);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) out[key] = canon((value as Record<string, unknown>)[key]);
    return out;
  }
  return value;
}

/** A quoted curl --config value. Backslashes and quotes stay literal. */
export function quoteCurl(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"")}"`;
}

function needsCurl(): never {
  throw new Refused("docsync needs curl to reach a Google Sheet or an Office 365 workbook");
}

function runCurl(configPath: string) {
  try {
    return Bun.spawnSync(["curl", "--proto", "=https", "--max-redirs", "0", "--config", configPath], {
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") needsCurl();
    throw e;
  }
}

export function liveTransport(): Transport {
  return {
    request(req) {
      if (!HOSTS.some((host) => req.url.startsWith(host)))
        throw new Refused("refusing to call a host that is not Google Sheets or Microsoft Graph");
      if (/[\s"\\]/.test(req.url))
        throw new Refused("refusing a sheet URL that contains a space, a quote, or a backslash");
      const dir = mkdtempSync(join(tmpdir(), "docsync-http-"));
      try {
        const bodyPath = join(dir, "body");
        const outPath = join(dir, "out");
        const configPath = join(dir, "curl.cfg");
        if (req.body !== undefined) writeFileSync(bodyPath, req.body, { mode: 0o600 });
        const lines = [
          "silent",
          "show-error",
          "max-time = 30",
          `request = ${quoteCurl(req.method)}`,
          `url = ${quoteCurl(req.url)}`,
          `output = ${quoteCurl(outPath)}`,
          'write-out = "%{http_code}"',
        ];
        for (const [key, value] of Object.entries(req.headers)) {
          if (/[\r\n"]/.test(key) || /[\r\n"]/.test(value))
            throw new Refused("a request header has a character this command will not send");
          lines.push(`header = ${quoteCurl(`${key}: ${value}`)}`);
        }
        if (req.body !== undefined) lines.push(`data-binary = ${quoteCurl(`@${bodyPath}`)}`);
        writeFileSync(configPath, lines.join("\n") + "\n", { mode: 0o600 });
        const done = runCurl(configPath);
        if (done.exitCode === 127 || done.exitCode === null) needsCurl();
        const code = done.stdout.toString().trim();
        if (done.exitCode !== 0 || !/^[1-5]\d{2}$/.test(code)) {
          const reason = done.stderr.toString().trim().slice(0, 300) || "no reply";
          throw new Refused(`the sheet service could not be reached (${reason}); nothing was written`);
        }
        return { status: Number(code), body: existsSync(outPath) ? readFileSync(outPath, "utf8") : "" };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

/** What to say when a batch fails after an earlier one was already sent. */
export function afterEarlierBatch(error: unknown): string {
  const message = (error instanceof Error ? error.message : String(error)).replace(/; nothing was written/g, "").trim();
  if (message.includes("the ledger was not changed")) return message;
  const stem = message.replace(/[.\s]+$/, "");
  return `${stem}. An earlier batch was sent; the ledger was not changed. Look at the sheet before running this again.`;
}

export function callJson(transport: Transport, req: HttpRequest, ok: number[] = [200]): unknown {
  let result: HttpResult;
  try {
    result = transport.request(req);
  } catch (e) {
    if (e instanceof Refused) throw e;
    throw new Refused(`the sheet service could not be reached (${(e as Error).message}); nothing was written`);
  }
  if (result.status === 401 || result.status === 403)
    throw new Refused(`the token was not accepted (${result.status}); nothing was written`);
  if (!ok.includes(result.status)) throw new Refused(`the sheet service replied ${result.status}; nothing was written`);
  try {
    return JSON.parse(result.body);
  } catch {
    throw new Refused("the sheet service's reply was not JSON; nothing was written");
  }
}

/** A service cell: text, a number, a boolean, or null. Anything else is refused. */
export function cellTable(value: unknown, what: string): unknown[][] {
  if (!Array.isArray(value)) throw new Refused(`${what} is not the shape this version reads`);
  return value.map((row) => {
    if (!Array.isArray(row)) throw new Refused(`${what} is not the shape this version reads`);
    return row.map((cell) => {
      if (cell === null || typeof cell === "string" || (typeof cell === "number" && Number.isFinite(cell)) || typeof cell === "boolean")
        return cell;
      throw new Refused("a cell is not text, a number, or a boolean");
    });
  });
}
