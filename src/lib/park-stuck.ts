import { questionsOutFor } from "./store/bound/deferred-questions";
import { getProduct, parkAgesFor, todosByIds } from "./store/bound/products";
import { needsForTodos } from "./store/bound/needs";
import { HELD_FOR_ORIGIN } from "./domain/cards";
import { type Product } from "./domain/products";
import { type ListedTodo, type Todo, type TodoWait } from "./domain/todos";
import { readDeliveryWait } from "./delivery-wait";
import { occurrenceProblem } from "./occurrence-wait";
import { installJudge } from "./install-commit";
import { run, tool } from "./delivery/exec";
import { bareOf } from "./delivery/verdicts";
import { mainRefOf } from "./main-ref";
import { deadSessionWhy } from "./delivery-lead";
import { guardrailHoldOwed } from "./guardrails/hold";
import { log } from "./log";
import type { ParkFacts } from "./park-stuck-types";
export type { ParkFacts } from "./park-stuck-types";

/**
 * What a parked or resting card on Activity waits on, judged (AFK-1924, P4
 * of AFK-1911's plan). Two readers share it: the park sweep, which revives
 * a Do whose wait can no longer be met with the fact (`impossibleWait`), and
 * the stuck check, which lists for the Do's filer what waking can't fix
 * (`stuckPark`, in `delivery-lead.ts`). Before it, a Do parked on questions
 * withdrawn a day earlier, or on a delivery of a commit main no longer
 * carried, waited with nothing to say so.
 *
 * The judging is pure; `readParks` reads what it needs for a whole board
 * first, a statement per kind of fact rather than one per card.
 */

const WITHDRAWN = "every question it waited on has been withdrawn or settled without an answer for it, so none is left to answer";

/**
 * Why nothing can meet this card's wait any more, or null where something
 * still may (AFK-1924). Only what its Do can act on itself, by asking again
 * or waiting on something else: so the platform revives it with the fact
 * rather than asking its filer.
 * - A sitting, card, role or origin wait with no question of its todo still
 *   out and no answer still to hear: they were withdrawn.
 * - An origin wait with questions still out for a session that can no
 *   longer answer them (AFK-2306): gone from the store, with no
 *   conversation to resume, or whose start after the hand-over failed.
 * - A role wait with a question held for a role that is off, which
 *   `deliverHeld` never offers again.
 * - A delivery wait whose target or repo is gone, or whose commit main no
 *   longer carries.
 * - An occurrence wait whose target, repo, alert source or route of afk's
 *   is gone (AFK-11802), by the test the tools refuse one by when written.
 * - An install wait on a sha afk's history doesn't hold (AFK-11130): a
 *   release build's id, a commit of another repo or a typo.
 * - A health wait whose URL answers, 2xx, without a `commit` (AFK-2733), or
 *   nothing but a 4xx for half an hour (AFK-10049), as the park sweep's own
 *   read of it this tick says (`noteHealthReads`).
 * - A todo or needs wait on a linked todo whose issue afk can no longer
 *   follow, deleted or moved out of its connection's reach (AFK-2656).
 */
export function impossibleWait(todo: Pick<Todo, "waitOn" | "waitMetAt">, facts: ParkFacts): string | null {
  const wait = todo.waitOn;
  if (!wait || todo.waitMetAt || facts.live) return null;
  const { heldFor, untold } = facts.out;
  switch (wait.kind) {
    case "sitting":
    case "card":
      return heldFor.length === 0 && untold === 0 && !facts.guardrailOwed ? WITHDRAWN : null;
    case "guardrail":
      return facts.guardrailOwed ? null : "the change it waited on is no longer held for a verdict: its verdict was given and told, or the branch changed its guardrail files again";
    case "origin":
      if (untold > 0) return null;
      if (heldFor.length === 0) return WITHDRAWN;
      return facts.originGone ? `${wait.name}, whom its questions are held for, can no longer answer them: ${facts.originGone}` : null;
    case "role": {
      if (untold > 0) return null;
      if (heldFor.length === 0) return WITHDRAWN;
      const rolesAt = (i: number) => {
        const on = facts.out.heldOn?.[i];
        return on ? facts.rolesOnElsewhere?.get(on) ?? [] : facts.rolesOn;
      };
      const off = heldFor.findIndex((h, i) => h !== null && h !== HELD_FOR_ORIGIN && !rolesAt(i).includes(h));
      if (off < 0) return null;
      const where = facts.out.heldOn?.[off] ? "the product it was asked of" : "this product";
      return `the ${wait.role} is off on ${where}, and nothing held for a role that is off is offered to it again`;
    }
    default:
      return GONE_FACT[wait.kind]?.(facts) ?? null;
  }
}

