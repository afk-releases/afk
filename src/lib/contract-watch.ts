import type { Product } from "./domain/products";
import { refusedForGood } from "./domain/sessions";
import { type Relationship, type RelationshipRelease, type RelationshipWatch } from "./domain/relationships";
import { getProduct } from "./store/bound/products";
import { setRelationshipWatch, watchedRelationships } from "./store/bound/relationships";
import { bareRepoPath } from "./git-remote";
import { mirrorFetched } from "./mirror";
import { contractIsUrl, globMatches } from "./relationships";
import { run } from "./run-command";
import { withStamp } from "./told-stamp";
import { architectReleaseTask } from "./wakes";
import type { PlatformText } from "./platform-text";
import { sessionFactory } from "./session-factories";
import { log } from "./log";

/**
 * Contracts on an unmanaged product, watched (AFK-2660, U12 of AFK-2418's
 * plan). A product another team runs has no role afk can consult before it
 * changes what it gives, so afk reads its mirror instead: for each
 * relationship naming a release ref, the newest release in the provider's
 * mirrored repo, and where that is past the consumer's pin, the consumer's
 * architect is told once, to say what the release means and file on its
 * own product where there is work.
 *
 * - **With tags,** a release is a tag the relationship's glob matches,
 *   ordered by version as git's `v:refname` orders them.
 * - **With main,** a release is a commit on the mirror's default branch
 *   that changes the contract's path, so a commit elsewhere wakes nobody.
 * - **Once:** the watch keeps the release it woke the architect for, so the
 *   next sweep, and any after it, wakes nobody for the same newest release.
 *   The stamp rides the wake's event, so a restart that ends the session
 *   before its first turn puts it back (`lost-tells.ts`).
 */

/** How git's `versioncmp` orders two names: runs of digits by their value, everything else by character. */
export function versionCompare(a: string, b: string): number {
  const parts = (s: string) => s.match(/\d+|\D+/g) ?? [];
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    const x = pa[i];
    const y = pb[i];
    if (x === y) continue;
    const dx = /^\d/.test(x);
    const dy = /^\d/.test(y);
    if (dx && dy) {
      const d = Number(x) - Number(y);
      if (d !== 0) return d;
      continue;
    }
    return x < y ? -1 : 1;
  }
  return pa.length - pb.length || (a < b ? -1 : a > b ? 1 : 0);
}

/** What one read of a mirror found: the newest release, when it came out, the releases between it and the pin, and whether it is past the pin. */
export interface ReleaseReading {
  newest: string;
  newestAt: string;
  between: string[];
  contractChanged: boolean | null;
  past: boolean;
}

const git = (args: string[], bare: string) => run("git", args, bare, undefined, 60_000);

/**
 * Read a mirror's releases against a pin. Null where it has none: no tag
 * the glob matches, or no commit on the default branch changing the
 * contract.
 */
export async function readReleases(bare: string, release: RelationshipRelease, pin: string, contract: string): Promise<ReleaseReading | null> {
  const path = contract && !contractIsUrl(contract) ? contract.replace(/^\/+/, "") : "";
  if (release.ref === "main") {
    if (!path) return null;
    const last = await git(["log", "-1", "--format=%H%x09%cI", "HEAD", "--", path], bare);
    if (!last.ok || !last.stdout) return null;
    const [newest, newestAt] = last.stdout.split("\t");
    const pinned = await git(["rev-parse", "--verify", "-q", `${pin}^{commit}`], bare);
    // A pin the mirror doesn't hold is behind whatever it does.
    if (!pinned.ok) return { newest, newestAt, between: [], contractChanged: true, past: true };
    const pinHash = pinned.stdout;
    const behind = newest === pinHash || (await git(["merge-base", "--is-ancestor", newest, pinHash], bare)).ok;
    if (behind) return { newest, newestAt, between: [], contractChanged: false, past: false };
    const since = await git(["log", "--reverse", "--format=%H", `${pinHash}..HEAD`, "--", path], bare);
    const between = since.ok ? since.stdout.split("\n").filter((h) => h && h !== newest) : [];
    return { newest, newestAt, between, contractChanged: true, past: true };
  }
  const listed = await git(["for-each-ref", "--format=%(refname:strip=2)%09%(creatordate:iso-strict)", "refs/tags"], bare);
  if (!listed.ok) return null;
  const tags = listed.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [name, at] = line.split("\t");
      return { name, at };
    })
    .filter((t) => globMatches(release.pattern, t.name))
    .sort((a, b) => versionCompare(a.name, b.name));
  if (tags.length === 0) return null;
  const newest = tags[tags.length - 1];
  const past = versionCompare(newest.name, pin) > 0;
  const between = past ? tags.filter((t) => versionCompare(t.name, pin) > 0 && t.name !== newest.name).map((t) => t.name) : [];
  let contractChanged: boolean | null = null;
  if (path && past) {
    const diff = await git(["diff", "--name-only", `refs/tags/${pin}`, `refs/tags/${newest.name}`, "--", path], bare);
    contractChanged = diff.ok ? diff.stdout.length > 0 : null;
  } else if (!past) contractChanged = false;
  return { newest: newest.name, newestAt: newest.at, between, contractChanged, past };
}

