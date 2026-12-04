/**
 * Kiro's tools under the names afk's readers know (AFK-6741, the Kiro plan's
 * decision 14): each built-in of kiro-cli's v3 engine (KAS) becomes the
 * Claude Code tool it matches, with its input fields renamed to match, so
 * the session screen's rows, consent quotes and `startsBuilding` read a Kiro
 * session as they read a Claude Code one.
 *
 * A KAS `tool_call` doesn't name its tool. It carries a title, an ACP kind
 * and `rawInput`, and the shell's call id starts `run_command_`; a
 * permission request adds `_meta.kiro.toolId`. So a call is recognised by
 * those, as measured on KAS 0.63 to 0.66 (AFK-6713's trace, and Kiro Crew's
 * live wire captures):
 *
 * | KAS call | Becomes |
 * |---|---|
 * | `run_command` (kind `execute`, `command`) | `Bash` (`command`, `description`, `run_in_background`, `timeout`) |
 * | `read_file`, "Read File" (`path`, `offset`, `limit`) | `Read` (`file_path`, `offset`, `limit`) |
 * | `fs_write`, "Write File" (`path`, `text`) | `Write` (`file_path`, `content`) |
 * | `fs_append`, "Append to File" (`path`, `text`) | `Write` (`file_path`, `content`) |
 * | `str_replace`, "Replace in File" (`path`, `oldStr`, `newStr`) | `Edit` (`file_path`, `old_string`, `new_string`, `replace_all`) |
 * | `grep_search`, "Grep Search" (`query`) | `Grep` (`pattern`, `path`) |
 * | `file_search`, "File Search" (`query`) | `Glob` (`pattern`, `path`) |
 * | `web_fetch` (`url`) | `WebFetch` (`url`) |
 * | `remote_web_search` (`query`) | `WebSearch` (`query`) |
 * | `invoke_sub_agent` | `Agent` (`description`, `prompt`) |
 * | `run_command` running `afk-tool <tool>` with a heredoc (`guardrails/afk-tool-harness.ts`) | `mcp__harness__<tool>` (`mcp__playwright__<tool>` for a `browser_<tool>`, AFK-10252), the heredoc's JSON, `via: "afk-tool"` |
 * | `@<server>/<tool>` (its arguments, bare) | `mcp__<server>__<tool>`, its arguments |
 * | anything else | its id (or its title in snake case), `rawInput` as it came |
 *
 * Only erasable TypeScript here: the runner loads it under node's type
 * stripping.
 */

import { harnessCallOf, VIA_AFK_TOOL } from "./guardrails/afk-tool-harness.ts";

export type ToolInput = Record<string, unknown>;

/** What one KAS tool call has said of itself so far, gathered from its `tool_call`, its updates and its permission request. */
export interface KiroCall {
  toolCallId: string;
  title?: string;
  kind?: string;
  rawInput?: unknown;
  /** `_meta.kiro.toolId` from a permission request, the one place KAS names its tool. */
  toolId?: string;
}

/** A call as afk's readers know it. */
export interface MappedTool {
  name: string;
  input: ToolInput;
  /** `afk-tool` where a shell call stood for this harness call (AFK-7503). */
  via?: string;
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** Only the fields that are there: a renamed input carries no `undefined`. */
function defined(input: ToolInput): ToolInput {
  return Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined));
}

