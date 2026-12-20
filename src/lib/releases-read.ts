import { createHash } from "node:crypto";
import { slowReplayShort } from "./replay-step-words";
import { listAllDeliveryChains } from "./store/bound/chains";
import { deliveryCards, openQuestionsOf } from "./delivery-cards";
import { getDelivery, lastDelivered, listAllDeliveryTargets, listDeliveries, releasesDeliveries, releasesDeliveriesStamp, targetsStamp } from "./store/bound/deliveries";
import { seenDeliveryVerdicts } from "./store/bound/delivery-verdicts";
import { todoHref } from "./session-where";
import { stgCommitFirstSeen } from "./store/bound/ops";
import { listAllProducts, listOpenTodosForProduct, productStamp } from "./store/bound/products";
import { listReleaseBuilds } from "./store/bound/release-builds";
import type { DeliveryVerdictSeen } from "./domain/delivery-chains";
import type { Cell } from "./cells/types";
import type { Delivery, EvidenceItem } from "./domain/declared-tools";
import type { DeliveryChain } from "./domain/delivery-chains";
import type { Product } from "./domain/products";
import { type DeliveryTarget, ReleaseCell, ReleaseGate, ReleaseEvidence, ReleaseGroup, ReleaseMove, ReleaseMoveSheet, ReleasePlace, ReleaseRow, ReleaseRowPlace, ReleaseSheetGate, ReleasesPayload, type ReleasesWaiting, type StillReading, isUnread, isWaiting, readingStatus, saysUnread, stillReading, waitingOf } from "./domain/releases";
import { deliveryWaitWords } from "./awaits";
import { conditionOf } from "./live-condition";
import { judgeChain, judgementReads, type ChainJudgement } from "./delivery/chain";
import { readChainReads, readOnce, storeChainReads, type ChainReads } from "./delivery/chain-reads";
import { targetRepo } from "./delivery/target-repo";
import { AFK_PROMOTION_JOB, AFK_ROLLBACK_JOB, isHeldPromotion, namesAfk } from "./afk-jobs";
import { platformSoakWorld } from "./delivery/soak-world";
import { LOST_ONCE } from "./delivery/journeys-gates";
import { checkShort, checkUnderWay } from "./delivery/release-check-lines";
import { span } from "./delivery/span";
import { onSaleBuild } from "./delivery/app-store-api";
import { targetWhere } from "./delivery/targets";
import { bareRepoPath } from "./git-remote";
import { pinAt, targetSource } from "./delivery/source";
import { readHealthCommit } from "./health-wait";
import { reposTaken, rowPlace, placeCarries } from "./place-carries";
import { warmReleases } from "./carries-kept";
import { outsideRequest } from "./request-note";
import { releaseTarget } from "./release-target";
import { onHub } from "./hub";
import { adminAll, type Sight } from "./sight";
import { nextWindowOpening, promotionWindowOpen } from "./delivery/window";
import type { OpsSchedule } from "./ops-schedule-types";
import { opsPolicyAcross, readOpsPolicy, servingPlaces, type OpsWorld } from "./ops-wakes";
import { declaredEnvironment } from "./environments/declared";
import { keep, KEPT_MAX_MS, KEPT_WAIT_MS, keptUnread, standing, type Kept } from "./releases-kept";
import { FAILED_HEADER } from "./route-timings";
import { NextResponse } from "next/server";
import { checkoutHead } from "./git-head";
import { roleHref } from "./scope";
import { ago } from "./run-status";
import { log } from "./log";
import { moverWords } from "./mover-words";
import { accepterShown, groupsAt, keptRoleWorld } from "./roles";
import { personFrom, personIdOf } from "./sign-in";
import { DOOR_LOGOUT } from "./you";
import { PRODUCTION_APPROVERS, whoseOf } from "./waiting-on";
import { utcWords } from "./moment-words";

/* ---------------------------------------------------------------------------
 * Releases at product scope (AFK-1659, T1 of AFK-1626's plan): every thing a
 * product releases, by place. One read, which writes nothing; Releases at a
 * client (AFK-1662), a move opened (AFK-1660), Overview's Releases card
 * (AFK-1661) and a todo's journey (AFK-1663) read it too.
 *
 * **Rows.** One per delivery chain (AFK-1002), named by its artefact, and
 * one per target in no chain, its own default chain. A product with neither
 * gets one row named for it: its repo's main, then each place
 * its Ops policy's schedule names a health URL for (`stg_health`,
 * `prod_health`). Beside chains or targets, each of those health URLs no
 * target reports is a group of its own (AFK-9258). Rows that share a path
 * share a heading; one-step rows from one repo share "Its target".
 *
 * **Cells.** A target's version is its last delivered delivery's, an
 * app-store target's what App Store Connect sells (`onSaleBuild`), and a
 * health URL's the commit it reports (`readHealthCommit`). The workshop is
 * the row's repo's main: no product keeps an environment that follows it
 * (AFK-10070, AFK-10549).
 *
 * **Moves.** Between two places, the next version: the target's newest
 * evaluated or running delivery past what it last received, else the
 * version at the place before where it differs and the step names gates.
 * Its gates are its chain step's, as `judgeChain` reads them now, then
 * whose hand it waits on: a stored card links to the Inbox, and peach.
 *
 * **afk itself** leads with its release row on a hub (`AFK_RELEASE_TARGET`):
 * the workshop, the hub and the cells, Install now between the first two.
 * Off a hub afk has no release row (AFK-2282). Its installation's
 * pieces follow as rows, the hub chain left out on a hub, where the release
 * row's hub place already shows it.
 * ------------------------------------------------------------------------- */

/**
 * How long a judgement that couldn't be read stands, and Releases where a
 * gate of its own counts time (AFK-1672): a soak or watch counts in minutes.
 * Anything else stands until what it read moves, or an edge its evidence
 * names, and `KEPT_MAX_MS` at most (AFK-3027).
 */
const GATE_TTL_MS = 60_000;
/** How long a health URL's or App Store Connect's answer stands. */
const PLACE_TTL_MS = 30_000;
const COMMIT = /^[0-9a-f]{7,40}$/;

const short = (sha: string) => sha.slice(0, 7);

/** Whether two commits, either abbreviated, are one. */
function same(a: string | null, b: string | null): boolean {
  if (!a || !b) return false;
  return a.startsWith(b) || b.startsWith(a);
}

const emptyCell = (empty: string): ReleaseCell => ({ version: null, commit: false, at: null, line: null, empty, building: null });
const commitCell = (version: string | null, at: string | null, empty = "Not here yet"): ReleaseCell =>
  version ? { version, commit: COMMIT.test(version), at, line: null, empty: null, building: null } : emptyCell(empty);
/** A move as the read builds it: whether its version is a commit is read off it, and only a quiet one says why. */
type MoveIn = Omit<ReleaseMove, "commit" | "reason"> & { reason?: string | null };
/** A move with no version: its words, and why nothing moves where the words say more than "nothing new". */
const quiet = (words: string, reason: string | null = words): MoveIn => ({ version: null, gates: [], quiet: words, reason, deliveryId: null });

/** What a row's gates add up to. */
function finish(row: Omit<ReleaseRow, "waitsOnYou" | "onTheWay" | "moves"> & { moves: MoveIn[] }): ReleaseRow {
  const moves = row.moves.map((m): ReleaseMove => ({ ...m, commit: !!m.version && COMMIT.test(m.version), reason: m.version ? null : (m.reason ?? null) }));
  return {
    ...row,
    moves,
    waitsOnYou: moves.some((m) => m.gates.some((g) => g.mark === "you")),
    // A version nobody asked to deliver shows its gates, but isn't on its way (AFK-1803).
    onTheWay: moves.some((m) => !!m.version && !m.unasked),
  };
}

/** A place a row reads as a commit of one repo, where it has one. */
const commitPlace = (name: string, repo: string | null, target: string | null = null): ReleaseRowPlace => ({ name, target, carries: repo ? { by: "commit", repo } : { by: "none" } });

/** The world the read reads, so a test can stand in for what lives outside the store. */
export interface ReleasesWorld {
  health: (url: string) => Promise<string | null>;
  onSale: typeof onSaleBuild;
  /** The commit a checkout's HEAD is at: a repo's main, read on every look, so from its files (`checkoutHead`). */
  head: (cwd: string) => Promise<string | null>;
}

export const platformReleasesWorld: ReleasesWorld = {
  health: readHealthCommit,
  onSale: onSaleBuild,
  head: checkoutHead,
};

/** On a hub, the target afk's own product releases the hub by. */
export function hubTargetOf(product: Product): string | null {
  return product.slug === afkSlug() && onHub() ? (releaseTarget()?.target ?? null) : null;
}

/** afk's own product on this board: the one its release target names, else `afk`. */
const afkSlug = () => releaseTarget()?.product ?? "afk";

/*
 * A product's own, taken from one read across every product (AFK-2129):
 * Releases at a client reads each of its products, so a read a product
 * there made five statements a product. Each read is the store's, kept
 * until its table is written, so a look across products sends each once.
 */
const productOf = async (id: string): Promise<Product | null> => (await listAllProducts()).find((p) => p.id === id) ?? null;
const targetsOf = async (id: string): Promise<DeliveryTarget[]> => (await listAllDeliveryTargets()).filter((t) => t.productId === id);
const chainsOf = async (id: string): Promise<DeliveryChain[]> => (await listAllDeliveryChains()).filter((c) => c.productId === id);
/** A product's chains and targets, as Releases keeps them: what Install now's staging line reads its steps from (AFK-6850). */
export async function keptChainsAndTargets(id: string): Promise<{ chains: DeliveryChain[]; targets: DeliveryTarget[] }> {
  const [chains, targets] = await Promise.all([chainsOf(id), targetsOf(id)]);
  return { chains, targets };
}
const questionsOf = openQuestionsOf;
/** A product's Ops policy: a stand-in world's where one is given, else from every product's at once. */
const policyOf = (id: string, ops?: Pick<OpsWorld, "opsPolicyFor" | "getDoc">) => (ops ? readOpsPolicy(id, ops) : opsPolicyAcross(id));

/** A delivery verdict as a move's gate reads it (row W2 of AFK-9415's plan). */
type VerdictSeen = DeliveryVerdictSeen;

/** The verdicts a product's deliveries asked for, as Releases reads them: one statement, a page of them, newest first. */
const verdictsOf = (productId: string): Promise<VerdictSeen[]> => seenDeliveryVerdicts(productId, 40);

const JUDGE_NAME = { security_lead: "the Security lead", ops_manager: "the ops manager" } as const;

/**
 * The gates a delivery's verdicts make (AFK-9443), row W2 of AFK-9415's
 * plan: one waiting reads `the Security lead's verdict`, under way, linking
 * to the role's page, never the Inbox, so no reader takes it for the
 * reader's own; an approve is met, naming its rule; a widen waits on the
 * user's Accept of its amendment.
 */
export function verdictGates(product: Pick<Product, "slug">, verdicts: VerdictSeen[], deliveryId: string, now: number): ReleaseGate[] {
  return verdicts
    .filter((v) => v.deliveryId === deliveryId && v.outcome !== "declined")
    .map((v): ReleaseGate => {
      const who = JUDGE_NAME[v.judge];
      if (v.outcome === "approved") return { key: `verdict:${v.judge}`, label: `approved by ${who}: ${v.rule ?? "no rule named"}`, mark: "met" };
      // The trust todo's page shows its Amendment, with Accept and Decline (row W7).
      if (v.widenRef) return { key: `verdict:${v.judge}`, label: `your Accept of ${v.widenRef}`, mark: "you", href: todoHref(v.widenRef) };
      return {
        key: `verdict:${v.judge}`,
        label: `${who}'s verdict`,
        detail: `asked ${ago(v.askedAt, now)}, about ${v.changes} ${v.changes === 1 ? "change" : "changes"} only here`,
        mark: "under-way",
        href: roleHref(product.slug, v.judge),
      };
    });
}

interface Ctx {
  product: Product;
  world: ReleasesWorld;
  at: Date;
  schedule: OpsSchedule | null;
  /** The repo the product's `.afk/environment.yaml` is declared in. */
  envRepo: string | null;
  /** Open stored delivery cards, by `<target>@<version>`. */
  cards: { target: string; version: string; key: string }[];
  /** The verdicts deliveries asked roles for (AFK-9443), newest first, each widen with its amendment's Inbox item. */
  verdicts: VerdictSeen[];
  /** Whether slow reads are kept (`releases-kept.ts`): the board's own world, at now. */
  keep: boolean;
  /** How long a look waits for a slow read on its way. */
  waitMs: number;
  /** Each cloned repo's main as the look read it (`keptReleases`); null, the workshop reads it. */
  heads: Record<string, string | null> | null;
  /** Each target's last delivered delivery and every delivery since, read once for the whole read (AFK-10890). */
  deliveries: () => Promise<Map<string, { last: Delivery | null; since: Delivery[] }>>;
  /** What every judgement the read runs reads of the store, a few statements for all of them (AFK-10890). */
  reads: ChainReads;
}

/** What `readReleases` takes beyond the product. */
export interface ReadReleasesOpts {
  world?: ReleasesWorld;
  at?: Date;
  ops?: Pick<OpsWorld, "opsPolicyFor" | "getDoc">;
  keep?: boolean;
  waitMs?: number;
  /** Each repo's main as the look read it, in place of reading it again. */
  heads?: Record<string, string | null>;
  /** Whether afk's own release group is read; `keptReleases` reads it on every look itself. */
  release?: boolean;
}

