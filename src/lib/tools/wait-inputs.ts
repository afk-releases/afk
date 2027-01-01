import { z } from "zod";
import { openDeferredQuestionsFor, untoldDeferredAnswersFor, untoldHeldAnswersFor } from "../store/bound/deferred-questions";
import { newestLandingOf } from "../store/bound/landings";
import { getProduct, getTodo, markAnswersDue } from "../store/bound/products";
import { guardrailWaitFor } from "../guardrails/hold";
import { healthNeverMet, readHealth } from "../health-wait";
import { healthTickMet } from "../health-reads";
import { carriesCommit } from "../place-carries";
import { deliveryWaitFor } from "../delivery-wait";
import { askVerify, PROOF_MAX } from "../verify";
import { UNCOVERED_MAX, UNCOVERED_WHY_MAX } from "../eval-cases";
import { codeHealthOfBranch, secretsOfBranch } from "../lander";
import { testTimesOfBranch } from "../test-times-run";
import { ownBranch, OWN_BRANCH_FIELD } from "../own-branch";
import { landingEnd, landingMoved, landingSaid } from "../landing-wait";
import type { DeferredQuestion } from "../domain/cards";
import { COPY_WAIT_NAMES, type Todo, type TodoWait } from "../domain/todos";
import { CREDENTIAL_SCOPES } from "../domain/credentials";
import { MAX_WRITTEN_CONDITION, readDoAwait, type DoAwaitInput } from "../awaits";
import { OCCURRENCE_WAIT_CLAUSE, occurrenceField } from "../occurrence-wait";
import { KEY_VAULT_REFUSAL } from "../holds";
import { dayKey } from "../board-calendar";
import { WAIT_KINDS, type TodoWaitKind } from "../wait-kinds";
import type { HeldWaitTarget } from "../rest";
import { CALLS_RISE } from "../test-shape-gate";
import { LISTED_RISE } from "../listed-times";
import { SUITE_REACH_RISE } from "../suite-reach/words";
import { callerFor } from "../reach";
import { callerSees } from "../ref-sight";
import { isDraftCard } from "../loose-end-drafts";
import { heldUnread, userAnswersToldTo } from "../unread-answers";

/**
 * Each of `wait_for`'s inputs as one record (AFK-2555): its field, its
 * clause in the tool's description, the stored kinds it writes, and how it
 * is read into a `TodoWait`. `wait_for` builds its input, its exactly-one
 * check, its description and its refusals from these, so a new kind is a
 * record here and nothing in `tools/rest.ts`.
 *
 * Keyed by input, not by `TodoWaitKind`: the two are different keys. `todo`
 * writes a `needs` wait, `sitting` a `card`, and `credential` a `check`.
 * What a stored kind shows and holds stays `WAIT_KINDS`' (`wait-kinds.ts`,
 * pure, read in the browser), which the sentences below read. What decides whether a wait is already met stays with its decider —
 * the await sweep's world, the health check, the lander, the delivery and
 * Verify reads — which a record's `read` asks: `met` only says it does, for
 * the description.
 */

/** Where a wait is being written: the Do, and its todo as the call found it. */
export interface WaitCtx {
  productId: string;
  sessionId: string;
  todoId: string;
  self: Todo | null;
  /** `recheck_on`, handed only to a record that takes it. */
  recheckOn: string | undefined;
  /** The whole call, for a record's `with` fields (health's `commit`). */
  args: Record<string, unknown>;
}

/**
 * A wait read from an input: the wait to write, for a todo the need it
 * writes beside it, and what the Do hears beside the wait, such as a
 * Verify's unmet shape gate (AFK-7110).
 */
export interface WaitRead {
  on: TodoWait;
  need?: { ref: string; surfacesOn: string | null };
  notice?: string;
}

export interface WaitInput<S extends z.ZodType = z.ZodType> {
  /** The field as served, optional and described. */
  field: S;
  /** Fields that only go beside this one, such as health's `commit`. */
  with?: z.ZodRawShape;
  /** What the description says of it, after "Name exactly one:". */
  clause: string;
  /** A sentence of its own after the list, where the clause can't hold it. */
  more?: string;
  /** The stored kinds a wait read from it can be. */
  writes: readonly TodoWaitKind[];
  /** Whether it takes `recheck_on`, as `update_todo`'s `wait` does. */
  recheck: boolean;
  /** Whether its `read` refuses a wait already met, by asking that wait's decider. */
  met: boolean;
  /** The wait it names, or a refusal thrown as an Error. */
  read: (value: NonNullable<z.output<S>>, ctx: WaitCtx) => Promise<WaitRead>;
  /** Run once the wait is written, for one that may have been met between the read and the write. */
  written?: (on: TodoWait, ctx: Pick<WaitCtx, "sessionId" | "todoId">) => Promise<void>;
}

function input<S extends z.ZodType>(r: WaitInput<S>): WaitInput<S> {
  return r;
}

const SHA = /^[0-9a-f]{7,40}$/i;

