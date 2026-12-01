import { describe, expect, it } from "vitest";
import { followDecision, followSeat } from "./kiro-follow";
import { createAccount, getAccount, reshapeAccount, setAccountShape } from "./store/bound/accounts";

/* AFK-7346: afk moves a Kiro account's alias only from the row as it stands, so a person's Save map that lands
   between afk's read and its write is never written over. */
const SEAT = ["claude-sonnet-5.5", "claude-haiku-5.5"];

async function seat() {
  const name = `Kiro ${Math.random().toString(36).slice(2)}`;
  return await createAccount(name, `/nonexistent/${name}.key`, {
    provider: "kiro",
    providerSettings: { region: "eu-central-1", creditPrice: 0.04 },
    modelMap: { sonnet: "claude-sonnet-4.5", haiku: "claude-haiku-4.5" },
  });
}

describe("following the seat's newest against a person's save", () => {
  it("decides again on the row a save left between afk's read and its write, keeping the person's pin and entry", async () => {
    const account = await seat();
    const decide = followDecision(SEAT, "2026-11-17T09:00:00.000Z");
    let calls = 0;
    let saving: Promise<unknown> = Promise.resolve();
    const stored = await reshapeAccount(account.id, (read) => {
      calls++;
      const shape = decide(read);
      // The first decision is made on the row before the save; the save, queued now on the store's one connection,
      // lands before afk's conditional write.
      if (calls === 1) {
        saving = setAccountShape(account.id, {
          providerSettings: { ...read.providerSettings, pinned: { sonnet: { by: "Laurence Hartgill", at: "2026-11-17T08:59:59.000Z" } } },
          modelMap: { sonnet: "claude-sonnet-4.5", haiku: "claude-haiku-4.5", opus: "claude-opus-5.5" },
        }).then(() => undefined);
      }
      return shape;
    });
    await saving;
    // The write that would have moved sonnet missed, and the second decision moved only haiku.
    expect(calls).toBe(2);
    expect(stored?.modelMap).toEqual({ sonnet: "claude-sonnet-4.5", haiku: "claude-haiku-5.5", opus: "claude-opus-5.5" });
    expect(stored?.providerSettings.pinned).toEqual({ sonnet: { by: "Laurence Hartgill", at: "2026-11-17T08:59:59.000Z" } });
    expect(stored?.providerSettings.moved).toEqual({ haiku: { from: "claude-haiku-4.5", at: "2026-11-17T09:00:00.000Z" } });
  });

  it("moves an account read before a save from the row as saved", async () => {
    const account = await seat();
    await setAccountShape(account.id, { providerSettings: account.providerSettings, modelMap: { sonnet: "claude-sonnet-5.5", haiku: "claude-haiku-4.5" } });
    // `account` is the stale read; the write follows the row.
    const stored = await followSeat(account, SEAT, Date.parse("2026-11-17T09:00:00.000Z"));
    expect(stored.modelMap).toEqual({ sonnet: "claude-sonnet-5.5", haiku: "claude-haiku-5.5" });
    expect((await getAccount(account.id))!.providerSettings.moved).toEqual({ haiku: { from: "claude-haiku-4.5", at: "2026-11-17T09:00:00.000Z" } });
  });
});

describe("keeping what the seat serves on the account (AFK-8555)", () => {
  it("keeps the seat's IDs where they changed, and writes nothing where a reading finds the same list", async () => {
    const account = await seat();
    await setAccountShape(account.id, { providerSettings: account.providerSettings, modelMap: { sonnet: "claude-sonnet-5.5", haiku: "claude-haiku-5.5" } });
    const fresh = (await getAccount(account.id))!;
    await followSeat(fresh, SEAT, Date.parse("2026-11-19T09:00:00.000Z"));
    const kept = (await getAccount(account.id))!;
    expect(kept.providerSettings.served).toEqual({ ids: SEAT, at: "2026-11-19T09:00:00.000Z" });
    expect(kept.providerSettings.moved).toBeUndefined();
    // The same list an hour later leaves the first reading's time.
    await followSeat(kept, SEAT, Date.parse("2026-11-19T10:00:00.000Z"));
    expect((await getAccount(account.id))!.providerSettings.served?.at).toBe("2026-11-19T09:00:00.000Z");
    expect(followDecision(SEAT, "2026-11-19T10:00:00.000Z")(kept)).toBeNull();
  });
});