/** "List Directory" → `list_directory`: a KAS built-in's id, read from its title. */
function snake(title: string): string {
  return title.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

/** Which KAS built-in a call is, by what it has said of itself: its id where a permission request named it, else its title, call id and input. */
export function kiroToolId(call: KiroCall): string | null {
  const raw = (call.rawInput && typeof call.rawInput === "object" ? call.rawInput : {}) as ToolInput;
  const title = (call.title ?? "").trim();
  // An MCP call before its id: a permission request names one `<server>/<tool>` (AFK-6743).
  if (typeof raw.tool_id === "string" && raw.tool_id.includes("::")) return "mcp";
  if (/^@[^/\s]+\/\S+$/.test(title)) return "mcp";
  if (call.toolId) return /^@?[^/\s]+\/\S+$/.test(call.toolId) ? "mcp" : call.toolId;
  if (call.toolCallId.startsWith("run_command_") || (call.kind === "execute" && typeof raw.command === "string")) return "run_command";
  switch (title) {
    case "Read File":
      return "read_file";
    case "Write File":
      return "fs_write";
    case "Append to File":
      return "fs_append";
    case "Replace in File":
      return "str_replace";
    case "Grep Search":
      return "grep_search";
    case "File Search":
      return "file_search";
    case "Tool Load":
      return "tool_load";
  }
  if ("oldStr" in raw || "newStr" in raw) return "str_replace";
  if (call.kind === "fetch" && typeof raw.url === "string") return "web_fetch";
  if (call.kind === "search" && typeof raw.query === "string" && /web/i.test(title)) return "remote_web_search";
  if (call.kind === "read" && typeof raw.path === "string") return "read_file";
  return title ? snake(title) : null;
}

/** The `<server>::<tool>` a wrapped MCP call names, or undefined where `rawInput` is the bare arguments. */
function wrappedTool(raw: ToolInput): string | undefined {
  return typeof raw.tool_id === "string" && raw.tool_id.includes("::") ? raw.tool_id : undefined;
}

/**
 * An MCP call's arguments (AFK-12861). KAS reports them bare as the call's
 * `rawInput` (its `reportedToolInput` unwraps the model's `tool_call`), so
 * the input is `rawInput` whole. Only the wrapper `{tool_id: "<server>::<tool>",
 * arguments}` is unwrapped, never an input because it has an `arguments` key.
 */
function mcpArguments(raw: ToolInput): ToolInput {
  if (wrappedTool(raw) === undefined) return raw;
  return raw.arguments && typeof raw.arguments === "object" && !Array.isArray(raw.arguments) ? (raw.arguments as ToolInput) : {};
}

/** A KAS call under the name and fields afk's readers know (the table above). */
export function mapKiroTool(call: KiroCall): MappedTool {
  const raw = (call.rawInput && typeof call.rawInput === "object" && !Array.isArray(call.rawInput) ? call.rawInput : {}) as ToolInput;
  const id = kiroToolId(call);
  const path = str(raw.path) ?? str(raw.file_path) ?? str(raw.targetFile);
  switch (id) {
    case "mcp": {
      const named = wrappedTool(raw)?.split("::") ?? /^@([^/\s]+)\/(\S+)$/.exec(call.title ?? "")?.slice(1) ?? /^@?([^/\s]+)\/(\S+)$/.exec(call.toolId ?? "")?.slice(1) ?? [];
      const [server, tool] = named;
      return server && tool ? { name: `mcp__${server}__${tool}`, input: mcpArguments(raw) } : { name: "mcp", input: raw };
    }
    case "run_command":
    case "execute_bash": {
      // A shell call to afk-tool is the harness call it stands for (AFK-7503).
      const harness = harnessCallOf(raw.command);
      if (harness) return { ...harness, via: VIA_AFK_TOOL };
      return { name: "Bash", input: defined({ command: str(raw.command) ?? "", description: str(raw.description), run_in_background: raw.run_in_background === true ? true : undefined, timeout: num(raw.timeout) }) };
    }
    case "read_file":
      return { name: "Read", input: defined({ file_path: path ?? "", offset: num(raw.offset), limit: num(raw.limit) }) };
    case "fs_write":
    case "fs_append":
      return { name: "Write", input: defined({ file_path: path ?? "", content: str(raw.text) ?? str(raw.content) ?? "" }) };
    case "str_replace":
      return { name: "Edit", input: defined({ file_path: path ?? "", old_string: str(raw.oldStr) ?? "", new_string: str(raw.newStr) ?? "", replace_all: raw.replace_all === true ? true : undefined }) };
    case "grep_search":
      return { name: "Grep", input: defined({ pattern: str(raw.query) ?? str(raw.pattern) ?? "", path: str(raw.path) ?? str(raw.includePattern) }) };
    case "file_search":
      return { name: "Glob", input: defined({ pattern: str(raw.query) ?? str(raw.pattern) ?? "", path: str(raw.path) }) };
    case "web_fetch":
      return { name: "WebFetch", input: defined({ url: str(raw.url) ?? "" }) };
    case "remote_web_search":
    case "web_search":
      return { name: "WebSearch", input: defined({ query: str(raw.query) ?? "" }) };
    case "invoke_sub_agent":
      return {
        name: "Agent",
        input: defined({ description: str(raw.description) ?? str(raw.__tool_use_purpose) ?? str(raw.name) ?? "", prompt: str(raw.prompt) ?? str(raw.task) ?? "" }),
      };
  }
  return { name: id ?? "tool", input: raw };
}

/**
 * Words for the steering note an ACP session reads beside its briefing (the
 * Kiro plan's decision 18): afk's briefings and skills name Claude Code's
 * tools, and this says which of Kiro's each one is.
 */
export const KIRO_TOOL_NOTE = [
  "afk's briefing and skills name Claude Code's tools. On this session they are Kiro's:",
  "- Bash is execute_bash (run a shell command; run_in_background for a long one, such as a server: afk counts it as running, and tells you when it exits).",
  "- Read is read_file; Write is fs_write (or fs_append); Edit is str_replace.",
  "- Grep is grep_search; Glob is file_search.",
  "- WebFetch is web_fetch; WebSearch is web_search.",
  "- Agent (a subagent) is invoke_sub_agent.",
  "- A tool named mcp__<server>__<tool> is that server's MCP tool, <tool> on the server <server>: mcp__harness__read_todo is read_todo on harness.",
  "- A skill named afk:<name> is Kiro's skill <name>: load it with disclose_context (name: \"<name>\") when the briefing says to use the skill, before anything else it asks.",
  "- SendMessage is mcp__harness__send_message (to, message), and ListAgents is mcp__harness__list_agents: afk's relay carries both.",
  "- Tools no row here names, such as TodoWrite and Skill, aren't served on this session.",
  "- afk may refuse a call: you then hear why at the start of your next turn, in a note from afk.",
].join("\n");

/** How a Kiro session reaches its browser (AFK-10252): by `afk-tool`, as an MCP server, or not at all, and why. */
export type KiroBrowser = { how: "command" } | { how: "mcp" } | { how: "none"; why: string };

/**
 * The steering document `afk-browser` (AFK-10252): how a session whose afk
 * tools go by command reaches its browser, or why a session has none, so it
 * is never left looking for tools that never appear. A session whose browser
 * is an MCP server reads nothing more: its tools are listed as any are.
 */
export function kiroBrowserNote(browser: KiroBrowser): string | null {
  if (browser.how === "mcp") return null;
  if (browser.how === "none") {
    return [
      `This session has no browser: afk could not start it (${browser.why}).`,
      "- No browser tool is served here, mcp__playwright__<tool> and browser_<tool> included, so don't look for one.",
      "- Where the work needs a browser, say so and why, in your answer or on a question card, rather than working round it.",
    ].join("\n");
  }
  return [
    "Your browser's tools are reached with afk-tool too, as afk's own are, never as MCP tools:",
    "- `afk-tool list` lists them beside afk's, each named browser_<tool>, and `afk-tool help browser_navigate` gives a tool's arguments.",
    "- Wherever the briefing or a skill names mcp__playwright__<tool>, call afk-tool <tool> with its input as one JSON object in a quoted heredoc:",
    "",
    "    afk-tool browser_navigate <<'JSON'",
    '    {"url": "https://app.localhost"}',
    "    JSON",
    "",
    "- A screenshot comes back as a file whose path afk-tool prints: open it with read_file to see it, and to show it to a person.",
    "- A person may take control of the browser from afk's session screen; your call then waits until they hand it back.",
  ].join("\n");
}

/**
 * afk's words on its memory (AFK-8675), the steering document `afk-memory`
 * a session with a memory folder reads beside its briefing, followed by the
 * folder's `MEMORY.md` as it read when the session opened. On Claude Code
 * the CLI says this itself; Kiro says nothing of afk's folder.
 */
export function kiroMemoryNote(dir: string, index: string): string {
  const words = [
    `afk keeps a memory for this session: notes that outlast the conversation, as files in the folder ${dir}. Kiro's own memory is off here, and its memory tool is refused.`,
    "- MEMORY.md, below, lists every memory in the folder by its description. Before you act on a memory the list points to, read its file with read_file: the line is only a summary, and the memory may have gone stale.",
    "- A memory is one fact in one file in that folder, named in short kebab-case with .md at the end, which starts with this frontmatter:",
    "  ---",
    "  name: <the file name, without .md>",
    "  description: <one line, from which a later session decides whether to read it>",
    "  metadata:",
    "    type: user | feedback | project | reference",
    "  ---",
    "  The fact follows. user: who a person is and how they work. feedback: how a person asked for the work to be done, with why. project: work in flight, a goal or a constraint that the code and its history don't show, with dates written out. reference: where something outside lives, such as a URL or a dashboard.",
    "- Before you add a memory, look for the file that already covers the fact, and update that file instead. Delete a memory that turns out to be wrong.",
    "- Leave out what the code, the product's documents or the todo list already hold, and what matters only to this conversation.",
    "- afk writes MEMORY.md itself from each file's description, so never edit it. Write, change and delete memories with fs_write, str_replace and execute_bash: afk carries each change to its store, and from there to other sessions.",
  ].join("\n");
  const listed = index.trim() ? index.trimEnd() : "The folder holds no memories yet.";
  return `${words}\n\n# MEMORY.md\n\n${listed}\n`;
}

/**
 * One repo's own instructions as a session is given them (AFK-9118), in a
 * Kiro session's steering and a Claude Code session's system prompt
 * (AFK-9193): what the text is, the commit it was read at and where it holds,
 * then the text, and where the text was cut at the cap, where to read the rest.
 */
export function repoInstructionsNote(repo: string, file: string, commit: string, content: string, cut: boolean, cap: number): string {
  const head = `The repo ${repo} gives these instructions to agents working in it, in the ${file} at its root, as the repo's main has it at ${commit.slice(0, 12)}. They hold wherever you work in a clone of ${repo}.`;
  const tail = cut ? `\n\n[afk cut this at ${cap} characters. Read the rest from ${file} at the root of your clone of ${repo}.]` : "";
  return `${head}\n\n${content.trimEnd()}${tail}\n`;
}

/** The line a Kiro prompt carries in place of an attached file afk could not pass to Kiro (AFK-10000), so the session knows it was left out. */
export function kiroLeftOut(name: string, kind: string): string {
  return `[afk: ${name} (${kind}) was attached, but afk could not pass it to Kiro, so it is left out of this message]`;
}

/** What a call to Kiro's own `memory` tool is refused with (AFK-8675): where this session's memories go instead. */
export function kiroMemoryRefusal(dir: string | null): string {
  return dir
    ? `Kiro's own memory is off on afk. Keep a memory as a file in afk's memory folder, ${dir}, as the steering document afk-memory says.`
    : "Kiro's own memory is off on afk, and this session has no memory folder of afk's, so it keeps no memories.";
}
