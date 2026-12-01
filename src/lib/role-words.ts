import { claimRoleWords, deleteRoleWords, restoreRoleWords, roleWordsDue, saveRoleWords, unclaimRoleWords } from "./store/bound/do-messages";
import type { RoleJob } from "./domain/jobs";
import { refusedForGood } from "./domain/sessions";
import type { RoleWords } from "./store/do-messages";
import type { PlatformText } from "./platform-text";
import { savedDoMessage } from "./wakes";
import { roleWakes } from "./role-wakes";
import type { TellResult } from "./live-session-face";
import type { ClockSpec } from "./clock";
import { log } from "./log";
import { withStamp, type ToldEvent, type ToldStamp } from "./told-stamp";

/**
 * Words a standing role must hear, kept until it does (AFK-2070). Since
 * AFK-2018 `SessionManager.tell` holds a word for a role that is finishing
 * and runs it again once the role has gone; where that run's wake is refused
 * (the kill switch engaged) the words were only logged. Now they are saved
 * first (`do_messages`, addressed to the role), claimed as told when said,
 * put back wherever they never arrive, and deleted once the role is told or
 * woken with them — saved again where that wake never comes up (AFK-2569),
 * or where a restart takes it before its first turn, from the words their
 * event carries as its stamp (`told-stamp.ts`, AFK-5661).
 * What is still saved, the sweep says again.
 *
 * A wake refused because the role, or a skill it needs, is off is not tried
 * every minute until someone turns it on: those words are dropped, as they
 * were before AFK-2018. So too on a product archived, or with a slug no
 * cell runs (AFK-10741), whose every start would fail at once.
 */

/** How long a teller may hold its claim before the sweep takes the words over: a crash between saying and settling. */
export const ROLE_WORDS_CLAIM_MS = 10 * 60 * 1000;

/** How old saved words are before the sweep says them: their own teller is still saying them before this. */
export const ROLE_WORDS_SETTLE_MS = 30 * 1000;

/** The sweep's grain: a refused wake is tried again within the minute. */
export const ROLE_WORDS_SWEEP_MS = 60 * 1000;


/**
 * Save words for a product's role under `key`, then say them through the
 * one door (`roleWakes.tell`): told where it is live, held for its turn
 * end where it is finishing, else woken with them.
 */
export async function tellRole(
  to: { productId: string; job: RoleJob },
  key: string,
  said: { message: PlatformText; event: { type: ToldEvent; payload: unknown } },
  opts: { wakeLabel: string },
): Promise<TellResult> {
  return await (await keepForRole(to, key, said, opts))();
}

/**
 * Save words for a product's role under `key` and hand back what says them,
 * for a caller that saves inside a person's request and says them after the
 * reply (AFK-8419): owed from the save, so the sweep says them where the
 * say never runs.
 */
export async function keepForRole(
  to: { productId: string; job: RoleJob },
  key: string,
  said: { message: PlatformText; event: { type: ToldEvent; payload: unknown } },
  opts: { wakeLabel: string },
): Promise<() => Promise<TellResult>> {
  const words = await saveRoleWords({
    productId: to.productId,
    job: to.job,
    key,
    message: said.message,
    event: said.event,
    wakeLabel: opts.wakeLabel,
  });
  return () => sayRoleWords(words);
}

/**
 * Say saved words once: claimed in `say`, put back in `untell`, and deleted
 * once they came to something final. Exported for a teller that saves its
 * words in a transaction of its own, as a stored hold does (AFK-11121).
 */
export async function sayRoleWords(words: RoleWords, now = () => Date.now()): Promise<TellResult> {
  let claimed: RoleWords | null = null;
  // The version last claimed, kept past `untell`: a refused wake puts the words back before `settled` hears it.
  let said: RoleWords | null = null;
  return await roleWakes.tell(
    { roleOf: { productId: words.productId, job: words.job as RoleJob } },
    async () => {
      claimed = await claimRoleWords(words.id, new Date(now() - ROLE_WORDS_CLAIM_MS).toISOString());
      if (!claimed) return null;
      said = claimed;
      const { job, key, message, event, wakeLabel } = claimed;
      // Words whose teller stamped its own (the contract sweep's release) ride with that stamp, which tells them again.
      const own = (event.payload as { told?: ToldStamp } | null)?.told;
      return {
        message: savedDoMessage(claimed),
        event: own ? event : withStamp(event.type as ToldEvent, event.payload, { kind: "role-words", job, key, message, event, wakeLabel }),
      };
    },
    {
      key: words.key,
      ifAway: "wake",
      wake: { label: words.wakeLabel, attended: false },
      untell: async () => {
        if (claimed) await unclaimRoleWords(claimed.id, claimed.savedAt);
        claimed = null;
      },
      settled: async (r) => {
        // Woken, deleted, and the wake never came up (AFK-2569): owed again, for the sweep.
        if ("refused" in r && r.refused === "start-failed") {
          const { productId, job, key, message, event, wakeLabel } = words;
          await restoreRoleWords({ productId, job, key, message, event, wakeLabel });
          return;
        }
        if ("refused" in r && refusedForGood(r.refused)) {
          if (!said) return;
          log.info("role-words", `${words.job} on ${words.productId} is off (${r.refused}), so its words "${words.key}" are dropped`);
          await deleteRoleWords(said.id, said.savedAt);
          return;
        }
        if (!claimed) return;
        if ("told" in r || "woke" in r) await deleteRoleWords(claimed.id, claimed.savedAt);
      },
    },
  );
}

/** Say again every role's words still owed: a refused wake, a held run that came to nothing, a teller that crashed. */
export async function sweepRoleWords(now = Date.now()): Promise<number> {
  const due = await roleWordsDue(new Date(now - ROLE_WORDS_SETTLE_MS).toISOString(), new Date(now - ROLE_WORDS_CLAIM_MS).toISOString());
  let said = 0;
  for (const words of due) {
    try {
      const r = await sayRoleWords(words, () => now);
      if ("told" in r || "woke" in r) said++;
    } catch (e) {
      log.error("role-words", `could not say ${words.job}'s owed words "${words.key}" on ${words.productId}`, e);
    }
  }
  return said;
}

export const roleWordsClock: ClockSpec = {
  name: "owed words sweep",
  // Carries words a person's ask or a Do's delivery left a role forward, so it still wakes on the tier (AFK-2459).
  carriesActs: true,
  everyMs: ROLE_WORDS_SWEEP_MS,
  tick: (now) => sweepRoleWords(now.getTime()),
};
