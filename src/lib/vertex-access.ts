import type { ModelServed } from "./bedrock-access";

/**
 * Agent Platform's own part of Check (AFK-1073). Its catalogue lists the 5.x
 * models with auto mode whether or not the project may call them, and a new
 * project has no Claude quota at all: every turn is refused with 429
 * "Quota exceeded … per_base_model", which the CLI retries for minutes as if
 * it were throttling (*Providers*). So Check asks the project itself: one
 * `rawPredict` of one token per mapped model, with an access token from the
 * account's own sign-in, and names a model without quota as that.
 */

type Fetch = typeof fetch;

/** The publisher model's endpoint, as the CLI builds it from `CLOUD_ML_REGION`. */
export function vertexEndpoint(project: string, region: string, model: string): string {
  const host = region === "global" ? "aiplatform.googleapis.com" : `${region}-aiplatform.googleapis.com`;
  return `https://${host}/v1/projects/${project}/locations/${region}/publishers/anthropic/models/${model}:rawPredict`;
}

/** "Quota exceeded …": a project's quota, which waiting doesn't clear. */
const NO_QUOTA = /quota/i;

/** "Access to this model requires data sharing to be enabled for publisher 'anthropic'". */
const DATA_SHARING = /requires data sharing/i;

/** Whether the project is served `model` in `region`, and if not why. */
export async function vertexModelServed(
  accessToken: string,
  project: string,
  region: string,
  model: string,
  doFetch: Fetch = fetch,
): Promise<ModelServed> {
  const res = await doFetch(vertexEndpoint(project, region, model), {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ anthropic_version: "vertex-2023-10-16", max_tokens: 1, messages: [{ role: "user", content: "Reply OK." }] }),
    signal: AbortSignal.timeout(20_000),
  });
  if (res.ok) return { served: true, reason: null, refusedCredential: false };
  const text = await res.text();
  let message = `HTTP ${res.status}`;
  try {
    const err = (JSON.parse(text) as { error?: { message?: unknown } } | { error?: { message?: unknown } }[]);
    const e = Array.isArray(err) ? err[0]?.error : err.error;
    if (typeof e?.message === "string") message = e.message;
  } catch {
    // Not JSON: the status says enough.
  }
  if (res.status === 429 && NO_QUOTA.test(message)) {
    return { served: false, reason: `the project has no quota for it in ${region}. Google grants Claude quota on request`, refusedCredential: false };
  }
  // A model Google gates behind a project setting, not the credential: Fable
  // answers 403 until the project shares data with its publisher (AFK-1073).
  if (res.status === 403 && DATA_SHARING.test(message)) {
    return {
      served: false,
      reason: "the project doesn't share data with Anthropic, which Google requires for this model (setPublisherModelConfig)",
      refusedCredential: false,
    };
  }
  if (res.status === 404) {
    return { served: false, reason: `Agent Platform in ${region} has no model ${model}, or it isn't enabled in Model Garden`, refusedCredential: false };
  }
  return { served: false, reason: message, refusedCredential: res.status === 401 || res.status === 403 };
}
