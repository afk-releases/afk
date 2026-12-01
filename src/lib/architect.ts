import { listPendingAmendments } from "./store/bound/amendments";
import type { RoleWordsEvent } from "./told-stamp";
import { getArchitectState, stampArchitectCheck, stampArchitectWake } from "./store/bound/architect";
import { needsOf } from "./store/bound/needs";
import { getProduct, getTodo, todosByIds } from "./store/bound/products";
import { openProposalsCarrying } from "./store/bound/proposals";
import { openFirstDraft } from "./open-first-draft";
import type { Product } from "./domain/products";
import { refusedForGood, type ArchitectState } from "./domain/sessions";
import { citedWithReference, driftOf, drifted, edgeMarkedInDiagrams, readArchitecture, type ViewsDrift } from "./architecture";
import { readShape } from "./shape";
import { bareRepoPath } from "./git-remote";
import { run } from "./run-command";
import { ARCHITECT_FORM_EDIT_TASK, ARCHITECT_KICKOFF_TASK, ARCHITECT_KICKOFF_UNMANAGED_TASK, architectDriftTask, architectRedrawTask, type PlatformText } from "./wakes";
import { ARCHITECT_CHECK_DAYS } from "./store/architect";
import { undrawnRelationships, unrecordedProducts } from "./relationships";
import { acceptedArchitecture, architectureReference } from "./architecture-accepted";
export * from "./architecture-accepted";
import { sessionFactory } from "./session-factories";

/**
 * The architect's reads and wakes (AFK-2427, P2 of AFK-2399's plan): its
 * accepted Architecture, the weekly check that diffs it against the shape
 * reading at main, and the kick-off a person's switch-on starts. Its tools,
 * its sweep and its page read these, so all three agree.
 */

/** What `mainWhenFiled` worked out, by the first draft's id: a commit at a past time never moves, so it is kept. */
const filedKept = new Map<string, { read: { repo: string; commit: string }[]; failedAt: number | null }>();
/** How long a reading git failed on stands before it is tried again. */
const FILED_RETRY_MS = 60_000;

/**
 * Each repo's main commit when a first drawing was filed (AFK-3549), as its
 * review says it: "drawn at 07:59, when main was afk ebf1f0d". Read from the
 * repo's bare copy on afk's remote, the copy `read_shape` reads, and kept by
 * the draft's id, so a look forks git once per draft. A repo git can't
 * answer for (empty, or nothing on main by then) is left out, and the
 * reading is tried again a minute later.
 */
export async function mainWhenFiled(product: Pick<Product, "slug" | "repos">, draftId: string, at: string): Promise<{ repo: string; commit: string }[]> {
  const kept = filedKept.get(draftId);
  if (kept && (kept.failedAt === null || Date.now() - kept.failedAt < FILED_RETRY_MS)) return kept.read;
  let failed = false;
  const read = (
    await Promise.all(
      product.repos.map(async (repo) => {
        const r = await run("git", ["rev-list", "-1", "--first-parent", `--before=${at}`, "HEAD"], bareRepoPath(product.slug, repo.name));
        if (!r.ok || !/^[0-9a-f]{40}$/.test(r.stdout)) {
          failed = true;
          return null;
        }
        return { repo: repo.name, commit: r.stdout.slice(0, 7) };
      }),
    )
  ).filter((x): x is { repo: string; commit: string } => x !== null);
  filedKept.set(draftId, { read, failedAt: failed ? Date.now() : null });
  return read;
}

/**
 * The Architecture changes waiting on the user: each pending amendment to
 * it whose trust todo is still open, with that todo. One whose trust todo
 * was closed, as the architect closes one whose drift went away, waits on
 * nobody, as the Inbox reads it too. One an open proposal carries is named
 * by that proposal (AFK-2432), as board 1 lists it.
 */
