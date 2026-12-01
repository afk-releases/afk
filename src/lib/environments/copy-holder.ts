import type { Product } from "../domain/products";
import { getEnvironment } from "../store/bound/environments";
import { copiesOf, followedBranch } from "./copies";
import { doEnvironmentName } from "./do-name";

/**
 * Whose an environment is, for `run_in_copy` and `put_in_copy` alike
 * (AFK-4977, AFK-7610): a copy the session holds (`pinned_copy`, a Verify's
 * included), a copy following its todo's branches (`own_environment`,
 * whichever of the todo's sessions started it), and a `do-<ref>` of its todo
 * left from before AFK-5508. A leaf of its own so `.afk/guardrails.yaml`
 * holds this check without holding every change to `run_in_copy` (AFK-9707).
 */

export interface RunCommandCaller {
  sessionId: string;
  /** The todo's ref, where the session is a Do on it. */
  ref: string | null;
}

/** Why `env` is not the caller's to run a command in, or null where it is. */
export async function notYours(product: Product, env: string, caller: RunCommandCaller): Promise<string | null> {
  const copy = (await copiesOf(product.id)).find((c) => c.name === env);
  if (copy) {
    const held = copy.holder === `session:${caller.sessionId}`;
    const followed = !!caller.ref && !!copy.follows?.startsWith(followedBranch(caller.ref, ""));
    if (!held && !followed) return `${env} is not yours: you act only in a copy you hold, or your todo's own environment`;
    if (copy.state !== "deployed") return `${env} is ${copy.state}, not deployed: act there once own_environment or pinned_copy says it is deployed`;
    return null;
  }
  if (caller.ref && env === doEnvironmentName(caller.ref)) {
    const row = await getEnvironment(product.id, env);
    if (row?.state === "deployed") return null;
    if (row) return `${env} is ${row.state}, not deployed`;
  }
  return `${product.name} has no environment ${env} of yours: you act only in a copy you hold (pinned_copy) or your todo's own environment (own_environment)`;
}
