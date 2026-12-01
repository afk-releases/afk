import { type TodoVerify } from "./domain/activity";
import { verifySentBackWords, verifyWaitWords } from "./domain/chrome-status";
import { type JourneyVerifyRound } from "./domain/sessions";
import { type Todo } from "./domain/todos";
import { journeySpan, journeyWhen, verifyRoundWords } from "./journey-steps";
import { cardNextTry } from "./start-failure";

/*
 * What Activity and a todo's pane say of its Verify (AFK-1747, AFK-1676's
 * design 87b0f2bd v4): pure, so a card, a pane and a test read the same
 * words. The Verify is a session of its own that names the todo (ADR 0095),
 * so these read the todo's reading's `verify` beside its Do's wait.
 */

/** Is its Do waiting for this round of its Verify — the card in Verifying? */
function waitingFor(todo: Pick<Todo, "waitOn">, verify: TodoVerify | null): verify is TodoVerify {
  return verify !== null && todo.waitOn?.kind === "verify" && (verify.state === "queued" || verify.state === "running");
}

/**
 * The word a card in Verifying says where another says parked or resting:
 * its round, in the working colour while its Verify's session is live.
 */
export function verifyRoundWord(todo: Pick<Todo, "waitOn">, verify: TodoVerify | null): { text: string; live: boolean } | null {
  if (!waitingFor(todo, verify)) return null;
  return { text: `round ${verify.round}`, live: verify.live };
}

/** Is the round its Do waits on queued again after a start that failed (AFK-4781)? The line's warning colour. */
export function verifyStartFailed(todo: Pick<Todo, "waitOn">, verify: TodoVerify | null): boolean {
  return waitingFor(todo, verify) && verify.state === "queued" && verify.startFailedAt !== null;
}

/**
 * A card in Verifying's line: "its Verify is reading round 2 · 4 min" while
 * its session runs, "waiting for its Verify · round 2" while the round waits
 * for a slot, as Plan says it. A round queued again after a failed start
 * (AFK-4781) adds "didn't start" and its next try, as a Do's failed start
 * says it (`cardNextTry`): `held` is what holds a try already due.
 */
export function verifyingLine(todo: Pick<Todo, "waitOn">, verify: TodoVerify | null, now: number = Date.now(), held: string | null = null): string | null {
  if (!waitingFor(todo, verify)) return null;
  if (verify.live && verify.startedAt) return `the Verify is reading round ${verify.round} · ${journeySpan(now - Date.parse(verify.startedAt))}`;
  const waiting = `waiting for ${verifyWaitWords(verify.round)}`;
  if (!verifyStartFailed(todo, verify)) return waiting;
  const next = cardNextTry(verify, true, now, held);
  return `${waiting} · didn't start${next ? ` · ${next}` : ""}`;
}

/**
 * A send-back, on the card in whatever column it sits (AFK-1676's answers,
 * 22 Oct): "round 1 · its Verify sent back 2 findings", naming the round that
 * found them, until the Do asks the next round or the change passes.
 */
export function sentBackLine(todo: Pick<Todo, "state" | "waitOn">, verify: TodoVerify | null): string | null {
  if (!verify || verify.state !== "sent_back" || todo.state !== "open" || todo.waitOn?.kind === "verify") return null;
  return verifySentBackWords(verify.round, verify.findings);
}

/** The spend line's sessions (AFK-1747): "1 Do · 2 Verify sessions", or null with no Verify. */
export function verifySessionsWords(dos: number, verify: Pick<TodoVerify, "sessions"> | null): string | null {
  if (!verify || verify.sessions === 0) return null;
  return `${dos} Do${dos === 1 ? "" : "s"} · ${verify.sessions} Verify ${verify.sessions === 1 ? "session" : "sessions"}`;
}

/**
 * The session Activity's region shows in place of the Do (AFK-2289): the
 * newest round's Verify while its Do waits on that round and the round has a
 * session, so a card in Verifying shows the work being done. An ended round
 * stays shown until its Do wakes, which clears the wait (AFK-2275's answer),
 * and a live one is shown even where its Do was woken early. Null while the
 * round waits for a slot, and once the Do is back at work: the Do's then.
 */
export function regionVerifySession(todo: Pick<Todo, "waitOn">, verify: TodoVerify | null): string | null {
  if (!verify?.sessionId || verify.state === "queued") return null;
  if (verify.live) return verify.sessionId;
  return todo.waitOn?.kind === "verify" && todo.waitOn.round === verify.round ? verify.sessionId : null;
}

/** A Verify round's row in the region's picker (AFK-2289): its name, and how it ended or where it is. */
export function verifyPickerWords(r: JourneyVerifyRound, now: number = Date.now()): { title: string; ended: string } {
  const ended = r.state === "passed" ? `passed ${journeyWhen(r.at, now)}` : verifyRoundWords(r).toLowerCase();
  return { title: `Verify · round ${r.round}`, ended };
}
