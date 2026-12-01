import { describe, expect, it } from "vitest";
import { ROLE_JOBS, type RoleJob } from "./domain/jobs";
import { READINGS, ownersOf, registerOwner, tellOnce, type FindingOwner, type FindingTell, type ReadingName } from "./findings";
import { WAKE_HEARERS } from "./agent-prose.corpus";
import { productSurface } from "./harness-mcp";
import { PROBES, ROLE_SURFACE } from "./tools/whole-catalogue";
import { platformText } from "./platform-text";
import { openConnection, openStore } from "./store";
import { findingStatements } from "./store/findings";
import { TEST_DB } from "./store/test-store";

/**
 * Findings told once to their owner (AFK-2562): the owner of each register
 * row, the seats each reading's owners sit in, telling once, and each
 * reading's hold on its own table.
 */

const store = openStore(TEST_DB);
const H = 3_600_000;
const at = (hours: number) => new Date(Date.parse("2026-10-25T00:00:00.000Z") + hours * H).toISOString();

/** Every set of roles a product can have on, of those any row names. */
const NAMED: RoleJob[] = ["ux_manager", "tech_lead", "ops_manager"];
const subsets = NAMED.reduce<RoleJob[][]>((all, r) => [...all, ...all.map((s) => [...s, r])], [[]]);

describe("the register's owner", () => {
  it("walks down from the row's owner, skips a role that is off, and stops where the reading's seat ends", () => {
    expect(registerOwner("Q1", ["tech_lead", "ops_manager"])).toBe("tech_lead");
    expect(registerOwner("Q2", ["ops_manager"])).toBe("ops_manager");
    expect(registerOwner("Q3", [])).toBeNull();
    expect(registerOwner("Q5", ["tech_lead", "ops_manager"])).toBe("ops_manager");
    expect(registerOwner("Q5", ["tech_lead"])).toBeNull();
    expect(registerOwner("Q8", ["ux_manager", "tech_lead"])).toBe("ux_manager");
    expect(registerOwner("Q8", ["tech_lead", "ops_manager"])).toBe("tech_lead");
    expect(registerOwner("Q8", ["ops_manager"])).toBeNull();
    expect(registerOwner("landings", ["ops_manager", "ux_manager"])).toBe("ops_manager");
  });

  // Every role registerOwner can return for a reading hears its wake and is
  // served its read tool, on a product with exactly the roles on that chose it.
  const rows = (name: ReadingName): FindingOwner[] => {
    const owner = READINGS[name].owner;
    return owner === "per finding" ? ["Q1", "Q2", "Q5"] : [owner];
  };
  for (const name of Object.keys(READINGS) as ReadingName[]) {
    it(`gives ${name}'s findings only to a seat its wake reaches and its tool is served to`, async () => {
      const reading = READINGS[name];
      for (const row of rows(name)) {
        for (const rolesOn of subsets) {
          const role = registerOwner(row, rolesOn);
          if (!role) continue;
          const seat = ROLE_SURFACE[role];
          expect(WAKE_HEARERS[reading.wake]?.seats, `${name} ${row} → ${role}`).toContain(seat);
          const probe = PROBES.find((p) => p.surface === seat)!;
          const tools = await productSurface({ ...probe.seat, productId: "probe-product", rolesOn }, probe.channels);
          expect(tools.map((t) => t.name), `${name} ${row} → ${role} on [${rolesOn}]`).toContain(reading.tool);
        }
      }
      for (const row of rows(name)) for (const role of ownersOf(row)) expect(ROLE_JOBS).toContain(role);
    });
  }
});