export async function openArchitectureChanges(productId: string): Promise<{ ref: string; title: string; at: string; proposal?: string }[]> {
  const pending = (await listPendingAmendments(productId)).filter((a) => a.document === "architect");
  const trusts = await todosByIds(pending.map((a) => a.trustTodoId));
  const open = pending.flatMap((a) => {
    const trust = trusts.get(a.trustTodoId);
    return trust && trust.state === "open" ? [{ trust, at: a.createdAt }] : [];
  });
  // One an open proposal carries waits inside it (AFK-2432), and is named by it.
  const carriers = await openProposalsCarrying(open.map(({ trust }) => trust.id));
  return open.map(({ trust, at }) => {
    const carrier = carriers.get(trust.id);
    return carrier ? { ref: trust.ref, title: carrier.title, at, proposal: carrier.id } : { ref: trust.ref, title: trust.title, at };
  });
}

/** What an act the architect gates is told before its baseline is accepted. */
export const ARCHITECT_UNSIGNED =
  "this product's Architecture is not accepted yet, so the architect gates nothing and acts on nothing beyond its own baseline: draft that with create_doc, which files it in the user's Inbox, and act once they accept it";

/** The keys a reading at main has, and what it couldn't read. */
export async function shapeKeysAtMain(product: Product): Promise<{ keys: string[]; missing: string[] }> {
  const shape = await readShape(product);
  return {
    keys: shape.items.map((i) => i.key),
    missing: shape.repos.filter((r) => r.missing).map((r) => `${r.repo}: ${r.missing}`),
  };
}

/**
 * The weekly check's comparison for `content` against the reading at main,
 * and against the relationships recorded for the product (AFK-2428): each
 * product one joins it to that the context view doesn't draw. A key cited
 * as planned (AFK-2431) is expected while the todo it names, or any todo
 * that needs it, is open: the architect names its own trust todo, which the
 * exploration's build todos need, so the key is expected until the last of
 * them closes. Then a key main still lacks is gone, as any other is. A ref
 * no todo has is not open. A document whose tables have no Edge column has
 * its edges unmarked (AFK-3331), which is drift too. A key the architect's
 * Architecture reference cites, plainly or as planned, counts as cited
 * (AFK-7225). Another product of the client the context view draws, with
 * no relationship recorded either way, is drift too (AFK-4501).
 */
export async function viewsDrift(
  product: Product,
  content: string,
): Promise<Required<Omit<ViewsDrift, "unmarked">> & Pick<ViewsDrift, "unmarked"> & { missing: string[]; waiting: Record<string, string> }> {
  const [{ keys, missing }, relationships, unrecorded, reference] = await Promise.all([
    shapeKeysAtMain(product),
    undrawnRelationships(product.id, content),
    unrecordedProducts(product, content),
    architectureReference(product.id),
  ]);
  const read = readArchitecture(content);
  // A key the Architecture reference cites counts as cited (AFK-7225).
  const views = { ...read, ...citedWithReference(read, reference?.content ?? null) };
  const waiting: Record<string, string> = {};
  for (const [key, ref] of Object.entries(views.planned)) {
    if (keys.includes(key)) continue;
    if (await buildOpen(ref)) waiting[key] = ref;
  }
  return {
    ...driftOf(views.cited, keys, new Set(Object.keys(waiting))),
    relationships,
    unrecorded,
    ...(views.edgeColumn ? {} : { unmarked: true as const }),
    missing,
    waiting,
  };
}

/** Whether a planned key's todo, or a todo that needs it, is still open. */
async function buildOpen(ref: string): Promise<boolean> {
  const todo = await getTodo(ref);
  if (!todo) return false;
  if (todo.state === "open") return true;
  return (await needsOf(todo.id)).neededBy.some((t) => t.state === "open");
}

