/**
 * What a session that reaches afk's tools as a shell command reads about
 * `afk-tool` (AFK-7507), at the foot of its briefing, in place of the harness
 * MCP server it is not handed. Its words follow the command's forms (plan
 * 7ac1d014, decision 6) and the one shape part 2 maps back to the harness
 * call (`afk-tool-call.ts`): the input in a quoted heredoc, nothing after it.
 * Its 1.2.1 case is do-todo-small-change's twin (`eval-suite/cases.ts`).
 */
export const AFK_TOOL_NOTE = [
  "afk's tools are not MCP tools in this session: reach each one with the shell command `afk-tool`, in Bash.",
  "- `afk-tool list` gives one line per tool, and `afk-tool help <tool>` gives a tool's description and arguments.",
  "- `afk-tool <tool>` calls it, with its input as one JSON object in a quoted heredoc and nothing after the heredoc:",
  "",
  "    afk-tool read_todo <<'JSON'",
  '    {"todo_id": "AFK-1"}',
  "    JSON",
  "",
  "- It prints the tool's answer, and exits 0 when done, 1 when the tool refused (its words printed), and 2 on a usage error.",
  "- Give each call a timeout of 600000 ms: a call on machine work holds up to 8 minutes, then says how it stands, and calling it again keeps waiting.",
  "- A call that would wait on a person or a role returns at once, as stored, and the answer reaches you as a message in a later turn.",
  "Wherever this briefing or a skill names one of afk's tools, by its name or as mcp__harness__<tool>, call it this way.",
].join("\n");