describe("telling once", () => {
  it("claims in say, counts what it told, and puts the claim back where the words never arrive", async () => {
    const stamps = new Map<string, string | null>([["a", null], ["b", null]]);
    const o = {
      due: async () => [...stamps].filter(([, s]) => s === null).map(([k]) => k),
      claim: async (due: string[], _role: RoleJob, at: string) => due.filter((k) => stamps.get(k) === null && stamps.set(k, at)),
      unclaim: async (claimed: string[], _role: RoleJob, at: string) => {
        for (const k of claimed) if (stamps.get(k) === at) stamps.set(k, null);
      },
      words: (claimed: string[]) => ({ message: platformText(claimed.join()), event: { type: "route_conditions" as const, payload: { claimed } } }),
      reading: "route" as const,
    };
    const failing: FindingTell = async (_p, _j, say, untell) => {
      await say();
      await untell();
      return "woke";
    };
    expect(await tellOnce(failing, "p", "tech_lead", o)).toBe(0);
    expect([...stamps.values()]).toEqual([null, null]);
    const said: unknown[] = [];
    const told: FindingTell = async (_p, _j, say) => {
      const words = await say();
      if (words) said.push(words.event.payload);
      return words ? "told" : "dropped";
    };
    expect(await tellOnce(told, "p", "tech_lead", o)).toBe(2);
    expect(await tellOnce(told, "p", "tech_lead", o)).toBe(0);
    // The claim rides on the event beside the reading's own words (AFK-5305).
    expect(said).toEqual([{ claimed: ["a", "b"], told: { kind: "finding", reading: "route", role: "tech_lead", at: stamps.get("a") } }]);
  });
});

/**
 * Each reading's hold (Verification standard rule 2.17): a finding that
 * clears, or goes quiet, and comes back within its hold keeps its spell and
 * its stamp; one that comes back past it is new, untold.
 */
describe("each reading's hold", () => {
  it("states one for every reading", () => {
    expect(Object.fromEntries(Object.entries(READINGS).map(([n, r]) => [n, r.hold]))).toEqual({
      route: { after: "cleared", hours: 1 },
      board: { after: "cleared", hours: 168 },
      stall: { after: "quiet", hours: 2 },
      landing: { after: "cleared", hours: 24 },
      a11y: { after: "install" },
      browser: { after: "install" },
      wake: { after: "quiet", hours: 2 },
    });
  });

  it("route: back within an hour of its clear keeps its spell; back past it is told again", async () => {
    const f = { version: "hold-v", method: "GET", route: "/hold", kind: "target" as const, quality: "Q1", reading: { p95: 2000, beforeP95: null, beforeVersion: null, requests: 40, errors: 0, target: 1000 } };
    const mine = async () => (await store.openRouteFlags()).filter((g) => g.version === f.version);
    await store.noteRouteFlag(f, at(0));
    await store.claimRouteFlags([f], "tech_lead", at(0));
    await store.clearRouteFlags([f], at(1));
    await store.noteRouteFlag(f, at(1.5));
    expect(await mine()).toEqual([expect.objectContaining({ since: at(0), wokenAt: at(0) })]);
    await store.clearRouteFlags([f], at(2));
    await store.noteRouteFlag(f, at(3));
    expect(await mine()).toEqual([expect.objectContaining({ since: at(3), wokenAt: null })]);
  });

  it("board: back within a week of its clear keeps its spell; back past it is told again", async () => {
    const f = { count: "holdBoard", real: 5, held: 6 };
    const mine = async () => (await store.openBoardFlags()).filter((g) => g.count === f.count);
    await store.noteBoardFlag(f, at(0));
    await store.claimBoardFlags([f], "tech_lead", at(0));
    await store.clearBoardFlags([f], at(1));
    await store.noteBoardFlag(f, at(1 + 6 * 24));
    expect(await mine()).toEqual([expect.objectContaining({ since: at(0), wokenAt: at(0) })]);
    await store.clearBoardFlags([f], at(200));
    await store.noteBoardFlag(f, at(200 + 7 * 24));
    expect(await mine()).toEqual([expect.objectContaining({ since: at(368), wokenAt: null })]);
  });

  it("stall: back within two quiet hours keeps its spell; back past them is told again", async () => {
    const s = (hours: number) => ({ holder: "hold-clock", at: at(hours), ms: 6000, version: "v", role: "" });
    const mine = async () => (await store.untoldStallSpells()).filter((x) => x.holder === "hold-clock");
    await store.noteStallSpell(s(0));
    await store.claimStallSpells(["hold-clock"], "tech_lead", at(0));
    await store.noteStallSpell(s(1.5));
    expect(await mine()).toEqual([]);
    await store.noteStallSpell(s(4));
    expect(await mine()).toEqual([expect.objectContaining({ since: at(4), wokenAt: null })]);
  });

  it("landing: back within a day of its clear keeps its spell; back past it is told again", async () => {
    const product = await store.createProduct("Landing hold", { clientId: (await store.createClient("Landing hold client")).id });
    const f = { productId: product.id, repo: "app", measure: "landing" as const, check: "", basis: "week_before" as const, now: 9, than: 6 };
    const mine = async () => (await store.openLandingFlags()).filter((g) => g.productId === f.productId);
    await store.noteLandingFlags([f], at(0));
    await store.claimLandingFlags([f], "tech_lead", at(0));
    await store.clearLandingFlags([f], at(1));
    await store.noteLandingFlags([f], at(20));
    expect(await mine()).toEqual([expect.objectContaining({ since: at(0), wokenAt: at(0) })]);
    await store.clearLandingFlags([f], at(21));
    await store.noteLandingFlags([f], at(46));
    expect(await mine()).toEqual([expect.objectContaining({ since: at(46), wokenAt: null })]);
  });

  it("a11y: an install's check is told once, and the next install's is its own", async () => {
    const check = (version: string) => ({ version, checkedAt: at(0), outcome: "read", detail: null, findings: [], unsettled: [], undrawn: [], left: [], tries: 1 });
    await store.recordA11yCheck(check("hold-a"));
    expect(await store.claimA11yCheck("hold-a", "ux_manager", at(0))).toBe(true);
    expect(await store.claimA11yCheck("hold-a", "ux_manager", at(1))).toBe(false);
    await store.recordA11yCheck(check("hold-b"));
    expect(await store.claimA11yCheck("hold-b", "ux_manager", at(1))).toBe(true);
    await store.unclaimA11yCheck("hold-b", "ux_manager", at(1));
    expect(await store.a11yCheckOf("hold-b")).toMatchObject({ wokenAt: null });
    // A read in its legs keeps the places left for the next (AFK-2750).
    await store.recordA11yCheck({ ...check("hold-c"), outcome: "reading", left: [{ page: "/audit", width: 1280, tries: 1 }] });
    expect(await store.a11yCheckOf("hold-c")).toMatchObject({ outcome: "reading", left: [{ page: "/audit", width: 1280, tries: 1 }] });
  });
});

