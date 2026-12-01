// The eval suite's afk-tool (AFK-7506): the command a command-mode case
// reaches afk's tools by, answering from the suite's own harness mocks where
// a session's runner would answer, in the forms the real command takes,
// since it is the real command's `main` with this in the runner's place.
//
// `scripts/eval.ts` copies it, `runner/afk-tool.mjs` and the harness mocks
// into a directory of its own and puts that on the CLI's PATH, for
// `--tag by-command` (`prepareAfkTool` below):
//
//   <dir>/afk-tool              a shell launcher: node runs this file
//   <dir>/eval-afk-tool.mjs     this file
//   <dir>/afk-tool.mjs          the real command
//   <dir>/harness/              evals/mocks/harness, as the CLI's mock server reads it
//   <dir>/agents.json           what the fake answers for an agent responder
//
// A fixed responder answers as the CLI's mock server does: `{{input.x}}`
// and `{{file:…{input.x}…}}` filled the same way, and `error: true` an
// error. An agent responder, which the CLI hands to a model, answers by the
// first of its rules in agents.json whose conditions hold.
//
// Every call is written to the case's call log, `.afk-home/afk-tool-calls.jsonl`
// under the nearest directory above the shell's that holds one, as the line
// the CLI writes for a mocked call in its `mock_calls`, so a grader of the
// log reads what a grader of `mock_calls` reads for the same call.
//
// Plain JavaScript with no imports beyond node's, since it runs inside a
// case's sandbox from wherever it was copied.
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, isAbsolute } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** The call log, relative to the case's cwd: `CALL_LOG` in `by-command.ts`. */
export const CALL_LOG = ".afk-home/afk-tool-calls.jsonl";

const HARNESS = "mcp__harness__";

/** A value at a dotted path, as the CLI's mock server reads `{{input.a.0.b}}`. */
function at(value, path) {
  let v = value;
  for (const key of path.split(".")) {
    if (v === null || typeof v !== "object") return undefined;
    if (Array.isArray(v)) {
      if (!/^\d+$/.test(key)) return undefined;
      v = v[Number(key)];
      continue;
    }
    v = Object.hasOwn(v, key) ? v[key] : undefined;
  }
  return v;
}

/** A file-name segment the CLI lets `{input.x}` put into a fixture's name. */
const SEGMENT = /^(?!\.{1,2}$)[A-Za-z0-9._-]+$/;

/**
 * A fixed responder's body with the call's input filled in, as the CLI's mock
 * server fills it: the text, or the reason the call fails.
 * @param {string} body @param {object} input @param {string} dir
 * @returns {{ ok: true, text: string } | { ok: false, reason: string }}
 */
export function fill(body, input, dir) {
  let reason = null;
  const text = body.replace(/\{\{\s*(input\.[A-Za-z0-9_.-]+|file:(?:[^{}]|\{input\.[A-Za-z0-9_.-]+\})+?)\s*\}\}/g, (_, slot) => {
    if (slot.startsWith("input.")) {
      const v = at(input, slot.slice(6));
      return v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v);
    }
    let bad = null;
    const name = slot
      .slice(5)
      .trim()
      .replace(/\{input\.([A-Za-z0-9_.-]+)\}/g, (_, path) => {
        const v = at(input, path);
        const s = v === undefined || v === null ? "" : String(v);
        if (!SEGMENT.test(s)) bad = `{input.${path}} = ${v === undefined ? "(missing)" : JSON.stringify(v)} is not a plain file-name segment`;
        return s;
      });
    if (bad) {
      reason ??= bad;
      return "";
    }
    const file = resolve(dir, name);
    const rel = relative(dir, file);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
      reason ??= `{{file:${name}}} names a path outside the mock's directory`;
      return "";
    }
    if (!existsSync(file)) {
      reason ??= `{{file:${name}}}: no such fixture`;
      return "";
    }
    return readFileSync(file, "utf8");
  });
  return reason === null ? { ok: true, text } : { ok: false, reason };
}

/** A responder file: its frontmatter's fields and its body. */
function responder(text) {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!m) return { front: {}, body: text.trim() };
  const front = {};
  for (const line of m[1].split("\n")) {
    const kv = /^([a-z_]+):\s*(.*)$/.exec(line);
    if (kv) front[kv[1]] = kv[2].trim();
  }
  return { front, body: m[2].trim() };
}

/** Whether a call's input meets one condition of an agents.json rule (`Condition` in `by-command.ts`). */
function holds(input, c) {
  if (c.any) return c.any.some((d) => holds(input, d));
  if (c.present) return at(input, c.field) !== undefined;
  if ("equals" in c) return at(input, c.field) === c.equals;
  const re = new RegExp(c.matches, c.flags ?? "");
  const hit = c.fields.some((f) => {
    const v = at(input, f);
    return v !== undefined && re.test(typeof v === "string" ? v : JSON.stringify(v));
  });
  return c.not ? !hit : hit;
}

