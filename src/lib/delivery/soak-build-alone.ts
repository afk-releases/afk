import type { EvidenceItem } from "../domain/declared-tools";
import type { Product } from "../domain/products";
import type { OpsSchedule } from "../ops-schedule-types";
import { opsHeard, tellOpsManager, type OpsTell } from "../ops-tell";
import { platformText, type PlatformText } from "../platform-text";
import { getSetting, setSetting } from "../store/bound/settings";
import type { SoakBuildReport } from "../store/soak-events";
import { withStamp } from "../told-stamp";
import { log } from "../log";

/**
 * The ops manager told once where `soak:build` alone keeps a candidate from
 * the step after its staging place (AFK-12646): every other line of the
 * step's evidence, judged afresh, has read met for {@link ALONE_MS}, and the
 * place's build of the candidate's release still holds it. Nothing else
 * says so, and a failed build or a fault in the limits' comparison would
 * stop every release past staging unseen.
 *
 * Read each tick of the promote sweep, whoever's `deliver:` line names the
 * step, so afk's own promotion, a prepared release's evaluation and a
 * person's Install now are covered alike; only where the ops manager is on
 * and an accepted `soak:` line names `build`. The first tick that reads it
 * alone is kept in a setting, cleared once it isn't alone or the candidate
 * moves. An `unrun` build is told already (`soak-build-tell.ts`), so it
 * tells nothing more here.
 *
 * Once for each step and version: claimed before the words and given back
 * where nobody heard them, the claim riding on the event as a `setting`
 * stamp, as `promote-stuck.ts`'s does.
 */

/** How long `soak:build` holds a candidate alone before the ops manager is told. */
export const ALONE_MS = 30 * 60 * 1000;

/** The setting that keeps when `soak:build` was first read alone on a step: `<version> <ISO time>`. */
export const aloneKey = (productId: string, target: string) => `soak_build_alone_since:${productId}/${target}`;

/** The setting that names the version last told for a step. */
export const aloneToldKey = (productId: string, target: string) => `soak_build_alone_told:${productId}/${target}`;

/** A step after a staging place whose `soak:` line names `build`, with the candidate the place runs. */
export interface BuildStep {
  /** The step the candidate would go to, such as `hub`. */
  target: string;
  /** The staging place it soaks on. */
  place: string;
  version: string;
}

export interface BuildAloneWorld {
  /** The accepted Ops policy's schedule. */
  schedule: (product: Product) => Promise<OpsSchedule | null>;
  /** Each step after a place `places` names, with the place's candidate, where the step doesn't already run it or a later one. */
  steps: (product: Product, places: ReadonlySet<string>) => Promise<BuildStep[]>;
  /** The step's evidence judged afresh at the version, or a string where it can't be judged. */
  evidence: (product: Product, step: { target: string; version: string }) => Promise<EvidenceItem[] | string>;
  /** The place's newest reported build of the version, from its passed load runs. */
  build: (productId: string, place: string, version: string) => Promise<SoakBuildReport | null>;
  /** The memory limit, in bytes, that the agent in the release train's cell said within 30 minutes. */
  trainLimit: (product: Product) => Promise<number | null>;
  tell?: OpsTell;
  now?: () => number;
}

/** Whether `soak:build` is the only unmet line of `evidence`. */
export function buildAlone(evidence: readonly EvidenceItem[]): EvidenceItem | null {
  const unmet = evidence.filter((e) => !e.met);
  return unmet.length > 0 && unmet.every((e) => e.key === "soak:build") ? unmet[0] : null;
}

/** One product's steps read, and the ops manager told where one has held alone long enough. Never throws. */
export async function tellBuildAlone(product: Product, world: BuildAloneWorld): Promise<void> {
  try {
    if (!product.rolesOn.includes("ops_manager")) return;
    const places = new Set((await world.schedule(product))?.soaks?.filter((s) => s.build).map((s) => s.target) ?? []);
    if (places.size === 0) return;
    for (const step of await world.steps(product, places)) await stepRead(product, step, world);
  } catch (e) {
    log.warn("soak", `the ops manager wasn't told whether soak:build alone holds a candidate on ${product.slug}: ${(e as Error).message}`);
  }
}

async function stepRead(product: Product, step: BuildStep, world: BuildAloneWorld): Promise<void> {
  const judged = await world.evidence(product, step);
  const line = typeof judged === "string" ? null : buildAlone(judged);
  const key = aloneKey(product.id, step.target);
  if (!line) return await forgetAlone(key);
  const since = await heldAlone(key, step.version, (world.now ?? Date.now)());
  if (since === null) return;
  const build = await world.build(product.id, step.place, step.version);
  // An unrun build is told already, by its cause (`soak-build-tell.ts`).
  if (build?.state === "unrun") return;
  await tellOnce(product, { ...step, since, line: line.label, ...figuresOf(build), trainLimit: await world.trainLimit(product) }, world.tell ?? tellOpsManager);
}

/** The building agent's limit and peak, as the build reported them, each null where it didn't. */
const figuresOf = (build: SoakBuildReport | null) => ({ limitBytes: build?.limitBytes ?? null, peakMib: build?.peakMib ?? null });

