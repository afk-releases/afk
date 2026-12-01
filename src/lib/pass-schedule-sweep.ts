import { policyDocsFor } from "./store/bound/docs";
import { getProduct, listProducts, roleEnabledAt } from "./store/bound/products";
import { roleWakes } from "./role-wakes";
import { type Product } from "./domain/products";
import { isScheduledPass, PASS_INTERVAL_FIELD, PASS_KINDS, PASS_LAST_AT_FIELD, PASS_LABEL, PASS_ROLE, type PassKind, type RoleWakeResult } from "./domain/sessions";
import type { ClockSpec } from "./clock";
import { commitsSinceArchPass } from "./product-workspace";
import { FIRST_STANDARD_PASS_TASK, PASS_TASK, rolledUp, SCHEDULED_PASS_TASK } from "./wakes";
import { log } from "./log";

/**
 * The architecture and UX passes' schedule (AFK-341): a sixth clock in
 * `instrumentation.ts`'s shape, one product and one pass at a time, each
 * wrapped so a failing wake never blocks the rest — the idiom the release
 * check, the surface sweep, the ready sweep, the work review sweep and the
 * spend collect sweep already share.
 *
 * Five minutes, the surface sweep's and the work review sweep's cadence
 * (ADR 0004): nobody is waiting on a wake the way a demo is waited on, and a
 * schedule measured in days does not need a tighter clock than that.
 */
export const PASS_SCHEDULE_SWEEP_MS = 5 * 60 * 1000;

/** What a tick needs of the world beyond the store — the suite scripts it. */
export interface PassScheduleWorld {
  wakeRole: (productId: string, pass: PassKind, attended: boolean) => Promise<RoleWakeResult>;
  /** The codebase pass's meter (AFK-2561): `commitsSinceArchPass`, which forks git asynchronously. */
  commitsSince: (product: Product) => Promise<number | null>;
  /** The places the operations pass judges (AFK-2878): the accepted Ops policy's `serves:` places, by product. */
  servingPlaces: () => Promise<Record<string, string[]>>;
}

/**
 * The passes whose scheduled wake starts beside a live session of their
 * role that is no pass of their own kind (AFK-9568, `wakeRole`'s `pass`):
 * the codebase, UX and security passes, whose roles a routed question or a
 * message keeps live for most of a busy day. Not the operations pass: the
 * ops manager's readers take its first live session (`liveOpsManager`,
 * `pendingOpsPolicyCard`, the ops wake sweep), so a pass beside the session
 * holding a card could be handed that card's answer, and at its 28 days a
 * wait costs it least.
 */
export const PASSES_BESIDE_ROLE: ReadonlySet<PassKind> = new Set(["architecture", "ux", "security"]);

/**
 * Wake a pass's role for it: the schedule's wake, unattended, or Run now's,
 * attended. Only the schedule's names the pass to `wakeRole` (AFK-9568), so
 * Run now keeps the plain refusal a person hears.
 */
export async function wakePass(productId: string, pass: PassKind, attended: boolean): Promise<RoleWakeResult> {
  return await roleWakes.wakeRole(
    { altitude: "product", id: productId },
    PASS_ROLE[pass],
    // Waits while the cell is paused (AFK-1188), and while money is tight (AFK-1948).
    {
      label: PASS_LABEL[pass],
      task: await passTaskFor(productId, pass, attended),
      attended,
      scheduled: !attended,
      waitsForMoney: !attended,
      ...(!attended && PASSES_BESIDE_ROLE.has(pass) ? { pass } : {}),
    },
  );
}

const managerWorld: PassScheduleWorld = {
  wakeRole: wakePass,
  commitsSince: commitsSinceArchPass,
  servingPlaces: async () => (await import("./ops-wakes")).readServingPlaces(),
};


/**
 * The task a pass is woken with: unattended, the architecture and UX passes
 * take `SCHEDULED_PASS_TASK` (AFK-1906) — only what changed since their last
 * stamp, alone, ending on the stamp — as a demo's preparation woke them
 * before. Attended, and the security pass either way, the bare `PASS_TASK`.
 */
export function passTask(pass: PassKind, attended: boolean) {
  return !attended && isScheduledPass(pass) ? SCHEDULED_PASS_TASK[pass] : PASS_TASK[pass];
}

/**
 * Whether a product has a Verification standard among its policies, owned
 * by its tech lead or in its tree, accepted or not (AFK-3330).
 */
export async function hasVerificationStandard(productId: string): Promise<boolean> {
  return (await policyDocsFor(productId)).some((doc) => doc.title.toLowerCase() === "verification standard");
}