/** An agents.json answer's text with the call's input filled in: `{{input.x}}`, and `{{json:input.x}}` as a JSON value. */
function answer(text, input) {
  return text.replace(/\{\{(json:)?input\.([A-Za-z0-9_.-]+)\}\}/g, (_, json, path) => {
    const v = at(input, path);
    if (json) return JSON.stringify(v ?? null);
    return v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v);
  });
}

/**
 * One harness call answered from the mocks in `dir`: its text, and whether it
 * is an error, with the verdict the CLI records for it.
 * @param {string} dir @param {string} tool @param {object} input
 */
export function respond(dir, tool, input) {
  const file = join(dir, "harness", `${tool}.md`);
  if (!/^[A-Za-z0-9_-]+$/.test(tool) || !existsSync(file)) return { text: `no mock for harness/${tool}`, verdict: "tool_error" };
  const { front, body } = responder(readFileSync(file, "utf8"));
  if (front.type === "agent") {
    const rules = JSON.parse(readFileSync(join(dir, "agents.json"), "utf8"))[tool];
    if (!rules) return { text: `no answer for the agent responder ${tool}`, verdict: "tool_error" };
    const rule = rules.find((r) => (r.when ?? []).every((c) => holds(input, c)));
    return { text: answer(rule.text, input), verdict: rule.isError ? "tool_error" : "ok" };
  }
  const filled = fill(body, input, join(dir, "harness"));
  if (!filled.ok) return { text: filled.reason, verdict: "tool_error" };
  return { text: filled.text, verdict: front.error === "true" ? "tool_error" : "ok" };
}

/** A call's line in the call log: the CLI's `mock_calls` line for the same call made over MCP. */
export function logLine(tool, input, text, verdict) {
  return JSON.stringify({ tool: `${HARNESS}${tool}`, input, output: text, ...(verdict !== "ok" && { isError: true }), verdict });
}

/** The call log for a shell at `cwd`: the nearest one above it, or null where the case made none. */
export function callLog(cwd) {
  for (let d = resolve(cwd); ; d = dirname(d)) {
    const file = join(d, CALL_LOG);
    if (existsSync(file)) return file;
    if (dirname(d) === d) return null;
  }
}

/**
 * What answers `main` in the runner's place: the tools `_tools.json` lists,
 * and each call answered and logged.
 * @param {string} dir @param {string | null} log
 */
export function serveFrom(dir, log) {
  return async (method, params) => {
    if (method === "tools/list") return JSON.parse(readFileSync(join(dir, "harness", "_tools.json"), "utf8"));
    const input = params.arguments ?? {};
    const { text, verdict } = respond(dir, params.name, input);
    if (log) appendFileSync(log, `${logLine(params.name, input, text, verdict)}\n`);
    return { content: [{ type: "text", text }], ...(verdict !== "ok" && { isError: true }) };
  };
}

/**
 * The directory `scripts/eval.ts` puts on the CLI's PATH for a command-mode
 * run, made at `dest` from the repo at `root`: this fake, the real command it
 * runs, a copy of the harness mocks and the agent responders' rules
 * (`AGENTS_FILE` in `by-command.ts`). It sits under the home, since the Bash
 * sandbox reads a PATH directory there but nothing under the plugin, its
 * suite or the temp directory.
 * @param {string} root @param {string} dest
 */
export function prepareAfkTool(root, dest) {
  mkdirSync(dest, { recursive: true });
  copyFileSync(join(root, "scripts", "eval-afk-tool.mjs"), join(dest, "eval-afk-tool.mjs"));
  copyFileSync(join(root, "runner", "afk-tool.mjs"), join(dest, "afk-tool.mjs"));
  copyFileSync(join(root, "plugin", "afk", "evals-by-command", "afk-tool", "agents.json"), join(dest, "agents.json"));
  cpSync(join(root, "plugin", "afk", "evals", "mocks", "harness"), join(dest, "harness"), { recursive: true });
  writeFileSync(join(dest, "afk-tool"), '#!/bin/sh\nexec node "$(dirname "$0")/eval-afk-tool.mjs" "$@"\n', { mode: 0o755 });
}

// No top-level await: scripts/eval.ts imports this under tsx, which loads it as CommonJS.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  void (async () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const { main } = await import(pathToFileURL(join(dir, "afk-tool.mjs")).href);
    process.stdout.on("error", (e) => process.exit(e.code === "EPIPE" ? 0 : 2));
    try {
      process.exitCode = await main(process.argv.slice(2), { serve: serveFrom(dir, callLog(process.cwd())) });
    } catch (e) {
      process.stderr.write(`afk-tool: ${e instanceof Error ? e.message : String(e)}\n`);
      process.exitCode = typeof e?.code === "number" ? e.code : 2;
    }
  })();
}
