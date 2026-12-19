import { describe, expect, it } from "vitest";
import type { Landing } from "./domain/chrome-status";
import { DOCS_EXPORT_GRACE_MS, docsExportReading } from "./docs-export-alert";
import { LANDER_SWEEP_MS, nextDocsRefusal, readDocsRefusal } from "./docs-export";

/** A docs export landing, as the lander records one. */
function landing(state: Landing["state"], result: Record<string, unknown> | null = null, id = "l1"): Landing {
  return {
    id,
    productId: "p",
    repoName: "app",
    sessionId: null,
    ref: "afk-docs",
    branch: "store",
    headSha: "abc",
    state,
    step: null,
    landedSha: null,
    movedFrom: null,
    verificationId: null,
    result,
    createdAt: "2026-10-20T12:20:00.000Z",
    askedAt: "2026-10-20T12:20:00.000Z",
    startedAt: "2026-10-20T12:21:00.000Z",
    endedAt: "2026-10-20T12:23:00.000Z",
  };
}

/** A time `ms` after `iso`. */
const after = (iso: string, ms: number) => new Date(Date.parse(iso) + ms);
/** Long after any refusal here, as AFK-1728's three days were. */
const DAYS_ON = new Date("2026-10-23T12:00:00.000Z");

describe("a docs export's reading (AFK-1728)", () => {
  it("says nothing of a repo that has never exported", () => {
    expect(docsExportReading("app", { newest: null, refused: null, refusedLanding: null }, DAYS_ON)).toBeNull();
  });

  it("reads bad while the lander remembers a refused export, with its findings and a runbook", () => {
    const refused = landing("failed", { error: "app is public, so …", public: { names: ["docs/store/adr/0061-x.md:12: another client's name"] } });
    const r = docsExportReading("app", { newest: refused, refused: { hash: "hash", landing: null, since: null }, refusedLanding: null }, DAYS_ON)!;
    expect(r).toMatchObject({ groupKey: "docs_export:app", bad: true, label: "app's docs/store export refused at 12:23 UTC" });
    expect(r.details).toMatchObject({ repo: "app", landing: "l1", findings: { names: ["docs/store/adr/0061-x.md:12: another client's name"] } });
    expect(r.details!.runbook).toMatch(/edit_doc/);
  });

  it("stays bad while the next export of a still-refused store waits its turn", () => {
    expect(docsExportReading("app", { newest: landing("queued"), refused: { hash: "hash", landing: null, since: null }, refusedLanding: null }, DAYS_ON)!.bad).toBe(true);
  });

  it("names the refusal's time and findings while a newer export waits, and since when it has waited (AFK-4469)", () => {
    const refused = { ...landing("failed", { error: "app is public, so …", public: { names: ["docs/store/a.md:3: another client's name"] } }), endedAt: "2026-11-02T15:03:20.000Z" };
    const queued = { ...landing("queued", null, "l2"), createdAt: "2026-11-02T19:18:19.000Z", endedAt: null };
    const r = docsExportReading("app", { newest: queued, refused: { hash: "hash", landing: "l1", since: refused.endedAt }, refusedLanding: refused }, after(queued.createdAt, 1))!;
    expect(r).toMatchObject({ bad: true, label: "app's docs/store export refused at 15:03 UTC; a newer export has waited since 19:18 UTC" });
    expect(r.details).toMatchObject({ refusedAt: "2026-11-02T15:03:20.000Z", landing: "l1", error: "app is public, so …", findings: { names: ["docs/store/a.md:3: another client's name"] }, waiting: "l2", waitingSince: "2026-11-02T19:18:19.000Z" });
  });

  it("reads a refusal kept as {hash, landing}, and a bare hash an earlier lander kept", () => {
    expect(readDocsRefusal(JSON.stringify({ hash: "h", landing: "l1" }))).toEqual({ hash: "h", landing: "l1", since: null });
    expect(readDocsRefusal(JSON.stringify({ hash: null, landing: "l1" }))).toEqual({ hash: null, landing: "l1", since: null });
    expect(readDocsRefusal("3f2a")).toEqual({ hash: "3f2a", landing: null, since: null });
    expect(readDocsRefusal(JSON.stringify({ hash: "h", landing: "l1", since: "2026-11-23T05:14:59.000Z" }))).toEqual({ hash: "h", landing: "l1", since: "2026-11-23T05:14:59.000Z" });
    expect(readDocsRefusal(null)).toBeNull();
  });

  it("reads good once an export lands, or the store is back in step and the refusal forgotten", () => {
    expect(docsExportReading("app", { newest: landing("landed"), refused: { hash: "hash", landing: null, since: null }, refusedLanding: null }, DAYS_ON)!.bad).toBe(false);
    expect(docsExportReading("app", { newest: landing("failed", { error: "x" }), refused: null, refusedLanding: null }, DAYS_ON)!.bad).toBe(false);
  });
});

