import type { AccountProvider } from "./domain/clients";

/**
 * What a provider charges over the CLI's own dollars (AFK-840, from AFK-937's
 * reading of the published prices).
 *
 * The CLI prices every turn at first-party list price (`costBasis: list`).
 * That is the bill on a subscription's notional dollars, an Anthropic API key
 * (AFK-938 matched the Console to −0.4%) and Foundry's GlobalStandard
 * deployments. Bedrock's regional inference profiles (`us.`, `eu.`, `jp.`,
 * `apac.`) cost 10% more than `global.` ones from Sonnet 4.5, Haiku 4.5 and
 * Opus 4.5 on, and the CLI doesn't know, so on Bedrock each model's dollars
 * are multiplied by its profile's premium. It is per model, not per account,
 * because one model map can mix the two kinds (in eu-west-2 Fable is
 * `global.` only and the other 5.x models are `eu.`).
 *
 * Pure: a model ID in, a multiplier out.
 */

/** A model's multiplier on an account: 1 for list price. */
export type ModelPricing = (model: string) => number;

/** Every provider but Bedrock: the CLI's dollars as they are. */
export const LIST_PRICE: ModelPricing = () => 1;

/** The premium a Bedrock regional profile carries over a `global.` one. */
export const REGIONAL_PREMIUM = 1.1;

const REGIONAL_PREFIXES = new Set(["us", "eu", "jp", "apac"]);

/**
 * A Bedrock model ID's multiplier: 1.10 on a regional profile of a model the
 * premium covers, else 1. The premium covers Sonnet, Haiku and Opus from 4.5
 * and every Fable. An ID with no regional prefix, a `global.` profile, an
 * older model (`claude-sonnet-4-…`, `claude-3-5-sonnet-…`) or anything this
 * can't read is at list.
 */
export function bedrockMultiplier(modelId: string): number {
  const dot = modelId.indexOf(".");
  if (dot < 0 || !REGIONAL_PREFIXES.has(modelId.slice(0, dot))) return 1;
  const match = /claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?=$|[-@:[.])/.exec(modelId);
  if (!match) return 1;
  if (match[1] === "fable") return REGIONAL_PREMIUM;
  const major = Number(match[2]);
  const minor = match[3] === undefined ? 0 : Number(match[3]);
  return major > 4 || (major === 4 && minor >= 5) ? REGIONAL_PREMIUM : 1;
}

/** How an account's turns are priced, by its provider. */
export function pricingFor(provider: AccountProvider | null | undefined): ModelPricing {
  return provider === "bedrock" ? bedrockMultiplier : LIST_PRICE;
}
