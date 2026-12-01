import { z } from "zod";
import { getProduct, getTodo, todosByIds } from "../store/bound/products";
import { getSession, sessionsByIds } from "../store/bound/sessions";
import { spendLines } from "../store/bound/spend";
import { ROLE_LABEL } from "../domain/jobs";
import { isRoleJob } from "../domain/sessions";
import type { HarnessSession } from "../domain/sessions";
import type { Todo } from "../domain/todos";
import { readsByDate } from "../history/reach";
import { callerFor, mayRead, placeOf, reachRefusal } from "../reach";
import { priceLines, shareRollup, type PricedLine, type SpendLine } from "../spend-pricing";
import { KIND_SPEND } from "../verify-rounds";
import { defTool, type HarnessTool } from "../harness-tool";
import { WINDOW_TIME, windowInstant } from "./window-instant";

/**
 * `read_spend` (AFK-10241): what a product's todos and sessions cost over a
 * window, or what one todo cost, for an exploration or a role writing about
 * the product (`readsByDate`, never a Do, a Verify or a pass, AFK-1030).
 *
 * It reads the ledger the Spend screen reads (`spendLines`, resolved to a
 * todo and a product by `store/spend.ts`) and adds it up by the screen's
 * cuts (`shareRollup`), so a dollar here is a dollar there. The screen shows
 * one account's window at a time; this adds every account's rows in the
 * window, so it equals the screen where the product spent on one account.
 */

export interface SpendToolDeps {
  spendLines: typeof spendLines;
  todosByIds: typeof todosByIds;
  sessionsByIds: typeof sessionsByIds;
  now(): number;
}

const LIVE: SpendToolDeps = { spendLines, todosByIds, sessionsByIds, now: () => Date.now() };

/**
 * The longest window one call reads over a product. It bounds the read,
 * since a product's rows are found among every product's in the window
 * (`filtersFor`), to what the Spend screen's longest window reads: 31 days
 * is the longest calendar month, a paid account's window there, so a month
 * takes one call and a quarter three.
 */
export const MAX_WINDOW_DAYS = 31;
/**
 * How many todos, and explorations, a product's answer names; the rest are
 * counted with their dollars. It keeps the answer an agent reads into its
 * context to about 15 KB (some 150 characters a row) however many todos the
 * window spent on, 752 in the seeded afk product's week. The list is largest
 * first, so what it leaves out is the cheapest, and its count and dollars
 * still reach the total; a reader wanting one of them asks with `todo`.
 */
export const LISTED = 100;

const DAY_MS = 86_400_000;

export const READ_SPEND_DESCRIPTION = `Read what a product's work cost, in dollars at API list price, from the ledger the Spend screen reads. For a product and a window (\`since\`, and \`until\`, now unless given, at most ${MAX_WINDOW_DAYS} days apart): the total; \`todos\`, each todo's spend in the window with its ref and title, largest first, its sessions' turns, Verifies, evals and the role turns spent on it included; and \`noTodo\`, the spend on no todo, by kind: explorations (each by ref and title), roles (by role), passes, plan and release Verifies, evals started from no todo, and afk's own readings (its classifiers, and a Kiro seat's credits no session reported). With \`todo\`: that todo's spend by session and job, over its whole life unless \`since\` or \`until\` bound it. The Spend screen shows one account's week or month at a time, and this adds every account's rows in the window, so a figure here equals the screen's for the same product and window where the product spent on one account, and the screen's summed over its accounts otherwise; \`accounts\` counts them. In \`since\` and \`until\`, ${WINDOW_TIME}. Reads the products this session reaches; another is refused. Served to explorations and roles, never to a Do, a Verify or a pass.`;

/** A moment `since` or `until` names, read as every history-by-date tool reads it (AFK-10471), or why not. */
function instant(value: string, name: string): number {
  try {
    return windowInstant(value, name);
  } catch (e) {
    throw new Error(`read_spend: ${(e as Error).message}`);
  }
}

const usd = (n: number) => Math.round(n * 100) / 100;
const byUsd = (a: { usd: number }, b: { usd: number }) => b.usd - a.usd;

/** What a Verify's line is called, by the job `store/spend.ts` derives from its kind. */
const VERIFY_OF: Record<string, string> = Object.fromEntries(Object.entries(KIND_SPEND).map(([kind, k]) => [k.job, kind]));

