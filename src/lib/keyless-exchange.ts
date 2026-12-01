import { mintAccountToken } from "./account-issuer";
import { type AccountSecret, keylessAudience } from "./account-token";
import type { Account } from "./domain/clients";

/**
 * What afk's own calls to a keyless account's cloud sign with (AFK-1073):
 * Check's direct calls, which the CLI doesn't make for it. The same trade a
 * session's CLI makes, done here: a token afk mints for the account,
 * exchanged with the cloud for short-lived credentials. Nothing is kept.
 */

type Fetch = typeof fetch;

/**
 * A Bedrock account's role, assumed on afk's token: STS
 * `AssumeRoleWithWebIdentity`, unsigned. The session comes back in the shape
 * `bedrockCall` signs with.
 */
export async function assumeBedrockRole(account: Account, doFetch: Fetch = fetch): Promise<AccountSecret> {
  const region = account.providerSettings.region?.trim() || "eu-west-2";
  const roleArn = account.providerSettings.roleArn?.trim();
  if (!roleArn) throw new Error(`${account.name} signs in keyless but names no IAM role`);
  const params = new URLSearchParams({
    Action: "AssumeRoleWithWebIdentity",
    Version: "2011-06-15",
    RoleArn: roleArn,
    RoleSessionName: `afk-${account.id}`.slice(0, 64),
    DurationSeconds: "900",
    WebIdentityToken: mintAccountToken(account.id, keylessAudience(account)).token,
  });
  const res = await doFetch(`https://sts.${region}.amazonaws.com/`, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body: params.toString(),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`AWS refused afk's token for ${roleArn}: ${stsMessage(text) ?? `HTTP ${res.status}`}`);
  const c = (JSON.parse(text) as { AssumeRoleWithWebIdentityResponse: { AssumeRoleWithWebIdentityResult: { Credentials: Record<string, string> } } })
    .AssumeRoleWithWebIdentityResponse.AssumeRoleWithWebIdentityResult.Credentials;
  return { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken };
}

function stsMessage(text: string): string | null {
  try {
    const e = (JSON.parse(text) as { Error?: { Message?: unknown } }).Error;
    return typeof e?.Message === "string" ? e.Message : null;
  } catch {
    return /<Message>([^<]*)<\/Message>/.exec(text)?.[1] ?? null;
  }
}

/**
 * A Google access token for an Agent Platform account: afk's token traded at
 * Google's STS for a federated one, which then impersonates the account's
 * service account where it names one. What the `external_account` file has
 * the CLI do.
 */
export async function googleAccessToken(account: Account, doFetch: Fetch = fetch): Promise<string> {
  const subject = mintAccountToken(account.id, keylessAudience(account)).token;
  const sts = await doFetch("https://sts.googleapis.com/v1/token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
      audience: keylessAudience(account),
      scope: "https://www.googleapis.com/auth/cloud-platform",
      requestedTokenType: "urn:ietf:params:oauth:token-type:access_token",
      subjectToken: subject,
      subjectTokenType: "urn:ietf:params:oauth:token-type:jwt",
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const exchanged = (await sts.json().catch(() => ({}))) as { access_token?: string; error_description?: string; error?: string };
  if (!sts.ok || !exchanged.access_token) {
    throw new Error(`Google refused afk's token: ${exchanged.error_description ?? exchanged.error ?? `HTTP ${sts.status}`}`);
  }
  const sa = account.providerSettings.serviceAccount?.trim();
  if (!sa) return exchanged.access_token;
  const imp = await doFetch(`https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${sa}:generateAccessToken`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${exchanged.access_token}` },
    body: JSON.stringify({ scope: ["https://www.googleapis.com/auth/cloud-platform"], lifetime: "900s" }),
    signal: AbortSignal.timeout(20_000),
  });
  const impersonated = (await imp.json().catch(() => ({}))) as { accessToken?: string; error?: { message?: string } };
  if (!imp.ok || !impersonated.accessToken) {
    throw new Error(`Google refused impersonating ${sa}: ${impersonated.error?.message ?? `HTTP ${imp.status}`}`);
  }
  return impersonated.accessToken;
}