/** A kind a todo nobody is on waits on too (AFK-2247), read as `update_todo`'s `wait` reads it. */
function readTodoWait(raw: DoAwaitInput, ctx: WaitCtx): TodoWait {
  const read = readDoAwait({ ...raw, recheck_on: ctx.recheckOn }, dayKey(new Date()));
  if ("error" in read) throw new Error(read.error);
  return read.wait;
}

/** What `sitting` refuses with where this Do has read every answer told to it (AFK-15345). */
export const ANSWERS_READ =
  "nothing you stored for the user still waits on them: you have read each answer they gave you, and anything else you stored was withdrawn or settled with nothing to tell you — carry on now with your work";

/** And where no answer was ever told to this Do: none of it says one was handed over. */
export const NOTHING_STORED_WAITS =
  "nothing you stored for the user still waits on them, and no answer is on its way to you: you stored nothing, or each question was withdrawn, settled with nothing to tell you, or answered to an earlier session on this todo — carry on now with your work";

const namesOf = (rows: readonly DeferredQuestion[]) => rows.map((q) => JSON.stringify(q.header ?? q.question)).join(", ");

/**
 * Refuses a wait on the user while an answer of theirs told to this Do is in
 * a message it has not read (AFK-15345): an engine takes a message sent
 * mid-turn when it next can, which for Kiro is the next turn. No wait is
 * written, since that message starts the turn that reads it.
 */
function refuseUnread(told: readonly DeferredQuestion[], othersOpen: boolean): void {
  const unread = told.filter((q) => !q.heardAt);
  if (unread.length === 0) return;
  const named = namesOf(unread);
  const rest = othersOpen ? " What else you stored still waits on them: once you have read this, wait for it then." : "";
  throw new Error(
    `the user has answered what you stored (${named}), and you have not read the answer yet: it is on its way to you as a message, which reaches you once this turn ends, if not before. End your turn now, with no wait. Don't go on with a pick of your own, and don't say nobody answered. If the answer is already above in this conversation, carry on with it.${rest}`,
  );
}

/** What `role` refuses with where nothing is held for this Do, and nothing it has yet to read was. */
export const NOTHING_HELD = "none of your questions is held for a role — carry on now";

/**
 * Refuses a wait on a role, or on the session the questions sat with, while
 * what it settled is in a message this Do has not read, or waits for its
 * next `ask_questions` call (AFK-15354). Settled rather than answered: it
 * may have sent the question on, or placed the command.
 */
async function refuseHeldUnread(todoId: string, sessionId: string, othersHeld: () => Promise<boolean>): Promise<void> {
  const { unread, kept } = await heldUnread(todoId, sessionId);
  if (unread.length > 0) {
    const rest = (await othersHeld()) ? " What else is held still waits: once you have read this, wait for it then." : "";
    throw new Error(
      `what you had held for a role, or for the session that filed this todo, has been settled (${namesOf(unread)}), and you have not read what came of it yet: it is on its way to you as a message, which reaches you once this turn ends, if not before. End your turn now, with no wait. Don't go on with a pick of your own, and don't say nobody answered. If it is already above in this conversation, carry on with it.${rest}`,
    );
  }
  if (kept.length > 0) {
    throw new Error(
      `what came of ${kept.map((q) => JSON.stringify(q)).join(", ")} is settled, and no message brings it: your next ask_questions call returns it at once. Call ask_questions again now with the questions you have left, word for word. Don't wait, and don't go on with a pick of your own.`,
    );
  }
}

/** What a role or origin has settled for this todo that no Do has been told. A drafted loose end holds nobody (AFK-1162). */
const untoldHeld = async (todoId: string) => (await untoldHeldAnswersFor(todoId)).filter((q) => !isDraftCard(q));