/** What the check and the kick-off need of the world beyond the store — the suite scripts it. */
export interface ArchitectWorld {
  /**
   * The kick-off's words, and drift's, each said through `tellRole`: told to a live architect, held
   * for one finishing its turn, or a wake with them. They are saved first,
   * so a wake refused now (paused, held) is said again by the role words'
   * sweep. How they went, or `dropped` where nothing will say them.
   */
  tell: (productId: string, key: Extract<RoleWordsEvent, `architect_${string}`>, label: string, task: PlatformText) => Promise<"told" | "woke" | "saved" | "dropped">;
}

export const architectWorld: ArchitectWorld = {
  tell: async (productId, key, label, task) => {
    const r = await sessionFactory("tellRole")({ productId, job: "architect" }, key, { message: task, event: { type: key, payload: {} } }, { wakeLabel: label });
    if ("told" in r || "held" in r) return "told";
    if ("woke" in r) return "woke";
    if ("refused" in r) return refusedForGood(r.refused) ? "dropped" : "saved";
    return "dropped";
  },
};

export type CheckResult =
  /** `told`: the drift reached the architect, or is saved to (`saved`, said again by the role words' sweep). */
  | { ran: true; drift: ViewsDrift; told: boolean; how?: "told" | "woke" | "saved"; why?: string }
  | { ran: false; why: string };

/**
 * One run of the weekly check (AFK-2427): the reading at main against the
 * accepted Architecture, both ways. No drift stamps it and wakes nobody.
 * Drift is said to the architect, to draft its amendment, unless one of its
 * amendments already waits in the Inbox, which answers it, or this same
 * drift was already said.
 */
export async function runArchitectCheck(
  productId: string,
  now: Date,
  /** `byHand`: a person's Check now; `firstDraft`: the run a first draft's Accept starts (AFK-4501). */
  opts: { byHand?: boolean; firstDraft?: boolean } = {},
  world: ArchitectWorld = architectWorld,
): Promise<CheckResult> {
  const product = await getProduct(productId);
  if (!product) return { ran: false, why: "no such product" };
  if (!product.rolesOn.includes("architect")) return { ran: false, why: "the architect is off on this product" };
  const accepted = await acceptedArchitecture(productId);
  if (!accepted) return { ran: false, why: "nothing accepted yet: the check compares the reading with the accepted views" };
  const at = now.toISOString();
  const { gone, undrawn, relationships, unrecorded, unmarked } = await viewsDrift(product, accepted.content);
  const drift: ViewsDrift = {
    gone,
    undrawn,
    ...(relationships.length ? { relationships } : {}),
    ...(unrecorded.length ? { unrecorded } : {}),
    ...(unmarked ? { unmarked } : {}),
  };
  const before = await getArchitectState(productId);
  const stamp = async () => await stampArchitectCheck(productId, at, drifted(drift) ? drift : null);
  if (!drifted(drift)) {
    await stamp();
    return { ran: true, drift, told: false };
  }
  if ((await openArchitectureChanges(productId)).length > 0) {
    await stamp();
    return { ran: true, drift, told: false, why: "an Architecture change already waits in the Inbox" };
  }
  if (before?.driftWokeAt && sameDrift(before.drift, drift)) {
    await stamp();
    return { ran: true, drift, told: false, why: "the architect was already told of this drift" };
  }
  const how = await world.tell(productId, "architect_drift", opts.byHand ? "Check now" : opts.firstDraft ? "First draft accepted" : "Weekly check", architectDriftTask(drift, opts.firstDraft === true));
  // Dropped, nothing will say it: the check stays due, and the next tick tries again.
  if (how === "dropped") return { ran: true, drift, told: false, why: "the architect couldn't be told" };
  await stamp();
  await stampArchitectWake(productId, "drift", at);
  return { ran: true, drift, told: true, how };
}

