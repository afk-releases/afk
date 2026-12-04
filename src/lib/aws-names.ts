/**
 * AWS's names that afk builds hosts from or takes from a person (AFK-11874):
 * a Region, a DNS label, and an IAM Identity Center start URL. The one
 * decider for a click op's AWS sign-in (`click-op-device.ts`) and a Kiro
 * account's (`kiro-signin.ts`).
 */

/**
 * An AWS Region's name in a partition whose hosts are under amazonaws.com:
 * `eu-west-2`, `us-gov-west-1`. Never an ISO Region's (`us-iso-east-1`,
 * `us-isob-east-1`), whose hosts are elsewhere, so no host afk builds from
 * one exists.
 */
export const AWS_REGION = "[a-z]{2}(?:-gov)?-[a-z]+-[0-9]";

/** One DNS label: letters and digits, with hyphens inside it, never at either end. */
export const DNS_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";

const REGION = new RegExp(`^${AWS_REGION}$`);
const START_URL = new RegExp(`^https://(${DNS_LABEL})\\.awsapps\\.com/start/?(?:#/?)?$`);

/** Whether `region` is an AWS Region's name, as a host afk builds from it must be. */
export function isAwsRegion(region: string): boolean {
  return REGION.test(region);
}

/** Whether `url` is an Identity Center start URL as written, `https://<one label>.awsapps.com/start`. */
export function isStartUrl(url: string): boolean {
  return START_URL.test(url);
}

/** The start URL as afk keeps it, `https://<label>.awsapps.com/start`, read without case or surrounding space; null where it is none. */
export function awsStartUrl(raw: string): string | null {
  const m = START_URL.exec(raw.trim().toLowerCase());
  return m ? `https://${m[1]}.awsapps.com/start` : null;
}