export const WAIT_INPUTS = {
  todo: input({
    field: z.string().optional().describe("A todo ref, e.g. SHOP-12 — written as a need of this todo; revived once your needs close as done, or one closes as won't do"),
    clause:
      "`todo` — writes it as a need of this todo, so every view that reads needs sees the wait, and revives you once every need written since this card went on Activity has closed as done, or at once, to re-plan, if one closes as won't do",
    writes: ["needs"],
    recheck: false,
    met: true,
    read: async (ref, { todoId, sessionId, productId }) => {
      const target = await getTodo(ref);
      // An end the session can't read is said as no todo at all (AFK-3831).
      if (!target || !callerSees(await callerFor(sessionId, productId))(target.productId)) throw new Error(`no todo ${ref}`);
      if (target.id === todoId) throw new Error("that is the todo you are on");
      if (target.state === "closed") throw new Error(`${target.ref} has already closed — carry on now`);
      // A wait on a todo is a need (AFK-1921): the same edge every view reads, and the wait every need joins.
      return { on: { kind: "needs" }, need: { ref: target.ref, surfacesOn: target.surfacesOn } };
    },
  }),
  health: input({
    field: z.string().url().optional().describe("A tier's /health URL, answering JSON with a `commit`, or one of this product's environments' URLs, which its record meets too"),
    with: {
      commit: z.string().regex(SHA).optional().describe("With `health`: the commit the tier must reach, at least 7 hex characters"),
    },
    clause: "`health` with `commit` — revived when that tier's /health reports the commit or one descended from it",
    writes: ["health"],
    recheck: false,
    met: true,
    read: async (url, { productId, args }) => {
      const commit = args.commit as string | undefined;
      if (!commit) throw new Error("`health` needs the `commit` the tier must reach");
      const on = { kind: "health" as const, url, commit: commit.toLowerCase() };
      // The park sweep's read, its tick, so the call and the sweep decide alike (AFK-10049).
      const product = await getProduct(productId);
      const checkouts = (product?.repos ?? []).filter((r) => r.cloned).map((r) => r.localPath);
      const tick = { read: await readHealth(url) };
      const carries = (deployed: string, awaited: string) => carriesCommit(deployed, awaited, checkouts);
      const met = await healthTickMet(on, tick, carries);
      if (met === "url") throw new Error(`${url} already reports ${commit.slice(0, 7)} or a descendant — carry on now`);
      // A URL that answers without a commit never will (AFK-2733): refused here, as a 4xx is, since a retry costs less than a wait that never ends.
      const never = healthNeverMet(url, tick.read);
      if (never) throw new Error(`${never}. Name a URL that reports the commit it runs`);
      if (tick.read.state === "client_error") {
        throw new Error(`${url} answers ${tick.read.read}, so it reports no \`commit\`. Name a URL that reports the commit it runs`);
      }
      return { on };
    },
  }),
  sitting: input({
    field: z.boolean().optional().describe("true: revived when the user answers a question ask_questions deferred — the stored card, in their Inbox"),
    clause: "`sitting: true` — revived with the user's answer once they answer, in their Inbox, what ask_questions stored as a card",
    writes: ["card", "guardrail"],
    recheck: false,
    met: false,
    read: async (_, { todoId, sessionId }) => {
      // AFK-15345: an answer in a message this Do has yet to read comes first, whatever else is out.
      const open = await openDeferredQuestionsFor(todoId);
      refuseUnread(await userAnswersToldTo(todoId, sessionId), open.length > 0);
      // AFK-528: the answer revives it, so a wait with nothing out is no wait.
      // An answer held out of a session finishing is still to come, and opens the next.
      if (open.length === 0 && (await untoldDeferredAnswersFor(todoId)).length === 0) {
        // Before AFK-2863 a held change was waited on here: it still is, by name.
        const held = await guardrailWaitFor(todoId);
        if (held) return { on: held };
        // Read again: an answer told since the first read is in neither read between.
        const told = await userAnswersToldTo(todoId, sessionId);
        refuseUnread(told, false);
        throw new Error(told.length > 0 ? ANSWERS_READ : NOTHING_STORED_WAITS);
      }
      // The stored card's own wait (AFK-588), on every product since a Do's question left the sitting (AFK-687).
      return { on: { kind: "card" } };
    },
  }),
  guardrail: input({
    field: z.boolean().optional().describe("true: revived with the Security lead's verdict on a change of yours that land or set_egress held"),
    clause: "`guardrail: true` — revived with the Security lead's verdict on a change of yours that `land` or `set_egress` held, or with the user's answer to the amendment a widening needs; a landing still queued needs none, since it is judged as it waits and its end revives you",
    writes: ["guardrail"],
    recheck: false,
    met: false,
    read: async (_, { todoId }) => {
      const held = await guardrailWaitFor(todoId);
      if (!held) throw new Error("no change of yours is held for the Security lead's verdict — carry on now");
      return { on: held };
    },
  }),
  role: input({
    field: z.boolean().optional().describe("true: revived when the role, or the session your questions sat with, settles what ask_questions held for it"),
    clause: "`role: true` — revived with the answer once the role, or the session your questions sat with, settles what ask_questions held for it",
    writes: ["role", "origin"],
    recheck: false,
    met: false,
    read: async (_, { todoId, sessionId }) => {
      // AFK-555: the role's answer revives it, so a wait with nothing held is no wait.
      // AFK-589: held for the origin it sat with, the wait names that origin.
      const { heldAnswers, heldWaitOf } = await import("../held-answers");
      const othersHeld = async () => (await heldAnswers.heldWait(todoId)) !== null;
      // Settled and not yet told (AFK-15354), as a lost runner leaves it: told now, so the turn after this one reads it.
      if ((await untoldHeld(todoId)).length > 0) {
        const { answerDelivery } = await import("../answer-delivery");
        await answerDelivery.deliverHeldAnswers(todoId);
      }
      await refuseHeldUnread(todoId, sessionId, othersHeld);
      const held = await heldAnswers.heldWait(todoId);
      if (held) return { on: held };
      // Settled since the reads above: told by now, or stamped due once the wait is written.
      const untold = await untoldHeld(todoId);
      await refuseHeldUnread(todoId, sessionId, othersHeld);
      if (untold.length > 0) return { on: await heldWaitOf(untold) };
      throw new Error(NOTHING_HELD);
    },
    // Settled between the read and the write, or never told (AFK-15354): writing
    // the wait cleared any due stamp, so it goes back and the sweep revives the Do.
    written: async (on, { todoId, sessionId }) => {
      if ((await untoldHeld(todoId)).length > 0 || (await heldUnread(todoId, sessionId)).unread.length > 0) await markAnswersDue(todoId, on);
    },
  }),
  delivery: input({
    field: z
      .object({
        target: z.string().min(1).describe("One of the product's delivery targets, as list_deliveries names it"),
        repo: z.string().min(1).describe("The repo whose commit it must carry: the target's own, or the one it runs code or images from"),
        commit: z.string().regex(SHA).describe("A commit on that repo's main"),
        by: z
          .string()
          .optional()
          .describe("Optional: the todo whose work delivers it, by ref, named on your card. Leave it out where a landing proposes the delivery (AFK-1925); one naming a closed todo is dropped"),
      })
      .optional()
      .describe("Revived when the newest finished delivery to that target contains the commit, or one descended from it"),
    clause: "`delivery` — revived when the newest finished delivery to that target contains the commit of that repo, or one descended from it",
    more:
      "Waiting on a release, wait on the delivery, never on a message from whoever carries it: a landing that changes what a target delivers is proposed to the ops manager, who delivers it, so a change of yours is landed and then waited on, never delivered by you, and `by` is needed only where another todo's work delivers it.",
    writes: ["delivery"],
    recheck: false,
    met: true,
    read: async (delivery, { productId, sessionId, self }) => {
      // AFK-1650: a release on a target, read from what the target records it runs.
      const product = await getProduct(productId);
      if (!product) throw new Error("this todo's product is gone");
      // AFK-2356: the waiting todo's own ref, never the tool's input, says whose commit it is.
      // AFK-1724: a `by` is held to what this session may read.
      const r = await deliveryWaitFor(product, delivery, self?.ref, await callerFor(sessionId, productId));
      if (typeof r === "string") throw new Error(r);
      return { on: { kind: "delivery", ...r } };
    },
  }),
  verify: input({
    field: z
      .object({
        repo: z.string().min(1).describe("The repo, as the briefing names it"),
        branch: z.string().min(1).max(200).describe(OWN_BRANCH_FIELD),
        proof: z
          .string()
          .min(1)
          .max(PROOF_MAX)
          .describe("What you ran and what you saw: the suite, the dev server, the tier, by hand — so work proved by hand isn't read as missing"),
        uncovered: z
          .array(
            z.object({
              case: z.string().min(1).max(200).describe("The eval case, by name"),
              why: z.string().min(1).max(UNCOVERED_WHY_MAX).describe("Why it doesn't cover what your change does"),
            }),
          )
          .max(UNCOVERED_MAX)
          .optional()
          .describe("Each eval case whose briefing your branch rewrites that you didn't run through run_eval, because its scenario never reaches what your change does: your Verify reads each reason against rule 1.2.1"),
        disputes: z
          .array(z.object({ finding: z.string().min(1).max(10).describe("The finding's id, e.g. F2"), why: z.string().min(1).max(2000) }))
          .max(30)
          .optional()
          .describe("The last round's findings you won't fix, and why"),
        rulings: z
          .array(
            z.object({
              finding: z.string().min(1).max(10),
              question: z
                .string()
                .min(1)
                .max(2000)
                .optional()
                .describe(
                  "The question you put through ask_questions on this finding, exactly as you asked it, naming the finding's id: the platform reads the answer, and who gave it, from what was recorded",
                ),
              ruling: z.string().min(1).max(2000).optional().describe("No longer taken: the answer is read from the store. Pass `question`"),
              by: z.string().min(1).max(200).optional().describe("No longer taken: who answered is read from the store. Pass `question`"),
            }),
          )
          .max(30)
          .optional()
          .describe(
            "Rulings the questions chain gave on findings argued twice, sent back three times, or still standing past the backstop, which apply to the next round: each by the finding and the question you asked on it",
          ),
      })
      .optional()
      .describe("Your change's Verify: revived with the verdict"),
    clause:
      "`verify` — your change's Verify, which `land` needs before it lets a Do's branch through: push first, and it reads the branch's head. It is refused, with no round opened, where a commit's subject runs past 72 characters, where main's .afk/commits.yaml declares `subject_ref: end` and a subject doesn't end with the todo's ref in brackets, where it declares `subject_form: statement` and a model reads a subject as a command, where a public repo's branch adds another client's name in the diff or the commit messages, where the product's Verification standard has a Code health section and afk's code-health reading finds a function, file or duplicated block past a Code health limit that no commit message on the branch explains (a function by its file and name and the name of each limit it is past, in one paragraph or list item, a file by its path and the limit's name, a duplicated block by a path in its group and \"duplicated lines\"), where a check of main's .afk/checks.yaml declares `tests:` and a test your branch adds runs past afk's bound in its run with no commit message naming the test file's path, the test's own title and \"test time\" in one paragraph or list item, where a branch " + CALLS_RISE + ", " + LISTED_RISE + ", " + SUITE_REACH_RISE + ", where the plugin eval suite, regenerated at your head, rewrites a case's briefing that no run_eval run recorded on this todo ran at the same text and `uncovered` doesn't name, or, on afk's own repo on a hub, where a model reads a line your sessions added to a document under the todo as stating what your change makes afk do, with no clause naming the `hub` delivery it holds from: reword or fix, push again and ask again. Where the product's architect gates the change's shape and the branch adds or removes a key its accepted Architecture doesn't account for, or touches a relationship no consultation has settled, the answer carries a `notice` naming each and the round still opens: ask your architect (ask_questions, kind architecture) in the same turn. Once a round opens, you are revived with the verdict, a pass to land on or findings to fix or dispute, and on the next ask you pass `disputes` by finding id and any `rulings` the questions chain gave on a finding argued twice, each as the finding and the question you asked on it, whose recorded answer applies to the next round",
    writes: ["verify"],
    recheck: false,
    met: true,
    read: async (verify, { productId, sessionId, self }) => {
      // AFK-1746: a round queued on the branch head, started by the ready sweep inside the cell's ceiling.
      const product = await getProduct(productId);
      if (!product || !self) throw new Error("this todo or the product is gone");
      const r = await askVerify(product, self, sessionId, { ...verify, branch: ownBranch(self.ref, verify.branch) }, secretsOfBranch, codeHealthOfBranch, testTimesOfBranch);
      if (typeof r === "string") throw new Error(r);
      return { on: r.wait, ...(r.notice ? { notice: r.notice } : {}) };
    },
  }),
  landing: input({
    field: z
      .object({
        repo: z.string().min(1).describe("The repo, as the briefing names it"),
        branch: z.string().min(1).max(200).describe(OWN_BRANCH_FIELD),
      })
      .optional()
      .describe("Your landing still in flight, which a Do woken early goes back to sleep on: revived once it ends, with how"),
    clause:
      "`landing` — your landing still in flight, by repo and branch: a Do woken early, by a message or a Start, while `land` had parked it goes back to sleep on it, and is revived once it ends",
    writes: ["landing"],
    recheck: false,
    met: true,
    read: async (landing, { productId, self }) => {
      // AFK-2290: back to sleep on a landing in flight, as `land`'s confirming call parked it.
      if (!self) throw new Error("this todo is gone");
      landing = { ...landing, branch: ownBranch(self.ref, landing.branch) };
      const newest = await newestLandingOf(productId, landing.repo, self.ref, landing.branch);
      if (!newest) throw new Error(`no landing of s/${self.ref}/${landing.branch} on ${landing.repo} is known: push it and call land`);
      const end = landingEnd(newest);
      if (end.kind === "ended") {
        const { landingReport } = await import("../lander");
        throw new Error(`that landing has already ended — carry on now: ${landingSaid(self.ref, newest, end.outcome, await landingReport(newest))}`);
      }
      return { on: { kind: "landing", landingId: newest.id, repo: newest.repoName, branch: newest.branch } };
    },
    // A landing that ended between the read and the write is met at once (AFK-2290).
    written: async (on) => {
      if (on.kind === "landing") await landingMoved(on.landingId);
    },
  }),
  accepted: input({
    field: z
      .object({
        repo: z.string().min(1).describe("The repo, as the briefing names it"),
        branch: z.string().min(1).max(200).describe(OWN_BRANCH_FIELD),
        let_through: z
          .string()
          .min(1)
          .max(2000)
          .optional()
          .describe(
            "Your words on why each failure is outside your branch, as the person who answers reads them: asks a person to let the failed lines through, taken only where every line not yet accepted failed at your branch's head. Never for a failure your branch caused: fix that and record_journeys again",
          ),
      })
      .optional()
      .describe("The Accepts your todo's journeys and still owe before landing, recorded by record_journeys at your branch's head: revived once each is accepted, or one is redirected, fails or changed"),
    clause:
      "`accepted` — the journeys and still your todo's criteria name, once record_journeys has queued them at your pushed branch's head: revived once a person has accepted every one, which `land` needs, or with the step and words of a Redirect, or a recording that failed. Where every line not yet accepted failed at the head for a reason outside your branch, add `let_through` with why: each goes to a person, who lets it through with a reason, which `land` records, or sends it back to you",
    writes: ["accepted"],
    recheck: false,
    met: true,
    read: async (accepted, { productId, sessionId, self }) => {
      // AFK-5505: parked on its Accepts, at the head afk's remote holds for the branch.
      const product = await getProduct(productId);
      if (!product || !self) throw new Error("this todo or the product is gone");
      accepted = { ...accepted, branch: ownBranch(self.ref, accepted.branch) };
      const { acceptsSaid } = await import("../wakes");
      const { acceptsSettled, allAccepted, askLetThrough, branchHead, todoAccepts } = await import("../todo-accepts");
      const head = await branchHead(product, accepted.repo, self.ref, accepted.branch);
      if (!head) throw new Error(`afk's remote has no s/${self.ref}/${accepted.branch} in ${accepted.repo}: push it first`);
      // AFK-5870: the Do asks a person to let its failed lines through, which then wait on that person.
      const read = accepted.let_through
        ? await askLetThrough(product, accepted.repo, self, head, accepted.let_through, sessionId)
        : await todoAccepts(product, accepted.repo, self, head);
      if (read.owed.length === 0) throw new Error(`${self.ref}'s criteria name no journey or still that ${accepted.repo} owes at ${head.slice(0, 7)}, so there is nothing to wait on: land as usual`);
      if (acceptsSettled(read)) throw new Error(`there is nothing to wait on — carry on now: ${acceptsSaid(accepted.repo, read.owed, allAccepted(read))}`);
      // One that settles between the read and the write is met by the park sweep's reader within its minute.
      return { on: { kind: "accepted", repo: accepted.repo, branch: accepted.branch, head } };
    },
  }),
  room: input({
    field: z.literal(true).optional().describe("Your turn for room in your cell, once pinned_copy or own_environment refused you for room: revived when it comes"),
    clause:
      "`room` — `true`, once pinned_copy or own_environment has refused you for room in your cell: parks you at the place in the cell's line that call held, and revives you once the room fits you and everyone ahead, to call it again",
    writes: ["room"],
    recheck: false,
    met: false,
    read: async (_room, { productId, sessionId }) => {
      // AFK-5080: the place the refused call kept, which the park sweep keeps while the Do is parked.
      const { roomWaitFor } = await import("../environments/room-wait");
      return { on: await roomWaitFor(productId, sessionId) };
    },
  }),
  copy: input({
    field: z.enum(COPY_WAIT_NAMES).optional().describe("Your own sandbox copy, by the name pinned_copy's end takes (copy, copy2 or kind), while it is queued or being made: revived once it is ready or has failed"),
    clause:
      "`copy` — `copy`, `copy2` or `kind`, your own full or kind copy in the sandbox while it is queued or being made: keeps its place in the queue and the cluster being made for it, and revives you once it is ready, has failed or has ended, saying which, to call pinned_copy again",
    writes: ["copy"],
    recheck: false,
    met: false,
    read: async (name, { sessionId }) => {
      // AFK-10914: the copy the full copies' sweep keeps while the Do waits on it.
      const { copyWaitFor } = await import("../environments/copy-wait");
      return { on: await copyWaitFor(sessionId, name) };
    },
  }),
  install: input({
    field: z.string().min(7).max(40).optional().describe("A commit of afk's (the sha): revived once the board runs an install containing it, or a later one"),
    clause: "`install` — revived once the board runs an install of afk carrying that commit, or a later one",
    writes: ["install"],
    recheck: true,
    met: true,
    read: async (install, ctx) => {
      let on = readTodoWait({ install }, ctx);
      if (on.kind === "install") {
        // A commit off afk's main is one no install will carry, and one on it is stored by its full sha (AFK-11130).
        const { installJudge } = await import("../install-commit");
        const verdict = await installJudge().judge(on.commit);
        if (verdict.state === "off") throw new Error(verdict.refusal);
        if (verdict.state === "on") on = { ...on, commit: verdict.sha };
        const { platformWorld } = await import("../await-sweep");
        const running = await platformWorld.runningCommit();
        if (ctx.self && running && (await platformWorld.carries(running, on.commit, ctx.self))) {
          throw new Error(`afk already runs ${running.slice(0, 7)}, which contains ${on.commit.slice(0, 7)} — carry on now`);
        }
      }
      return { on };
    },
  }),
  credential: input({
    field: z
      .object({ scope: z.enum(CREDENTIAL_SCOPES), name: z.string().min(1) })
      .optional()
      .describe("Revived once this variable is on the product's or the client's Credentials card, on a row that reaches the todo's Do"),
    clause: "`credential` — revived once that variable is on the product's or the client's Credentials card, on a row that reaches the todo's Do",
    writes: ["check"],
    recheck: true,
    met: false,
    read: async (credential, ctx) => ({ on: readTodoWait({ credential }, ctx) }),
  }),
  written: input({
    field: z
      .string()
      .min(1)
      .max(MAX_WRITTEN_CONDITION)
      .optional()
      .describe("Anything none of the others can read, in a line; nothing meets it by itself, so a Start or a message revives you. Needs recheck_on"),
    clause:
      "`written` — a condition no check can read, in a line, with `recheck_on`, the day by which it should be looked at again: nothing revives you on it but a Start, a message, or a peer's SendMessage, so name who will lift it",
    writes: ["written"],
    recheck: true,
    met: false,
    read: async (written, ctx) => ({ on: readTodoWait({ written }, ctx) }),
  }),
  occurrence: input({
    field: occurrenceField(),
    clause: OCCURRENCE_WAIT_CLAUSE,
    more: "A live reading keyed to such an occurrence waits on it here, never on a written condition nothing lifts.",
    writes: ["occurrence"],
    recheck: true,
    met: false,
    read: async (occurrence, ctx) => {
      const on = readTodoWait({ occurrence }, ctx);
      if (on.kind === "occurrence") {
        // AFK-11122: a target, repo or alert source the product has, so its record can meet it.
        const product = await getProduct(ctx.productId);
        if (!product) throw new Error("this todo's product is gone");
        const { occurrenceProblem } = await import("../occurrence-wait");
        const problem = await occurrenceProblem(product, on.occurrence);
        if (problem) throw new Error(problem);
      }
      return { on };
    },
  }),
} satisfies Record<string, WaitInput<z.ZodType>>;

