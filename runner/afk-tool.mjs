// afk's tools from a shell (AFK-7502): the command a session runs where it
// reaches afk's tools by Bash or run_command rather than as MCP tools, on
// Claude Code and on Kiro alike. Built from AFK-7463's spike.
//
//   afk-tool list                one line per tool this session is served: its name, then its first sentence
//   afk-tool help <tool>         its description and arguments, each marked required or optional, with its type and bounds
//   afk-tool <tool> < args.json  calls it with the one JSON object on stdin, and prints the result; empty
//                                stdin is {} only for a tool that needs no field
//
// A result's text prints as text. An image, or a resource carrying bytes
// such as a PDF, is written to a file under `$AFK_SCRATCH/afk-tool`, the
// session's own directory, and printed as its path, type and size, for the
// session's own read tool to open (AFK-10001): base64 on a shell's output is
// nothing a model can look at, and a large file floods the turn.
//
// Exit 0 when done, 1 when the tool refused (its words printed), 2 on a
// usage or transport error.
//
// It reaches the runner's loopback alone, `http://127.0.0.1:<port>/mcp/<server>`,
// as the session's own MCP client does, so the runner's file handling
// (`prepareCall`) and the hub's `runner_calls` apply to it as they do there:
// never `/input`, `/control` or the hub direct (the Security lead's terms,
// AFK-7477). The URL and the token come from the mode-600 file the runner
// writes for it and `AFK_TOOL_CONFIG` names (`cli-secret-files.ts`); the
// token is never put on argv, in the environment or on stdout.
//
// Each call sends an id of its own in `x-afk-call-id`, the same on every
// retry after a transport error, so the runner and the hub run it once, and
// `x-afk-via: afk-tool`, which marks it as the command's. `AFK_TOOL_SERVER`
// names another of the session's servers; otherwise a browser tool,
// `browser_<tool>`, goes to `playwright`, where the runner serves the
// session's browser (a Kiro session's, AFK-10252), and anything else to
// `harness`, which every session's afk tools are served as, a client
// session's too (AFK-8603). `list` lists the browser's tools after afk's.
// Plain JavaScript beside the runner, run by the runner's own node.
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** `CALL_ID_HEADER` and `VIA_HEADER` in `runner-protocol.ts`, which a plain script can't import. */
export const CALL_ID_HEADER = "x-afk-call-id";
export const VIA_HEADER = "x-afk-via";
export const VIA_COMMAND = "afk-tool";

/** How long a call keeps trying while the runner's port refuses or drops it: `AFK_TOOL_RETRY_MS` sets another, as a test does. */
const RETRY_MS = Number(process.env.AFK_TOOL_RETRY_MS) > 0 ? Number(process.env.AFK_TOOL_RETRY_MS) : 30_000;

/** A failure, with the exit code it ends the command with. */
class Failure extends Error {
  /** @param {string} message @param {number} code */
  constructor(message, code = 2) {
    super(message);
    this.code = code;
  }
}

/**
 * The runner's loopback and the session's token, from the file the runner
 * writes: refused unless it names 127.0.0.1.
 * @param {Record<string, string | undefined>} env
 * `browser` says the runner serves the session's browser as `playwright` too
 * (AFK-10252).
 * @returns {{ origin: string, token: string, browser: boolean }}
 */
export function readConfig(env = process.env) {
  const file = env.AFK_TOOL_CONFIG;
  if (!file) throw new Failure("not in an afk session: AFK_TOOL_CONFIG is unset");
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Failure(`couldn't read the runner's file at ${file}: ${e instanceof Error ? e.message : String(e)}`);
  }
  let url;
  try {
    url = new URL(String(parsed?.url));
  } catch {
    throw new Failure(`the runner's file at ${file} names no URL`);
  }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port) throw new Failure(`the runner's file at ${file} names ${url.origin}, not a port on 127.0.0.1`);
  if (typeof parsed.token !== "string" || !parsed.token) throw new Failure(`the runner's file at ${file} holds no token`);
  return { origin: url.origin, token: parsed.token, browser: parsed.browser === true };
}

