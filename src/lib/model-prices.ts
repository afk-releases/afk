import { bedrockMultiplier } from "./provider-pricing";

/**
 * What a model's tokens cost at list price (AFK-5730): the gateway's own
 * count of a request, priced without anything a session's pod says.
 *
 * The CLI prices its turns itself, and those dollars are what the ledger
 * has always kept. The gateway meters every model response outside the pod
 * (`cell-agent/gateway.mts`), and this is how afk prices what it counted, so
 * the ledger and the spend ceiling can be checked against a figure the pod
 * can't lower. The rates are the ones the CLI's own rows solve to (every
 * row's `costUSD` against its tokens, 9 Nov 2026), per million tokens,
 * but for Opus 5.6, Sonnet 5.6 and Fable 5.2, which no row had run on:
 * those are Anthropic's list prices, read on 29 Dec 2026 (AFK-15171). A
 * cache write is 1.25 times input for the 5-minute cache and twice input for
 * the hour; a cache read has its own rate. A web search is $10 a thousand.
 *
 * A model this can't place is priced at the dearest rate of each kind, so an
 * unknown or renamed model can only be over-counted, never under.
 *
 * Pure: a model ID and its counts in, dollars out.
 */

export interface ModelRate {
  /** Dollars per million uncached input tokens. */
  input: number;
  output: number;
  cacheRead: number;
}

/**
 * Only the families the ledger's rows were solved for: anything else is
 * unknown, so dearest. An ID matches a family exactly, or with only a
 * context, date, version or region suffix after it.
 */
export const MODEL_RATES: ReadonlyArray<readonly [prefix: string, rate: ModelRate]> = [
  ["claude-fable-5-2", { input: 8, output: 40, cacheRead: 0.2 }],
  ["claude-fable-5-1", { input: 10, output: 50, cacheRead: 0.25 }],
  ["claude-fable-5", { input: 10, output: 50, cacheRead: 1 }],
  ["claude-opus-5-6", { input: 4, output: 20, cacheRead: 0.2 }],
  ["claude-opus-5-5", { input: 4, output: 20, cacheRead: 0.2 }],
  ["claude-opus-5", { input: 5, output: 25, cacheRead: 0.5 }],
  ["claude-opus-4-8", { input: 5, output: 25, cacheRead: 0.5 }],
  ["claude-sonnet-5-6", { input: 2, output: 10, cacheRead: 0.1 }],
  ["claude-sonnet-5-5", { input: 2, output: 10, cacheRead: 0.1 }],
  ["claude-sonnet-5", { input: 2, output: 10, cacheRead: 0.2 }],
  ["claude-haiku-5-5", { input: 0.1, output: 0.5, cacheRead: 0.01 }],
  ["claude-haiku-4-5", { input: 1, output: 5, cacheRead: 0.1 }],
];

/** The dearest rate of each kind: what a model this can't place costs. */
export const DEAREST: ModelRate = {
  input: Math.max(...MODEL_RATES.map(([, r]) => r.input)),
  output: Math.max(...MODEL_RATES.map(([, r]) => r.output)),
  cacheRead: Math.max(...MODEL_RATES.map(([, r]) => r.cacheRead)),
};

/** What may follow a family's name: `[1m]`, `-20251001`, `-v1:0`, `@20251001`, or nothing. */
const SUFFIX = /^(\[[^\]]*\])?(-\d{8})?(-v\d+)?([@:].*)?$/;

const WRITE_5M = 1.25;
const WRITE_1H = 2;
const WEB_SEARCH_USD = 0.01;

/** One request's counts, as the gateway read them from its response. */
export interface MeteredTokens {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  webSearches: number;
}

/**
 * The family a model ID belongs to, or null: the `claude-…` part of an
 * Anthropic ID (`claude-opus-5-5`, `claude-opus-5-5[1m]`, a dated
 * `claude-haiku-4-5-20251001`) or of a Bedrock one
 * (`eu.anthropic.claude-opus-5-5-v1:0`, URL-encoded or not).
 */
export function rateOf(model: string): ModelRate | null {
  const family = familyOf(model);
  return MODEL_RATES.find(([prefix]) => prefix === family)?.[1] ?? null;
}

function familyOf(model: string): string | null {
  const id = decodeURIComponentSafe(model).toLowerCase();
  const at = id.indexOf("claude-");
  if (at < 0) return null;
  const name = id.slice(at);
  for (const [prefix] of MODEL_RATES) {
    if (name.startsWith(prefix) && SUFFIX.test(name.slice(prefix.length))) return prefix;
  }
  return null;
}

/**
 * Each family's documented maximum output tokens a Messages call may ask for
 * (AFK-8997): the synchronous Messages API's limit on Anthropic's models
 * overview, https://platform.claude.com/docs/en/about-claude/models/overview,
 * read on 24 Nov 2026 (29 Dec 2026 for Opus 5.6, Sonnet 5.6 and Fable 5.2,
 * AFK-15171). The Message Batches API's 300K beta is left out, since
 * the gateway meters a session's own calls, never a batch.
 */
export const MODEL_MAX_OUTPUT: Readonly<Record<string, number>> = {
  "claude-fable-5-2": 128_000,
  "claude-fable-5-1": 128_000,
  "claude-fable-5": 128_000,
  "claude-opus-5-6": 128_000,
  "claude-opus-5-5": 128_000,
  "claude-opus-5": 128_000,
  "claude-opus-4-8": 128_000,
  "claude-sonnet-5-6": 128_000,
  "claude-sonnet-5-5": 128_000,
  "claude-sonnet-5": 128_000,
  "claude-haiku-5-5": 128_000,
  "claude-haiku-4-5": 64_000,
};

/**
 * The most output tokens a call to `model` could have been asked for: its
 * family's documented maximum, or the largest of them where the model is
 * unknown or none was named, so a call is never charged less than it could
 * have spent (the Security lead, AFK-8997).
 */
export function maxOutputOf(model: string | null): number {
  const family = model ? familyOf(model) : null;
  return (family ? MODEL_MAX_OUTPUT[family] : undefined) ?? Math.max(...Object.values(MODEL_MAX_OUTPUT));
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** One request's list-price dollars, with a Bedrock regional profile's premium. */
export function meteredCost(model: string, t: MeteredTokens): number {
  const r = rateOf(model) ?? DEAREST;
  const perM =
    t.inputTokens * r.input +
    t.outputTokens * r.output +
    t.cacheReadTokens * r.cacheRead +
    t.cacheWrite5mTokens * r.input * WRITE_5M +
    t.cacheWrite1hTokens * r.input * WRITE_1H;
  return (perM / 1_000_000 + t.webSearches * WEB_SEARCH_USD) * bedrockMultiplier(decodeURIComponentSafe(model));
}
