import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { accountLaunch, mapModel, providerModelId } from "./account-token";
import type { Account } from "./domain/clients";
import { aliasFamilyWords, aliasMoves, kiroAliasId, kiroModelId } from "./kiro-models";
import { holdSeatIds } from "./kiro-seat-held";

/* AFK-6738: how afk's model IDs reach a Kiro seat, and that nothing launches Claude Code on one. */

const kiro = (modelMap: Record<string, string>): Account => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "afk-kiro-")), "secret.json");
  writeFileSync(file, JSON.stringify({ apiKey: "ksk_fixture" }), { mode: 0o600 });
  return {
    id: "kiro-1",
    name: "Seat",
    provider: "kiro",
    tokenPath: file,
    providerSettings: { region: "eu-central-1", creditPrice: 0.04 },
    modelMap,
    isDefault: false,
    tokenRefusedAt: null,
    holder: null,
    budgets: { daily: null, weekly: null, monthly: null },
    providerStop: null,
    usageLimit: null,
    credentialUnreadable: null,
    toolsByCommand: false,
    createdAt: "2026-11-11T00:00:00.000Z",
  };
};

describe("Kiro's naming of afk's models", () => {
  it("writes the version with a dot, drops a date, keeps a context-window tag, and has nothing for an alias", () => {
    expect(kiroModelId("claude-opus-5-5")).toBe("claude-opus-5.5");
    expect(kiroModelId("claude-sonnet-4-6")).toBe("claude-sonnet-4.6");
    expect(kiroModelId("claude-haiku-4-5-20251001")).toBe("claude-haiku-4.5");
    expect(kiroModelId("claude-opus-5")).toBe("claude-opus-5");
    expect(kiroModelId("claude-fable-5-1[1m]")).toBe("claude-fable-5.1[1m]");
    expect(kiroModelId("sonnet")).toBeNull();
    expect(kiroModelId("default")).toBeNull();
  });

  it("runs an alias as the seat's newest of its family, `default` as its newest Sonnet", () => {
    const seat = ["claude-sonnet-4.5", "claude-sonnet-5.5", "claude-sonnet-5", "claude-opus-4.8", "claude-haiku-5.5"];
    expect(kiroAliasId("sonnet", seat)).toBe("claude-sonnet-5.5");
    expect(kiroAliasId("default", seat)).toBe("claude-sonnet-5.5");
    expect(kiroAliasId("opus", seat)).toBe("claude-opus-4.8");
    expect(kiroAliasId("fable", seat)).toBeNull();
    expect(kiroAliasId("claude-opus-5-5", seat)).toBeNull();
  });
});

/* AFK-7346: an alias follows the seat's newest of its family, as it does on a Claude subscription. */
describe("an alias moved up to the seat's newest", () => {
  const seat = ["claude-sonnet-4.5", "claude-sonnet-5.5", "claude-opus-5.5", "claude-haiku-5.5", "claude-haiku-4.5"];

  it("moves an older alias entry, `default` with Sonnet, and keeps a context-window tag on", () => {
    const map = { sonnet: "claude-sonnet-4.5", default: "claude-sonnet-4.5", haiku: "claude-haiku-4.5", opus: "claude-opus-4.8[1m]" };
    expect(aliasMoves(map, seat)).toEqual([
      { model: "sonnet", from: "claude-sonnet-4.5", to: "claude-sonnet-5.5" },
      { model: "default", from: "claude-sonnet-4.5", to: "claude-sonnet-5.5" },
      { model: "haiku", from: "claude-haiku-4.5", to: "claude-haiku-5.5" },
      { model: "opus", from: "claude-opus-4.8[1m]", to: "claude-opus-5.5[1m]" },
    ]);
  });

  it("never moves a pinned alias, an ID's entry, an empty one, one already newest, one of another family, or one newer than the seat serves", () => {
    const map = {
      sonnet: "claude-sonnet-4.5",
      "claude-sonnet-4-5": "claude-sonnet-4.5",
      haiku: "",
      opus: "claude-opus-5.5",
      default: "claude-opus-4.5",
      fable: "claude-fable-5.1",
    };
    expect(aliasMoves(map, [...seat, "claude-haiku-5.5"], { sonnet: { by: "Laurence", at: "2026-11-17T00:00:00.000Z" } })).toEqual([]);
    expect(aliasMoves({ sonnet: "claude-sonnet-6" }, seat)).toEqual([]);
  });

  it("names an alias's family as a person reads it", () => {
    expect(aliasFamilyWords("sonnet")).toBe("Sonnet");
    expect(aliasFamilyWords("default")).toBe("Sonnet");
    expect(aliasFamilyWords("fable")).toBe("Fable");
    expect(aliasFamilyWords("claude-opus-5-5")).toBeNull();
  });
});