export type WaitInputName = keyof typeof WAIT_INPUTS;

/**
 * The stored kinds no input of `wait_for`'s writes, and what does (AFK-2555):
 * with the inputs' `writes`, every kind is accounted for, so a new kind has
 * an input or says why not.
 */
export const WRITTEN_ELSEWHERE: Partial<Record<TodoWaitKind, string>> = {
  todo: "a wait on a todo before AFK-1921 made it a need, read from the store only",
  sitting: "the sitting's wait, before AFK-687 stored a Do's questions as a card, read from the store only",
  verdicts: "retired with per-commit review (AFK-1751), read from the store only",
  colima_restart: "retired with Colima (AFK-2282), read from the store only, where the park sweep meets it at once",
  session: "a wait on a peer's message, retired by AFK-1922 (`SESSION_WAIT_REFUSAL`), read from the store only until those standing clear",
};

/**
 * Why a wait on another session's message is refused (AFK-1922), and what
 * to wait on instead: that promise was kept only in two transcripts, and
 * nothing held the sender to it.
 */
export const SESSION_WAIT_REFUSAL =
  "A wait on another session's message is refused: a message tells a peer something, and nothing holds its sender to send one back. Wait on what you are waiting for instead. A step of another todo that others wait on is a todo of its own: file it with add_todo where it isn't one yet, and wait_for that `todo`. A release reaching a target is a `delivery` wait. A person's act is a card (ask_questions) or an ask. Message the peer as well, where it should know.";

