import { createHash, createHmac } from "node:crypto";
import type { AccountSecret } from "./account-token";

/**
 * Bedrock's own part of Check (AFK-841): what the CLI's catalogue can't say.
 * Under `eu.*` pins the catalogue lists every 5.x model with auto mode
 * whether or not Bedrock serves it to this AWS account, and a model it
 * doesn't serve is refused with a 403 the CLI reports as
 * `authentication_failed`, the same as a refused key (*Providers*). So Check
 * asks Bedrock directly:
 * - **Is each mapped model served?** One Converse call of one output token.
 * - **Why not?** `GetFoundationModelAvailability`, whose
 *   `agreementAvailability` says whether the model's agreement is accepted in
 *   this account. AFK-838's account read `AVAILABLE` there and was still
 *   refused, so an accepted agreement is reported as that, not as served.
 * - **Where does a refused API key work?** A Bedrock API key from an AWS
 *   "project" account works only in the project's home Region, where AWS's
 *   own SCP admits bearer tokens. Check names it, by asking each Region.
 *
 * Signed as the CLI is: SigV4 with the account's IAM keys, or the API key as
 * a bearer token, or for a keyless account (AFK-1073) SigV4 with the session
 * its role was assumed into (`keyless-exchange.ts`). Never the AWS credential
 * chain.
 */

/** Regions with Bedrock, asked in turn for a refused API key's home Region. */
export const BEDROCK_REGIONS = [
  "eu-north-1", "eu-west-1", "eu-west-2", "eu-west-3", "eu-central-1", "eu-central-2", "eu-south-1", "eu-south-2",
  "us-east-1", "us-east-2", "us-west-2", "ca-central-1", "sa-east-1",
  "ap-northeast-1", "ap-northeast-2", "ap-northeast-3", "ap-south-1", "ap-south-2",
  "ap-southeast-1", "ap-southeast-2", "ap-southeast-3", "ap-southeast-4", "me-central-1", "il-central-1",
];

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const hmac = (k: string | Buffer, s: string) => createHmac("sha256", k).update(s).digest();
/** RFC 3986, as SigV4 wants each path segment. */
const encode = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export interface BedrockAnswer {
  status: number;
  body: Record<string, unknown>;
}

type Fetch = typeof fetch;

/**
 * One call to Bedrock in a Region: `bedrock` (the control plane) or
 * `bedrock-runtime`. Path segments are given raw: a model ID's colon is
 * encoded once on the wire and twice in the signature, as SigV4 has it for
 * every service but S3.
 */
export async function bedrockCall(
  secret: AccountSecret,
  region: string,
  service: "bedrock" | "bedrock-runtime",
  method: "GET" | "POST",
  segments: string[],
  body?: unknown,
  doFetch: Fetch = fetch,
): Promise<BedrockAnswer> {
  const host = `${service}.${region}.amazonaws.com`;
  const wirePath = `/${segments.map(encode).join("/")}`;
  const payload = body === undefined ? "" : JSON.stringify(body);
  const headers: Record<string, string> = { "content-type": "application/json" };
  const bearer = secret.bearerToken?.trim();
  if (bearer) {
    headers.authorization = `Bearer ${bearer}`;
  } else {
    const amzDate = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
    const day = amzDate.slice(0, 8);
    // A keyless account's assumed role (AFK-1073) is a session, which signs with its token too.
    const session = secret.sessionToken?.trim();
    const signed: Record<string, string> = {
      "content-type": "application/json",
      host,
      "x-amz-date": amzDate,
      ...(session ? { "x-amz-security-token": session } : {}),
    };
    const names = Object.keys(signed).sort();
    const canonicalPath = `/${segments.map((s) => encode(encode(s))).join("/")}`;
    const canonical = [method, canonicalPath, "", names.map((n) => `${n}:${signed[n]}\n`).join(""), names.join(";"), sha(payload)].join("\n");
    const scope = `${day}/${region}/bedrock/aws4_request`;
    const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha(canonical)].join("\n");
    const key = hmac(hmac(hmac(hmac(`AWS4${secret.secretAccessKey.trim()}`, day), region), "bedrock"), "aws4_request");
    headers["x-amz-date"] = amzDate;
    if (session) headers["x-amz-security-token"] = session;
    headers.authorization =
      `AWS4-HMAC-SHA256 Credential=${secret.accessKeyId.trim()}/${scope}, SignedHeaders=${names.join(";")}, ` +
      `Signature=${createHmac("sha256", key).update(toSign).digest("hex")}`;
  }
  const res = await doFetch(`https://${host}${wirePath}`, {
    method,
    headers,
    body: payload || undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    parsed = { message: text.slice(0, 200) };
  }
  return { status: res.status, body: parsed };
}

/** An answer's message, wherever Bedrock put it. */
export function bedrockMessage(answer: BedrockAnswer): string {
  const m = answer.body.message ?? answer.body.Message;
  return typeof m === "string" ? m : `HTTP ${answer.status}`;
}

