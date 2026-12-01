/**
 * An `afk-tool` call as a shell runs it (AFK-7505): the command a session
 * reaches afk's tools by where it has no harness MCP server (AFK-7502). The
 * hooks that read Bash commands let such a call through without parsing its
 * heredoc, and the call map (AFK-7503) reads the same shape.
 *
 * Only a command that can run nothing else counts, since it skips the deny
 * list: exactly `afk-tool <word> [<word>]`, then at most one heredoc whose
 * tag is quoted (`<<'JSON'` or `<<"JSON"`, so no shell expands its body, and
 * never `<<-`), with no line of its body equal to the tag and nothing after
 * its closing line. Anything else, an `afk-tool` chained, piped, redirected
 * or defined as a function first included, is judged as any Bash call is.
 *
 * A guardrail file, since it decides what the deny list never reads.
 * Erasable TypeScript with no imports, since the runner runs `memory-sync.ts`
 * under node's type stripping.
 */

/** The command's words after `afk-tool`, and its heredoc's body, or null where it has none. */
export interface AfkToolCall {
  args: string[];
  body: string | null;
}

const WORD = "[A-Za-z0-9_][A-Za-z0-9_.-]*";
const HEAD = new RegExp(`^[ \\t]*afk-tool((?:[ \\t]+${WORD}){1,2})[ \\t]*(?:<<[ \\t]*(?:'(${WORD})'|"(${WORD})")[ \\t]*)?$`);

/** The `afk-tool` call a Bash command is, or null where it is anything else. */
export function afkToolCall(command: string): AfkToolCall | null {
  const lines = command.replace(/\s+$/, "").split("\n");
  const head = HEAD.exec(lines[0]);
  if (!head) return null;
  const args = head[1].trim().split(/[ \t]+/);
  const tag = head[2] ?? head[3];
  if (!tag) return lines.length === 1 ? { args, body: null } : null;
  // The heredoc ends at the first line equal to its tag, which must be the last.
  const end = lines.indexOf(tag, 1);
  if (end !== lines.length - 1) return null;
  return { args, body: lines.slice(1, end).join("\n") };
}

/** Whether a Bash command is an `afk-tool` call and nothing else. */
export function isAfkToolCall(command: unknown): boolean {
  return typeof command === "string" && afkToolCall(command) !== null;
}
