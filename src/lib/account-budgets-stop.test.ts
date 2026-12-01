import { describe, expect, it } from "vitest";
import { createAccount, getAccount, markProviderStop } from "@/lib/store/bound/accounts";
import { accountBudgetStatus } from "./account-budgets";

/*
 * AFK-11829: a paid account's stop line, which the held account's Inbox line
 * and the queued card read, names when a money stop lifts where the
 * provider's words name a time, and is gone once that time has passed.
 */
async function stopped(reason: string) {
  const n = Math.random();
  const made = await createAccount(`Fixture API ${n}`, `/tokens/api-${n}.json`, { provider: "anthropic" });
  await markProviderStop(made.id, reason);
  return (await getAccount(made.id))!;
}

describe("a paid account's stop line on a money stop", () => {
  const limit = "You have reached your specified workspace API usage limits. You will regain access on 2026-12-01 at 00:00 UTC.";

  it("says the stop holds until the time its words name", async () => {
    const account = await stopped(limit);
    const status = await accountBudgetStatus(account, new Date("2026-11-29T15:00:00Z"));
    expect(status.stopLine).toMatch(new RegExp(`^${account.name.replace(/\./g, "\\.")}'s provider stopped it until \\w{3} 1 Dec \\d{2}:\\d{2}: You have reached`));
  });

  it("has none once that time has passed", async () => {
    const account = await stopped(limit);
    expect((await accountBudgetStatus(account, new Date("2026-12-01T00:00:00Z"))).stopLine).toBeNull();
  });

  it("holds with no end where the words name no time", async () => {
    const account = await stopped("Your credit balance is too low to access the Anthropic API.");
    expect((await accountBudgetStatus(account, new Date("2027-06-01T00:00:00Z"))).stopLine).toMatch(/'s provider stopped it: Your credit balance is too low/);
  });
});
