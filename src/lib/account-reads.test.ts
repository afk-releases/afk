import { describe, expect, it } from "vitest";
import { createAccount, listAccounts, setAccountBudgets } from "./store/bound/accounts";
import { accountsWithReadings, latestReadingsOf, limitWindowBounds, recordLimitReading, sharedLedger } from "./store/bound/limit-readings";
import { doEndsSince, doEventsBetween, doneTodosBetween, firstDoAtFor } from "./store/bound/measures";
import { createProduct } from "./store/bound/products";
import { sessionsByIds } from "./store/bound/sessions";
import { firstSpendAtOf, recordSpend, rollupSpend, rollupSpendIn } from "./store/bound/spend";
import { createTodo } from "./store/bound/todo-writes";
import { BY_HUMAN } from "./domain/todos";
import { accountsAtLimit } from "./limit-marks";
import { computeOverviewMinute, type OverviewMinuteDeps } from "./overview-minute";
import { spendFigure } from "./spend-figure";
import { countStatements } from "./store/connection";

/**
 * The reads that cover every Claude account (AFK-2126): each costs the same
 * statements at one account as at four, so the ready sweep's limit check,
 * Overview's minute and a spend line don't grow as accounts are added.
 */

const HOUR = 3_600_000;
const run = Math.random().toString(36).slice(2, 8);
let made = 0;

/** A product to spend on, of its own. */
const product = () => createProduct(`Account reads ${run} ${++made}`);

/**
 * A subscription read this week, both windows, and a paid account with
 * budgets, each with an hour's spend on `productId`: one more of each kind
 * for every read below to cover. Times are relative to now, and the week
 * reads as running at any hour.
 */
async function accountsSpentOn(productId: string, todoId?: string) {
  const n = ++made;
  const now = Date.now();
  const iso = (ms: number) => new Date(now + ms).toISOString();
  const sub = await createAccount(`Reads subscription ${run} ${n}`, `/tokens/reads-sub-${run}-${n}.token`);
  const resetsAt = iso(2 * 24 * HOUR);
  await recordLimitReading({ accountId: sub.id, at: iso(-2 * HOUR), window: "seven_day", resetsAt, utilization: 0.2 });
  await recordLimitReading({ accountId: sub.id, at: iso(-HOUR), window: "seven_day", resetsAt, utilization: 0.3 });
  await recordLimitReading({ accountId: sub.id, at: iso(-HOUR), window: "five_hour", resetsAt: iso(HOUR), utilization: 0.4 });
  const paid = await createAccount(`Reads paid ${run} ${n}`, `/tokens/reads-paid-${run}-${n}.token`, { provider: "anthropic" });
  await setAccountBudgets(paid.id, { daily: 100, weekly: 500, monthly: 1000 });
  for (const accountId of [sub.id, paid.id]) {
    await recordSpend({ source: "classifier", accountId, productId, todoId, costUsd: 1, at: iso(-90 * 60_000) });
  }
  return { sub, paid };
}

const minuteDeps = (): OverviewMinuteDeps => ({
  doEndsSince,
  doEventsBetween,
  doneTodosBetween,
  firstDoAtFor,
  rollupSpend,
  accountsWithReadings,
  listAccounts,
  firstSpendAtOf,
  latestReadingsOf,
  limitWindowBounds,
  rollupSpendIn,
  sessionsByIds,
});

/** What `read` costs now, and again once three more accounts of each kind have spent. */
async function atOneAndFour<T>(read: () => Promise<T>, spentOn?: { productId: string; todoId?: string }) {
  const p = spentOn ?? { productId: (await product()).id };
  await accountsSpentOn(p.productId, p.todoId);
  const before = (await listAccounts()).length;
  await read();
  const one = await countStatements(read);
  for (let i = 0; i < 3; i++) await accountsSpentOn(p.productId, p.todoId);
  await read();
  const four = await countStatements(read);
  expect((await listAccounts()).length).toBe(before + 6);
  return { one, four };
}

describe("reads across every Claude account (AFK-2126)", () => {
  it("the ready sweep's limit check makes the same statements at one account of each kind and at four", async () => {
    const { one, four } = await atOneAndFour(() => accountsAtLimit());
    expect(four.count, four.statements.join("\n---\n")).toBe(one.count);
  });

  it("Overview's minute makes the same statements at one account of each kind and at four", async () => {
    const { one, four } = await atOneAndFour(() => computeOverviewMinute(minuteDeps()));
    expect(four.count, four.statements.join("\n---\n")).toBe(one.count);
    // Every subscription's weeks are still read: the four just added each carry one with its spend.
    expect(Object.keys(four.value.accounts).length).toBeGreaterThanOrEqual(4);
  });

  it("a todo's spend line makes the same statements however many accounts its lines fall on", async () => {
    const p = await product();
    const todo = await createTodo(p.id, "Spent on every account", BY_HUMAN);
    const { one, four } = await atOneAndFour(() => spendFigure({ todoId: todo.id }), { productId: p.id, todoId: todo.id });
    expect(four.count, four.statements.join("\n---\n")).toBe(one.count);
    expect(four.value?.costUsd).toBe(8);
  });

  it("a todo with nothing spent reads no rate book", async () => {
    const p = await product();
    await accountsSpentOn(p.id);
    const todo = await createTodo(p.id, "Nothing spent", BY_HUMAN);
    const read = await countStatements(() => spendFigure({ todoId: todo.id }));
    expect(read.value).toBeNull();
    expect(read.statements.filter((s) => /limit_readings/.test(s))).toEqual([]);
    expect(read.count).toBe(1);
  });

  it("a todo spent only on an account with no week running reads this week as before", async () => {
    const p = await product();
    // Another account's week is running, so the board has a week; the todo's own account never read one.
    await accountsSpentOn(p.id);
    const unread = await createAccount(`Never read ${run}`, `/tokens/never-read-${run}.token`);
    const todo = await createTodo(p.id, "On an unread account", BY_HUMAN);
    await recordSpend({ source: "classifier", accountId: unread.id, productId: p.id, todoId: todo.id, costUsd: 2, at: new Date(Date.now() - 30 * 24 * HOUR).toISOString() });
    const { lines, weeks } = await sharedLedger({ todoId: todo.id });
    expect(lines.map((l) => l.accountId)).toEqual([unread.id]);
    expect(weeks.length).toBeGreaterThan(0);
    // Each week is checked only against lines on its own account, so none rules this one out.
    expect(await spendFigure({ todoId: todo.id })).toMatchObject({ costUsd: 2, thisWeek: true });
  });
});
