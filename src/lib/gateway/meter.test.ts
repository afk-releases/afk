import { describe, expect, it } from "vitest";
import { readGatewayRequest } from "./log";
import { cutOutputTokens, meterRowOf, preemptedCutOutputTokens } from "./meter";

/** A model listener's line, as an agent ships it, with the meter's counts. */
const line = (meter: Record<string, unknown>, over: Record<string, unknown> = {}) =>
  readGatewayRequest("cell1", "afk-gateway-abc", {
    ref: "a".repeat(32),
    at: "2026-11-13T17:05:00.000Z",
    layer: "model-in",
    session: "s1",
    client: "c1",
    product: "p1",
    job: "do",
    host: "gw:8080",
    method: "POST",
    path: "/v1/messages",
    status: 200,
    verdict: "allowed",
    details: "via_upstream",
    bytesIn: 560_000,
    bytesOut: 7_637,
    ms: 40_000,
    meter: {
      spend: 1,
      account: "acct-a",
      model: "claude-opus-5-5",
      status: 200,
      inputTokens: 2,
      outputTokens: 1,
      cacheReadTokens: 138_000,
      cacheWriteTokens: 1_000,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 1_000,
      webSearches: 0,
      maxTokens: 128_000,
      complete: false,
      ...meter,
    },
    ...over,
  })!;

// Opus 5.5 at list: $4 input, $20 output, $0.20 cache read, $8 an hour's cache write, a million tokens.
const reported = (2 * 4 + 138_000 * 0.2 + 1_000 * 8) / 1e6;

describe("the meter's charge for a stream cut short (AFK-7169)", () => {
  it("charges a stream the gateway itself cut what it reported, and its output from the bytes it passed down", () => {
    const row = meterRowOf(line({}, { details: "downstream_local_disconnect(filter_chain_is_being_removed)" }))!;
    expect(row).toMatchObject({ estimated: true, model: "claude-opus-5-5", output_tokens: Math.ceil(7_637 / 4), cache_read_tokens: 138_000 });
    expect(row.cost_usd).toBeCloseTo(reported + (Math.ceil(7_637 / 4) * 20) / 1e6, 9);
    // Where its usage had already reported more, that stands.
    expect(meterRowOf(line({ outputTokens: 5_000 }, { details: "downstream_local_disconnect(filter_chain_is_being_removed)" }))!.output_tokens).toBe(5_000);
  });

  it("keeps the ceiling for a stream the pod's side ended, and for one ended any other way", () => {
    for (const details of ["downstream_remote_disconnect", "upstream_reset_after_response_started{protocol_error}", null]) {
      const row = meterRowOf(line({}, { details }))!;
      expect(row.output_tokens).toBe(128_000);
      expect(row.cost_usd).toBeCloseTo(reported + (128_000 * 20) / 1e6, 9);
    }
    // Where the gateway read no max_tokens: the model's documented maximum, the largest of them where the model is unknown (AFK-8997).
    const unread = { details: "downstream_remote_disconnect", bytesOut: 0, outputTokens: 0, maxTokens: null };
    expect(cutOutputTokens({ ...unread, model: "claude-haiku-4-5-20251001" })).toBe(64_000);
    expect(cutOutputTokens({ ...unread, model: "claude-opus-5-5" })).toBe(128_000);
    expect(cutOutputTokens({ ...unread, model: "claude-opus-6" })).toBe(128_000);
    expect(cutOutputTokens(unread)).toBe(128_000);
  });

  it("prices a request cut before any answer on the model its body named, and at the dearest rate where it named none", () => {
    const cut = { model: null, status: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0 };
    const over = { details: "downstream_local_disconnect(filter_chain_is_being_removed)", bytesOut: 0 };
    // No answer, so its input is its 560 kB body at four bytes a token, and it passed nothing down.
    const named = meterRowOf(line({ ...cut, askedModels: ["claude-opus-5-5", "sonnet"] }, over))!;
    expect(named).toMatchObject({ model: "claude-opus-5-5", input_tokens: 140_000, output_tokens: 0 });
    expect(named.cost_usd).toBeCloseTo((140_000 * 4) / 1e6, 9);
    const unnamed = meterRowOf(line(cut, over))!;
    expect(unnamed).toMatchObject({ model: null, input_tokens: 140_000, output_tokens: 0 });
    // The dearest input rate, Fable's $10.
    expect(unnamed.cost_usd).toBeCloseTo((140_000 * 10) / 1e6, 9);
  });

  it("prices a gateway's cut before any answer at the dearest model its body named, wherever the body named it", () => {
    const cut = { model: null, status: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, maxTokens: 1_000 };
    const over = { details: "downstream_local_disconnect(filter_chain_is_being_removed)", bytesOut: 0 };
    // A tool's input names Haiku ahead of the body's own Opus: Opus, never Haiku.
    const row = meterRowOf(line({ ...cut, askedModels: ["claude-haiku-4-5", "claude-opus-5-5"] }, over))!;
    expect(row.model).toBe("claude-opus-5-5");
    expect(row.cost_usd).toBeCloseTo((140_000 * 4) / 1e6, 9);
    // A Claude model the table can't place is the dearest rate's, so it wins.
    expect(meterRowOf(line({ ...cut, askedModels: ["claude-opus-5-5", "claude-next-9"] }, over))!.model).toBe("claude-next-9");
  });

  it("prices a cut the pod ended before any answer at the dearest rate, whatever its body named", () => {
    // Eight cheap spellings ahead of the body's own Opus, past the read's cap, and the pod hangs up: the dearest rate, as before AFK-7169.
    const cheap = ["claude-haiku-4-5", "Claude-haiku-4-5", "CLAUDE-haiku-4-5", "x-claude-haiku-4-5", "a.claude-haiku-4-5", "claude-haiku-4-5-20251001", "%63laude-haiku-4-5", "claude-haiku-5-5"];
    const cut = { model: null, status: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0, maxTokens: 1_000, askedModels: cheap };
    for (const details of ["downstream_remote_disconnect", "downstream_local_disconnect(stream_idle_timeout)", null]) {
      const row = meterRowOf(line(cut, { details, bytesOut: 0 }))!;
      expect(row.model).toBeNull();
      // Fable's $10 input and $50 output, the dearest of each.
      expect(row.cost_usd).toBeCloseTo((140_000 * 10 + 1_000 * 50) / 1e6, 9);
    }
  });

  it("prices on the model the response named over any the body named", () => {
    expect(meterRowOf(line({ askedModels: ["claude-fable-5-1"], complete: true }))!.model).toBe("claude-opus-5-5");
  });

  it("takes only the listener's replacement for the gateway's own cut", () => {
    for (const details of ["downstream_local_disconnect(stream_idle_timeout)", "downstream_local_disconnect"]) {
      expect(meterRowOf(line({}, { details }))!.output_tokens).toBe(128_000);
    }
  });
});