/** The read: null for a product this board doesn't have. */
export async function readReleases(productId: string, opts: ReadReleasesOpts = {}): Promise<ReleasesPayload | null> {
  const product = await productOf(productId);
  if (!product) return null;
  const world = opts.world ?? platformReleasesWorld;
  const [policy, targets, chains, open, verdicts, declared] = await Promise.all([
    policyOf(product.id, opts.ops).catch(() => null),
    targetsOf(product.id),
    chainsOf(product.id),
    questionsOf(product.id),
    verdictsOf(product.id).catch(() => [] as VerdictSeen[]),
    declaredEnvironment(product),
  ]);
  const cards = deliveryCards(open);
  const heads = opts.heads ?? null;
  const held = readHeld(product, world, heads, chains);
  const ctx: Ctx = {
    product,
    world,
    at: opts.at ?? new Date(),
    schedule: policy?.schedule ?? null,
    envRepo: declared?.repo.name ?? null,
    cards,
    verdicts,
    // A stand-in world, or a reading at another time, reads live: what is kept is the board's, now.
    keep: opts.keep ?? (!opts.world && !opts.at),
    waitMs: opts.waitMs ?? KEPT_WAIT_MS,
    heads,
    deliveries: held.deliveries,
    reads: held.reads,
  };

  const isAfk = product.slug === afkSlug();
  const hubTarget = hubTargetOf(product);
  const chained = new Set(chains.flatMap((c) => c.spec.steps.map((s) => s.target)));
  const loose = targets.filter((t) => !chained.has(t.name) && t.name !== hubTarget);

  const source: ReleasesPayload["source"] = chains.length ? "chains" : targets.length ? "targets" : "product";
  const paths: Path[] = [
    ...chains.map((c) => chainPath(c, targets, hubTarget)),
    ...loose.map((t) => targetPath(t)),
  ].filter((p): p is Path => !!p);
  // Every group at once, and inside each every row, step and health read (AFK-1672).
  // Where no row moves from the repo that declares the environments, its workshop is a group of its own (AFK-1725).
  const envAlone = !isAfk && source !== "product" && !!ctx.envRepo && !paths.some((p) => p.repo === ctx.envRepo);
  // Health URLs no target reports keep their places beside the paths (AFK-9258).
  const healths = !isAfk && source !== "product" ? healthsOf(ctx.schedule, targets) : [];
  const [release, byPath, ownRow, envRow, healthRow] = await Promise.all([
    isAfk && opts.release !== false ? afkReleaseGroup(ctx, hubTarget) : null,
    pathGroups(ctx, paths, isAfk),
    source === "product" && !isAfk ? productGroup(ctx) : null,
    envAlone ? environmentGroup(ctx, ctx.envRepo!) : null,
    healths.length ? healthGroup(ctx, healths) : null,
  ]).finally(held.close);
  const groups: ReleaseGroup[] = [...(release ? [release] : []), ...(envRow ? [envRow] : []), ...byPath, ...(ownRow ? [ownRow] : []), ...(healthRow ? [healthRow] : [])];
  const placed = isAfk || source !== "product" || !!ctx.schedule?.stgHealth || !!ctx.schedule?.prodHealth;
  const environmentError = declared?.error ? { repo: declared.repo.name, error: declared.error } : null;
  const serves = servingPlaces(policy);
  return {
    productId: product.id,
    productName: product.name,
    source,
    placed,
    groups: groups.map((g) => markServing(g, serves)),
    environmentError,
    serves,
  };
}

/**
 * The group with each cell of a place that serves people marked (AFK-2876):
 * the row's own target, else the place's key where it is no target (`prd`,
 * `board`, a hub's own place). A column several one-step targets share, or
 * the workshop, is never marked by its key: only the serving row's cell is.
 */
export function markServing(group: ReleaseGroup, serves: string[]): ReleaseGroup {
  if (serves.length === 0) return group;
  const placeOf = (row: ReleaseRow, i: number): string | null => {
    const target = row.places[i]?.target;
    if (target) return target;
    const key = group.places[i]?.key;
    return !key || key === "workshop" || key.startsWith("step:") ? null : key;
  };
  return {
    ...group,
    rows: group.rows.map((row) => ({
      ...row,
      cells: row.cells.map((c, i) => {
        const place = placeOf(row, i);
        return place && serves.includes(place) ? { ...c, serves: true } : c;
      }),
    })),
  };
}

/**
 * How long a page's look with no reading of Releases yet waits for its first
 * (AFK-5438): well inside the door's 15 s cut, since after a boot the first
 * reading takes from 11.6 s to past it.
 */
export const RELEASES_COLD_WAIT_MS = 3_000;

/**
 * Releases as every look reads it (AFK-2270): one reading per product,
 * shared by its Releases, Releases across and every landed todo's journey.
 * It stands until something it read moves (`releases-kept.ts`):
 *
 * - a table its read named is written, unless each written table has a
 *   cheap read that answers as it did (`releasesStamps`, the product's open
 *   delivery cards, its Ops schedule), so another product's writes stand it;
 * - a judgement, a health URL or App Store Connect it holds stops standing,
 *   so it lives no longer than the shortest of them, a soak's time included.
 *   One whose watched tables alone moved is asked its own `still` first, in
 *   the flight, and stands it where it answers as it did (AFK-3378);
 * - a gate of its own counts time (the release train's soak or window), and
 *   then it stands a minute; else `KEPT_MAX_MS` at most (AFK-3027);
 * - a repo's main, read on each look from the checkouts' files, differs
 *   (`beside`, AFK-3922).
 *
 * afk's own release group, which reads Install now's state from memory, is
 * read on each look and leads the kept rows. A look that finds no reading
 * yet waits `waitMs` for it, then answers null, and the server nudges once
 * it is in: the journey paints without it, and a page says it is still being
 * read (`releasesNow`). It is the whole payload; each reader cuts it to the
 * person after (`releasesSeenBy`).
 *
 * Each time it reads, what each place's version carries is read after it,
 * off the look, for the journeys that ask it (`warmReleases`, AFK-10005).
 */
export async function keptReleases(productId: string, opts: { waitMs?: number; coldWaitMs?: number } = {}): Promise<ReleasesPayload | null> {
  const product = await productOf(productId);
  if (!product) return null;
  const world = platformReleasesWorld;
  const waitMs = opts.waitMs ?? KEPT_WAIT_MS;
  const heads = await Promise.all(product.repos.filter((r) => r.cloned).map(async (r) => [r.name, await world.head(r.localPath)] as const)).then(
    (pairs) => Object.fromEntries(pairs) as Record<string, string | null>,
  );
  // afk's own release group is read on each look, from memory, beside the kept rows.
  const release = product.slug === afkSlug() ? releaseGroupNow(product, heads, waitMs) : null;
  const k = await keep(
    {
      key: `releases:${product.id}`,
      ttlMs: KEPT_MAX_MS,
      ttlOf: (r) => (r && countsTime(r) ? GATE_TTL_MS : KEPT_MAX_MS),
      nests: true,
      watchRead: true,
      stillFor: {
        ...releasesStamps(product.id),
        deferred_questions: async () => JSON.stringify(deliveryCards(await questionsOf(product.id))),
        // The verdicts this product's deliveries asked for (AFK-9443), as a move's gates read them: another product's leave it standing.
        delivery_verdicts: async () => JSON.stringify(await verdictsOf(product.id)),
        // Its status too: accepting a policy changes no line, but makes its `serves` places count (AFK-2876).
        documents: async () => {
          const policy = await policyOf(product.id).catch(() => null);
          return JSON.stringify([policy?.status ?? null, policy?.schedule ?? null]);
        },
      },
      beside: releasesBeside(heads),
      tags: [`releases:${product.id}`],
      read: async () => {
        const read = await readReleases(product.id, { heads, release: false, waitMs });
        // What each place's version carries, read off the look for the journeys that ask it (AFK-10005).
        if (read) {
          void outsideRequest(() => keptChainsAndTargets(product.id).then(({ targets }) => warmReleases(product, read, targets))).catch((e: Error) =>
            log.warn("releases", `starting the read of what ${product.slug}'s places carry failed: ${e.message}`),
          );
        }
        return read;
      },
    },
    waitMs,
    opts.coldWaitMs ?? waitMs,
  );
  const payload = k?.value ?? null;
  if (!release) return payload;
  if (!payload) {
    // Nothing to lead: its reading is dropped, a failure with it.
    release.catch(() => {});
    return null;
  }
  const group = await release;
  return group ? { ...payload, groups: [markServing(group, payload.serves ?? []), ...payload.groups] } : payload;
}

/** What Releases' kept rows read of each repo's main (AFK-3922), which a move sheet's afk row is built from (AFK-4290). */
export function releasesBeside(heads: Record<string, string | null>): string {
  return JSON.stringify(heads);
}

/**
 * The cheap reads of the tables Releases' own read names (AFK-3378), so a
 * write to another product's rows stands it: the product's row, repos and
 * roles and its targets as AFK-6186's stamps hash them, its chains from the
 * cache every look reads them from, and what its targets' deliveries answer.
 */
function releasesStamps(productId: string): Record<string, () => Promise<string>> {
  const product = () => productStamp(productId);
  return {
    products: product,
    product_repos: product,
    product_roles: product,
    delivery_targets: () => targetsStamp(productId),
    delivery_chains: async () => JSON.stringify(await chainsOf(productId)),
    deliveries: () => releasesDeliveriesStamp(productId),
  };
}

/** afk's own release group as a look reads it, from memory, with each repo's main it holds. */
async function releaseGroupNow(product: Product, heads: Record<string, string | null>, waitMs: number): Promise<ReleaseGroup | null> {
  const declared = await declaredEnvironment(product);
  const held = readHeld(product, platformReleasesWorld, heads);
  return afkReleaseGroup(
    {
      product,
      world: platformReleasesWorld,
      at: new Date(),
      schedule: null,
      envRepo: declared?.repo.name ?? null,
      cards: [],
      verdicts: [],
      keep: true,
      waitMs,
      heads,
      deliveries: held.deliveries,
      reads: held.reads,
    },
    hubTargetOf(product),
  ).finally(held.close);
}

/**
 * Releases as a move sheet over it reads it (AFK-4290): the page's own kept
 * reading where it stands, read no further, with nothing of the world called
 * and nothing waited on. afk's release row, which no kept reading holds, is
 * built alone from the mains that reading was read with.
 * Where none stands, Releases as a look reads it, waiting `KEPT_WAIT_MS`,
 * and then answers that it is still being read, never reading it whole a
 * second time beside the reading the look began (AFK-5438).
 */
async function sheetReleases(product: Product, rowKey: string): Promise<ReleasesPayload | ReleasesWaiting | null> {
  const stood = standing<ReleasesPayload | null>(`releases:${product.id}`);
  const payload = stood?.kept.value ?? null;
  const afk = product.slug === afkSlug();
  if (payload && (rowKey !== AFK_RELEASE_ROW || !afk)) return payload;
  if (payload && stood?.beside) {
    const heads = JSON.parse(stood.beside) as Record<string, string | null>;
    const release = await releaseGroupNow(product, heads, KEPT_WAIT_MS);
    return release ? { ...payload, groups: [markServing(release, payload.serves ?? []), ...payload.groups] } : payload;
  }
  return (await keptReleases(product.id)) ?? releasesWaiting(product);
}

/** Whether a gate on Releases counts time, so its words move with the clock alone. */
const countsTime = (r: ReleasesPayload) => r.groups.some((g) => g.rows.some(rowCountsTime));
const rowCountsTime = (row: ReleaseRow) => row.moves.some((m) => m.gates.some((x) => CLOCK_GATES.has(x.key)));
const CLOCK_GATES = new Set(["soak", "watch", "window"]);

/**
 * Releases as its pages read it: kept, a first reading waited for up to
 * `RELEASES_COLD_WAIT_MS`, then answered as still being read, never read a
 * second time on the same look (AFK-5438). Null only for a product afk
 * doesn't have.
 */
export async function releasesNow(productId: string): Promise<ReleasesPayload | ReleasesWaiting | null> {
  const product = await productOf(productId);
  if (!product) return null;
  return (await keptReleases(productId, { coldWaitMs: RELEASES_COLD_WAIT_MS })) ?? releasesWaiting(product);
}

/** Releases' answer where `keptReleases` gave none: unread where its first read failed lately (AFK-8806), else still being read. */
const releasesWaiting = (product: Product): ReleasesWaiting => waitingOf(product, releasesUnreadAt(product.id));

/**
 * How a route answers a look (AFK-5438, AFK-8806): a reading as any 200
 * does; one still under way with `readingStatus`; and a first reading that
 * failed with `FAILED_HEADER`, so route timings count it toward Q5 as they
 * would a 5xx. The failure goes as `ReadingUnread` only to a look that can
 * read it (`saysUnread`); any other, as a tab on the release before, gets
 * `StillReading`, which it draws as still being read (AFK-8806's Verify, F1).
 */
export function waitingAnswer<T extends object>(body: T, q: URLSearchParams): { body: T | StillReading; init: ResponseInit | undefined } {
  if (!isWaiting(body)) return { body, init: undefined };
  if (!isUnread(body)) return { body, init: { status: readingStatus(q) } };
  const failed = { status: readingStatus(q), headers: { [FAILED_HEADER]: "unread" } };
  return saysUnread(q) ? { body, init: failed } : { body: stillReading({ id: body.productId, name: body.productName }), init: failed };
}

/** A route's JSON for a look, as `waitingAnswer` shapes it. */
export function waitingJson(body: object, q: URLSearchParams): NextResponse {
  const a = waitingAnswer(body, q);
  return NextResponse.json(a.body, a.init);
}

/** When afk reads Releases again for this product, where its first reading failed lately (AFK-8806); null otherwise. */
export const releasesUnreadAt = (productId: string): string | null => keptUnread(`releases:${productId}`);

/* ---------- chains and targets ---------- */

/** One row's path: its repo's workshop, then its steps. */
interface Path {
  key: string;
  name: string;
  line: string | null;
  repo: string;
  chain: DeliveryChain | null;
  steps: { target: DeliveryTarget; gates: number }[];
}

/**
 * A chain's row. On a hub, the move onto the hub's own target is the one afk's
 * release group shows (AFK-1626's answer), so a chain holding it keeps only
 * the steps before it, as stg-hub before the hub (AFK-7000), and none where
 * the hub is its first.
 */
function chainPath(chain: DeliveryChain, targets: DeliveryTarget[], hubTarget: string | null): Path | null {
  const at = hubTarget ? chain.spec.steps.findIndex((s) => s.target === hubTarget) : -1;
  const kept = at >= 0 ? chain.spec.steps.slice(0, at) : chain.spec.steps;
  if (!kept.length) return null;
  const steps = kept.map((s) => ({ target: targets.find((t) => t.name === s.target), gates: s.gates.length }));
  if (steps.some((s) => !s.target)) return null;
  return {
    key: `chain:${chain.name}`,
    name: chain.spec.artefact,
    line: chain.name !== chain.spec.artefact ? chain.name : null,
    repo: chain.repo,
    chain,
    steps: steps as Path["steps"],
  };
}

