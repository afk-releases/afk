import { describe, expect, it } from "vitest";
import { clearUsageLimit, createAccount, getAccount, markUsageLimit } from "./store/bound/accounts";
import { createClient } from "./store/bound/clients";
import { setPool } from "./store/bound/pools";
import { createProduct, getTodo, setTodoOnActivity, setTodoRest } from "./store/bound/products";
import { createSession, listLimitedSessions, markSessionLimited } from "./store/bound/sessions";
import { createTodo } from "./store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";
import { liftEarlyReset } from "./early-reset";
import { readInbox } from "./inbox";

/*
 * AFK-6299: a usage turn whose own reading says Anthropic reset a stamped
 * account early lifts the stamp, and leaves each mark on the account as a
 * reset that has passed leaves it. The sweep's tick after it is in
 * ready-sweep.test.ts.
 */
const DAY = 86_400_000;

/** A subscription stamped out two days ahead, alone in its client's pool, with a Do resting on its window and a role waiting on it. */
async function outForDays() {
  const n = Math.random().toString(36).slice(2);
  const client = await createClient(`Early ${n}`);
  const account = await createAccount(`Early ${n}`, `/tokens/early-${n}.token`);
  await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
  const product = await createProduct(`Early ${n}`, { clientId: client.id });
  const until = new Date(Date.now() + 2 * DAY).toISOString();
  await markUsageLimit(account.id, until);
  const todo = await createTodo(product.id, "resting on the window", BY_HUMAN);
  await setTodoOnActivity(BY_PLATFORM, todo.id, true);
  const doRow = await createSession("todo", todo.id, "Do", "do");
  await setTodoRest(BY_PLATFORM, todo.id, { at: until, why: `waits on ${account.name}'s usage window`, for: "blocked" });
  await markSessionLimited(doRow.id, account.id, until);
  const role = await createSession("product", product.id, "Look");
  await markSessionLimited(role.id, account.id, until);
  return { account: (await getAccount(account.id))!, todo, doRow, role, until };
}

const limitLine = async (accountId: string) => (await readInbox()).items.some((i) => i.key === `limit:${accountId}`);

describe("an account Anthropic resets early", () => {
  it("lifts the stamp on a usage turn reading every window under 100%, its Inbox line with it, and moves the marks and the window's rest to now", async () => {
    const { account, todo } = await outForDays();
    expect(await limitLine(account.id)).toBe(true);
    const before = Date.now();
    expect(await liftEarlyReset(account, { succeeded: true, refused: false, utilizations: [0.02, 0.4] })).toBe(true);
    expect((await getAccount(account.id))!.usageLimit).toBeNull();
    expect(await limitLine(account.id)).toBe(false);
    expect(Date.parse((await getTodo(todo.id))!.restAt!)).toBeGreaterThanOrEqual(before);
    expect(Date.parse((await getTodo(todo.id))!.restAt!)).toBeLessThanOrEqual(Date.now());
    const marks = (await listLimitedSessions()).filter((s) => s.limitedAccountId === account.id);
    expect(marks).toHaveLength(2);
    for (const m of marks) expect(Date.parse(m.limitedUntil)).toBeLessThanOrEqual(Date.now());
  });

  it("leaves the stamp, the rest and the marks where any window it read is at 100%", async () => {
    const { account, todo, until } = await outForDays();
    expect(await liftEarlyReset(account, { succeeded: true, refused: false, utilizations: [0.02, 1] })).toBe(false);
    expect(Date.parse((await getAccount(account.id))!.usageLimit!.until)).toBe(Date.parse(until));
    expect(Date.parse((await getTodo(todo.id))!.restAt!)).toBe(Date.parse(until));
    expect((await listLimitedSessions()).filter((s) => s.limitedAccountId === account.id).map((s) => Date.parse(s.limitedUntil))).toEqual([Date.parse(until), Date.parse(until)]);
    await clearUsageLimit(account.id);
  });

  it("leaves the stamp where the turn failed, was refused or read no window", async () => {
    const { account, until } = await outForDays();
    for (const turn of [
      { succeeded: false, refused: false, utilizations: [0.02] },
      { succeeded: false, refused: true, utilizations: [] },
      { succeeded: true, refused: false, utilizations: [] },
    ]) {
      expect(await liftEarlyReset(account, turn)).toBe(false);
      expect(Date.parse((await getAccount(account.id))!.usageLimit!.until)).toBe(Date.parse(until));
    }
    await clearUsageLimit(account.id);
  });

  it("leaves a stamp held with a reason of its own (AFK-7095)", async () => {
    const { account } = await outForDays();
    const line = `${account.name} is locked`;
    await markUsageLimit(account.id, account.usageLimit!.until, line);
    expect(await liftEarlyReset((await getAccount(account.id))!, { succeeded: true, refused: false, utilizations: [0.02] })).toBe(false);
    expect((await getAccount(account.id))!.usageLimit?.reason).toBe(line);
    await clearUsageLimit(account.id);
  });

  it("leaves a rest the Do set itself since, and only moves its mark", async () => {
    const { account, todo, doRow } = await outForDays();
    const own = new Date(Date.now() + 3 * DAY).toISOString();
    await setTodoRest(BY_PLATFORM, todo.id, { at: own, why: "waits on a deploy", for: "blocked" });
    expect(await liftEarlyReset(account, { succeeded: true, refused: false, utilizations: [0.02] })).toBe(true);
    expect(Date.parse((await getTodo(todo.id))!.restAt!)).toBe(Date.parse(own));
    const mark = (await listLimitedSessions()).find((s) => s.id === doRow.id)!;
    expect(Date.parse(mark.limitedUntil)).toBeLessThanOrEqual(Date.now());
  });
});
