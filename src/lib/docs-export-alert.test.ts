import { describe, expect, it } from "vitest";
import type { Landing } from "./domain/chrome-status";
import { docsExportReading } from "./docs-export-alert";
import { readDocsRefusal } from "./docs-export";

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

describe("a docs export's reading (AFK-1728)", () => {
  it("says nothing of a repo that has never exported", () => {
    expect(docsExportReading("app", null, null)).toBeNull();
  });

  it("reads bad while the lander remembers a refused export, with its findings and a runbook", () => {
    const refused = landing("failed", { error: "app is public, so …", public: { names: ["docs/store/adr/0061-x.md:12: another client's name"] } });
    const r = docsExportReading("app", refused, { hash: "hash", landing: null })!;
    expect(r).toMatchObject({ groupKey: "docs_export:app", bad: true, label: "app's docs/store export refused at 12:23 UTC" });
    expect(r.details).toMatchObject({ repo: "app", landing: "l1", findings: { names: ["docs/store/adr/0061-x.md:12: another client's name"] } });
    expect(r.details!.runbook).toMatch(/edit_doc/);
  });

  it("stays bad while the next export of a still-refused store waits its turn", () => {
    expect(docsExportReading("app", landing("queued"), { hash: "hash", landing: null })!.bad).toBe(true);
  });

  it("names the refusal's time and findings while a newer export waits, and since when it has waited (AFK-4469)", () => {
    const refused = { ...landing("failed", { error: "app is public, so …", public: { names: ["docs/store/a.md:3: another client's name"] } }), endedAt: "2026-11-02T15:03:20.000Z" };
    const queued = { ...landing("queued", null, "l2"), createdAt: "2026-11-02T19:18:19.000Z", endedAt: null };
    const r = docsExportReading("app", queued, { hash: "hash", landing: "l1" }, refused)!;
    expect(r).toMatchObject({ bad: true, label: "app's docs/store export refused at 15:03 UTC; a newer export has waited since 19:18 UTC" });
    expect(r.details).toMatchObject({ refusedAt: "2026-11-02T15:03:20.000Z", landing: "l1", error: "app is public, so …", findings: { names: ["docs/store/a.md:3: another client's name"] }, waiting: "l2", waitingSince: "2026-11-02T19:18:19.000Z" });
  });

  it("reads a refusal kept as {hash, landing}, and a bare hash an earlier lander kept", () => {
    expect(readDocsRefusal(JSON.stringify({ hash: "h", landing: "l1" }))).toEqual({ hash: "h", landing: "l1" });
    expect(readDocsRefusal(JSON.stringify({ hash: null, landing: "l1" }))).toEqual({ hash: null, landing: "l1" });
    expect(readDocsRefusal("3f2a")).toEqual({ hash: "3f2a", landing: null });
    expect(readDocsRefusal(null)).toBeNull();
  });

  it("reads good once an export lands, or the store is back in step and the refusal forgotten", () => {
    expect(docsExportReading("app", landing("landed"), { hash: "hash", landing: null })!.bad).toBe(false);
    expect(docsExportReading("app", landing("failed", { error: "x" }), null)!.bad).toBe(false);
  });
});