export function spendTools(opts: { productId: string; sessionId: string }, deps: SpendToolDeps = LIVE): HarnessTool[] {
  return [
    defTool(
      "read_spend",
      READ_SPEND_DESCRIPTION,
      {
        product_id: z.string().min(1).optional().describe("The product, by id (list_products); this session's own unless given. Ignored with `todo`, which names its own"),
        since: z.string().min(1).optional().describe(`The window's start, an ISO date or time (${WINDOW_TIME}); needed unless \`todo\` is given`),
        until: z.string().min(1).optional().describe(`The window's end, not included, an ISO date or time (${WINDOW_TIME}); now unless given`),
        todo: z.string().min(1).optional().describe("A todo's ref (AFK-12) or id: its spend by session and job"),
      },
      async ({ product_id, since, until, todo: todoRef }) => {
        const self = await getSession(opts.sessionId);
        if (!self) throw new Error("read_spend: this session is not known to afk");
        if (!readsByDate(self.job)) throw new Error(REFUSED);
        const to = until ? instant(until, "until") : deps.now();
        const from = since ? instant(since, "since") : null;
        if (from !== null && from >= to) throw new Error("read_spend: `since` must come before `until`");
        const caller = await callerFor(opts.sessionId);
        if (todoRef) {
          const todo = await getTodo(todoRef);
          const place = todo ? await placeOf({ todoId: todo.id }) : null;
          // Reach before existence, so a refusal never tells which refs exist.
          if (!(await mayRead(caller, place, { what: `Read spend of ${todoRef}`, kind: "read" }))) throw new Error(`read_spend: ${reachRefusal(`todo ${todoRef}`)}`);
          if (!todo) throw new Error(`read_spend: no todo ${todoRef}`);
          return JSON.stringify(await todoSpend(deps, todo, from, to));
        }
        if (from === null) throw new Error("read_spend: give `since`, the window's start, or `todo`");
        if (to - from > MAX_WINDOW_DAYS * DAY_MS) {
          throw new Error(`read_spend: a window is at most ${MAX_WINDOW_DAYS} days; read a longer stretch in windows of up to ${MAX_WINDOW_DAYS} days and add them up`);
        }
        const productId = product_id ?? opts.productId;
        const product = await getProduct(productId);
        const place = product ? await placeOf({ productId: product.id }) : null;
        if (!(await mayRead(caller, place, { what: `Read spend of product ${productId}`, kind: "read" }))) {
          throw new Error(`read_spend: ${reachRefusal(`product ${productId}`)}`);
        }
        if (!product) throw new Error(`read_spend: no product ${productId}`);
        return JSON.stringify(await productSpend(deps, { id: product.id, name: product.name }, from, to));
      },
    ),
  ];
}

const REFUSED =
  "read_spend serves explorations and roles, on every product, afk's own included, never a Do, a Verify, a Chat or a pass: a session doing a piece of work is not shown what it costs (AFK-1030). An exploration on this product can read it.";

/** The window's lines, priced as Spend prices them: dollars are each line's own, so no book is needed. */
async function lines(deps: SpendToolDeps, q: Parameters<typeof spendLines>[0]): Promise<PricedLine[]> {
  return priceLines(await deps.spendLines(q), new Map());
}

const accountsOf = (ls: SpendLine[]) => new Set(ls.map((l) => l.accountId)).size;

/** What a line on no todo is, by the kinds AFK-10209 settled. */
type NoTodoKind = "exploration" | "role" | "pass" | "verify" | "eval" | "afk";

function noTodoKind(l: SpendLine, session: HarnessSession | undefined): NoTodoKind {
  if (l.source === "eval") return "eval";
  if (l.source !== "session") return "afk";
  if (l.job && isRoleJob(l.job)) return "role";
  if (l.job && VERIFY_OF[l.job]) return "verify";
  if (session && (session.job === "architecture" || session.job === "ux")) return "pass";
  return "exploration";
}

