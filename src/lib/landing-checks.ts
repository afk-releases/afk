/**
 * Which of a repo's checks hold a landing (AFK-2006): a check is `on: land`
 * unless its entry in `.afk/checks.yaml` says `schedule`, and only those
 * gate. Guardrail code, listed in `.afk/guardrails.yaml`, so a change that
 * unheld a check, by its default or by the filter, waits for an approver.
 * And which of those run on a given landing, from the paths they declare
 * (AFK-2435, `checksToRun`). The rest of reading the file is `checks.ts`'s.
 */

import { ownedBy } from "./hand-back";
import { isLockfile } from "./landing-findings";
import { pathMatcher } from "./path-match";

/** When a check runs: on every landing, gating it, or on the repo's schedule. */
export type CheckWhen = "land" | "schedule";

/** A check entry's `on`, defaulting to `land`; `at` names the entry for the error. */
export function checkWhenOf(on: unknown, at: string): CheckWhen {
  const when = on === undefined ? "land" : on;
  if (when !== "land" && when !== "schedule") throw new Error(`${at}.on is land or schedule`);
  return when;
}

/** The checks that gate a landing, in the file's order. */
export function gatingChecks<C extends { on: CheckWhen }>(file: { checks: C[] }): C[] {
  return file.checks.filter((c) => c.on === "land");
}

/** A check the lander skipped on a landing (AFK-2435), and why, in a line. */
export interface SkippedCheck<C> {
  check: C;
  why: string;
}

const CHECKS_FILE = ".afk/checks.yaml";

/** How many changed paths a skip's reason names before it counts the rest. */
const NAMED = 5;

const listed = (paths: string[]) => (paths.length === 0 ? "nothing" : paths.length <= NAMED ? paths.join(", ") : `${paths.slice(0, NAMED).join(", ")} and ${paths.length - NAMED} more`);

/**
 * Which of a landing's gating checks run, read from its change alone
 * (AFK-2435): `changed` is every path the change, as rebased onto main,
 * adds, modifies or deletes, both sides of a rename included. A check that
 * declares no paths always runs. A change to the checks file, any lockfile
 * or a path the file's `shared:` names runs every check. Otherwise a
 * declaring check runs only where a changed path matches one of its globs,
 * and is skipped, with why, where none does. A check that runs brings in
 * the checks it needs (AFK-4127), and theirs, whatever paths they declare.
 * No import is followed and nothing is judged, so the same change always
 * runs the same checks.
 */
export function checksToRun<C extends { name: string; paths: string[] | null; needs?: string[] }>(
  file: { shared: string[] },
  checks: C[],
  changed: string[],
): { run: C[]; skipped: SkippedCheck<C>[] } {
  // pathMatcher of no globs matches everything, so an empty `shared:` is none.
  const shared = file.shared.length > 0 ? pathMatcher(file.shared) : () => false;
  if (changed.some((p) => p === CHECKS_FILE || isLockfile(p) || shared(p))) return { run: checks, skipped: [] };
  const run: C[] = [];
  const skipped: SkippedCheck<C>[] = [];
  const runs = withNeeds(checks, checks.filter((c) => !c.paths || changed.some(pathMatcher(c.paths!))).map((c) => c.name));
  for (const c of checks) {
    if (runs.has(c.name)) run.push(c);
    else skipped.push({ check: c, why: `declares ${c.paths!.join(", ")}, and this landing touches none of it: it changes ${listed(changed)}` });
  }
  return { run, skipped };
}

/** The names given, with every check they need among `checks`, and the checks those need (AFK-4127). */
export function withNeeds<C extends { name: string; needs?: string[] }>(checks: C[], names: Iterable<string>): Set<string> {
  const byName = new Map(checks.map((c) => [c.name, c]));
  const runs = new Set(names);
  const pending = [...runs];
  while (pending.length > 0) {
    for (const n of byName.get(pending.pop()!)?.needs ?? []) {
      if (!byName.has(n) || runs.has(n)) continue;
      runs.add(n);
      pending.push(n);
    }
  }
  return runs;
}

