// AFK-1274. The status bar's words: `N working`, and the Held pill naming
// its one thing or counting several, each block saying what is held, what
// waits, and where it is changed.

import { describe, expect, it } from "vitest";
import type { HeldFlag } from "@/lib/domain/chrome-status";
import { meterPoints } from "@/lib/limit-share";
import { heldLabel, heldShort, heldWords, refList, workingLabel } from "./status-words";

const NOW = new Date("2026-10-18T12:00:00");

const paused: HeldFlag = {
  kind: "paused",
  cell: "Laurences-MBP",
  by: "Laurence Hartgill",
  at: new Date("2026-10-18T11:40:00").toISOString(),
  strength: "todos",
  live: 0,
  waiting: 181,
};
const over: HeldFlag = { kind: "over", cell: "Laurences-MBP", live: 5, ceiling: 4 };
const account: HeldFlag = {
  kind: "account",
  account: "Dev Squad Ltd",
  stop: null,
  resetsAt: new Date("2026-10-22T09:00:00").toISOString(),
  refs: ["LIB-3", "BAR-100"],
};

describe("the Working pill", () => {
  it("counts every working session", () => {
    expect(workingLabel(7)).toBe("7 working");
  });
});

describe("the Held pill", () => {
  it("is absent while nothing is held", () => {
    expect(heldLabel([])).toBeNull();
  });

  it("names its one thing, and counts several", () => {
    expect(heldLabel([paused])).toBe("Laurences-MBP paused · 181 waiting");
    expect(heldLabel([over, account])).toBe("2 holding work back");
  });
});

