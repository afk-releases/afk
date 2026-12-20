import { listDeliveryTargets } from "./store/bound/deliveries";
import { checkRunsOfLanding, getLanding, landedOfRef, repoQueue } from "./store/bound/landings";
import { getProduct } from "./store/bound/products";
import { lastEventAtBySession, listSessionsOnTodos } from "./store/bound/sessions";
import { verifyRoundsOf } from "./store/bound/verifications";
import type { Standing } from "./domain/activity";
import type { Product } from "./domain/products";
import type { DeliveryTarget, ReleaseRow, ReleasesPayload } from "./domain/releases";
import { pullOf } from "./pull-requests/record";
import type { JourneyLanding, JourneyPlace, JourneyThing, TodoJourney } from "./domain/todo-journey";
import type { Todo } from "./domain/todos";
import type { PlanPayload } from "./plan-rows";
import { rowPlace } from "./place-carries";
import { carriedKept, carriesReady, releasesAsks, type CarriesAsk, type CarriesReady } from "./carries-kept";
import { waitingGates } from "./release-progress";
import { keptReleases, releasesSeenBy } from "./releases-read";
import type { ReleasesReader } from "./releases-reader";
import { EVERYTHING, type Sight } from "./sight";
import { holdRefusal } from "./holds";
import { keptOrders, keptPlan, keptPlanRead } from "./plan-kept";
import { doingOf, placeIn } from "./landing-words";
import { standingOfTodo } from "./standing-read";
import { waitingOf } from "./standing";
import { journeyRound } from "./journey-round";
import { journeyWhom } from "./journey-whom";
import type { Actor, Whom } from "./domain/jobs";

/* ---------------------------------------------------------------------------
 * A todo's journey (AFK-1663, T5 of AFK-1626's plan): what its journey line
 * reads beside the todo and its pane's reading, which already carry its
 * filing, its needs, its waits and the session live on it. One read, which
 * writes nothing.
 *
 * **Do.** Its Do sessions: when the first began, and when the newest was
 * last heard from, which is how long a Do still open has run so far.
 *
 * **Landed.** Its landings that landed (`landings.ref` is its ref), newest
 * first.
 *
 * **Released.** Releases' rows (`readReleases`, AFK-1659) that take a repo
 * a landing changed: the row's own, or one its targets run through a pin or
 * as images (AFK-2012). A place is reached where the version there carries
 * the repo's newest landed commit, as `placeCarries` reads it. At the first
 * place not reached, the move there says what it waits on: its first gate
 * not met, where the version moving carries the commit, else that nothing
 * carrying it is on its way.
 *
 * **Landing.** The landing its Do sleeps on (AFK-2292), read by the id its
 * wait names, only while the wait stands: queued, with how many of its
 * repo's landings are ahead of it; running, at its step, or at the check
 * running now; landed, with the runs restarting to serve it.
 *
 * **Standing.** Where an open todo stands (`standingOf`, AFK-2011), which
 * its Waits and Do steps put into words, so the line says what Activity,
 * the Roadmap and its hover card say. Where the order decides it, it reads
 * the orders the Roadmap's kept reading was worked out from (`keptOrders`,
 * AFK-1832), so a look after a write reads no order of its own.
 *
 * **Roadmap.** Where the Roadmap projects an open todo starts: the very
 * reading the Roadmap's page reads, kept off the request path for the
 * product (`keptPlan`, AFK-1832), so the line promises no start the
 * Roadmap it links to doesn't, on a cell shared with other products, with
 * no pace or while the readiness check is pending (AFK-1726). A hold is in
 * none of its queues, since Start never puts a Do on one (`holdRefusal`), so
 * its journey asks the Roadmap nothing (AFK-2203).
 *
 * **Read at.** When what it read began (AFK-3494): the kept reading's
 * start where the order decided its standing or it asked for its start,
 * and never later than the look's own, which read the todo. A todo pane holds the line after an act until a
 * journey read at or after the act's answer (`writtenAt`), since a look
 * just after a write answers with the kept reading as it stood.
 *
 * The release reading is `readJourneyReleased`, a read of its own: Releases
 * judges each chain's moves, which once took seconds on a chained product
 * (AFK-1662 measured 2–4 s), so the line paints up to Landed without it.
 * It reads Releases as kept for the product (`keptReleases`, AFK-2270),
 * the one reading every pane and Releases itself share, and what each
 * place's version carries as kept off the look (`carries-kept.ts`,
 * AFK-10005), so a look forks nothing: where a version it asks isn't read
 * yet, it waits on that reading briefly, then answers null, which the step
 * draws as still being read, and the reading nudges once it is in.
 * ------------------------------------------------------------------------- */

