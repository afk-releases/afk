import { HELD_FOR_ORIGIN } from "./domain/cards";
import { isRoleJob } from "./domain/sessions";
import { heldAnswers } from "./held-answers";
import { liveSessions } from "./live-sessions";
import { answersAsFiler } from "./job-profiles";
import { log } from "./log";
import { beyondItsProduct, draftCard, draftedTodo, draftOf, fileDraft, storeDraftCard } from "./loose-end-drafts";
import { plansOf } from "./plans";
import type { ReviewedGroup } from "./preambles";
import { heldOnFor, questionRoutes, storedOptions } from "./question-routes";
import { reachRun } from "./reach-run";
import { liveRoles } from "./role-sessions";
import { roleWakes } from "./role-wakes";
import { originRef } from "./session-rows";
import { drawnOrigin } from "./drawn-origin";
import { isLiveStatus } from "./domain/sessions";
import { holdQuestion } from "./store/bound/deferred-questions";
import { listDocsFor } from "./store/bound/docs";
import { getEpic, getEpicWithMembers } from "./store/bound/epics";
import { getProduct, getTodo, todosFiledBy } from "./store/bound/products";
import { appendSessionEvent, getSession, listSessionsFor } from "./store/bound/sessions";
import type { EpicClaim } from "./store/epic-claims";
import type { AskQuestionSpec } from "./question-types";
import type { Origin } from "./grill";
import { filerAskMessage, foundWorkOfferMessage, wakeTitle, workReviewedTask, workReviewTask, type FilerAskItem } from "./wakes";

/**
 * Finished and found work brought to whoever drew it (AFK-289, AFK-343,
 * AFK-1162, AFK-1189, AFK-2929), moved out of `session-manager.ts` by
 * AFK-5225 (SM8 of AFK-5132's plan): a filer's finished work reviewed, an
 * epic's found work offered to its creator, a Do's drafted loose ends handed
 * off, and the Delivery lead's batch to a filer.
 */

/**
 * The epic a work review can say was delivered (AFK-1593): the one epic every
 * todo the session filed sits in, with none of its other todos open. Null
 * where its todos sit in none, in several, or in one still open.
 */
export function deliveredEpic(facts: Pick<ReviewedGroup, "members" | "epics">): string | null {
  const refs = new Set(facts.members.map((m) => m.epic));
  if (refs.size !== 1) return null;
  const [ref] = refs;
  if (!ref) return null;
  const epic = facts.epics.find((e) => e.ref === ref);
  return epic && epic.others.every((t) => t.state !== "open") ? ref : null;
}

/**
 * One session's finished work as the review message names it (AFK-289,
 * re-keyed on the session by AFK-305 and AFK-1319): its plans and designs,
 * every todo it filed with its outcome, closing body and what its own
 * sessions filed, and, for each epic those todos sit in, the epic's other
 * todos and who filed them.
 *
 * The filed list is the part that could not be read off the todos alone. A
 * todo's sessions are `listSessionsFor("todo", …)` and what each filed is
 * `creator_session_id`, which migration 21 indexed; where it went matters,
 * since a todo a Do filed *outside* its own todo's epic is exactly what went
 * wrong in both cases this exists for. Every session on the todo counts, not
 * only its Do: a Chat opened on one that filed something is the same signal.
 *
 * Each epic's other todos are AFK-1314's Decided 8: an epic is an ordering
 * label any session files into (ADR 0089), so what came after — a correction
 * another session filed into it — is named beside the work it corrects, and
 * work two sessions drew does not read as one session's.
 *
 * A handful of queries over a yield of a handful, run once when work
 * finishes. Nothing here is on a page's path.
 */