/**
 * Which of a landing's checks run again, and which keep their results, once
 * the candidate ahead it was checked on moved only by the lander's commit of
 * what that candidate's checks handed back (AFK-7991). The checks that
 * commit names, any check that needs one of them, and any that didn't pass
 * run again, with what they need; the rest keep their results, since a check
 * that hands back owns files no other check reads (Verification standard
 * 1.1.2). Null, so every check runs again, where the commit changes a path
 * outside the `hands_back:` of the checks it names, names a check that
 * declares none, or the landing's own tree moved outside those checks'
 * `hands_back:` (`moved`, every path between the two trees).
 */
export function afterHandBack<C extends { name: string; needs?: string[]; handsBack: string[] | null }>(
  checks: C[],
  handed: { checks: string[]; paths: string[] },
  moved: string[],
  passed: ReadonlySet<string>,
): { run: C[]; kept: C[] } | null {
  const byName = new Map(checks.map((c) => [c.name, c]));
  const globs = handed.checks.map((n) => byName.get(n)?.handsBack ?? null);
  if (globs.some((g) => !g)) return null;
  const owned = globs.map((g) => ownedBy(g!));
  const owns = (p: string) => owned.some((o) => o(p));
  if (!handed.paths.every(owns) || !moved.every(owns)) return null;
  // The checks named, and every check that needs one of them, however far down.
  const again = new Set(handed.checks);
  for (let grew = true; grew; ) {
    grew = false;
    for (const c of checks) {
      if (again.has(c.name) || !(c.needs ?? []).some((n) => again.has(n))) continue;
      again.add(c.name);
      grew = true;
    }
  }
  for (const c of checks) if (!passed.has(c.name)) again.add(c.name);
  const runs = withNeeds(checks, [...again].filter((n) => byName.has(n)));
  return { run: checks.filter((c) => runs.has(c.name)), kept: checks.filter((c) => !runs.has(c.name)) };
}

/** What a run of the base's floor adds to each name it runs (AFK-9937): `types.main`. */
export const FLOOR_SUFFIX = ".main";

/** The longest name a cell's agent takes for a check (`templates.mts`), which a floor's run must fit. */
const LONGEST_NAME = 100;

/** The checks a branch added, changed and dropped against its base (AFK-9937), by name in each file's order. */
export interface ChecksChanged {
  added: string[];
  changed: string[];
  dropped: string[];
}

/** A landing's two runs of checks (AFK-9937): the branch's, and the base's floor where the branch dropped a gating check. */
export interface LandingGroups<F> {
  /** The branch's whole file, each check bound to the base's `hands_back:` for it, or to none. */
  branch: F;
  /** The base's whole file holding only its floor, each run as `<name>.main` and handing nothing back; null where the branch drops no gating check. */
  floor: F | null;
  changed: ChecksChanged;
  /** Each image pull the branch's file makes that the base's file makes nowhere (AFK-10003): what a pull that fails on is the change's. */
  images: ImagePull[];
}

/** An image a check's pod pulls (AFK-10003), on the CPU its check names, none counting as none. */
export interface ImagePull {
  image: string;
  arch: string | null;
}

/**
 * Every pull a checks file makes (AFK-10003): each check's image (its own
 * `image:`, or the file's it falls back on), the file's `image:` setup runs
 * in where there is setup, and each service's
 * `image:`, on the check's `arch:`, or none for a Mac check, whose services
 * run in a pod of their own. A `build:` names no image, since it is built
 * from main's tree.
 */
export function imagePulls<C extends GroupCheck>(file: GroupFile<C>): ImagePull[] {
  const pulls = new Map<string, ImagePull>();
  for (const c of file.checks) {
    const arch = c.where === "mac" ? null : (c.arch ?? null);
    const images = [...(c.where === "mac" ? [] : [c.image, file.setup.length > 0 ? file.image : null]), ...(c.services ?? []).map((s) => s.image)];
    for (const image of images) if (image) pulls.set(`${arch} ${image}`, { image, arch });
  }
  return [...pulls.values()];
}

type GroupCheck = {
  name: string;
  on: CheckWhen;
  needs: string[];
  handsBack: string[] | null;
  pod?: string | null;
  declared?: string;
  where?: string;
  image?: string | null;
  arch?: string;
  services?: { image: string | null }[];
};
type GroupFile<C> = { checks: C[]; env: Record<string, string>; setup: string[]; image: string | null; keep: string[] };