async function productSpend(deps: SpendToolDeps, product: { id: string; name: string }, from: number, to: number) {
  const priced = await lines(deps, { from: new Date(from).toISOString(), to: new Date(to).toISOString(), productId: product.id });
  const onTodo = priced.filter((l) => l.todoId);
  const off = priced.filter((l) => !l.todoId);
  const [todoById, sessionById] = await Promise.all([
    deps.todosByIds([...new Set(onTodo.map((l) => l.todoId!))]),
    deps.sessionsByIds([...new Set(off.flatMap((l) => (l.source === "session" && l.sessionId ? [l.sessionId] : [])))]),
  ]);
  const total = shareRollup(priced)[0]?.costUsd ?? 0;

  const todos = shareRollup(onTodo, ["todo"])
    .map((b) => {
      const t = todoById.get(b.todoId!);
      return { ref: t?.ref ?? null, title: t?.title ?? null, usd: b.costUsd, sessions: b.sessions };
    })
    .sort(byUsd);

  const kindOf = new Map<PricedLine, NoTodoKind>(off.map((l) => [l, noTodoKind(l, l.sessionId ? sessionById.get(l.sessionId) : undefined)]));
  const of = (k: NoTodoKind) => off.filter((l) => kindOf.get(l) === k);
  const sum = (ls: PricedLine[]) => shareRollup(ls)[0] ?? { costUsd: 0, sessions: 0, rows: 0 };
  const explorations = shareRollup(of("exploration"), ["session"])
    .map((b) => {
      const s = b.sessionId ? sessionById.get(b.sessionId) : undefined;
      return { ref: s?.ref ?? null, title: s?.title ?? null, usd: b.costUsd };
    })
    .sort(byUsd);
  const roles = shareRollup(of("role"), ["job"])
    .map((b) => ({ role: b.job!, label: isRoleJob(b.job) ? ROLE_LABEL[b.job] : b.job!, usd: usd(b.costUsd), sessions: b.sessions }))
    .sort(byUsd);
  const verifies = shareRollup(of("verify"), ["job"])
    .map((b) => ({ kind: VERIFY_OF[b.job!], usd: usd(b.costUsd), sessions: b.sessions }))
    .sort(byUsd);
  const figure = (ls: PricedLine[], count: "sessions" | "rows") => {
    const s = sum(ls);
    return { usd: usd(s.costUsd), [count === "rows" ? "calls" : "sessions"]: s[count] };
  };
  const exploring = sum(of("exploration"));

  return {
    product,
    since: new Date(from).toISOString(),
    until: new Date(to).toISOString(),
    accounts: accountsOf(priced),
    totalUsd: usd(total),
    todos: {
      usd: usd(sum(onTodo).costUsd),
      count: todos.length,
      list: todos.slice(0, LISTED).map((t) => ({ ...t, usd: usd(t.usd) })),
      ...(todos.length > LISTED ? { notListed: { count: todos.length - LISTED, usd: usd(todos.slice(LISTED).reduce((a, t) => a + t.usd, 0)) } } : {}),
    },
    noTodo: {
      usd: usd(sum(off).costUsd),
      explorations: {
        usd: usd(exploring.costUsd),
        sessions: exploring.sessions,
        list: explorations.slice(0, LISTED).map((e) => ({ ...e, usd: usd(e.usd) })),
        ...(explorations.length > LISTED ? { notListed: explorations.length - LISTED } : {}),
      },
      roles,
      passes: figure(of("pass"), "sessions"),
      verifies,
      evals: figure(of("eval"), "rows"),
      afkReadings: figure(of("afk"), "rows"),
    },
  };
}

/** What a session on a todo did, by its job: a Do, its Verify, a role's turns spent on it, or an eval one of them started. */
function jobOf(l: SpendLine, session: HarnessSession | undefined): string {
  if (l.source === "eval") return "eval";
  if (l.source !== "session") return l.source;
  if (l.job) return VERIFY_OF[l.job] ? `${VERIFY_OF[l.job]} verify` : l.job;
  return session?.altitude === "todo" ? "do" : (session?.job ?? "session");
}

async function todoSpend(deps: SpendToolDeps, todo: Todo, from: number | null, to: number) {
  const priced = await lines(deps, { todoId: todo.id, ...(from !== null ? { from: new Date(from).toISOString() } : {}), to: new Date(to).toISOString() });
  const sessionById = await deps.sessionsByIds([...new Set(priced.flatMap((l) => (l.sessionId ? [l.sessionId] : [])))]);
  const rows = shareRollup(priced, ["session", "source", "job"])
    .map((b) => {
      const s = b.sessionId ? sessionById.get(b.sessionId) : undefined;
      const line = priced.find((l) => l.sessionId === b.sessionId && l.source === b.source && l.job === b.job)!;
      return {
        session: b.sessionId ?? null,
        ...(s?.ref && s.altitude !== "todo" ? { ref: s.ref } : {}),
        title: s?.title ?? null,
        job: jobOf(line, s),
        usd: b.costUsd,
        ...(b.source !== "session" ? { calls: b.rows } : {}),
      };
    })
    .sort(byUsd);
  const byJob = new Map<string, number>();
  for (const r of rows) byJob.set(r.job, (byJob.get(r.job) ?? 0) + r.usd);
  return {
    todo: { ref: todo.ref, title: todo.title },
    ...(from !== null ? { since: new Date(from).toISOString() } : {}),
    until: new Date(to).toISOString(),
    accounts: accountsOf(priced),
    totalUsd: usd(shareRollup(priced)[0]?.costUsd ?? 0),
    byJob: [...byJob].map(([job, n]) => ({ job, usd: usd(n) })).sort(byUsd),
    sessions: rows.map((r) => ({ ...r, usd: usd(r.usd) })),
  };
}