async function groupForReview(group: { sessionId: string }): Promise<ReviewedGroup> {
  const mine = (await todosFiledBy([group.sessionId]))[group.sessionId] ?? [];
  const epicRefs = new Map<string, string>();
  const epics: { id: string; ref: string; title: string }[] = [];
  for (const id of new Set(mine.map((t) => t.epicId).filter((id): id is string => !!id))) {
    const epic = await getEpic(id);
    if (!epic) continue;
    epicRefs.set(epic.id, epic.ref);
    epics.push({ id: epic.id, ref: epic.ref, title: epic.title });
  }
  const refOf = async (epicId: string | null | undefined) => {
    if (!epicId) return null;
    if (!epicRefs.has(epicId)) epicRefs.set(epicId, (await getEpic(epicId))?.ref ?? epicId);
    return epicRefs.get(epicId)!;
  };
  const members = await Promise.all(mine.map(async (member) => {
    const sessionIds = (await listSessionsFor("todo", member.id)).map((s) => s.id);
    const filed = Object.values(await todosFiledBy(sessionIds)).flat();
    return {
      ref: member.ref,
      title: member.title,
      outcome: member.outcome ?? "done",
      body: member.body,
      epic: await refOf(member.epicId),
      filed: await Promise.all(filed.map(async (t) => ({
        ref: t.ref,
        title: t.title,
        state: t.state,
        epic: await refOf(t.epicId),
      }))),
    };
  }));
  const mineIds = new Set(mine.map((t) => t.id));
  const others = await Promise.all(epics.map(async (epic) => ({
    ref: epic.ref,
    title: epic.title,
    others: await Promise.all(((await getEpicWithMembers(epic.id))?.members ?? [])
      .filter((t) => !mineIds.has(t.id))
      .map(async (t) => ({
        ref: t.ref,
        title: t.title,
        state: t.state,
        outcome: t.outcome,
        // A todo a Do filed has a session with no ref of its own, so it is
        // named by its todo — which is what "another session filed this"
        // means to whoever is reading.
        filer: await filerOf(t.creatorSessionId),
      }))),
  })));
  // The plan is what the session made its plan (AFK-1315, ADR 0089); its
  // other documents and the todos' own attachments may hold the rest of it —
  // AFK-287's plan for AFK-305 is attached to AFK-290.
  const { plans, designs } = await plansOf(group.sessionId);
  const planIds = new Set(plans.map((d) => d.id));
  const documents = [
    ...await listDocsFor({ sessionId: group.sessionId }),
    ...(await Promise.all(mine.map(async (t) => await listDocsFor({ todoId: t.id })))).flat(),
  ]
    .filter((d) => !planIds.has(d.id))
    .map((d) => ({ id: d.id, title: d.title }));
  return { plans, designs, documents, members, epics: others };
}

/** How the session that filed a todo is named in a review message. */
async function filerOf(sessionId: string | null): Promise<string> {
  const record = sessionId ? await getSession(sessionId) : null;
  if (!record) return "a session the store no longer has";
  return await originRef(record) ?? (record.altitude === "todo" ? "that todo's own session" : JSON.stringify(record.title));
}