/** A spell alone forgotten, once `soak:build` isn't the only unmet line. */
async function forgetAlone(key: string): Promise<void> {
  if (await getSetting(key)) await setSetting(key, "");
}

/** When `soak:build` was first read alone at `version`, kept in the setting `key`, once that is {@link ALONE_MS} ago; null before then, the first read at a version starting the spell. */
async function heldAlone(key: string, version: string, now: number): Promise<string | null> {
  const [was, at] = ((await getSetting(key)) ?? "").split(" ");
  if (was !== version || !at) {
    await setSetting(key, `${version} ${new Date(now).toISOString()}`);
    return null;
  }
  return now - Date.parse(at) >= ALONE_MS ? at : null;
}

/** Tell the ops manager once for the step and version, claimed before the words and given back where nobody heard them. */
async function tellOnce(product: Product, words: BuildAloneWords, tell: OpsTell): Promise<void> {
  const told = aloneToldKey(product.id, words.target);
  const before = await getSetting(told);
  if (before === words.version) return;
  await setSetting(told, words.version);
  await tell(
    product.id,
    { key: `soak-build-alone:${words.target}`, label: "soak:build holds a candidate" },
    async () => ({ message: buildAloneOpsTask(words), event: withStamp("soak_build_alone", { target: words.target, place: words.place, version: words.version }, { kind: "setting", key: told, value: words.version }) }),
    async (r) => {
      if (!opsHeard(r)) await setSetting(told, before ?? "");
    },
  );
  log.info("soak", `${product.slug}'s ops manager told that soak:build alone has held afk ${words.version.slice(0, 7)} from ${words.target} since ${words.since}`);
}

const mib = (bytes: number | null) => (bytes === null ? "unsaid" : `${Math.round(bytes / 2 ** 20)} MiB`);

/** What the ops manager is told: the step, when `soak:build` was first read alone, its line, both limits in bytes and the peak in MiB, each null where unsaid. */
export interface BuildAloneWords extends BuildStep {
  since: string;
  line: string;
  limitBytes: number | null;
  trainLimit: number | null;
  peakMib: number | null;
}

/** The ops manager's words when `soak:build` alone has held a candidate from a step for {@link ALONE_MS}. */
export function buildAloneOpsTask(c: BuildAloneWords): PlatformText {
  return platformText(
    [
      `soak:build alone has kept afk ${c.version.slice(0, 7)} on ${c.place} from ${c.target} since ${c.since.slice(0, 16).replace("T", " ")} UTC: every other line of ${c.target}'s evidence reads met. Its line: ${c.line}`,
      `The building agent's memory limit: ${mib(c.limitBytes)}. The limit of the agent in the cell the release train builds in: ${mib(c.trainLimit)}. The building agent's peak: ${c.peakMib === null ? "unsaid" : `${c.peakMib} MiB`}.`,
      `Where the build failed or came near the train's limit, the candidate's cell agent may kill a release build in production, so leave soak:build holding it, read ${c.place}'s soak-build lines in its log and the agent in its cell with read_cell, and file what is wrong. Where the fault is in the reading itself (a limit unsaid, or the train's cell unheard), mend that; a person may override soak:build for this version only where the agent's change is proved some other way. You are told of each candidate and step once.`,
    ].join("\n\n"),
  );
}

/** The world the promote sweep reads it in: the accepted Ops policy, the chains and their candidates, the step judged as afk's promotion judges it, and the soak's own reads. */
export async function platformBuildAloneWorld(): Promise<BuildAloneWorld> {
  const [{ opsPolicyAcross }, { listDeliveryChains }, staging, { evidenceItemsNow }, { platformSoakWorld }] = await Promise.all([
    import("../ops-wakes"),
    import("../store/bound/chains"),
    import("./staging"),
    import("./deliver"),
    import("./soak-world"),
  ]);
  return {
    schedule: async (product) => (await opsPolicyAcross(product.id)).schedule,
    steps: async (product, places) => {
      const out: BuildStep[] = [];
      for (const chain of await listDeliveryChains(product.id)) {
        const steps = chain.spec.steps;
        for (let i = 1; i < steps.length; i++) {
          const place = steps[i - 1].target;
          if (!places.has(place)) continue;
          const ran = await staging.candidateOn(product.id, place);
          if (!ran || (await staging.runsPast(product.id, steps[i].target, ran.version, staging.descendsIn(product, chain)))) continue;
          out.push({ target: steps[i].target, place, version: ran.version });
        }
      }
      return out;
    },
    evidence: async (product, step) => {
      const judged = await evidenceItemsNow(product, step);
      return typeof judged === "string" ? judged : judged.evidence;
    },
    build: async (productId, place, version) =>
      (await platformSoakWorld.events(productId, place, version)).filter((e) => e.kind === "load" && e.state === "passed" && e.build).at(-1)?.build ?? null,
    trainLimit: (product) => platformSoakWorld.trainAgentLimit(product),
  };
}
