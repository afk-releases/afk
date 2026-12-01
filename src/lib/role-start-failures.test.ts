import { parse } from "yaml";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  cutStartError,
  resetRoleStartsForTests,
  restoreRoleStarts,
  roleStartAlertsUp,
  roleStartBackAt,
  roleStartFailed,
  roleStartFixed,
  roleStartForgotten,
  roleStartHeldWhy,
  roleStarts,
  roleStartsKept,
  roleStartsToKeep,
  roleStartUp,
  theRole,
} from "./role-start-failures";

/** AFK-12149: a product role's failed starts, counted for the backoff and the alert. */

const P = "product-1";
const T0 = Date.parse("2026-11-29T17:52:00Z");
const fail = (at: number, boardTold = false, credentials: string | null = "c1@t1") =>
  roleStartFailed(P, "ops_manager", { why: "it broke", sessionRef: "AFK-1", credentials, boardTold }, at);

beforeEach(() => resetRoleStartsForTests());

describe("the backoff", () => {
  it("holds the role a minute after its first failure, doubling, to an hour", () => {
    let at = T0;
    const gaps: number[] = [];
    for (let i = 0; i < 8; i++) {
      fail(at);
      const back = roleStartBackAt(roleStarts(P, "ops_manager")!, at)!;
      gaps.push((back - at) / 60_000);
      at = back;
    }
    expect(gaps).toEqual([1, 2, 4, 8, 16, 32, 60, 60]);
    expect(roleStartBackAt(roleStarts(P, "ops_manager")!, at - 1)).toBe(at);
    expect(roleStartBackAt(roleStarts(P, "ops_manager")!, at)).toBeNull();
  });

  it("lets about nine starts through over AFK-12132's run, 17:52 to 21:17 UTC, against its 231", () => {
    const end = Date.parse("2026-11-29T21:17:00Z");
    // Every wake tries as soon as it may, as the clocks and sweeps did each minute.
    let at = T0;
    let starts = 0;
    while (at <= end) {
      starts++;
      fail(at);
      at = roleStartBackAt(roleStarts(P, "ops_manager")!, at)!;
    }
    expect(starts).toBe(9);
  });

  it("says what holds it: the role, the failures in a row and the next try, never a pool's words", () => {
    expect(roleStartHeldWhy("ops_manager", 3, Date.parse("2026-11-29T18:33:00Z"))).toBe(
      "the ops manager failed its last 3 starts before the first turn, so it is not started again before 18:33 UTC",
    );
    expect(roleStartHeldWhy("ux_manager", 1, T0)).toBe("the UX manager failed its last start before the first turn, so it is not started again before 17:52 UTC");
    expect(theRole("tech_lead")).toBe("the tech lead");
  });

  it("goes with a start that reaches its first turn, and with a person's fix, which leaves a standing alert up", () => {
    fail(T0);
    expect(roleStartUp(P, "ops_manager")?.failures).toBe(1);
    expect(roleStarts(P, "ops_manager")).toBeNull();

    for (let i = 0; i < 3; i++) fail(T0 + i);
    roleStartFixed(P, "ops_manager");
    const r = roleStarts(P, "ops_manager")!;
    expect(roleStartBackAt(r, T0 + 3)).toBeNull();
    expect(r.alertSince).toBe(T0 + 2);
    // A later failure gives the alert its why, and starts the backoff over.
    roleStartFailed(P, "ops_manager", { why: "it broke again", sessionRef: "AFK-9", credentials: null, boardTold: false }, T0 + 10);
    expect(roleStarts(P, "ops_manager")).toMatchObject({ failures: 1, why: "it broke again", sessionRef: "AFK-9", alertSince: T0 + 2 });
  });
});