export class FilerReach {
  /**
   * Wake the session that filed a yield of todos, now that the last open one
   * has closed, to say whether the aim was met (AFK-289, re-keyed on the
   * session by AFK-305 and AFK-1319). Returns true when the message reached a session, false
   * when there was nobody to reach.
   *
   * `routeToOrigin`'s revival without its route. There is no asker and
   * nothing parked, so nothing has to come back: no `revivedBy`, no
   * `watchRoute`, no settle. The turn is traffic between sessions, carried
   * rather than judged (AFK-457), so what closes a revived origin out is the
   * rest it carries: one revived from ended had nothing standing, and
   * carries `finished` (`revived` on the event, AFK-1088), so the finish
   * hold ends it (AFK-265). It brings the user anything left on a card of
   * its own, which holds it as any card does. A live origin carries what
   * stood before, or `waiting` where nothing did.
   *
   * A live origin hears it as a platform message, queued behind whatever it
   * is doing rather than interrupting — work finishing is nobody's emergency.
   * A dead one is revived with it, on the job its row already says, so an
   * exploration comes back as an exploration (adr/0006).
   *
   * The one refusal is `routeToOrigin`'s: a session with no row, or a row
   * that never recorded a CLI session id, cannot be woken at all. The caller
   * stamps the group either way, so that group is skipped once rather than
   * retried every tick.
   */
  async reviewWork(
    group: { sessionId: string },
    // Where the origin never comes up (AFK-548): the sweep takes its stamp
    // back, so the group is due again on its next tick.
    onNotStarted?: (why: string) => void | Promise<void>,
  ): Promise<boolean> {
    const filer = await getSession(group.sessionId);
    if (!filer || !answersAsFiler(filer)) return false;
    const facts = await groupForReview(group);
    if (facts.members.length === 0) return false;
    // A role origin's live successor hears it instead (AFK-449), or a fresh
    // session of its role where it is cold (AFK-700). The group is still read
    // off the filer's id: it is the filer's work being reviewed.
    const reached = await reachRun.reach(
      { session: filer },
      async (to) => {
        const message = await liveRoles.standInFor(
          filer,
          to.record,
          workReviewTask(facts, { productManager: to.record.job === "product_manager" }),
        );
        // `revived` says which of the two this wake was (AFK-296). A card an
        // origin raises after a wake is how the review's outcome is counted, and
        // an origin that was already live and mid-grill raises cards for its own
        // reasons — so a reader that wants to discount those needs the fact, and
        // nothing else records it. A wake before AFK-1319 also named the epic
        // its group was in; one is now for the session's whole yield.
        // `delivered` names the one epic everything it filed sits in, where
        // that epic has nothing open left (AFK-1593): the row's woke line
        // names it then, and only then.
        const delivered = deliveredEpic(facts);
        return [{ message, event: { type: "work_review", payload: { revived: !to.live, ...(delivered ? { delivered } : {}) } } }];
      },
      { ifLive: "tell", standIn: "warmOrFresh", byHand: "revive", needs: "handle", title: wakeTitle("Work review"), clockFinding: "work review", waitsForPool: true, waitsForRoom: true },
    );
    if ("held" in reached || "quiet" in reached) return true;
    // Not started (AFK-3510), or not yet, while a lost runner's revive brings
    // it back (AFK-9483): the sweep takes its stamp back and tries next tick.
    if ("poolHeld" in reached || "reviving" in reached) {
      await onNotStarted?.("poolHeld" in reached ? reached.poolHeld : reached.reviving);
      return true;
    }
    const woken = "told" in reached ? reached.told : "woke" in reached ? reached.woke : null;
    if (!woken) return false;
    if (onNotStarted) woken.ifStartFails(onNotStarted);
    return true;
  }

  /**
   * Offer an epic's creator the unstarted found work in its epic, once
   * (AFK-2929, Decided 8 and D3 of AFK-2908's plan): `reviewWork`'s reach,
   * with a `key` so a held reach tells it once. A live creator hears it as
   * a platform message; an ended one is revived with it, and a role's goes
   * to a live or fresh session of its role. It settles the epic with
   * `claim_found_work`.
   *
   * True where the creator was reached — told, woken, held for its turn end,
   * or quiet on a tier that starts nobody from a clock — and false where it
   * can never be: no creator recorded, no row, or no handle to resume.
   * `onNotStarted` runs where the creator revived never comes up (AFK-548),
   * and the sweep takes its stamp back.
   */
  async offerFoundWork(
    claim: EpicClaim,
    onNotStarted?: (why: string) => void | Promise<void>,
  ): Promise<boolean> {
    const creator = claim.creatorSessionId ? await getSession(claim.creatorSessionId) : null;
    if (!creator) return false;
    const reached = await reachRun.reach(
      { session: creator },
      async (to) => [
        {
          message: await liveRoles.standInFor(creator, to.record, foundWorkOfferMessage(claim)),
          event: { type: "found_work_offered", payload: { epic: claim.epicRef, todos: claim.todos.map((t) => t.ref), revived: !to.live } },
        },
      ],
      {
        ifLive: "tell",
        standIn: "warmOrFresh",
        byHand: "revive",
        needs: "handle",
        title: wakeTitle("Found work"),
        clockFinding: "found work offer",
        key: `found-work-${claim.epicId}`,
        waitsForPool: true,
      },
    );
    if ("held" in reached || "quiet" in reached) return true;
    if ("poolHeld" in reached || "reviving" in reached) {
      await onNotStarted?.("poolHeld" in reached ? reached.poolHeld : reached.reviving);
      return true;
    }
    const woken = "told" in reached ? reached.told : "woke" in reached ? reached.woke : null;
    if (!woken) return false;
    if (onNotStarted) woken.ifStartFails(onNotStarted);
    return true;
  }

