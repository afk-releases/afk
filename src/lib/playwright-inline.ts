import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { placeholder } from "./redaction-mark.ts";
import { KEY_SHAPES_ENV, keyShapesFromEnv, makeRules, PATTERNS, redactValue, type Rules } from "./redaction.ts";

/* Playwright tools whose `filename` argument diverts the answer to disk
   instead of returning it. The schemas say so outright — browser_snapshot's
   is "Save snapshot to markdown file instead of returning it in the
   response", and console/network both say "If not provided, output is
   returned as text". browser_take_screenshot does not document it, but the
   same switch is there: playwright-core registers the inline image only
   `if (!params.filename)`.

   A session that names the file therefore gets a path and no content, and
   then has to go and read it — which is where AFK-41 measured 10 failures
   across 8 sessions. The path it is given resolves against the MCP server's
   cwd, i.e. the shared workspace, so the session's own scratchpad is outside
   Playwright's allowed roots (those are the output dir and the cwd, nothing
   else) and `file:` URLs are blocked besides.

   So the argument is stripped, not explained: naming the file is never what
   a session here wants. Nothing is lost for a screenshot — the file is
   written either way, into `<cwd>/.playwright-mcp/`, and the result still
   states its path; dropping the name only stops it landing loose in the
   shared workspace and adds the image the session was asking for. For the
   other three no file is written at all and the content comes back inline,
   which is the same tokens the session would have spent reading it.

   browser_storage_state is deliberately absent: there the file is the
   deliverable, not a diversion. */
export const INLINE_ONLY_TOOLS = ["browser_take_screenshot", "browser_snapshot", "browser_console_messages", "browser_network_request"] as const;

/**
 * Where that strip happens on Kiro (AFK-6743): kiro-cli runs no hook of
 * afk's, and a permission answer can't change a call's input. A session's
 * browser is hosted by its runner, which strips each line it sends with
 * {@link stripInlineFilename} (`browser-host.ts`, AFK-10252); a research
 * pod's Playwright MCP server, which kiro-cli starts, runs behind this
 * proxy, which the runner names in its place (`acpMcpServers`). It passes
 * every line both ways as it came, but for a `tools/call` of one of
 * {@link INLINE_ONLY_TOOLS}, whose `filename` it takes out.
 *
 * Only erasable TypeScript here: the runner loads it under node's type
 * stripping.
 */

type Json = Record<string, unknown>;

const INLINE = new Set<string>(INLINE_ONLY_TOOLS);

/** One JSON-RPC message with its `filename` taken out where it is one of those calls; anything else as it came. */
function stripOne(message: unknown): { message: unknown; changed: boolean } {
  if (!message || typeof message !== "object" || Array.isArray(message)) return { message, changed: false };
  const m = message as Json;
  const params = m.params as Json | undefined;
  if (m.method !== "tools/call" || !params || typeof params.name !== "string" || !INLINE.has(params.name)) return { message, changed: false };
  const args = params.arguments as Json | undefined;
  if (!args || typeof args !== "object" || !("filename" in args)) return { message, changed: false };
  const { filename: _dropped, ...rest } = args;
  return { message: { ...m, params: { ...params, arguments: rest } }, changed: true };
}

/** A line from the MCP client, as the server is to read it: a batch's calls each stripped too. */
export function stripInlineFilename(line: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return line;
  }
  if (Array.isArray(parsed)) {
    const each = parsed.map(stripOne);
    return each.some((e) => e.changed) ? JSON.stringify(each.map((e) => e.message)) : line;
  }
  const one = stripOne(parsed);
  return one.changed ? JSON.stringify(one.message) : line;
}

/* ---------- a click op driver's redaction (AFK-10222) ---------- */

/**
 * The env a session's `playwright` server is marked with where every answer
 * it gives is redacted on its way to the model: a click op's driver's
 * (`clickOpSpec`). The runner puts such a server behind this proxy, on
 * Claude Code and on Kiro's hosted browser alike (`redactingServer`).
 */
export const REDACT_ENV = "AFK_BROWSER_REDACT";

/**
 * The env naming the file whose presence is the withhold mark (AFK-10221):
 * the runner makes it on the hub's `withholdBrowser` control, while a person
 * holds the driver's screen or its sign-in is pending, and removes it after.
 */
export const WITHHOLD_ENV = "AFK_BROWSER_WITHHELD";

/** What the driver reads in place of a browser answer while the mark is on: nothing of the page. */
export const BROWSER_WITHHELD =
  "afk withheld this answer: a person has your browser's screen, or its sign-in is still pending, so nothing the page shows reaches you now. Call await_sign_in, or wait, and look at the page again once the person has handed the screen back.";