/**
 * Inputs `wait_for` no longer takes but still serves, so a call naming one
 * hears why rather than that it named nothing: each with its refusal.
 */
export const RETIRED_INPUTS = {
  session: {
    field: z.string().optional().describe("Refused: a wait on another session's message is retired. Wait on its todo, a delivery, or a card instead"),
    refusal: SESSION_WAIT_REFUSAL,
  },
  key_vault: {
    field: z
      .object({ vault: z.string().min(1), secret: z.string().min(1) })
      .optional()
      .describe("Refused: afk reads no Key Vault (AFK-4533). Wait on a credential, or a written condition, instead"),
    refusal: KEY_VAULT_REFUSAL,
  },
} satisfies Record<string, { field: z.ZodType; refusal: string }>;

const NAMES = Object.keys(WAIT_INPUTS) as WaitInputName[];

function entries(): [WaitInputName, WaitInput][] {
  return NAMES.map((n) => [n, WAIT_INPUTS[n] as WaitInput]);
}

/** `a`, `a or b`, `a, b or c`, each in backticks. */
function either(names: readonly string[], or = "or"): string {
  const ticked = names.map((n) => `\`${n}\``);
  return ticked.length <= 1 ? ticked.join("") : `${ticked.slice(0, -1).join(", ")} ${or} ${ticked.at(-1)}`;
}

