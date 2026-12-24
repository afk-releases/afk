import path from "node:path";
import { machineTokens } from "../dial-out/identity";
import { environmentJoinOf } from "../gateway/environment-driver";
import { MAC_SERVICE_ROOT } from "../repo-path";

/**
 * How a Mac proves it is in the pool (AFK-646), on the scheme a cell's
 * token shares (`dial-out/identity.ts`, AFK-1095).
 *
 * **Add a Mac…** mints a *join code*: the new Mac's id, an expiry an hour
 * out, and a signature. The code goes on a command line, so it is single-use
 * and short-lived. The agent's setup trades it once for a *token*: the same id
 * and a signature of its own, which never expires and goes straight into the
 * Mac's login Keychain without being shown.
 *
 * Both are signed with the coordinator's own key,
 * `$AFK_HOME/mac-service/coordinator.key`, so nothing about a token is
 * stored. A Mac stays joined across a board being re-seeded, as the
 * integration tier's is at every restart: its next hello brings its row back.
 * Forgetting a Mac keeps its row with `forgotten_at` set, which is what
 * refuses its token from then on, and writes its id to `afkmac.forgotten`
 * beside the key, so neither a re-seed nor a restore lets it back in (AFK-2540).
 */

const macs = machineTokens("afkmac", path.join(/*turbopackIgnore: true*/ MAC_SERVICE_ROOT, "coordinator.key"), null, {
  whose: "this afk's",
  join: "join code",
  makeWith: "Add a Mac…",
});

/** A join code for a new Mac: `<mac id>.<expiry ms>.<signature>`. */
export function mintJoinCode(now = Date.now()): { code: string; macId: string; expiresAt: string } {
  const { token, id, expiresAt } = macs.mintJoin(now);
  return { code: token, macId: id, expiresAt };
}

/**
 * The Mac a join code is for, or why it is refused. Single use is the caller's: a Mac that already has a row has joined.
 * On a Do's own environment, a code the hub that deployed it minted is taken too (AFK-1683, `environment-driver.ts`),
 * and marks its Mac a guest: the agent the hub runs in a throwaway VM (AFK-9550).
 */
export function readJoinCode(code: string, now = Date.now()): { macId: string; guest?: true } | { refused: string } {
  const fromHub = environmentJoinOf(code, process.env, now);
  if (fromHub) return "refused" in fromHub ? fromHub : { ...fromHub, guest: true };
  const read = macs.readJoin(code, now);
  return "refused" in read ? read : { macId: read.id };
}

/** A joined Mac's token: `afkmac.<mac id>.<signature>`. */
export function macToken(macId: string): string {
  return macs.token(macId);
}

/** The Mac a token is signed for, or null. Null too where it was forgotten beside the key; its row is the caller's to check. */
export function macOfToken(token: string): string | null {
  return macs.idOf(token);
}

/** Refuse a Mac's token beside the key, whatever store this board runs on. */
export function forgetMacToken(macId: string): Promise<void> {
  return macs.forget(macId);
}

/** Read the key and its refusals off the thread: a server does, before it leads (AFK-15076). */
export function loadMacTokens(): Promise<void> {
  return macs.load();
}

/** The Mac a request's bearer names, or null. */
export function macOfRequest(req: Request): string | null {
  const token = /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "")?.[1];
  return token ? macOfToken(token) : null;
}
