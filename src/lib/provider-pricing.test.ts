import { describe, expect, it } from "vitest";
import { bedrockMultiplier, pricingFor } from "./provider-pricing";

/* AFK-937's note on AFK-840: Bedrock's regional profiles cost 10% more from Sonnet 4.5, Haiku 4.5 and Opus 4.5 on. */
describe("Bedrock's regional premium", () => {
  it("charges 1.10 on a regional profile of a 4.5-or-later model and every Fable", () => {
    for (const id of [
      "eu.anthropic.claude-opus-5-5",
      "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
      "apac.anthropic.claude-haiku-4-5-20251001-v1:0",
      "jp.anthropic.claude-fable-5-1",
      "eu.anthropic.claude-sonnet-5",
    ]) {
      expect(bedrockMultiplier(id), id).toBe(1.1);
    }
  });

  it("keeps global profiles, older models and bare IDs at list", () => {
    for (const id of [
      "global.anthropic.claude-fable-5-1",
      "global.anthropic.claude-opus-5-5",
      "eu.anthropic.claude-sonnet-4-20250514-v1:0",
      "us.anthropic.claude-opus-4-1-20250805-v1:0",
      "eu.anthropic.claude-3-5-sonnet-20240620-v1:0",
      "claude-opus-5-5",
      "anthropic.claude-sonnet-4-6",
    ]) {
      expect(bedrockMultiplier(id), id).toBe(1);
    }
  });

  it("applies only on Bedrock", () => {
    expect(pricingFor("bedrock")("eu.anthropic.claude-opus-5-5")).toBe(1.1);
    expect(pricingFor("anthropic")("eu.anthropic.claude-opus-5-5")).toBe(1);
    expect(pricingFor("foundry")("eu.anthropic.claude-opus-5-5")).toBe(1);
    expect(pricingFor(null)("eu.anthropic.claude-opus-5-5")).toBe(1);
  });
});