/** Whether an error is the runner's port refusing or dropping a request, which a retry may get past. */
function transport(e) {
  return ["ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT"].includes(e?.code) || /socket hang up/.test(e?.message ?? "");
}

/**
 * One JSON-RPC message to the runner's `/mcp/<server>`, sent again under the
 * same headers while a transport error stops it, for up to {@link RETRY_MS}.
 * @param {{ origin: string, token: string }} config
 * @param {string} server
 * @param {object} body
 * @param {Record<string, string>} headers
 */
async function post(config, server, body, headers) {
  const until = Date.now() + RETRY_MS;
  for (let wait = 250; ; wait = Math.min(wait * 2, 4_000)) {
    try {
      return await once(config, server, body, headers);
    } catch (e) {
      if (!transport(e) || Date.now() + wait > until) throw new Failure(`couldn't reach the runner: ${e instanceof Error ? e.message : String(e)}`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

/** @returns {Promise<{ status: number, text: string }>} */
function once({ origin, token }, server, body, headers) {
  const url = new URL(`/mcp/${encodeURIComponent(server)}`, origin);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: url.port,
        path: url.pathname,
        method: "POST",
        agent: false,
        headers: { ...headers, authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

/** A reply as JSON-RPC: plain JSON, or the last `data:` line of an event stream. */
function message(text) {
  const t = text.trim();
  if (t.startsWith("{")) return JSON.parse(t);
  const data = t.split("\n").filter((l) => l.startsWith("data:")).pop();
  if (!data) throw new Failure(`the runner's reply held no message: ${t.slice(0, 200)}`);
  return JSON.parse(data.slice(5).trim());
}

/** One method on the session's server: its result, or a failure. */
async function rpc(config, server, method, params, headers = {}) {
  const r = await post(config, server, { jsonrpc: "2.0", id: 1, method, params }, { [VIA_HEADER]: VIA_COMMAND, ...headers });
  if (r.status !== 200) throw new Failure(`the runner answered ${r.status}: ${r.text.slice(0, 300)}`);
  const m = message(r.text);
  if (m.error) throw new Failure(m.error.message ?? JSON.stringify(m.error), 1);
  return m.result;
}

/** The runner's loopback, as `main` calls it. */
function remote(config, server) {
  return (method, params, headers = {}) => rpc(config, server, method, params, headers);
}

const firstSentence = (s = "") => (s.replace(/\s+/g, " ").match(/^.*?[.!?](?=\s|$)/)?.[0] ?? s).slice(0, 200);

/** A number bound worth saying: zod's safe-integer edges say nothing. */
const said = (n) => typeof n === "number" && Math.abs(n) < Number.MAX_SAFE_INTEGER;

/** A range, said briefly: "1 to 200", "at least 1", "at most 20", or nothing. */
function range(min, max, unit) {
  const lo = said(min) && min > 0 ? min : undefined;
  const hi = said(max) ? max : undefined;
  const u = (n) => (unit ? ` ${unit}${n === 1 ? "" : "s"}` : "");
  if (lo !== undefined && hi !== undefined) return lo === hi ? `exactly ${lo}${u(lo)}` : `${lo} to ${hi}${u(hi)}`;
  if (lo !== undefined) return `at least ${lo}${u(lo)}`;
  if (hi !== undefined) return `at most ${hi}${u(hi)}`;
  return "";
}

/**
 * A schema's type, with every bound the served schema states (AFK-8207):
 * lengths, counts, ranges, patterns and formats. A bound the schema doesn't
 * serve, such as a title's (AFK-1353), stays unsaid, as it does on MCP.
 */
export function typeOf(v = {}) {
  const variants = v.anyOf ?? v.oneOf;
  if (variants) return variants.map(typeOf).join(" | ");
  if (v.const !== undefined) return JSON.stringify(v.const);
  if (v.enum) return `one of ${v.enum.map((e) => JSON.stringify(e)).join(", ")}`;
  const type = Array.isArray(v.type) ? v.type.join("|") : (v.type ?? "object");
  const bits = [];
  if (type === "string") {
    const r = range(v.minLength, v.maxLength, "character");
    if (r) bits.push(r);
    if (v.pattern) bits.push(`matching ${v.pattern}`);
    if (v.format) bits.push(`a ${v.format}`);
  } else if (type === "number" || type === "integer") {
    const lo = said(v.minimum) ? v.minimum : said(v.exclusiveMinimum) ? `more than ${v.exclusiveMinimum}` : undefined;
    const hi = said(v.maximum) ? v.maximum : said(v.exclusiveMaximum) ? `less than ${v.exclusiveMaximum}` : undefined;
    if (typeof lo === "number" && typeof hi === "number") bits.push(`${lo} to ${hi}`);
    else {
      if (lo !== undefined) bits.push(typeof lo === "number" ? `at least ${lo}` : lo);
      if (hi !== undefined) bits.push(typeof hi === "number" ? `at most ${hi}` : hi);
    }
  } else if (type === "array") {
    const r = range(v.minItems, v.maxItems, "item");
    return `array${r ? ` of ${r}` : ""}${v.items ? `, each ${typeOf(v.items)}` : ""}`;
  }
  return bits.length ? `${type}, ${bits.join(", ")}` : type;
}

/** The object schemas whose fields a field's lines go on to list: its own, its array's items', or its variants'. */
function inner(v = {}) {
  if (v.properties) return [v];
  if (v.items) return inner(v.items);
  return (v.anyOf ?? v.oneOf ?? []).flatMap(inner);
}

/** One line per field, required or optional, then its own fields indented beneath it. */
function fields(schema, depth = 1) {
  const required = new Set(schema.required ?? []);
  const lines = [];
  for (const [k, v] of Object.entries(schema.properties ?? {})) {
    const words = v.description ? ` - ${v.description.replace(/\s+/g, " ")}` : "";
    lines.push(`${"  ".repeat(depth)}${k} (${required.has(k) ? "required" : "optional"}): ${typeOf(v)}${words}`);
    for (const o of inner(v)) lines.push(...fields(o, depth + 1));
  }
  return lines;
}

/** The tools this session is served, as its server lists them now. */
async function tools(call) {
  return (await call("tools/list", {})).tools ?? [];
}

/** A file's extension for the types a tool hands back, else what its subtype says. */
const EXTENSIONS = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "application/pdf": "pdf" };

function extensionOf(mimeType = "") {
  return EXTENSIONS[mimeType] ?? ((mimeType.split("/")[1] ?? "").replace(/[^a-z0-9]+/gi, "").slice(0, 10).toLowerCase() || "bin");
}

/** Where a result's files go: `$AFK_SCRATCH/afk-tool`, or a directory of this call's own where a session has no scratch. */
function filesDir(env) {
  if (env.AFK_SCRATCH) {
    const dir = path.join(env.AFK_SCRATCH, "afk-tool");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  }
  return mkdtempSync(path.join(tmpdir(), "afk-tool-"));
}

// What a browser call is told where this session's runner serves it no browser through afk-tool (AFK-10252).
export const NO_BROWSER =
  "this session's browser isn't served through afk-tool: call its tools as MCP tools where they are listed, and where none are, the session has no browser";

/**
 * One block of a result as the shell prints it: text as text; an image's or
 * a resource's bytes written to a file and named by its path, type and size;
 * anything else as one line of JSON.
 * @param {any} c @param {() => string} dir @param {string} stem
 */
function printed(c, dir, stem) {
  if (c.type === "text") return c.text.endsWith("\n") ? c.text : `${c.text}\n`;
  const bytes = typeof c.data === "string" ? c.data : typeof c.resource?.blob === "string" ? c.resource.blob : null;
  if (bytes === null) return `${JSON.stringify(c)}\n`;
  const mimeType = c.mimeType ?? c.resource?.mimeType ?? "application/octet-stream";
  const data = Buffer.from(bytes, "base64");
  const file = path.join(dir(), `${stem}.${extensionOf(mimeType)}`);
  writeFileSync(file, data, { mode: 0o600 });
  const from = c.resource?.uri ? `, from ${c.resource.uri}` : "";
  return `${c.type === "image" ? "image" : "file"}: ${file} (${mimeType}, ${data.length.toLocaleString("en-GB")} bytes${from}): open it with your read tool\n`;
}

/** A browser tool's name: the session's Playwright server's, never one of afk's. */
const BROWSER_TOOL = /^browser_/;

const USAGE = "usage: afk-tool list | afk-tool help <tool> | afk-tool <tool> < args.json\n";

/**
 * The command: what it prints, and its exit code. `serve` answers each
 * method in the runner's place, as the eval suite's fake does (AFK-7506).
 * @param {string[]} argv
 * @param {{ env?: Record<string, string | undefined>, stdin?: () => Promise<string>, out?: (s: string) => void, serve?: (method: string, params: object, headers: Record<string, string>) => Promise<any> }} io
 */
export async function main(argv, { env = process.env, stdin = readStdin, out = (s) => process.stdout.write(s), serve } = {}) {
  const [verb, name, ...rest] = argv;
  if (verb === "--help" || verb === "-h") {
    out(USAGE);
    return 0;
  }
  if (!verb || verb.startsWith("-") || rest.length > 0 || (verb !== "help" && name !== undefined)) throw new Failure(USAGE.trimEnd());
  const pinned = env.AFK_TOOL_SERVER;
  const config = serve ? null : readConfig(env);
  const on = (server) => serve ?? remote(config, server);
  const browserTool = (tool) => !pinned && BROWSER_TOOL.test(tool ?? "");
  // A browser tool on a session whose runner serves no browser: its own browser is an MCP server, or there is none.
  if (config && !config.browser && browserTool(verb === "help" ? name : verb)) {
    throw new Failure(NO_BROWSER, 1);
  }
  const call = on(pinned || (browserTool(verb === "help" ? name : verb) ? "playwright" : "harness"));
  if (verb === "list") {
    const listed = await tools(call);
    // The browser's tools after afk's own, where the runner serves it; a browser that can't start lists none.
    if (config?.browser && !pinned) listed.push(...(await tools(on("playwright")).catch(() => [])));
    for (const t of listed) out(`${t.name}\t${firstSentence(t.description)}\n`);
    return 0;
  }
  if (verb === "help") {
    if (!name) throw new Failure("usage: afk-tool help <tool>");
    const t = (await tools(call)).find((x) => x.name === name);
    if (!t) throw new Failure(`this session is served no tool named ${name}: afk-tool list names them`);
    const lines = fields(t.inputSchema ?? {});
    out(`${t.name}\n\n${t.description ?? ""}\n\nArguments, as one JSON object on stdin, each marked required or optional, with its type and any bound it must keep:\n`);
    out(lines.length ? `${lines.join("\n")}\n` : "  (none)\n");
    return 0;
  }
  const raw = (await stdin()).trim();
  // An unterminated heredoc reads as nothing (AFK-8207): refused, where the tool needs fields, rather than sent as {}.
  if (!raw) {
    const needs = (await tools(call)).find((x) => x.name === verb)?.inputSchema?.required ?? [];
    if (needs.length) throw new Failure(`stdin is empty, but ${verb} needs ${needs.join(", ")}: pass its JSON in a quoted heredoc (afk-tool ${verb} <<'EOF' ... EOF), with EOF alone on its last line`);
  }
  let args;
  try {
    args = raw ? JSON.parse(raw) : {};
  } catch (e) {
    throw new Failure(`stdin isn't JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Failure("stdin isn't one JSON object");
  const callId = randomUUID();
  const result = await call("tools/call", { name: verb, arguments: args }, { [CALL_ID_HEADER]: callId });
  let dir;
  const made = () => (dir ??= filesDir(env));
  (result?.content ?? []).forEach((c, i) => out(printed(c, made, `${verb}-${callId.slice(0, 8)}-${i + 1}`)));
  return result?.isError ? 1 : 0;
}

async function readStdin() {
  if (process.stdin.isTTY) return "";
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.stdout.on("error", (e) => process.exit(e.code === "EPIPE" ? 0 : 2));
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`afk-tool: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = e instanceof Failure ? e.code : 2;
  }
}
