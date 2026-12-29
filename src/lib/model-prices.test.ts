import { describe, expect, it } from "vitest";
import { DEAREST, MODEL_MAX_OUTPUT, MODEL_RATES, maxOutputOf, meteredCost, rateOf } from "./model-prices";

const t = (o: Partial<Parameters<typeof meteredCost>[1]> = {}) => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWrite5mTokens: 0,
  cacheWrite1hTokens: 0,
  webSearches: 0,
  ...o,
});

/*
 * AFK-5730: the list prices the gateway's counts are priced at, checked
 * against the CLI's own dollars on rows the ledger holds (`spend.cum_model_usage`
 * on the hub, 9 Nov 2026), each row's cache writes all of one lifetime.
 */
describe("a metered request's list price", () => {
  it("prices as the CLI priced the ledger's own rows", () => {
    // claude-opus-5-5, every write the hour's.
    expect(meteredCost("claude-opus-5-5", t({ inputTokens: 538, outputTokens: 362_681, cacheReadTokens: 129_443_935, cacheWrite1hTokens: 8_308_675 }))).toBeCloseTo(99.613959, 5);
    // claude-opus-5-5[1m]: the long context costs the same.
    expect(meteredCost("claude-opus-5-5[1m]", t({ inputTokens: 8, outputTokens: 1747, cacheReadTokens: 866_044, cacheWrite1hTokens: 869_654 }))).toBeCloseTo(7.1654128, 6);
    // claude-haiku-5-5, its writes the five minutes', and a web search at a cent.
    expect(meteredCost("claude-haiku-5-5", t({ inputTokens: 195_355, outputTokens: 18_509, cacheReadTokens: 224_587, cacheWrite5mTokens: 75_727 }))).toBeCloseTo(0.040501745, 8);
    expect(meteredCost("claude-haiku-5-5", t({ inputTokens: 12_640, outputTokens: 759, webSearches: 1 }))).toBeCloseTo(0.0116435, 7);
    // claude-haiku-4-5, dated.
    expect(meteredCost("claude-haiku-4-5-20251001", t({ inputTokens: 951_541, outputTokens: 29_702, webSearches: 44 }))).toBeCloseTo(1.540051, 6);
    // claude-fable-5-1, claude-sonnet-5, claude-sonnet-5-5 (five minutes), claude-opus-5 and claude-opus-4-8.
    expect(meteredCost("claude-fable-5-1", t({ inputTokens: 34, outputTokens: 2633, cacheReadTokens: 314_548, cacheWrite1hTokens: 317_123 }))).toBeCloseTo(6.553087, 5);
    expect(meteredCost("claude-sonnet-5", t({ inputTokens: 4, outputTokens: 1010, cacheReadTokens: 343_674, cacheWrite1hTokens: 1884 }))).toBeCloseTo(0.0863788, 7);
    expect(meteredCost("claude-sonnet-5-5", t({ inputTokens: 574, outputTokens: 344_391, cacheReadTokens: 17_384_243, cacheWrite5mTokens: 3_480_510 }))).toBeCloseTo(13.8847573, 6);
    expect(meteredCost("claude-opus-5[1m]", t({ inputTokens: 2, outputTokens: 243, cacheWrite1hTokens: 262_164 }))).toBeCloseTo(2.627725, 6);
    expect(meteredCost("claude-opus-4-8", t({ inputTokens: 126, outputTokens: 189_380, cacheReadTokens: 27_981_006, cacheWrite1hTokens: 538_356 }))).toBeCloseTo(24.109193, 5);
  });

  it("prices Opus 5.6, Sonnet 5.6 and Fable 5.2 at Anthropic's list prices (AFK-15171)", () => {
    expect(rateOf("claude-opus-5-6[1m]")).toEqual({ input: 4, output: 20, cacheRead: 0.2 });
    expect(rateOf("claude-sonnet-5-6")).toEqual({ input: 2, output: 10, cacheRead: 0.1 });
    expect(rateOf("claude-fable-5-2")).toEqual({ input: 8, output: 40, cacheRead: 0.2 });
    for (const id of ["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2"]) expect(MODEL_MAX_OUTPUT[id], id).toBe(128_000);
  });

  it("prices a model it can't place at the dearest rate of each kind, never less", () => {
    for (const id of ["claude-opus-6", "claude-opus-5-7", "claude-sonnet-4-5", "gpt-5", "", "claude-opus-5-5-preview"]) {
      expect(rateOf(id), id).toBeNull();
    }
    expect(meteredCost("claude-opus-6", t({ outputTokens: 1_000_000 }))).toBe(DEAREST.output);
    expect(DEAREST).toEqual({ input: 10, output: 50, cacheRead: 1 });
  });

  it("reads a Bedrock ID, encoded or not, and charges a regional profile's premium", () => {
    expect(rateOf("eu.anthropic.claude-opus-5-5-v1:0")).toEqual(rateOf("claude-opus-5-5"));
    expect(rateOf("eu.anthropic.claude-opus-5-5-v1%3A0")).toEqual(rateOf("claude-opus-5-5"));
    expect(meteredCost("eu.anthropic.claude-opus-5-5-v1:0", t({ outputTokens: 1_000_000 }))).toBeCloseTo(22, 9);
    expect(meteredCost("global.anthropic.claude-opus-5-5-v1:0", t({ outputTokens: 1_000_000 }))).toBeCloseTo(20, 9);
  });
});

describe("a model's maximum output (AFK-8997)", () => {
  it("names one for every priced family, and the largest for a model it can't place", () => {
    expect(Object.keys(MODEL_MAX_OUTPUT).sort()).toEqual(MODEL_RATES.map(([p]) => p).sort());
    expect(maxOutputOf("eu.anthropic.claude-haiku-4-5-20251001-v1:0")).toBe(64_000);
    expect(maxOutputOf("claude-sonnet-5-5[1m]")).toBe(128_000);
    expect(maxOutputOf("claude-opus-6")).toBe(128_000);
    expect(maxOutputOf(null)).toBe(128_000);
  });
});
