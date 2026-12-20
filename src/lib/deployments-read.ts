import { listAllDeliveryChains } from "./store/bound/chains";
import { deliveryMovesOf, listAllDeliveryTargets } from "./store/bound/deliveries";
import { listClients } from "./store/bound/clients";
import { listAllProducts } from "./store/bound/products";
import type { DeliveryMove } from "./domain/declared-tools";
import type { DeliveryChain } from "./domain/delivery-chains";
import type {
  DeploymentBox,
  DeploymentGroup,
  DeploymentPlace,
  DeploymentsAcrossPayload,
  DeploymentsAcrossRow,
  DeploymentsAcrossRung,
  DeploymentsPayload,
  LandedPlace,
  PlaceMove,
  PlaceTone,
} from "./domain/deployments";
import { isWaiting, type DeliveryTarget, type PlaceRung, type ReleaseCell, type ReleaseMove, type ReleasesPayload, type ReleasesWaiting } from "./domain/releases";
import type { Product } from "./domain/products";
import { shownVersion } from "./release-progress";
import { AFK_ROLLBACK_JOB } from "./afk-jobs";
import { moverWords } from "./mover-words";
import { hubTargetOf, releasesNow, releasesSeenBy, AFK_RELEASE_GROUP } from "./releases-read";
import type { ReleasesReader } from "./releases-reader";
import { adminAll, type Sight } from "./sight";
import { accepterShown, keptRoleWorld, type RoleWorld } from "./roles";
import { HISTORY_MOVES } from "./domain/deployments";

/* ---------------------------------------------------------------------------
 * Deployments (AFK-5512, part 8 of AFK-5244's plan, drawn as the
 * Deployments boards of design b6679056 version 7): where each place stands
 * now, and every move. A place is a delivery target; its place (AFK-5506)
 * puts it in a group of what moves together, boxed by installation on its
 * rung, or outside the ladder, and a target with none sits under No place yet
 * in the order its chains run. What a place runs and what waits to move onto
 * it come from Releases' own kept reading (`releasesNow`), so this page reads
 * no git and no cluster of its own; its moves are the product's deliveries,
 * one statement of the few columns a move shows (`deliveryMovesOf`). It writes nothing.
 *
 * Until parts 5 and 6 land (AFK-5515, AFK-5511), a place's soak is the
 * gates Releases reads for its next version, and a rollback is read from the
 * record: afk's own rollback (`job` "afk", never its promotion, "afk_promotion", AFK-9440); on a chain step, a move whose chain
 * recorded a rollback line (`rollbackRead`, AFK-6661); and on a place in no
 * chain, a delivery that took it back to a version it ran before the one it left.
 * ------------------------------------------------------------------------- */

export { HISTORY_MOVES };

const RUNGS: PlaceRung[] = ["staging", "production", "released"];
const COMMIT = /^[0-9a-f]{7,40}$/;

export { moverWords };