/**
 * The task a pass is woken with on this product: `passTask`, except a
 * codebase pass on a product with no Verification standard yet, which
 * drafts one first (`FIRST_STANDARD_PASS_TASK`, AFK-3330) unless afk
 * doesn't manage it (AFK-2659), and with
 * `ROLL_UP_RULE` after it where the schedule runs it. The schedule and
 * Run now both read it, so a new tech lead's first pass drafts the standard
 * whichever starts it.
 */
export async function passTaskFor(productId: string, pass: PassKind, attended: boolean) {
  const task =
    pass === "architecture" && !(await hasVerificationStandard(productId)) && !(await unmanaged(productId))
      ? FIRST_STANDARD_PASS_TASK[attended ? "attended" : "scheduled"]
      : passTask(pass, attended);
  // A pass the schedule runs files one todo for what it finds (AFK-4688);
  // one a person runs by hand files as they settle with it.
  return attended ? task : rolledUp(task);
}

/**
 * Whether afk doesn't manage this product (AFK-2659): nothing lands there and
 * no Verify runs, so its codebase pass drafts no Verification standard.
 */
async function unmanaged(productId: string): Promise<boolean> {
  return (await getProduct(productId))?.managed === false;
}

function lastPassAt(product: Product, pass: PassKind): string | null {
  return product[PASS_LAST_AT_FIELD[pass]];
}

function intervalDays(product: Product, pass: PassKind): number | null {
  return product[PASS_INTERVAL_FIELD[pass]];
}

/** A pass's commit count (AFK-2561): the codebase pass's alone. */
function intervalCommits(product: Product, pass: PassKind): number | null {
  return pass === "architecture" ? product.archPassIntervalCommits : null;
}

/**
 * Whether the operations pass is due (AFK-2878, P6 of AFK-2852's plan): only
 * while the accepted Ops policy names a place the product serves people
 * from, so never under `serves: none`, with no `serves:` line, or at a
 * product's creation. Then at once where the last pass didn't judge one of
 * those places (the first time, every place), and otherwise on its interval;
 * with no interval, only a new place makes it due. `enabledAt` plays no part:
 * the first serving place, not the role's switch-on, starts it.
 */
function operationsDue(product: Product, now: Date, places: readonly string[]): boolean {
  if (places.length === 0) return false;
  if (!product.rolesOn.includes(PASS_ROLE.operations)) return false;
  if (!product.lastOperationsPassAt) return true;
  if (places.some((place) => !product.lastOperationsPassPlaces.includes(place))) return true;
  const days = product.operationsPassIntervalDays;
  return days !== null && now.getTime() - Date.parse(product.lastOperationsPassAt) >= days * 24 * 60 * 60 * 1000;
}

/**
 * Whether a pass is due: the role that runs it is on for this product, and
 * either enough days have passed since its last stamp, or — the
 * codebase pass alone (AFK-2561) — `commitsSince`, the commits since its
 * last stamp, has reached its commit count. A pass that has never run counts
 * as due at once under either schedule, the same reading the commit nudge
 * gives a product that has never had one — or, where `enabledAt` is given,
 * once its role's switch-on time has come (AFK-2864), which is how the
 * Security leads switched on everywhere at once take their first passes in
 * turn. Neither set means never by itself.
 *
 * Stateless, read off the product on every tick: a process restart must
 * not turn a five-day schedule into a five-minute one. The commits are the
 * caller's to count, so this stays pure: `undefined` or null when they
 * weren't or couldn't be, which never makes a pass due.
 *
 * On every product, a demo cadence or none (AFK-1906): a deck no longer
 * starts or waits for a pass, so the schedule is every pass's own.
 *
 * The operations pass is read from `servingPlaces` instead, the accepted Ops
 * policy's, which the caller reads (`operationsDue`).
 */
export function passDue(
  product: Product,
  pass: PassKind,
  now: Date,
  commitsSince?: number | null,
  enabledAt?: string | null,
  servingPlaces: readonly string[] = [],
): boolean {
  if (pass === "operations") return operationsDue(product, now, servingPlaces);
  const days = intervalDays(product, pass);
  const commits = intervalCommits(product, pass);
  if (days === null && commits === null) return false;
  if (!product.rolesOn.includes(PASS_ROLE[pass])) return false;
  const at = lastPassAt(product, pass);
  if (!at) return !enabledAt || now.getTime() >= Date.parse(enabledAt);
  if (days !== null && now.getTime() - Date.parse(at) >= days * 24 * 60 * 60 * 1000) return true;
  return commits !== null && commitsSince != null && commitsSince >= commits;
}

