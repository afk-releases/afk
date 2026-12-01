import { afterEach, describe, expect, it } from "vitest";
import type { Actor } from "./domain/jobs";
import { listDecisions } from "./store/bound/audit";
import { createProduct } from "./store/bound/products";
import { createSession, setSessionCliId } from "./store/bound/sessions";
import { deleteSetting, getSetting, setSetting } from "./store/bound/settings";
import { createTodo } from "./store/bound/todo-writes";
import { BY_HUMAN } from "./domain/todos";
import {
  BOOTED_TARGET_KEY,
  heldWhy,
  holdRevivesAtBoot,
  PENDING_LINE,
  releaseReviveHold,
  REVIVE_HOLD_KEY,
  reviveHeldOfTodo,
  reviveHold,
  ReviveHoldConflict,
  reviveHoldView,
  settleAfterCarry,
} from "./revive-hold";
import { admission, holdLine } from "./admission";

/**
 * A restored board's hold on revives (AFK-3342): put on where the store
 * last booted under another release target, lifted by a whole carry, kept
 * by name for what the carry couldn't keep, and released by a person.
 */

const ada: Actor = { id: "person-ada", name: "Ada Okafor" };

afterEach(async () => {
  await deleteSetting(REVIVE_HOLD_KEY);
  await deleteSetting(BOOTED_TARGET_KEY);
  delete process.env.AFK_RELEASE_TARGET;
});

async function aResumableSession() {
  const product = await createProduct(`Restored ${Math.random()}`);
  const todo = await createTodo(product.id, "Carry on", BY_HUMAN);
  const row = await createSession("todo", todo.id, "Do", "do");
  await setSessionCliId(row.id, `cli-${row.id}`);
  return { todo, row };
}

describe("holding revives at boot", () => {
  it("holds them where the release target moved and a session could be resumed, and records the new target", async () => {
    await aResumableSession();
    // The M5's store: it never recorded a target, so it booted under none.
    process.env.AFK_RELEASE_TARGET = "afk/hub";
    expect(await holdRevivesAtBoot()).toMatch(/release target none, and this server's is afk\/hub/);
    expect(await reviveHold()).toMatchObject({ pending: true, uncarried: [] });
    expect(await getSetting(BOOTED_TARGET_KEY)).toBe("afk/hub");
    // The next boot, under the same target, changes nothing.
    await deleteSetting(REVIVE_HOLD_KEY);
    expect(await holdRevivesAtBoot()).toBeNull();
    expect(await reviveHold()).toBeNull();
  });

  it("holds nothing where the target is as it was", async () => {
    await aResumableSession();
    expect(await holdRevivesAtBoot()).toBeNull();
    expect(await reviveHold()).toBeNull();
  });

  it("leaves a hold already on as it was", async () => {
    await aResumableSession();
    await setSetting(REVIVE_HOLD_KEY, JSON.stringify({ since: "2026-10-28T09:00:00.000Z", why: "a rehearsal", pending: true, uncarried: [] }));
    process.env.AFK_RELEASE_TARGET = "afk/hub";
    expect(await holdRevivesAtBoot()).toBeNull();
    expect(await reviveHold()).toMatchObject({ why: "a rehearsal" });
  });
});

describe("the carry settling it", () => {
  it("keeps it while a carry comes short, ends it once one comes whole, and holds what it couldn't keep by name", async () => {
    await setSetting(REVIVE_HOLD_KEY, JSON.stringify({ since: "2026-10-28T09:00:00.000Z", why: "a restore", pending: true, uncarried: [] }));
    expect(await settleAfterCarry({ complete: false, kept: ["a"], uncarried: [] })).toMatchObject({ pending: true });
    const after = await settleAfterCarry({ complete: true, kept: ["a"], uncarried: [{ session: "b", why: "its bytes do not match its hash" }] });
    expect(after).toMatchObject({ pending: false, uncarried: [{ session: "b", why: "its bytes do not match its hash" }], why: "a restore" });
    expect(heldWhy(after, "a")).toBeNull();
    expect(heldWhy(after, "b")).toBe("its transcript wasn't carried to this board: its bytes do not match its hash");
    // A later carry of b alone lets it go, and the hold with it.
    expect(await settleAfterCarry({ complete: true, kept: ["b"], uncarried: [] })).toBeNull();
    expect(await reviveHold()).toBeNull();
  });

  it("reads an unreadable mark as a hold", async () => {
    await setSetting(REVIVE_HOLD_KEY, "not json");
    expect(heldWhy(await reviveHold(), "anyone")).toBe(PENDING_LINE);
  });
});

describe("a held card", () => {
  it("says why its rest waits, and holds only revives", async () => {
    const { todo, row } = await aResumableSession();
    const facts = {
      killSwitch: false,
      spendCeiling: async () => null,
      // A full cell is not what its card names: the hold is.
      room: { cell: "M5", ceiling: 0, free: 0 },
      load: null,
      adoptionPending: false,
      accountStop: async () => null,
      holder: async () => null,
      cell: async () => null,
    };
    await setSetting(REVIVE_HOLD_KEY, JSON.stringify({ since: "2026-10-28T09:00:00.000Z", why: "a restore", pending: true, uncarried: [] }));
    const admit = admission({ ...facts, reviveHeld: await reviveHeldOfTodo() });
    const listed = { ...todo, incidentAt: null } as never;
    expect(holdLine(await admit.hold(listed, "revive"))).toBe(PENDING_LINE);
    // New work meets only its own holds, here the full cell.
    expect(await admit.hold(listed, "start")).toMatchObject({ kind: "slots" });

    await setSetting(REVIVE_HOLD_KEY, JSON.stringify({ since: "2026-10-28T09:00:00.000Z", why: "a restore", pending: false, uncarried: [{ session: row.id, why: "its transcript is past what the hub keeps" }] }));
    const named = admission({ ...facts, reviveHeld: await reviveHeldOfTodo() });
    expect(holdLine(await named.hold(listed, "revive"))).toBe("its transcript wasn't carried to this board: its transcript is past what the hub keeps");
  });
});

describe("the Settings card's reading", () => {
  it("names an uncarried Do by its todo's ref and title", async () => {
    const { todo, row } = await aResumableSession();
    await setSetting(REVIVE_HOLD_KEY, JSON.stringify({ since: "2026-10-28T09:00:00.000Z", why: "a restore", pending: false, uncarried: [{ session: row.id, why: "x" }, { session: "gone", why: "y" }] }));
    const { hold } = await reviveHoldView();
    expect(hold!.titles).toEqual({ [row.id]: `${todo.ref} Carry on` });
  });
});

describe("a person releasing it", () => {
  it("lets every revive go, recorded as their decision, with why", async () => {
    await setSetting(REVIVE_HOLD_KEY, JSON.stringify({ since: "2026-10-28T09:00:00.000Z", why: "a restore", pending: true, uncarried: [] }));
    await expect(releaseReviveHold({ person: ada, why: " " })).rejects.toThrow(/say why/);
    await releaseReviveHold({ person: ada, why: "the carry was run by hand" });
    expect(await reviveHold()).toBeNull();
    const audit = (await listDecisions({ kind: "setting" })).map((d) => d.what);
    expect(audit).toContain("Released the hold on revives a restore put on (every revive, before the transcripts were carried): the carry was run by hand");
    await expect(releaseReviveHold({ person: ada, why: "again" })).rejects.toBeInstanceOf(ReviveHoldConflict);
  });
});