/**
 * Where a landing runs the checks its branch declares (AFK-9937, the
 * Security standard's *Delivery and landing gates*): every gating check the
 * branch declares runs as the branch declares it, with the branch's whole
 * file; every gating check the base declares that the branch removes,
 * renames or moves off landings runs as the base declares it, with the
 * base's whole file, beside the checks it needs as the base declares them.
 * A check hands back only within the base's `hands_back:` for it, so one
 * only the branch declares hands back nothing, and the floor hands back
 * nothing at all. `images` is every pull the branch's file makes that the
 * base's makes nowhere, so a pull of one that fails is the change's
 * (AFK-10003). `refused` says why the landing can't run so: a floor
 * name the branch also declares, or one past what a cell takes.
 */
export function landingGroups<C extends GroupCheck, F extends GroupFile<C>>(base: F | null, branch: F | null): LandingGroups<F> | { refused: string } {
  const baseByName = new Map((base?.checks ?? []).map((c) => [c.name, c]));
  const baseGating = base ? gatingChecks(base) : [];
  const branchGating = branch ? gatingChecks(branch) : [];
  const branchNames = new Set(branchGating.map((c) => c.name));
  const dropped = baseGating.filter((c) => !branchNames.has(c.name)).map((c) => c.name);
  const declaredBy = (file: F, c: C) => JSON.stringify({ check: { ...c }, env: file.env, setup: file.setup, image: file.image, keep: file.keep });
  const changed: ChecksChanged = {
    added: branchGating.filter((c) => !baseGating.some((b) => b.name === c.name)).map((c) => c.name),
    changed: branchGating.filter((c) => baseGating.some((b) => b.name === c.name && declaredBy(base!, b) !== declaredBy(branch!, c))).map((c) => c.name),
    dropped,
  };
  const based = new Set(base ? imagePulls(base).map((p) => `${p.arch} ${p.image}`) : []);
  const images = branch ? imagePulls(branch).filter((p) => !based.has(`${p.arch} ${p.image}`)) : [];
  const bound = (c: C): C => ({ ...c, handsBack: baseByName.get(c.name)?.handsBack ?? null });
  const branchFile = { ...(branch ?? base ?? ({ env: {}, setup: [], image: null, keep: [] } as unknown as F)), checks: (branch?.checks ?? []).map(bound) } as F;
  if (dropped.length === 0 || !base) return { branch: branchFile, floor: null, changed, images };
  const runs = withNeeds(baseGating, dropped);
  const floorChecks = baseGating
    .filter((c) => runs.has(c.name))
    .map((c): C => ({
      ...c,
      name: `${c.name}${FLOOR_SUFFIX}`,
      declared: c.name,
      needs: c.needs.map((n) => `${n}${FLOOR_SUFFIX}`),
      handsBack: null,
      ...(c.pod ? { pod: `${c.pod}${FLOOR_SUFFIX}` } : {}),
    }));
  const taken = new Set((branch?.checks ?? []).map((c) => c.name));
  const clash = floorChecks.filter((c) => taken.has(c.name)).map((c) => c.name);
  if (clash.length > 0) {
    return { refused: `it declares ${clash.join(", ")}, the name${clash.length === 1 ? "" : "s"} the lander runs main's declaration${clash.length === 1 ? "" : "s"} of ${clash.map((n) => n.slice(0, -FLOOR_SUFFIX.length)).join(", ")} under while your branch drops ${clash.length === 1 ? "it" : "them"}: name ${clash.length === 1 ? "it" : "them"} otherwise` };
  }
  const long = floorChecks.filter((c) => c.name.length > LONGEST_NAME).map((c) => c.declared!);
  if (long.length > 0) {
    return { refused: `it drops ${long.join(", ")}, which the landing must run as main declares ${long.length === 1 ? "it" : "them"}, under ${long.length === 1 ? "a name" : "names"} ending ${FLOOR_SUFFIX} that pass${long.length === 1 ? "es" : ""} the ${LONGEST_NAME} characters a cell takes` };
  }
  return { branch: branchFile, floor: { ...base, checks: floorChecks }, changed, images };
}
