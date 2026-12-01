import { type Account, type BedrockResidency, PROVIDER_LABEL, type ProviderSettings } from "./domain/clients";

/**
 * A Bedrock account's residency (AFK-2152): where its calls may go.
 * - **In-Region:** only the Region called, so only a bare model ID.
 * - **Geography,** the default: within the Region's geography, so a bare ID
 *   or the geographic profile of that geography (`eu.` from eu-west-2).
 * - **Global:** anywhere, `global.` and application profiles included.
 *
 * Two readings. Check reads each mapped profile's real destination Regions
 * (`GetInferenceProfile`) and judges them with `outsideResidency`. A spawn
 * makes no call, so `idOutsideResidency` judges the ID by its prefix alone,
 * which carries the reach of every system profile; an application profile's
 * ARN can't be judged that way, so only Global lets one through.
 *
 * A geography is the set AWS's own profile prefix covers, not the Region
 * name's first part: Tokyo's is `jp.`, Sydney's `au.`, and `apac.` is the
 * geography of the Asia Pacific Regions neither covers, though its own
 * profile reaches theirs too.
 */

/** A geography: the prefix of its cross-Region profiles. */
export type Geography = "us" | "us-gov" | "eu" | "ca" | "jp" | "au" | "apac";

/** Narrowest first, and `us-gov` ahead of `us`, so the first that holds a Region is its own. */
const GEOGRAPHIES: readonly Geography[] = ["us-gov", "us", "eu", "ca", "jp", "au", "apac"];

/** The Regions a geography's profile is confined to. */
function inGeography(region: string, geography: Geography): boolean {
  switch (geography) {
    case "us-gov":
      return region.startsWith("us-gov-");
    case "us":
      return region.startsWith("us-") && !region.startsWith("us-gov-");
    case "eu":
      return region.startsWith("eu-");
    case "ca":
      return region.startsWith("ca-");
    case "jp":
      return region === "ap-northeast-1" || region === "ap-northeast-3";
    case "au":
      return region === "ap-southeast-2" || region === "ap-southeast-4";
    case "apac":
      return region.startsWith("ap-");
  }
}

/**
 * The geography a Region's calls stay within under Geography: the narrowest
 * that holds it. Null for a Region no geographic profile covers (São Paulo,
 * the Middle East), where only the Region itself is within it.
 */
export function geographyOf(region: string): Geography | null {
  for (const g of GEOGRAPHIES) if (inGeography(region, g)) return g;
  return null;
}

/** The account's mode: unset reads as Geography, the default. */
export function residencyOf(settings: ProviderSettings): BedrockResidency {
  return settings.residency ?? "geography";
}

/** The Regions a mode allows from `region`, in words: "eu-west-2 alone", "the EU's Regions". */
export function residencyWords(mode: BedrockResidency, region: string): string {
  if (mode === "global") return "Global: any Region";
  if (mode === "in_region") return `In-Region: ${region} alone`;
  const g = geographyOf(region);
  return g ? `Geography: the ${GEOGRAPHY_NAME[g]} Regions` : `Geography: ${region} alone, since no geography covers it`;
}

const GEOGRAPHY_NAME: Record<Geography, string> = {
  us: "US",
  "us-gov": "AWS GovCloud (US)",
  eu: "EU",
  ca: "Canada",
  jp: "Japan",
  au: "Australia",
  apac: "Asia Pacific",
};

/** Whether `destination` is within what `mode` allows from `region`. */
function allowed(destination: string, mode: BedrockResidency, region: string): boolean {
  if (mode === "global") return true;
  if (destination === region) return true;
  if (mode === "in_region") return false;
  const g = geographyOf(region);
  return g !== null && inGeography(destination, g);
}

/** The destination Regions `mode` doesn't allow from `region`, in the order given. Empty where all are within it. */
export function outsideResidency(destinations: string[], mode: BedrockResidency, region: string): string[] {
  return destinations.filter((d) => !allowed(d, mode, region));
}

/**
 * Whether a model ID, by its prefix alone, stays within `mode` from `region`:
 * null where it does, else what it reaches, in words. A bare ID stays in the
 * Region called; a geographic profile in its geography; `global.` anywhere;
 * an application profile's ARN wherever it was made to, which only a call
 * can read. A prefix it doesn't know fails closed.
 */
export function idOutsideResidency(id: string, mode: BedrockResidency, region: string): string | null {
  if (mode === "global") return null;
  if (id.startsWith("arn:")) return "Regions only a call can read, as an application inference profile";
  if (id.startsWith("global.")) return "any Region";
  // A bare ID names its provider first: `anthropic.claude-…`.
  if (id.startsWith("anthropic.")) return null;
  const prefix = GEOGRAPHIES.find((g) => id.startsWith(`${g}.`));
  // A prefix this doesn't know, as a geography AWS adds later: refused until it is known.
  if (!prefix) return "Regions its ID doesn't say";
  if (mode === "geography" && geographyOf(region) === prefix) return null;
  return `the ${GEOGRAPHY_NAME[prefix]} Regions`;
}

/**
 * Why a spawn or call on this account would leave its residency, or null
 * where it wouldn't. It judges every ID the CLI may call: the model asked
 * for, as the provider names it, and each alias pin the launch carries,
 * since the CLI calls the haiku pin for background work and a subagent may
 * name any alias. Not Bedrock, or no Region: nothing to judge.
 */
export function residencyRefusal(account: Account, ids: { model: string; id: string }[]): string | null {
  if (account.provider !== "bedrock") return null;
  const region = account.providerSettings.region ?? "";
  if (!region) return null;
  const mode = residencyOf(account.providerSettings);
  for (const { model, id } of ids) {
    const reach = idOutsideResidency(id, mode, region);
    if (!reach) continue;
    const named = model === id ? id : `${model} (${id})`;
    return (
      `${account.name} (${PROVIDER_LABEL[account.provider]}) maps ${named}, which reaches ${reach}, ` +
      `outside its residency (${residencyWords(mode, region)}). ` +
      `Map it to a profile within it, or change the account's Residency in Settings › Model accounts.`
    );
  }
  return null;
}
