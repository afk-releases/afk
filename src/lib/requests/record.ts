import { recordDecision as recordPersonsDecision } from "../approvals";
import type { Actor } from "../domain/jobs";
import { log } from "../log";
import { recordDecision } from "../store/bound/audit";
import { getProduct, getTodo } from "../store/bound/products";
import { getSession } from "../store/bound/sessions";
import { isRoleJob } from "../domain/sessions";
import { jobWord } from "../working";

/** Who did an act on a request: a person, by their row, or a session or afk itself, by name. */
export type RequestActor = { person: Actor } | { name: string };

/**
 * Audit's rows for requests (AFK-14295): each filing, each refusal by the
 * judge and each closing, under the kind `request`. A session or afk itself
 * files and judges, so such a row names no person: its Who is the session
 * or afk. A person's close or reopen is recorded as their decision, named
 * as Audit names every person's. A row that fails to write is logged and
 * never fails the act it records, as `recordDecision` does.
 */
export async function recordRequest(r: { productId: string; on: string | null; by: RequestActor; what: string }): Promise<void> {
  if ("person" in r.by) return await recordPersonsDecision({ person: r.by.person, kind: "request", what: r.what, scope: { kind: "product", id: r.productId }, on: r.on });
  const by = r.by.name;
  try {
    const product = await getProduct(r.productId);
    await recordDecision({
      person: null,
      personName: by,
      ...(by === "afk" ? AS_AFK : AS_SESSION),
      kind: "request",
      verdict: null,
      what: r.what,
      on: r.on,
      clientId: product ? product.clientId : null,
      productId: r.productId,
      gate: null,
      group: null,
      policyDocId: null,
      policyAcceptedAt: null,
    });
  } catch (e) {
    log.error("requests", `could not record "${r.what}"`, e);
  }
}

/** What a row says its Who acted as: afk itself, or a session on its own call. */
const AS_AFK = { asRole: "afk", asSource: "afk itself" };
const AS_SESSION = { asRole: "Session", asSource: "its own call" };

/** A session as a request's Audit row and History name it: "the Do on AFK-131", "Product manager", "AFK-150". */
export async function sessionName(sessionId: string | null | undefined): Promise<string> {
  if (!sessionId) return "a session";
  const session = await getSession(sessionId);
  if (!session) return "a session";
  if (session.altitude === "todo") {
    const todo = await getTodo(session.attachId);
    if (todo) return `the ${jobWord(session.job)} on ${todo.ref}`;
  }
  if (isRoleJob(session.job)) return jobWord(session.job);
  return session.ref ?? session.title;
}
