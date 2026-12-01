import type { LoadBuild } from "../load-spec";
import type { Product } from "../domain/products";
import { log } from "../log";
import { opsHeard, tellOpsManager, type OpsTell } from "../ops-tell";
import { getSetting, setSetting } from "../store/bound/settings";
import { withStamp } from "../told-stamp";
import { soakBuildUnrunOpsTask } from "../wakes";

/**
 * The ops manager told once a staging place's build of a candidate's release
 * stands unrun (AFK-12618): staging itself kept it from running every try,
 * so `soak:build` holds the candidate and only a mend of staging, or an
 * override, moves it. Once for each place and version.
 *
 * The claim rides on the event as a `setting` stamp, as the proof key's does
 * (`proof-spend.ts`), so a restart that ends the woken ops manager before its
 * first turn puts it back, and the next load run's reading tells again.
 */

/** The setting that holds the version last told for `target`. */
export const buildToldKey = (target: string) => `soak_build_unrun_told:${target}`;

/** Tell the ops manager once of a build that couldn't run, where a load run on `target` reported one. Never throws. */
export async function tellBuildUnrun(product: Product, { target, version }: { target: string; version: string }, build: LoadBuild | null, { tell = tellOpsManager }: { tell?: OpsTell } = {}): Promise<void> {
  try {
    if (build?.state !== "unrun" || !product.rolesOn.includes("ops_manager")) return;
    const before = await getSetting(buildToldKey(target));
    if (before === version) return;
    // Claimed before the words, and given back where nobody heard them.
    await setSetting(buildToldKey(target), version);
    await tell(
      product.id,
      { key: `soak-build:${target}`, label: "Staging couldn't build the release" },
      async () => ({ message: soakBuildUnrunOpsTask(target, version), event: withStamp("soak_build_unrun", { target, version }, { kind: "setting", key: buildToldKey(target), value: version }) }),
      async (r) => {
        if (!opsHeard(r)) await setSetting(buildToldKey(target), before ?? "");
      },
    );
    log.info("soak", `${product.slug}'s ops manager told that ${target} couldn't build afk ${version.slice(0, 7)}'s release`);
  } catch (e) {
    log.warn("soak", `the ops manager wasn't told that ${target} couldn't build its release: ${(e as Error).message}`);
  }
}
