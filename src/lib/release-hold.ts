import { getDeliveryTarget, lastDelivered, listDeliveries } from "./store/bound/deliveries";
import { landedIncidents, landedOfRef } from "./store/bound/landings";
import { todosByRefs } from "./store/bound/products";
import { deleteSetting, deleteSettingIf, getSetting, getSettings, setSetting } from "./store/bound/settings";
import type { Product } from "./domain/products";
import type { ListedTodo } from "./domain/todos";
import { placeCarries, type Place } from "./place-carries";
import { opsWokenFor } from "./store/bound/ops";
import { holdLatest, incidentSubject, type IncidentPast, type PastHold, type ReleaseHold, type ReleaseHoldLift } from "./release-hold-words";

export type { IncidentPast, PastHold, ReleaseHold, ReleaseHoldLift, ReleaseHoldUntil } from "./release-hold-words";
export { incidentSubject } from "./release-hold-words";

/**
 * The ops manager's hold on new releases (AFK-5884, plan cedce622 part 1b).
 * Before it, a hold the role decided on lived only in its own document, which
 * afk doesn't read, so every build of main with a waiter woke it again to
 * leave the build alone: ten wakes in 70 minutes on 8 Nov 2026.
 *
 * **The hold is a `settings` row**, `release-hold:<product id>`, as JSON: one
 * hold a product, so setting one replaces the last, and lifting it by hand
 * deletes the row. While it stands, `prepareDue` returns no build and
 * `proposalsDue` no proposal for the release chain's staging target, so no
 * *Release to prepare* or *Candidate for staging* wake goes out and nothing is
 * stamped, unless an open incident waits on a commit the build carries, or
 * the build carries the landed commit of a todo marked incident, open or
 * closed, that no delivery to the release target carries yet
 * (`incidentLandedIn`, AFK-8011). Each such commit takes one build past
 * for the prepare wake, and the line under a built release nothing has
 * prepared, while the hold stands, and the wake's words name it
 * (`pastTheHold`, AFK-8150). The wake that stages a prepared release
 * (`preparedStagingDue`) never reads it.
 *
 * **It lifts on its event**, read on each look and never written by one: a
 * named todo landing on main or closing, whichever comes first; a named todo
 * closing; the next delivery to a named target ending `delivered`; a time;
 * and, whatever the event, 7 days after it was set. A lifted hold's row stays
 * until the next prepare or staging wake has said so, which then deletes it.
 * Where the todo landed on afk itself, a build of afk that doesn't carry the
 * landed commit stays held all the same: the build in flight when the fix
 * landed wakes nobody (AFK-7421's answer, 16 Nov 2026).
 */

const keyOf = (productId: string) => `release-hold:${productId}`;

/** A hold as its row holds it, or null where the row holds nothing a hold could be read from. */
function parsed(raw: string | null): ReleaseHold | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as ReleaseHold;
  } catch {
    return null;
  }
}

/** The hold the product's row holds, standing or lifted, or null. */
export async function storedReleaseHold(productId: string): Promise<ReleaseHold | null> {
  return parsed(await getSetting(keyOf(productId)));
}

/** Set the product's one hold, replacing any other. */
export async function putReleaseHold(productId: string, hold: ReleaseHold): Promise<void> {
  await setSetting(keyOf(productId), JSON.stringify(hold));
}

/**
 * Lift the product's hold: any, or only the one set at `setAt`, so a wake
 * never clears a hold set since. The delete names the row's value as read,
 * in one statement, so a hold written between the read and the delete stays
 * (Verification standard 2.6). Whether one went.
 */
export async function dropReleaseHold(productId: string, setAt?: string): Promise<boolean> {
  const key = keyOf(productId);
  if (setAt === undefined) {
    const had = (await getSetting(key)) !== null;
    await deleteSetting(key);
    return had;
  }
  const raw = await getSetting(key);
  if (parsed(raw)?.setAt !== setAt) return false;
  return await deleteSettingIf(key, raw!);
}

