import { describe, expect, it } from "vitest";
import type { Account } from "./domain/clients";
import { holdSeat, kiroCatalogue, kiroCatalogueNote } from "./kiro-catalogue";
import { readKiroModels } from "./kiro-management";
import { heldSeatIds } from "./kiro-seat-held";
import { KIRO_STANDIN_KEY } from "./kiro-stub";
import { memoOf, rememberHandshake } from "./model-catalogue";

/* AFK-8555: the pickers' catalogue where a Kiro seat leads All clients' pool. */

const seat = (over: Partial<Account> = {}): Account => ({
  id: "kiro-catalogue",
  name: "Team seat",
  provider: "kiro",
  tokenPath: "/nonexistent",
  providerSettings: { region: "eu-central-1", creditPrice: 0.04 },
  modelMap: { default: "claude-sonnet-5.5" },
  isDefault: false,
  tokenRefusedAt: null,
  holder: null,
  budgets: { daily: null, weekly: null, monthly: null },
  providerStop: null,
  usageLimit: null,
  credentialUnreadable: null,
  toolsByCommand: false,
  createdAt: "2026-11-19T00:00:00.000Z",
  ...over,
});

describe("a Kiro seat's catalogue", () => {
  it("lists one row per Claude family the stand-in seat serves, in afk's names, each running the seat's newest, then Auto, and never its GPT model", async () => {
    const models = await readKiroModels(KIRO_STANDIN_KEY, "eu-central-1");
    const rows = kiroCatalogue(models);
    expect(rows.map((r) => r.value)).toEqual(["opus", "sonnet", "haiku", "auto"]);
    expect(rows.map((r) => r.displayName)).toEqual(["Opus", "Sonnet", "Haiku", "Auto"]);
    expect(rows[1]).toMatchObject({ resolvedModel: "claude-sonnet-5.5", description: "Runs claude-sonnet-5.5 on Kiro now" });
    expect(JSON.stringify(rows)).not.toMatch(/gpt/i);
  });

  /* AFK-9120: Kiro's Auto, which names no model behind it, and has no effort levels to offer. */
  it("offers Auto last, saying Kiro picks the model, with no effort and no model it resolves to, only where the seat lists it", () => {
    const rows = kiroCatalogue([{ id: "auto", efforts: [] }, { id: "claude-opus-5.5", efforts: ["high"] }]);
    expect(rows.map((r) => r.value)).toEqual(["opus", "auto"]);
    expect(rows[1]).toEqual({ value: "auto", displayName: "Auto", description: "Runs whichever model Kiro picks, and Kiro names none", supportsEffort: false });
    expect(kiroCatalogue([{ id: "claude-opus-5.5", efforts: [] }]).map((r) => r.value)).toEqual(["opus"]);
  });

  it("offers a row only the effort levels the seat lists for its model, and none where it lists none", () => {
    const rows = kiroCatalogue([
      { id: "claude-opus-5.5", efforts: ["low", "high", "max"] },
      { id: "claude-haiku-4.5", efforts: [] },
      { id: "claude-fable-5.1", efforts: ["none", "medium"] },
    ]);
    expect(rows.find((r) => r.value === "opus")).toMatchObject({ supportsEffort: true, supportedEffortLevels: ["low", "high", "max"] });
    expect(rows.find((r) => r.value === "haiku")).toMatchObject({ supportsEffort: false });
    expect(rows.find((r) => r.value === "haiku")?.supportedEffortLevels).toBeUndefined();
    // Kiro's own `none` isn't one of afk's levels.
    expect(rows.find((r) => r.value === "fable")?.supportedEffortLevels).toEqual(["medium"]);
  });

  it("holds what the seat answered as the account's memo and its IDs", () => {
    const account = seat({ id: "kiro-hold" });
    holdSeat(account, [{ id: "claude-opus-5.5", efforts: [] }, { id: "gpt-5.6-terra", efforts: [] }]);
    expect(memoOf(account.id)?.models.map((m) => m.value)).toEqual(["opus"]);
    expect(heldSeatIds(account.id)).toEqual(["claude-opus-5.5", "gpt-5.6-terra"]);
  });

  it("names the account and the family its default runs, and nothing on a Claude account", () => {
    expect(kiroCatalogueNote(seat())).toEqual({ account: "Team seat", defaultFamily: "Sonnet" });
    expect(kiroCatalogueNote(seat({ id: "kiro-bare", modelMap: {} }))).toEqual({ account: "Team seat", defaultFamily: null });
    expect(kiroCatalogueNote(seat({ provider: "subscription" }))).toBeNull();
  });
});

describe("a Kiro session's own handshake (AFK-8555)", () => {
  it("never overwrites the seat's rows with kiro-cli's own IDs, while a Claude session's still refreshes its memo", () => {
    const account = seat({ id: "kiro-handshake" });
    holdSeat(account, [{ id: "claude-opus-5.5", efforts: [] }]);
    const kiroCli = [{ value: "auto", displayName: "Auto", description: "" }, { value: "gpt-5.6-terra", displayName: "GPT", description: "" }];
    rememberHandshake(account, kiroCli);
    expect(memoOf(account.id)?.models.map((m) => m.value)).toEqual(["opus"]);
    const claude = seat({ id: "claude-handshake", provider: "subscription" });
    rememberHandshake(claude, [{ value: "opus", displayName: "Opus", description: "" }]);
    expect(memoOf(claude.id)?.models.map((m) => m.value)).toEqual(["opus"]);
  });
});
