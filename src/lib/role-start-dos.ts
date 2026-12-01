import type { DeferredQuestion } from "./domain/cards";
import type { RoleJob } from "./domain/jobs";
import { isRoleJob } from "./domain/sessions";
import { BY_PLATFORM, type Todo } from "./domain/todos";
import { log } from "./log";
import { isDraftCard } from "./loose-end-drafts";
import { roleStarts, roleStartSaidOn, roleStartWaiting, type RoleStarts } from "./role-start-failures";
import { answerLine, CANT_START, cantStartLine } from "./role-start-words";
import { heldQuestionsDeliveredTo, heldQuestionsFor, undeliveredHeldQuestions } from "./store/bound/deferred-questions";
import { openDeliveryVerdicts } from "./store/bound/delivery-verdicts";
import { openGuardrailHolds } from "./store/bound/guardrail-holds";
import { getProduct, getTodo, setTodoWait, todosByIds } from "./store/bound/products";

/**
 * What waits on a product role that can't start (AFK-12149): the Dos parked
 * on the questions held for it. When its alert goes up, each one's wait line
 * says the role can't start and its Admins are told, a park made while the
 * alert stands says the same, and each is put back when the role comes up.
 */

/** Whether the role's alert stands: a park made now takes the can't-start line. */
export function roleCantStart(productId: string, job: RoleJob): boolean {
  return roleStarts(productId, job)?.alertSince != null;
}

/**
 * The Dos with questions held for this role: those parked on it. A failed
 * start may still hold the batch `deliverHeldTo` handed it until its
 * put-back runs, so `failed`'s rows count too.
 */
export async function dosParkedOn(productId: string, job: RoleJob, failed?: string): Promise<string[]> {
  const rows = [...(await undeliveredHeldQuestions()), ...(failed ? await heldQuestionsDeliveredTo(failed) : [])];
  const held = rows.filter((q) => heldFor(q, productId, job));
  return [...new Set(held.map((q) => q.todoId).filter((id): id is string => !!id))];
}

function heldFor(q: DeferredQuestion, productId: string, job: RoleJob): boolean {
  if (q.heldFor !== job || isDraftCard(q)) return false;
  return (q.heldOn ?? q.productId) === productId;
}

/** Whether a Do still waits on its role's answers, with none met yet: the only line this rewrites. */
function parkedOnRole(todo: Todo | null): todo is Todo & { waitOn: { kind: "role" } } {
  if (todo?.state !== "open" || todo.waitMetAt) return false;
  return todo.waitOn?.kind === "role";
}

/** A Do's held rows, as its line names them. */
async function heldRows(todoId: string): Promise<DeferredQuestion[]> {
  return (await heldQuestionsFor(todoId)).filter((q) => !isDraftCard(q));
}

/** Rewrite the line of each Do parked on the role, now its alert is up, and note it for the put-back. */
export async function sayCantStart(r: RoleStarts, failed: string): Promise<void> {
  try {
    const product = (await getProduct(r.productId))?.name ?? "the product";
    const said: string[] = [];
    for (const todoId of await dosParkedOn(r.productId, r.job, failed)) {
      const todo = await getTodo(todoId);
      const rows = await heldRows(todoId);
      if (!parkedOnRole(todo) || rows.length === 0) continue;
      await setTodoWait(BY_PLATFORM, todoId, { on: todo.waitOn, why: cantStartLine(r.job, product, rows) });
      said.push(todoId);
    }
    roleStartSaidOn(r.productId, r.job, said);
  } catch (e) {
    log.error("role-starts", `could not say on the Dos parked on ${r.job} on ${r.productId} that it can't start`, e);
  }
}

/** Put back the line of each Do the alert rewrote, where it still says the role can't start. */
export async function unsayCantStart(r: RoleStarts): Promise<void> {
  for (const todoId of r.saidOn) {
    try {
      const todo = await getTodo(todoId);
      const rows = await heldRows(todoId);
      if (!parkedOnRole(todo) || rows.length === 0) continue;
      if (!todo.restWhy?.includes(CANT_START)) continue;
      await setTodoWait(BY_PLATFORM, todoId, { on: todo.waitOn, why: answerLine(r.job, rows) });
    } catch (e) {
      log.error("role-starts", `could not put back the line of ${todoId}, parked on ${r.job} on ${r.productId}`, e);
    }
  }
}

/**
 * The line `parkOnHeld` writes for a Do parking on `held` while its role's
 * alert stands, noting the Do so it is put back when the role comes up; null
 * where the role isn't one that can't start.
 */
export async function cantStartParkLine(todoId: string, held: DeferredQuestion[]): Promise<string | null> {
  const productId = held[0].heldOn ?? held[0].productId ?? "";
  const job = held[0].heldFor;
  if (!isRoleJob(job)) return null;
  if (!roleCantStart(productId, job)) return null;
  roleStartSaidOn(productId, job, [todoId]);
  return cantStartLine(job, (await getProduct(productId))?.name ?? "the product", held);
}

/**
 * Read what waits on the role into its record, for the alert to say: the
 * Dos parked on its answers and the verdicts it owes. The leader's tick
 * calls it while the alert stands, and the rise once, so the Inbox's look
 * reads none of the board.
 */
export async function readWaiting(r: RoleStarts, failed?: string): Promise<void> {
  const [dos, verdicts] = await Promise.all([parkedDos(r, failed), owedVerdicts(r)]);
  roleStartWaiting(r.productId, r.job, { dos, verdicts });
}

/** The Dos waiting on the role's answers, by ref. */
async function parkedDos(r: RoleStarts, failed?: string): Promise<string[]> {
  const ids = await dosParkedOn(r.productId, r.job, failed).catch(() => [] as string[]);
  if (ids.length === 0) return [];
  const todos = await todosByIds(ids);
  return ids.flatMap((id) => {
    const t = todos.get(id);
    return t?.state === "open" ? [t.ref ?? id] : [];
  });
}

/** The open verdicts the role owes: delivery verdicts naming it as judge, and, for the Security lead, guarded-file holds. */
async function owedVerdicts(r: RoleStarts): Promise<string[]> {
  try {
    const verdicts = (await openDeliveryVerdicts(r.productId)).filter((v) => v.judge === r.job && v.outcome === null).map((v) => `${v.target} at ${v.version}`);
    const holds = r.job === "security_lead" ? (await openGuardrailHolds()).filter((h) => h.productId === r.productId).map((h) => `${h.repoName} ${h.branch}`) : [];
    return [...verdicts, ...holds];
  } catch (e) {
    log.error("role-starts", `could not read the verdicts ${r.job} owes on ${r.productId}`, e);
    return [];
  }
}