/** `a`, `a or b`, `a, b or c`, as they are. */
function plain(names: readonly string[]): string {
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;
}

/** Whether a call named this input: a boolean one only when true. */
function named(value: unknown): boolean {
  return value !== undefined && value !== null && value !== false;
}

/** The inputs that take `recheck_on`. */
export function rechecked(): WaitInputName[] {
  return entries().filter(([, r]) => r.recheck).map(([n]) => n);
}

/**
 * The inputs a todo others need may wait on without `dependents_need_it`:
 * those whose every stored kind `waitHoldRefusal` never refuses, being part
 * of landing the work itself (AFK-1746, AFK-2290).
 */
export function unheld(): WaitInputName[] {
  return entries()
    .filter(([, r]) => r.writes.every((k) => WAIT_KINDS[k].holds === "never"))
    .map(([n]) => n);
}

/** The inputs whose read refuses a wait already met. */
export function metChecked(): WaitInputName[] {
  return entries().filter(([, r]) => r.met).map(([n]) => n);
}

/** What `waitHoldRefusal` judges a read by: a need with the day its todo is scheduled for, else the wait. */
export function heldTarget(read: WaitRead): HeldWaitTarget {
  return read.need ? { kind: "todo", ref: read.need.ref, surfacesOn: read.need.surfacesOn } : (read.on as Exclude<TodoWait, { kind: "todo" }>);
}