function targetPath(target: DeliveryTarget): Path {
  return { key: `target:${target.name}`, name: target.name, line: targetWhere(target.spec), repo: targetRepo(target), chain: null, steps: [{ target, gates: 0 }] };
}

/**
 * Rows by path: those with the same repo and the same steps share a heading
 * and the steps' own places; one-step rows from one repo whose targets
 * differ share "Its target".
 */
async function pathGroups(ctx: Ctx, paths: Path[], isAfk: boolean): Promise<ReleaseGroup[]> {
  const byKey = new Map<string, Path[]>();
  for (const p of paths) {
    const key = p.steps.length === 1 ? `${p.repo}|1` : `${p.repo}|${p.steps.map((s) => s.target.name).join(">")}`;
    byKey.set(key, [...(byKey.get(key) ?? []), p]);
  }
  return Promise.all([...byKey].map(([key, members]) => pathGroup(ctx, key, members, isAfk)));
}

/** One heading's rows, each read at once. */
async function pathGroup(ctx: Ctx, key: string, members: Path[], isAfk: boolean): Promise<ReleaseGroup> {
  const first = members[0];
  const workshop = workshopOf(first.repo);
  const shared = members.every((m) => m.steps.map((s) => s.target.name).join(">") === first.steps.map((s) => s.target.name).join(">"));
  const places: ReleasePlace[] = [
    workshop,
    ...first.steps.map((s, i): ReleasePlace =>
      shared
        ? { key: s.target.name, label: s.target.name, ...stepLine(ctx, s.target), health: null, url: null }
        : { key: `step:${i}`, label: "Target", line: "one step each", health: null, url: null },
    ),
  ];
  const rows: ReleaseRow[] = await Promise.all(
    members.map(async (p) => {
      const row = await keptPathRow(ctx, p);
      // Under "Its target", a row whose name doesn't say its target says it.
      const to = p.steps[0].target.name;
      const named = [p.name, p.chain?.name, p.line].includes(to);
      return shared || named ? row : { ...row, line: [p.line, `to ${to}`].filter(Boolean).join(" · ") };
    }),
  );
  const heading = isAfk
    ? "afk's installation"
    : members.length === 1
      ? first.name
      : members.length <= 3
        ? listed(members.map((m) => m.name))
        : `${members.length} things from ${first.repo}`;
  return { key, heading, places, rows };
}

/**
 * What one read holds for all its rows and judgements (AFK-10890): every
 * target's deliveries, and the chain reads its judgements share until the
 * read answers, or the store's own where the read has no chains to hand.
 */
function readHeld(product: Product, world: ReleasesWorld, heads: Record<string, string | null> | null, chains?: DeliveryChain[]): Pick<Ctx, "deliveries" | "reads"> & { close: () => void } {
  let open = true;
  let mains: Promise<Record<string, string | null>> | undefined;
  const once = readOnce(() => releasesDeliveries(product.id));
  // Read once while the read is open; a kept row read again later reads afresh.
  const deliveries = () => (open ? once() : releasesDeliveries(product.id));
  const held = { product, chains: chains ?? [], deliveries, heads: () => (mains ??= mainsOf(product, world, heads)), open: () => open };
  return { deliveries: held.deliveries, reads: chains ? readChainReads(held) : storeChainReads, close: () => void (open = false) };
}

/** Each cloned repo's main, as the look read it where it did, else as the workshop has it. */
async function mainsOf(product: Product, world: ReleasesWorld, heads: Record<string, string | null> | null): Promise<Record<string, string | null>> {
  const cloned = product.repos.filter((r) => r.cloned);
  return Object.fromEntries(await Promise.all(cloned.map(async (r) => [r.name, heads && r.name in heads ? heads[r.name] : await world.head(r.localPath)] as const)));
}

/** "a, b and c". */
function listed(words: string[], and = "and"): string {
  return words.length <= 1 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} ${and} ${words.at(-1)}`;
}

/**
 * How a step moves, as its header says it: on whose hand, and at what. One
 * that moves on a Production approver's approval says so (`onApproval`), so
 * each reader's cut words whose (AFK-14586).
 */
function stepLine(ctx: Ctx, target: DeliveryTarget): Pick<ReleasePlace, "line" | "onApproval"> {
  if (target.spec.kind === "app-store") return { line: "what App Store Connect sells" };
  const rule = ctx.schedule?.deliveries.find((r) => r.target === target.name);
  if (!rule) return { line: "the Ops policy names no one who may deliver here" };
  return rule.ask ? { line: APPROVAL_WORDS.step(YOUR), onApproval: true } : { line: `moves when ${listed(rule.jobs.map(jobWord), "or")} delivers` };
}

/** A job as a step's header and a rollback's mover say it: afk's own promotion and rollback as `afk` (AFK-9440). */
const jobWord = (job: string) => (job === "do" ? "a Do" : job === AFK_PROMOTION_JOB || job === AFK_ROLLBACK_JOB ? "afk" : `the ${job.replace(/_/g, " ")}`);

/** Whether the hub's own `deliver:` line names afk, which then delivers each release once its gates are met (AFK-9440). */
const hubByAfk = (ctx: Ctx, hubTarget: string | null): boolean => !!hubTarget && namesAfk(ctx.schedule?.deliveries.find((r) => r.target === hubTarget));
/** Whether afk prepares the hub's builds itself, as `afkPreparesHub` decides it (AFK-9441); the chains are read only where the hub's line names afk. */
async function hubAfkPrepares(ctx: Ctx, hubTarget: string | null): Promise<boolean> {
  if (!hubTarget || !hubByAfk(ctx, hubTarget)) return false;
  const lines = new Set((ctx.schedule?.deliveries ?? []).filter((r) => namesAfk(r)).map((r) => r.target));
  const [chains, targets, { afkPreparesHub }] = await Promise.all([chainsOf(ctx.product.id), targetsOf(ctx.product.id), import("./delivery/candidates")]);
  return afkPreparesHub(lines, chains, targets, hubTarget);
}

/** The workshop for a repo: its main, since no product keeps an integration environment (AFK-10070, AFK-10549). */
function workshopOf(repo: string): ReleasePlace {
  return { key: "workshop", label: "Workshop", line: `${repo}'s main`, health: null, url: null };
}

async function workshopCell(ctx: Ctx, repo: string): Promise<ReleaseCell> {
  const checkout = ctx.product.repos.find((r) => r.name === repo);
  const head = checkout?.cloned ? (ctx.heads && repo in ctx.heads ? ctx.heads[repo] : await ctx.world.head(checkout.localPath)) : null;
  return commitCell(head, null, "no checkout");
}

async function targetCell(ctx: Ctx, target: DeliveryTarget, last: Delivery | null): Promise<ReleaseCell> {
  if (target.spec.kind === "app-store") {
    const spec = target.spec;
    try {
      const build = await kept(ctx, `onsale:${JSON.stringify(target.spec)}`, PLACE_TTL_MS, () => ctx.world.onSale(spec), undefined, true);
      if (build === undefined) return { ...emptyCell("reading App Store Connect"), line: null };
      return build.value ? { version: `build ${build.value}`, commit: false, at: null, line: "on sale", empty: null, building: null } : emptyCell("Not on sale yet");
    } catch (e) {
      return { ...emptyCell("can't read App Store Connect"), line: (e as Error).message.slice(0, 300) };
    }
  }
  return commitCell(last?.version ?? null, last?.finishedAt ?? last?.createdAt ?? null);
}

/**
 * One row as kept (AFK-6102): a reading of its own, made of the judgements
 * it holds (`nests`), so Releases holds it and a press on one target reads
 * again only the rows that take it. Keyed by all that Releases' read hands
 * it (the row's path, the schedule, the delivery cards on its targets, its
 * workshop's main), each key replacing the one before
 * it in the row's slot, and watching its own targets'
 * deliveries. Read now where Releases isn't kept.
 */
async function keptPathRow(ctx: Ctx, p: Path): Promise<ReleaseRow> {
  if (!ctx.keep) return pathRow(ctx, p);
  const id = ctx.product.id;
  const names = p.steps.map((s) => s.target.name);
  const checkout = ctx.product.repos.find((r) => r.name === p.repo);
  const head = !checkout?.cloned ? null : ctx.heads && p.repo in ctx.heads ? ctx.heads[p.repo] : await ctx.world.head(checkout.localPath);
  const at: Ctx = { ...ctx, heads: { ...ctx.heads, [p.repo]: head } };
  const takes = createHash("sha1")
    .update(
      JSON.stringify([
        p.name,
        p.line,
        p.repo,
        p.chain && [p.chain.name, p.chain.spec],
        p.steps.map((s) => [s.target.name, s.target.spec, s.gates]),
        ctx.schedule,
        ctx.cards.filter((c) => names.includes(c.target)),
        ctx.verdicts.filter((v) => names.includes(v.target)).map((v) => [v.id, v.deliveryId, v.verdict, v.outcome, v.askedAt, v.widenRef]),
        head,
        ctx.product.rolesOn,
      ]),
    )
    .digest("base64url");
  const k = await keep(
    {
      key: `release-path:${id}:${p.key}:${takes}`,
      slot: `release-path:${id}:${p.key}`,
      ttlMs: KEPT_MAX_MS,
      ttlOf: (row) => (rowCountsTime(row) ? GATE_TTL_MS : KEPT_MAX_MS),
      nests: true,
      watchRead: true,
      stillFor: { deliveries: () => releasesDeliveriesStamp(id, names) },
      read: () => pathRow(at, p),
    },
    RELEASES_COLD_WAIT_MS,
    // A row read for the first time is waited for, inside Releases' own read, never read twice; read here only where it threw.
    KEPT_MAX_MS,
  );
  return k?.value ?? pathRow(at, p);
}

async function pathRow(ctx: Ctx, p: Path): Promise<ReleaseRow> {
  const deliveries = await ctx.deliveries();
  const lasts = p.steps.map((s) => deliveries.get(s.target.name)?.last ?? null);
  const cells: ReleaseCell[] = await Promise.all([workshopCell(ctx, p.repo), ...p.steps.map((s, i) => targetCell(ctx, s.target, lasts[i]))]);
  const moves = await Promise.all(p.steps.map(async (s, i) => withRuns(ctx, s.target, await moveTo(ctx, p, s, deliveries.get(s.target.name) ?? NONE_DELIVERED, cells[i], cells[i + 1]))));
  const places: ReleaseRowPlace[] = [
    // The workshop's main is read as the first step would run it: a pin there names what it would deliver.
    { name: "Workshop", target: null, carries: { by: "target", target: p.steps[0].target.name } },
    ...p.steps.map(({ target }): ReleaseRowPlace => ({ name: target.name, target: target.name, carries: target.spec.kind === "app-store" ? { by: "none" } : { by: "target", target: target.name } })),
  ];
  const takes = [...new Set(p.steps.flatMap((s) => reposTaken(s.target)))];
  return finish({ key: p.key, name: p.name, line: p.line, repo: p.repo, chain: p.chain?.name ?? null, takes, places, cells, moves });
}

/**
 * A move with the commit of another repo its version runs, so the release it
 * carries finds it: a registry target's afk commit, its release file's
 * (AFK-12419), or the commit a pinned step's pin names, read on the step's
 * own repo as Releases' versions are keyed (AFK-12799).
 */
async function withRuns(ctx: Ctx, target: DeliveryTarget, move: MoveIn): Promise<MoveIn> {
  if (!move.version) return move;
  const version = move.version;
  const source = targetSource(target);
  const pinned = source && source.repo !== targetRepo(target) ? source : null;
  // Its git waits for a judgement's slot, as the move's gates do (rule 2.14).
  const runs = target.spec.kind === "registry" ? await copiedCommitOf(ctx.product, target, version) : pinned ? await judging(() => pinAt(bareRepoPath(ctx.product.slug, targetRepo(target)), pinned, version)).catch(() => null) : null;
  return runs ? { ...move, runs } : move;
}

/** A target's last delivered delivery, and every delivery there since it, however many (AFK-8983). */
type TargetDeliveries = { last: Delivery | null; since: Delivery[] };
const NONE_DELIVERED: TargetDeliveries = { last: null, since: [] };

