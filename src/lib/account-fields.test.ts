import { describe, expect, it } from "vitest";
import { kiroFollowSettings, readModelMap, readProvider, readProviderSettings } from "./account-fields";

/* AFK-839: what the accounts API takes. */
describe("account fields", () => {
  it("takes every provider (AFK-841), and a subscription when none is named", () => {
    expect(readProvider(undefined)).toEqual({ provider: "subscription" });
    expect(readProvider("anthropic")).toEqual({ provider: "anthropic" });
    expect(readProvider("bedrock")).toEqual({ provider: "bedrock" });
    expect(readProvider("vertex")).toEqual({ provider: "vertex" });
    expect(readProvider("foundry")).toEqual({ provider: "foundry" });
    expect(readProvider("nope")).toHaveProperty("error");
    // Only a fixture board's seed makes a scripted account (AFK-1369): no board's API takes one.
    expect(readProvider("scripted")).toHaveProperty("error");
  });

  it("asks Bedrock for a Region, and nobody else", () => {
    expect(readProviderSettings("bedrock", {})).toHaveProperty("error");
    expect(readProviderSettings("bedrock", { region: " eu-west-2 " })).toEqual({ settings: { region: "eu-west-2" } });
    expect(readProviderSettings("anthropic", { region: "eu-west-2" })).toEqual({ settings: {} });
  });

  it("keeps a map only where the provider has IDs of its own, dropping blanks", () => {
    expect(readModelMap("anthropic", { "claude-opus-5-5": "x" })).toEqual({ modelMap: {} });
    expect(readModelMap("bedrock", { "claude-opus-5-5": " eu.anthropic.claude-opus-5-5 ", "claude-fable-5-1": "" })).toEqual({
      modelMap: { "claude-opus-5-5": "eu.anthropic.claude-opus-5-5" },
    });
    expect(readModelMap("bedrock", { "claude-opus-5-5": "has space" })).toHaveProperty("error");
    // The roles' model carries a context-window tag (AFK-2987), on either side.
    expect(readModelMap("bedrock", { "claude-fable-5-1[1m]": "eu.anthropic.claude-fable-5-1-v1:0[1m]" })).toEqual({
      modelMap: { "claude-fable-5-1[1m]": "eu.anthropic.claude-fable-5-1-v1:0[1m]" },
    });
    expect(readModelMap("bedrock", { "claude-fable-5-1[1m": "x" })).toHaveProperty("error");
    expect(readModelMap("bedrock", { "claude-fable-5-1[1m][1m]": "x" })).toHaveProperty("error");
  });
});

/* AFK-7346: what a person's Save map or Add leaves of a Kiro account's pins and afk's moves. */
describe("a Kiro account's pins and moves", () => {
  const AT = "2026-11-17T09:00:00.000Z";
  const was = {
    providerSettings: {
      region: "eu-central-1",
      pinned: { haiku: { by: "Laurence Hartgill", at: "2026-11-16T09:00:00.000Z" } },
      moved: { sonnet: { from: "claude-sonnet-4.5", at: "2026-11-16T10:00:00.000Z" }, opus: { from: "claude-opus-4.5", at: "2026-11-16T10:00:00.000Z" } },
    },
    modelMap: { sonnet: "claude-sonnet-5.5", opus: "claude-opus-5.5", haiku: "claude-haiku-4.5" },
  };

  it("pins what the body pins, by whom and when, keeps the pins it names neither way, and lets a followed one go", () => {
    const map = { sonnet: "claude-sonnet-5.5", opus: "claude-opus-4.8", haiku: "claude-haiku-4.5", "claude-opus-5-5": "claude-opus-5.5" };
    expect(kiroFollowSettings("kiro", was, map, { pinned: ["opus", "claude-opus-5-5"] }, "Laurence Hartgill", AT)).toEqual({
      pinned: { haiku: was.providerSettings.pinned.haiku, opus: { by: "Laurence Hartgill", at: AT } },
      // Sonnet's move stays true of its entry; Opus's is gone, since a person pinned it.
      moved: { sonnet: was.providerSettings.moved.sonnet },
    });
    expect(kiroFollowSettings("kiro", was, was.modelMap, { followed: ["haiku"] }, null, AT)).toEqual({ moved: was.providerSettings.moved });
  });

  it("drops a pin and a move whose entry the map no longer holds, and a move whose entry changed", () => {
    expect(kiroFollowSettings("kiro", was, { sonnet: "claude-sonnet-4.5" }, {}, null, AT)).toEqual({});
  });

  it("carries nothing on another provider", () => {
    expect(kiroFollowSettings("bedrock", was, was.modelMap, { pinned: ["sonnet"] }, null, AT)).toEqual({});
  });
});