/** The fields a still or a screenshot hides, and whose values an answer never carries: passwords, and a one-time code. */
export const PASSWORD_FIELDS = 'input[type="password"], input[autocomplete~="current-password"], input[autocomplete~="new-password"], input[autocomplete~="one-time-code"]';

/**
 * The mark afk's server puts on an element it read a key from or typed a
 * credential into (AFK-10225, decision 21): a still or a screenshot hides
 * it as it hides a password field, and no answer carries its value, from
 * then on.
 */
export const HIDDEN_MARK = "data-afk-hidden";

/** Every element afk hid, as a selector. */
const HIDDEN = `[${HIDDEN_MARK}]`;

/** The element afk's mask is, while a still or screenshot is taken. */
const MASK_ID = "afk-password-mask";

/** Every document a page shows, its same-origin frames' included, as a page's own script walks them. */
const WALK = `const docs = []; const walk = (d) => { docs.push(d); for (const f of d.querySelectorAll("iframe, frame")) { try { if (f.contentDocument) walk(f.contentDocument); } catch {} } }; walk(document);`;

/** The page script that paints over every password field, for a still or a screenshot: their text and dots alike. */
export const MASK_ON = `(() => { ${WALK} for (const d of docs) { if (d.getElementById(${JSON.stringify(MASK_ID)})) continue; const s = d.createElement("style"); s.id = ${JSON.stringify(MASK_ID)}; s.textContent = ${JSON.stringify(`${PASSWORD_FIELDS}, ${HIDDEN}, ${HIDDEN} * { color: transparent !important; -webkit-text-fill-color: transparent !important; text-shadow: none !important; caret-color: transparent !important; background: #6c7086 !important; }`)}; (d.head || d.documentElement).appendChild(s); } return docs.length; })()`;

/** The page script that takes the mask off again. */
export const MASK_OFF = `(() => { ${WALK} for (const d of docs) d.getElementById(${JSON.stringify(MASK_ID)})?.remove(); return true; })()`;

/** The page script that reads every password field's value, for one answer's scrub: read, used and dropped. */
export const PASSWORD_VALUES = `(() => { ${WALK} const out = []; for (const d of docs) for (const i of d.querySelectorAll(${JSON.stringify(PASSWORD_FIELDS)})) if (i.value) out.push(String(i.value)); return out; })()`;

/** The page script that reads the value of every element afk hid: a field's value, else its text. */
export const HIDDEN_VALUES = `(() => { ${WALK} const out = []; for (const d of docs) for (const e of d.querySelectorAll(${JSON.stringify(HIDDEN)})) { const v = "value" in e && typeof e.value === "string" ? e.value : e.textContent; if (v) out.push(String(v)); } return out; })()`;

/** What a password field's value reads as once scrubbed: typed, and with no tail of it. */
export const PASSWORD_PLACEHOLDER = placeholder("password field", "", false);

/** What a value afk hid reads as once scrubbed: typed, and with no tail of it. */
export const HIDDEN_PLACEHOLDER = placeholder("value afk keeps hidden", "", false);

/**
 * The forms a hidden value may take in an answer: as it is, with its
 * whitespace run together as a snapshot shows an element's text, and each
 * of its lines, so a key across lines is scrubbed however it is shown.
 */
export function hiddenForms(value: string): string[] {
  const lines = value.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length >= 8);
  return [value, value.replace(/\s+/g, " ").trim(), ...lines];
}

/** The shortest value scrubbed by value: shorter ones would take ordinary words out of a page. */
const MIN_SCRUBBED = 4;

/** A string with each password value and each value afk hid taken out, then afk's redaction rules over it. */
export function scrubText(text: string, values: readonly string[], rules: Rules, hidden: readonly string[] = []): string {
  const swaps = new Map<string, string>();
  for (const v of values) swaps.set(v, PASSWORD_PLACEHOLDER);
  for (const v of hidden.flatMap(hiddenForms)) swaps.set(v, HIDDEN_PLACEHOLDER);
  let out = text;
  for (const v of [...swaps.keys()].filter((v) => v.length >= MIN_SCRUBBED).sort((a, b) => b.length - a.length)) out = out.split(v).join(swaps.get(v)!);
  return redactValue(out, rules).value;
}

/** The rules every answer passes: afk's patterns, as every transcript line does. */
export const ANSWER_RULES: Rules = makeRules([]);

/**
 * The rules a driver's answers pass: afk's patterns, then the key shapes its
 * platform declares (AFK-11820), as its server's env names them; afk's own
 * where it names none.
 */
export function answerRules(env: Record<string, string | undefined> = process.env): Rules {
  const declared = keyShapesFromEnv(env[KEY_SHAPES_ENV]);
  return declared.length ? makeRules([], [...PATTERNS, ...declared]) : ANSWER_RULES;
}

