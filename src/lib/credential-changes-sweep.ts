import type { ClockSpec } from "./clock";
import { finishCredentialChange } from "./credential-files";
import type { Credential } from "./domain/credentials";
import { openBaoOut } from "./openbao-watch";
import {
  endCredentialChange,
  listClientCredentials,
  listCredentials,
  removeCredential,
  staleCredentialChanges,
  takeCredentialChange,
} from "./store/bound/credentials";
import { recordSettingWrite } from "./store/bound/people";
import { log } from "./log";

/**
 * Finishing a write of a credential cut by a restart (AFK-12591). Every
 * write of a row and its copies in OpenBao (an add, a change of reach,
 * Replace file, a Remove) records itself on the row as it starts, and clears
 * the record once the copies follow; while one stands, every other write of
 * that owner's variable is refused. A hub that stops in between, as an
 * install's roll stops a leader, leaves the record standing and the copies
 * half moved, so the row names a copy never written or still reaches a key
 * a person replaced or removed.
 *
 * Each minute, the leader takes over each record older than
 * {@link CREDENTIAL_CHANGES.boundMs} by the store's own clock, past the
 * slowest copy work a live write can still be doing: OpenBao answers each
 * call within 10 s (`bao` in `openbao.ts`) and the widest change makes about
 * forty, so a write past that bound has stopped. It stamps the record afresh
 * so no other tick takes it too, finishes it from what it records
 * (`finishCredentialChange`), then clears the record, or deletes the row of
 * a Remove, and records the act as a settings write with no person. A
 * failure keeps the fresh stamp, so the record is tried again once it passes
 * the bound once more, and its log line comes once a bound rather than once a
 * minute. While OpenBao is out the tick waits, as the alert poll does.
 */
export const CREDENTIAL_CHANGES = {
  everyMs: 60_000,
  boundMs: 15 * 60_000,
};

/** How many writes it finished. `boundMs` is the age past which a write is taken over. */
export async function finishCutChanges(boundMs = CREDENTIAL_CHANGES.boundMs): Promise<number> {
  if (openBaoOut()) return 0;
  let finished = 0;
  for (const stale of await staleCredentialChanges(boundMs)) {
    const taken = await takeCredentialChange(stale.id, stale.change!.at);
    if (taken && (await finishOne(taken))) finished++;
  }
  return finished;
}

/** One write taken over: finished and recorded, or logged and left for a later tick. */
async function finishOne(taken: Credential): Promise<boolean> {
  const { what, at: takenAt } = taken.change!;
  try {
    const rows = (taken.productId ? await listCredentials(taken.productId) : await listClientCredentials(taken.clientId!)).filter((c) => c.envVar === taken.envVar);
    const outcome = await finishCredentialChange(taken, rows);
    if (outcome === "remove") await removeCredential(taken.id, takenAt);
    else await endCredentialChange(taken.id, takenAt);
    const scope = taken.productId ? `product:${taken.productId}` : `client:${taken.clientId}`;
    await recordSettingWrite({
      person: null,
      scope,
      what: `${taken.productId ? "product" : "client"}.credential.${outcome === "remove" ? "remove" : "update"}`,
      value: { id: taken.id, envVar: taken.envVar, action: `${what.kind} finished after a restart cut it`, by: "afk" },
    });
    log.info("credentials", `${taken.envVar}'s ${what.kind} on row ${taken.id}, cut by a restart, is finished`);
    return true;
  } catch (e) {
    log.error("credentials", `${taken.envVar}'s ${what.kind} on row ${taken.id}, cut by a restart, could not be finished, so it is tried again in ${CREDENTIAL_CHANGES.boundMs / 60_000} minutes`, e);
    return false;
  }
}

/** The sweep's clock: soon after boot, then each minute. */
export const credentialChangesClock: ClockSpec = {
  name: "credential changes sweep",
  everyMs: CREDENTIAL_CHANGES.everyMs,
  tick: () => finishCutChanges(),
};
