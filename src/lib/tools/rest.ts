import { bySession } from "../domain/todos";
import { z } from "zod";
import { todoLandedSince } from "../store/bound/landings";
import { needsForTodos, needsSinceStart, parkTodoNeed, waitLoopProblem } from "../store/bound/needs";
import { getTodo, setTodoRest, setTodoWait } from "../store/bound/products";
import { abandonedRefusalOf, needsParkWhy } from "../need-park";
import { noWakeRefusal } from "../preambles";
import { sayRefs } from "../wakes";
import { takeOffActivity } from "../activity";
import { heldDependents, restHoldRefusal, restRefusal, waitHoldRefusal } from "../rest";
import { REST_PURPOSE_INPUTS } from "../domain/todos";
import { heldTarget, readWaitInput, recheckOnField, waitForDescription, waitInputShape } from "./wait-inputs";
import type { DoSessionHooks, Seat } from "../session-channels";
import { defTool, type HarnessTool } from "../harness-tool";
import { callerFor } from "../reach";
import { callerSees } from "../ref-sight";
import { needEndsFor } from "../wait-loops";
import { showsBrowser } from "../screens";
export type { DoSessionHooks } from "../session-channels";

/** What `wait_for({ sitting: true })` answers where the Do stays running for its browser (AFK-10488). */
export const KEPT_RUNNING_LINE =
  "Your browser shows a page in Screens, so you stay running rather than parking, and the person can take control of it while your Question waits in their Inbox. End your turn now: their answer reaches you here as a message, and if they take control, your browser calls wait until they hand it back. Once your browser shows no page, or half an hour passes with nobody watching you and nobody holding control, you are parked on the Question as any Do is, and their answer revives you.";

/** What `end_session` answers where it parked rather than stopped (AFK-8017). */
const NO_STOP_LINE =
  "Parked rather than stopped, since no person typed into this turn to ask for the stop: the todo stays on Activity with this card parked, and nothing takes it off. A Do told to hold its todo parks with `wait_for` (a `written` condition or a `todo`), which revives it once the wait is met.";

/** What `end_session` answers where it parked the Do on its open needs (AFK-7134). */
function parkedOnNeedsLine(refs: readonly string[]): string {
  const one = refs.length === 1;
  return `Parked on ${sayRefs(refs)}, written onto this todo since its card went on Activity: the platform revives this session once ${one ? "it closes" : "each closes"} as done, or at once, to re-plan, if ${one ? "it closes" : "one closes"} as won't do.`;
}

/**
 * An `end_session` no person asked for, parked on what can wake it
 * (AFK-7134): the refs of the open needs written since the card went on
 * Activity it parked on, an empty list where the todo already holds a wait
 * or a rest, or null off Activity. With none of these it throws
 * `noWakeRefusal`, so the Do carries on rather than sit in the Inbox
 * parked with nothing to wake it, as AFK-6278's did. A park on needs takes
 * `wait_for`'s guards: a need closed as won't do (AFK-1921), and the
 * dependents' hold (AFK-939).
 */
async function parkOnEnd(sessionId: string, productId: string, todoId: string): Promise<string[] | null> {
  const self = await getTodo(todoId);
  if (!self || self.state !== "open" || !self.onActivityAt) return null;
  if (self.waitOn || self.restAt) return [];
  // A refusal names only the todos this session reaches (AFK-3831).
  const sees = callerSees(await callerFor(sessionId, productId));
  const abandoned = await abandonedRefusalOf(self, sees);
  if (abandoned) throw new Error(abandoned);
  const open = needEndsFor(((await needsSinceStart([todoId])).get(todoId) ?? []).filter((need) => need.state === "open"), sees);
  if (open.length === 0) throw new Error(noWakeRefusal(self));
  const holding = waitHoldRefusal({ kind: "needs" }, needEndsFor(heldDependents((await needsForTodos([todoId])).get(todoId)?.neededBy ?? []), sees), false, "update_todo (restating this todo's needs)");
  if (holding) throw new Error(holding);
  const refs = open.map((need) => need.ref);
  await setTodoWait(bySession(sessionId), todoId, { on: { kind: "needs" }, why: needsParkWhy(refs) });
  return refs;
}