/** The world the read reaches outside the store, so a test can stand in for it. */
export interface JourneyWorld {
  /** Releases for the product; null where no reading is in yet. */
  releases: (productId: string) => Promise<ReleasesPayload | null>;
  /** Whether `version`, at a place, carries `repo` at `commit`, as kept: undefined where it isn't read yet (`carriedKept`). */
  carries: typeof carriedKept;
  /** Whether what the asks need is kept, reading it off the look where it isn't (`carriesReady`). */
  ready: (product: Product, asks: CarriesAsk[]) => Promise<CarriesReady>;
  projectedStart: (todo: Todo) => Promise<string | null>;
  /** Where an open todo stands (AFK-2011), from every fact Activity reads. */
  standing: (todo: Todo) => Promise<Standing>;
  /** Whom it waits on, where that is a person's act (AFK-13961). */
  whom?: (todo: Todo, standing: Standing | null, reader: string | null) => Promise<Actor | Whom | null | undefined>;
  /** When the kept reading those two read began; a world without one reads everything at the look. */
  readAt?: (productId: string) => Promise<string>;
}

export const platformJourneyWorld: JourneyWorld = {
  releases: (productId) => keptReleases(productId),
  // Read from what's kept alone, so a look forks nothing (AFK-10005).
  carries: carriedKept,
  ready: (product, asks) => carriesReady(product, asks),
  // The Roadmap's own reading, kept off the request path (AFK-1832), so a look works none of it out.
  projectedStart: async (todo) => roadmapStart(await keptPlan(todo.productId), todo.ref),
  // Where it stands in the order, from the orders that reading was worked out from, so the line and its start agree.
  standing: async (todo) => (await standingOfTodo(todo, { orders: () => keptOrders(todo.productId) })).standing,
  readAt: async (productId) => (await keptPlanRead(productId)).readAt,
  whom: journeyWhom,
};

/** The journey's `whom`, where its world reads one and it waits on a person's act (AFK-13961); nothing otherwise. */
async function whomPart(world: JourneyWorld, todo: Todo, standing: Standing | null, reader: string | null): Promise<Pick<TodoJourney, "whom">> {
  const whom = world.whom ? await world.whom(todo, standing, reader) : undefined;
  return whom === undefined ? {} : { whom };
}

/** Where the Roadmap starts a todo: only where it reads it queued, as its row draws it. */
export function roadmapStart(roadmap: PlanPayload | null, ref: string): string | null {
  if (!roadmap) return null;
  const todos = [...roadmap.rows.flatMap((r) => r.todos), ...roadmap.upkeep.todos];
  const state = todos.find((t) => t.ref === ref)?.state;
  return state?.kind === "queued" ? state.startsAt : null;
}