  /**
   * Hand off a Do's drafted loose ends (AFK-1162), and say who sees them
   * next. Each draft is resolved first, so a bad product is refused
   * while the Do can still fix it. Where a session drew this todo
   * (`drawnOrigin`, the briefing's own gate), it is sent them as any routed
   * loose end and they are held for it, delivered from the start as
   * `holdWith`'s are — but carrying the draft, so whatever it settles after
   * the Do has closed is the platform's to act on (`settleHeldDraft`). Where
   * none did, or it cannot be reached, each is filed as written, unplaced
   * (AFK-1578), but for one naming another product, which goes into the
   * user's Inbox as a stored card. Returns the origin's label, or null where
   * none saw them.
   */
  async handOffDrafts(doSessionId: string, todoId: string, questions: AskQuestionSpec[]): Promise<string | null> {
    const todo = await getTodo(todoId);
    if (!todo || todo.state !== "open") {
      throw new Error(`${todo?.ref ?? todoId} is not open — a loose end is handed off before you close, never after`);
    }
    const drafts = await Promise.all(questions.map(async (q) => draftCard(await draftedTodo(q.draft!, q.question, todo))));
    if (await drawnOrigin(todo.creatorSessionId)) {
      let origin: Origin | null = null;
      try {
        const r = await questionRoutes.routeToOrigin(doSessionId, todo.id, questions);
        origin = "reached" in r ? r.reached : null;
      } catch (e) {
        log.error("session-manager", `${todo.ref}'s drafted loose ends could not reach the session that drew it`, e);
      }
      const holder = origin ? await getSession(origin.sessionId) : null;
      if (origin && holder) {
        const heldFor = holder.altitude === "product" && holder.job && isRoleJob(holder.job) ? holder.job : HELD_FOR_ORIGIN;
        for (const [i, q] of questions.entries()) {
          await holdQuestion({
            productId: todo.productId,
            todoId: todo.id,
            sessionId: doSessionId,
            question: q.question,
            header: q.header ?? null,
            options: storedOptions(q),
            heldFor,
            heldOn: heldOnFor(holder.attachId, heldFor, todo.productId),
            ...(heldFor !== HELD_FOR_ORIGIN ? { heldOrigin: true } : {}),
            deliveredTo: origin.sessionId,
            card: drafts[i],
          });
        }
        const live = liveSessions.live.get(origin.sessionId);
        if (live && isLiveStatus(live.status)) heldAnswers.watchHeld(live);
        else setTimeout(async () => await heldAnswers.settleHeldTo(origin.sessionId), 0).unref?.();
        return origin.label;
      }
    }
    // Nobody drew it, or its origin can't be reached: filed as written,
    // unplaced (AFK-1578), but for a draft naming another product, which is
    // still the user's to take on.
    for (const [i, q] of questions.entries()) {
      const draft = draftOf(drafts[i])!;
      if (beyondItsProduct(draft, todo.productId)) {
        await storeDraftCard({
          productId: todo.productId,
          todoId: todo.id,
          sessionId: doSessionId,
          header: q.header ?? null,
          card: drafts[i],
        });
      } else {
        await fileDraft(draft, doSessionId, todo.id, "from a loose end it handed off", "nobody drew this todo to settle it");
      }
    }
    return null;
  }

