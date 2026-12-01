import type { AccountSecret } from "./account-token";
import type { ModelServed } from "./bedrock-access";

/**
 * Foundry's own part of Check (AFK-841). A Foundry account's models are its
 * resource's deployments, named in the model map, and the CLI's catalogue
 * lists every model Foundry has whether or not the resource deploys it, so
 * Check asks the resource itself: one Messages call of one token per mapped
 * deployment, with the account's key as `x-api-key`, as the CLI sends it.
 * A deployment that doesn't exist answers 404 `DeploymentNotFound`, and a
 * refused key 401 (*Providers*).
 */

type Fetch = typeof fetch;

/** The resource's Anthropic endpoint, as the CLI builds it from `ANTHROPIC_FOUNDRY_RESOURCE`. */
export function foundryEndpoint(resource: string): string {
  return `https://${resource}.services.ai.azure.com/anthropic/v1/messages`;
}

/** Whether the resource serves the deployment `model`, and if not why. */
export async function deploymentServed(
  secret: AccountSecret,
  resource: string,
  model: string,
  doFetch: Fetch = fetch,
): Promise<ModelServed> {
  const res = await doFetch(foundryEndpoint(resource), {
    method: "POST",
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": secret.apiKey.trim() },
    body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: "user", content: "Reply OK." }] }),
    signal: AbortSignal.timeout(20_000),
  });
  if (res.ok) return { served: true, reason: null, refusedCredential: false };
  const text = await res.text();
  let code = "";
  let message = `HTTP ${res.status}`;
  try {
    const err = (JSON.parse(text) as { error?: { code?: unknown; message?: unknown } }).error;
    if (typeof err?.code === "string") code = err.code;
    if (typeof err?.message === "string") message = err.message;
  } catch {
    // Not JSON: the status says enough.
  }
  if (res.status === 404 || code === "DeploymentNotFound") {
    return { served: false, reason: `the resource ${resource} has no deployment named ${model}`, refusedCredential: false };
  }
  return { served: false, reason: message, refusedCredential: res.status === 401 || res.status === 403 };
}