/** How the sweep's words went: as `tellRole` settles them. */
export type ReleaseTold = "told" | "woke" | "saved" | "dropped";

/** What the sweep needs of the world beyond the store and the mirror — the suite stands in for it. */
export interface ContractWorld {
  /** Tell the consumer's architect, the stamp riding the event. */
  tell: (consumerId: string, key: string, message: PlatformText, event: { type: "contract_release"; payload: unknown }) => Promise<ReleaseTold>;
}

export const contractWorld: ContractWorld = {
  tell: async (consumerId, key, message, event) => {
    const r = await sessionFactory("tellRole")({ productId: consumerId, job: "architect" }, key, { message, event }, { wakeLabel: "A release upstream" });
    if ("told" in r || "held" in r) return "told";
    if ("woke" in r) return "woke";
    if ("refused" in r) return refusedForGood(r.refused) ? "dropped" : "saved";
    return "dropped";
  },
};

const sameWatch = (a: RelationshipWatch | null, b: RelationshipWatch) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Read one watched relationship's mirror, and tell its consumer's architect
 * of a release past the pin it wasn't yet told of. What the read found is
 * kept on the watch, so the Relationships card says the newest release.
 */
export async function watchRelationship(r: Relationship, now: Date, world: ContractWorld = contractWorld): Promise<RelationshipWatch | null> {
  if (!r.release || !r.pin) return null;
  const [provider, consumer] = await Promise.all([getProduct(r.providerId), getProduct(r.consumerId)]);
  if (!provider || !consumer || provider.managed !== false || provider.status === "archived") return null;
  if (!(await mirrorFetched(provider, r.release.repo))) return null;
  const reading = await readReleases(bareRepoPath(provider.slug, r.release.repo), r.release, r.pin.release, r.contract);
  if (!reading) return null;
  const before = r.watch;
  const watch: RelationshipWatch = {
    newest: reading.newest,
    newestAt: reading.newestAt,
    between: reading.between,
    past: reading.past,
    contractChanged: reading.contractChanged,
    wokeFor: before?.wokeFor ?? null,
    wokeAt: before?.wokeAt ?? null,
  };
  if (reading.past && watch.wokeFor !== reading.newest) {
    const how = await tellOfRelease(r, provider, consumer, reading, now, world);
    // Dropped, the consumer's architect is off: nothing is stamped, and a later sweep tells it once it is on.
    if (how !== "dropped") {
      watch.wokeFor = reading.newest;
      watch.wokeAt = now.toISOString();
    }
  }
  // Written only under the ref it was read under, so the next sweep reads a changed ref afresh (AFK-5997).
  if (!sameWatch(before, watch)) await setRelationshipWatch(r.id, watch, r.release);
  return watch;
}

async function tellOfRelease(r: Relationship, provider: Product, consumer: Product, reading: ReleaseReading, now: Date, world: ContractWorld): Promise<ReleaseTold> {
  const release = r.release!;
  const message = architectReleaseTask({
    provider: provider.name,
    consumer: consumer.name,
    crosses: r.crosses,
    contract: r.contract,
    repo: release.repo,
    ref: release.ref,
    pin: r.pin!.release,
    newest: reading.newest,
    between: reading.between,
    contractChanged: reading.contractChanged,
  });
  const event = withStamp(
    "contract_release",
    { relationship: r.id, provider: provider.id, release: reading.newest, between: reading.between },
    { kind: "release", relationship: r.id, release: reading.newest, at: now.toISOString() },
  );
  return await world.tell(consumer.id, `contract_release:${r.id}`, message, event);
}

/** One sweep: every watched relationship, each on its own, so one mirror git can't read never stops the rest. */
export async function sweepContracts(now: Date, world: ContractWorld = contractWorld): Promise<number> {
  let woke = 0;
  for (const r of await watchedRelationships()) {
    try {
      const before = r.watch?.wokeFor ?? null;
      const watch = await watchRelationship(r, now, world);
      if (watch?.wokeFor && watch.wokeFor !== before) woke++;
    } catch (e) {
      log.warn("contract-sweep", `relationship ${r.id}: reading its provider's releases failed: ${(e as Error).message}`);
    }
  }
  return woke;
}