/**
 * Telling again (AFK-3287): only the landing-speed reading's table re-tells.
 * Its claim also takes a row told at or before a time and keeps the tell it
 * replaced; its unclaim puts that tell back. Every other reading's claim
 * takes only never-told rows, as before.
 */
describe("telling again", () => {
  const db = openConnection(TEST_DB).db;

  it("landing: claims a flag told at or before `again`, keeps the tell before, and an unclaim puts it back", async () => {
    const product = await store.createProduct("Landing retell", { clientId: (await store.createClient("Landing retell client")).id });
    const f = { productId: product.id, repo: "app", measure: "check" as const, check: "suite", basis: "target" as const, now: 7.4, than: 6 };
    const mine = async () => (await store.openLandingFlags()).find((g) => g.productId === f.productId)!;
    await store.noteLandingFlags([f], at(0));
    expect(await store.claimLandingFlags([f], "tech_lead", at(0))).toEqual([expect.objectContaining({ wokenAt: at(0), toldValue: 7.4, toldBeforeAt: null })]);
    // Without `again`, or with one before the tell, a told flag isn't claimed.
    expect(await store.claimLandingFlags([f], "tech_lead", at(25))).toEqual([]);
    expect(await store.claimLandingFlags([f], "tech_lead", at(25), at(-1))).toEqual([]);

    await store.noteLandingFlags([{ ...f, now: 7.9 }], at(25));
    const again = await store.claimLandingFlags([f], "tech_lead", at(25), at(1));
    expect(again).toEqual([expect.objectContaining({ wokenAt: at(25), toldValue: 7.9, toldBeforeAt: at(0), toldBeforeValue: 7.4 })]);
    // The words never arrived: back to the tell before, never to none.
    await store.unclaimLandingFlags([f], "tech_lead", at(25));
    expect(await mine()).toMatchObject({ wokenRole: "tech_lead", wokenAt: at(0), toldValue: 7.4 });
    // A first tell's unclaim still takes the stamp off.
    const g = { ...f, basis: "week_before" as const };
    await store.noteLandingFlags([g], at(26));
    await store.claimLandingFlags([g], "tech_lead", at(26), at(2));
    await store.unclaimLandingFlags([g], "tech_lead", at(26));
    expect((await store.openLandingFlags()).find((x) => x.productId === f.productId && x.basis === "week_before")).toMatchObject({ wokenAt: null, toldValue: null });
  });

  it("every other reading tells once: a told row isn't claimed again, and `again` is refused", async () => {
    const f = { count: "retellBoard", real: 5, held: 6 };
    await store.noteBoardFlag(f, at(0));
    await store.claimBoardFlags([f], "tech_lead", at(0));
    expect(await store.claimBoardFlags([f], "tech_lead", at(30))).toEqual([]);
    for (const reading of ["route", "board", "stall", "a11y"] as const) {
      await expect(findingStatements(db, reading).claim([{}], "tech_lead", at(30), at(29))).rejects.toThrow(/told once/);
    }
  });
});