/**
 * The ops manager's holds on named targets (AFK-9442): rows of their own
 * beside the hold on new releases and never replacing it, since the role can
 * need both at once. They have the same lifts and the same 7-day bound, read
 * the same way (`judgeReleaseHold`). While one stands afk evaluates and
 * confirms none of its targets, and their promotions read held
 * (`promotions`), so neither afk nor a Promote wake acts on them. A hold the
 * role wrote only in its documents held the role alone; afk reads none of
 * those (Ops lessons: deliveries).
 *
 * **One row a target** (AFK-9048), `target-hold:<product id>:<target>`, so
 * two steps left for different events each keep their own `until` and `why`,
 * and setting a hold on a target replaces that target's alone. A row stays
 * once its hold lifts, by its event or by hand (`liftedAt`), since its lift
 * re-arms the step's Promote once (`rearmedAt` in `delivery/candidates.ts`);
 * the next hold set on the target replaces it. AFK-9442's one row a product,
 * `target-hold:<product id>`, is still read for each target it names that
 * has no row of its own.
 */
const legacyTargetKeyOf = (productId: string) => `target-hold:${productId}`;
const targetKeyOf = (productId: string, target: string) => `target-hold:${productId}:${target}`;

/** Each of `targets`' hold, standing or lifted, by target: its own row, else the product's row from before AFK-9048 where that names it. */
export async function storedTargetHolds(productId: string, targets: readonly string[]): Promise<Map<string, ReleaseHold>> {
  const legacy = legacyTargetKeyOf(productId);
  const rows = await getSettings([legacy, ...targets.map((t) => targetKeyOf(productId, t))]);
  const old = parsed(rows[legacy]);
  const out = new Map<string, ReleaseHold>();
  for (const t of targets) {
    const hold = parsed(rows[targetKeyOf(productId, t)]) ?? (old?.targets?.includes(t) ? { ...old, targets: [t] } : null);
    if (hold) out.set(t, hold);
  }
  return out;
}

/** Set a hold on each of `hold.targets`, each its own row, replacing that target's last and leaving the rest alone. */
export async function putTargetHold(productId: string, hold: ReleaseHold): Promise<void> {
  for (const t of hold.targets ?? []) await setSetting(targetKeyOf(productId, t), JSON.stringify({ ...hold, targets: [t] }));
}

/**
 * Lift by hand the hold standing on each of `targets` (AFK-9048): its row
 * is written again with `liftedAt`, never deleted, so the lift re-arms the
 * step once. Each row is replaced only while it still holds what was read,
 * so a hold set meanwhile stays (Verification standard 2.6). The holds it
 * lifted, as they stood.
 */
export async function liftTargetHolds(productId: string, targets: readonly string[], now = Date.now(), world: ReleaseHoldWorld = storeWorld): Promise<ReleaseHold[]> {
  const lifted: ReleaseHold[] = [];
  for (const [t, reading] of await readTargetHolds(productId, targets, now, world)) {
    if (reading.lifted) continue;
    const key = targetKeyOf(productId, t);
    const raw = await getSetting(key);
    const was = JSON.stringify(reading.hold);
    const value = JSON.stringify({ ...reading.hold, liftedAt: new Date(now).toISOString() });
    // A target the old product row names has no row of its own yet: written only where none was written meanwhile.
    const wrote = raw === null ? await setSetting(key, value, { ifAbsent: true }) : JSON.stringify(parsed(raw)) === was && (await deleteSettingIf(key, raw)) && (await setSetting(key, value, { ifAbsent: true }));
    if (wrote) lifted.push(reading.hold);
  }
  return lifted;
}

/** Each of `targets`' hold as it stands at `now`, by target; a target with none is absent. */
export async function readTargetHolds(productId: string, targets: readonly string[], now = Date.now(), world: ReleaseHoldWorld = storeWorld): Promise<Map<string, ReleaseHoldReading>> {
  const out = new Map<string, ReleaseHoldReading>();
  for (const [t, hold] of await storedTargetHolds(productId, targets)) out.set(t, await judgeReleaseHold(productId, hold, now, world));
  return out;
}

/** `target`'s hold as it stands at `now`, or null where none was set. */
export async function readTargetHold(productId: string, target: string, now = Date.now(), world: ReleaseHoldWorld = storeWorld): Promise<ReleaseHoldReading | null> {
  return (await readTargetHolds(productId, [target], now, world)).get(target) ?? null;
}

/** A hold as read now: standing, or lifted, how and when, with the commits its todo landed on afk where it lifted by landing. */
export type ReleaseHoldReading =
  | { hold: ReleaseHold; lifted: null }
  | { hold: ReleaseHold; lifted: { as: ReleaseHoldLift; at: string }; landedOnAfk: string[] };

