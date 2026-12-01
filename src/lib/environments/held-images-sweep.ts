import type { ClockSpec } from "../clock";
import { askCell } from "../cells/ask";
import { heldDigestTag } from "../cells/release";
import type { EnvHoldArgs, EnvHoldResult } from "../cells/types";
import type { Product } from "../domain/products";
import type { ProductEnvironment } from "../domain/releases";
import { log } from "../log";
import { listEnvironments } from "../store/bound/environments";
import { listProducts } from "../store/bound/products";
import { placeOfClientNow } from "./place";
import { runsItsImages } from "./taken-down";

/**
 * Images a product's environments built for themselves, held in the cell's
 * Zot while they run them (AFK-10882). A deploy builds each image its
 * product declares into `products/<slug>/env-<name>`, and its pods pull it
 * by digest; Zot's retention keeps only the newest `zot.keepTags` of each
 * repository there, and its GC deletes an untagged image once it is
 * `zot.untaggedDelay` old, so a pod made again on a fresh node could no
 * longer pull it. So this clock asks the cell serving each product's
 * client to tag every such image a row still runs (`runsItsImages`) by
 * {@link heldDigestTag}, which the retention counts apart, and to take every
 * other `_held-` tag in the product's `env-*` repositories off (`env-hold`).
 * A torn-down environment's images lose their tag at the next tick, and
 * Zot's GC takes them then.
 */

/**
 * Every 10 minutes: far inside `untaggedDelay` (2h in Dev Squad's cell, 3h
 * in the chart), so an image ten newer builds pass is tagged before Zot's GC
 * can take it, unless its push is already older than the delay.
 */
export const HELD_IMAGES_EVERY_MS = 10 * 60_000;
/** How long one product's ask waits on its cell's agent (rule 2.37): a few Zot reads and writes, and its catalog. */
export const ENV_HOLD_MS = 2 * 60_000;
/**
 * How long a set the agent answered stands before it is asked again
 * unchanged: a tag Zot's retention took while a cell's Zot restarted into
 * a policy that keeps it, or one a restart of this hub forgot, is put back.
 */
export const HELD_IMAGES_MEMO_MS = 60 * 60_000;

/** An image a product's environment built for itself, as its row names it. */
const ENV_IMAGE = /^[^/@]+\/products\/[^/@]+\/env-[^/@]+@sha256:[0-9a-f]{64}$/;

/** What a product's rows hold under its `env-*` repositories: each image a row still runs or asked to install, with the tag it is held by, sorted. */
export function heldEnvImages(rows: Pick<ProductEnvironment, "state" | "output" | "images" | "installs">[]): EnvHoldArgs["images"] {
  // Each set its deploys asked the cell to install too, which a failed, interrupted or superseded redeploy leaves running (AFK-11168).
  const named = (r: (typeof rows)[number]) => [...Object.values(r.images ?? {}), ...(r.installs ?? []).flatMap((s) => Object.values(s.images))];
  const refs = new Set(rows.filter(runsItsImages).flatMap((r) => named(r).filter((ref) => ENV_IMAGE.test(ref))));
  return [...refs].sort().map((ref) => ({ ref, tag: heldDigestTag(ref.slice(ref.indexOf("@") + 1)) }));
}

/** How the clock reaches the products, the rows and the cells: swapped in a test. */
export interface HeldImagesReach {
  products: () => Promise<Product[]>;
  rows: (productId: string) => Promise<ProductEnvironment[]>;
  cellOf: (product: Product) => Promise<string | null>;
  ask: (cellId: string, args: EnvHoldArgs) => Promise<EnvHoldResult>;
}

const realReach: HeldImagesReach = {
  products: () => listProducts("active"),
  rows: (id) => listEnvironments(id),
  cellOf: async (p) => {
    const place = await placeOfClientNow(p.clientId);
    return place.kind === "cell" ? place.cellId : null;
  },
  ask: (cellId, args) => askCell(cellId, { action: "env-hold", args }, ENV_HOLD_MS),
};

/** What this process last had each cell's agent hold for a product, and when; and each cell whose agent refused the task. */
export interface HeldImagesMemo {
  asked: Map<string, { set: string; at: number }>;
  refused: Set<string>;
}