/** The fact read for each kind of wait that a fact alone judges: why what it waits on can never come. */
const GONE_FACT: Partial<Record<TodoWait["kind"], (facts: ParkFacts) => string | null | undefined>> = {
  delivery: (f) => f.deliveryGone,
  health: (f) => f.healthNever,
  install: (f) => f.installNever,
  occurrence: (f) => f.occurrenceGone,
  todo: (f) => f.issueGone,
  needs: (f) => f.issueGone,
};

/**
 * Why `wait` can never be met, or null (AFK-1924): the target or repo is
 * gone, or the commit is no longer on its repo's main, since a delivery is
 * of main. Anything git can't answer for sure reads as null, so a broken
 * copy never revives a Do.
 */
export async function deliveryGone(product: Product, wait: Extract<TodoWait, { kind: "delivery" }>): Promise<string | null> {
  const read = await readDeliveryWait(product, wait);
  if (read.state === "unread") return read.why;
  if (read.state === "met") return null;
  const git = await bareOf(product, wait.repo);
  const main = await mainRefOf(git);
  if (!main) return null;
  const on = await run(tool("git"), ["merge-base", "--is-ancestor", wait.commit, main], { cwd: git });
  if (on.ok) return null;
  const gone = `${wait.repo} ${wait.commit.slice(0, 7)} is no longer on ${wait.repo}'s main, so no delivery will carry it`;
  if (on.code === 1) return gone;
  // Not 0 or 1: main or the commit didn't resolve. Gone only where main did.
  const tip = await run(tool("git"), ["rev-parse", "--verify", "--quiet", main], { cwd: git });
  const commit = await run(tool("git"), ["rev-parse", "--verify", "--quiet", `${wait.commit}^{commit}`], { cwd: git });
  return tip.ok && !commit.ok ? gone : null;
}

/**
 * Why what a delivery or occurrence wait names has gone (AFK-1924,
 * AFK-11802), or null: for an occurrence, by the test the tools refuse one
 * by when it is written. Any other wait names nothing that goes.
 */
async function subjectGone(product: Product | null, wait: TodoWait): Promise<string | null> {
  if (!product) return null;
  if (wait.kind === "delivery") return await deliveryGone(product, wait);
  return wait.kind === "occurrence" ? await occurrenceProblem(product, wait.occurrence) : null;
}

/**
 * What `impossibleWait` and `stuckPark` read, for these open todos on
 * Activity: a statement each for their questions and their ages, a product
 * read per product, git only for a delivery or install wait, an occurrence
 * wait's target, repo, alert source or route, a health wait from the
 * park sweep's read of its URL this tick (`healthNever`), the Guardrail holds
 * only for a sitting or card wait with nothing else out, and the origin's
 * session only for an origin wait with questions still held for it. `waits: false`
 * skips the last two, which only `impossibleWait` reads. A read that fails
 * leaves its fact as not known to be stuck.
 */
export async function readParks(
  todos: readonly Todo[],
  live: ReadonlySet<string>,
  opts: { waits?: boolean; healthNever?: ReadonlyMap<string, string> } = {},
): Promise<Map<string, ParkFacts>> {
  const ids = todos.map((t) => t.id);
  const [out, ages] = await Promise.all([questionsOutFor(ids), parkAgesFor(ids)]);
  const products = new Map<string, Product | null>();
  const heldOn = [...out.values()].flatMap((o) => o.heldOn.filter((id): id is string => id !== null));
  for (const id of new Set([...todos.map((t) => t.productId), ...heldOn])) products.set(id, await getProduct(id));
  const issueGone = opts.waits === false ? new Map<string, string>() : await goneIssuesFor(todos.filter((t) => !live.has(t.id) && t.waitOn && !t.waitMetAt));
  const installNever = opts.waits === false ? new Map<string, string>() : await installNeversFor(todos.filter((t) => !live.has(t.id) && t.waitOn?.kind === "install" && !t.waitMetAt));
  const facts = new Map<string, ParkFacts>();
  for (const t of todos) {
    const product = products.get(t.productId) ?? null;
    const o = out.get(t.id) ?? { heldFor: [], heldOn: [], untold: 0 };
    let gone: string | null = null;
    let healthNever: string | null = null;
    let originGone: string | null = null;
    let guardrailOwed = false;
    const wait = t.waitOn;
    if (opts.waits !== false && !live.has(t.id) && wait && !t.waitMetAt) {
      try {
        gone = await subjectGone(product, wait);
        // The park sweep's one read this tick: a 5xx or no answer may be an ingress or a restart, so it stays a wait.
        if (wait.kind === "health") healthNever = opts.healthNever?.get(t.id) ?? null;
        // Read from when the wait was set: the hand-over, after which a start that failed answers nothing.
        if (wait.kind === "origin" && o.heldFor.length > 0 && o.untold === 0) {
          originGone = await deadSessionWhy(wait.sessionId, ages.get(t.id)?.waitSetAt ?? null);
        }
        if (wait.kind === "guardrail" || ((wait.kind === "sitting" || wait.kind === "card") && o.heldFor.length === 0 && o.untold === 0)) {
          guardrailOwed = await guardrailHoldOwed(t.id);
        }
      } catch (e) {
        log.error("park-stuck", `could not read whether ${t.ref}'s ${wait.kind} wait can still be met`, e);
        guardrailOwed = true;
      }
    }
    facts.set(t.id, {
      live: live.has(t.id),
      out: o,
      restSince: ages.get(t.id)?.restSince ?? null,
      waitSetAt: ages.get(t.id)?.waitSetAt ?? null,
      deliveryGone: gone,
      healthNever,
      originGone,
      installNever: installNever.get(t.id) ?? null,
      occurrenceGone: gone,
      rolesOn: product?.rolesOn ?? [],
      rolesOnElsewhere: new Map(
        o.heldOn.filter((id): id is string => id !== null).map((id) => [id, products.get(id)?.rolesOn ?? []]),
      ),
      guardrailOwed,
      issueGone: issueGone.get(t.id) ?? null,
    });
  }
  return facts;
}