/** The foundation model behind an inference profile: `eu.anthropic.claude-haiku-5-5` is `anthropic.claude-haiku-5-5`. */
export function foundationModelId(id: string): string {
  return id.replace(/^(eu|us|apac|global|us-gov|jp|au|ca)\./, "");
}

/** What Bedrock said about serving one model to this account. */
export interface ModelServed {
  served: boolean;
  /** Why not, in words for Settings. Null where served, or where the call itself failed. */
  reason: string | null;
  /** The refusal reads as a refused credential rather than an unserved model. */
  refusedCredential: boolean;
}

/** "is not available for this account": the model, not the credential. */
const NOT_SERVED = /not available for this account|don't have access to the model/i;

/** Whether this account is served `modelId`, and if not why: one Converse call of one token, then its agreement. */
export async function modelServed(
  secret: AccountSecret,
  region: string,
  modelId: string,
  doFetch: Fetch = fetch,
): Promise<ModelServed> {
  const answer = await bedrockCall(
    secret,
    region,
    "bedrock-runtime",
    "POST",
    ["model", modelId, "converse"],
    { messages: [{ role: "user", content: [{ text: "Reply OK." }] }], inferenceConfig: { maxTokens: 1 } },
    doFetch,
  );
  if (answer.status === 200) return { served: true, reason: null, refusedCredential: false };
  const message = bedrockMessage(answer);
  if (answer.status === 400 || answer.status === 404) {
    return { served: false, reason: `Bedrock in ${region} has no model ${modelId} (${message})`, refusedCredential: false };
  }
  if (answer.status !== 403 || !NOT_SERVED.test(message)) {
    return { served: false, reason: message, refusedCredential: answer.status === 401 || answer.status === 403 };
  }
  const agreement = await modelAgreement(secret, region, modelId, doFetch).catch(() => null);
  if (agreement === "NOT_AVAILABLE") {
    return {
      served: false,
      reason: `its model agreement isn't accepted in this AWS account. Accept it in the Bedrock console's Model catalog`,
      refusedCredential: false,
    };
  }
  return {
    served: false,
    reason:
      agreement === "AVAILABLE"
        ? `AWS answers that it isn't available for this account, though its agreement is accepted. That is AWS's to grant`
        : `AWS answers that it isn't available for this account`,
    refusedCredential: false,
  };
}

/** `agreementAvailability.status` for a model, or null where Bedrock didn't say. */
export async function modelAgreement(
  secret: AccountSecret,
  region: string,
  modelId: string,
  doFetch: Fetch = fetch,
): Promise<string | null> {
  const answer = await bedrockCall(
    secret,
    region,
    "bedrock",
    "GET",
    ["foundation-model-availability", foundationModelId(modelId)],
    undefined,
    doFetch,
  );
  if (answer.status !== 200) return null;
  const agreement = answer.body.agreementAvailability as { status?: unknown } | undefined;
  return typeof agreement?.status === "string" ? agreement.status : null;
}

/**
 * The Region a Bedrock API key works in, where its own Region refused it:
 * the first other Region whose `ListFoundationModels` takes the key. Null
 * where none does, so the key itself is refused.
 */
export async function apiKeyHomeRegion(
  secret: AccountSecret,
  refusedIn: string,
  doFetch: Fetch = fetch,
): Promise<string | null> {
  const others = BEDROCK_REGIONS.filter((r) => r !== refusedIn);
  const answers = await Promise.all(
    others.map((region) =>
      bedrockCall(secret, region, "bedrock", "GET", ["foundation-models"], undefined, doFetch)
        .then((a) => (a.status === 200 ? region : null))
        .catch(() => null),
    ),
  );
  return answers.find((r) => r !== null) ?? null;
}

/**
 * Where a mapped model's calls may go (AFK-2152): the Regions its inference
 * profile routes to, read from `GetInferenceProfile` and named by each
 * model ARN's Region. A bare model ID (`anthropic.…`) has no profile, so
 * Bedrock answers 400 or 404 and its calls stay in the Region called. Null
 * where Bedrock didn't say, so the caller judges the ID by its prefix
 * instead, as a spawn does.
 */
export async function profileDestinations(
  secret: AccountSecret,
  region: string,
  modelId: string,
  doFetch: Fetch = fetch,
): Promise<string[] | null> {
  const answer = await bedrockCall(secret, region, "bedrock", "GET", ["inference-profiles", modelId], undefined, doFetch);
  // Only a bare ID has no profile: a prefixed one Bedrock refuses is judged by its prefix.
  if ((answer.status === 400 || answer.status === 404) && modelId.startsWith("anthropic.")) return [region];
  if (answer.status !== 200) return null;
  const models = Array.isArray(answer.body.models) ? (answer.body.models as { modelArn?: unknown }[]) : [];
  const regions = models.flatMap((m) => {
    const arn = typeof m.modelArn === "string" ? m.modelArn : "";
    const at = arn.split(":")[3];
    return at ? [at] : [];
  });
  return regions.length > 0 ? [...new Set(regions)] : null;
}
