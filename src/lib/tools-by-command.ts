import type { Account } from "./domain/clients";
import type { SessionSpec } from "./session-spec";
import { AFK_TOOL_NOTE } from "./afk-tool-note";
import { getSession, recordSessionToolsByCommand } from "./store/bound/sessions";
import { todoToolsByCommand } from "./store/bound/products";

/*
 * Whether a session reaches afk's tools as a shell command, `afk-tool`,
 * rather than as the harness MCP server (AFK-7507, plan 7ac1d014 part 5).
 *
 * Two settings move a session, each off by default and set only by an Admin
 * at All clients:
 *  - its account's, which moves every session that starts on the account,
 *    whatever its job;
 *  - its todo's, which moves only that todo's Dos, on any account, and never
 *    its Verify, a session of the product's rather than the todo's.
 *
 * A session takes the way at its first spawn, which records it, and every
 * revive reads that record rather than the settings: a briefing is recorded
 * once (ADR 0008), so a change reaches the next session started, never one
 * already running (the UX manager's ruling, AFK-7499). A session no spawn
 * recorded, one from before the switch, revives on MCP as it started.
 */

/** The server a session reaching afk's tools by command is served on its runner's loopback alone. */
export const COMMAND_SERVER = "harness";

/** What a session is, as the switch reads it. */
export interface SwitchedSession {
  job: string;
  altitude: string;
  attachId: string;
}

/** What the decision reads: the store's, unless a test hands its own. */
export interface SwitchReads {
  session: (id: string) => Promise<SwitchedSession | null>;
  todo: (id: string) => Promise<boolean | null>;
  record: (id: string, wanted: boolean) => Promise<boolean | null>;
}

const STORE_READS: SwitchReads = {
  session: getSession,
  todo: todoToolsByCommand,
  record: recordSessionToolsByCommand,
};

/** Whether a session starting now would reach afk's tools by command: its account says so, or it is a Do on a todo that does. */
export async function wantsCommand(session: SwitchedSession, account: Pick<Account, "toolsByCommand">, todo: SwitchReads["todo"]): Promise<boolean> {
  if (account.toolsByCommand) return true;
  return session.job === "do" && session.altitude === "todo" && (await todo(session.attachId)) === true;
}

/**
 * The way this spawn takes (AFK-7507): what the session's first spawn
 * recorded, or, where none has, what the settings say now, recorded here.
 * `resuming`, a spawn that loads a conversation already begun, records MCP
 * where nothing was recorded, since that conversation's briefing has no
 * note.
 */
export async function toolsByCommandAtSpawn(
  sessionId: string,
  account: Pick<Account, "toolsByCommand">,
  resuming: boolean,
  reads: SwitchReads = STORE_READS,
): Promise<boolean> {
  const session = await reads.session(sessionId);
  if (!session) return false;
  const wanted = !resuming && (await wantsCommand(session, account, reads.todo));
  return (await reads.record(sessionId, wanted)) === true;
}

/** A spec for a session that reaches afk's tools by command: the note at the foot of its briefing, and its harness served on the loopback alone. */
export function byCommandSpec(spec: SessionSpec): SessionSpec {
  return { ...spec, toolsByCommand: true, systemPromptAppend: `${spec.systemPromptAppend}\n\n${AFK_TOOL_NOTE}` };
}
