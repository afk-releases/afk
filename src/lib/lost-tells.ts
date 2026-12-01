import { stampKey, stampKeys, type ToldStamp } from "./told-stamp";
import * as sessions from "./store/bound/sessions";
import * as ops from "./store/bound/ops";
import * as expiries from "./store/bound/expiries";
import * as findingStamps from "./store/bound/finding-stamps";
import * as settings from "./store/bound/settings";
import * as relationships from "./store/bound/relationships";
import * as replays from "./store/bound/journey-replays";
import * as deliveryLead from "./store/bound/delivery-lead";
import * as egress from "./store/bound/egress";
import * as guardrailHolds from "./store/bound/guardrail-holds";
import * as deliveryVerdicts from "./store/bound/delivery-verdicts";
import * as doMessages from "./store/bound/do-messages";
import * as products from "./store/bound/products";
import * as opsReference from "./store/bound/ops-reference";
import * as peerMessages from "./store/bound/peer-messages";
import * as amendments from "./store/bound/amendments";
import * as handOns from "./store/bound/hand-ons";
import * as clickOpPlatforms from "./store/bound/click-op-platforms";
import { log } from "./log";

/** What putting a stamp back writes: the store, which the suite opens as its own. */
export interface PutBackWorld {
  forgetOpsWakeAt: typeof ops.forgetOpsWakeAt;
  unmarkProposalWoken: typeof ops.unmarkProposalWoken;
  oweExpiryReview: typeof expiries.oweExpiryReview;
  unclaimFindingStamp: typeof findingStamps.unclaimFindingStamp;
  getSetting: typeof settings.getSetting;
  deleteSetting: typeof settings.deleteSetting;
  forgetReleaseWake: typeof relationships.forgetReleaseWake;
  unclaimRoundTold: typeof replays.unclaimRoundTold;
  claimAskCheckWake: typeof products.claimAskCheckWake;
  unstampDeliveryLead: typeof deliveryLead.unstampDeliveryLead;
  unmarkSuggestionsAskedAt: typeof egress.unmarkSuggestionsAskedAt;
  unmarkJudgeAskedAt: typeof guardrailHolds.unmarkJudgeAskedAt;
  unclaimPlatformTell: typeof clickOpPlatforms.unclaimPlatformTell;
  unmarkVerdictAskedAt: typeof deliveryVerdicts.unmarkVerdictAskedAt;
  unmarkVerdictToldAt: typeof deliveryVerdicts.unmarkVerdictToldAt;
  restoreRoleWords: typeof doMessages.restoreRoleWords;
  unstampOpsReferenceRead: typeof opsReference.unstampOpsReferenceRead;
  unclaimSavedPeerMessage: typeof peerMessages.unclaimSavedPeerMessage;
  unclaimAmendmentsTold: typeof amendments.unclaimAmendmentsTold;
  unclaimHandOns: typeof handOns.unclaimHandOns;
  easeDiskFilling: typeof sessions.easeDiskFilling;
}

/** What a put-back writes through, on the platform's store: the lost-tells sweep's world spreads the same. */
export const platformPutBack: PutBackWorld = {
  forgetOpsWakeAt: ops.forgetOpsWakeAt,
  unmarkProposalWoken: ops.unmarkProposalWoken,
  oweExpiryReview: expiries.oweExpiryReview,
  unclaimFindingStamp: findingStamps.unclaimFindingStamp,
  getSetting: settings.getSetting,
  deleteSetting: settings.deleteSetting,
  forgetReleaseWake: relationships.forgetReleaseWake,
  unclaimRoundTold: replays.unclaimRoundTold,
  claimAskCheckWake: products.claimAskCheckWake,
  unstampDeliveryLead: deliveryLead.unstampDeliveryLead,
  unmarkSuggestionsAskedAt: egress.unmarkSuggestionsAskedAt,
  unmarkJudgeAskedAt: guardrailHolds.unmarkJudgeAskedAt,
  unclaimPlatformTell: clickOpPlatforms.unclaimPlatformTell,
  unmarkVerdictAskedAt: deliveryVerdicts.unmarkVerdictAskedAt,
  unmarkVerdictToldAt: deliveryVerdicts.unmarkVerdictToldAt,
  restoreRoleWords: doMessages.restoreRoleWords,
  unstampOpsReferenceRead: opsReference.unstampOpsReferenceRead,
  unclaimSavedPeerMessage: peerMessages.unclaimSavedPeerMessage,
  unclaimAmendmentsTold: amendments.unclaimAmendmentsTold,
  unclaimHandOns: handOns.unclaimHandOns,
  easeDiskFilling: sessions.easeDiskFilling,
};