/**
 * A claim put back by its stamp alone (AFK-5305): what a restart's boot
 * sweep reads off the event of a session that never reached its first turn,
 * which names no findings. Only that claim's rows move, and on a table that
 * keeps a product, only that product's.
 */
describe("putting a claim back by its stamp", () => {
  it("takes off only the rows stamped that role at that time", async () => {
    const a = { count: "stampA", real: 5, held: 6 };
    const b = { count: "stampB", real: 5, held: 6 };
    await store.noteBoardFlag(a, at(0));
    await store.noteBoardFlag(b, at(0));
    await store.claimBoardFlags([a], "tech_lead", at(1));
    await store.claimBoardFlags([b], "tech_lead", at(2));
    await store.unclaimFindingStamp("board", "tech_lead", at(1), "any product");
    await store.unclaimFindingStamp("board", "ops_manager", at(2), "any product");
    expect(await store.claimBoardFlags([a], "tech_lead", at(3))).toHaveLength(1);
    expect(await store.claimBoardFlags([b], "tech_lead", at(3))).toEqual([]);
  });

  it("counts only the rows still standing, and still takes the stamp off those that cleared (AFK-9605)", async () => {
    const gone = { count: "stampGone", real: 5, held: 6 };
    const stays = { count: "stampStays", real: 5, held: 6 };
    const also = { count: "stampAlso", real: 5, held: 6 };
    for (const f of [gone, stays, also]) await store.noteBoardFlag(f, at(0));
    // A claim whose every finding has cleared since: nothing standing went back.
    await store.claimBoardFlags([gone], "tech_lead", at(4));
    await store.clearBoardFlags([gone], at(5));
    expect(await store.unclaimFindingStamp("board", "tech_lead", at(4), "any product")).toBe(0);
    // Back within its hold, it keeps its spell, and is told, since its stamp went.
    await store.noteBoardFlag(gone, at(6));
    expect(await store.claimBoardFlags([gone], "tech_lead", at(7))).toHaveLength(1);
    // A claim with one of its two cleared counts the one still standing.
    await store.claimBoardFlags([stays, also], "tech_lead", at(8));
    await store.clearBoardFlags([also], at(9));
    expect(await store.unclaimFindingStamp("board", "tech_lead", at(8), "any product")).toBe(1);
  });

  it("landing: puts the tell before back, on that product's flags alone", async () => {
    const client = (await store.createClient("Stamp client")).id;
    const one = await store.createProduct("Stamp one", { clientId: client });
    const two = await store.createProduct("Stamp two", { clientId: client });
    const flag = (productId: string) => ({ productId, repo: "app", measure: "check" as const, check: "suite", basis: "target" as const, now: 7.4, than: 6 });
    const of = async (productId: string) => (await store.openLandingFlags()).find((g) => g.productId === productId)!;
    await store.noteLandingFlags([flag(one.id), flag(two.id)], at(0));
    await store.claimLandingFlags([flag(one.id)], "tech_lead", at(0));
    await store.claimLandingFlags([flag(one.id), flag(two.id)], "tech_lead", at(25), at(1));
    await store.unclaimFindingStamp("landing", "tech_lead", at(25), one.id);
    expect(await of(one.id)).toMatchObject({ wokenRole: "tech_lead", wokenAt: at(0) });
    expect(await of(two.id)).toMatchObject({ wokenRole: "tech_lead", wokenAt: at(25) });
  });
});