const firstLine = (s: string | null | undefined, max = 140): string | null => {
  const line = s?.split("\n").find((l) => l.trim())?.trim() ?? "";
  if (!line) return null;
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

const when = (d: DeliveryMove) => d.finishedAt ?? d.confirmedAt ?? d.createdAt;

/**
 * Each delivery a move, as History words it, oldest first in, newest first
 * out. Evaluations that never ran, and those another took over, are no move.
 * A delivered move is a rollback where afk made it. On a chain step it is
 * one where the chain's decider recorded a rollback line (`rollbackRead`,
 * AFK-6661), an ancestor of what the step ran whether or not it ran it
 * before, so History calls a move what the gates and the move sheet do; a
 * redelivery records that line too, and moves off nothing else. On a place
 * in no chain, whose deliveries record no such line, it is one where it
 * took the place back to a version it ran before the one it left.
 */
export function movesOf(
  deliveries: DeliveryMove[],
  placeOf: (target: string) => { name: string; rung: PlaceRung | null; placed: boolean; repo: string | null; chained: boolean },
): PlaceMove[] {
  const ran = new Map<string, string[]>();
  const out: PlaceMove[] = [];
  for (const d of [...deliveries].sort((a, b) => when(a).localeCompare(when(b)))) {
    const place = placeOf(d.target);
    const words = moveWords(d, ran.get(d.target) ?? [], place.chained);
    if (d.state === "delivered") ran.set(d.target, [...(ran.get(d.target) ?? []), d.version]);
    if (!words) continue;
    out.push({
      id: d.id,
      at: when(d),
      target: d.target,
      place: place.name,
      rung: place.rung,
      placed: place.placed,
      version: d.version,
      commit: COMMIT.test(d.version),
      repo: place.repo,
      what: words.what,
      tone: words.tone,
      by: moverWords({ ...d, accepter: d.acceptedBy?.name ?? null, accepted: !!d.accepterHidden }),
    });
  }
  return out.reverse();
}

function moveWords(d: DeliveryMove, before: string[], chained: boolean): { what: string; tone: PlaceTone } | null {
  switch (d.state) {
    case "delivered": {
      const left = before.at(-1) ?? null;
      const moved = !!left && left !== d.version;
      const back = d.job === AFK_ROLLBACK_JOB || (moved && (chained ? !!d.rollback : before.slice(0, -1).includes(d.version)));
      if (!back) return { what: "Delivered", tone: "current" };
      return { what: left ? `Rolled back from ${shownVersion(left, COMMIT.test(left))}` : "Rolled back", tone: "rolled-back" };
    }
    case "running":
      return { what: "Delivering", tone: "moving" };
    case "failed":
      return { what: `Failed${(firstLine(d.judgement) ?? firstLine(d.output)) ? `: ${firstLine(d.judgement) ?? firstLine(d.output)}` : ""}`, tone: "failed" };
    case "refused":
      return { what: `Refused${firstLine(d.judgement) ? `: ${firstLine(d.judgement)}` : ""}`, tone: "failed" };
    case "interrupted":
      return { what: "Interrupted before it finished", tone: "failed" };
    case "declined":
      return { what: "Declined in the Inbox", tone: "waiting" };
    default:
      return null;
  }
}

/** The targets that are a step of one of these chains. */
export function chainedTargets(chains: DeliveryChain[]): Set<string> {
  return new Set(chains.flatMap((c) => c.spec.steps.map((s) => s.target)));
}

/** The order places run in: each chain's steps in turn, then targets in no chain by name. */
export function runOrder(targets: DeliveryTarget[], chains: DeliveryChain[]): string[] {
  const order: string[] = [];
  for (const c of chains) for (const s of c.spec.steps) if (!order.includes(s.target)) order.push(s.target);
  for (const t of [...targets].sort((a, b) => a.name.localeCompare(b.name))) if (!order.includes(t.name)) order.push(t.name);
  return order.filter((n) => targets.some((t) => t.name === n));
}

/** Where Releases holds a place: its cell, and the move onto it. */
interface Held {
  cell: ReleaseCell;
  move: ReleaseMove | null;
  repo: string | null;
  serves: boolean;
  /** What follows it, as afk's cells follow the hub. */
  follower: { name: string; cell: ReleaseCell; move: ReleaseMove | null } | null;
}

function heldPlaces(releases: ReleasesPayload | null, names: Set<string>): Map<string, Held> {
  const held = new Map<string, Held>();
  for (const g of releases?.groups ?? []) {
    for (const row of g.rows) {
      row.cells.forEach((cell, i) => {
        const name = row.places[i]?.target ?? (names.has(g.places[i]?.key ?? "") ? g.places[i].key : null);
        if (!name || held.has(name)) return;
        const after = g.key === AFK_RELEASE_GROUP && g.places[i + 1]?.key === "cells" ? i + 1 : null;
        held.set(name, {
          cell,
          move: i > 0 ? (row.moves[i - 1] ?? null) : null,
          repo: row.repo,
          serves: !!cell.serves,
          follower: after === null ? null : { name: "The cells", cell: row.cells[after], move: row.moves[after - 1] ?? null },
        });
      });
    }
  }
  return held;
}

/** The first gate still to meet, in a few words. */
function waitingOn(move: ReleaseMove): { words: string; you: boolean; moving: boolean } {
  const open = move.gates.filter((g) => g.mark !== "met");
  const lead = open.find((g) => g.mark === "you") ?? open.find((g) => g.mark === "under-way") ?? open[0] ?? null;
  return {
    words: lead ? lead.label : "every gate met",
    you: open.some((g) => g.mark === "you"),
    moving: open.some((g) => g.mark === "under-way") || move.gates.some((g) => g.key === "delivering"),
  };
}

function placeOf(target: DeliveryTarget, held: Held | undefined, last: PlaceMove | undefined): DeploymentPlace {
  const cell = held?.cell ?? null;
  const move = held?.move ?? null;
  const version = cell?.version ?? null;
  const commit = cell?.commit ?? false;
  let tone: PlaceTone = version ? "current" : "waiting";
  let line = version ? "Up to date" : (cell?.empty ?? "Nothing here yet");
  if (move?.version && !move.unasked) {
    const w = waitingOn(move);
    tone = "moving";
    // A gate that says whose it is (`your approval`) needs no second `on you` (AFK-9436).
    line = `${shownVersion(move.version, move.commit)} on its way: ${w.you && !/^your\b/.test(w.words) ? `${w.words}, on you` : w.words}`;
  } else if (last && (last.tone === "failed" || last.tone === "rolled-back")) {
    tone = last.tone;
    line = last.what;
  } else if (last?.tone === "moving") {
    tone = "moving";
    line = `Delivering ${shownVersion(last.version, last.commit)}`;
  }
  return {
    key: target.name,
    target: target.name,
    name: target.name,
    version,
    commit,
    repo: held?.repo ?? null,
    since: cell?.at ?? null,
    tone,
    line,
    more: cell?.line ?? null,
    next: move?.version && !move.unasked ? { version: move.version, commit: move.commit, gates: move.gates, deliveryId: move.deliveryId } : null,
    quiet: move && !(move.version && !move.unasked) ? (move.reason ?? move.quiet ?? null) : null,
    serves: held?.serves ?? false,
  };
}

function followerOf(target: string, f: NonNullable<Held["follower"]>): DeploymentPlace {
  const behind = f.cell.follows === false;
  return {
    key: `follows:${target}`,
    target: null,
    name: f.name,
    version: f.cell.version,
    commit: f.cell.commit,
    repo: null,
    since: f.cell.at,
    tone: f.cell.version ? (behind ? "moving" : "current") : "waiting",
    line: f.cell.version ? (behind ? `Catching up with ${target}` : `Follows ${target}`) : (f.cell.empty ?? "Nothing here yet"),
    more: f.cell.line,
    next: null,
    quiet: f.move?.reason ?? f.move?.quiet ?? null,
    serves: !!f.cell.serves,
  };
}

function landedOf(releases: ReleasesPayload | null): LandedPlace[] {
  const byRepo = new Map<string, LandedPlace>();
  for (const g of releases?.groups ?? []) {
    const workshop = g.places[0];
    if (workshop?.key !== "workshop") continue;
    for (const row of g.rows) {
      if (!row.repo) continue;
      const cell = row.cells[0];
      const seen = byRepo.get(row.repo);
      const place: LandedPlace = {
        repo: row.repo,
        version: cell?.version ?? null,
        since: cell?.at ?? null,
        line: workshop.line,
        url: workshop.url,
        building: cell?.building ? { sha: cell.building.sha, startedAt: cell.building.startedAt } : null,
      };
      // afk's release group's workshop knows the train's build; keep whichever knows more.
      if (!seen || (!seen.building && place.building)) {
        byRepo.set(row.repo, { ...place, building: place.building ?? seen?.building ?? null });
      }
    }
  }
  return [...byRepo.values()];
}

function counts(places: DeploymentPlace[]): string {
  const n = (t: PlaceTone) => places.filter((p) => p.tone === t).length;
  return [
    n("moving") ? `${n("moving")} on ${n("moving") === 1 ? "its" : "their"} way` : null,
    n("failed") ? `${n("failed")} failed` : null,
    n("rolled-back") ? `${n("rolled-back")} rolled back` : null,
    n("current") ? `${n("current")} up to date` : null,
    n("waiting") ? `${n("waiting")} with nothing yet` : null,
  ]
    .filter(Boolean)
    .join(", ");
}

/** The page from what it reads: Releases' reading, the targets in run order, and the deliveries. */
export function buildDeployments(input: {
  product: Pick<Product, "id" | "name" | "status">;
  releases: ReleasesPayload | null;
  targets: DeliveryTarget[];
  chains: DeliveryChain[];
  deliveries: DeliveryMove[];
}): DeploymentsPayload {
  const { targets, chains } = input;
  const order = runOrder(targets, chains);
  const byName = new Map(targets.map((t) => [t.name, t]));
  const held = heldPlaces(input.releases, new Set(order));
  const chained = chainedTargets(chains);
  const history = movesOf(input.deliveries, (name) => {
    const place = byName.get(name)?.spec.place ?? null;
    return { name, rung: place?.rung ?? null, placed: !!place, repo: held.get(name)?.repo ?? null, chained: chained.has(name) };
  });
  const lastOf = (name: string) => history.find((m) => m.target === name);

  const groups: DeploymentGroup[] = [];
  const unplaced: DeploymentPlace[] = [];
  const groupOf = (name: string) => {
    let g = groups.find((x) => x.name === name);
    if (!g) groups.push((g = { name, rungs: [], outside: [], counts: "" }));
    return g;
  };
  for (const name of order) {
    const target = byName.get(name)!;
    const h = held.get(name);
    const shown = [placeOf(target, h, lastOf(name)), ...(h?.follower ? [followerOf(name, h.follower)] : [])];
    const place = target.spec.place ?? null;
    if (!place) {
      unplaced.push(...shown);
      continue;
    }
    const g = groupOf(place.group);
    if (!place.rung) {
      g.outside.push(...shown);
      continue;
    }
    let rung = g.rungs.find((r) => r.rung === place.rung);
    if (!rung) g.rungs.push((rung = { rung: place.rung, boxes: [] }));
    let box: DeploymentBox | undefined = rung.boxes.find((b) => b.installation === place.installation);
    if (!box) rung.boxes.push((box = { installation: place.installation, places: [] }));
    box.places.push(...shown);
  }
  for (const g of groups) {
    g.rungs.sort((a, b) => RUNGS.indexOf(a.rung) - RUNGS.indexOf(b.rung));
    g.counts = counts([...g.rungs.flatMap((r) => r.boxes.flatMap((b) => b.places)), ...g.outside]);
  }
  return {
    productId: input.product.id,
    productName: input.product.name,
    landed: landedOf(input.releases),
    groups,
    unplaced,
    history,
    historyMore: false,
  };
}

/**
 * What one person may see of a product's places (AFK-1723): afk's hub
 * target, and the cells that follow it, are the installation's, as
 * `releasesSeenBy` keeps afk's release group to an Admin at All clients.
 */
function seenTargets(product: Product, targets: DeliveryTarget[], sight: Sight | null): DeliveryTarget[] {
  const hub = hubTargetOf(product);
  return !hub || !sight || adminAll(sight) ? targets : targets.filter((t) => t.name !== hub);
}

/**
 * Deployments at product scope, as one person sees it: null for a product
 * this board doesn't have, and still being read while Releases' first
 * reading after a boot is (AFK-5438), since what each place runs comes from it.
 * `reader` words whose approval a place waits on for that person (AFK-14586).
 */
export async function readDeployments(productId: string, sight: Sight | null, moves = HISTORY_MOVES, reader: ReleasesReader | null = null): Promise<DeploymentsPayload | ReleasesWaiting | null> {
  const product = (await listAllProducts()).find((p) => p.id === productId);
  if (!product) return null;
  const [releases, allTargets, allChains] = await Promise.all([releasesNow(productId), listAllDeliveryTargets(), listAllDeliveryChains()]);
  if (releases && isWaiting(releases)) return releases;
  const targets = seenTargets(product, allTargets.filter((t) => t.productId === productId), sight);
  const chains = allChains.filter((c) => c.productId === productId);
  const chained = chainedTargets(chains);
  // Only the targets the person sees, each from its own index range, and only the columns a move shows (AFK-5512's Verify, F1).
  // One past the moves asked says whether older ones follow (AFK-8984).
  const moved = await deliveryMovesOf(targets.map((t) => ({ productId, target: t.name, chained: chained.has(t.name) })), moves + 1, moves + 1);
  const read = moved.some((d) => d.acceptedBy) ? acceptersShown(moved, await keptRoleWorld()) : moved;
  const built = buildDeployments({
    product,
    releases: releases && sight ? releasesSeenBy(releases, sight, reader) : releases,
    targets,
    chains,
    deliveries: read,
  });
  return { ...built, history: built.history.slice(0, moves), historyMore: read.length > moves };
}

/**
 * Each move's accepter kept only where the product's People card would show
 * them (AFK-9669): a person holding a role that reaches the product. Anyone
 * else, such as a person whose role has since gone, reads as `a person`, so
 * the move keeps `accepterHidden` to say someone let it go (AFK-11011).
 */
export function acceptersShown(deliveries: DeliveryMove[], world: RoleWorld): DeliveryMove[] {
  return deliveries.map((d) =>
    d.acceptedBy && !accepterShown(world, d) ? { ...d, acceptedBy: null, accepterHidden: true } : d,
  );
}

/* ---------- at a client and at All clients ---------- */

/** How many of each target's newest deliveries a row reads for what its places run. */
const ACROSS_PER_TARGET = 10;

const TONE_RANK: PlaceTone[] = ["failed", "rolled-back", "moving", "current", "waiting"];
const worst = (tones: PlaceTone[]): PlaceTone => TONE_RANK.find((t) => tones.includes(t)) ?? "waiting";

/** One product's row from its targets and their newest deliveries, newest first. */
export function acrossRowOf(
  product: Pick<Product, "id" | "slug" | "name">,
  clientName: string,
  targets: DeliveryTarget[],
  deliveries: DeliveryMove[],
  chains: DeliveryChain[],
): DeploymentsAcrossRow {
  const chained = chainedTargets(chains);
  const moves = movesOf(deliveries, (name) => {
    const place = targets.find((t) => t.name === name)?.spec.place ?? null;
    return { name, rung: place?.rung ?? null, placed: !!place, repo: null, chained: chained.has(name) };
  });
  const stateOf = (name: string) => {
    const mine = moves.filter((m) => m.target === name);
    const ran = mine.find((m) => m.tone === "current" || m.tone === "rolled-back");
    return { version: ran?.version ?? null, commit: ran?.commit ?? false, tone: mine[0]?.tone ?? (ran ? "current" : "waiting") };
  };
  const rungs: DeploymentsAcrossRung[] = RUNGS.flatMap((rung) => {
    const here = targets.filter((t) => t.spec.place?.rung === rung).map((t) => stateOf(t.name));
    if (!here.length) return [];
    const tally = new Map<string, number>();
    for (const s of here) if (s.version) tally.set(s.version, (tally.get(s.version) ?? 0) + 1);
    const top = [...tally].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    const commit = !!top && COMMIT.test(top);
    return [{ rung, places: here.length, version: top ? shownVersion(top, commit) : null, commit, tone: worst(here.map((s) => s.tone)) }];
  });
  const outside = targets.filter((t) => t.spec.place && !t.spec.place.rung).length;
  const unplaced = targets.filter((t) => !t.spec.place).length;
  const latest = targets.map((t) => ({ name: t.name, move: moves.find((m) => m.target === t.name) ?? null }));
  const delivering = latest.filter((l) => l.move?.tone === "moving").map((l) => l.name);
  const failed = latest.filter((l) => l.move?.tone === "failed").map((l) => l.name);
  const back = latest.filter((l) => l.move?.tone === "rolled-back").map((l) => l.name);
  const list = (names: string[]) => (names.length > 2 ? `${names.slice(0, 2).join(", ")} and ${names.length - 2} more` : names.join(" and "));
  let line: string;
  let tone: PlaceTone;
  if (!targets.length) [line, tone] = ["Declares no places", "waiting"];
  else if (failed.length) [line, tone] = [`${list(failed)}: the last delivery failed`, "failed"];
  else if (delivering.length) [line, tone] = [`Delivering to ${list(delivering)}`, "moving"];
  else if (back.length) [line, tone] = [`${list(back)} rolled back`, "rolled-back"];
  else if (!moves.length) [line, tone] = ["Nothing delivered yet", "waiting"];
  else [line, tone] = ["Up to date", "current"];
  return {
    productId: product.id,
    slug: product.slug,
    name: product.name,
    clientName,
    rungs,
    outside,
    unplaced,
    line,
    tone,
    movedAt: moves[0]?.at ?? null,
  };
}

/** Deployments across these products, in their names' order: one statement for every target's newest moves, each from its own index range. */
export async function readDeploymentsAcross(productIds: string[], sight: Sight | null): Promise<DeploymentsAcrossPayload> {
  const wanted = new Set(productIds);
  const [products, clients, allTargets, allChains] = await Promise.all([listAllProducts(), listClients(), listAllDeliveryTargets(), listAllDeliveryChains()]);
  const shown = products.filter((p) => wanted.has(p.id)).sort((a, b) => a.name.localeCompare(b.name));
  const targetsOf = new Map(shown.map((p) => [p.id, seenTargets(p, allTargets.filter((t) => t.productId === p.id), sight)]));
  const chainsOf = (productId: string) => allChains.filter((c) => c.productId === productId);
  const chained = new Set(allChains.flatMap((c) => c.spec.steps.map((s) => `${c.productId}/${s.target}`)));
  const all = [...targetsOf.values()].flat();
  const deliveries = await deliveryMovesOf(all.map((t) => ({ productId: t.productId, target: t.name, chained: chained.has(`${t.productId}/${t.name}`) })), ACROSS_PER_TARGET);
  return {
    rows: shown.map((p) =>
      acrossRowOf(
        p,
        clients.find((c) => c.id === p.clientId)?.name ?? "",
        targetsOf.get(p.id) ?? [],
        deliveries.filter((d) => d.productId === p.id),
        chainsOf(p.id),
      ),
    ),
  };
}
