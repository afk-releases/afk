import { describe, expect, it } from "vitest";
import { resetSeenAt, takeUsedResets, WOBBLE_POINTS } from "./reset-seen";
import { createAccount, getAccount, listAccounts, setAccountResets } from "./store/bound/accounts";
import { recordLimitReadings } from "./store/bound/limit-readings";

/**
 * A Claude reset read used (AFK-10638, Decided 8): the reading refresh's own
 * weekly reading falling back, its reset time unchanged.
 */

const HOUR = 3_600_000;

describe("reading a reset used from the refresh's own readings (AFK-10638)", () => {
  const resetsAt = "2026-11-30T21:00:00.000Z";
  const read = (at: string, utilization: number, r = resetsAt) => ({ at, resetsAt: r, utilization });

  it("takes a fall past the one-point wobble with the reset unchanged, and nothing else", () => {
    expect(WOBBLE_POINTS).toBe(1);
    const older = read("2026-11-26T09:00:00.000Z", 0.98);
    expect(resetSeenAt([read("2026-11-26T09:15:00.000Z", 0.01), older], null)).toBe("2026-11-26T09:15:00.000Z");
    // The provider's one-point wobble.
    expect(resetSeenAt([read("2026-11-26T09:15:00.000Z", 0.97), older], null)).toBeNull();
    // The week reset on its own day.
    expect(resetSeenAt([read("2026-11-26T09:15:00.000Z", 0, "2026-12-07T21:00:00.000Z"), older], null)).toBeNull();
    // A rise, or one reading alone.
    expect(resetSeenAt([read("2026-11-26T09:15:00.000Z", 0.99), older], null)).toBeNull();
    expect(resetSeenAt([older], null)).toBeNull();
    // A fall from a reading taken before the resets were recorded: what was left was recorded after it.
    expect(resetSeenAt([read("2026-11-26T09:15:00.000Z", 0.01), older], "2026-11-26T09:10:00.000Z")).toBeNull();
  });

  it("takes one from the count once, from the refresh's readings alone, and none for a reading stored against the wrong account", async () => {
    const n = Math.random().toString(36).slice(2);
    const account = await createAccount(`Reset ${n}`, `/nowhere/reset-${n}`, { provider: "subscription" });
    await setAccountResets(account.id, 2, "2099-12-10");
    const now = Date.now();
    const iso = (ms: number) => new Date(now + ms).toISOString();
    const week = iso(72 * HOUR);
    await recordLimitReadings([{ accountId: account.id, at: iso(30 * 60_000), window: "seven_day", resetsAt: week, utilization: 0.98 }], { refresh: true });
    // A session's reading dipping and bouncing back, as one stored against the wrong account did on 17 and 31 Oct (AFK-6299).
    await recordLimitReadings([{ accountId: account.id, at: iso(31 * 60_000), window: "seven_day", resetsAt: week, utilization: 0.12 }]);
    await recordLimitReadings([{ accountId: account.id, at: iso(32 * 60_000), window: "seven_day", resetsAt: week, utilization: 0.98 }]);
    expect(await takeUsedResets(await listAccounts())).not.toContain(account.id);
    expect((await getAccount(account.id))!.resets).toMatchObject({ held: 2, usedAt: null });

    // The refresh's own turn reads the week back near 0% with its reset unchanged: one reset used.
    const usedAt = iso(45 * 60_000);
    await recordLimitReadings([{ accountId: account.id, at: usedAt, window: "seven_day", resetsAt: week, utilization: 0.01 }], { refresh: true });
    expect(await takeUsedResets(await listAccounts())).toContain(account.id);
    const after = (await getAccount(account.id))!.resets!;
    expect(after.held).toBe(1);
    expect(Date.parse(after.usedAt!)).toBe(Date.parse(usedAt));
    expect(after.until).toBe("2099-12-10");
    // The same fall read again takes none.
    expect(await takeUsedResets(await listAccounts())).not.toContain(account.id);
    expect((await getAccount(account.id))!.resets!.held).toBe(1);

    // The last one used leaves none in hand, and no day.
    await recordLimitReadings([{ accountId: account.id, at: iso(60 * 60_000), window: "seven_day", resetsAt: week, utilization: 0.4 }], { refresh: true });
    await recordLimitReadings([{ accountId: account.id, at: iso(75 * 60_000), window: "seven_day", resetsAt: week, utilization: 0 }], { refresh: true });
    expect(await takeUsedResets(await listAccounts())).toContain(account.id);
    expect((await getAccount(account.id))!.resets).toMatchObject({ held: 0, until: null });
  });

  it("stores a refresh reading that repeats the newest row, so each of its turns is on record", async () => {
    const n = Math.random().toString(36).slice(2);
    const account = await createAccount(`Repeat ${n}`, `/nowhere/repeat-${n}`, { provider: "subscription" });
    await setAccountResets(account.id, 1, "2099-12-10");
    const now = Date.now();
    const iso = (ms: number) => new Date(now + ms).toISOString();
    const week = iso(72 * HOUR);
    await recordLimitReadings([{ accountId: account.id, at: iso(60_000), window: "seven_day", resetsAt: week, utilization: 0.98 }]);
    await recordLimitReadings([{ accountId: account.id, at: iso(120_000), window: "seven_day", resetsAt: week, utilization: 0.98 }], { refresh: true });
    await recordLimitReadings([{ accountId: account.id, at: iso(180_000), window: "seven_day", resetsAt: week, utilization: 0.02 }], { refresh: true });
    expect(await takeUsedResets(await listAccounts())).toContain(account.id);
  });
});

describe("the resets an Admin records (AFK-10638)", () => {
  it("are stored on a subscription and read back, and never on another provider", async () => {
    const n = Math.random().toString(36).slice(2);
    const sub = await createAccount(`Kept ${n}`, `/nowhere/kept-${n}`, { provider: "subscription" });
    expect((await getAccount(sub.id))!.resets).toBeUndefined();
    await setAccountResets(sub.id, 3, "2026-12-10");
    expect((await getAccount(sub.id))!.resets).toMatchObject({ held: 3, until: "2026-12-10", usedAt: null });
    expect((await getAccount(sub.id))!.resets!.recordedAt).toBeTruthy();
    // None held keeps no day.
    await setAccountResets(sub.id, 0, "2026-12-10");
    expect((await getAccount(sub.id))!.resets).toMatchObject({ held: 0, until: null });
    const paid = await createAccount(`Paid ${n}`, `/nowhere/paid-${n}`, { provider: "anthropic" });
    await setAccountResets(paid.id, 3, "2026-12-10");
    expect((await getAccount(paid.id))!.resets).toBeUndefined();
  });
});