/** The fields the inputs add to `wait_for`'s shape, in the records' order, each with those that go beside it. */
export function waitInputShape(): z.ZodRawShape {
  return Object.fromEntries([
    ...entries().flatMap(([n, r]) => [[n, r.field], ...Object.entries(r.with ?? {})]),
    ...Object.entries(RETIRED_INPUTS).map(([n, r]) => [n, r.field]),
  ]);
}

/** `recheck_on`'s field, naming the inputs that take it. */
export function recheckOnField() {
  return z
    .string()
    .optional()
    .describe(
      `YYYY-MM-DD, after today: beside ${plain(rechecked())}, the day by which someone should look at the wait again. Required beside \`written\``,
    );
}

/** The sentence on which waits `dependents_need_it` is needed for (AFK-939, AFK-1163), built from the records. */
export function dependentsSentence(): string {
  const free = unheld();
  const but = free.length ? ` but ${either(free, "and")}` : "";
  return `What needs this todo starts only once it closes as done, so on a todo another open todo needs, every wait${but} is refused unless you pass \`dependents_need_it\`, which you do only when they need what you are waiting for: proof after the work has landed goes into a todo of its own, and a loose end that only asks whether to file a todo goes as a \`draft\`, which blocks nobody.`;
}

/** The inputs whose waits a park past a day is never put to the filer on (`surfacesToFiler`, AFK-11205). */
export function unsurfaced(): WaitInputName[] {
  return entries()
    .filter(([, r]) => r.writes.every((k) => !WAIT_KINDS[k].surfacesToFiler))
    .map(([n]) => n);
}