describe("mapModel on a Kiro account (AFK-6738)", () => {
  const account = kiro({ "claude-opus-5-5": "claude-opus-5.5", default: "claude-sonnet-5.5", haiku: "claude-haiku-5.5" });

  it("maps afk's IDs to Kiro's, an alias through its family's entry, and a tagged ID with its tag", () => {
    expect(mapModel(account, "claude-opus-5-5")).toBe("claude-opus-5.5");
    expect(mapModel(account, "claude-opus-5-5[1m]")).toBe("claude-opus-5.5[1m]");
    expect(mapModel(account, "haiku")).toBe("claude-haiku-5.5");
    expect(providerModelId(account, "default")).toBe("claude-sonnet-5.5");
    expect(providerModelId(account, "opus")).toBe("claude-opus-5.5");
  });

  it("refuses a model the seat isn't mapped to, naming the account", () => {
    expect(() => mapModel(account, "claude-fable-5-1")).toThrow("Seat (Kiro) doesn't map claude-fable-5-1. Map it to a model the provider serves in Settings › Model accounts.");
    expect(providerModelId(account, "claude-sonnet-4-6")).toBeNull();
  });

  it("gives Claude Code no launch on the seat", async () => {
    await expect(accountLaunch(account, mkdtempSync(path.join(tmpdir(), "afk-kiro-launch-")))).rejects.toThrow("Seat is a Kiro account, which runs kiro-cli, not Claude Code.");
  });
});

describe("Kiro's Auto as a dial (AFK-9120)", () => {
  const account = kiro({ default: "claude-sonnet-5.5" });
  const other = (provider: Account["provider"]): Account => ({ ...account, id: `auto-on-${provider}`, name: "Team", provider, modelMap: { "claude-opus-5-5": "eu.o" } });

  it("runs as Kiro's own auto on a Kiro account, with nothing in the map", () => {
    expect(mapModel(account, "auto")).toBe("auto");
    expect(providerModelId(account, "auto")).toBe("auto");
    expect(providerModelId(account, "auto", { seat: false })).toBe("auto");
  });

  it("is refused on a subscription and every other account, naming the account, so a pick passes over them", () => {
    for (const provider of ["subscription", "anthropic", "bedrock"] as const) {
      expect(providerModelId(other(provider), "auto")).toBeNull();
      expect(() => mapModel(other(provider), "auto")).toThrow(/^Team \(.+\) can't run Auto: Auto is Kiro's, and only a Kiro account runs it\.$/);
    }
  });

  it("leaves an unset dial on the account's default, never Auto", () => {
    expect(mapModel(account, undefined)).toBe("claude-sonnet-5.5");
    expect(mapModel(account, null)).toBe("claude-sonnet-5.5");
  });
});

describe("an unset dial and an unmapped alias on a Kiro account (AFK-8555)", () => {
  it("runs an unset dial on the account's default, never sending kiro-cli none", () => {
    expect(mapModel(kiro({ default: "claude-sonnet-5.5" }), undefined)).toBe("claude-sonnet-5.5");
    expect(mapModel(kiro({ "claude-sonnet-5-5": "claude-sonnet-5.5" }), null)).toBe("claude-sonnet-5.5");
  });

  it("runs an unset dial on the seat's newest Sonnet where the map names no default", () => {
    const account = { ...kiro({ "claude-opus-5-5": "claude-opus-5.5" }), id: "kiro-unset" };
    holdSeatIds(account.id, ["claude-sonnet-4.5", "claude-sonnet-5.5", "claude-opus-5.5"]);
    expect(mapModel(account, undefined)).toBe("claude-sonnet-5.5");
  });

  it("fails the start naming the account where it has no default and its seat serves no Sonnet", () => {
    const account = { ...kiro({ "claude-opus-5-5": "claude-opus-5.5" }), id: "kiro-nosonnet" };
    holdSeatIds(account.id, ["claude-opus-5.5"]);
    expect(() => mapModel(account, undefined)).toThrow("Seat (Kiro) maps no default model, and afk has read no Sonnet on its seat.");
  });

  it("runs an alias the map holds no entry for on the seat's newest of its family", () => {
    const account = { ...kiro({ "claude-opus-5-5": "claude-opus-5.5", default: "claude-sonnet-5.5" }), id: "kiro-fable" };
    expect(() => mapModel(account, "fable")).toThrow("doesn't map fable");
    holdSeatIds(account.id, ["claude-fable-5.0", "claude-fable-5.1", "claude-opus-5.5"]);
    expect(mapModel(account, "fable")).toBe("claude-fable-5.1");
    expect(providerModelId(account, "fable")).toBe("claude-fable-5.1");
    // One the map holds stays the map's.
    expect(mapModel(account, "opus")).toBe("claude-opus-5.5");
    // Check's rows read the map alone, so it still suggests the alias the map leaves out.
    expect(providerModelId(account, "fable", { seat: false })).toBeNull();
  });

  it("leaves an unset dial unsent on a provider whose CLI pins its own default", () => {
    expect(mapModel({ ...kiro({}), provider: "subscription" }, undefined)).toBeUndefined();
  });
});

describe("an alias on a Kiro account at spawn (AFK-8555)", () => {
  it("sends kiro-cli the ID its family's pin runs as, since kiro-cli pins no alias", () => {
    const account = kiro({ "claude-opus-5-5": "claude-opus-5.5", "claude-opus-4-8": "claude-opus-4.8" });
    expect(mapModel(account, "opus")).toBe("claude-opus-5.5");
  });
});
