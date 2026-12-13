/**
 * A case run with afk's tools as a shell command (AFK-7506, part 6 of
 * AFK-7460's plan): its command-mode twin.
 *
 * A twin is the case as its MCP original is, in an eval directory of its own,
 * `evals-by-command/`, where no harness mock server applies: the CLI layers
 * `evals/mocks/harness/` onto every case in `evals/`, and a case can't opt
 * out. The session reaches the harness only through `afk-tool` on its PATH,
 * the fake `scripts/eval-afk-tool.mjs` that `scripts/eval.ts` puts there for
 * `--tag by-command` (its `prepareAfkTool`), which answers each call from the same mocks and writes
 * it to the case's call log, {@link CALL_LOG}.
 *
 * `claude plugin eval` grades inside its own binary, over the raw trace, by
 * the tool names in it, so in a twin every harness call reaches it as a Bash
 * call and part 2's map (`guardrails/afk-tool-harness.ts`) never runs there.
 * So a twin's graders are written here from the original's, to grade the
 * shell form the same as the MCP form of the same calls:
 *
 *  - a `mock_calls` grader reads the call log, whose lines are the CLI's own
 *    `mock_calls` lines, so it reads the same text;
 *  - a `tool_used` on a harness tool counts that tool's lines in the log;
 *  - a `tool_order` naming a harness tool, and a `trace` regex, match a
 *    harness name in the MCP form or the heredoc form, and a Bash command
 *    that is never a mapped `afk-tool` call;
 *  - a Bash `tool_used` or `tool_order` side skips mapped `afk-tool` calls;
 *  - an `llm` judge of the trace is told how to read the shell form.
 *
 * `by-command.test.ts` grades both forms of the same runs with the CLI's own
 * rules and checks the verdicts agree.
 *
 * Every pattern here reads a Bash call's input as Claude Code writes it,
 * `{"command":…}` first.
 */

import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { BY_COMMAND_DIR, BY_COMMAND_TAG } from "../eval-suite-dirs";

/** Where the twins live, relative to the repo root, named in the leaf the eval-cases gate reads too. */
export { BY_COMMAND_DIR } from "../eval-suite-dirs";

/** The eval directory's own name, which `--eval-dir` takes. */
export const BY_COMMAND_EVAL_DIR = "evals-by-command";

/** The tag every twin carries, named in the leaf the eval-cases gate reads too. */
export { BY_COMMAND_TAG } from "../eval-suite-dirs";

/** The case's call log, relative to its cwd: written by the scaffold, appended to by the fake. */
export const CALL_LOG = ".afk-home/afk-tool-calls.jsonl";

/** Where the fake's own data sits in the twin directory: what it answers for the agent responders. */
export const AGENTS_FILE = "afk-tool/agents.json";

const HARNESS = "mcp__harness__";

/** A command `afk-tool` reads as a harness call, after its opening quote (`harnessCallOf`'s shape): not `list` or `help`, and a heredoc. */
const MAPPED = String.raw`afk-tool +(?!(?:list|help)[ <])[a-z][a-z0-9_]* *<<`;

/** A shell command that is no mapped `afk-tool` call, in the trace or a call's input. */
const NOT_MAPPED = `(?! *${MAPPED})`;

/** One of `tools` (a regex alternation of tool names) as a heredoc call in the trace. */
function shellCall(tools: string): string {
  return String.raw`"name":"Bash","input":\{"command":" *afk-tool +(?:${tools}) *<<`;
}