/** What the boot sweep's put-back reads besides. */
export interface LostTellsWorld extends PutBackWorld {
  getSession: typeof sessions.getSession;
  listToldEvents: typeof sessions.listToldEvents;
}

const platformWorld: LostTellsWorld = { getSession: sessions.getSession, listToldEvents: sessions.listToldEvents, ...platformPutBack };

/**
 * Put one stamp back, where it still reads what this tell wrote: a later
 * tick's stamp, or one already put back, is left alone. How many rows and
 * settings it changed, so a caller knows whether anything went back.
 */
export async function putBackStamp(productId: string, told: ToldStamp, world: PutBackWorld = platformWorld): Promise<number> {
  let changed = 0;
  if (told.kind === "ops-wake") {
    for (const subject of told.subjects) changed += await world.forgetOpsWakeAt(productId, told.wake, subject, told.at);
    for (const p of told.proposals) changed += await world.unmarkProposalWoken(productId, p.target, p.commit, told.at);
    if (told.review) changed += await world.oweExpiryReview(productId, told.at);
  } else if (told.kind === "finding") {
    changed += await world.unclaimFindingStamp(told.reading, told.role, told.at, productId);
  } else if (told.kind === "release") {
    changed += await world.forgetReleaseWake(told.relationship, told.release, told.at);
  } else if (told.kind === "replay-round" || told.kind === "replay-slow") {
    changed += await world.unclaimRoundTold(told.replay, told.at);
  } else if (told.kind === "ask-checks") {
    // The day's claim, back to what it was where it still reads this wake's.
    if (await world.claimAskCheckWake(productId, told.at, told.prev)) changed++;
  } else if (told.kind === "delivery-lead") {
    changed += await world.unstampDeliveryLead(productId, told.stamp, told.at, told.before);
  } else if (told.kind === "egress-asked") {
    changed += await world.unmarkSuggestionsAskedAt(productId, told.hosts, told.at);
  } else if (told.kind === "guardrail") {
    // Asked again by the next `guardrailSweep`, where nothing has asked or judged it since.
    changed += await world.unmarkJudgeAskedAt(told.hold, told.at);
  } else if (told.kind === "platform-told") {
    // Untold again, where it still reads this tell's, so the next `guardrailSweep` tells that product's Security lead (AFK-11816).
    changed += await world.unclaimPlatformTell(told.hold, told.product, told.at);
  } else if (told.kind === "delivery-verdict") {
    // Asked or told again by the next `deliveryVerdictSweep`, where nothing has judged it or claimed the tell since (AFK-9711).
    changed += told.leg === "asked" ? await world.unmarkVerdictAskedAt(told.verdict, told.at) : await world.unmarkVerdictToldAt(told.verdict, told.at);
  } else if (told.kind === "role-words") {
    // Deleted once woken, so saved again, where nothing newer is owed under the key.
    const { job, key, message, event, wakeLabel } = told;
    changed += await world.restoreRoleWords({ productId, job, key, message, event, wakeLabel });
  } else if (told.kind === "ops-reference") {
    // Back to the read that stood before, so the next tick wakes the lead for the same versions.
    changed += await world.unstampOpsReferenceRead(productId, told.at, told.before);
  } else if (told.kind === "peer-saved") {
    // Saved again for its reader, where the claim still reads this turn's, so the next turn hears it.
    changed += await world.unclaimSavedPeerMessage(told.id, told.at);
  } else if (told.kind === "amendments") {
    // Untold again where the claim still reads this tell's, so the amendment retry sweep tells them again.
    changed += await world.unclaimAmendmentsTold(told.ids, told.at);
  } else if (told.kind === "hand-on") {
    // Back to the stamp each entry had before, where it still reads this tell's, so the hand-on sweep tells it again (AFK-10210).
    changed += await world.unclaimHandOns(told.entries, told.at);
  } else if (told.kind === "disk") {
    // Its filling ended, where its newest disk event is still this one's, so the next reading past the share tells it again (AFK-9717).
    changed += await world.easeDiskFilling(told.session, told.since);
  } else if ((await world.getSetting(told.key)) === told.value) {
    await world.deleteSetting(told.key);
    changed++;
  }
  return changed;
}