  /**
   * The Delivery lead's batch to a filer (AFK-1189): one message naming each
   * todo it filed that the role asks about, reached as a parked todo's filer
   * is (`surfaceStalePark`): the filer where it is live, a live session of
   * its role standing in, or the filer revived — and, since AFK-1349, a
   * fresh session of its role where a role filer is cold (`reach`),
   * since a role is accountable as the role. A filer that is a parked Do
   * has it saved and is stamped due (AFK-1649), revived by the ready sweep
   * inside the caps. The answer comes back through
   * `answer_stale` into the store, so it outlives the role's session
   * (settled with AFK-1123).
   *
   * `record` is called with the session the asks are out with before the
   * message goes, so a start that fails at once still finds them recorded.
   * Returns the session reached, or null where the filer is dead now: a
   * session the store no longer has, one with no conversation to resume, or
   * a role switched off. Where its revive then fails to start, its asks are
   * a dead filer's too, read off its events (`filerStartFailure`), and the
   * Delivery lead judges them either way.
   */
  async askFiler(
    filerSessionId: string,
    askerSessionId: string,
    items: FilerAskItem[],
    record: (sessionId: string) => Promise<void>,
  ): Promise<string | null> {
    const filer = await getSession(filerSessionId);
    if (!filer || !answersAsFiler(filer)) return null;
    const job = filer.job;
    if (filer.altitude === "product" && isRoleJob(job) && !(await getProduct(filer.attachId))?.rolesOn.includes(job)) return null;
    const lead = (await originRef(await getSession(askerSessionId))) ?? "this product's Delivery lead";
    const event = { type: "stale_asked", payload: { todos: items.map((i) => i.ref), by: askerSessionId } };
    let reached: string | null = null;
    let told = false;
    try {
      const result = await reachRun.reach(
        { session: filer },
        async (to) => {
          await record(to.record.id);
          reached = to.record.id;
          return [{ message: await liveRoles.standInFor(filer, to.record, filerAskMessage(lead, items)), event }];
        },
        {
          ifLive: "tell",
          standIn: "warmOrFresh",
          byHand: "revive",
          needs: "resumable",
          parked: "due",
          saves: { sender: null },
          title: wakeTitle("The Delivery lead's ask"),
          prime: (_, how) => {
            told = how === "told";
          },
        },
      );
      if ("gone" in result) return null;
    } catch (e) {
      // Only a start that failed is the filer's to read; a live one's send
      // failing is this call's.
      if (reached === null || told) throw e;
      // A revive refused before it spawned is a start that failed, and
      // its transcript says so, where `filerStartFailure` reads it.
      await appendSessionEvent(reached, "error", { message: e instanceof Error ? e.message : String(e) });
    }
    // Assigned inside `say`, which the compiler cannot see.
    return reached as string | null;
  }

  /**
   * On a product with the product manager on, wake it too when a session's
   * todos all close (AFK-343, widening ADR 0036) — not only the filer
   * `reviewWork` above already reaches, since the roadmap needs to hear
   * about work the product manager did not necessarily draw itself, ahead
   * of whatever the next assembly reads off it. Through `wakeRole` rather
   * than a route of its own: this is
   * a platform event with no asker and nothing parked, exactly the shape
   * `reviewWork` already is, so it shares that primitive instead of growing
   * a second one (AFK-341's, adopted rather than duplicated).
   *
   * A no-op wherever the product manager is off, or is already live for
   * this product (`wakeRole`'s own guard), and for a group the product
   * manager filed itself, which `reviewWork` above already brought it: the
   * skip below, so it never doubles up.
   *
   * The product is read off the todos rather than off the filer's
   * `attachId`, because a filer at client altitude (a client exploration)
   * can file across products: a yield whose todos
   * disagree on which one is left alone rather than guessed at, since
   * there is no single roadmap to update.
   */
  async notifyProductManagerOfReview(group: { sessionId: string }): Promise<void> {
    const mine = (await todosFiledBy([group.sessionId]))[group.sessionId] ?? [];
    const productIds = new Set(mine.map((t) => t.productId));
    if (productIds.size !== 1) {
      if (productIds.size > 1) {
        log.warn("session-manager", `work review of ${group.sessionId}'s work spans products — no single product manager to tell`);
      }
      return;
    }
    const [productId] = productIds;
    const filer = await getSession(group.sessionId);
    // The product manager's own work is its own review, which `reviewWork`
    // already brought it (AFK-3462): a notice kept through a held pool would
    // otherwise reach it a second time once the pool is back.
    if (filer?.job === "product_manager" && filer.attachId === productId) return;
    const who = (filer && await originRef(filer)) ?? (filer ? JSON.stringify(filer.title) : "a session the store no longer has");
    await roleWakes.wakeRole(
      { altitude: "product", id: productId },
      "product_manager",
      {
        label: "Work review",
        task: workReviewedTask(who),
        attended: false,
        // The sweep stamped the group before this, and offers it again only
        // where the filer's reach never started (AFK-548, AFK-3510), so this
        // waits out adoption rather than counting on another tick.
        untilAdopted: true,
        untilPoolBack: `review:${group.sessionId}`,
        // Part of the work review, which waits for room on its accounts (AFK-12491).
        scheduled: true,
      },
    );
  }
}

export const filerReach = new FilerReach();