/** What waits to move onto one step, and its gates, judged against every delivery there since the last delivered one. */
async function moveTo(ctx: Ctx, p: Path, step: Path["steps"][number], { last, since: recent }: TargetDeliveries, before: ReleaseCell, here: ReleaseCell): Promise<MoveIn> {
  const target = step.target;
  const pending = recent.find((d) => (d.state === "evaluated" || d.state === "running") && (!last || d.createdAt > (last.finishedAt ?? last.createdAt))) ?? null;
  const appStore = target.spec.kind === "app-store";
  // A version waiting without a delivery: the place before has moved on, and the step's gates say what it waits for.
  const candidate = !pending && !appStore && before.commit && before.version && !same(before.version, here.version) ? before.version : null;
  if (!pending && !candidate) {
    if (appStore) return quiet("nobody delivers here");
    return quiet(before.version && same(before.version, here.version) ? "nothing new" : "—", null);
  }
  const version = pending?.version ?? candidate!;
  // The version's newest delivery since the last delivered one failed, and none is under way (AFK-7276): the move says
  // why, so a plan that didn't match its pinned list, and applied nothing, still says which lines differ.
  const newest = pending ? null : (recent.find((d) => same(d.version, version) && (!last || d.createdAt > (last.finishedAt ?? last.createdAt))) ?? null);
  const failed = newest?.state === "failed" ? newest : null;
  // A role's decline refused it (AFK-9443): the failed gate names the role and its rule (row W2).
  const declined = newest?.state === "refused" && newest.judgement?.startsWith("declined by ") ? newest : null;
  if (!pending && !failed && !declined && step.gates === 0) return quiet("not asked for");
  const gates: ReleaseGate[] = [];
  const { evidence, refreshing, gatesUnread } = await judged(ctx, p, target, version, last, pending);
  // Override acts on an evaluated or refused delivery of the version (AFK-1661), and judges the line as this
  // judgement reads it (AFK-7175), so a gate unmet here offers it whatever the delivery stored (AFK-7251).
  const record = pending?.state === "running" ? null : overrideRecord(recent, version, last);
  gates.push(...evidenceGates(evidence).map(({ overridable, ...g }) => (overridable && record ? { ...g, overridable } : g)));
  if (pending?.state === "running") gates.push({ key: "delivering", label: `delivering ${short(version)}`, mark: "under-way" });
  // The verdicts it waits on lead its gates, so the place line and a todo's journey name the role (rows W2 and W5).
  const byRoles = pending?.state === "evaluated" ? verdictGates(ctx.product, ctx.verdicts, pending.id, ctx.at.getTime()) : [];
  // Row W1: staging's gate is met once each change only here has an approving verdict.
  if (byRoles.length && byRoles.every((g) => g.mark === "met")) for (const g of gates) if (g.key.startsWith("shown:")) g.mark = "met";
  gates.unshift(...byRoles);
  if (failed) gates.push(failedGate(failed));
  if (declined) gates.push({ key: "failed", label: declined.judgement!.replace(/ \([\s\S]*$/, ""), detail: declined.judgement, mark: "not-yet" });
  const card = ctx.cards.find((c) => c.target === target.name && same(c.version, version));
  if (card) gates.push({ key: "card", label: APPROVAL_WORDS.stored(YOUR), mark: "you", card: card.key, approval: "stored" });
  // afk's promotion held for a person, before the ops manager's confirming call stores the Delivery (AFK-9690): it
  // leads, as a verdict does, so the place line and a todo's journey name the wait.
  else if (pending && isHeldPromotion(pending)) gates.unshift({ key: "card", label: "the ops manager asks for approval", mark: "under-way" });
  else if (pending?.state !== "running" && ctx.schedule?.deliveries.find((r) => r.target === target.name)?.ask) {
    gates.push({ key: "card", label: APPROVAL_WORDS.asked(YOUR), mark: "not-yet", approval: "asked" });
  }
  return { version, gates, quiet: null, deliveryId: pending?.id ?? record?.id ?? null, ...(!pending && !record ? { unasked: true as const } : {}), ...(refreshing ? { refreshing } : {}), ...(gatesUnread ? { gatesUnread } : {}) };
}

/**
 * A failed delivery as a move's gate (AFK-7276): its why, from the `✗` line
 * its output ends on, the first line as the gate's reading and the rest
 * beneath it in the sheet. A plan that didn't match its target's pinned list
 * says so on the grid's line.
 */
export function failedGate(d: Pick<Delivery, "version" | "output">): ReleaseGate {
  const lines = (d.output ?? "").split("\n");
  const at = lines.findLastIndex((l) => l.startsWith("✗ "));
  const why = at >= 0 ? lines[at].slice(2) : "";
  const rest = at >= 0 ? lines.slice(at + 1).map((l) => l.trim()).filter(Boolean) : [];
  const unpinned = /doesn't match the \d+ changes? pinned in /.test(why);
  return {
    key: "failed",
    label: unpinned ? `${short(d.version)} didn't match its pinned changes: nothing applied` : `the delivery of ${short(d.version)} failed`,
    detail: why ? `The delivery of ${short(d.version)} failed: ${why}` : `The delivery of ${short(d.version)} failed, and its record says no why.`,
    mark: "not-yet",
    ...(rest.length ? { lines: rest } : {}),
  };
}

/**
 * The delivery an Override on a move acts on (AFK-1725): the newest of the
 * move's version since the last delivered one, evaluated or refused. A
 * confirming call judges the step again and refuses an unmet soak, so a
 * refused delivery is the usual record by the time an approver looks.
 */
function overrideRecord(recent: Delivery[], version: string, last: Delivery | null): Delivery | null {
  return recent.find((d) => (d.state === "evaluated" || d.state === "refused") && same(d.version, version) && (!last || d.createdAt > (last.finishedAt ?? last.createdAt))) ?? null;
}

/** Whether a delivery's record still takes an Override. */
const overridableRecord = (d: Delivery | null) => !!d && (d.state === "evaluated" || d.state === "refused");

/**
 * A version's evidence against its step, as kept; the delivery's own record
 * where it can't be judged. A reading still on its way paints the record, or
 * no gates, and says so; so does one whose read failed lately, with when afk
 * reads it again (AFK-9207).
 */
async function judged(
  ctx: Ctx,
  p: Path,
  target: DeliveryTarget,
  version: string,
  prior: Delivery | null,
  pending: Delivery | null,
): Promise<{ evidence: EvidenceItem[]; refreshing: ReleaseMove["refreshing"] | null; gatesUnread?: { retryAt: string } }> {
  if (!p.chain) return { evidence: pending?.evidence ?? [], refreshing: null };
  const m = { product: ctx.product, chain: p.chain, target, version, prior, schedule: ctx.schedule, at: ctx.at, reads: ctx.reads };
  const read = await judgeMove(m, ctx.keep ? ctx.waitMs : null);
  if (isUnreadMove(read)) return { evidence: pending?.evidence ?? [], refreshing: null, gatesUnread: { retryAt: read.unread } };
  if (!read) return { evidence: pending?.evidence ?? [], refreshing: { readAt: pending?.evidence.length ? pending.createdAt : null } };
  return { evidence: read.value ? withStagingProof(read.value, pending) : (pending?.evidence ?? []), refreshing: read.refreshing ? { readAt: read.at } : null };
}

/**
 * A kept judgement with the delivery's own `shown on ⟨staging⟩` line
 * (AFK-9439): staging's proof reads the change set, which only the
 * delivery's evaluation holds, so the step's judgement never has it.
 */
export function withStagingProof(evidence: EvidenceItem[], delivery: Pick<Delivery, "evidence"> | null): EvidenceItem[] {
  const shown = delivery?.evidence.filter((e) => e.informs) ?? [];
  return shown.length ? [...evidence.filter((e) => !e.informs), ...shown] : evidence;
}

/**
 * The unmet lines of a version's chain step on one target, as Releases keeps
 * the judgement (`judgeMove`): the version pop-out lists them under a hub's
 * Install now (AFK-4353), so a look runs no fresh `judgeChain`. An overridden
 * line is met. Empty where the target is in no chain; null where the
 * reading is still on its way or couldn't be judged; `unread` where its read
 * failed lately (AFK-9207).
 */
export async function keptStepWaits(product: Product, targetName: string, version: string): Promise<EvidenceItem[] | Unread | null> {
  const lines = await keptStepLines(product, targetName, version);
  return isUnreadMove(lines) ? lines : (lines?.filter((e) => !e.met) ?? null);
}

/**
 * Every line of a version's chain step on one target, from the same kept
 * judgement as `keptStepWaits`, so a gate's Override judges the line Install
 * now refused on (AFK-7175). Undefined while the reading is still on its way
 * after `waitMs`, which goes on behind the answer; null where it couldn't be
 * judged; empty where the target is in no chain; `unread` where its read
 * failed lately and no good reading answers for it (AFK-9207).
 */
export async function keptStepLines(product: Product, targetName: string, version: string, waitMs = KEPT_WAIT_MS): Promise<EvidenceItem[] | Unread | null | undefined> {
  const read = await stepRead(product, targetName, version, waitMs);
  return isUnreadMove(read) ? read : read ? read.value : undefined;
}

/**
 * A version's chain step on one target, every line, as `keptStepWaits`
 * reads it, waiting `waitMs` for a reading on its way (null reads it now,
 * unkept): null while it is on its way, `unread` where its read failed
 * lately, and its value null where it couldn't be judged.
 */
async function stepRead(product: Product, targetName: string, version: string, waitMs: number | null, at = new Date(), held?: Pick<Ctx, "deliveries" | "reads">): Promise<MoveRead> {
  const [targets, chains] = await Promise.all([targetsOf(product.id), chainsOf(product.id)]);
  const target = targets.find((t) => t.name === targetName);
  const chain = chains.find((c) => c.spec.steps.some((s) => s.target === targetName));
  if (!target || !chain) return { value: [], at: at.toISOString(), refreshing: false };
  const policy = await policyOf(product.id).catch(() => null);
  const prior = held ? ((await held.deliveries()).get(target.name)?.last ?? null) : await lastDelivered(product.id, target.name);
  return judgeMove({ product, chain, target, version, prior, schedule: policy?.schedule ?? null, at, reads: held?.reads }, waitMs);
}

/**
 * The tag an Override's press reads a version's judgement on one target
 * afresh by (AFK-6102): that version's alone, so no other version judged
 * there since the server started is read again. Abbreviated, as either
 * commit may be.
 */
export const stepTag = (productId: string, target: string, version: string) => `step:${productId}:${target}:${short(version)}`;

/** A judgement whose read failed lately with no good reading to answer for it (AFK-9207): when afk reads it again. */
export interface Unread {
  unread: string;
}

/** A move's judgement as kept: null while still on its way, `Unread` where its read failed lately. */
type MoveRead = Kept<EvidenceItem[] | null> | Unread | null;

export const isUnreadMove = (r: object | null | undefined): r is Unread => !!r && "unread" in r;

interface MoveInput {
  product: Product;
  chain: DeliveryChain;
  target: DeliveryTarget;
  version: string;
  prior: Delivery | null;
  schedule: OpsSchedule | null;
  at: Date;
  /** What the judgement reads of the store: the store's own where absent. */
  reads?: ChainReads;
}

/**
 * How many moves Releases judges at once, on the board (AFK-10005): a
 * judgement runs its gates' git one after another, so a cold flight of
 * every move at once, after a landing or a boot, forks this many processes
 * at a time at most (rule 2.14), and the rest wait their turn. One, since
 * each spawn holds the thread for itself, about 45 ms at the hub leader's
 * RSS (AFK-7713): two at a time left a look in the minute after a version
 * moved held up to 520 ms at afk's size, one at a time about 300 ms at most.
 * On `globalThis`, as every bundle that reads Releases judges through it.
 */
export const JUDGED_AT_ONCE = 1;
const judgeSlots = ((globalThis as unknown as { __afkJudgeSlotsV1?: { running: number; queue: (() => void)[] } }).__afkJudgeSlotsV1 ??= { running: 0, queue: [] });

/**
 * How long a judgement holds its slot at most: a cold one at afk's size
 * forks about 20 processes in a second or two, so one past this is stuck on
 * a git or a gate that waits, and gives the slot up rather than holding
 * every other move on the board behind it.
 */
export const JUDGE_SLOT_MS = 5_000;

/**
 * The slot's hold at most as a judgement reads it: `JUDGE_SLOT_MS`, or less
 * where `AFK_JUDGE_SLOT_MS` shortens it, as a test whose judgements never
 * settle does (AFK-10149), the way `override-waits.ts` shortens a press's
 * waits. A value past the default, or one that isn't a positive number, reads
 * as the default.
 */
export function judgeSlotMs(): number {
  const n = Number(process.env.AFK_JUDGE_SLOT_MS);
  return n > 0 && n < JUDGE_SLOT_MS ? n : JUDGE_SLOT_MS;
}

/** Run a judgement once one of `JUDGED_AT_ONCE` slots is free; it gives the slot up once it ends, or past `judgeSlotMs()`. */
export async function judging<T>(read: () => Promise<T>): Promise<T> {
  if (judgeSlots.running >= JUDGED_AT_ONCE) await new Promise<void>((r) => judgeSlots.queue.push(r));
  else judgeSlots.running++;
  let given = false;
  const give = () => {
    if (given) return;
    given = true;
    clearTimeout(timer);
    const next = judgeSlots.queue.shift();
    if (next) next();
    else judgeSlots.running--;
  };
  const timer = setTimeout(give, judgeSlotMs());
  timer.unref?.();
  try {
    return await read();
  } finally {
    give();
  }
}

/**
 * A version judged against its chain step: the one place Releases runs
 * `judgeChain`, the grid and an opened move alike. Kept (AFK-1672) by
 * product, target and its spec, version, the prior delivery and what else
 * the judgement takes, and dropped when what it read of the store changes
 * (`judgementReads`). It stands as long as its evidence says by the clock
 * (`standsMs`), `KEPT_MAX_MS` at most, and a minute where it couldn't be
 * judged (AFK-3027); `waitMs` null reads it now, unkept. Its value is null
 * where it can't be judged; the read is null where a kept reading is still
 * on its way, and `Unread` where its read failed lately, as one whose `still`
 * throws does, and no good reading answers for it (`keptUnread`, AFK-9207).
 */
async function judgeMove(m: MoveInput, waitMs: number | null): Promise<MoveRead> {
  const read = (): Promise<ChainJudgement | null> =>
    judging(async () => {
      try {
        return await judgeChain({ product: m.product, target: m.target, version: m.version, prior: m.prior, schedule: m.schedule, git: bareRepoPath(m.product.slug, m.chain.repo), at: m.at, soakWorld: platformSoakWorld, reads: m.reads });
      } catch {
        return null;
      }
    });
  if (waitMs === null) {
    const j = await read();
    return { value: j?.evidence ?? null, at: m.at.toISOString(), refreshing: false };
  }
  const takes = createHash("sha1")
    .update(JSON.stringify([m.chain.name, m.target.spec, m.prior && [m.prior.id, m.prior.version, m.prior.finishedAt], m.schedule, m.product.rolesOn]))
    .digest("base64url");
  const key = `judgement:${m.product.id}:${m.target.name}:${m.version}:${takes}`;
  const k = await keep(
    {
      key,
      ttlMs: GATE_TTL_MS,
      ttlOf: (j) => (j ? Math.min(j.standsMs ?? KEPT_MAX_MS, KEPT_MAX_MS) : GATE_TTL_MS),
      tags: [stepTag(m.product.id, m.target.name, m.version)],
      read,
      // Through the read's own chain reads while it is open, so a cold read stamps each judgement in no statements of its own (AFK-11946).
      still: async (j) => (j ? judgementReads(m, j, m.reads) : ""),
    },
    waitMs,
  );
  if (!k) {
    const retryAt = keptUnread(key);
    return retryAt ? { unread: retryAt } : null;
  }
  return { ...k, value: k.value?.evidence ?? null };
}

/**
 * A slow read outside the store, kept by `key` for `ttlMs` where the read
 * keeps (`ctx.keep`), read now where it doesn't. Undefined where a kept
 * reading is still on its way; `throws` keeps a throw as the reading, and
 * throws it again.
 */
async function kept<T>(ctx: Ctx, key: string, ttlMs: number, read: () => Promise<T>, still?: (value: T) => Promise<string>, throws = false): Promise<{ value: T; refreshing: boolean; at: string } | undefined> {
  if (!ctx.keep) return { value: await read(), refreshing: false, at: ctx.at.toISOString() };
  const k = await keep<{ ok: true; value: T } | { ok: false; error: Error }>(
    {
      key,
      ttlMs,
      read: () => read().then((value) => ({ ok: true as const, value }), (error: Error) => (throws ? { ok: false as const, error } : Promise.reject(error))),
      still: still && (async (r) => (r.ok ? still(r.value) : "")),
    },
    ctx.waitMs,
  );
  if (!k) return undefined;
  if (!k.value.ok) throw k.value.error;
  return { value: k.value.value, refreshing: k.refreshing, at: k.at };
}

/** A chain step's evidence as gates: what is met, under way, not yet, or held on a person. */
export function evidenceGates(evidence: EvidenceItem[]): ReleaseGate[] {
  return evidence.filter(shownEvidence).map(gateOf);
}

/** Checks run from what the step runs, and having come from the workshop is the path itself. */
const shownEvidence = (e: EvidenceItem) => !(e.key === "checks" || (e.met && (e.key === "step" || e.key === "rollback")));

function gateOf(e: EvidenceItem): ReleaseGate {
  const detail = e.override ? `${e.label} (overridden by ${e.override.by}: ${e.override.reason})` : e.label;
  const label = `${shortLabel(e)}${e.override ? ` (overridden by ${e.override.by})` : ""}`;
  const mark = e.met ? "met" : underWay(e) ? "under-way" : "not-yet";
  return { key: e.key, label, detail: detail === label ? null : detail, mark, ...(!e.met && e.overridable ? { overridable: true } : {}) };
}

/** Whether an unmet line reads as under way: one of `UNDER_WAY`'s gates reading what it does while it moves. */
function underWay(e: EvidenceItem): boolean {
  return UNDER_WAY.some(([of, reads]) => of(e.key) && reads(e.label));
}

/** The gates whose unmet line can read as under way, by key, and the reading that says so. */
const UNDER_WAY: readonly [(key: string) => boolean, (label: string) => boolean][] = [
  // A gate counting time down.
  [(k) => COUNTING_KEYS.has(k) || /^(soak|no-eval):/.test(k), (l) => /to go$/.test(l)],
  // A range's review reading.
  [(k) => k === "range", (l) => /is reading/.test(l)],
  // Journeys replaying against the build, or replaying a lost one again.
  [(k) => k === "journeys-replayed", (l) => / replaying (against|on) /.test(l) || LOST_ONCE.test(l)],
  // A whole check running, or waiting for room (AFK-11878); a red one is not yet, with its Override.
  [(k) => k.startsWith("check:"), checkUnderWay],
];

/** The gates that count time down by their own keys. */
const COUNTING_KEYS: ReadonlySet<string> = new Set(["soak", "watch", "targets", "targets:watch", "watched"]);

/** A soak line's label once afk soaked the candidate again from a start. */
const SOAKED_AGAIN = /soaked it again from/;

/** Each soak line's short label once afk soaked the candidate again, or is to (AFK-12235), by its key and its label, first match wins: it says so, since on a phone it is all that shows. */
const SOAKED_AGAIN_SHORT: readonly [key: string, reads: (label: string, met: boolean) => boolean, short: string][] = [
  ["soak:targets", (l) => /; afk soaks it again once/.test(l), "targets: crossed, soaked again next"],
  ["soak:targets", (l, met) => met && SOAKED_AGAIN.test(l), "targets: within since soaked again"],
  ["soak:targets", (l) => /crossed the register's targets again/.test(l), "targets: crossed again, staging free"],
  ["soak:targets", (l) => SOAKED_AGAIN.test(l), "targets: soaked again, no reading yet"],
  ["soak:probes", (l) => SOAKED_AGAIN.test(l) && / not read since /.test(l), "probes: not read since soaked again"],
];

/** A soak line's short label after a re-soak, from `SOAKED_AGAIN_SHORT`; null for any other line. */
function soakedAgainShort(e: EvidenceItem): string | null {
  return SOAKED_AGAIN_SHORT.find(([key, reads]) => key === e.key && reads(e.label, e.met))?.[2] ?? null;
}

/** The floor's short label: the policy's soak, or a place's own (AFK-5515), counting again after a re-soak (AFK-12235), or with time in its maintenance window aside (AFK-12236). */
function floorShort(l: string): string {
  const m = /soaked (.+?) of the policy's (.+?)(:|$)/.exec(l);
  if (m) return `soak: ${m[1]} of ${m[2]}`;
  const again = /soaked again on (\S+) (.+?) of its floor (.+?),/.exec(l);
  if (again) return `soak again: ${again[2]} of ${again[3]} on ${again[1]}`;
  const floor = /soaked (.+?) on (\S+) of its floor (.+?)(?:, not counting (.+?) in its maintenance window)?(?::|$)/.exec(l);
  if (floor) return `soak: ${floor[1]} of ${floor[3]} on ${floor[2]}${floor[4] ? `, ${floor[4]} window aside` : ""}`;
  return /hasn't reached/.test(l) ? "soak: not there yet" : "soak: can't be judged";
}

/** A place's own `soak:targets` line in a few words, saying the hours a maintenance window set aside where it is met (AFK-12236). */
function soakTargetsShort(l: string, met: boolean): string {
  const aside = /, ([^,]+?) set aside for its maintenance window/.exec(l);
  if (met) return `targets: within over the soak${aside ? `, ${aside[1]} set aside` : ""}`;
  return /crossed/.test(l) ? "targets: crossed in the soak" : /nothing signed/.test(l) ? "targets: no signed targets" : "targets: no reading of the soak";
}

/**
 * One of a place's own soak lines (AFK-5515, `soak.ts`) in a few words:
 * a count as far as it has got, a reading as it stands, or why it holds.
 */
function soakShort(e: EvidenceItem): string {
  const l = e.label;
  const word = l.slice(0, l.indexOf(":"));
  if (!e.met) {
    if (/isn't a staging place/.test(l)) return `${word}: not on staging`;
    if (/hasn't reached/.test(l)) return `${word}: not there yet`;
    if (/declares? no \.afk\/load\.yaml/.test(l)) return `${word}: no load command`;
    if (/printed no `afk-soak/.test(l)) return `${word}: missing`;
    if (/ refused it/.test(l)) return `${word}: a round refused it`;
    if (/ yet$/.test(l)) return `${word}: no reading yet`;
  }
  if (e.key === "soak:targets") return soakTargetsShort(l, e.met);
  const short = l.replace(/: [^:]+ to go$/, "").replace(/ on [a-z0-9][a-z0-9._-]*/i, "").replace(/, [^,]+? set aside for its maintenance window/, "");
  return short.length > 60 ? `${short.slice(0, 57)}…` : short;
}

/** The published gate's reading in a few words (AFK-12419): the public commit, or not yet. */
function publishedShort(e: EvidenceItem): string {
  const m = / as ([0-9a-f]{7,})$/.exec(e.label);
  if (e.met) return m ? `published: as ${m[1]}` : "published: nothing to wait for";
  return /yet$/.test(e.label) ? "published: not yet" : "published: can't be read";
}

/** A gate's reading in a few words, from the line `judgeChain` writes. */
function shortLabel(e: EvidenceItem): string {
  const l = e.label;
  const tool = e.key.startsWith("tool:") ? e.key.slice(5).split("@")[0] : null;
  switch (true) {
    case e.key === "step":
      return l.replace(/:.*$/, "");
    case e.key === "soak":
      return floorShort(l);
    case e.key.startsWith("soak:"):
      return soakedAgainShort(e) ?? soakShort(e);
    case e.key.startsWith("check:"):
      return checkShort(l);
    case e.key === "watch": {
      const m = /: (.+) to go$/.exec(l);
      return e.met ? "watch: over" : m ? `watch: ${m[1]} to go` : "watch: can't be judged";
    }
    case e.key === "targets" || e.key === "targets:watch": {
      const half = e.key === "targets" ? "soak" : "watch";
      const m = /: (.+) to go$/.exec(l);
      if (e.met) return /no watch open/.test(l) ? "targets: no watch open" : `targets: within over the ${half}`;
      if (m) return `targets: within, ${m[1]} to go`;
      if (/crossed the register's targets/.test(l)) return `targets: crossed in the ${half}`;
      if (/names no (soak|watch):/.test(l)) return `targets: the policy names no ${half}:`;
      if (/nothing signed/.test(l)) return "targets: no signed targets";
      return /no readings|hasn't run|hasn't reached|runs no code/.test(l) ? `targets: no reading of the ${half}` : "targets: can't be judged";
    }
    case e.key === "published":
      return publishedShort(e);
    case e.key === "watched": {
      const m = /: (.+) to go$/.exec(l);
      if (e.met) return "watched: over, within";
      if (m) return `watched: within, ${m[1]} to go`;
      if (/crossed the register's targets/.test(l)) return "watched: crossed in the watch";
      if (/cut short/.test(l)) return "watched: cut short";
      if (/hasn't reached/.test(l)) return "watched: not taken there yet";
      return /no readings|can't be read/.test(l) ? "watched: no reading of the watch" : "watched: can't be judged";
    }
    case e.key === "window":
      return e.met ? "window: open" : /next opens \d{4}-\d\d-\d\d[T ]\d\d:\d\d/.test(l) ? `window: opens ${l.replace(/^[\s\S]*?next opens (\d{4}-\d\d-\d\d)[T ](\d\d:\d\d)[\s\S]*$/, "$1 $2 UTC")}` : /names no window/.test(l) ? "window: none named" : "window: closed";
    case e.key === "verified": {
      if (!e.met) return /names no range review/.test(l) ? "verified: some need a range review this step doesn't name" : "verified: can't be read";
      const n = (r: RegExp) => Number(r.exec(l)?.[1] ?? 0);
      // The reading counts every commit the range review reads in its one last figure (AFK-2916), and *all*
      // is judged on its words: the Do part alone, counting two or more, so a part this can't read never sums up as all.
      if (/: nothing to verify$/.test(l)) return "verified: nothing to verify";
      const alone = /: (\d+) verified at (?:its|their) Do$/.exec(l);
      if (alone) return alone[1] === "1" ? "verified: 1 at its Do" : "verified: all at their Do";
      // "N the lander's export" and "N the lander's regeneration" with no verb are the words of a delivery evaluated before AFK-2916.
      const [atDo, exported, roles, left, regenerated] = [/(\d+) verified at/, /(\d+) (?:(?:is|are) )?the lander's export/, /(\d+) passed by the roles/, /(\d+) read by the range review/, /(\d+) the lander's regeneration/].map(n);
      const leftAll = left + regenerated;
      const parts = [atDo ? `${atDo} at ${atDo === 1 ? "its" : "their"} Do` : "", exported ? `${exported} ${exported === 1 ? "is" : "are"} the store's export` : "", roles ? `${roles} by the roles` : "", leftAll ? `${leftAll} left for the range review` : ""].filter(Boolean);
      if (parts.length === 0) return "verified: can't be read";
      return `verified: ${parts.join(", ")}`;
    }
    case e.key === "range": {
      if (e.met) return /nothing to review/.test(l) ? "range review: nothing to review" : "range review: passed";
      if (/is reading/.test(l)) return "range review: reading";
      const m = /failed .* with (\d+) finding/.exec(l);
      if (m) return `range review: failed, ${m[1]} finding${m[1] === "1" ? "" : "s"}`;
      return /no release Verify has read/.test(l) ? "range review: not asked for yet" : "range review: can't be read";
    }
    case e.key === "journeys-accepted": {
      if (e.met) return "journeys accepted: all";
      if (/no complete journey yet/.test(l)) return "journeys accepted: no complete journey yet";
      const m = /: (\d+) of /.exec(l);
      // One journey whose new recording failed, waits or is recording has nothing waiting on a person (AFK-5906).
      if (m?.[1] === "1" && /so there is nothing to accept yet/.test(l)) return "journeys accepted: nothing to accept yet";
      return m ? `journeys accepted: ${m[1]} waiting` : "journeys accepted: can't be judged";
    }
    case e.key === "journeys-replayed": {
      if (e.met) return "journeys replayed: passed";
      if (/no complete journey yet/.test(l)) return "journeys replayed: no complete journey yet";
      // A step over the Q2 target (AFK-4637): its journey, number, time and the target.
      const slow = /: (\S+?)'s step (\d+)\. .* took (\d[\d.,]* m?s) on .* over the (\d[\d.,]* m?s) Q2 target/.exec(l);
      if (slow) return slowReplayShort(slow[1], slow[2], slow[3], slow[4]);
      // Rounds on a staging place (AFK-5510), as `roundsItem` words them.
      const twice = /: (\S+) failed twice in round \d+ on (\S+)/.exec(l);
      if (twice) return `journeys replayed: ${twice[1]} failed twice on ${twice[2]}`;
      const round = /: round (\d+) (?:replaying )?on (\S+)(?: (couldn't run))?/.exec(l);
      if (round) return round[3] ? `journeys replayed: round ${round[1]} couldn't run on ${round[2]}` : `journeys replayed: round ${round[1]} replaying on ${round[2]}`;
      const none = /: no round yet on (\S+)/.exec(l);
      if (none) return `journeys replayed: no round yet on ${none[1]}`;
      const nowhere = /: (\S+)'s place names no URL/.exec(l);
      if (nowhere) return `journeys replayed: ${nowhere[1]} names no URL`;
      if (/run only from a hub's cell/.test(l)) return "journeys replayed: rounds run only from a hub";
      // A replay its cell lost once, running again (AFK-6522).
      const again = LOST_ONCE.exec(l);
      if (again) return `journeys replayed: lost once, runs again at ${again[1]}`;
      const failed = /: (\S+) failed on (.+?)(?: at step (\d+)\.|, before| *:|$)/.exec(l);
      if (failed) return `journeys replayed: ${failed[1]} failed on ${failed[2]}${failed[3] ? ` at step ${failed[3]}` : ""}`;
      if (/ replaying against /.test(l)) return "journeys replayed: replaying";
      return /no replay yet/.test(l) ? "journeys replayed: no replay yet" : "journeys replayed: can't be judged";
    }
    case e.key.startsWith("floor:"):
      return e.met ? "floor: the App Store sells a build it accepts" : /can't be judged|can't be read|isn't in/.test(l) ? "floor: can't be judged" : "floor: above the build on sale";
    case tool !== null:
      return e.met ? `${tool}: passed` : `${tool}: no passing call yet`;
    case e.key.startsWith("hosted:"):
      return l.length > 60 ? `${l.slice(0, 57)}…` : l;
    // Staging's proof (AFK-9439), as row W1 of AFK-9415's plan labels it; its reading says how many changes.
    case e.key.startsWith("shown:"):
      return `shown on ${e.key.slice("shown:".length)}`;
    // A step's `changes` gate (AFK-9593): the change it names for a person's approval, its place left to the line under it.
    case e.key === "changes":
      return l.replace(/^(your approval: \S+) in .*$/, "$1");
    // The ops manager's reads before confirming (AFK-9442), labelled as row W1 of AFK-9415's plan labels a gate: the alert it names, whole.
    case e.key === "alerts": {
      if (e.met) return "alerts: quiet";
      const one = /^(.+) reads bad(?: since .*)?$/.exec(l);
      if (one) return `alert: ${one[1]}`;
      const many = /^(\d+) of \d+ alert groups read bad$/.exec(l);
      if (many) return `alerts: ${many[1]} read bad`;
      return /^no reading yet/.test(l) ? "alerts: no reading yet" : "alerts: can't be read";
    }
    case e.key.startsWith("no-eval:"): {
      const quiet = /^no eval in (.+) for \S+$/.exec(l);
      if (e.met) return quiet ? `no eval in ${quiet[1]}` : "no eval: quiet";
      const ran = /^an eval ran in (.+) \S+ ago: (\S+) to go$/.exec(l);
      if (ran) return `eval in ${ran[1]}: ${ran[2]} to go`;
      const runs = /^an eval runs in (.+)$/.exec(l);
      if (runs) return `eval running in ${runs[1]}`;
      return /no such cell/.test(l) ? "no eval: no such cell" : "no eval: can't be read";
    }
    default:
      return l.length > 60 ? `${l.slice(0, 57)}…` : l;
  }
}

/**
 * The repo that declares the environments, where no chain or target moves
 * from it (a product split across repos, as Fixture split is): one row, its
 * workshop, so its main stays on Releases.
 */
async function environmentGroup(ctx: Ctx, repo: string): Promise<ReleaseGroup> {
  const cell = await workshopCell(ctx, repo);
  return { key: `env:${repo}`, heading: repo, places: [workshopOf(repo)], rows: [finish({ key: `env:${repo}`, name: repo, line: null, repo, chain: null, takes: [repo], places: [commitPlace("Workshop", repo)], cells: [cell], moves: [] })] };
}

/* ---------- a product with neither chains nor targets ---------- */

/**
 * One row named for the product: its repo's main, then stg
 * and prd where the Ops schedule names a health URL for each. Between them
 * what afk knows: the soak and the window.
 */
async function productGroup(ctx: Ctx): Promise<ReleaseGroup> {
  const { product, schedule } = ctx;
  const places: ReleasePlace[] = [];
  const cells: ReleaseCell[] = [];
  const repo = ctx.envRepo ?? product.repos[0]?.name ?? null;
  if (repo) {
    places.push(workshopOf(repo));
    cells.push(await workshopCell(ctx, repo));
  }
  const read = await healthPlaces(ctx, healthsOf(schedule, []));
  places.push(...read.places);
  cells.push(...read.cells);
  const moves = await healthMoves(ctx, places, cells);
  if (places.length === 0) {
    places.push({ key: "workshop", label: "Workshop", line: "nothing follows main", health: null, url: null });
    cells.push(emptyCell("no repo and no environment"));
  }
  // The workshop and each health URL report a commit of the product's repo.
  const named = places.map((p) => commitPlace(p.label, repo));
  return { key: "product", heading: product.name, places, rows: [finish({ key: "product", name: product.name, line: null, repo, chain: null, takes: repo ? [repo] : [], places: named, cells, moves })] };
}

/** A health URL the Ops schedule names, and the place it reports. */
interface Health {
  key: "stg" | "prd";
  label: string;
  url: string;
}

/**
 * The places the Ops schedule names a health URL for (`stg_health`,
 * `prod_health`), less any a target already reports: one of its name, or one
 * whose own `health` is that URL (AFK-9258).
 */
function healthsOf(schedule: OpsSchedule | null, targets: DeliveryTarget[]): Health[] {
  const taken = (key: string, url: string) => targets.some((t) => t.name === key || ("health" in t.spec && t.spec.health === url));
  const healths: Health[] = [];
  if (schedule?.stgHealth && !taken("stg", schedule.stgHealth)) healths.push({ key: "stg", label: "stg", url: schedule.stgHealth });
  if (schedule?.prodHealth && !taken("prd", schedule.prodHealth)) healths.push({ key: "prd", label: "prd", url: schedule.prodHealth });
  return healths;
}

/** Each health URL's place and the commit it reports. */
async function healthPlaces(ctx: Ctx, healths: Health[]): Promise<{ places: ReleasePlace[]; cells: ReleaseCell[] }> {
  // Each kept by its URL (AFK-1672): one that doesn't answer holds the page for no longer than the wait.
  const reads = await Promise.all(healths.map((h) => kept(ctx, `health:${h.url}`, PLACE_TTL_MS, () => ctx.world.health(h.url))));
  const places: ReleasePlace[] = [];
  const cells: ReleaseCell[] = [];
  for (const [i, h] of healths.entries()) {
    const read = reads[i];
    const commit = read?.value ?? null;
    places.push({ key: h.key, label: h.label, line: h.key === "prd" ? "moves on the release train" : "the health check reports what runs here", health: read ? (commit ? "healthy" : "down") : null, url: originOf(h.url) });
    cells.push(!read ? emptyCell("reading the health check") : commit ? { ...commitCell(commit, null), line: "the health check reports it" } : emptyCell("the health check doesn't answer"));
  }
  return { places, cells };
}

/** Between each place and the next, what afk knows without a chain: the release train's soak and window onto prd. */
function healthMoves(ctx: Ctx, places: ReleasePlace[], cells: ReleaseCell[]): Promise<MoveIn[]> {
  return Promise.all(
    cells.slice(1).map(async (here, i): Promise<MoveIn> => {
      const before = cells[i];
      if (!before.version || same(before.version, here.version)) return quiet(before.version ? "nothing new" : "—", null);
      return places[i + 1].key === "prd" ? await trainMove(ctx, before.version) : { version: before.version, gates: [], quiet: null, deliveryId: null };
    }),
  );
}

/**
 * Beside a product's chains and targets, the places its Ops schedule names
 * a health URL for that no target reports (AFK-9258), as a group of their
 * own: production a person releases outside afk stays on Releases once a
 * target that deploys no app arrives.
 */
async function healthGroup(ctx: Ctx, healths: Health[]): Promise<ReleaseGroup> {
  const { product } = ctx;
  const repo = ctx.envRepo ?? product.repos[0]?.name ?? null;
  const { places, cells } = await healthPlaces(ctx, healths);
  const moves = await healthMoves(ctx, places, cells);
  const named = places.map((p) => commitPlace(p.label, repo));
  return { key: "health", heading: product.name, places, rows: [finish({ key: "health", name: product.name, line: null, repo, chain: null, takes: repo ? [repo] : [], places: named, cells, moves })] };
}

/** The release train's gates for stg's commit moving to prd: the soak, from when the train first saw it there, and the window. */
async function trainMove(ctx: Ctx, stg: string): Promise<MoveIn> {
  const { schedule, at } = ctx;
  const version = stg;
  const gates: ReleaseGate[] = [];
  if (schedule?.soakMs) {
    const since = await stgCommitFirstSeen(ctx.product.id, stg);
    if (since) {
      const soaked = at.getTime() - Date.parse(since);
      gates.push({
        key: "soak",
        label: `soak: ${span(soaked)} of ${span(schedule.soakMs)}`,
        mark: soaked >= schedule.soakMs ? "met" : "under-way",
      });
    } else gates.push({ key: "soak", label: `soak: ${span(schedule.soakMs)} once stg runs it`, mark: "not-yet" });
  }
  if (schedule?.windows.length) {
    const open = promotionWindowOpen(schedule, at);
    const next = open ? null : nextWindowOpening(schedule, at);
    gates.push({ key: "window", label: open ? "inside a promotion window" : `window: ${next ? `opens ${utcWords(next)}` : schedule.windows[0].text}`, mark: open ? "met" : "not-yet" });
  }
  return { version, gates, quiet: null, deliveryId: null };
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/* ---------- afk itself ---------- */

/**
 * Install now's evidence for `to`, through the one kept reading the version
 * panel shares (`keptReleaseEvidence`, AFK-2109). Null while a reading is on
 * its way; its value null where this server isn't a release. A stand-in
 * world, or a reading at another time, reads live.
 */
async function keptReleaseEvidence(ctx: Ctx, to: string | null) {
  const { keptReleaseEvidence: kept, releaseEvidence } = await import("./release-evidence");
  if (!ctx.keep) return { value: await releaseEvidence(to).catch(() => null), refreshing: false, at: ctx.at.toISOString() };
  return kept(to, ctx.waitMs);
}

/** Install now's evidence as gates (AFK-1751): the `verified` line, always met, and the range review's. */
function releaseEvidenceGates(e: ReleaseEvidence): ReleaseGate[] {
  return [
    { key: "verified", label: e.line, mark: "met" },
    { key: "range", label: e.range.label, mark: e.range.met ? "met" : e.reviewing ? "under-way" : "not-yet" },
  ];
}

/** afk's release row: the workshop, the hub and the cells. Only a hub installs afk (AFK-2282), so off one there is none. */
async function afkReleaseGroup(ctx: Ctx, hubTarget: string | null): Promise<ReleaseGroup | null> {
  return onHub() ? hubReleaseGroup(ctx, hubTarget) : null;
}

/** afk's release row, the group and the move on it, by key. */
export const AFK_RELEASE_GROUP = "afk-release";
export const AFK_RELEASE_ROW = "afk";

/**
 * Releases as one person may see it (AFK-1723): afk's release group is the
 * installation's, as `/api/status` keeps its release (`statusFor`). On a hub
 * it carries the train's builds and proof and every hosted cell's name and
 * chart, and a hosted cell may serve other clients, so only an Admin at All
 * clients is sent it.
 */
export function releasesSeenBy(payload: ReleasesPayload, sight: Sight, reader: ReleasesReader | null = null): ReleasesPayload {
  const worded = reader ? approvalsSeenBy(payload, reader) : payload;
  if (adminAll(sight)) return worded;
  return { ...worded, groups: worded.groups.filter((g) => g.key !== AFK_RELEASE_GROUP) };
}

/** "your", as the kept reading words a Production approver's approval before any reader's cut. */
const YOUR = "your";

/** The words of a Production approver's approval, `whose` being "your" or the group's (AFK-14586). */
const APPROVAL_WORDS = {
  stored: (whose: string) => `${whose} approval`,
  asked: (whose: string) => `${whose} approval, once it is asked for`,
  step: (whose: string) => `moves on ${whose} approval`,
};

/**
 * Who reads Releases' cut (AFK-14586): the reader as `whoseOf` takes them,
 * and whether they are one of the Production approvers at the product, the
 * people a stored Delivery's Inbox item is addressed to (`addresseesOf`).
 */
export interface ReleasesReader {
  id: string | null;
  signOut: string | null;
  approves: boolean;
}

/**
 * The reader a request names, at a product (AFK-14586): on a hub, the person
 * the proxy named, one of its Production approvers where a group they hold
 * reaches it, read from the role world once; a machine, which names no
 * person, is none. A Mac's one person approves everything there is.
 */
export async function releasesReaderOf(req: Request, productId: string, hub = onHub()): Promise<ReleasesReader> {
  const id = personIdOf(personFrom(req));
  if (!hub) return { id, signOut: null, approves: true };
  const approves = !!id && groupsAt(await keptRoleWorld(), id, { kind: "product", id: productId }).some((g) => g.role === "production");
  return { id, signOut: DOOR_LOGOUT, approves };
}

/** Releases' answer as the request's reader reads whose approval (AFK-14586); a reading still under way as it is. */
export async function releasesReadBy(payload: ReleasesPayload | ReleasesWaiting, req: Request): Promise<ReleasesPayload | ReleasesWaiting> {
  if (isWaiting(payload)) return payload;
  return approvalsSeenBy(payload, await releasesReaderOf(req, payload.productId));
}

/**
 * The kept reading as one reader reads whose approval each line waits on
 * (AFK-14586): a Production approver reads *your approval*, as the reading
 * has it, and anyone else the group's, *the Production approvers'
 * approval*, under way rather than theirs, still opening its Inbox item. So
 * a row waits on its reader only where some gate is still theirs.
 */
function approvalsSeenBy(payload: ReleasesPayload, reader: ReleasesReader): ReleasesPayload {
  const whose = whoseOf(reader.approves ? { ...PRODUCTION_APPROVERS, you: true } : PRODUCTION_APPROVERS, reader);
  if (whose === YOUR) return payload;
  const gate = (g: ReleaseGate): ReleaseGate => (g.approval ? { ...g, label: APPROVAL_WORDS[g.approval](whose), ...(g.mark === "you" ? { mark: "under-way" as const } : {}) } : g);
  return {
    ...payload,
    groups: payload.groups.map((g) => ({
      ...g,
      places: g.places.map((p) => (p.onApproval ? { ...p, line: APPROVAL_WORDS.step(whose) } : p)),
      rows: g.rows.map((r) => {
        const moves = r.moves.map((m) => ({ ...m, gates: m.gates.map(gate) }));
        return { ...r, moves, waitsOnYou: moves.some((m) => m.gates.some((x) => x.mark === "you")) };
      }),
    })),
  };
}

/** afk's own repo: the one its environments are declared in. */
const afkRepo = (ctx: Ctx) => ctx.envRepo ?? ctx.product.repos[0]?.name ?? null;

/** What afk's release row releases: afk's own commits, from no chain. */
function afkRow(ctx: Ctx): Pick<ReleaseRow, "repo" | "chain" | "takes"> {
  const repo = afkRepo(ctx);
  return { repo, chain: null, takes: repo ? [repo] : [] };
}

/** What afk's release row reads of the store: kept, so a look whose reading stands reads none of it (AFK-3922). */
interface ReleaseRowRead {
  /** The workshop's build in the train, with time so far against the last eight builds'. */
  building: ReleaseCell["building"];
  /** When the hub's target last took a delivery. */
  lastAt: string | null;
  move: MoveIn;
  /** The hosted cells' rows; each one's state is read on the look. */
  cells: Cell[];
}

/** A kept release row's key: Releases' tag reads it afresh on a press. */
const releaseRowKey = (productId: string) => `release-row:${productId}`;

/**
 * afk's release row as the store and the kept readings it holds have it
 * (AFK-3922): the train, the hub's last delivery, the move onto the hub and
 * the cells' rows. Read once and kept while what it read stands: the
 * builds, the deliveries (`releasesDeliveriesStamp`, so another product's
 * stand it) and the cells, and the proof, evidence and step readings it
 * holds (`nests`). A press on Releases reads it afresh by Releases' own
 * tag. A stand-in world, or a reading at another time, reads it live.
 */
async function releaseRowRead(ctx: Ctx, hubTarget: string | null): Promise<ReleaseRowRead | null> {
  const read = () => readReleaseRow(ctx, hubTarget);
  if (!ctx.keep) return read();
  const id = ctx.product.id;
  const k = await keep({ key: releaseRowKey(id), ttlMs: KEPT_MAX_MS, nests: true, watchRead: true, stillFor: { deliveries: () => releasesDeliveriesStamp(id) }, tags: [`releases:${id}`], read }, ctx.waitMs, RELEASES_COLD_WAIT_MS);
  // A row refreshing only because the step's judgement it holds couldn't be read says that instead (AFK-9207).
  return k ? { ...k.value, move: k.refreshing && k.value.move.version && !k.value.move.refreshing && !k.value.move.gatesUnread ? { ...k.value.move, refreshing: { readAt: k.at } } : k.value.move } : null;
}

async function readReleaseRow(ctx: Ctx, hubTarget: string | null): Promise<ReleaseRowRead> {
  const { hubReleaseRow, installable, runningVersion } = await import("./release-train");
  const { cellsAtChart } = await import("./cells/coordinator");
  const [view, last, cv] = await Promise.all([hubReleaseRow(ctx.product), hubTarget ? ctx.deliveries().then((d) => d.get(hubTarget)?.last ?? null) : null, cellsAtChart().catch(() => null)]);
  const running = runningVersion();
  let building: ReleaseCell["building"] = null;
  if (view?.building) {
    const built = await listReleaseBuilds(ctx.product.id, { built: true, limit: 8 });
    const times = built.filter((b) => b.endedAt).map((b) => Date.parse(b.endedAt!) - Date.parse(b.createdAt)).sort((a, b) => a - b);
    building = { sha: view.building.sha, startedAt: view.building.createdAt, typicalMs: times.length ? times[Math.floor(times.length / 2)] : null };
  }

  // An evaluated release stays the move whatever has built since (AFK-4278): Install now installs it.
  const prepared = view?.prepared && installable(view.prepared) ? view.prepared : null;
  const next = prepared?.sha ?? (view?.built && !same(view.built.sha, running) ? view.built.sha : (view?.building?.sha ?? null));
  let move: MoveIn;
  if (!view || !next || same(next, running)) move = quiet("nothing new", null);
  else {
    const gates: ReleaseGate[] = [];
    // A prepared release is a built one, however many have built since.
    const isBuilt = (!!prepared && same(prepared.sha, next)) || (!!view.built && same(view.built.sha, next));
    gates.push(
      isBuilt
        ? { key: "built", label: "built", mark: "met" }
        : view.building && same(view.building.sha, next)
          ? { key: "built", label: "building", mark: "under-way" }
          : { key: "built", label: "not built", mark: "not-yet" },
    );
    const read = await keptReleaseEvidence(ctx, next);
    const evidence = read?.value ?? null;
    if (evidence) gates.push(...releaseEvidenceGates(evidence));
    // The prepared delivery's own chain step (AFK-6183), whose unmet lines are what Install now refuses on:
    // each line replaces Install now's of the same key, and an unmet one is overridden on that delivery.
    const step = prepared?.state === "evaluated" && prepared.deployCommit && hubTarget ? await stepRead(ctx.product, hubTarget, prepared.deployCommit, ctx.keep ? ctx.waitMs : null, ctx.at, ctx) : null;
    const stepUnread = isUnreadMove(step) ? { retryAt: step.unread } : null;
    for (const g of evidenceGates(step && !isUnreadMove(step) ? (step.value ?? []) : [])) {
      const at = gates.findIndex((x) => x.key === g.key);
      if (at >= 0) gates[at] = g;
      else gates.push(g);
    }
    // The hub moves on the ops manager's promotion or a Production approver's Install now (AFK-5520): neither is yours
    // to wait on, and a built release nobody has prepared waits on the ops manager, or afk where its lines name it (AFK-9441).
    if (prepared?.state === "running") gates.push({ key: "delivering", label: "installing", mark: "under-way" });
    // Where the hub's line names afk, afk delivers it once its gates are met, and Install now only goes sooner (AFK-9440, W4).
    else if (prepared?.state === "evaluated") gates.push({ key: "install", label: hubByAfk(ctx, hubTarget) ? "afk delivers it once the gates are met" : HUB_PRESS, mark: "not-yet", install: true });
    else if (isBuilt) gates.push({ key: "install", label: (await hubAfkPrepares(ctx, hubTarget)) ? AFK_UNPREPARED : HUB_UNPREPARED, mark: "not-yet" });
    const stepRefreshing = prepared?.state === "evaluated" && prepared.deployCommit && hubTarget && !stepUnread && (!step || (!isUnreadMove(step) && step.refreshing));
    const refreshing = !read || read.refreshing ? { readAt: read?.at ?? null } : stepRefreshing ? { readAt: step && !isUnreadMove(step) ? step.at : null } : null;
    move = { version: next, gates, quiet: null, deliveryId: prepared?.deliveryId ?? null, ...(refreshing ? { refreshing } : {}), ...(stepUnread ? { gatesUnread: stepUnread } : {}) };
  }

  return { building, lastAt: last?.finishedAt ?? null, move, cells: cv?.cells ?? [] };
}

/** Who moves afk's hub (AFK-5520): the ops manager's promotion, or a Production approver's own press. */
export const HUB_MOVERS = "moves on the ops manager's promotion once the gates are met, or a Production approver's Install now";
/** The prepared release's last gate on the hub (AFK-5520): a Production approver's press, beside the promotion. */
export const HUB_PRESS = "a Production approver's Install now";
/** A built release nothing has prepared yet (AFK-5520): no person prepares, and the ops manager does. */
export const HUB_UNPREPARED = "the ops manager prepares it and puts it on staging";
/** The same where the hub's and its staging step's lines name afk, which prepares each build itself (AFK-9441). */
export const AFK_UNPREPARED = "afk prepares it and puts it on staging";

async function hubReleaseGroup(ctx: Ctx, hubTarget: string | null): Promise<ReleaseGroup> {
  const { runningVersion } = await import("./release-train");
  const { cellsAtChart } = await import("./cells/coordinator");
  const r = await releaseRowRead(ctx, hubTarget);
  const running = runningVersion();
  // No product keeps an integration (AFK-5519, AFK-10070): afk's workshop is main, as any repo's is.
  const repo = afkRepo(ctx);
  const w: { place: ReleasePlace; cell: ReleaseCell } = repo
    ? { place: workshopOf(repo), cell: await workshopCell(ctx, repo) }
    : { place: { key: "workshop", label: "Workshop", line: "nothing here follows main", health: null, url: null }, cell: emptyCell("no repo on this board") };
  if (r?.building) w.cell = { ...w.cell, building: r.building };
  const hub: ReleasePlace = { key: hubTarget ?? "hub", label: hubTarget ?? "hub", line: hubByAfk(ctx, hubTarget) ? "moves when afk delivers, or on a Production approver's Install now" : HUB_MOVERS, health: "healthy", url: null };
  const hubCell = commitCell(running, r?.lastAt ?? null, "the running version isn't known");
  const move: MoveIn = r?.move ?? { ...quiet("being read", null), refreshing: { readAt: null } };

  // The cells follow the hub by themselves: the chart each runs, and nothing gates the move.
  // Read without their rooms (AFK-2467), each one's state as this server last heard its agent (AFK-3922).
  const cv = await cellsAtChart(r?.cells ?? []).catch(() => null);
  const hosted = cv?.cells ?? [];
  const chart = cv?.chart?.version ?? null;
  const behind = hosted.filter((c) => chart && c.chartVersion !== chart);
  const cellsPlace: ReleasePlace = {
    key: "cells",
    label: "cells",
    line: "follow the hub by themselves",
    health: hosted.length === 0 ? null : hosted.every((c) => c.state === "connected") ? "healthy" : "starting",
    url: null,
  };
  const cellsCell: ReleaseCell = chart
    ? {
        version: `afk-cell ${chart}`,
        commit: false,
        at: null,
        line: behind.length ? `${listed(behind.map((c) => `${c.name} at ${c.chartVersion ?? "?"}`))}` : listed(hosted.map((c) => c.name)) || null,
        empty: null,
        building: null,
        ...(hosted.length ? { follows: behind.length === 0 } : {}),
      }
    : emptyCell("this hub names no cell chart");
  const upgrades = "each cell upgrades to the chart the hub names";
  const toCells = quiet(behind.length ? upgrades : `nothing new: ${upgrades}`, upgrades);
  // What copies the release out after the cells (AFK-12419): ghcr, the step after the hub in its chain.
  const copies = await releaseCopies(ctx, hubTarget);
  return {
    key: AFK_RELEASE_GROUP,
    heading: "afk's release",
    places: [w.place, hub, cellsPlace, ...copies.map((c) => c.place)],
    rows: [
      finish({
        key: AFK_RELEASE_ROW,
        name: "afk",
        line: afkRowLine(copies.map((c) => c.host)),
        ...afkRow(ctx),
        // The hub reports the afk commit it runs; Install now delivers its target.
        places: [
          commitPlace("Workshop", afkRepo(ctx)),
          commitPlace(hub.label, afkRepo(ctx), hubTarget),
          { name: cellsPlace.label, target: null, carries: { by: "follows" } },
          ...copies.map((c) => commitPlace(c.place.label, afkRepo(ctx), c.place.key)),
        ],
        cells: [w.cell, hubCell, cellsCell, ...copies.map((c) => c.cell)],
        moves: [move, toCells, ...copies.map((c) => c.move)],
      }),
    ],
  };
}

/** The afk commit a registry target's version names (its release file's), kept by `commitPublished` for good once git answers. */
async function copiedCommitOf(product: Product, target: DeliveryTarget, version: string): Promise<string | null> {
  if (target.spec.kind !== "registry") return null;
  const { commitPublished } = await import("./delivery/published-gate");
  return commitPublished(target, bareRepoPath(product.slug, target.spec.repo), version).catch(() => null);
}

/** afk's release row's line, naming each registry it is copied to once released (AFK-12419). */
const afkRowLine = (hosts: string[]): string => `the hub, the session images and the cell chart${hosts.length ? `, copied to ${listed(hosts)} once released` : ""}`;

/** A place copying afk's release: its place, its cell, the move onto it, and the registry's host. */
type CopyPlace = { place: ReleasePlace; cell: ReleaseCell; move: MoveIn; host: string };

/**
 * Each registry target copying the hub's release (AFK-12419), as a place on
 * afk's release row after the cells: the steps after the hub in its chain.
 */
async function releaseCopies(ctx: Ctx, hubTarget: string | null): Promise<CopyPlace[]> {
  if (!hubTarget) return [];
  const [targets, chains] = await Promise.all([targetsOf(ctx.product.id), chainsOf(ctx.product.id)]);
  const chain = chains.find((c) => c.spec.steps.some((s) => s.target === hubTarget));
  const hub = targets.find((t) => t.name === hubTarget);
  if (!chain || !hub) return [];
  const at = chain.spec.steps.findIndex((s) => s.target === hubTarget);
  const copying = chain.spec.steps.slice(at + 1).flatMap((s) => {
    const target = targets.find((t) => t.name === s.target);
    return target?.spec.kind === "registry" && target.spec.from === hubTarget ? [{ target, gates: s.gates.length }] : [];
  });
  return Promise.all(copying.map((step) => copyPlace(ctx, chain, hub, step)));
}

/**
 * One registry target's place on afk's release row: its cell reads the afk
 * commit its last delivery copied, and its move is the step's, judged as
 * chain hub's between installation commits, its version read as the afk
 * commit the release file names.
 */
async function copyPlace(ctx: Ctx, chain: DeliveryChain, hub: DeliveryTarget, step: { target: DeliveryTarget; gates: number }): Promise<CopyPlace> {
  const { target } = step;
  const deliveries = await ctx.deliveries();
  const mine = deliveries.get(target.name) ?? NONE_DELIVERED;
  const path: Path = { key: `chain:${chain.name}`, name: chain.spec.artefact, line: null, repo: chain.repo, chain, steps: [{ target: hub, gates: 0 }, step] };
  const before = await targetCell(ctx, hub, deliveries.get(hub.name)?.last ?? null);
  const move = await moveTo(ctx, path, step, mine, before, await targetCell(ctx, target, mine.last));
  return {
    place: { key: target.name, label: target.name, ...stepLine(ctx, target), health: null, url: null },
    cell: await copiedCell(ctx, target, mine.last),
    move: await copiedMove(ctx, target, move),
    host: target.spec.kind === "registry" ? target.spec.host : target.name,
  };
}

/** A registry target's cell on afk's release row: the afk commit its last delivery copied. */
async function copiedCell(ctx: Ctx, target: DeliveryTarget, last: Delivery | null): Promise<ReleaseCell> {
  if (!last) return commitCell(null, null);
  const copied = last.pins?.afk || (await copiedCommitOf(ctx.product, target, last.version));
  return commitCell(copied, last.finishedAt ?? last.createdAt);
}

/** The move onto a registry target, its installation commit read as the afk commit the release file names. */
async function copiedMove(ctx: Ctx, target: DeliveryTarget, move: MoveIn): Promise<MoveIn> {
  const version = move.version ? await copiedCommitOf(ctx.product, target, move.version) : null;
  return version ? { ...move, version } : move;
}

/* ---------- a move opened (AFK-1660) ---------- */

/**
 * One move opened, the sheet over the grid: its gates as evidence lines,
 * what waits on it, and what it carries. Where the move has a delivery, the
 * gates are its step as the kept judgement reads it, the reading its
 * Override judges by (AFK-7251), and its own record only where that couldn't
 * be judged, its target is in no chain or the reading is on its way; a
 * version not yet evaluated takes the judgement the grid was painted from.
 * It waits on no slow reading longer
 * than a look at Releases does (AFK-4290): what is still on its way is
 * marked `refreshing`, and the nudge that lands it asks again. Writes
 * nothing. Null where the row or move isn't there, or nothing waits to move.
 */
/**
 * A move as its sheet's look reads it: still being read where Releases'
 * first reading after a boot is under way (AFK-5438), else `readMove`.
 */
export async function moveNow(productId: string, rowKey: string, index: number): Promise<ReleaseMoveSheet | ReleasesWaiting | null> {
  const product = await productOf(productId);
  if (!product) return null;
  const payload = await sheetReleases(product, rowKey);
  if (payload && isWaiting(payload)) return payload;
  return readMove(productId, rowKey, index);
}

export async function readMove(
  productId: string,
  rowKey: string,
  index: number,
  opts: Parameters<typeof readReleases>[1] = {},
): Promise<ReleaseMoveSheet | null> {
  const keeps = opts.keep ?? (!opts.world && !opts.at);
  const product = await productOf(productId);
  if (!product) return null;
  // Releases as the page reads it, kept; a stand-in world, or a reading at another time, reads it live (AFK-4290).
  const payload = keeps ? await sheetReleases(product, rowKey) : await readReleases(productId, opts);
  if (!payload || isWaiting(payload)) return null;
  const group = payload.groups.find((g) => g.rows.some((r) => r.key === rowKey));
  const row = group?.rows.find((r) => r.key === rowKey);
  const move = row?.moves[index];
  if (!group || !row || !move?.version) return null;
  const version = move.version;
  // The places as the row names them: under "Its target", its own target (AFK-2012).
  const from = row.places[index]?.name ?? "";
  const to = row.places[index + 1]?.name ?? "";
  const hereCell = row.cells[index + 1];
  const here = hereCell?.commit ? hereCell.version : null;

  const [targets, chains] = await Promise.all([targetsOf(product.id), chainsOf(product.id)]);
  const onto = row.places[index + 1];
  const target = (onto?.target && targets.find((t) => t.name === onto.target)) || null;
  const chain = row.chain ? (chains.find((c) => c.name === row.chain) ?? null) : null;

  // The gates: judged now, else the delivery's record; then whose hand it waits on, as the grid has them.
  const delivery = move.deliveryId ? await getDelivery(move.deliveryId) : null;
  let evidence: EvidenceItem[] | null = null;
  // Gates still being read, as the move shows them until the nudge that lands their reading.
  let refreshing: ReleaseMove["refreshing"] | null = delivery ? null : (move.refreshing ?? null);
  // Gates whose judgement couldn't be read (AFK-9207), with when afk reads it again.
  let gatesUnread: ReleaseMove["gatesUnread"] | null = delivery ? null : (move.gatesUnread ?? null);
  // Whether the gates are the delivery's record, which the sheet then says.
  let recorded = false;
  if (delivery) {
    // The delivery's step as its Override judges it (AFK-7251): the one kept reading the route and Install now read,
    // by the delivery's target and version; its record only where that couldn't be judged, the target is in no
    // chain, or the reading is still on its way.
    const read = await stepRead(product, delivery.target, delivery.version, keeps ? 0 : null, opts.at ?? new Date());
    if (isUnreadMove(read)) {
      evidence = delivery.evidence;
      recorded = true;
      gatesUnread = { retryAt: read.unread };
    } else if (read?.value?.length) {
      evidence = withStagingProof(read.value, delivery);
      refreshing = read.refreshing ? { readAt: read.at } : null;
    } else {
      evidence = delivery.evidence;
      recorded = true;
      if (!read) refreshing = { readAt: delivery.evidence.length ? delivery.createdAt : null };
    }
  } else if (target && chain && !(keeps && refreshing && !refreshing.readAt)) {
    // The judgement the move was painted from, waited on no further: a first still on its way isn't asked for again (AFK-4290).
    const policy = await policyOf(product.id, opts.ops).catch(() => null);
    const prior = await lastDelivered(product.id, target.name);
    const read = await judgeMove({ product, chain, target, version, prior, schedule: policy?.schedule ?? null, at: opts.at ?? new Date() }, keeps ? 0 : null);
    if (isUnreadMove(read)) {
      gatesUnread = { retryAt: read.unread };
      refreshing = null;
    } else if (read) {
      evidence = read.value ?? [];
      refreshing = read.refreshing ? { readAt: read.at } : null;
      gatesUnread = null;
    } else refreshing = { readAt: null };
  }
  const gates: ReleaseSheetGate[] = evidence
    ? evidence.filter(shownEvidence).map((e) => ({
        ...gateOf(e),
        reading: e.label,
        lines: e.detail ?? [],
        overridable: overridableRecord(delivery) && !e.met && e.overridable,
        override: e.override ?? null,
      }))
    : [];
  for (const g of move.gates) {
    if (gates.some((x) => x.key === g.key)) continue;
    gates.push({ ...g, reading: g.detail ?? g.label, lines: g.lines ?? [], overridable: false, override: null });
  }

  // Who waits on it: a delivery wait on this target, for a commit this version carries.
  const waiting: ReleaseMoveSheet["waiting"] = [];
  /**
   * The delivery's own version where one was evaluated, which is a commit of
   * the target's repo; else the move's version, read as the place it moves
   * onto reads it. On a hub, afk's move is an afk build with no delivery yet,
   * and the hub place reads it as afk's commit (AFK-1726).
   */
  // Asked of the bare copies as they stand, as the journey asks them, so a look whose answers are kept forks nothing (rule 2.14).
  const carriesWait = (wait: { repo: string; commit: string }) =>
    delivery
      ? placeCarries(product, { by: "target", target: target! }, wait.repo, wait.commit, delivery.version, { prepare: false })
      : placeCarries(product, rowPlace(onto, targets), wait.repo, wait.commit, version, { prepare: false });
  if (target && COMMIT.test(version)) {
    for (const t of await listOpenTodosForProduct(product.id)) {
      const condition = conditionOf(t);
      const wait = condition?.wait.kind === "delivery" ? condition.wait : null;
      if (!wait || wait.target !== target.name) continue;
      const carries = await carriesWait(wait).catch(() => false);
      if (!carries) continue;
      waiting.push({ todoId: t.id, ref: t.ref, title: t.title, how: condition!.how, words: deliveryWaitWords(wait) });
    }
  }

  // What the record ties to it: the App Store build a floor gate is held against.
  const links: ReleaseMoveSheet["links"] = [];
  for (const e of evidence ?? []) {
    if (!e.key.startsWith("floor:")) continue;
    const of = e.key.slice(6);
    const tied = payload.groups.flatMap((g) => g.rows).find((r) => r.places.some((p) => p.target === of));
    links.push({ row: tied?.key ?? null, name: tied ? `${tied.name} on the App Store` : `${of} on the App Store`, words: e.label });
  }

  // What it carries: the commits between what the place runs and the next, with their verdicts.
  let carries: ReleaseEvidence | null = null;
  let carriesWhy: string | null = null;
  try {
    if (rowKey === AFK_RELEASE_ROW) {
      const { keptReleaseEvidence, releaseEvidence } = await import("./release-evidence");
      // The row's own reading (AFK-2109), which the row's move has already waited on: the sheet asks again on every nudge while it is open.
      const read = keeps ? await keptReleaseEvidence(version, 0) : { value: await releaseEvidence(version), refreshing: false, at: null };
      carries = read?.value ?? null;
      if (!refreshing && (!read || read.refreshing)) refreshing = { readAt: read?.at ?? null };
      if (!read) carriesWhy = "the commits are still being read";
      else if (!carries) {
        const { releaseReviewRange } = await import("./delivery/verdicts");
        carriesWhy = releaseReviewRange() ? "the commits couldn't be read" : "this board isn't a release of afk, so the range can't be read";
      }
    } else {
      const repo = target ? targetRepo(target) : row.repo;
      if (!repo) carriesWhy = `${product.name} has no repo`;
      else if (!COMMIT.test(version)) carriesWhy = `${version} isn't a commit`;
      else {
        const { commitRangeEvidence, keptCommitRangeEvidence } = await import("./release-evidence");
        if (keeps) {
          // Kept by its commits (AFK-2331), asked as afk's row's is: waited on not at all, and marked while on its way.
          const read = await keptCommitRangeEvidence(product, chain?.name ?? null, repo, here, version, 0);
          if (!refreshing && (!read || read.refreshing)) refreshing = { readAt: read?.at ?? null };
          if (!read) carriesWhy = "the commits are still being read";
          else if ("failed" in read.value) carriesWhy = `the commits couldn't be read: ${read.value.failed}`;
          else carries = read.value.evidence;
        } else carries = await commitRangeEvidence(product, chain?.name ?? null, repo, here, version);
      }
    }
  } catch (e) {
    carriesWhy = `the commits couldn't be read: ${(e as Error).message.slice(0, 200)}`;
  }

  const n = carries?.commits.length ?? 0;
  const line = carries
    ? here
      ? `${n} commit${n === 1 ? "" : "s"} since ${short(here)}, which ${to} runs now.`
      : `${to} has run nothing yet, so this is the first version there.`
    : (carriesWhy ?? "");
  const rollbacks = target ? await rollbacksOf(await listDeliveries(product.id, { target: target.name, limit: 50 }), opts.at ?? new Date()) : [];
  return {
    row: row.key,
    index,
    name: row.name,
    from,
    to,
    version,
    here,
    line,
    gates,
    recordedAt: recorded ? delivery!.createdAt : null,
    deliveryId: delivery?.id ?? null,
    ...(refreshing ? { refreshing } : {}),
    ...(gatesUnread ? { gatesUnread } : {}),
    waiting,
    links,
    carries,
    carriesWhy,
    rollbacks,
  };
}

/** Who made a rollback: afk, the item and the person for one afk made on a stored Delivery item (AFK-12432), and the asker's job otherwise. */
function rollbackMaker(d: Delivery, shown: (d: Delivery) => boolean): string {
  if (d.madeOnItem) return moverWords({ job: d.job, madeOnItem: d.madeOnItem, accepter: shown(d) ? (d.acceptedBy?.name ?? null) : null });
  return d.job ? jobWord(d.job) : "a person";
}

/** How a rollback stands, in the sheet's words. */
const ROLLBACK_STATE: Partial<Record<Delivery["state"], string>> = {
  delivered: "rolled back",
  running: "rolling back",
  evaluated: "waits on the ops manager's call and your approval",
  refused: "refused",
  declined: "declined in the Inbox",
  failed: "failed",
  interrupted: "interrupted",
};

/**
 * A place's rollbacks, reading who may be seen only where one afk made on a
 * stored Delivery item names its accepter (AFK-12432): the name stays where
 * the person holds a role reaching the product, as Deployments' History keeps
 * it (AFK-9669), and reads `a person` otherwise.
 */
async function rollbacksOf(history: Delivery[], at: Date): Promise<ReleaseMoveSheet["rollbacks"]> {
  const rows = placeRollbacks(history, at);
  const named = new Set(rows.map((r) => r.deliveryId));
  if (!history.some((d) => named.has(d.id) && d.madeOnItem && d.acceptedBy)) return rows;
  const world = await keptRoleWorld();
  return placeRollbacks(history, at, (d) => accepterShown(world, d));
}

/**
 * A place's rollbacks over the last 30 days, newest first, at most five
 * (AFK-5511), read from its deliveries alone: afk's own rollbacks (job `afk`,
 * never its promotions, `afk_promotion`, AFK-9440), and any
 * delivered back to a version an earlier delivery there ran after it ran it.
 * One afk made on a person's Accept of a stored Delivery item names its maker
 * as History does, through `moverWords` (AFK-12432), with the accepter's name
 * only where `shown` lets it.
 */
export function placeRollbacks(history: Delivery[], at: Date, shown: (d: Delivery) => boolean = () => false): ReleaseMoveSheet["rollbacks"] {
  const since = at.getTime() - 30 * 86_400_000;
  const out: ReleaseMoveSheet["rollbacks"] = [];
  for (let i = 0; i < history.length && out.length < 5; i++) {
    const d = history[i];
    const when = d.finishedAt ?? d.createdAt;
    if (Date.parse(when) < since) break;
    const older = history.slice(i + 1).filter((e) => e.state === "delivered");
    const left = older[0]?.version ?? null;
    // A session's rollback: delivered to a version the place ran before what it left, or one its chain judged a rollback, never run there (AFK-6590).
    const back = d.job === AFK_ROLLBACK_JOB || (d.state === "delivered" && !!left && left !== d.version && (older.slice(1).some((e) => e.version === d.version) || d.evidence.some((e) => e.key === "rollback")));
    if (!back || !ROLLBACK_STATE[d.state]) continue;
    out.push({ deliveryId: d.id, version: d.version, from: left, at: when, by: rollbackMaker(d, shown), state: ROLLBACK_STATE[d.state]!, why: d.state === "refused" ? d.judgement : d.what });
  }
  return out;
}
