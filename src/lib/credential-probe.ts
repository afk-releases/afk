import { createHash, createHmac } from "node:crypto";
import type { CredentialProbe } from "./domain/todos";

/**
 * A key's probe (AFK-920): one cheap call to the provider a pasted key is
 * for, made by afk's server before the key's ask closes, so an ask never
 * closes on a key that cannot make the call its work needs. A key that the
 * Credentials card holds but the provider refuses (no credit, an
 * organization's policy, an unserved model) keeps its ask open with the
 * provider's own reason.
 *
 * The providers are a fixed set, and each one's endpoint and request are
 * fixed here, never a URL or a body a session writes: an ask names only the
 * provider and, for AWS, the Region. So the key still never passes through
 * a session, and the probe can reach nothing but the provider.
 *
 * What the provider says is sorted into two kinds (AFK-934's answer on
 * AFK-920):
 * - **refused:** the key or its account is refused — 401 or 403,
 *   AccessDenied, an unrecognised or expired key, no credit or billing. The
 *   ask stays open, saying why, and keeps the key, so Done probes again once
 *   the account is fixed.
 * - **cannot run:** a miss on the probe's own side — the network, the
 *   provider throttling or down, or the probe's fixed model not offered or
 *   retired there. That is the check that cannot run, which offers *Close
 *   anyway*, so a stale constant here never holds a working key's ask open.
 *
 * The key is in nothing this returns or logs: every reason is stripped of
 * the key and its parts before it leaves (`redact`).
 */

/** The Claude API's probe model: the cheapest, one token (AFK-920). */
export const ANTHROPIC_PROBE_MODEL = "claude-haiku-4-5";

/** Bedrock's probe model, invoked through the Region's inference profile (`bedrockProbeModel`). */
export const BEDROCK_PROBE_MODEL = "anthropic.claude-haiku-4-5-20251001-v1:0";

/** What a probe found: the provider took the key, refused it (and why), or the probe could not say (and why). */
export type ProbeResult = { accepted: true } | { accepted: false; reason: string } | { error: string };

/** How a probe reaches the network — the suite scripts it. */
export type ProbeFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

const PROBE_TIMEOUT_MS = 20_000;

const platformFetch: ProbeFetch = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });

/** The probe's name for its provider, as the pane says it. */
export function probeProviderName(probe: CredentialProbe): string {
  return probe.provider === "anthropic" ? "Anthropic" : "AWS";
}

/** Probe a key: one call to its provider, refusal and failure sorted, the key stripped from whatever comes back. */
export async function probeCredential(
  probe: CredentialProbe,
  value: string,
  fetcher: ProbeFetch = platformFetch,
  now: Date = new Date(),
): Promise<ProbeResult> {
  const secrets = [value];
  let result: ProbeResult;
  try {
    if (probe.provider === "anthropic") result = await probeAnthropic(value.trim(), fetcher);
    else if (probe.provider === "bedrock_api_key") result = await probeBedrock(probe.region, { bearer: value.trim() }, fetcher, now);
    else {
      const keys = readAwsCredentials(value);
      if ("error" in keys) return { accepted: false, reason: keys.error };
      secrets.push(keys.accessKeyId, keys.secretAccessKey, ...(keys.sessionToken ? [keys.sessionToken] : []));
      result = await probeBedrock(probe.region, { sigv4: keys }, fetcher, now);
    }
  } catch (e) {
    result = { error: `${probeProviderName(probe)} could not be reached (${unreachable(e)})` };
  }
  if ("reason" in result) return { accepted: false, reason: redact(result.reason, secrets) };
  if ("error" in result) return { error: redact(result.error, secrets) };
  return result;
}

/** Why a call never got an answer: fetch's own "fetch failed" names its cause (ENOTFOUND, a timeout) only beneath. */
function unreachable(e: unknown): string {
  const cause = (e as { cause?: { code?: unknown; message?: unknown } })?.cause;
  const said = typeof cause?.code === "string" ? cause.code : typeof cause?.message === "string" ? cause.message : null;
  const top = (e instanceof Error ? e.message : String(e)).split("\n")[0];
  return said ? `${top}: ${said}` : top;
}

/**
 * Strip a key from a provider's words: the whole value, each part of a
 * structured one, and any run of its last characters a provider echoes as
 * a hint (`…AbCd`). Whatever is left is cut to one sentence-sized line.
 */
export function redact(text: string, secrets: string[]): string {
  // Mark every character any 8-character run of a key covers, then put one
  // [key] where each marked stretch was: overlapping runs leave no pieces.
  const masked = new Array<boolean>(text.length).fill(false);
  for (const secret of secrets.map((s) => s.trim()).filter((s) => s.length >= 8)) {
    for (let i = 0; i + 8 <= secret.length; i++) {
      const piece = secret.slice(i, i + 8);
      for (let at = text.indexOf(piece); at !== -1; at = text.indexOf(piece, at + 1)) masked.fill(true, at, at + 8);
    }
  }
  let out = "";
  for (let i = 0; i < text.length; i++) {
    if (!masked[i]) out += text[i];
    else if (i === 0 || !masked[i - 1]) out += "[key]";
  }
  out = out.replace(/\s+/g, " ").trim();
  return out.length > 300 ? `${out.slice(0, 297)}…` : out;
}

