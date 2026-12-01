import { leadAccountAt, spawnedAccountOf } from "./session-pick";
import { defaultAccount } from "./store/bound/accounts";
import { getEpic } from "./store/bound/epics";
import { getTodo, listProducts } from "./store/bound/products";
import { getSession } from "./store/bound/sessions";
import { recordSpend } from "./store/bound/spend";
import { productSlugAt } from "./repo-path";

/**
 * What an eval run cost, written as a spend row (AFK-320), for the two doors
 * `scripts/eval.ts` posts through: `/api/spend/eval` on a Mac, where the
 * wrapper names its session in the body, and `/api/runner/<id>/eval-spend`
 * from a cell pod (AFK-4069), where the session is the one whose runner token
 * the post carries and the body names none.
 *
 * **The wrapper sends facts; afk decides attribution.** It knows the dollars,
 * when they started being spent and what shape the run was. Which todo,
 * product and account that session's work belongs to is the platform's answer,
 * read from the session row, never from the body.
 *
 * **`source: 'eval'` is what makes the row *other*, never `session_id`.** An
 * eval a todo's session started names that session and carries its todo, so
 * it counts in that todo's total on the todo pane (AFK-318) while sitting in
 * the Other column on the Spend screen (AFK-317).
 */

/**
 * The most one post may claim. A sweep's own ceiling is $150; afk's pace
 * counts every spend row, so a figure no run could reach would hold every Do
 * start until it ages out, and is refused rather than written (AFK-4069).
 */
export const MAX_EVAL_POST_USD = 1000;

/** What a post carries, as the wrapper sends it. */
export interface EvalSpendPost {
  costUsd?: unknown;
  startedAt?: unknown;
  label?: unknown;
  sessionId?: unknown;
  /** Where the wrapper was run, for the no-session case. */
  cwd?: unknown;
}

/** A post's figures, checked: the dollars, when they began, and the label. */
export interface EvalSpendFigures {
  costUsd: number;
  at: string | undefined;
  label: string | null;
}

/** The figures a post may be written with, or why not. */
export function evalSpendFigures(body: EvalSpendPost | null): EvalSpendFigures | { error: string } {
  if (!body || typeof body !== "object") return { error: "expected a JSON body" };
  const costUsd = body.costUsd;
  if (typeof costUsd !== "number" || !Number.isFinite(costUsd) || costUsd <= 0) {
    return { error: "costUsd is the run's own positive dollar figure" };
  }
  if (costUsd > MAX_EVAL_POST_USD) {
    return { error: `costUsd is over $${MAX_EVAL_POST_USD}, more than any eval run can spend` };
  }
  // The report's `startedAt`, so a sweep lands in the limit window it began
  // in rather than the one it finished in — the money was spent across it.
  const at = typeof body.startedAt === "string" ? body.startedAt : null;
  if (at !== null && Number.isNaN(Date.parse(at))) return { error: "startedAt is not a date" };
  return {
    costUsd,
    at: at ? new Date(at).toISOString() : undefined,
    label: typeof body.label === "string" && body.label ? body.label : null,
  };
}

interface Attribution {
  sessionId: string | null;
  todoId: string | null;
  productId: string | null;
}

/**
 * The row, written for a session (or, with none, for the product whose
 * workspace `cwd` is in). A named session that does not exist is an error
 * rather than a row filed under nobody: the wrapper was told that session id
 * by the platform itself, so a miss means the two disagree about what a
 * session is, and swallowing it would put money in the wrong place quietly.
 */
export async function recordEvalSpend(
  figures: EvalSpendFigures,
  who: { sessionId: string } | { sessionId: null; cwd: string | null },
) {
  const where = await attribute(who);
  if ("error" in where) return where;
  return {
    spend: await recordSpend({
      source: "eval",
      at: figures.at,
      costUsd: figures.costUsd,
      label: figures.label,
      sessionId: where.sessionId,
      todoId: where.todoId,
      productId: where.productId,
      // The eval's CLIs run on the account the session was spawned on: by its
      // token on a Mac (AFK-429), through the gateway's slot for it in a cell
      // (AFK-4069). With no session, it bills the pick at the product's pool
      // (AFK-2754), else that pool's first account.
      accountId: (where.sessionId ? (await spawnedAccountOf(where.sessionId))?.id : undefined)
        ?? (await leadAccountAt(where.productId ? { kind: "product", id: where.productId } : { kind: "all" }))?.id
        ?? (await defaultAccount()).id,
    }),
  };
}

async function attribute(
  who: { sessionId: string } | { sessionId: null; cwd: string | null },
): Promise<Attribution | { error: string }> {
  if (who.sessionId) {
    const session = await getSession(who.sessionId);
    if (!session) return { error: `no session ${who.sessionId}` };
    return { sessionId: who.sessionId, ...await whereSessionSits(session.altitude, session.attachId) };
  }
  const cwd = "cwd" in who ? who.cwd : null;
  return { sessionId: null, todoId: null, productId: cwd ? await productAt(cwd) : null };
}

/**
 * The todo and product a session's work counts towards — the same reading
 * `RESOLVED` performs for a session's own turns, done once here because this
 * row writes its attribution down.
 *
 * A client session has no product, so an eval run started from one is
 * recorded against no product. That is honest rather than a gap: a session
 * above every product has not spent one product's money.
 */
export async function whereSessionSits(
  altitude: string,
  attachId: string,
): Promise<{ todoId: string | null; productId: string | null }> {
  if (altitude === "todo") {
    const todo = await getTodo(attachId);
    return { todoId: attachId, productId: todo?.productId ?? null };
  }
  if (altitude === "epic") {
    return { todoId: null, productId: (await getEpic(attachId))?.productId ?? null };
  }
  if (altitude === "product") return { todoId: null, productId: attachId };
  return { todoId: null, productId: null };
}

/** The product whose workspace a path is inside, by its frozen slug. */
async function productAt(cwd: string): Promise<string | null> {
  const slug = productSlugAt(cwd);
  if (!slug) return null;
  return (await listProducts()).find((p) => p.slug === slug)?.id ?? null;
}