/**
 * The stamps a restart left on words no session heard (AFK-5305): for each
 * of these rows the boot sweep ended or errored that is a product's role
 * session with no `cli_session_id`, so never reached its first turn, every
 * stamp its events carry is put back, and the next tick tells again. A row
 * that reached a turn is left: a session that came up and then died is the
 * lost-tells sweep's (`lost-tells-sweep.ts`, AFK-5650), and so is one whose
 * start failed on an OpenBao outage before the restart, which it puts back
 * once OpenBao is back (AFK-6122). Returns how many stamps went back.
 */
export async function putBackLostTells(sessionIds: readonly string[], world: LostTellsWorld = platformWorld): Promise<number> {
  let put = 0;
  for (const id of sessionIds) {
    const row = await world.getSession(id);
    if (!row || row.altitude !== "product" || row.cliSessionId) continue;
    for (const e of await world.listToldEvents(id)) {
      const told = (e.payload as { told?: ToldStamp } | null)?.told;
      if (!told) continue;
      try {
        if ((await putBackStamp(row.attachId, told, world)) > 0) put++;
      } catch (err) {
        log.error("lost-tells", `could not put back what ${id}'s ${e.type} stamped`, err);
      }
    }
  }
  return put;
}

/** What putting back a replaced session's unheard words reads besides. */
export interface UnheardWorld extends LostTellsWorld {
  toldHeard: typeof sessions.toldHeard;
  appendSessionEvent: typeof sessions.appendSessionEvent;
}

const unheardWorld: UnheardWorld = { ...platformWorld, toldHeard: sessions.toldHeard, appendSessionEvent: sessions.appendSessionEvent };

/**
 * The stamps on words a role's session never heard, put back as a wake
 * replaces it after a turn that said nothing (AFK-9176): each told event
 * on it that `toldHeard` doesn't read as heard, whose stamp still reads
 * this tell's, so its teller's next tick says it again to the fresh
 * session. A replace is an end for good, which the lost-tells sweep passes
 * over, so nothing else would. Each put-back writes `told_lost`, as the
 * sweep's does, so the sweep counts it toward its bound and reads the
 * event no more. Returns how many stamps went back.
 */
export async function putBackUnheard(sessionId: string, world: UnheardWorld = unheardWorld): Promise<number> {
  const row = await world.getSession(sessionId);
  if (!row || row.altitude !== "product") return 0;
  let put = 0;
  for (const e of await world.listToldEvents(sessionId)) {
    const told = (e.payload as { told?: ToldStamp } | null)?.told;
    if (!told) continue;
    try {
      if (await world.toldHeard(sessionId, e.seq)) continue;
      if ((await putBackStamp(row.attachId, told, world)) === 0) continue;
      const keys = told.kind === "amendments" || told.kind === "hand-on" ? { keys: stampKeys(told).map((k) => `${row.attachId}:${k}`) } : {};
      await world.appendSessionEvent(sessionId, "told_lost", { seq: e.seq, type: e.type, key: `${row.attachId}:${stampKey(told)}`, ...keys });
      put++;
    } catch (err) {
      log.error("lost-tells", `could not put back what ${sessionId}'s ${e.type} stamped`, err);
    }
  }
  return put;
}