describe("the alert", () => {
  it("goes up once, at the third failure in a row", () => {
    expect([fail(T0), fail(T0 + 1), fail(T0 + 2), fail(T0 + 3), fail(T0 + 4)]).toEqual([false, false, true, false, false]);
    expect(roleStartAlertsUp().map((r) => [r.job, r.alertSince])).toEqual([["ops_manager", T0 + 2]]);
  });

  it("counts no failure while the board's own alert stood, though the backoff does", () => {
    expect([fail(T0, true), fail(T0 + 1, true), fail(T0 + 2, true), fail(T0 + 3, true)]).toEqual([false, false, false, false]);
    expect(roleStarts(P, "ops_manager")).toMatchObject({ failures: 4, told: 0, alertSince: null });
    // The cell's alert lifts: the role's own failures count from there.
    expect([fail(T0 + 4), fail(T0 + 5), fail(T0 + 6)]).toEqual([false, false, true]);
  });

  it("goes down when a start comes up, or the role is switched off", () => {
    for (let i = 0; i < 3; i++) fail(T0 + i);
    expect(roleStartForgotten(P, "ops_manager")?.alertSince).toBe(T0 + 2);
    expect(roleStartAlertsUp()).toEqual([]);
  });
});

describe("the error the alert says", () => {
  it("is cut before the YAML parser quotes a one-line kubeconfig", () => {
    const flat = "apiVersion: v1 kind: Config clusters: - name: fixture cluster: server: https://fixture.example users: - name: fixture user: token: fixture-token";
    let thrown = "";
    try {
      parse(flat);
    } catch (e) {
      thrown = (e as Error).message;
    }
    expect(thrown).toContain("apiVersion: v1 kind: Config");
    expect(cutStartError(thrown)).toBe("Nested mappings are not allowed in compact mappings at line 1, column 13");
    // As a session's error event held it, on one line.
    expect(cutStartError(thrown.replace(/\n+/g, " "))).toBe("Nested mappings are not allowed in compact mappings at line 1, column 13");
  });

  it("is cut before content an error quotes after ': ', and kept whole where it quotes none", () => {
    expect(cutStartError("Unexpected token in KUBECONFIG: users:\n  - token: fixture-token")).toBe("Unexpected token in KUBECONFIG");
    expect(cutStartError("\nthe runner said hello but the session ended")).toBe("the runner said hello but the session ended");
    expect(cutStartError("")).toBe("it failed before its first turn");
    expect(cutStartError("x".repeat(400))).toHaveLength(158);
  });
});

describe("one count on globalThis, kept by the leader", () => {
  it("is the same count in a second copy of the module, as another bundle loads it (rule 2.15)", async () => {
    fail(T0);
    vi.resetModules();
    const other = await import("./role-start-failures");
    expect(other.roleStarts(P, "ops_manager")?.failures).toBe(1);
    other.roleStartFailed(P, "ops_manager", { why: "again", sessionRef: null, credentials: null, boardTold: false }, T0 + 60_000);
    expect(roleStarts(P, "ops_manager")?.failures).toBe(2);
  });

  it("is taken up after a restart, under what this server counted since", () => {
    for (let i = 0; i < 3; i++) fail(T0 + i);
    const value = roleStartsToKeep()!;
    roleStartsKept(value);
    expect(roleStartsToKeep()).toBeNull();

    resetRoleStartsForTests();
    roleStartFailed("product-2", "tech_lead", { why: "here", sessionRef: null, credentials: null, boardTold: false }, T0 + 5);
    restoreRoleStarts(value);
    expect(roleStarts(P, "ops_manager")).toMatchObject({ failures: 3, alertSince: T0 + 2 });
    expect(roleStarts("product-2", "tech_lead")?.failures).toBe(1);
    // What this server added since differs from what was kept, so the clock writes it.
    expect(roleStartsToKeep()).not.toBeNull();
  });

  it("starts afresh from a kept value it can't read", () => {
    restoreRoleStarts("{not json");
    expect(roleStartAlertsUp()).toEqual([]);
  });
});