/** A provider's answer read as JSON, or null. */
function json(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function status(code: number, text: string): string {
  const said = text.replace(/\s+/g, " ").trim().slice(0, 200);
  return said ? `HTTP ${code}: ${said}` : `HTTP ${code}`;
}

/** The Claude API: a one-token Messages call, since `/v1/models` answers a key whose organization holds no credit. */
async function probeAnthropic(key: string, fetcher: ProbeFetch): Promise<ProbeResult> {
  const res = await fetcher("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: ANTHROPIC_PROBE_MODEL, max_tokens: 1, messages: [{ role: "user", content: "hi" }] }),
  });
  if (res.status >= 200 && res.status < 300) return { accepted: true };
  const text = await res.text();
  const error = json(text)?.error as { type?: unknown; message?: unknown } | undefined;
  const type = typeof error?.type === "string" ? error.type : "";
  const message = typeof error?.message === "string" ? error.message : status(res.status, text);
  const refused =
    res.status === 401 ||
    res.status === 403 ||
    type === "authentication_error" ||
    type === "permission_error" ||
    type === "billing_error" ||
    /credit balance|billing/i.test(message);
  if (refused) return { accepted: false, reason: message };
  return { error: `Anthropic answered the probe with ${type || `HTTP ${res.status}`}: ${message}` };
}

/** AWS IAM credentials, as STS prints them (`{"Credentials":{…}}`) or flat. */
export function readAwsCredentials(
  value: string,
): { accessKeyId: string; secretAccessKey: string; sessionToken?: string } | { error: string } {
  const parsed = json(value.trim());
  const creds = (parsed?.Credentials ?? parsed) as Record<string, unknown> | null;
  const field = (name: string) => (typeof creds?.[name] === "string" ? (creds[name] as string).trim() : "");
  const accessKeyId = field("AccessKeyId");
  const secretAccessKey = field("SecretAccessKey");
  if (!accessKeyId || !secretAccessKey) {
    return { error: 'the saved value is not AWS credentials — paste them as {"Credentials":{"AccessKeyId":…,"SecretAccessKey":…}}' };
  }
  const sessionToken = field("SessionToken");
  return sessionToken ? { accessKeyId, secretAccessKey, sessionToken } : { accessKeyId, secretAccessKey };
}

/**
 * The inference profile Bedrock serves the probe's model through in a
 * Region: its geography's where one is known, global's otherwise. A
 * profile a Region does not offer is the probe's miss, not the key's.
 */
export function bedrockProbeModel(region: string): string {
  const geo = region.startsWith("eu-") ? "eu" : region.startsWith("us-") || region.startsWith("ca-") ? "us" : "global";
  return `${geo}.${BEDROCK_PROBE_MODEL}`;
}

/** AWS's error kinds that refuse the key or its account rather than the probe's request. */
const AWS_REFUSALS = new Set([
  "AccessDeniedException",
  "UnrecognizedClientException",
  "InvalidSignatureException",
  "IncompleteSignatureException",
  "ExpiredTokenException",
  "InvalidClientTokenId",
  "SignatureDoesNotMatch",
  "MissingAuthenticationTokenException",
  "NotAuthorized",
]);

/** Bedrock: a one-token InvokeModel in the ask's Region, on a bearer key or signed with SigV4. */
async function probeBedrock(
  region: string,
  auth: { bearer: string } | { sigv4: { accessKeyId: string; secretAccessKey: string; sessionToken?: string } },
  fetcher: ProbeFetch,
  now: Date,
): Promise<ProbeResult> {
  const host = `bedrock-runtime.${region}.amazonaws.com`;
  const path = `/model/${encodeURIComponent(bedrockProbeModel(region))}/invoke`;
  const body = JSON.stringify({
    anthropic_version: "bedrock-2023-05-31",
    max_tokens: 1,
    messages: [{ role: "user", content: "hi" }],
  });
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
  if ("bearer" in auth) headers.authorization = `Bearer ${auth.bearer}`;
  else Object.assign(headers, sigV4({ ...auth.sigv4, region, service: "bedrock", host, path, body, now }));
  const res = await fetcher(`https://${host}${path}`, { method: "POST", headers, body });
  if (res.status >= 200 && res.status < 300) return { accepted: true };
  const text = await res.text();
  const kind = (res.headers.get("x-amzn-errortype") ?? "").split(":")[0];
  const said = json(text);
  const message = typeof said?.message === "string" ? said.message : typeof said?.Message === "string" ? (said.Message as string) : status(res.status, text);
  if (AWS_REFUSALS.has(kind) || res.status === 401 || res.status === 403) {
    return { accepted: false, reason: kind ? `${kind}: ${message}` : message };
  }
  return { error: `AWS answered the probe with ${kind || `HTTP ${res.status}`}: ${message}` };
}

function sha256(data: string): string {
  return createHash("sha256").update(data, "utf8").digest("hex");
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

/**
 * AWS Signature Version 4 for one POST: the headers that sign it. The
 * canonical URI encodes the already-encoded path again, as every AWS
 * service but S3 expects.
 */
export function sigV4(opts: {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  region: string;
  service: string;
  host: string;
  path: string;
  body: string;
  now: Date;
}): Record<string, string> {
  const amzDate = opts.now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const day = amzDate.slice(0, 8);
  const payloadHash = sha256(opts.body);
  const signed: Record<string, string> = {
    "content-type": "application/json",
    host: opts.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    ...(opts.sessionToken ? { "x-amz-security-token": opts.sessionToken } : {}),
  };
  const names = Object.keys(signed).sort();
  const canonicalUri = opts.path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  const canonical = [
    "POST",
    canonicalUri,
    "",
    names.map((n) => `${n}:${signed[n]}\n`).join(""),
    names.join(";"),
    payloadHash,
  ].join("\n");
  const scope = `${day}/${opts.region}/${opts.service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${opts.secretAccessKey}`, day), opts.region), opts.service), "aws4_request");
  const signature = createHmac("sha256", key).update(toSign, "utf8").digest("hex");
  const { host: _host, ...headers } = signed;
  return {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${opts.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`,
  };
}