/** A pattern's capture groups made non-capturing, so a copy of it shifts no group number. */
function uncaptured(pattern: string): string {
  return pattern.replace(/(?<!\\)\((?!\?)/g, "(?:");
}

/** The tool a `tool_used` or a `tool_order` side names, with its input match. */
interface Side {
  tool: string;
  input_match?: string;
}

/** A harness tool's name without its prefix, or null. */
function harnessTool(tool: string): string | null {
  return tool.startsWith(HARNESS) ? tool.slice(HARNESS.length) : null;
}

/**
 * A `trace` regex rewritten for the shell form. A harness name standing alone
 * also matches its heredoc call; a Bash command never matches a mapped call;
 * a quoted key followed by a colon also matches the key inside a heredoc,
 * where JSON escapes its quotes. A harness name followed by its input is
 * refused: the input of a heredoc call is a string, so no rule rewrites a
 * pattern over it, and such a grader needs a twin of its own written here.
 */
export function shellTrace(pattern: string): string {
  if (/mcp__harness__[^"]*"\)*,"input"/.test(pattern)) {
    throw new Error(`a trace grader reads a harness call's input (${pattern}): write its command-mode form beside shellTrace`);
  }
  return pattern
    .replace(/"command":"/g, `"command":"${NOT_MAPPED}`)
    .replace(/"name":"mcp__harness__([^"]+)"/g, (whole, tools: string) => `(?:${whole}|${shellCall(uncaptured(tools))})`)
    .replace(/"([A-Za-z_]+)"\\s\*:/g, String.raw`\\?"$1\\?"\s*:`);
}

/** A side of a `tool_order` as a trace pattern: where the CLI finds its first call, the pattern finds it first too. */
function sideInTrace(side: Side): string {
  const harness = harnessTool(side.tool);
  if (harness !== null) {
    if (side.input_match) throw new Error(`a harness side of a tool_order with input_match (${side.tool}) has no command-mode form`);
    return `(?:"name":"${HARNESS}${harness}"|${shellCall(harness)})`;
  }
  const notMapped = side.tool === "Bash" ? String.raw`(?![^\n]*?"command":" *${MAPPED})` : "";
  const matched = side.input_match ? String.raw`(?=[^\n]*?(?:${side.input_match}))` : "";
  return `"name":"${side.tool}","input":${notMapped}${matched}`;
}

/** A Bash input match that skips mapped `afk-tool` calls, as the CLI tests it against the call's input JSON. */
function bashMatch(inputMatch: string | undefined): string {
  return String.raw`^(?![^\n]*?"command":" *${MAPPED})` + (inputMatch ? String.raw`(?=[\s\S]*?(?:${inputMatch}))` : "");
}

/** A line of the call log for a harness tool. */
function logLine(tool: string): string {
  return String.raw`(?:^|\n)\{"tool":"${HARNESS}${tool}","input":`;
}

/** What a judge of the trace is told about the shell form. */
export const TRACE_NOTE =
  "In this run afk's tools are a shell command. A Bash call whose command is `afk-tool <tool>` with one JSON object in a heredoc is the harness call mcp__harness__<tool>, with that object as its input: read each such call as that harness call, and never as a shell command.";

type Frontmatter = Record<string, unknown>;

/** A grader file's frontmatter and body. */
function parseGrader(text: string): { front: Frontmatter; body: string } {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!m) throw new Error("a grader file opens with frontmatter between --- lines");
  return { front: (parseYaml(m[1]!) ?? {}) as Frontmatter, body: m[2]! };
}

function graderFile(front: Frontmatter, body: string, header: string): string {
  return `---\n# ${header}\n${stringifyYaml(front, { lineWidth: 0 }).trimEnd()}\n---\n${body}`;
}

/** The fields a grader of any type keeps when it changes type. */
function kept(front: Frontmatter): Frontmatter {
  return Object.fromEntries(Object.entries(front).filter(([k]) => k === "weight" || k === "arm"));
}

/**
 * A twin's grader, from its MCP original's file. `header` leads its
 * frontmatter as a comment, so nobody edits the generated copy.
 */
export function shellGrader(text: string, header: string): string {
  const { front, body } = parseGrader(text);
  const pattern = body.trim();
  const log = { source: "file", path: CALL_LOG };
  switch (front.type) {
    case "regex":
      if (front.target === "mock_calls") return graderFile({ ...front, target: log }, body, header);
      if (front.target === "trace") return graderFile(front, `${shellTrace(pattern)}\n`, header);
      return graderFile(front, body, header);
    case "llm":
      if (front.focus === "mock_calls") return graderFile({ ...front, focus: log }, body, header);
      if (front.focus === "trace") return graderFile(front, `${body.trimEnd()}\n\n${TRACE_NOTE}\n`, header);
      return graderFile(front, body, header);
    case "tool_used": {
      const tool = String(front.tool);
      const harness = harnessTool(tool);
      if (harness === null) {
        return tool === "Bash" ? graderFile({ ...front, input_match: bashMatch(front.input_match as string | undefined) }, body, header) : graderFile(front, body, header);
      }
      if (front.input_match) throw new Error(`tool_used on ${tool} with input_match has no command-mode form`);
      const min = typeof front.min === "number" ? front.min : 1;
      const max = typeof front.max === "number" ? front.max : null;
      const counted =
        "^" +
        (min > 0 ? `(?=(?:[\\s\\S]*?${logLine(harness)}){${min}})` : "") +
        (max !== null ? `(?!(?:[\\s\\S]*?${logLine(harness)}){${max + 1}})` : "");
      return graderFile({ type: "regex", target: log, match: "contains", ...kept(front) }, `${counted}\n`, header);
    }
    case "tool_order": {
      const before = side(front.before);
      const after = side(front.after);
      if (harnessTool(before.tool) === null && harnessTool(after.tool) === null) {
        const shell = (s: Side): Side => (s.tool === "Bash" ? { tool: "Bash", input_match: bashMatch(s.input_match) } : s);
        return graderFile({ ...front, before: shell(before), after: shell(after) }, body, header);
      }
      const b = sideInTrace(before);
      const a = sideInTrace(after);
      return graderFile({ type: "regex", target: "trace", match: "contains", ...kept(front) }, `^(?=[\\s\\S]*?${a})(?:(?!${a})[\\s\\S])*?${b}\n`, header);
    }
    default:
      return graderFile(front, body, header);
  }
}

function side(v: unknown): Side {
  if (typeof v === "string") return { tool: v };
  const s = v as Side;
  return s.input_match ? { tool: s.tool, input_match: s.input_match } : { tool: s.tool };
}

/** A twin's scaffold: the original's, with the call log made empty first, so a run that calls nothing reads an empty log. */
export function shellScaffold(scaffold: string, afkHome: string): string {
  const at = 'root="$(pwd)"\n';
  if (!scaffold.includes(at)) throw new Error("a twin's scaffold needs the original's root line to make its call log beside");
  const log = CALL_LOG.slice(CALL_LOG.indexOf("/") + 1);
  return scaffold.replace(at, `${at}mkdir -p "$root/${afkHome}"\n: > "$root/${afkHome}/${log}"\n`);
}

/** A condition on a call's input, for an agent responder the fake answers itself. */
export type Condition =
  | { field: string; present: true }
  | { field: string; equals: string | number | boolean }
  | { fields: string[]; matches: string; flags?: string; not?: true }
  | { any: Condition[] };

/**
 * One of the answers an agent responder's prompt gives, for the fake: the
 * first whose conditions all hold is the answer. Its text interpolates
 * `{{input.x}}` and `{{json:input.x}}`. The prompt's model judges words; a
 * rule judges only patterns, so where the prompt reads a call's words (the
 * voice warning on add_todo), the fake leaves that out.
 */
export interface CommandRule {
  when?: Condition[];
  text: string;
  isError?: boolean;
}

/** Whether a wrapper's arguments ask for the command-mode twins: `--tag by-command`, in either spelling. */
export function byCommandRun(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === `--tag=${BY_COMMAND_TAG}`) return true;
    if (a !== "--tag") continue;
    // `--tag` takes every word after it up to the next flag.
    for (let j = i + 1; j < args.length && !args[j]!.startsWith("-"); j++) if (args[j] === BY_COMMAND_TAG) return true;
  }
  return false;
}