/**
 * A Do ends itself on the user's word, releasing the todo, and may rest its
 * card — the one job that holds one (AFK-188, AFK-574, AFK-101). The rules
 * the card and the sweeps share are `rest.ts`'s; what is only a tool's —
 * what it says, takes and refuses before them — is here.
 */
export function restTools({ productId, sessionId, todoId: attached }: Seat, hooks: DoSessionHooks): HarnessTool[] {
  const todoId = attached!;
  return [
    /*
     * A Do's wait on the clock, handed to the platform (AFK-407). A Do
     * holding a process on `sleep` until a job's hour holds a Do slot
     * with it, and two of them read `2 live of 2` while nothing Ready
     * starts. This ends the process instead and leaves the card on
     * Activity; the ready sweep revives the conversation from the hour,
     * counted against the cap like any start, so a full cell delays it
     * (AFK-5458).
     */
    defTool(
      "rest_until",
      "Hand a wait on the clock to the platform: this session ends once this turn is over, the card stays on Activity reading when it resumes and why, and the platform revives this conversation, history intact, from that time — so waiting uses no Do slot. The revive is due at that time and comes then where the cell has room; where the cell is full or paused, or the account has spent its window, it comes on the ready sweep's first tick after that hold lifts, which can be many minutes late, so tell people you resume from that time, never at it. A deadline of your own (a hold to take out, a window that closes) is never a rest: meet it before you rest, or stay live until it is met. Use it for a wait on a clock or on a job that runs at an hour (a purge at 10:01, a demo at 11:00); a wait on a task you started yourself is a background task, not this. A wait of days on your own work is this too, never a `surfaces_on` on the todo you are on: resting keeps your history. But what needs this todo starts only once it closes as done, so on a todo another open todo needs, a rest more than a day ahead is refused: once what they need has landed, what is left — a soak, then the clean-up of what the work replaced — is a todo of its own, filed with `add_todo` and `surfaces_on`, and this one closes. Pass `dependents_need_it` only when they need what you are waiting for. Say what the rest is `for`, which is the card's column while you rest: `proving` when you wait to see your own work prove itself (a run count, an assembly to read), `blocked` when you wait on the outside world (DNS settling, a mailbox, a quiet hour). Refused for a time already past, and for one more than a month away, which is a mistyped year. Where what you wait on is one of wait_for's kinds — a todo, a delivery, an install of afk, a credential, or a condition you can write in a line with a re-check date — wait_for it instead: a clock with the reason in prose is read by nobody. Rests in a row are one wait, however you word each: once it has lasted a week, whoever filed this todo is asked about it, so pass new_wait only when you now wait on something else. Make it your last call. A message from the user or a Start on the card before then ends the rest early.",
      {
        at: z.string().describe("When to be revived, as an ISO 8601 time with its offset or Z, e.g. 2026-09-24T11:03:00Z"),
        why: z.string().min(1).max(200).describe("One line on what you are waiting for, shown on the card and quoted back to you when you are revived"),
        for: z
          .enum(REST_PURPOSE_INPUTS)
          .describe("What the wait is on: `proving` — your work proving itself; `blocked` — the outside world"),
        dependents_need_it: z
          .boolean()
          .optional()
          .describe("true: the todos that need this one need what you are waiting for, so a rest past a day may hold them"),
        new_wait: z
          .boolean()
          .optional()
          .describe("true: what you wait on is not what you waited on before. Rests in a row count as one wait, whatever their words, so a re-rest on the same thing does not reset the age"),
      },
      async ({ at, why, for: purpose, dependents_need_it, new_wait }) => {
        const now = Date.now();
        const self = await getTodo(todoId);
        // A refusal names only the todos this session reaches (AFK-3831).
        const sees = callerSees(await callerFor(sessionId, productId));
        const refused =
          restRefusal(at, now) ??
          // A need closed as won't do would revive it at once (AFK-1921).
          (self ? await abandonedRefusalOf(self, sees) : null) ??
          restHoldRefusal(
            at,
            now,
            needEndsFor(heldDependents((await needsForTodos([todoId])).get(todoId)?.neededBy ?? []), sees),
            dependents_need_it === true,
          );
        if (refused) throw new Error(refused);
        const restAt = new Date(at).toISOString();
        // `verifying` is the old word for `proving`, taken for a release (ADR 0065, AFK-1747).
        const given = purpose === "verifying" ? "proving" : purpose;
        // AFK-4932: once its work has landed since its card went on Activity, a
        // rest waits on that work proving itself, whatever `for` says, so its
        // card sits in Proving. Stamped here, as `wait_for` stamps `own` on a
        // delivery wait, so no surface reads a landing at board time.
        const landed = given === "blocked" && self?.onActivityAt ? await todoLandedSince(self.productId, self.ref, self.onActivityAt) : false;
        const stored = landed ? "proving" : given;
        await setTodoRest(bySession(sessionId), todoId, { at: restAt, why: why.trim(), for: stored }, { newWait: new_wait === true });
        hooks.finish();
        return JSON.stringify(
          landed
            ? { resting: true, until: restAt, for: "proving", why: "this todo has landed since its card went on Activity, so a rest after it waits on that work proving itself and sits in Proving" }
            : { resting: true, until: restAt, for: stored },
        );
      },
    ),
    /*
     * A Do's wait on an event, handed to the platform (AFK-472).
     * A client's Do ended "its message wakes this session" on a
     * promise from a product manager replaced thirty seconds later,
     * and a message would have gone nowhere anyway: an ended session
     * is out of `ListAgents`. Named here, the wait is something the
     * platform can act on — the ready sweep revives on a todo
     * closing and on the park sweep's stamp for a tier, and a
     * peer's SendMessage to a parked Do revives it whatever it
     * named. A park past a day is put to the filer either way.
     */
    defTool(
      "wait_for",
      waitForDescription(),
      {
        ...waitInputShape(),
        recheck_on: recheckOnField(),
        dependents_need_it: z
          .boolean()
          .optional()
          .describe("true: the todos that need this one need what you are waiting for — the todo, the delivery, the commit or the answer — so the wait may hold them"),
        why: z.string().min(1).max(200).describe("One line on what you are waiting for, shown on the card and quoted back to you when you are revived"),
      },
      async (args) => {
        const { dependents_need_it, why } = args as { dependents_need_it?: boolean; why: string };
        // A need closed as won't do would revive it at once (AFK-1921), whatever it waits on.
        const self = await getTodo(todoId);
        // Its words name only the todos this session reaches (AFK-2320, AFK-3831).
        const sees = callerSees(await callerFor(sessionId, productId));
        const { read, input } = await readWaitInput(args as Record<string, unknown>, { productId, sessionId, todoId, self }, self ? () => abandonedRefusalOf(self, sees) : undefined);
        const { on, need, notice } = read;
        // AFK-2305: a wait whose end already waits on this todo is a loop no revive would ever break,
        // asked before the dependents' hold, whose way past it would only write the loop.
        const loop = await waitLoopProblem(todoId, on, sees);
        if (loop) throw new Error(loop);
        // AFK-939, AFK-1163: AFK-600's hold, for a wait of any kind, whose horizon cannot be read.
        const holding = waitHoldRefusal(
          heldTarget(read),
          needEndsFor(heldDependents((await needsForTodos([todoId])).get(todoId)?.neededBy ?? []), sees),
          dependents_need_it === true,
        );
        if (holding) throw new Error(holding);
        // Written again where it stands, so a need a Start went past holds this park (AFK-1921); a loop is the store's refusal.
        if (need) await parkTodoNeed(bySession(sessionId), todoId, need.ref, sees);
        // A Do whose browser Screens offers waits on its stored Question running (AFK-10488):
        // a park would end its pod, and the browser the person may take control of with it.
        if ((args as { sitting?: boolean }).sitting && on.kind === "card" && (await showsBrowser(sessionId))) {
          const { answerDelivery } = await import("../answer-delivery");
          answerDelivery.keepForScreens(sessionId, todoId);
          return JSON.stringify({ waiting: true, on, running: true, notice: KEPT_RUNNING_LINE });
        }
        await setTodoWait(bySession(sessionId), todoId, { on, why: why.trim() });
        await input.written?.(on, { sessionId, todoId });
        hooks.finish();
        return JSON.stringify({ waiting: true, on, ...(notice ? { notice } : {}) });
      },
    ),
    /*
     * The board's tool, and since AFK-265 nothing else (ADR 0033).
     *
     * It read "you are finished, and nothing is waiting on you" and was
     * served on every surface, because a session declaring its own
     * finish was the only way anything could know. The rest verdict
     * knows better: replayed over all 120 `end_session` calls in the
     * log it agreed 94 times in 104, and eight of the ten disagreements
     * were a session ending itself with an ask still open. So the
     * declaration went from the exploration surfaces and the
     * codebase pass, and the platform ends a `finished` session
     * itself.
     *
     * It survives here alone because on a todo it carries two facts no
     * classifier can observe, both of them the user's instruction
     * rather than the session's judgement: `stop` takes the card off
     * Activity, and leaving it out parks the card where it is. Its
     * words now say only that, which is also what `ON_ACTIVITY_RULE`
     * has always asked for — the rule is untouched.
     */
    defTool(
      "end_session",
      "Stop work on this todo on a person's say-so, and end this session — not a way to say you are finished, which the platform reads from your last message without being told. Use it for the two things a person can ask of the card: `stop: true` to take the todo off Activity, and this call without `stop` to park it. Where no person typed into this turn, the park is yours, so it needs something the platform can wake you on: open needs written onto this todo since its card went on Activity park you on them, a wait or rest the todo already holds is kept, and with none of these the call is refused, since nothing would wake you. It stops once this turn is over, so make it your last call and put your sign-off in the same message. The todo is released — the board shows the todo buttons again instead of reporting a session in flight, so the next job on it can start. Nothing is thrown away: the transcript stays, and a message sent to this session revives it with the full history.",
      {
        stop: z
          .boolean()
          .optional()
          .describe(
            "Take the todo off Activity as well (default: false). Pass true only when a person tells you to take it off the board rather than carry on, keeping everything learned so far. Where a person typed into this turn, the todo comes off stopped in their name, and nothing starts it until a person lifts the stop or starts it. Where none did, as when another session's answer told you, nothing is stopped: the call parks the card, as it does without `stop`. A Do holds its todo with `wait_for` (a `written` condition or a `todo`), never with a stop. Left absent, the card stays where it is, reading parked — which is what parking a todo is, so a session told to park one writes what it waits on as `needs` and ends without this.",
          ),
      },
      async ({ stop }) => {
        // Literally "Take off Activity" plus the ending this tool
        // already had. A todo that was never on Activity is unaffected.
        // Held by the person who typed into this turn (AFK-1271). Where none
        // did, another session's word parks the card rather than stopping
        // it, since a take-off with no stop restarts at once (AFK-8017).
        const person = hooks.speaker();
        // With nobody in the turn, the park is the Do's own, so it parks on
        // something the platform can wake it on, or is refused (AFK-7134).
        const parked = person ? null : await parkOnEnd(sessionId, productId, todoId);
        if (stop && person) await takeOffActivity(bySession(sessionId), todoId, person);
        hooks.finish();
        const on = parked?.length ? { parkedOn: parked, note: parkedOnNeedsLine(parked) } : {};
        if (!stop) return JSON.stringify({ ending: true, ...on });
        if (person) return JSON.stringify({ ending: true, leftActivity: true, stopped: true });
        return JSON.stringify({ ending: true, parked: true, stopped: false, ...(parked?.length ? on : { note: NO_STOP_LINE }) });
      },
    ),
  ];
}