/**
 * Each of these parked todos whose install wait names a commit off afk's
 * main (AFK-11130), with why: judged in afk's bare copy whatever product the
 * todo is on, against main read once for the lot, after the list. A read
 * that fails leaves its todo not known to be stuck.
 */
async function installNeversFor(todos: readonly Todo[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (todos.length === 0) return out;
  const judge = installJudge();
  for (const t of todos) {
    if (t.waitOn?.kind !== "install") continue;
    try {
      const verdict = await judge.judge(t.waitOn.commit);
      if (verdict.state === "off") out.set(t.id, verdict.why);
    } catch (e) {
      log.error("park-stuck", `could not read whether ${t.ref}'s install wait is on afk's main`, e);
    }
  }
  return out;
}

/**
 * Each of these parked todos whose todo or needs wait reaches a linked todo
 * standing for an issue afk can no longer follow (AFK-2656), with why: one
 * read of the needs and one of the named todos for the lot. A read that
 * fails leaves them not known to be stuck.
 */
async function goneIssuesFor(todos: readonly Todo[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const onNeeds = todos.filter((t) => t.waitOn?.kind === "needs");
  const onTodo = todos.flatMap((t) => (t.waitOn?.kind === "todo" ? [{ t, id: t.waitOn.todoId }] : []));
  if (onNeeds.length === 0 && onTodo.length === 0) return out;
  try {
    const [edges, named] = await Promise.all([
      onNeeds.length ? needsForTodos(onNeeds.map((t) => t.id)) : Promise.resolve(new Map<string, { needs: ListedTodo[] }>()),
      onTodo.length ? todosByIds(onTodo.map((w) => w.id)) : Promise.resolve(new Map<string, Todo>()),
    ]);
    const why = (ends: readonly (ListedTodo | undefined)[]) => {
      const gone = ends.find((e) => e && e.state === "open" && e.hold === "issue" && e.issue?.gone);
      return gone ? `${gone.ref} stands for ${gone.issue!.key}, which afk can no longer follow: ${gone.issue!.gone!.why}` : null;
    };
    for (const t of onNeeds) {
      const w = why(edges.get(t.id)?.needs ?? []);
      if (w) out.set(t.id, w);
    }
    for (const { t, id } of onTodo) {
      const w = why([named.get(id)]);
      if (w) out.set(t.id, w);
    }
  } catch (e) {
    log.error("park-stuck", "could not read whether a parked wait reaches an issue afk can no longer follow", e);
  }
  return out;
}

/** Each of these parked todos whose wait can no longer be met, with why (AFK-1924): the park sweep's read, given its health reads' tells. */
export async function impossibleWaits(todos: readonly Todo[], healthNever: ReadonlyMap<string, string> = new Map()): Promise<Map<string, string>> {
  const facts = await readParks(todos, new Set(), { healthNever });
  const out = new Map<string, string>();
  for (const t of todos) {
    const why = impossibleWait(t, facts.get(t.id)!);
    if (why) out.set(t.id, why);
  }
  return out;
}