/** Whether two drifts are the same. A drift with nothing unrecorded keys as it did before AFK-4501, so a drift stamped then is still the same. */
function sameDrift(a: ViewsDrift | null, b: ViewsDrift): boolean {
  if (!a) return false;
  const k = (d: ViewsDrift) => JSON.stringify([[...d.gone].sort(), [...d.undrawn].sort(), [...(d.relationships ?? [])].sort(), d.unmarked === true, ...(d.unrecorded?.length ? [[...d.unrecorded].sort()] : [])]);
  return k(a) === k(b);
}

/** Whether the weekly check is due on this product. */
export function checkDue(state: ArchitectState | null, now: Date): boolean {
  const days = state?.checkIntervalDays ?? ARCHITECT_CHECK_DAYS;
  if (!state?.checkedAt) return true;
  return now.getTime() - Date.parse(state.checkedAt) >= days * 86_400_000 - 60_000;
}

/**
 * The kick-off (AFK-2427): a person switched the architect on, so it is
 * told to draw the product as it stands (woken with the words where none is
 * live), unless an accepted Architecture already stands. It runs from the person's act, never a clock, so it starts on the
 * integration tier too.
 */
export async function kickOffArchitect(productId: string, now: Date, world: ArchitectWorld = architectWorld): Promise<"told" | "woke" | "saved" | "dropped" | null> {
  if (await acceptedArchitecture(productId)) return null;
  // Its first drawing already waits, or was declined and waits on a person (AFK-3547): switching it on again draws nothing new.
  if (await openFirstDraft(productId, "architect")) return null;
  // On a product afk doesn't manage, a break in what it provides is filed before the drawing is accepted (AFK-2659).
  const task = (await getProduct(productId))?.managed === false ? ARCHITECT_KICKOFF_UNMANAGED_TASK : ARCHITECT_KICKOFF_TASK;
  const how = await world.tell(productId, "architect_kickoff", "Drawing the product as it stands", task);
  if (how !== "dropped") await stampArchitectWake(productId, "kickoff", now.toISOString());
  return how;
}

/**
 * When the form an architect draws in last changed (AFK-5354): what its
 * briefing, kick-off and drift task ask of a drawing. A later change to the
 * form moves this, and the redraw below tells each waiting first draft filed
 * before it once more.
 */
export const ARCHITECT_FORM_AT = "2026-11-16T17:05:00.000Z";

/**
 * The redraw (AFK-5354): an architect told once to bring its drawing into
 * the form. With nothing accepted, its first draft is read: one still
 * unanswered and filed before the form changed is redrawn with
 * draft_amendment's content. With an Architecture accepted, one whose
 * diagrams still mark an edge is brought into the form with one file_trust.
 * `redraw_told_at` holds when it was told, so it is told again only for a
 * later form, or a later Accept. Null where there is nothing to tell.
 */
export async function redrawInForm(
  productId: string,
  now: Date,
  world: ArchitectWorld = architectWorld,
  formAt: string = ARCHITECT_FORM_AT,
): Promise<"told" | "woke" | "saved" | "dropped" | null> {
  const told = (await getArchitectState(productId))?.redrawToldAt;
  const toldSince = (at: string) => told != null && Date.parse(told) >= Date.parse(at);
  const accepted = await acceptedArchitecture(productId);
  let task: PlatformText;
  if (accepted) {
    if (toldSince(accepted.acceptedAt) || !edgeMarkedInDiagrams(readArchitecture(accepted.content))) return null;
    task = ARCHITECT_FORM_EDIT_TASK;
  } else {
    const first = await openFirstDraft(productId, "architect");
    // A draft a person has answered is theirs to send back, and is left alone.
    if (!first || first.amendment.outcome !== null || first.amendment.answeredAt !== null) return null;
    if (Date.parse(first.amendment.createdAt) >= Date.parse(formAt) || toldSince(formAt)) return null;
    task = architectRedrawTask(first.trust.ref);
  }
  const how = await world.tell(productId, "architect_redraw", "Redrawing in the new form", task);
  if (how !== "dropped") await stampArchitectWake(productId, "redraw", now.toISOString());
  return how;
}