describe("a refusal the next export may clear (AFK-9408)", () => {
  // 23 Nov 2026's shape: refused at 05:14:59, read at 05:19:47 and 05:24:47, cleared at 05:25:19.
  const refused = { ...landing("failed", { error: "app is public, so …" }), endedAt: "2026-11-23T05:14:59.000Z" };
  const kept = { hash: "hash", landing: "l1", since: refused.endedAt };

  it("outlasts the sweep that tries the next export", () => {
    expect(DOCS_EXPORT_GRACE_MS).toBeGreaterThan(LANDER_SWEEP_MS);
  });

  it("reads good inside its grace, saying when it was refused and that the next export is due", () => {
    for (const at of ["2026-11-23T05:19:47.000Z", "2026-11-23T05:24:47.000Z"]) {
      const r = docsExportReading("app", { newest: refused, refused: kept, refusedLanding: refused }, new Date(at))!;
      expect(r).toMatchObject({ groupKey: "docs_export:app", bad: false, label: "app's docs/store export refused at 05:14 UTC; the next export is due" });
      expect(r.label).not.toMatch(/isn't refused/);
    }
  });

  it("reads bad once its grace has passed with no export landed", () => {
    expect(docsExportReading("app", { newest: refused, refused: kept, refusedLanding: refused }, after(refused.endedAt, DOCS_EXPORT_GRACE_MS - 1))!.bad).toBe(false);
    const r = docsExportReading("app", { newest: refused, refused: kept, refusedLanding: refused }, after(refused.endedAt, DOCS_EXPORT_GRACE_MS))!;
    expect(r).toMatchObject({ bad: true, label: "app's docs/store export refused at 05:14 UTC" });
    expect(r.details).toMatchObject({ refusedAt: refused.endedAt, refusedSince: refused.endedAt });
  });

  it("reads bad past the grace while the next export waits its turn, as before", () => {
    const queued = { ...landing("queued", null, "l2"), createdAt: "2026-11-23T05:24:44.000Z", endedAt: null };
    expect(docsExportReading("app", { newest: queued, refused: kept, refusedLanding: refused }, after(refused.endedAt, 1))!.bad).toBe(false);
    expect(docsExportReading("app", { newest: queued, refused: kept, refusedLanding: refused }, after(refused.endedAt, DOCS_EXPORT_GRACE_MS))!).toMatchObject({ bad: true, details: { waiting: "l2" } });
  });

  it("times a run of refusals from its first, so a store refused at every sweep still reads bad", () => {
    const second = { ...landing("failed", { error: "x" }, "l3"), endedAt: "2026-11-23T05:25:19.000Z" };
    const run = nextDocsRefusal(kept, "hash2", "l3", second.endedAt);
    expect(run).toEqual({ hash: "hash2", landing: "l3", since: refused.endedAt });
    const r = docsExportReading("app", { newest: second, refused: run, refusedLanding: second }, after(second.endedAt, LANDER_SWEEP_MS))!;
    expect(r).toMatchObject({ bad: true, label: "app's docs/store export refused at 05:25 UTC", details: { refusedSince: refused.endedAt } });
  });

  it("starts a run afresh where the setting holds none, as after a landing", () => {
    expect(nextDocsRefusal(null, "hash", "l1", refused.endedAt)).toEqual({ hash: "hash", landing: "l1", since: refused.endedAt });
  });

  it("times a refusal kept before AFK-9408, with no start, from its own end", () => {
    const old = { hash: "hash", landing: "l1", since: null };
    expect(docsExportReading("app", { newest: refused, refused: old, refusedLanding: refused }, after(refused.endedAt, 1))!.bad).toBe(false);
    expect(docsExportReading("app", { newest: refused, refused: old, refusedLanding: refused }, after(refused.endedAt, DOCS_EXPORT_GRACE_MS))!.bad).toBe(true);
    expect(nextDocsRefusal(old, "hash", "l2", "2026-11-23T05:25:19.000Z").since).toBe("2026-11-23T05:25:19.000Z");
  });

  it("still reads bad days into AFK-1728's case, every export refused", () => {
    expect(docsExportReading("app", { newest: refused, refused: { ...kept, since: "2026-10-20T12:23:00.000Z" }, refusedLanding: refused }, DAYS_ON)!.bad).toBe(true);
  });
});
