import { describe, expect, it } from "vitest";
import { checkAccount, checkProblems, checkRows } from "./account-check";
import type { Account } from "./domain/clients";

/* AFK-839: Check's report, from what the account maps and what its catalogue says. */
const account = (extra: Partial<Account>): Account => ({
  id: "a",
  name: "Northwind",
  provider: "anthropic",
  tokenPath: "/x",
  providerSettings: {},
  modelMap: {},
  isDefault: false,
  tokenRefusedAt: null,
  holder: null,
  budgets: { daily: null, weekly: null, monthly: null },
  providerStop: null,
  usageLimit: null,
  credentialUnreadable: null,
  toolsByCommand: false,
  createdAt: "2026-10-14T00:00:00.000Z",
  ...extra,
});

const models = [
  { model: "claude-opus-5-5", usedBy: ["Do", "Explore"] },
  { model: "claude-fable-5-1", usedBy: ["Product manager"] },
  { model: "haiku", usedBy: ["rest verdicts"] },
];

describe("Check's rows", () => {
  it("runs an API key's models as themselves, served and with auto mode as its catalogue says", () => {
    const rows = checkRows(account({}), models, [
      { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus", description: "", supportsAutoMode: true },
      { value: "haiku", resolvedModel: "claude-haiku-5-5", displayName: "Haiku", description: "", supportsAutoMode: true },
    ]);
    expect(rows).toEqual([
      { model: "claude-opus-5-5", usedBy: ["Do", "Explore"], mapped: "claude-opus-5-5", served: true, autoMode: true },
      { model: "claude-fable-5-1", usedBy: ["Product manager"], mapped: "claude-fable-5-1", served: false, autoMode: null },
      { model: "haiku", usedBy: ["rest verdicts"], mapped: "haiku", served: true, autoMode: true },
    ]);
    expect(checkProblems(account({}), rows)).toEqual([
      "Northwind isn't served claude-fable-5-1, so Product manager won't start.",
    ]);
  });

  it("calls out a Bedrock model the map leaves out, and one without auto mode", () => {
    const bedrock = account({
      name: "Northwind Bedrock",
      provider: "bedrock",
      modelMap: { "claude-opus-5-5": "eu.opus", "claude-haiku-4-5": "eu.haiku45" },
    });
    const rows = checkRows(bedrock, models, [
      { value: "eu.opus", displayName: "Opus", description: "", supportsAutoMode: false },
      { value: "haiku", resolvedModel: "eu.haiku45", displayName: "Haiku", description: "", supportsAutoMode: false },
    ]);
    expect(rows.map((r) => [r.model, r.mapped, r.served, r.autoMode])).toEqual([
      ["claude-opus-5-5", "eu.opus", true, false],
      ["claude-fable-5-1", null, null, null],
      ["haiku", "eu.haiku45", true, false],
    ]);
    // The classifiers run without auto mode of their own, so only the jobs' rows are called out for it.
    expect(checkProblems(bedrock, rows)).toEqual([
      "eu.opus has no auto mode here, so Do, Explore would stop at their first turn.",
      "claude-fable-5-1 isn't mapped, so Product manager won't start on Northwind Bedrock.",
    ]);
    // In a cell every session runs in full bypass, so a model without auto mode stops nobody (AFK-1008).
    expect(checkProblems(bedrock, rows, true)).toEqual([
      "claude-fable-5-1 isn't mapped, so Product manager won't start on Northwind Bedrock.",
    ]);
  });

  it("reads the roles' tagged model as mapped from its bare entry (AFK-2987)", () => {
    const bedrock = account({ name: "Northwind Bedrock", provider: "bedrock", modelMap: { "claude-fable-5-1": "eu.anthropic.claude-fable-5-1-v1:0" } });
    const rows = checkRows(bedrock, [{ model: "claude-fable-5-1[1m]", usedBy: ["Product manager"] }], [
      { value: "eu.anthropic.claude-fable-5-1-v1:0", displayName: "Fable", description: "", supportsAutoMode: true },
    ]);
    expect(rows).toEqual([
      { model: "claude-fable-5-1[1m]", usedBy: ["Product manager"], mapped: "eu.anthropic.claude-fable-5-1-v1:0[1m]", served: true, autoMode: true },
    ]);
    expect(checkProblems(bedrock, rows)).toEqual([]);
  });
});

describe("Check's catalogue match", () => {
  it("finds a model however the account's catalogue names it, and runs a job with no model as the CLI's default", () => {
    const rows = checkRows(
      account({}),
      [
        { model: "fable", usedBy: ["Product manager"] },
        { model: "default", usedBy: ["Do"] },
      ],
      [
        { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default", description: "", supportsAutoMode: true },
        { value: "claude-fable-5-1[1m]", resolvedModel: "claude-fable-5-1", displayName: "Fable", description: "", supportsAutoMode: true },
      ],
    );
    expect(rows.map((r) => [r.model, r.served, r.autoMode])).toEqual([
      ["fable", true, true],
      ["default", true, true],
    ]);
  });
});

/* AFK-4711: a fixture's scripted account holds its Check where the server is told to, so a drive sees it checking. */
describe("A scripted account's Check", () => {
  it("answers at once, or holds as long as AFK_SCRIPTED_CHECK_HOLD_MS says", async () => {
    const scripted = account({ provider: "scripted" });
    const was = process.env.AFK_SCRIPTED_CHECK_HOLD_MS;
    try {
      delete process.env.AFK_SCRIPTED_CHECK_HOLD_MS;
      let started = Date.now();
      expect((await checkAccount(scripted)).error).toBe("A scripted account calls no model, so there is nothing to check.");
      expect(Date.now() - started).toBeLessThan(100);
      process.env.AFK_SCRIPTED_CHECK_HOLD_MS = "150";
      started = Date.now();
      await checkAccount(scripted);
      expect(Date.now() - started).toBeGreaterThanOrEqual(140);
    } finally {
      if (was === undefined) delete process.env.AFK_SCRIPTED_CHECK_HOLD_MS;
      else process.env.AFK_SCRIPTED_CHECK_HOLD_MS = was;
    }
  });
});
