import { getSetting, setSettingQuietly } from "../store/bound/settings";
import { GATEWAY_TOKEN_TTL_S } from "./token";

/**
 * Revoked gateway tokens (AFK-1000), by time: per session, the second at or
 * before which its tokens are refused. A session's pod is suspended or
 * deleted, and its tokens go with it; a resume boots with a token issued
 * after, which works. Kept in a setting, so a restart of the hub forgets
 * none, and each entry only as long as a token could outlive it.
 *
 * An eval pod's token (AFK-4320) names its Do's session but is revoked under
 * a key of its own (AFK-7672), {@link EVAL_REVOCATION} and the session, which
 * the cell's gateway checks an `eval` token against in place of the
 * session's: the run outlives its Do's suspension or preemption, and ends
 * with the run, with the session's end for good, or under the kill switch.
 */

const SETTING = "gateway_revoked";

/** What an eval's tokens are revoked under, before the session's id: never a session id, which has no `:`. */
export const EVAL_REVOCATION = "eval:";

async function read(): Promise<Record<string, number>> {
  try {
    const v = JSON.parse((await getSetting(SETTING)) ?? "{}") as Record<string, unknown>;
    return Object.fromEntries(Object.entries(v).filter((e): e is [string, number] => typeof e[1] === "number"));
  } catch {
    return {};
  }
}

/** Every revocation still in force: what each gateway's orders carry. */
export async function gatewayRevocations(now = Date.now()): Promise<Record<string, number>> {
  const floor = Math.floor(now / 1000) - GATEWAY_TOKEN_TTL_S;
  return Object.fromEntries(Object.entries(await read()).filter(([, at]) => at > floor));
}

/** Refuse every token of this session issued up to now: its eval's apart (AFK-7672). */
export async function revokeGatewayTokens(sessionId: string, now = Date.now()): Promise<void> {
  const kept = await gatewayRevocations(now);
  kept[sessionId] = Math.floor(now / 1000);
  await setSettingQuietly(SETTING, JSON.stringify(kept));
}

/**
 * Refuse this session's eval tokens issued at or before second `at`. No write
 * lowers a time the key already holds, so a late end of one run never lets
 * an older token back in.
 */
export async function revokeEvalTokens(sessionId: string, at: number, now = Date.now()): Promise<void> {
  const kept = await gatewayRevocations(now);
  const key = EVAL_REVOCATION + sessionId;
  if ((kept[key] ?? -1) >= at) return;
  kept[key] = Math.floor(at);
  await setSettingQuietly(SETTING, JSON.stringify(kept));
}

/**
 * Each session's eval token in use, by the second it was issued: one at a
 * time, as `run_eval` runs one. In memory, so a restart of the hub forgets
 * it, and a token then lives to its own expiry, the run's deadline.
 */
const g = globalThis as unknown as { __afkEvalTokens?: Map<string, number> };
const evalTokens = (g.__afkEvalTokens ??= new Map<string, number>());

/** An eval's token was issued for this session at second `iat`. */
export function evalTokenIssued(sessionId: string, iat: number): void {
  evalTokens.set(sessionId, iat);
}

/**
 * The run whose token was issued at `iat` has ended: that token is refused,
 * stamped at its own issue, so the session's next run's token, issued after,
 * works whatever second this lands in.
 */
export async function evalEnded(sessionId: string, iat: number, now = Date.now()): Promise<void> {
  if (evalTokens.get(sessionId) === iat) evalTokens.delete(sessionId);
  await revokeEvalTokens(sessionId, iat, now);
}

/** The session is gone for good (its Sandbox deleted): its eval in use, if any, goes with it. */
export async function evalEndsWithSession(sessionId: string, now = Date.now()): Promise<void> {
  const iat = evalTokens.get(sessionId);
  if (iat === undefined) return;
  evalTokens.delete(sessionId);
  await revokeEvalTokens(sessionId, iat, now);
}