/** What a hold's event is read from: handed in by a test, the store's otherwise. */
export interface ReleaseHoldWorld {
  todosByRefs: (refs: string[]) => Promise<Map<string, Pick<ListedTodo, "productId" | "state" | "closedAt">>>;
  landedOfRef: (productId: string, ref: string) => Promise<{ repoName: string; landedSha: string | null; endedAt: string | null }[]>;
  listDeliveries: (productId: string, opts: { target: string; state: "delivered"; finishedSince: string; limit: null }) => Promise<{ state: string; finishedAt: string | null }[]>;
}

const storeWorld: ReleaseHoldWorld = { todosByRefs, landedOfRef, listDeliveries };

/**
 * The product's hold as it stands at `now`, or null where none is set. Each
 * event that has happened is a lift, and the earliest says how it lifted.
 */
export async function readReleaseHold(productId: string, now = Date.now(), world: ReleaseHoldWorld = storeWorld): Promise<ReleaseHoldReading | null> {
  const hold = await storedReleaseHold(productId);
  return hold && (await judgeReleaseHold(productId, hold, now, world));
}

/** `hold` as it would read at `now`, stored or not: how the hold tool judges one before it writes it. */
export async function judgeReleaseHold(productId: string, hold: ReleaseHold, now = Date.now(), world: ReleaseHoldWorld = storeWorld): Promise<ReleaseHoldReading> {
  const setAt = Date.parse(hold.setAt);
  const lifts: { as: ReleaseHoldLift; at: number }[] = [];
  const bound = Date.parse(holdLatest(hold));
  if (now >= bound) lifts.push({ as: "bound", at: bound });
  if (hold.liftedAt) lifts.push({ as: "hand", at: Date.parse(hold.liftedAt) });
  const { until } = hold;
  let landedOnAfk: string[] = [];
  if (until.kind === "time" && now >= Date.parse(until.at)) lifts.push({ as: "time", at: Date.parse(until.at) });
  if (until.kind === "lands" || until.kind === "closes") {
    const todo = (await world.todosByRefs([until.ref])).get(until.ref);
    if (todo && todo.productId === productId && todo.state === "closed") lifts.push({ as: "closed", at: Date.parse(todo.closedAt ?? hold.setAt) });
    if (until.kind === "lands") {
      const landed = (await world.landedOfRef(productId, until.ref)).filter((l) => l.landedSha);
      if (landed.length) {
        lifts.push({ as: "landed", at: Math.min(...landed.map((l) => Date.parse(l.endedAt ?? hold.setAt))) });
        landedOnAfk = landed.filter((l) => l.repoName === "afk").map((l) => l.landedSha!);
      }
    }
  }
  if (until.kind === "delivered") {
    // Every delivery that finished since the hold was set, asked for alone (AFK-8983); the first of them lifted it.
    const delivered = (await world.listDeliveries(productId, { target: until.target, state: "delivered", finishedSince: hold.setAt, limit: null })).flatMap((d) => (d.finishedAt ? [Date.parse(d.finishedAt)] : []));
    if (delivered.length) lifts.push({ as: "delivered", at: Math.min(...delivered) });
  }
  if (!lifts.length) return { hold, lifted: null };
  const first = lifts.reduce((a, b) => (b.at < a.at ? b : a));
  return { hold, lifted: { as: first.as, at: new Date(first.at).toISOString() }, landedOnAfk: first.as === "landed" ? landedOnAfk : [] };
}

/**
 * Whether the hold keeps afk's build at `sha` back: while it stands, or where
 * it lifted as its todo landed on afk and the build doesn't carry every
 * commit it landed there.
 */
export async function holdsBuild(product: Product, reading: ReleaseHoldReading | null, sha: string): Promise<boolean> {
  if (!reading) return false;
  if (!reading.lifted) return true;
  for (const landed of reading.landedOnAfk) {
    if (!(await placeCarries(product, { by: "commit", repo: "afk" }, "afk", landed, sha).catch(() => false))) return true;
  }
  return false;
}

/** Whether an open incident is among these waiters: it goes past the hold (AFK-5884). */
export function incidentAmong(waiters: readonly { todoId: string }[], todos: readonly Pick<ListedTodo, "id" | "incident">[]): boolean {
  const incidents = new Set(todos.filter((t) => t.incident).map((t) => t.id));
  return waiters.some((w) => incidents.has(w.todoId));
}

/** A todo marked incident's fix, as `landings` keeps it: the todo, and the commit it landed on its repo. */
export interface IncidentLanded {
  ref: string;
  repoName: string;
  landedSha: string;
}