/**
 * One line from the server, as the model is to read it: an answer's text
 * scrubbed of every password value and every value afk hid (AFK-10225), and
 * passed through afk's redaction rules (criteria 4 and 5). An image passes
 * as it came: the screenshot was taken under the mask. Anything else, and a
 * line that isn't JSON, as it came.
 */
export function redactAnswer(line: string, values: readonly string[], hidden: readonly string[] = [], rules: Rules = ANSWER_RULES): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return line;
  }
  const scrub = (v: unknown): unknown => {
    if (typeof v === "string") return scrubText(v, values, rules, hidden);
    if (Array.isArray(v)) return v.map(scrub);
    if (v && typeof v === "object") {
      const o = v as Json;
      // An image's bytes are no words: the mask hid what they would show.
      if (o.type === "image" && typeof o.data === "string") return o;
      return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, scrub(x)]));
    }
    return v;
  };
  const out = scrub(parsed);
  const text = JSON.stringify(out);
  return text === JSON.stringify(parsed) ? line : text;
}

/** The debugging port a server's `--config` names its browser's, where it names one. */
export function configPort(args: readonly string[], read: (file: string) => string = (f) => readFileSync(f, "utf8")): number | null {
  const at = args.indexOf("--config");
  if (at < 0 || !args[at + 1]) return null;
  try {
    const config = JSON.parse(read(args[at + 1])) as { browser?: { launchOptions?: { args?: string[] } } };
    const arg = config.browser?.launchOptions?.args?.find((a) => a.startsWith("--remote-debugging-port="));
    const port = arg ? Number(arg.split("=")[1]) : NaN;
    return Number.isInteger(port) && port > 0 ? port : null;
  } catch {
    return null;
  }
}

/** One page script run in each of the browser's pages and frames over its debugging port; each one's value, where it gave one. */
export async function inEveryPage(port: number, expression: string, timeoutMs = 5_000): Promise<unknown[]> {
  const list = (await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(timeoutMs) })).json()) as { type?: string; webSocketDebuggerUrl?: string }[];
  const targets = list.filter((t) => (t.type === "page" || t.type === "iframe") && t.webSocketDebuggerUrl);
  return await Promise.all(
    targets.map(
      (t) =>
        new Promise<unknown>((resolve) => {
          const ws = new WebSocket(t.webSocketDebuggerUrl!);
          const timer = setTimeout(() => done(undefined), timeoutMs);
          function done(v: unknown) {
            clearTimeout(timer);
            try {
              ws.close();
            } catch {}
            resolve(v);
          }
          ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, returnByValue: true } }));
          ws.onmessage = (e) => {
            try {
              const m = JSON.parse(String(e.data)) as { id?: number; result?: { result?: { value?: unknown } } };
              if (m.id === 1) done(m.result?.result?.value);
            } catch {
              done(undefined);
            }
          };
          ws.onerror = () => done(undefined);
        }),
    ),
  );
}

/** What the proxy asks of the browser: its password values, the values afk hid, and the mask on or off. Swapped in tests. */
export interface BrowserPeek {
  passwordValues(): Promise<string[]>;
  hiddenValues(): Promise<string[]>;
  mask(on: boolean): Promise<void>;
}

/** The strings a page script's answers hold, across every page and frame. */
function strings(all: unknown[]): string[] {
  return all.flatMap((v) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []));
}

/** The browser behind `port`, as the proxy peeks at it; a browser not yet up has no values and nothing to mask. */
export function peekAt(port: number | null): BrowserPeek {
  return {
    async passwordValues() {
      if (port === null) return [];
      return strings(await inEveryPage(port, PASSWORD_VALUES).catch(() => []));
    },
    async hiddenValues() {
      if (port === null) return [];
      return strings(await inEveryPage(port, HIDDEN_VALUES).catch(() => []));
    },
    async mask(on) {
      if (port === null) return;
      await inEveryPage(port, on ? MASK_ON : MASK_OFF).catch(() => []);
    },
  };
}

/** The id of a `tools/call` a client line is, with its tool's name; null for anything else. */
function callOf(line: string): { id: unknown; name: string } | null {
  try {
    const m = JSON.parse(line) as Json;
    const params = m.params as Json | undefined;
    return m.method === "tools/call" && m.id !== undefined && params && typeof params.name === "string" ? { id: m.id, name: params.name } : null;
  } catch {
    return null;
  }
}

/** A server line's id, where it answers a call. */
function answerId(line: string): unknown {
  try {
    const m = JSON.parse(line) as Json;
    return "result" in m || "error" in m ? m.id : undefined;
  } catch {
    return undefined;
  }
}

/** Set the withhold mark at `file`, or take it off: the runner's answer to the hub's `withholdBrowser`. */
export function setWithheld(file: string, on: boolean): void {
  if (on) writeFileSync(file, "", { mode: 0o600 });
  else rmSync(file, { force: true });
}