/**
 * `passDue`'s `enabledAt` (AFK-2864): for a pass that has never run, when its
 * role was switched on; for one that has, nothing to read. Every reader of
 * whether a pass is due takes it from here, so they all give one answer.
 */
export async function firstPassFrom(product: Product, pass: PassKind): Promise<string | null | undefined> {
  return lastPassAt(product, pass) || pass === "operations" ? undefined : await roleEnabledAt(product.id, PASS_ROLE[pass]);
}

/**
 * Whether a tick should count a pass's commits at all: only where the count
 * could decide it — a commit count set, and the pass not already due, or
 * barred, without one. So the sweep forks git for no product that commits
 * can't make due.
 */
export function commitsCouldDecide(product: Product, pass: PassKind, now: Date): boolean {
  if (intervalCommits(product, pass) === null) return false;
  if (!product.rolesOn.includes(PASS_ROLE[pass])) return false;
  if (!lastPassAt(product, pass)) return false;
  return !passDue(product, pass, now);
}

/**
 * The passes whose wake the tier recorded rather than started (AFK-2459,
 * AFK-3863), each against the stamp it was due from. A quiet wake stamps
 * nothing, since only `record_*_pass` says a pass ran, so without this the
 * pass stays due and every tick wakes it again. Held per process, which is
 * enough on a tier: each landing restarts it.
 */
const quietWakes = new Map<string, string | null>();

/**
 * One tick: wake every due pass's role. `wakeRole` itself refuses — silently,
 * from this tick's point of view — when a pass of the same kind is already
 * live for the product (`PASSES_BESIDE_ROLE`; for the operations pass, any
 * session of its role), which is what stops a pass that runs longer than five minutes
 * from being started a second and third time before it stamps: the guard
 * lives once, in `wakeRole`, rather than being re-derived here. Its live
 * check reads this server's live map, which after a restart lacks every
 * runner not yet adopted, so `wakeRole` also refuses (`adopting`) until
 * adoption has settled (AFK-2030); the first tick after a boot comes within
 * seconds, inside that window, and the next tick tries again.
 *
 * The codebase pass's meter is read once per product per tick, and only
 * where its count could decide (`commitsCouldDecide`): `commitsSinceArchPass`
 * awaits one `git rev-list --count` per repo, off the server's thread
 * (Verification standard 2.20). A meter that throws counts as unread.
 */
export async function sweepPassSchedules(
  now: Date = new Date(),
  world: PassScheduleWorld = managerWorld,
  log: (msg: string) => void = () => {},
): Promise<void> {
  const products = await listProducts("active");
  // Read once a tick, and only where an operations pass could be due; one that throws reads as no places.
  const unread = (err: unknown) => {
    log(`operations pass: serving places unread, so none is due this tick: ${err instanceof Error ? err.message : String(err)}`);
    return {};
  };
  const serving: Record<string, string[]> = products.some((p) => p.rolesOn.includes(PASS_ROLE.operations))
    ? await world.servingPlaces().catch(unread)
    : {};
  for (const product of products) {
    for (const pass of PASS_KINDS) {
      const commits = commitsCouldDecide(product, pass, now)
        ? await world.commitsSince(product).catch(() => null)
        : undefined;
      if (!passDue(product, pass, now, commits, await firstPassFrom(product, pass), serving[product.id] ?? [])) continue;
      const key = `${product.id} ${pass}`;
      if (quietWakes.has(key) && quietWakes.get(key) === lastPassAt(product, pass)) continue;
      const result = await world.wakeRole(product.id, pass, false);
      if (result.ok && result.sessionId === null) quietWakes.set(key, lastPassAt(product, pass));
      else if (result.ok) {
        quietWakes.delete(key);
        log(`${pass} pass: woke ${PASS_ROLE[pass]} on ${product.name}`);
      }
    }
  }
}

/**
 * The sweep's clock, started from `instrumentation.ts` beside the others. Its
 * first tick runs within seconds, the same reason the work review sweep's
 * does: a schedule that came due while the platform was down should still
 * fire when it is back, not wait a full interval more.
 */
export const passScheduleClock: ClockSpec = {
  name: "pass schedule sweep",
  everyMs: PASS_SCHEDULE_SWEEP_MS,
  tick: (now) => sweepPassSchedules(now, managerWorld, log.said("pass-schedule-sweep")),
};