describe("Held's blocks", () => {
  it("says who paused a cell, when, how hard, and what waits, linking to Settings › Cells", () => {
    expect(heldWords(paused, NOW)).toEqual({
      title: "Laurences-MBP is paused",
      body: "Paused by Laurence Hartgill at 11:40, after running todos finish. Those have finished, so nothing is working. 181 queued todos wait until you resume it.",
      links: [{ href: "/settings#cells", label: "Resume in Settings › Cells" }],
    });
    expect(heldWords({ ...paused, strength: "turn", live: 2, waiting: 0 }, NOW).body).toBe(
      "Paused by Laurence Hartgill at 11:40, after the current turn. 2 Do slots are still held.",
    );
  });

  it("says how far over its ceiling a cell is", () => {
    expect(heldWords(over, NOW)).toEqual({
      title: "Laurences-MBP is over its ceiling",
      body: "5 Do slots are held against a ceiling of 4, so nothing new starts until 2 of them free.",
      links: [{ href: "/settings#cells", label: "Change the ceiling in Settings › Cells" }],
    });
  });

  it("says which todos an account at its limit holds, and until when", () => {
    expect(heldWords(account, NOW)).toEqual({
      title: "Dev Squad Ltd has reached its weekly limit",
      body: "LIB-3 and BAR-100 wait for this model account to reset on Thu 22 Oct at 09:00.",
      links: [{ href: "/settings#model-accounts", label: "Open Settings › Model accounts" }],
    });
    const stopped = heldWords({ ...account, stop: "Northwind API's daily budget is spent · resets at 00:00", resetsAt: null, refs: ["NW-1"] }, NOW);
    expect(stopped.body).toBe("Northwind API's daily budget is spent · resets at 00:00. NW-1 waits for it.");
  });

  it("says a pool of several by its level's accounts, with one possessive helper for All clients (AFK-12491)", () => {
    expect(heldShort({ ...account, pool: { name: "All clients", size: 2, backAt: null } })).toBe("All clients' accounts all out of room");
    expect(heldShort({ ...account, pool: { name: "Acme", size: 2, backAt: null } })).toBe("Acme's accounts all out of room");
    expect(heldWords({ ...account, pool: { name: "All clients", size: 2, backAt: null } }, NOW).title).toBe("All clients' model accounts are all out of room");
  });

  it("names an account as its provider meters it, and a ceiling as a ceiling (AFK-10677)", () => {
    // A ceiling below 100, a Kiro seat's or a subscription's, is a ceiling and never a full week.
    const ceiling = { ...account, account: "lead@acme.test", limit: "ceiling" as const, refs: ["ACME-4"] };
    expect(heldShort(ceiling)).toBe("lead@acme.test at its ceiling");
    expect(heldWords(ceiling, NOW)).toMatchObject({
      title: "lead@acme.test is at its ceiling",
      body: "ACME-4 waits for this model account to reset on Thu 22 Oct at 09:00.",
    });
    // A subscription's full week keeps its words.
    expect(heldShort(account)).toBe("Dev Squad Ltd at its weekly limit");
    expect(heldWords(account, NOW).title).toBe("Dev Squad Ltd has reached its weekly limit");
    // A seat out of credits is out of credits, never stopped.
    const spent = { ...ceiling, limit: "credits" as const, refs: ["ACME-4", "ACME-5"] };
    expect(heldShort(spent)).toBe("lead@acme.test out of credits");
    expect(heldWords(spent, NOW)).toMatchObject({
      title: "lead@acme.test is out of credits",
      body: "ACME-4 and ACME-5 wait for its credits to reset on Thu 22 Oct at 09:00.",
    });
  });

  it("keeps an account's name as it is written at the head of a stop line (AFK-10677)", () => {
    const stopped = heldWords({ ...account, account: "lead@acme.test", stop: "lead@acme.test's credential can't be read", resetsAt: null, refs: ["ACME-4"] }, NOW);
    expect(stopped.body).toBe("lead@acme.test's credential can't be read. ACME-4 waits for it.");
    expect(heldWords({ ...account, stop: "this account's provider stopped it", resetsAt: null, refs: ["ACME-4"] }, NOW).body).toBe("This account's provider stopped it. ACME-4 waits for it.");
  });

  it("names work no account its owner may use can carry, linking to its client's Settings", () => {
    const words = heldWords({ kind: "holder", refs: ["AFK-1131"], clients: [{ name: "The Dev Squad Ltd", slug: "dev-squad" }] }, NOW);
    expect(words.title).toBe("AFK-1131 needs a model account its owner may use");
    expect(words.links).toEqual([{ href: "/c/dev-squad/settings", label: "Open The Dev Squad Ltd's Settings" }]);
  });

  it("names why nothing works while work waits: a ceiling of 0, or every pace spent", () => {
    expect(heldWords({ kind: "no-room", cell: "Laurences-MBP", waiting: 4 }, NOW)).toEqual({
      title: "Nothing can start on Laurences-MBP: its ceiling is 0",
      body: "4 queued todos wait.",
      links: [{ href: "/settings#cells", label: "Change the ceiling in Settings › Cells" }],
    });
    expect(heldWords({ kind: "pace", waiting: 2 }, NOW)).toMatchObject({
      title: "Nothing is starting: each product with work waiting has spent a week at the pace over the last 7 days",
      links: [{ href: "/plan", label: "Open the Plan" }],
    });
    expect(heldShort({ kind: "pace", waiting: 2 })).toBe("Every pace spent for the last 7 days");
  });

  it("names the meter guard: a client's subscription ahead of its week, or a pool ahead of theirs (AFK-1946)", () => {
    const one = { kind: "meter" as const, client: "Acme", ahead: 12, accounts: 1, refs: ["FIX-4"], line: "Acme's subscription is 12 points ahead of its week; new starts wait" };
    expect(heldShort(one)).toBe("Acme 12 points ahead of its week");
    expect(heldWords(one, NOW)).toEqual({
      title: "Acme's subscription is 12 points ahead of its week; new starts wait",
      body: "FIX-4 waits until its week catches up to within 10 points.",
      links: [{ href: "/settings#model-accounts", label: "Open Settings › Model accounts" }],
    });
    const pool = { ...one, client: "Dev Squad", ahead: 10.5, accounts: 2, refs: ["AFK-1", "AFK-2"], line: "x" };
    expect(heldShort(pool)).toBe("Dev Squad 10.5 points ahead of their weeks");
    expect(heldWords(pool, NOW).body).toBe("AFK-1 and AFK-2 wait until their weeks catch up to within 10 points.");
    // Tier-1 upkeep it let past (AFK-3084).
    expect(heldWords({ ...one, started: ["AFK-3008"] }, NOW).body).toBe(
      "FIX-4 waits until its week catches up to within 10 points. AFK-3008 started anyway, as tier-1 upkeep.",
    );
  });

  it("names the meter guard's room rule without a figure (AFK-8265)", () => {
    const line = "Acme's subscription would run low at the last 3 hours' rate before ops@acme.test is usable again; new starts wait";
    const one = { kind: "meter" as const, client: "Acme", ahead: 2.35, room: true as const, accounts: 1, when: "ops@acme.test is usable again", refs: ["FIX-4"], line };
    expect(heldShort(one)).toBe("Acme's subscription would run low");
    expect(heldShort({ ...one, accounts: 2 })).toBe("Acme's subscriptions would run low");
    // The body names the account the line waits on, never "another subscription" (AFK-10678).
    expect(heldWords(one, NOW)).toEqual({
      title: "Acme's subscription would run low at the last 3 hours' rate before ops@acme.test is usable again; new starts wait",
      body: "FIX-4 waits until the spend slows or ops@acme.test is usable again.",
      links: [{ href: "/settings#model-accounts", label: "Open Settings › Model accounts" }],
    });
    expect(heldWords({ ...one, when: "ops@acme.test's week resets" }, NOW).body).toBe("FIX-4 waits until the spend slows or ops@acme.test's week resets.");
    expect(heldWords({ ...one, refs: ["AFK-1", "AFK-2"], started: ["AFK-3008"] }, NOW).body).toBe(
      "AFK-1 and AFK-2 wait until the spend slows or ops@acme.test is usable again. AFK-3008 started anyway, as tier-1 upkeep.",
    );
    // A flag from the release before names no account, and read subscriptions alone.
    const { when: _, ...before } = one;
    expect(heldWords(before, NOW).body).toBe("FIX-4 waits until the spend slows or another subscription is usable again.");
  });

  it("names the meter guard's Kiro seats on their months, and seats with subscriptions as model accounts (AFK-10678)", () => {
    const line = "Acme's Kiro seat would run low at the last 3 hours' rate before kiro@acme.test's credits reset; new starts wait";
    const seat = { kind: "meter" as const, client: "Acme", ahead: 12, room: true as const, accounts: 1, seats: 1, when: "kiro@acme.test's credits reset", refs: ["FIX-4"], line };
    expect(heldShort(seat)).toBe("Acme's Kiro seat would run low");
    expect(heldShort({ ...seat, accounts: 2, seats: 2 })).toBe("Acme's Kiro seats would run low");
    expect(heldShort({ ...seat, accounts: 3, seats: 1 })).toBe("Acme's model accounts would run low");
    expect(heldWords(seat, NOW)).toEqual({
      title: "Acme's Kiro seat would run low at the last 3 hours' rate before kiro@acme.test's credits reset; new starts wait",
      body: "FIX-4 waits until the spend slows or kiro@acme.test's credits reset.",
      links: [{ href: "/settings#model-accounts", label: "Open Settings › Model accounts" }],
    });
    const { room: _, when: __, ...ahead } = seat;
    expect(heldShort(ahead)).toBe("Acme 12 points ahead of its month");
    expect(heldShort({ ...ahead, ahead: 12.5, accounts: 2, seats: 2 })).toBe("Acme 12.5 points ahead of their months");
    expect(heldShort({ ...ahead, ahead: 12.5, accounts: 2, seats: 1 })).toBe("Acme 12.5 points ahead of their weeks and months");
    expect(heldWords(ahead, NOW).body).toBe("FIX-4 waits until its month catches up to within 10 points.");
    expect(heldWords({ ...ahead, accounts: 2, seats: 2, refs: ["AFK-1", "AFK-2"] }, NOW).body).toBe("AFK-1 and AFK-2 wait until their months catch up to within 10 points.");
    expect(heldWords({ ...ahead, accounts: 2, seats: 1 }, NOW).body).toBe("FIX-4 waits until their weeks and months catch up to within 10 points.");
  });

  it("names the installation's own guard points in the fallback's body, for every pool (AFK-8998, AFK-10678)", () => {
    const one = { kind: "meter" as const, client: "Acme", ahead: 6, accounts: 1, points: 5, refs: ["FIX-4"], line: "Acme's subscription is 6 points ahead of its week; new starts wait" };
    expect(heldWords(one, NOW).body).toBe("FIX-4 waits until its week catches up to within 5 points.");
    expect(heldWords({ ...one, points: 1 }, NOW).body).toBe("FIX-4 waits until its week catches up to within 1 point.");
  });

  /*
   * The release before reads the meter flag as AFK-1946 left it: the Held
   * pill formats `ahead` and ignores `room`. A tab still on that bundle
   * renders the room rule's flag with the old words rather than throwing.
   */
  it("keeps the room rule's flag readable by the release before (AFK-8265)", () => {
    const flag = { kind: "meter" as const, client: "Acme", ahead: 2.4, room: true as const, accounts: 2, refs: ["FIX-4"], line: "Acme's subscriptions would run low; new starts wait" };
    // Typed by today's flag, so retyping `ahead` fails here as it would in that bundle.
    const before = (f: Extract<HeldFlag, { kind: "meter" }>) => `${f.client} ${meterPoints(f.ahead)} ahead of ${f.accounts > 1 ? "their weeks" : "its week"}`;
    expect(before(flag)).toBe("Acme 2.4 points ahead of their weeks");
  });

  /* AFK-4027: an incident the sweep passed over. */
  it("names a waiting incident, when it was marked and why it waits, and opens its Plan", () => {
    const flag = { kind: "incident" as const, ref: "AFK-1886", slug: "afk", markedAt: NOW.toISOString(), line: "all 6 of Dev Squad's cell's Do slots are in use" };
    expect(heldShort(flag)).toBe("Incident AFK-1886 waiting");
    expect(heldLabel([flag])).toBe("Incident AFK-1886 waiting");
    expect(heldLabel([flag, { ...flag, ref: "AFK-3971" }])).toBe("2 holding work back");
    expect(heldWords(flag, NOW)).toEqual({
      title: "AFK-1886 is an incident and hasn't started",
      body: "Marked at 12:00. Why it waits: all 6 of Dev Squad's cell's Do slots are in use.",
      links: [{ href: "/p/afk/plan", label: "Open the Plan" }],
    });
  });

  it("lists refs as a sentence", () => {
    expect(refList(["A-1"])).toBe("A-1");
    expect(refList(["A-1", "A-2", "A-3"])).toBe("A-1, A-2 and A-3");
    expect(refList(["A-1", "A-2", "A-3", "A-4", "A-5"])).toBe("A-1, A-2 and 3 more");
  });
});