const memo: HeldImagesMemo = { asked: new Map(), refused: new Set() };

/**
 * One tick: each product in turn, its held images asked of the cell serving
 * its client where they differ from what that cell last answered for it, or
 * that answer is {@link HELD_IMAGES_MEMO_MS} old. A set is recorded only on
 * the agent's answer with nothing failed, so a timeout, an error or a
 * refusal asks again next tick. An agent that predates `env-hold` keeps
 * today's retention, which the line says once per cell for this process.
 * Answers each product's line.
 */
export async function holdEnvironmentImages(now: number = Date.now(), reach: HeldImagesReach = realReach, seen: HeldImagesMemo = memo): Promise<string[]> {
  const lines: string[] = [];
  for (const product of await reach.products()) {
    const cellId = await reach.cellOf(product);
    const line = cellId ? await holdIn(product, cellId, heldEnvImages(await reach.rows(product.id)), { now, reach, seen }) : null;
    if (!line) continue;
    if (line.includes("✗")) log.warn("environments", line);
    else log.info("environments", line);
    lines.push(line);
  }
  return lines;
}

/** One product's held images asked of its cell, unless the cell answered the same set within the hour: the line, null where there is nothing to say. */
async function holdIn(product: Product, cellId: string, images: EnvHoldArgs["images"], { now, reach, seen }: { now: number; reach: HeldImagesReach; seen: HeldImagesMemo }): Promise<string | null> {
  const key = `${cellId}/${product.id}`;
  const set = images.map((i) => i.ref).join("\n");
  if (stillStands(seen.asked.get(key), set, now)) return null;
  const r = await reach.ask(cellId, { clientId: product.clientId, product: product.slug, images }).catch((e: Error) => e);
  if (r instanceof Error) return refusedLine(product.slug, cellId, r, seen);
  seen.refused.delete(cellId);
  if (r.failed.length === 0) seen.asked.set(key, { set, at: now });
  return heldLine(product.slug, r);
}

/** Whether the cell answered this same set within {@link HELD_IMAGES_MEMO_MS} of `now`. */
function stillStands(last: { set: string; at: number } | undefined, set: string, now: number): boolean {
  if (!last) return false;
  return last.set === set && now - last.at < HELD_IMAGES_MEMO_MS;
}

/** What a cell's answer says, null where it put nothing on, took nothing off and names nothing. */
function heldLine(slug: string, r: EnvHoldResult): string | null {
  const parts = [
    ...(r.kept || r.untagged ? [`held ${r.kept} of its environments' images in its cell's Zot, and took ${r.untagged} _held- tags off images none runs`] : []),
    ...r.gone.map((ref) => `✗ ${ref} is gone from its cell's Zot, so its environment can't pull it on a node that hasn't already`),
    ...r.failed.map((f) => `✗ not held: ${f}`),
    ...(r.elsewhere.length ? [`${r.elsewhere.length} named on another cell's host, which no longer serves it, left as they are`] : []),
  ];
  return parts.length ? `${slug}: ${parts.join("; ")}` : null;
}

/** Why an ask held nothing; an agent's refusal of the task said once per cell for this process, and null after. */
function refusedLine(slug: string, cellId: string, e: Error, seen: HeldImagesMemo): string | null {
  const why = e.message.split("\n")[0];
  if (!/no such task: env-hold/.test(why)) return `✗ ${slug}: its environments' images weren't held: ${why}`;
  if (seen.refused.has(cellId)) return null;
  seen.refused.add(cellId);
  return `✗ ${slug}: held none of its environments' images, since its cell's agent predates env-hold (${why}), so Zot's retention takes an image ten newer builds of its repository pass, as before`;
}

/** The held images' clock: on the hub's leader, which deploys environments, every {@link HELD_IMAGES_EVERY_MS}. */
export const heldImagesClock: ClockSpec = {
  name: "environments' held images sweep",
  everyMs: HELD_IMAGES_EVERY_MS,
  on: "hub",
  first: 2 * 60_000,
  tick: () => holdEnvironmentImages(),
};
