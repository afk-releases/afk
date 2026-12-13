import type { LoadBuild, LoadSetup } from "../load-spec";
import type { SoakBuildCause } from "../domain/chrome-status";
import type { PlatformText } from "../platform-text";
import type { Product } from "../domain/products";
import { log } from "../log";
import { opsHeard, tellOpsManager, type OpsTell } from "../ops-tell";
import { getSetting, setSetting } from "../store/bound/settings";
import { withStamp } from "../told-stamp";
import { soakBuildUnrunOpsTask, soakSetupUnrunOpsTask } from "../wakes";

/**
 * The ops manager told once a staging place's build of a candidate's release
 * stands unrun (AFK-12618): it reached no verdict, for the cause the load run
 * reported (`SoakBuildCause`: staging's own faults, a board never quiet, the
 * cell's agent never running the candidate's chart, or an image naming no
 * whole commit), so `soak:build` holds the candidate until a mend and a new
 * build, or an override, moves it. Once for each place and version.
 *
 * A staging place's run of afk's own setup (AFK-14021, `soak-setup.ts`) is
 * told the same way, once for each place and version, under keys of its own.
 *
 * The claim rides on the event as a `setting` stamp, as the proof key's does
 * (`proof-spend.ts`), so a restart that ends the woken ops manager before its
 * first turn puts it back, and the next load run's reading tells again.
 */

/** The setting that holds the version last told for `target`. */
export const buildToldKey = (target: string) => `soak_build_unrun_told:${target}`;
/** The setting that holds the version last told for `target`'s run of afk's setup (AFK-14021). */
export const setupToldKey = (target: string) => `soak_setup_unrun_told:${target}`;

/** What a tell is of: a place's build of the release, or its run of afk's setup (AFK-14021). */
interface UnrunKind {
  toldKey: (target: string) => string;
  item: (target: string) => { key: string; label: string };
  message: (target: string, version: string, cause: SoakBuildCause | null) => PlatformText;
  event: "soak_build_unrun" | "soak_setup_unrun";
  words: string;
}

const BUILD: UnrunKind = {
  toldKey: buildToldKey,
  item: (target) => ({ key: `soak-build:${target}`, label: "Staging couldn't build the release" }),
  message: soakBuildUnrunOpsTask,
  event: "soak_build_unrun",
  words: "build afk {v}'s release",
};

const SETUP: UnrunKind = {
  toldKey: setupToldKey,
  item: (target) => ({ key: `soak-setup:${target}`, label: "Staging couldn't run afk's setup" }),
  message: soakSetupUnrunOpsTask,
  event: "soak_setup_unrun",
  words: "run afk {v}'s setup",
};

/** Tell the ops manager once of a build that reached no verdict, with its cause, where a load run on `target` reported one. Never throws. */
export function tellBuildUnrun(product: Product, at: { target: string; version: string }, build: LoadBuild | null, opts: { tell?: OpsTell } = {}): Promise<void> {
  return tellUnrun(BUILD, { product, ...at, said: build }, opts);
}

/** Tell the ops manager once of a run of afk's setup that reached no verdict (AFK-14021), as {@link tellBuildUnrun} does a build. Never throws. */
export function tellSetupUnrun(product: Product, at: { target: string; version: string }, setup: LoadSetup | null | undefined, opts: { tell?: OpsTell } = {}): Promise<void> {
  return tellUnrun(SETUP, { product, ...at, said: setup ?? null }, opts);
}

/** What a load run on `target` said of the place's build or setup run at `version`. */
interface Unrun {
  product: Product;
  target: string;
  version: string;
  said: { state: string; cause?: SoakBuildCause | null } | null;
}

async function tellUnrun(kind: UnrunKind, { product, target, version, said }: Unrun, { tell = tellOpsManager }: { tell?: OpsTell }): Promise<void> {
  const what = kind.words.replace("{v}", version.slice(0, 7));
  try {
    if (said?.state !== "unrun" || !product.rolesOn.includes("ops_manager")) return;
    const before = await getSetting(kind.toldKey(target));
    if (before === version) return;
    // Claimed before the words, and given back where nobody heard them.
    await setSetting(kind.toldKey(target), version);
    await tell(
      product.id,
      kind.item(target),
      async () => ({ message: kind.message(target, version, said.cause ?? null), event: withStamp(kind.event, { target, version }, { kind: "setting", key: kind.toldKey(target), value: version }) }),
      async (r) => {
        if (!opsHeard(r)) await setSetting(kind.toldKey(target), before ?? "");
      },
    );
    log.info("soak", `${product.slug}'s ops manager told that ${target} couldn't ${what}`);
  } catch (e) {
    log.warn("soak", `the ops manager wasn't told that ${target} couldn't ${what}: ${(e as Error).message}`);
  }
}