/** `lookAt` is when the look began, before it read the todo: what its `readAt` says at the latest. */
export async function readJourney(
  todo: Todo,
  world: JourneyWorld = platformJourneyWorld,
  lookAt: string = new Date().toISOString(),
  /** The person reading, by id, whose own a hold's group may be (`journeyWhom`, AFK-13961); null for none. */
  reader: string | null = null,
): Promise<TodoJourney | null> {
  const product = await getProduct(todo.productId);
  if (!product) return null;
  const slug = encodeURIComponent(product.slug);
  const [sessions, landed, rounds, landing] = await Promise.all([
    listSessionsOnTodos([todo.id]),
    landedOfRef(product.id, todo.ref),
    verifyRoundsOf([todo.id]),
    journeyLanding(todo, product),
  ]);
  const dos = sessions.filter((s) => s.mode === "do");
  const lastAt = dos.length ? (await lastEventAtBySession([dos.at(-1)!.id]))[dos.at(-1)!.id] ?? null : null;
  const landings = landed.map((l) => ({ id: l.id, repo: l.repoName, sha: l.landedSha!, at: l.endedAt ?? l.createdAt, sessionId: l.sessionId, ...(pullOf(l.result) ? { pull: true } : {}) }));
  // A hold never starts, so the Roadmap has no start to give it.
  const waiting = todo.state === "open" && dos.length === 0 && todo.onActivityAt === null && holdRefusal(todo) === null;
  // Read before the kept reading is, so it never says later than the reading the line draws from,
  // nor later than the look, which read the todo itself before it.
  const kept = todo.state === "open" && todo.onActivityAt === null && (waiting || waitingOf(todo, 0) === null);
  const keptAt = kept ? await world.readAt?.(todo.productId).catch(() => null) : null;
  const readAt = keptAt && keptAt < lookAt ? keptAt : lookAt;
  const standing = todo.state === "open" ? await world.standing(todo) : null;
  const whom = await whomPart(world, todo, standing, reader);
  return {
    dos: dos.length
      ? { firstId: dos[0].id, lastId: dos.at(-1)!.id, count: dos.length, startedAt: dos[0].createdAt, lastAt }
      : null,
    landings,
    verify: rounds.map(journeyRound),
    landing,
    projectedStart: waiting ? await world.projectedStart(todo).catch(() => null) : null,
    standing,
    ...whom,
    releasesHref: `/p/${slug}/releases`,
    // Plan, where the Roadmap was (AFK-3592); the key keeps its name for tabs open across the install.
    roadmapHref: `/p/${slug}/plan`,
    readAt,
  };
}

/** The landing an open todo's Do sleeps on, as its journey says it; null where none is in flight or restarting. */
export async function journeyLanding(todo: Todo, product: Product): Promise<JourneyLanding | null> {
  const wait = todo.waitOn;
  if (todo.state !== "open" || wait?.kind !== "landing" || todo.waitMetAt) return null;
  const landing = await getLanding(wait.landingId);
  if (!landing) return null;
  const repo = landing.repoName;
  const id = landing.id;
  // Its place counted as its card counts it (AFK-5129), so the step and the card read the same words.
  if (landing.state === "queued") return { id, state: "queued", repo, ahead: placeIn(await repoQueue(landing.productId, repo), id) };
  if (landing.state === "running" && !landing.landedSha) {
    // The step names every gating check at once; `checking:` names only those actually running, as Activity's card does (AFK-4951).
    const { doing, since } = landing.step?.startsWith("checking") ? doingOf(landing, await checkRunsOfLanding(landing.id)) : { doing: landing.step, since: null };
    return { id, state: "running", repo, step: doing, since: since ?? landing.startedAt ?? landing.createdAt };
  }
  // Its pull request open on GitHub (AFK-10415).
  const pr = landing.state === "in_review" ? pullOf(landing.result) : null;
  if (pr) return { id, state: "in_review", repo, pull: pr.number };
  const sha = landing.landedSha ?? wait.landed;
  if (!sha) return null;
  return { id, state: "landed", repo, sha };
}

/**
 * Each thing released in a repo its landings changed, with where its newest
 * landed commit has got to; none without a landing, and null while
 * Releases has no reading in yet, or what its places carry is still being
 * read, which the line paints as later.
 */
