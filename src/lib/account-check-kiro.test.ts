import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { KIRO_STANDIN_KEY } from "./kiro-stub";

const { createAccount, getAccount } = await import("./store/bound/accounts");
const { checkAccount } = await import("./account-check");

/* AFK-6878: Check on a stored Kiro account suggests the seat's newest of each
   family for an alias its map leaves out, while its rows still read the map
   that is stored; and lists the classifiers' rows, since afk's own calls
   run on a Kiro account too (AFK-7009). */
describe("Check on a stored Kiro account", () => {
  it("suggests what an unmapped alias would run as, reads the stored map, and lists the classifiers' rows", async () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "afk-kiro-check-")), "secret.json");
    writeFileSync(file, JSON.stringify({ apiKey: KIRO_STANDIN_KEY }), { mode: 0o600 });
    const account = await createAccount(`Kiro ${Math.random().toString(36).slice(2)}`, file, {
      provider: "kiro",
      providerSettings: { region: "eu-central-1", creditPrice: 0.04 },
      modelMap: { "claude-fable-5-1": "claude-opus-5.5" },
    });
    const report = await checkAccount(account);
    expect(report.signedIn).toBe(true);
    // Sonnet for todo kinds, Haiku for rest verdicts and question routing (AFK-7009).
    expect(report.rows.find((r) => r.model === "sonnet")?.usedBy).toContain("todo kinds");
    expect(report.rows.find((r) => r.model === "haiku")?.usedBy).toEqual(expect.arrayContaining(["rest verdicts", "question routing"]));
    // The suite's jobs run on `default` and Fable: the map's Fable row is served, and `default`, which it leaves
    // out, is suggested as the seat's newest Sonnet while its row still reads unmapped, as the classifiers' aliases are.
    expect(report.rows.map((r) => r.model).sort()).toEqual(["claude-fable-5-1", "default", "haiku", "sonnet"]);
    expect(report.rows.find((r) => r.model === "claude-fable-5-1")).toMatchObject({ mapped: "claude-opus-5.5", served: true });
    expect(report.suggested).toEqual({ default: "claude-sonnet-5.5", sonnet: "claude-sonnet-5.5", haiku: "claude-haiku-5.5" });
    expect(report.rows.find((r) => r.model === "default")).toMatchObject({ mapped: null });
    // It still starts, on the seat's newest of its family (AFK-8555), and the problem says so.
    const defaultJobs = report.rows.find((r) => r.model === "default")!.usedBy;
    expect(report.problems).toContain(`default isn't in the map, so ${defaultJobs.join(", ")} ${defaultJobs.length === 1 ? "runs" : "run"} the seat's newest Sonnet (claude-sonnet-5.5) until you save one.`);
    expect(report.problems.join(" ")).not.toMatch(/isn't mapped/);
  });
});

/* AFK-7346: Check on a stored Kiro account moves each alias a person didn't
   pin up to the seat's newest of its family, and answers with the map as stored. */
describe("Check moving a stored Kiro account's aliases", () => {
  it("moves an older unpinned alias, leaves a pinned one and an ID's entry, and answers with the stored map and the move", async () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "afk-kiro-check-")), "secret.json");
    writeFileSync(file, JSON.stringify({ apiKey: KIRO_STANDIN_KEY }), { mode: 0o600 });
    const pin = { by: "Laurence Hartgill", at: "2026-11-16T09:00:00.000Z" };
    const account = await createAccount(`Kiro ${Math.random().toString(36).slice(2)}`, file, {
      provider: "kiro",
      providerSettings: { region: "eu-central-1", creditPrice: 0.04, pinned: { default: pin } },
      // The stand-in seat serves Sonnet 4.5 and 5.5, Haiku 5.5 and Opus 5.5.
      modelMap: { sonnet: "claude-sonnet-4.5", default: "claude-sonnet-4.5", "claude-fable-5-1": "claude-opus-5.5" },
    });
    const report = await checkAccount(account);
    expect(report.rows.find((r) => r.model === "sonnet")).toMatchObject({ mapped: "claude-sonnet-5.5", served: true });
    expect(report.rows.find((r) => r.model === "default")).toMatchObject({ mapped: "claude-sonnet-4.5", served: true });
    expect(report.stored?.modelMap).toEqual({ sonnet: "claude-sonnet-5.5", default: "claude-sonnet-4.5", "claude-fable-5-1": "claude-opus-5.5" });
    expect(report.stored?.pinned).toEqual({ default: pin });
    expect(report.stored?.moved).toEqual({ sonnet: { from: "claude-sonnet-4.5", at: expect.any(String) } });
    const stored = (await getAccount(account.id))!;
    expect(stored.modelMap.sonnet).toBe("claude-sonnet-5.5");
    expect(stored.providerSettings).toMatchObject({ region: "eu-central-1", creditPrice: 0.04, pinned: { default: pin } });
    // A second Check finds nothing older, and moves nothing again.
    expect((await checkAccount(stored)).stored?.moved).toEqual(report.stored?.moved);
  });
});