/** The sentence on which parks are put to the filer, built from the records and `WAIT_KINDS` (AFK-11205). */
export function filerSentence(): string {
  const never = unsurfaced();
  const but = never.length ? `, unless it is on ${either(never)}, which the filer can do nothing about` : "";
  return `Parked a day with the wait unmet, you are put to whoever filed this todo${but}.`;
}

/** The sentence on which waits are refused as already met, built from the records. */
export function metSentence(): string {
  return `Refused when a ${either(metChecked())} wait is already met or ended: carry on now.`;
}

/** wait_for's description, from the records. */
export function waitForDescription(): string {
  const list = entries().map(([, r]) => r.clause).join("; ");
  const backlog = rechecked();
  const pressed = entries()
    .filter(([n, r]) => backlog.includes(n) && r.writes.some((k) => WAIT_KINDS[k].personsAct && WAIT_KINDS[k].column === "needs_you"))
    .map(([n]) => n);
  const more = entries().flatMap(([, r]) => (r.more ? [r.more] : []));
  return [
    "Hand a wait on an event to the platform, as `rest_until` does a clock: this session ends once this turn is over, the card stays on Activity reading what it waits on, and the platform revives this conversation, history intact, when it happens.",
    `Name exactly one: ${list}.`,
    `${either(backlog, "and")} are what \`update_todo\`'s \`wait\` takes for a todo nobody is on, with the same meanings, and with \`recheck_on\`, required beside \`written\`; ${either(pressed, "and")} ${pressed.length === 1 ? "is" : "are"} the user's press, so the card sits in Needs you.`,
    ...more,
    metSentence(),
    "`session` is refused: a message tells a peer something and is never a wait, so wait on the step's todo, a delivery or a card instead.",
    "`key_vault` is refused: afk reads no Key Vault, so wait on a `credential` or a `written` condition instead.",
    "Refused too where it would close a loop — a `todo`, or a held delivery's fixes already waiting on this todo, through needs or parked Dos' waits — since neither side would ever move, so split the step the other side needs into a todo of its own; and while a need of this todo closed as won't do remains, until you cut it or close.",
    dependentsSentence(),
    "A wait on a human is a card, and you stay live, or the stored card ask_questions deferred; a wait on a task you started is a background task.",
    filerSentence(),
    "Make it your last call. A message from the user or a Start on the card ends the wait early.",
  ].join(" ");
}

/**
 * The one input a call names, read into the wait to write (AFK-2555): the
 * exactly-one check, `recheck_on` beside an input that takes it, then the
 * input's own read, which throws its refusal.
 */
export async function readWaitInput(
  args: Record<string, unknown>,
  ctx: Omit<WaitCtx, "recheckOn" | "args">,
  /** A refusal that stands whatever the wait, asked once the call names one. */
  first?: () => Promise<string | null>,
): Promise<{ read: WaitRead; input: WaitInput }> {
  for (const [n, r] of Object.entries(RETIRED_INPUTS)) if (named(args[n])) throw new Error(r.refusal);
  const given = NAMES.filter((n) => named(args[n]));
  if (given.length !== 1) throw new Error(`name exactly one of ${either(NAMES)}`);
  const refused = first ? await first() : null;
  if (refused) throw new Error(refused);
  const name = given[0];
  const record = WAIT_INPUTS[name] as WaitInput;
  const recheckOn = args.recheck_on as string | undefined;
  if (recheckOn !== undefined && !record.recheck) {
    throw new Error(`recheck_on dates an ${plain(rechecked())} wait: name one beside it`);
  }
  const read = await record.read(args[name] as never, { ...ctx, recheckOn: record.recheck ? recheckOn : undefined, args });
  return { read, input: record };
}