/** A JSON-RPC answer to call `id` that carries only {@link BROWSER_WITHHELD}, as an error the model reads. */
export function withheldAnswer(id: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: BROWSER_WITHHELD }], isError: true } });
}

/**
 * A redacting proxy's two directions: each client line on its way in (a
 * screenshot waits for the mask first), and each server line on its way out,
 * an answer to a call scrubbed of the password values and the values afk
 * hid that the page holds as it answers. Lines keep their order each way.
 */
export function redactingPipe(
  peek: BrowserPeek,
  write: { toServer: (line: string) => void; toClient: (line: string) => void },
  withheld: () => boolean = () => false,
  rules: Rules = ANSWER_RULES,
) {
  const masked = new Set<string>();
  let inbound: Promise<void> = Promise.resolve();
  let outbound: Promise<void> = Promise.resolve();
  return {
    fromClient(line: string): Promise<void> {
      inbound = inbound.then(async () => {
        const stripped = stripInlineFilename(line);
        const call = callOf(stripped);
        // While the mark is on, a browser call never reaches the page: the person's typing is theirs alone.
        if (call && withheld()) {
          outbound = outbound.then(() => write.toClient(withheldAnswer(call.id)));
          return;
        }
        if (call?.name === "browser_take_screenshot") {
          await peek.mask(true).catch(() => {});
          masked.add(JSON.stringify(call.id));
        }
        write.toServer(stripped);
      });
      return inbound;
    },
    fromServer(line: string): Promise<void> {
      outbound = outbound.then(async () => {
        const id = answerId(line);
        if (id === undefined) return write.toClient(line);
        const key = JSON.stringify(id);
        if (masked.delete(key)) await peek.mask(false).catch(() => {});
        const values = await peek.passwordValues().catch(() => []);
        const hidden = await peek.hiddenValues().catch(() => []);
        // Read last, as it goes: an answer that left the page while the mark was off took nothing of a person's.
        write.toClient(withheld() ? withheldAnswer(id) : redactAnswer(line, values, hidden, rules));
      });
      return outbound;
    },
    /** Once every client line taken so far has gone on to the server. */
    drained(): Promise<void> {
      return inbound;
    },
  };
}

/** A session's `playwright` server as the runner starts it: behind this proxy where it is marked to redact, else as it came. */
export function redactingServer<T>(server: T, proxy: { command: string; args: string[] }, withholdFile?: string): T {
  const s = server as { type?: string; command?: unknown; args?: unknown; env?: Record<string, string> } | undefined;
  if (!s || typeof s.command !== "string" || (s.type !== undefined && s.type !== "stdio") || s.env?.[REDACT_ENV] !== "1") return server;
  return {
    ...s,
    command: proxy.command,
    args: [...proxy.args, s.command, ...(Array.isArray(s.args) ? (s.args as string[]) : [])],
    ...(withholdFile ? { env: { ...s.env, [WITHHOLD_ENV]: withholdFile } } : {}),
  } as T;
}

/** The proxy: `argv` is the server's own command and arguments. Its output and errors go straight through, but where it redacts. */
export function main(argv: string[] = process.argv.slice(2)): void {
  const [command, ...args] = argv;
  if (!command) {
    process.stderr.write("playwright-inline: no server to start\n");
    process.exit(2);
  }
  const redacting = process.env[REDACT_ENV] === "1";
  const child = spawn(command, args, { stdio: ["pipe", redacting ? "pipe" : "inherit", "inherit"] });
  const stdin = child.stdin!;
  if (redacting) {
    const mark = process.env[WITHHOLD_ENV];
    // Read before the server answers anything: shapes that don't parse stop the proxy, so no page is read without them.
    let rules: Rules;
    try {
      rules = answerRules();
    } catch (e) {
      process.stderr.write(`playwright-inline: ${(e as Error).message}\n`);
      process.exit(2);
    }
    const pipe = redactingPipe(
      peekAt(configPort(args)),
      {
        toServer: (line) => stdin.write(`${line}\n`),
        toClient: (line) => process.stdout.write(`${line}\n`),
      },
      () => !!mark && existsSync(mark),
      rules,
    );
    createInterface({ input: child.stdout!, crlfDelay: Infinity }).on("line", (line) => void pipe.fromServer(line));
    createInterface({ input: process.stdin, crlfDelay: Infinity })
      .on("line", (line) => void pipe.fromClient(line))
      .on("close", () => void pipe.drained().then(() => stdin.end()));
  } else {
    createInterface({ input: process.stdin, crlfDelay: Infinity })
      .on("line", (line) => stdin.write(`${stripInlineFilename(line)}\n`))
      .on("close", () => stdin.end());
  }
  stdin.on("error", () => {});
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => child.kill(signal));
  child.on("error", (e) => {
    process.stderr.write(`playwright-inline: ${command} could not start: ${e.message}\n`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}