/* AFK-8555: where the seat serves no model of an alias's family, the alias still won't start, and Check says so. */
describe("Check on an alias whose family the seat doesn't serve", () => {
  it("keeps the warning that its jobs won't start", async () => {
    const { checkProblems } = await import("./account-check");
    const { holdSeatIds } = await import("./kiro-seat-held");
    const account = { id: "kiro-no-fable", name: "Seat", provider: "kiro", modelMap: {}, providerSettings: {} } as unknown as Parameters<typeof checkProblems>[0];
    holdSeatIds(account.id, ["claude-opus-5.5"]);
    const rows = [
      { model: "fable", usedBy: ["Explore"], mapped: null, served: null, autoMode: null },
      { model: "opus", usedBy: ["Do"], mapped: null, served: null, autoMode: null },
    ];
    expect(checkProblems(account, rows, true)).toEqual([
      "fable isn't mapped, so Explore won't start on Seat.",
      "opus isn't in the map, so Do runs the seat's newest Opus (claude-opus-5.5) until you save one.",
    ]);
  });

  /* AFK-9120: a dial on Auto starts only on a Kiro account, and Check names the row elsewhere. */
  it("names a row on Auto that won't start on any account but a Kiro one, and none on a Kiro seat", async () => {
    const { checkProblems } = await import("./account-check");
    const rows = [{ model: "auto", usedBy: ["Do"], mapped: null, served: null, autoMode: null }];
    const subscription = { id: "sub-auto", name: "Team", provider: "subscription", modelMap: {}, providerSettings: {} } as unknown as Parameters<typeof checkProblems>[0];
    expect(checkProblems(subscription, rows, true)).toEqual(["Auto is Kiro's, so Do won't start on Team."]);
    const seat = { id: "kiro-auto", name: "Seat", provider: "kiro", modelMap: {}, providerSettings: {} } as unknown as Parameters<typeof checkProblems>[0];
    expect(checkProblems(seat, [{ ...rows[0], mapped: "auto", served: true }], true)).toEqual([]);
  });

  /* AFK-8599: the verb follows how many jobs the alias runs. */
  it("says run where several jobs use the alias", async () => {
    const { checkProblems } = await import("./account-check");
    const { holdSeatIds } = await import("./kiro-seat-held");
    const account = { id: "kiro-two-jobs", name: "Seat", provider: "kiro", modelMap: {}, providerSettings: {} } as unknown as Parameters<typeof checkProblems>[0];
    holdSeatIds(account.id, ["claude-opus-5.5"]);
    const rows = [{ model: "opus", usedBy: ["Do", "Verify"], mapped: null, served: null, autoMode: null }];
    expect(checkProblems(account, rows, true)).toEqual([
      "opus isn't in the map, so Do, Verify run the seat's newest Opus (claude-opus-5.5) until you save one.",
    ]);
  });
});

/* AFK-9120: Check on a stored Kiro account reads a dial on Auto as served by the seat. */
describe("Check on a Kiro account with a dial on Auto", () => {
  it("reads the row as mapped to Kiro's auto and served, with no problem", async () => {
    const { setStoredModel } = await import("./model-dials");
    const file = path.join(mkdtempSync(path.join(tmpdir(), "afk-kiro-auto-")), "secret.json");
    writeFileSync(file, JSON.stringify({ apiKey: KIRO_STANDIN_KEY }), { mode: 0o600 });
    const account = await createAccount(`Kiro ${Math.random().toString(36).slice(2)}`, file, {
      provider: "kiro",
      providerSettings: { region: "eu-central-1", creditPrice: 0.04 },
      modelMap: { default: "claude-sonnet-5.5" },
    });
    await setStoredModel("do", "auto");
    try {
      const report = await checkAccount(account);
      expect(report.rows.find((r) => r.model === "auto")).toMatchObject({ mapped: "auto", served: true });
      expect(report.problems.join(" ")).not.toMatch(/auto/i);
    } finally {
      await setStoredModel("do", null);
    }
  });
});
