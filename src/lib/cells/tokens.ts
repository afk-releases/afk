import path from "node:path";
import { machineTokens } from "../dial-out/identity";
import { CELLS_ROOT } from "../repo-path";

/**
 * How a cell proves it is this hub's (AFK-811), on the scheme a Mac's token
 * shares (`dial-out/identity.ts`, AFK-1095).
 *
 * **Add a cell…** mints a *join token*: the new cell's id, an expiry an hour
 * out, and a signature. It goes into the cell chart's install, so it is
 * single-use (a cell that already has a row has joined) and short-lived. The
 * cell's agent trades it once, on the door's join hostname, for its first
 * client certificate and a *cell token*: the same id with a signature of its
 * own, which never expires and lives only in the agent's own Secret. From
 * then on the agent reaches the hub on the machines hostname with both.
 *
 * Both are signed with the hub's cells key, `$AFK_HOME/cells/tokens.key`, so
 * nothing about a token is stored. Forgetting a cell sets `forgotten_at`,
 * which refuses its token, and writes its id to `afkcell.forgotten` beside
 * the key, so a store restored from elsewhere can't let it back in (AFK-2540).
 */

const cells = machineTokens("afkcell", path.join(/*turbopackIgnore: true*/ CELLS_ROOT, "tokens.key"), "afkjoin", {
  whose: "this hub's",
  join: "join token",
  makeWith: "Add a cell…",
});

/** A join token for a new cell: `afkjoin.<cell id>.<expiry ms>.<signature>`. */
export function mintJoinToken(now = Date.now()): { token: string; cellId: string; expiresAt: string } {
  const { token, id, expiresAt } = cells.mintJoin(now);
  return { token, cellId: id, expiresAt };
}

/** The cell a join token is for, or why it is refused. Single use is the caller's. */
export function readJoinToken(token: string, now = Date.now()): { cellId: string } | { refused: string } {
  const read = cells.readJoin(token, now);
  return "refused" in read ? read : { cellId: read.id };
}

/** A joined cell's token: `afkcell.<cell id>.<signature>`. */
export function cellToken(cellId: string): string {
  return cells.token(cellId);
}

/** The cell a token is signed for, or null. Null too where it was forgotten beside the key; its row is the caller's to check. */
export function cellOfToken(token: string): string | null {
  return cells.idOf(token);
}

/** Refuse a cell's token beside the key, whatever store this hub runs on. */
export function forgetCellToken(cellId: string): Promise<void> {
  return cells.forget(cellId);
}

/** Read the key and its refusals off the thread: a server does, before it leads (AFK-15076). */
export function loadCellTokens(): Promise<void> {
  return cells.load();
}