export async function readJourneyReleased(todo: Todo, world: JourneyWorld = platformJourneyWorld, sight: Sight = EVERYTHING, reader: ReleasesReader | null = null): Promise<JourneyThing[] | null> {
  const product = await getProduct(todo.productId);
  if (!product) return [];
  // At once, so a look under load waits behind the board's other reads once rather than at each (AFK-2270).
  const [landed, read, targets] = await Promise.all([landedOfRef(product.id, todo.ref), world.releases(product.id).catch(() => undefined), listDeliveryTargets(product.id)]);
  const landings = landed.map((l) => ({ repo: l.repoName, sha: l.landedSha! }));
  if (landings.length === 0) return [];
  if (read === undefined) return [];
  if (read === null) return null;
  // Only the rows Releases itself shows this person: afk's release row is an Admin at All clients' (AFK-1723),
  // and whose approval a move waits on is theirs only to a Production approver (AFK-14586).
  return releasedThings(product, landings, releasesSeenBy(read, sight, reader), targets, world).catch((e) => {
    // What its places carry being unread is a null, as Releases' is; anything else is an answer the line can still paint.
    if (e instanceof Unread) return null;
    return [];
  });
}

/** What a place's version carries isn't read yet. */
class Unread extends Error {}

async function releasedThings(
  product: Product,
  landings: { repo: string; sha: string }[],
  payload: ReleasesPayload,
  targets: DeliveryTarget[],
  world: JourneyWorld,
): Promise<JourneyThing[]> {
  // Newest first, so the first per repo is the newest: main only moves forward, so it carries the rest.
  const newest = new Map<string, string>();
  for (const l of landings) if (!newest.has(l.repo)) newest.set(l.repo, l.sha);
  // Every version the rows ask, read off the look where any isn't yet.
  const ready = await world.ready(product, releasesAsks(payload, targets, new Set(newest.keys())));
  if (!ready.ready) throw new Unread();
  const out: JourneyThing[] = [];
  for (const group of payload.groups) {
    for (const row of group.rows) {
      for (const repo of row.takes) {
        const sha = newest.get(repo);
        if (!sha) continue;
        const carries = async (i: number, version: string) => {
          const carried = world.carries(product, rowPlace(row.places[i], targets), repo, sha, version);
          // Dropped from the keep since it said ready: read again off the look, and unread till then.
          if (carried === undefined) throw new Unread();
          return carried;
        };
        out.push(await journeyThing(row, repo, carries));
      }
    }
  }
  return out;
}

/**
 * Where one row's version carrying the commit has got to: each place
 * reached up to the furthest that carries it, and at the next, what the
 * move there waits on. A place whose version isn't a commit (a build on
 * sale, a chart) can't be read, so it counts as not reached.
 */
export async function journeyThing(row: ReleaseRow, repo: string, carries: (place: number, version: string) => Promise<boolean>): Promise<JourneyThing> {
  const read = await Promise.all(row.cells.map((c, i) => (c.commit && c.version ? carries(i, c.version) : Promise.resolve(false))));
  // A place that follows the one before by itself carries what it does, once it has caught up.
  const reached = read.reduce<boolean[]>((out, r, i) => [...out, r || (i > 0 && out[i - 1] && row.cells[i].follows === true)], []);
  const furthest = reached.lastIndexOf(true);
  const places: JourneyPlace[] = [];
  for (const [i, place] of row.places.entries()) {
    const cell = row.cells[i];
    if (i <= furthest) {
      places.push({ label: place.name, reached: true, at: cell?.at ?? null, next: null });
      continue;
    }
    places.push({ label: place.name, reached: false, at: null, next: i === furthest + 1 ? await nextWords(row, i, carries) : null });
  }
  return { name: row.name, repo, places };
}

/** What the move onto place `i` waits on, for a commit that has reached the place before it. */
async function nextWords(row: ReleaseRow, i: number, carries: (place: number, version: string) => Promise<boolean>): Promise<JourneyPlace["next"]> {
  if (i === 0) return { words: "on main, not deployed here yet", you: false, underWay: true };
  const move = row.moves[i - 1];
  if (row.cells[i]?.follows === false) return { words: move?.reason ?? "catching up by itself", you: false, underWay: true };
  // The version moving is read as the place it moves onto reads it.
  if (move?.version && (await carries(i, move.version))) {
    const gate = waitingGates(move)[0];
    if (!gate) return { words: "on its way", you: false, underWay: true };
    return { words: gate.label, you: gate.mark === "you", underWay: gate.mark === "under-way" };
  }
  return { words: move?.reason ?? "nothing carrying it on its way yet", you: false, underWay: false };
}