describe("the floor of a call its pod's preemption cut (AFK-7292)", () => {
  const cut = { model: "claude-opus-5-5", fast: false, path: "/v1/messages?beta=true", bytesOut: 8_000, ms: 30_000, outputTokens: 1, maxTokens: 128_000 };

  it("charges the most of its reported output, its bytes and its time at the model's top rate, never past its ceiling", () => {
    expect(preemptedCutOutputTokens(cut)).toBe(6_000);
    expect(preemptedCutOutputTokens({ ...cut, ms: 1_000 })).toBe(2_000);
    expect(preemptedCutOutputTokens({ ...cut, outputTokens: 9_000 })).toBe(9_000);
    expect(preemptedCutOutputTokens({ ...cut, ms: 3_600_000 })).toBe(128_000);
  });

  it("keeps the ceiling for fast mode, a mode never read, Bedrock, an unmeasured model or an unknown time", () => {
    for (const over of [{ fast: true }, { fast: null }, { path: "/model/claude-opus-5-5/invoke" }, { path: "/v1/messages/count_tokens" }, { model: "claude-haiku-4-5-20251001" }, { model: null }, { ms: null }])
      expect(preemptedCutOutputTokens({ ...cut, ...over })).toBeNull();
  });

  it("floors Sonnet 5.5, Haiku 5.5 and Opus 5.6 at the top rates the Security lead accepted (AFK-8850)", () => {
    expect(preemptedCutOutputTokens({ ...cut, model: "claude-sonnet-5-5" })).toBe(8_400);
    expect(preemptedCutOutputTokens({ ...cut, model: "claude-haiku-5-5" })).toBe(13_800);
    expect(preemptedCutOutputTokens({ ...cut, model: "claude-opus-5-6" })).toBe(6_000);
  });

  it("keeps the ceiling for a call under /v1/messages/, such as a thread's, whose rate nothing measured (AFK-15174)", () => {
    for (const path of ["/v1/messages/threads/thr_1/messages?beta=true", "/v1/messages/threads/thr_1/messages"])
      expect(preemptedCutOutputTokens({ ...cut, path })).toBeNull();
  });

  it("keeps on the meter's row what a later re-price reads: the dearest model the body named, and fast mode", () => {
    const row = meterRowOf(line({ model: null, status: 0, askedModels: ["claude-haiku-5-5", "claude-opus-5-5"], fast: false }, { details: "downstream_remote_disconnect" }))!;
    expect(row).toMatchObject({ model: null, asked_model: "claude-opus-5-5", fast: false, output_tokens: 128_000 });
    expect(meterRowOf(line({}))).toMatchObject({ asked_model: null, fast: null });
  });
});
