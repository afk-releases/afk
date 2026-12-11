import { inputUuid } from "./engine-taken";
import type { LiveSessionFace } from "./live-session-face";
import { log } from "./log";
import type { RunnerLink } from "./runner-link";
import { untellUnreceived } from "./store/bound/sessions";

/**
 * What a server adopting a runner tells again (AFK-10649): a tell the
 * server before claimed and handed its runner a message for is in that
 * server's memory until the runner takes it (its inbox, the session's
 * input queue, the words held behind a first prompt), and goes with it.
 * The runner names in each hello what it received and has no stored frame
 * for, so a tell naming a message that is neither there nor held here was
 * never received: it is put back untold and told again, once, by the path a
 * tell to a live session takes.
 *
 * Read at the adoption, with the hello that brought it, and at each hello
 * for {@link RETELL_WINDOW_MS} after it, at most every
 * {@link RETELL_EVERY_MS}, for a departing server that claims a tell after
 * the adoption, whose claim is older than {@link RETELL_SETTLE_MS} by then.
 * A tell made after the window is left to the next revive, which tells again
 * what the session never heard (`untellUnheard`).
 */

/** How long after an adoption the hellos are read for what never arrived: well past a departing server's termination grace. */
export const RETELL_WINDOW_MS = { ms: 5 * 60_000 };
/** How often in that window. */
export const RETELL_EVERY_MS = { ms: 30_000 };
/** How old a tell is before a later read may tell it again: a runner says hello at the look after what it received changes and at least every 10 s, so it has named it twice by then where it has it (AFK-11118). */
export const RETELL_SETTLE_MS = { ms: 20_000 };

/** The uuids of the messages this server still holds for the session's runner. */
function heldHere(session: LiveSessionFace, link: RunnerLink): string[] {
  const held = [...session.inputQueue.pending(), ...(session.heldBehindFirst ?? [])].map(inputUuid);
  return [...held, link.inFlight].filter((u): u is string => u !== null);
}

/**
 * Put back untold what `session`'s runner never received, told before
 * `before`, and tell it again through `tell`. How many went back; 0 where
 * the runner frames nothing or named nothing in its hello, as one from before.
 */
export async function retellUnreceived(
  session: LiveSessionFace,
  link: RunnerLink,
  before: Date,
  tell: () => Promise<unknown>,
): Promise<number> {
  if (!link.takes || link.received === null) return 0;
  const { answers, saved, held } = await untellUnreceived(session.id, [...link.received, ...heldHere(session, link)], before.toISOString());
  const back = answers.length + saved.length;
  if (back + held.length === 0) return 0;
  log.info("session-manager", `${back + held.length} answers, saved words and held messages told to ${session.id} never reached its runner before it was adopted, so they are told again`);
  if (back > 0) await tell();
  // A person's held messages (AFK-13833) go again at its next idle moment, or its turn's end.
  if (held.length > 0) await session.sendHeldWhenIdle();
  return back + held.length;
}

/**
 * The reads after an adoption (AFK-10649): one now, then at each hello for
 * {@link RETELL_WINDOW_MS}, at most every {@link RETELL_EVERY_MS}, each
 * reading tells older than {@link RETELL_SETTLE_MS}.
 */
export function watchUnreceived(session: LiveSessionFace, link: RunnerLink, tell: () => Promise<unknown>, now = Date.now): void {
  const adoptedAt = now();
  let readAt = adoptedAt;
  const read = (before: Date) =>
    void retellUnreceived(session, link, before, tell).catch((e) =>
      log.error("session-manager", `could not tell ${session.id} again what its runner never received`, e),
    );
  read(new Date(adoptedAt));
  link.onHello = () => {
    const at = now();
    if (at - adoptedAt > RETELL_WINDOW_MS.ms) {
      link.onHello = null;
      return;
    }
    if (at - readAt < RETELL_EVERY_MS.ms) return;
    readAt = at;
    read(new Date(at - RETELL_SETTLE_MS.ms));
  };
}