/**
 * The landed commits of todos marked incident, open or closed, that
 * `version`, at `place`, carries and the newest delivery to the release
 * target `releaseName` to end delivered doesn't carry yet: each goes past
 * the hold (AFK-8011), since an incident's Do closes it once its fix lands,
 * and it then waits on nothing. Once the release target runs the fix it
 * lets nothing past, so it needs no other bound. `prepare: false` asks the
 * bare copies as they stand, for a look.
 */
export async function incidentsLandedIn(product: Product, releaseName: string, place: Place, version: string, opts: { prepare?: boolean } = {}): Promise<IncidentLanded[]> {
  const landed = await landedIncidents(product.id);
  if (!landed.length) return [];
  const [release, delivered] = await Promise.all([getDeliveryTarget(product.id, releaseName), lastDelivered(product.id, releaseName)]);
  if (!release) return [];
  const past: IncidentLanded[] = [];
  for (const l of landed) {
    if (!(await placeCarries(product, place, l.repoName, l.landedSha, version, opts).catch(() => false))) continue;
    if (delivered && (await placeCarries(product, { by: "target", target: release }, l.repoName, l.landedSha, delivered.version, opts).catch(() => false))) continue;
    past.push(l);
  }
  return past;
}

/** Whether `version` carries any such commit (`incidentsLandedIn`): a staging proposal's look, woken once per target and commit already. */
export async function incidentLandedIn(product: Product, releaseName: string, place: Place, version: string, opts: { prepare?: boolean } = {}): Promise<boolean> {
  return (await incidentsLandedIn(product, releaseName, place, version, opts)).length > 0;
}

/** The waits among these waiters that open incidents hold, as commits that go past the hold. */
export function incidentWaits(waiters: readonly { todoId: string; ref: string; wait: { repo: string; commit: string } }[], todos: readonly Pick<ListedTodo, "id" | "incident">[]): IncidentPast[] {
  const incidents = new Set(todos.filter((t) => t.incident).map((t) => t.id));
  return waiters.filter((w) => incidents.has(w.todoId)).map((w) => ({ ref: w.ref, repoName: w.wait.repo, sha: w.wait.commit, by: "waits" as const }));
}

/**
 * What takes afk's build at `sha` past a hold that holds it (AFK-8150):
 * `waits`, the commits open incidents wait for on the release target that
 * the build meets, and the incidents' landed commits it carries that the
 * release target doesn't run yet (`incidentsLandedIn`), bar each a prepare
 * wake has told under this hold (`incidentSubject`, at or after its
 * `setAt`). Every later build carries the commit too, so each takes one
 * build past a hold, not every build after it, and the next is held. Null
 * where none is left: the build is held. `prepareDue` and the line under a
 * built release nothing has prepared (`standingHold`) both judge by it, so the line shows the hold
 * again once the build's commits have been told. A told stamp a restart or
 * a lost session puts back (`putBackStamp`) lets the next look past again.
 */
export async function pastTheHold(
  product: Product,
  releaseName: string,
  reading: ReleaseHoldReading,
  sha: string,
  waits: readonly IncidentPast[],
  opts: { prepare?: boolean; woken?: (subject: string, since: string) => Promise<boolean> } = {},
): Promise<PastHold | null> {
  const landed = await incidentsLandedIn(product, releaseName, AFK_BUILD, sha, { prepare: opts.prepare });
  const woken = opts.woken ?? (async (subject: string, since: string) => await opsWokenFor(product.id, "prepare", subject, since));
  const seen = new Set<string>();
  const incidents: IncidentPast[] = [];
  for (const p of [...waits, ...landed.map((l) => ({ ref: l.ref, repoName: l.repoName, sha: l.landedSha, by: "landed" as const }))]) {
    const subject = incidentSubject(p);
    if (seen.has(subject)) continue;
    seen.add(subject);
    if (!(await woken(subject, reading.hold.setAt))) incidents.push(p);
  }
  return incidents.length ? { hold: reading.hold, standing: !reading.lifted, incidents } : null;
}

/** afk's build, as the release train builds it: a commit of afk. */
const AFK_BUILD: Place = { by: "commit", repo: "afk" };

/** Put a hold back where a wake that cleared it never came up, unless another has been set since. */
export async function restoreReleaseHold(productId: string, hold: ReleaseHold): Promise<void> {
  await setSetting(keyOf(productId), JSON.stringify(hold), { ifAbsent: true });
}
