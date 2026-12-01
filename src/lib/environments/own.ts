import type { ClockSpec } from "../clock";
import { getEnvironment, listEnvironments } from "../store/bound/environments";
import { getTodo, listProducts } from "../store/bound/products";
import type { Product } from "../domain/products";
import { removeEnvironmentNow } from "./deploy";
import { copiesOf, endCopy, followedBranch, startFollowingCopy, type PinnedCopy } from "./copies";
import { isCopy } from "./spec";
import { doEnvironmentName } from "./do-name";
export { doEnvironmentName } from "./do-name";
export { cellBudgetFull, liveInCell } from "./cell-budget";
import { log } from "../log";

/**
 * A Do's own environment (AFK-814, added by AFK-630 on the user's word): a
 * Do proves its change before it lands, on an environment of its own at its
 * branch's head, so no Do's proof depends on integration standing still.
 *
 * Since AFK-5508 it is a copy (`copies.ts`), one environment primitive: a
 * cluster copy held by the Do that follows its branch, redeployed at each
 * new head, named, admitted, signed in to and ended as copies are. It goes
 * once the Do's landing lands (`tearDownOwn`), and by the copies' clock once
 * the Do rests or parks on anything but its own Verify or landing, once its
 * todo closes or leaves Activity, or at a copy's most age.
 *
 * Before it, a Do's own environment was `do-<ref>`: integration's values as
 * they are, its sessions on the keyed account. One left from before goes as
 * it always did, once its Do has ended for good (`sweepOwnEnvironments`).
 */

function refOf(env: string): string {
  return env.slice("do-".length).toUpperCase();
}

/** Deploy, follow or re-aim a Do's own environment at its branch's head, and wait up to `waitMs` for it. */
export async function ownEnvironment(product: Product, ref: string, branch: string, sessionId: string, waitMs = 20 * 60_000): Promise<PinnedCopy> {
  const own = await startFollowingCopy(product, ref, branch, `session:${sessionId}`, { waitMs });
  const next =
    own.state === "deployed"
      ? "Prove your change there, then land. It follows your branch: a redeploy starts within about a minute of each push, or of a redeploy under way ending, and until it ends the copy may still serve the commit before. After a push, call own_environment again, and drive the copy only once it answers `deployed` at your new head's `sha`. It goes once the landing lands, or once you rest or park on anything but your Verify or landing, and your next call makes it again."
      : own.state === "deploying"
        ? `still ${own.step ?? "deploying"}: call own_environment again with the same branch to keep waiting`
        : undefined;
  return { ...own, ...(next ? { next } : {}) };
}

/**
 * Take a Do's own environment down, if it has one: its following copies (any
 * session's on the todo, since a todo's Dos follow only `s/<ref>/`), and a
 * `do-<ref>` left from before, each with its Mac agent (AFK-1683), whose VM
 * its Mac deletes.
 */
export async function tearDownOwn(product: Product, ref: string): Promise<boolean> {
  const prefix = followedBranch(ref, "");
  let ended = false;
  for (const copy of (await copiesOf(product.id)).filter((c) => c.follows?.startsWith(prefix))) {
    if (await endCopy(product, copy.name)) {
      ended = true;
      log.info("environments", `${product.slug} ${copy.name}, ${ref}'s own, torn down`);
    }
  }
  const env = doEnvironmentName(ref);
  const { closeEnvironmentAgents } = await import("../mac-service/env-agent");
  if ((await closeEnvironmentAgents(product, env)) > 0) log.info("environments", `${product.slug} ${env}'s Mac agent stopped`);
  if (!(await getEnvironment(product.id, env))) return ended;
  await removeEnvironmentNow(product, env);
  log.info("environments", `${product.slug} ${env} torn down`);
  return true;
}

/** Every `do-<ref>` left from before AFK-5508 whose Do has ended for good: its todo closed, or off Activity. */
export async function sweepOwnEnvironments(): Promise<void> {
  for (const product of await listProducts()) {
    for (const row of await listEnvironments(product.id)) {
      // A pinned copy is a `do-` name but no todo's: the copies clock ends it (AFK-1851).
      if (!row.name.startsWith("do-") || isCopy(row.name) || row.state === "deploying") continue;
      // A todo that isn't there is null; a read that fails says nothing, so it keeps the environment.
      const todo = await getTodo(refOf(row.name)).then(
        (t) => ({ t }),
        (e: Error) => (log.warn("environments", `${product.slug} ${row.name} kept, since its todo couldn't be read: ${e.message}`), null),
      );
      if (!todo || (todo.t && todo.t.state === "open" && todo.t.onActivityAt)) continue;
      await tearDownOwn(product, refOf(row.name)).catch((e) =>
        log.warn("environments", `${product.slug} ${row.name} wasn't torn down: ${(e as Error).message}`),
      );
    }
  }
}

/** The clock of Dos' own environments left from before: every ten minutes. */
export const ownEnvironmentsClock: ClockSpec = {
  name: "own environments sweep",
  everyMs: 10 * 60_000,
  first: 10 * 60_000,
  tick: () => sweepOwnEnvironments(),
};
