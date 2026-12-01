import { type InboxItem } from "../domain/activity";
import { type EgressChange, type GuardrailHold, type GuardrailVerdict } from "../domain/delivery-chains";
import { ROLE_LABEL } from "../domain/jobs";
import { type Product } from "../domain/products";
import { type Todo, type TodoWait, BY_PLATFORM, bySession } from "../domain/todos";
import { GUARDRAILS_PATH, guardedAmong, guardrailDigest, parseGuardrails } from "./manifest";
import { EGRESS_HOLD_REPO, changeDiff, changeDigest, changeWhat, specOf } from "../gateway/allow-list";
import { PLATFORM_HOLD_REPO, platformChangeDiff, platformChangeWhat, type PlatformChange } from "../click-op-platforms";
import { platformChangeDigest } from "../click-op-declared";
import { platformSpecText } from "../store/click-op-platforms";
import { platformText } from "../platform-text";
import { log } from "../log";
import type { PageHold } from "../store/guardrail-holds";
import { roleWakes } from "../role-wakes";
import { firstTurnMissed } from "../first-turn";
import { liveSessions } from "../live-sessions";
import { isOpenBaoOutage } from "../openbao";
import { sessionTells } from "../session-tells";
import { withStamp } from "../told-stamp";
import { tellRole } from "../role-words";

/**
 * Held guardrail changes (AFK-1004, T14 of AFK-988's plan, ADR 0081 as
 * amended by AFK-2863).
 *
 * A landing that changes a file its repo's `.afk/guardrails.yaml` names, or
 * one of `ALWAYS_GUARDED` in a repo with no manifest, on a product whose
 * hold is on, does not fast-forward main, and a session's
 * change to its product's allow-list is not written: each waits for the
 * Security lead's verdict under its product's Security standard, and the Do
 * parks. No person reviews the change (AFK-2835's plan, Decided 1).
 *
 * The verdict is final and names the rule it rests on: `approve` lands it,
 * `decline` refuses it, and `widen` files an amendment to the standard
 * (`file_trust`) that the user answers in the Inbox. On Accept the change is
 * judged again under the amended standard; on Decline it is declined. A
 * verdict binds to that exact diff (`guardrailDigest`): any other guardrail
 * diff from the same branch is held afresh.
 *
 * The judge is never the session that wrote the change (Decided 6), and
 * nothing is judged before the standard's first acceptance. A change no
 * verdict reaches in two hours is a platform alert to people, never its
 * diff; where the Security lead is off, the change waits behind an item
 * offering to switch it on.
 *
 * Everything that decides whether a landing is held, or releases it, is
 * here or in what it imports from the manifest's own files, so a change to
 * any of it is itself held.
 */

async function db() {
  return { ...(await import("../store/bound/amendments")), ...(await import("../store/bound/audit")), ...(await import("../store/bound/click-op-platforms")), ...(await import("../store/bound/clients")), ...(await import("../store/bound/docs")), ...(await import("../store/bound/egress")), ...(await import("../store/bound/guardrail-holds")), ...(await import("../store/bound/products")), ...(await import("../store/bound/settings")) };
}

/** How long a held change waits for a verdict before people are alerted, never shown it (AFK-2863). */
export const VERDICT_ALERT_MS = 2 * 60 * 60 * 1000;

/** The setting that holds a product's guardrail changes: "on", or absent (AFK-1008 turns afk's on). */
export const holdKey = (productId: string) => `guardrail-hold:${productId}`;

export async function holdOn(productId: string): Promise<boolean> {
  return (await (await db()).getSetting(holdKey(productId))) === "on";
}

/* ---------------------------------------------------------------------------
 * The lander's question: may this landing fast-forward main?
 * ------------------------------------------------------------------------- */

export type HoldVerdict =
  | { kind: "go"; approved: GuardrailHold | null }
  | { kind: "held"; hold: GuardrailHold; fresh: boolean }
  | { kind: "declined"; hold: GuardrailHold }
  | { kind: "error"; error: string };

export interface LandingFacts {
  product: Product;
  repoName: string;
  /** The namespace, `s/<ref>/`, and the Do's todo where it is one. */
  ref: string;
  todoId: string | null;
  sessionId: string | null;
  branch: string;
  landingId: string;
  what: string;
  /** Every path the landing changes, as it would land. */
  paths: string[];
  /** Main's manifest, or null where main has none. */
  manifest: () => Promise<string | null>;
  /** The landing's diff of these paths, as it would land. */
  diffOf: (paths: string[]) => Promise<string>;
}

/**
 * Whether a rebased landing may land, asked before main's checks run on it
 * (AFK-3286), and first at `land`'s confirming call on a trial rebase onto
 * main, so a fresh hold asks the Security lead while the landing queues
 * (AFK-4588): `go` where the hold is off, it changes no guardrail file (only
 * `ALWAYS_GUARDED` where main has no manifest, AFK-4860), or the Security
 * lead approved exactly this guardrail diff;
 * otherwise held (a fresh hold asks the Security lead) or declined.
 */
export async function guardrailVerdict(f: LandingFacts): Promise<HoldVerdict> {
  if (!(await holdOn(f.product.id))) return { kind: "go", approved: null };
  const text = await f.manifest();
  let patterns: string[] = [];
  try {
    if (text !== null) patterns = parseGuardrails(text);
  } catch (e) {
    return { kind: "error", error: `main's ${GUARDRAILS_PATH} does not parse, so nothing it guards can land: ${(e as Error).message}` };
  }
  const guarded = guardedAmong(f.paths, patterns);
  if (guarded.length === 0) return { kind: "go", approved: null };
  const diff = await f.diffOf(guarded);
  const digest = guardrailDigest(diff);
  const store = await db();
  const known = await store.guardrailHoldFor(f.product.id, f.repoName, f.ref, digest);
  if (known?.outcome === "approved") return { kind: "go", approved: known };
  if (known?.outcome === "declined") return { kind: "declined", hold: known };
  if (known) {
    await store.noteGuardrailLanding(known.id, f.landingId, f.what, f.sessionId);
    return { kind: "held", hold: (await store.getGuardrailHold(known.id))!, fresh: false };
  }
  const hold = await store.createGuardrailHold({
    productId: f.product.id,
    repoName: f.repoName,
    ref: f.ref,
    todoId: f.todoId,
    sessionId: f.sessionId,
    branch: f.branch,
    landingId: f.landingId,
    what: f.what,
    digest,
    guarded,
    others: f.paths.filter((p) => !guarded.includes(p)),
    diff,
  });
  await askForVerdict(hold).catch((e) => log.warn("guardrails", `the Security lead wasn't asked about ${hold.ref}: ${(e as Error).message}`));
  return { kind: "held", hold, fresh: true };
}

/** The held change a Do on this todo is owed a verdict on: one still open, newest first, or one settled and not yet told. */
export async function owedGuardrailHold(todoId: string): Promise<GuardrailHold | null> {
  const store = await db();
  const open = (await store.openGuardrailHolds()).filter((h) => h.todoId === todoId);
  if (open.length) return open[open.length - 1];
  const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  return (await store.recentlySettledGuardrailHolds(since)).find((h) => h.todoId === todoId && !h.toldAt) ?? null;
}

/** Whether a Do on this todo is owed a held guardrail change's verdict. */
export async function guardrailHoldOwed(todoId: string): Promise<boolean> {
  return (await owedGuardrailHold(todoId)) !== null;
}

/** A parked Do's wait on the change it is owed a verdict on: the amendment by name while a widening waits on the user. */
export async function guardrailWaitFor(todoId: string): Promise<Extract<TodoWait, { kind: "guardrail" }> | null> {
  const hold = await owedGuardrailHold(todoId);
  if (!hold) return null;
  const trust = !hold.outcome && hold.verdict === "widen" && hold.wideningTrustId ? await (await db()).getTodo(hold.wideningTrustId) : null;
  // Nothing judges it before the standard's first acceptance (AFK-5356): it waits on a person accepting the first draft.
  const draft = !hold.outcome && !hold.verdict ? (await unacceptedStandard(hold.productId))?.draft : null;
  return { kind: "guardrail", holdId: hold.id, ...(trust ? { amendment: { ref: trust.ref, title: trust.title } } : {}), ...(draft ? { draft } : {}) };
}

/**
 * A product's Security standard where none of it has been accepted
 * (AFK-5356): the trust todo carrying its first draft, or null where the
 * Security lead hasn't filed one. Null where the standard has accepted text.
 */
export interface UnacceptedStandard {
  draft: { ref: string; title: string } | null;
}

export async function unacceptedStandard(productId: string): Promise<UnacceptedStandard | null> {
  if ((await standardOf(productId))?.acceptedAt) return null;
  const store = await db();
  const first = await store.openFirstDraftFor(productId, "security_lead");
  const trust = first ? await store.getTodo(first.trustTodoId) : null;
  return { draft: trust ? { ref: trust.ref, title: trust.title } : null };
}

/** Why no verdict can come yet on a product whose standard was never accepted, as the asker hears it. */
function noVerdictYet(u: UnacceptedStandard): string {
  return u.draft
    ? `no verdict can come yet: this product's Security standard has never been accepted, and the Security lead judges nothing until it is. The standard's first draft, ${u.draft.ref}, waits in the Inbox for a person to accept it, and the Security lead is asked about this change once they do`
    : `no verdict can come yet: this product's Security standard has never been accepted, and the Security lead judges nothing until it is. The Security lead hasn't filed a first draft of it yet, and is asked about this change once a person accepts one`;
}

/** Who the asker tells a person the change waits on, where the standard was never accepted. */
function tellWho(u: UnacceptedStandard): string {
  return u.draft ? ` Tell whoever asked for it that it waits on a person accepting ${u.draft.ref}, not on the Security lead.` : "";
}

/** What `land` hands back for a held landing, and what the Do does next. */
export function heldNext(hold: GuardrailHold, unaccepted: UnacceptedStandard | null = null): string {
  if (unaccepted) {
    return `${hold.ref}'s landing changes ${hold.guarded.join(", ")}, which fence sessions, so it is held for the Security lead's verdict, and ${noVerdictYet(unaccepted)}. Nothing has landed. Make wait_for({ guardrail: true }) your last call; revived with the verdict, call land again with the same branch on an approve. A verdict holds for exactly this change: if you change those files again, it is held again.`;
  }
  return `${hold.ref}'s landing changes ${hold.guarded.join(", ")}, which fence sessions, so it waits for the Security lead's verdict under this product's Security standard. Nothing has landed. Make wait_for({ guardrail: true }) your last call; revived with the verdict, call land again with the same branch on an approve. A verdict holds for exactly this change: if you change those files again, it is held again.`;
}

/**
 * What `land`'s confirming call hands back for a landing held as it queues
 * (AFK-4588): the Security lead is asked now, and judges while it waits.
 * Where the standard was never accepted, nobody is asked yet (AFK-5356).
 */
export function queuedHeldNext(hold: GuardrailHold, unaccepted: UnacceptedStandard | null = null): string {
  if (unaccepted) {
    return `${hold.ref}'s landing changes ${hold.guarded.join(", ")}, which fence sessions, so it is held for the Security lead's verdict, and ${noVerdictYet(unaccepted)}. Nothing has landed yet. End your turn as for any queued landing, with no other call: approved by its turn, it lands then; with no verdict by its turn, it ends held, and that end says what to do. A verdict holds for exactly this change: if the rebase onto main at its turn changes the diff of those files, it is held again.`;
  }
  return `${hold.ref}'s landing changes ${hold.guarded.join(", ")}, which fence sessions, so the Security lead has been asked for its verdict under this product's Security standard, and judges it while the landing waits its turn in the queue. Nothing has landed yet. End your turn as for any queued landing, with no other call: approved by its turn, it lands then; declined, it ends declined at once; with no verdict by its turn, it ends held, and that end says what to do. A verdict holds for exactly this change: if the rebase onto main at its turn changes the diff of those files, it is held again.`;
}

/** Why a change was declined, as the Do hears it: the Security lead's rule and why, or the user's Decline of the widening it needed. */
function declinedWhy(h: GuardrailHold): string {
  if (!h.byRole) return `${h.settledBy?.name ?? "The user"} declined the amendment to the Security standard it needed${h.note ? `: "${h.note}"` : ""}`;
  return `The Security lead declined it under ${h.rule ? `the rule ${h.rule}` : "the rules"} of its Security standard${h.why ? `: "${h.why}"` : ""}`;
}

export function declinedNext(hold: GuardrailHold): string {
  return `${declinedWhy(hold)}. That was ${hold.ref}'s change to ${hold.guarded.join(", ")}. Nothing landed, and this exact change never will. Change the guardrail files and push again (that is held afresh), take them out of the branch, or say in your closing body why it didn't land.`;
}

/* ---------------------------------------------------------------------------
 * An allow-list change (AFK-1006): held the same way, for the same verdict.
 * ------------------------------------------------------------------------- */

export type EgressVerdict =
  | { kind: "held"; hold: GuardrailHold; fresh: boolean }
  | { kind: "declined"; hold: GuardrailHold };

/**
 * Hold a session's change to its product's allow-list for the Security
 * lead's verdict, as a landing's guardrail change is held: always, whatever the product's hold says, since
 * a list is changed by nothing else. The same change asked again meets its
 * open hold, or the Decline that settled it. A change to the product's
 * client's list (AFK-11819, `change.clientId`) is held the same way, for the
 * proposing product's Security lead, worded with `facts.client`'s name.
 */
export async function holdEgressChange(
  change: EgressChange,
  facts: { product: Product; ref: string; todoId: string | null; sessionId: string | null; siblings: boolean; client?: { id: string; name: string } },
): Promise<EgressVerdict> {
  if (change.clientId && facts.client?.id !== change.clientId) throw new Error(`a change to a client's allow-list names that client: ${change.clientId}`);
  const listName = change.clientId ? facts.client!.name : facts.product.name;
  const store = await db();
  const digest = changeDigest(change);
  const where = `${change.host}:${change.port}`;
  const known = await store.guardrailHoldFor(facts.product.id, EGRESS_HOLD_REPO, facts.ref, digest);
  if (known?.outcome === "declined") return { kind: "declined", hold: known };
  if (known && !known.outcome) return { kind: "held", hold: known, fresh: false };
  const hold = await store.createGuardrailHold({
    productId: facts.product.id,
    repoName: EGRESS_HOLD_REPO,
    ref: facts.ref,
    todoId: facts.todoId,
    sessionId: facts.sessionId,
    branch: where,
    landingId: null,
    what: changeWhat(change, listName),
    digest,
    guarded: [where],
    others: [],
    diff: changeDiff(change, listName, facts.siblings),
    egress: change,
  });
  await askForVerdict(hold).catch((e) => log.warn("guardrails", `the Security lead wasn't asked about ${hold.what}: ${(e as Error).message}`));
  return { kind: "held", hold, fresh: true };
}

/** What `set_egress` hands back for a held change. */
export function egressHeldNext(hold: GuardrailHold, unaccepted: UnacceptedStandard | null = null): string {
  if (unaccepted) {
    return `${hold.what} is held for the Security lead's verdict, and ${noVerdictYet(unaccepted)}. Nothing is written until then.${tellWho(unaccepted)} Where your work needs it, make wait_for({ guardrail: true }) your last call: you are revived with the verdict, and on an approve it is already written.`;
  }
  return `${hold.what} waits for the Security lead's verdict under this product's Security standard. Nothing is written until then. Where your work needs it, make wait_for({ guardrail: true }) your last call: you are revived with the verdict, and on an approve it is already written.`;
}

/**
 * Write an approved change, unless the entry moved while it waited: then
 * nothing is written, and the asker is told to propose again. Null where
 * it was written.
 */
async function applyEgress(h: GuardrailHold): Promise<string | null> {
  const c = h.egress!;
  const store = await db();
  const now = await egressNow(c);
  if (JSON.stringify(now ? specOf(now) : null) !== JSON.stringify(c.before)) {
    return `${c.host}:${c.port} changed on the allow-list while the change waited, so what was approved is not what would be written. Nothing was written: list_egress, and propose again.`;
  }
  if (c.clientId) {
    if (c.action === "remove") await store.removeClientEgressEntry(c.clientId, c.host, c.port);
    else {
      await store.putClientEgressEntry(c.clientId, c.host, c.port, c.entry!, c.why, c.by);
      await tellClientProducts(h).catch((e) => log.warn("guardrails", `the client's other products' Security leads weren't told of ${h.what}: ${(e as Error).message}`));
    }
    return null;
  }
  if (c.action === "remove") await store.removeEgressEntry(c.productId, c.host, c.port);
  else await store.putEgressEntry(c.productId, c.host, c.port, c.entry!, c.why, c.by);
  return null;
}

/** The entry a change is to, as it stands: on its client's list where it is one's (AFK-11819), else its product's. */
async function egressNow(c: EgressChange) {
  const store = await db();
  return c.clientId ? await store.getClientEgressEntry(c.clientId, c.host, c.port) : await store.getEgressEntry(c.productId, c.host, c.port);
}

/**
 * A client's entry written (AFK-11819): the Security lead of each of the
 * client's other products is told, once, through words saved for it
 * (`tellRole`), which the role-words sweep says again until heard. Nothing
 * is asked of it: the proposing product's Security lead judged the entry.
 */
async function tellClientProducts(h: GuardrailHold): Promise<void> {
  const c = h.egress!;
  const store = await db();
  const client = await store.getClient(c.clientId!);
  const judged = await store.getProduct(h.productId);
  if (!client || !judged) return;
  for (const p of await store.listProductsForClient(client.id)) {
    if (p.id === h.productId || !p.rolesOn.includes("security_lead")) continue;
    const message = platformText(
      `${h.ref}'s change to ${client.name}'s allow-list was approved by ${judged.name}'s Security lead under ${h.rule ? `the rule ${h.rule}` : "the rules"} of ${judged.name}'s Security standard, and is written: ${h.what}. ${client.name}'s allow-list reaches every product of ${client.name}, ${p.name} among them, and ${client.name}'s own sessions, putting in only a credential from ${client.name}'s Credentials card.\n\nAs it stood and as it is now:\n${h.diff}\nNothing is asked of you: this tells you what ${p.name}'s sessions now reach. Where ${p.name}'s Security standard could not accept it, say so in a finding.`,
    );
    await tellRole({ productId: p.id, job: "security_lead" }, `client-egress:${h.id}`, { message, event: { type: "client_egress_written", payload: { hold: h.id, client: client.id } } }, { wakeLabel: `Client allow-list ${h.ref}` });
  }
}

/* ---------------------------------------------------------------------------
 * A click-op platform's declaration (AFK-11816): the third kind of hold,
 * for the Security lead of the product whose session proposed it, whether it
 * is declared at that product or at its client.
 * ------------------------------------------------------------------------- */

/** Where a declaration's hold sits among a ref's holds: its place and name, so it supersedes only its own. */
const platformBranch = (c: PlatformChange) => `${c.at.scope}:${c.at.id}/${c.name.trim().toLowerCase()}`;

/**
 * Hold a session's declaration of a click-op platform for the Security
 * lead's verdict, always, as an allow-list change is held. The same change
 * asked again meets its open hold, or the Decline that settled it.
 */
export async function holdPlatformChange(change: PlatformChange, facts: { product: Product; ref: string; todoId: string | null; sessionId: string | null }): Promise<EgressVerdict> {
  const store = await db();
  const digest = platformChangeDigest(change);
  const known = await store.guardrailHoldFor(facts.product.id, PLATFORM_HOLD_REPO, facts.ref, digest);
  if (known?.outcome === "declined") return { kind: "declined", hold: known };
  if (known && !known.outcome) return { kind: "held", hold: known, fresh: false };
  const hold = await store.createGuardrailHold({
    productId: facts.product.id,
    repoName: PLATFORM_HOLD_REPO,
    ref: facts.ref,
    todoId: facts.todoId,
    sessionId: facts.sessionId,
    branch: platformBranch(change),
    landingId: null,
    what: platformChangeWhat(change.action, change.name, change.at.name),
    digest,
    guarded: [`click-op-platforms/${change.name}`],
    others: [],
    diff: platformChangeDiff(change),
    platform: change,
  });
  await askForVerdict(hold).catch((e) => log.warn("guardrails", `the Security lead wasn't asked about ${hold.what}: ${(e as Error).message}`));
  return { kind: "held", hold, fresh: true };
}

/** What the declaring tool hands back for a held declaration. */
export function platformHeldNext(hold: GuardrailHold, unaccepted: UnacceptedStandard | null = null): string {
  if (unaccepted) {
    return `${hold.what} is held for the Security lead's verdict, and ${noVerdictYet(unaccepted)}. Nothing is written until then.${tellWho(unaccepted)} Where your work needs it, make wait_for({ guardrail: true }) your last call: you are revived with the verdict, and on an approve it is already written.`;
  }
  return `${hold.what} waits for the Security lead's verdict under this product's Security standard. Nothing is written until then. Where your work needs it, make wait_for({ guardrail: true }) your last call: you are revived with the verdict, and on an approve it is already written.`;
}

/**
 * Write an approved declaration, unless it moved while it waited, or a
 * name it would now meet was declared since: then nothing is written, and
 * the asker is told to propose again. Null where it was written.
 */
async function applyPlatform(h: GuardrailHold): Promise<string | null> {
  const c = h.platform!;
  const store = await db();
  // The before-check, the name check and the write in one transaction, so two approves of one name can't both pass.
  const refused = await store.writeDeclaredPlatformIf({ ...c.spec, name: c.name, at: { scope: c.at.scope, id: c.at.id }, why: c.why, proposedBy: c.by, approvedByProductId: h.productId }, async () => {
    const now = await store.getDeclaredPlatform(c.at, c.name);
    if ((now ? platformSpecText(now) : null) !== (c.before ? platformSpecText(c.before) : null)) {
      return `${c.name} changed among ${c.at.name}'s click-op platforms while the declaration waited, so what was approved is not what would be written. Nothing was written: list_click_op_platforms, and propose again.`;
    }
    const clash = await platformNameClash(c);
    return clash ? `${clash} Nothing was written.` : null;
  });
  if (refused) return refused;
  if (c.at.scope === "client") await tellClientLeads(h).catch((e) => log.warn("guardrails", `the client's other Security leads weren't told of ${h.what}: ${(e as Error).message}`));
  return null;
}

/**
 * Why a declaration's name is refused where it would be declared (the
 * Security standard's *Click ops*): a product's where its client declares
 * the name, and a client's where the client or any of its products does,
 * so no declaration takes over a name approved click ops already hash. The
 * same place's own declaration of the name is the one a change replaces.
 */
export async function platformNameClash(c: Pick<PlatformChange, "name" | "at">): Promise<string | null> {
  const store = await db();
  const want = c.name.trim().toLowerCase();
  if (c.at.scope === "product") {
    const product = await store.getProduct(c.at.id);
    if (!product) return `no product ${c.at.id}`;
    const client = (await store.declaredPlatformsOfClient(product.clientId)).find((d) => d.at.scope === "client" && d.name.toLowerCase() === want);
    return client ? `${client.at.name} already declares a click-op platform called ${client.name}, which every product of it may name.` : null;
  }
  const taken = (await store.declaredPlatformsOfClient(c.at.id)).find((d) => d.at.scope === "product" && d.name.toLowerCase() === want);
  return taken ? `${taken.at.name} already declares a click-op platform called ${taken.name}, so its client can't declare one of that name.` : null;
}

/**
 * Once a client's declaration is written, the Security lead of each other
 * product of the client is told, once (decision 13): woken where it has no
 * live session. A product whose Security lead is off is passed over. Each
 * product's tell is stamped once told or woken, carried on its event, and
 * taken back where the wake's start failed or the lost-tells sweep finds it
 * unheard, so the guardrail sweep tells that product again.
 */
async function tellClientLeads(h: GuardrailHold): Promise<void> {
  const c = h.platform!;
  const store = await db();
  const proposer = await store.getProduct(h.productId);
  const told = new Set(await store.platformTellsOf(h.id));
  const products = (await store.listProductsForClient(c.at.id)).filter((p) => p.id !== h.productId && p.rolesOn.includes("security_lead") && !told.has(p.id));
  for (const p of products) {
    const message = [
      `${proposer?.name ?? "A product"}'s Security lead approved a click-op platform at ${c.at.name}, the client ${p.name} belongs to: ${h.what}. Every product of ${c.at.name} may now name it in a click op, ${p.name} among them.`,
      `As written:
${platformChangeDiff(c)}`,
      `Nothing waits on you: where ${p.name}'s Security standard can't accept it, say so to the user, or file the change to the standard it needs.`,
    ].join("\n\n");
    const at = new Date().toISOString();
    const event = withStamp("platform_declared", { hold: h.id, name: c.name, client: c.at.id }, { kind: "platform-told", hold: h.id, product: p.id, at });
    await roleWakes.tell({ roleOf: { productId: p.id, job: "security_lead" } }, async () => ({ message: platformText(message), event }), {
      key: `platform_declared:${h.id}:${p.id}`,
      ifAway: "wake",
      wake: { label: `Click-op platform ${c.name}`, attended: false },
      settled: async (r) => {
        if ("told" in r || "woke" in r) await store.claimPlatformTell(h.id, p.id, at);
        else if ("refused" in r && r.refused === "start-failed") await store.unclaimPlatformTell(h.id, p.id, at);
      },
    });
  }
}

/** Tell the client's other Security leads of each approved client declaration still standing that one of them never heard (decision 13). */
async function tellUntoldClientLeads(recent: GuardrailHold[]): Promise<void> {
  for (const h of recent) {
    if (h.outcome !== "approved" || h.platform?.at.scope !== "client") continue;
    if (!(await platformWritten(h).catch(() => false))) continue;
    await tellClientLeads(h).catch((e) => log.warn("guardrails", `the client's other Security leads weren't told of ${h.what}: ${(e as Error).message}`));
  }
}

/* ---------------------------------------------------------------------------
 * The Security lead's verdict.
 * ------------------------------------------------------------------------- */

const JUDGE_LABEL = "Guardrail change";

/** The product's Security standard as the verdict cites it: its id and when it was last accepted, or null where there is none. */
async function standardOf(productId: string): Promise<{ id: string; acceptedAt: string | null } | null> {
  const meta = await (await db()).signedDocFor(productId, "security_lead");
  return meta ? { id: meta.id, acceptedAt: meta.acceptedAt } : null;
}

/** The change in a person's words: the todo's title, or what the allow-list change or declaration does (row H1). */
function changeIn(h: { egress: unknown; platform?: unknown; what: string }, todo: Pick<Todo, "title"> | null | undefined): string {
  return h.egress || h.platform ? h.what : (todo?.title ?? h.what);
}

/** What kind of change a hold is, as an item or the alert names it (row H3). */
function kindWords(h: { egress: unknown; platform?: unknown }): string {
  return { platform: "platform declaration", egress: "allow-list change", landing: "guardrail change" }[holdKind(h)];
}

const VERDICT_RULES =
  "Judge it against this product's Security standard, by what the change lets someone do, and call recommend_guardrail with one verdict, final once given, naming the section of the standard it rests on as `rule`: `approve` where the standard accepts it, or it changes nothing or only tightens, and it lands at once; `decline` where the standard can't accept it and the work doesn't need it, and nothing lands; `widen` where the work needs something the standard doesn't accept yet. To widen, first file one amendment to the standard with file_trust, worded as the rule every change of its kind will meet from then on, never as a yes to this one, its body naming this change; then call recommend_guardrail with `widen` and the trust todo's ref as `trust`. The change waits on the user's answer to that amendment: on Accept it is put to the role again, under the amended standard; on Decline it is declined. Read the todo (read_todo) where the change alone doesn't say why.";

function judgeTask(h: GuardrailHold): string {
  const again = h.widenedAt ? " The user has accepted the amendment it waited on, so judge it again under the standard as it now reads." : "";
  if (h.platform) {
    return [
      `${h.ref} asks to declare a click-op platform for ${h.platform.at.name}, held for your verdict (hold ${h.id}): ${h.what}.${again}`,
      `As it stands and as it would be:\n${h.diff}`,
      `${VERDICT_RULES} Judge each host by its kind against The fence › Click ops: own for the platform's own sign-in, console or asset hosts; sign_in for a sign-in provider it hands off to; challenge for a bot-challenge service its pages load; asset for a font or asset host its pages need. A host that serves more than its kind names, such as www.google.com for reCAPTCHA, is inspected to that service's paths. No analytics, advertising, chat or error-reporting host is accepted. The account page shows the signed-in account alone.${h.platform.at.scope === "client" ? ` Declared at the client, it reaches every product of ${h.platform.at.name}, and their Security leads are told once it is written.` : ""}`,
    ].join("\n\n");
  }
  if (h.egress) {
    return [
      h.egress.clientId
        ? `${h.ref} asks to change the client's allow-list, which every product of the client and the client's own sessions reach, and the change is held for your verdict (hold ${h.id}): ${h.what}. Judge it against this product's Security standard, read for the client's work: the only credential it may put in is the client's own, from the client's Credentials card, and the other products' Security leads are told once it is written.${again}`
        : `${h.ref} asks to change ${h.egress.productId === h.productId ? "this product's" : "a"} allow-list, and the change is held for your verdict (hold ${h.id}): ${h.what}.${again}`,
      `As it stands and as it would be:\n${h.diff}`,
      `${VERDICT_RULES} Judge a host by what it lets a session send out: a vendor's API reached with the product's own credential, or official documentation, is a poor way to leak; a host where anything sent can be read back by others (pastes, request loggers, upload hosts) is not. An inspected host's credential is put in by the gateway, never seen by the session.`,
    ].join("\n\n");
  }
  return [
    `A landing of ${h.ref} on ${h.repoName} changes guardrail files, and is held for your verdict (hold ${h.id}).${again}`,
    `What it says it is: ${h.what}`,
    `Guardrail files: ${h.guarded.join(", ")}. Its other files: ${h.others.length ? h.others.join(", ") : "none"}.`,
    `Read the diff with read_guardrail_holds. ${VERDICT_RULES}`,
  ].join("\n\n");
}

/**
 * Hand the Security lead a hold to judge: into its live session where one
 * is, else by waking it, unattended — but never into the session that wrote
 * the change (AFK-2863). Where that is the live one, a fresh session
 * replaces it if it is idle (`replaceIfLive`, as the transcript review's
 * wake does); one mid-turn, or holding a finding it took, refuses, and the
 * sweep's next tick tries again.
 */
async function tellSecurityLead(h: GuardrailHold, label: string, task: string, stamp: (at: string) => Promise<unknown>, unstamp: () => Promise<unknown>): Promise<boolean> {
  // The event carries the stamp's time, so the lost-tells sweep puts the
  // hold back where its session came up and never heard it (AFK-5993).
  const at = new Date().toISOString();
  const event = withStamp("guardrail_task", { hold: h.id, label }, { kind: "guardrail", hold: h.id, at });
  // Stamped once it is told or a wake went out (AFK-2018), the run after a
  // hold for a finishing Security lead included, never on the hold itself:
  // a held run that comes to nothing leaves it unstamped for the sweep, and
  // so does a wake whose session never comes up (AFK-2569).
  let stamped = false;
  let writerLive = false;
  await roleWakes.tell(
    { roleOf: { productId: h.productId, job: "security_lead" } },
    async (live) => {
      if (live && h.sessionId && live.id === h.sessionId) {
        writerLive = true;
        return null;
      }
      // Read again as it goes out, which can be after a turn's end: a hold
      // superseded or settled since has nothing left to judge (AFK-4732).
      if ((await (await db()).getGuardrailHold(h.id))?.outcome) return null;
      return { message: platformText(task), event };
    },
    {
      key: `guardrail_task:${h.id}:${label}`,
      ifAway: "wake",
      wake: { label, attended: false },
      settled: async (r) => {
        if ("told" in r || "woke" in r) stamped = !!(await stamp(at));
        else if ("refused" in r && r.refused === "start-failed") await unstamp();
      },
    },
  );
  if (writerLive) {
    const r = await roleWakes.wakeRole({ altitude: "product", id: h.productId }, "security_lead", {
      label,
      task: platformText(task),
      attended: false,
      replaceIfLive: true,
      event,
    });
    if (r.ok) {
      stamped = !!(await stamp(at));
      if (r.sessionId) roleWakes.ifWokenStartFails(r.sessionId, async () => void (await unstamp()));
    }
  }
  return stamped;
}

/**
 * Ask the Security lead for its verdict on a hold; stamped once a wake went
 * out, else the sweep tries again. Not while the role is off, which the
 * Inbox's item says, nor before its standard's first acceptance, which is
 * what such a hold waits on.
 */
export async function askForVerdict(hold: GuardrailHold): Promise<boolean> {
  const store = await db();
  const product = await store.getProduct(hold.productId);
  if (!product?.rolesOn.includes("security_lead")) return false;
  if (!(await standardOf(hold.productId))?.acceptedAt) return false;
  // A Do parked while the first draft waited now waits on the verdict (AFK-5356).
  if (!hold.verdict) await store.noteGuardrailWait(BY_PLATFORM, hold.id, null);
  return await tellSecurityLead(
    hold,
    `${JUDGE_LABEL} ${hold.ref}`,
    judgeTask(hold),
    (at) => store.markJudgeAsked(hold.id, at),
    () => store.unmarkJudgeAsked(hold.id),
  );
}

/** A verdict as `recommend_guardrail` takes it. */
export interface VerdictInput {
  verdict: GuardrailVerdict;
  /** The section of the Security standard it rests on. */
  rule: string;
  why: string;
  /** For `widen`: the trust todo carrying the amendment, by ref. */
  trust?: string;
}

/**
 * The Security lead's verdict on an open hold, final once given (AFK-2863).
 * Refused from the session that wrote the change, and before the standard's
 * first acceptance. A `widen` names a trust todo carrying a pending
 * amendment to the standard, which the change then waits on.
 */
export async function judgeGuardrail(productId: string, sessionId: string, holdId: string, v: VerdictInput): Promise<GuardrailHold> {
  const store = await db();
  const hold = await store.getGuardrailHold(holdId);
  if (!hold || hold.productId !== productId) throw new Error(`no held guardrail change ${holdId} on this product`);
  if (hold.outcome === "superseded") throw new Error(`that change was superseded before a verdict${hold.note ? ` (${hold.note})` : ""}, so there is nothing to judge: judge the open hold that replaced it, which read_guardrail_holds lists`);
  if (hold.outcome) throw new Error(`that change was already ${hold.outcome}`);
  if (hold.verdict === "widen") {
    const trust = hold.wideningTrustId ? await store.getTodo(hold.wideningTrustId) : null;
    throw new Error(
      `that change waits on the amendment to the Security standard ${trust ? `on ${trust.ref} ` : ""}that your widen named: no verdict is given on it until the user accepts it, when you are asked again; a Decline declines it. Redraft the amendment with draft_amendment where it needs changing`,
    );
  }
  if (hold.sessionId && hold.sessionId === sessionId) {
    throw new Error("this session wrote that change, so it can't judge it: a fresh session of the role does, and is woken for it");
  }
  const standard = await standardOf(productId);
  if (!standard?.acceptedAt) throw new Error("this product's Security standard has no accepted text yet, so no change is judged until the user accepts it");
  const rule = v.rule.trim();
  const why = v.why.trim();
  if (!rule) throw new Error("name the section of the Security standard your verdict rests on as `rule`, e.g. \"The fence › Routes\": every verdict is final and cites its rule");
  if (v.verdict === "widen") {
    if (!v.trust) throw new Error("a widen names the trust todo carrying your amendment as `trust`: file it first with file_trust, its body naming this change");
    const trust = await store.getTodo(v.trust);
    if (!trust || trust.productId !== productId || trust.hold !== "trust" || trust.state !== "open") throw new Error(`${v.trust} is not an open trust todo on this product`);
    if ((await store.pendingAmendmentFor(trust.id))?.document !== "security_lead") {
      throw new Error(`${trust.ref} carries no amendment to the Security standard waiting on the user: draft one on it with draft_amendment`);
    }
    const widened = await store.widenGuardrailHold(holdId, why, rule, trust.id);
    if (!widened) throw new Error("that change was settled while you judged it");
    await recordVerdict(widened, standard, trust);
    await store.noteGuardrailWait(bySession(sessionId), widened.id, { ref: trust.ref, title: trust.title });
    return widened;
  }
  if (v.trust) throw new Error("only a widen names a trust todo");
  const settled = await store.judgeGuardrailHold(holdId, v.verdict, why, rule);
  if (!settled) throw new Error("that change was settled while you judged it");
  await recordVerdict(settled, standard, null);
  await afterSettled(settled);
  return settled;
}

/** Audit's line for a verdict: the Security lead's, with its rule and the standard as last accepted. */
async function recordVerdict(h: GuardrailHold, standard: { id: string; acceptedAt: string | null }, trust: Todo | null): Promise<void> {
  const store = await db();
  const change = holdKind(h) === "landing" ? `${h.ref}'s guardrail change on ${h.repoName}` : h.what;
  await store.recordDecision({
    person: null,
    personName: ROLE_LABEL.security_lead,
    asRole: ROLE_LABEL.security_lead,
    asSource: `Security standard: ${h.rule ?? "no rule named"}`,
    kind: "approval",
    verdict: h.verdict === "approve" ? "approve" : h.verdict === "decline" ? "decline" : null,
    what:
      h.verdict === "approve"
        ? `Approved ${change}`
        : h.verdict === "decline"
          ? `Declined ${change}`
          : `Asked the user to widen the Security standard for ${change}${trust ? ` (${trust.ref})` : ""}`,
    on: h.ref,
    clientId: (await store.getProduct(h.productId))?.clientId ?? null,
    productId: h.productId,
    gate: gateKey(h.id),
    group: null,
    policyDocId: standard.id,
    policyAcceptedAt: standard.acceptedAt,
  });
}

export const gateKey = (holdId: string) => `guardrail:${holdId}`;

/* ---------------------------------------------------------------------------
 * A widening: the user's answer to the amendment a change waits on.
 * ------------------------------------------------------------------------- */

/**
 * Settle what the user's answer to a widening's amendment means for the
 * changes waiting on it: Accept puts each to the role again, under the
 * amended standard; Decline, or the trust todo closed with nothing
 * accepted, declines each and tells its Do. A sent-back amendment keeps
 * them waiting while the role redrafts. With a trust todo, only its
 * changes; the sweep calls it with none.
 */
export async function settleWidenings(trustTodoId?: string): Promise<void> {
  const store = await db();
  for (const h of await store.wideningGuardrailHolds()) {
    if (trustTodoId && h.wideningTrustId !== trustTodoId) continue;
    await settleWidening(h).catch((e) => log.warn("guardrails", `${h.ref}'s widening wasn't settled: ${(e as Error).message}`));
  }
}

async function settleWidening(h: GuardrailHold): Promise<void> {
  const store = await db();
  const trust = h.wideningTrustId ? await store.getTodo(h.wideningTrustId) : null;
  const answered = trust ? await store.answeredAmendmentFor(trust.id) : null;
  const since = h.judgedAt ?? h.askedAt;
  const answer = answered?.document === "security_lead" && answered.answeredAt && answered.answeredAt >= since ? answered : null;
  if (answer?.outcome === "accepted") {
    const widened = await store.markGuardrailWidened(h.id);
    if (!widened) return;
    await store.noteGuardrailWait(BY_PLATFORM, widened.id, null);
    await askForVerdict(widened).catch(() => false);
    return;
  }
  const closed = !trust || (trust.state !== "open" && !(await store.pendingAmendmentFor(trust.id)));
  if (answer?.outcome !== "rejected" && !closed) return;
  const note =
    answer?.outcome === "rejected"
      ? (answer.note ?? `the amendment ${trust?.ref ?? ""} was declined`).trim()
      : `${trust?.ref ?? "its trust todo"} closed with no amendment accepted`;
  const declined = await store.declineGuardrailWidening(h.id, answer?.outcome === "rejected" ? answer.answeredBy : null, note);
  if (declined) await afterSettled(declined);
}

/**
 * The changes waiting on each of these Security standard amendments, by
 * trust todo: what its Inbox item names. A widening's are the changes it
 * was filed for; a first draft's, every change on its product that no
 * verdict can reach before the standard is accepted (AFK-5356).
 */
export async function widenedChanges(amendments: { trustTodoId: string; productId: string; creates?: boolean }[]): Promise<Map<string, { ref: string; change: string }[]>> {
  const out = new Map<string, { ref: string; change: string }[]>();
  if (!amendments.length) return out;
  const store = await db();
  const widenings = amendments.filter((a) => !a.creates).map((a) => a.trustTodoId);
  const drafts = new Map(amendments.filter((a) => a.creates).map((a) => [a.productId, a.trustTodoId]));
  const waiting: [string, GuardrailHold][] = [];
  if (widenings.length) {
    for (const h of await store.wideningGuardrailHolds()) if (h.wideningTrustId && widenings.includes(h.wideningTrustId)) waiting.push([h.wideningTrustId, h]);
  }
  if (drafts.size) {
    for (const h of await store.openGuardrailHolds()) if (!h.verdict && drafts.has(h.productId)) waiting.push([drafts.get(h.productId)!, h]);
  }
  const todos = await store.todosByIds(waiting.flatMap(([, h]) => (h.todoId ? [h.todoId] : [])));
  for (const [trust, h] of waiting) {
    const list = out.get(trust) ?? [];
    list.push({ ref: h.ref, change: changeIn(h, h.todoId ? todos.get(h.todoId) : null) });
    out.set(trust, list);
  }
  return out;
}

/* ---------------------------------------------------------------------------
 * Settled: the change written or landed, and the Do told.
 * ------------------------------------------------------------------------- */

/** Write an approved allow-list change and tell the Do; each is retried by the sweep. */
async function afterSettled(h: GuardrailHold): Promise<void> {
  if (h.outcome === "approved") await writeApproved(h);
  // Stamped before the landing is read, so a landing that ends held after the read finds the stamp and takes it off.
  const store = await db();
  const claimed = await store.markHoldTold(h.id);
  if (await settledInQueue(h)) return;
  if (claimed) await store.markHoldUntold(h.id);
  await tellDo(h).catch((e) => log.warn("guardrails", `${h.ref} wasn't told: ${(e as Error).message}`));
}

/**
 * The lander's handler for a verdict on a landing still in flight, which it hands in as it loads (AFK-4588). On
 * globalThis, since the bundles that load the lander (instrumentation, the land routes) set it, and the amendments
 * route, which reaches this module without the lander, settles widenings through it (AFK-3100, Verification
 * standard 2.15).
 */
const inFlight = ((globalThis as unknown as { __afkVerdictInFlight?: { take: ((h: GuardrailHold) => Promise<boolean>) | null } }).__afkVerdictInFlight ??= { take: null });

export function onVerdictInFlight(take: (h: GuardrailHold) => Promise<boolean>): void {
  inFlight.take = take;
}

/**
 * A verdict that reached its landing while it is still in flight
 * (AFK-4588): the lander takes it from there, landing it at its turn or
 * ending it declined, and the Do, asleep on the landing, hears it from the
 * landing's end. Where no lander has loaded, the Do is told as before.
 */
async function settledInQueue(h: GuardrailHold): Promise<boolean> {
  const take = inFlight.take;
  // An allow-list change or a declaration has no landing.
  if (!h.landingId || !take) return false;
  return await take(h).catch((e) => {
    log.warn("guardrails", `${h.ref}'s queued landing didn't take its verdict: ${(e as Error).message}`);
    return false;
  });
}

/** Write an approved allow-list change or declaration; a landing's verdict writes nothing here. */
async function writeApproved(h: GuardrailHold): Promise<void> {
  const apply = { egress: applyEgress, platform: applyPlatform, landing: null }[holdKind(h)];
  if (!apply) return;
  const moved = await apply(h).catch((e) => `writing it failed: ${(e as Error).message}`);
  if (moved) log.warn("guardrails", `${h.what} was approved and not written: ${moved}`);
}

/** Whether an approved hold's change stands written, by its kind: a landing's is the lander's, so it reads written. */
const WRITTEN: Record<ReturnType<typeof holdKind>, (h: GuardrailHold) => Promise<boolean>> = {
  egress: (h) => egressWritten(h),
  platform: (h) => platformWritten(h),
  landing: async () => true,
};

/** Whether an approved declaration stands written, as it would be. */
async function platformWritten(h: GuardrailHold): Promise<boolean> {
  const c = h.platform!;
  const now = await (await db()).getDeclaredPlatform(c.at, c.name);
  return !!now && platformSpecText(now) === platformSpecText(c.spec);
}

/** Whether an approved allow-list change stands written: its entry as it would be, or gone for a removal. */
async function egressWritten(h: GuardrailHold): Promise<boolean> {
  const c = h.egress!;
  const now = await egressNow(c);
  return JSON.stringify(now ? specOf(now) : null) === JSON.stringify(c.entry);
}

/** Which of the three kinds a hold is: a declaration's (AFK-11816), an allow-list change's, or a landing's. */
function holdKind(h: { egress: unknown; platform?: unknown }): "platform" | "egress" | "landing" {
  if (h.platform) return "platform";
  return h.egress ? "egress" : "landing";
}

/** What the Do hears of a settled declaration: written, moved while it waited, or declined. */
function platformSettled(h: GuardrailHold, written: boolean, approved: string): string {
  const c = h.platform!;
  if (h.outcome !== "approved") return `${declinedWhy(h)}. That was: ${h.what}. Nothing was written, and this exact declaration won't be. Propose it again with what the decline asks for, or leave the act to a person's steps.`;
  if (!written) return `${approved}: ${h.what}, but the declaration moved or its name was taken while it waited, so nothing was written. list_click_op_platforms, and propose again.`;
  const reach = c.at.scope === "client" ? ` on every product of ${c.at.name}` : "";
  return `${approved}: ${h.what}. It is written: a click op may name ${c.name} from now on${reach}, while declared platforms are on.`;
}

function settledMessage(h: GuardrailHold, written = true): string {
  const approved = `The Security lead approved it under ${h.rule ? `the rule ${h.rule}` : "the rules"} of its Security standard`;
  if (holdKind(h) === "platform") return platformSettled(h, written, approved);
  if (h.egress) {
    if (h.outcome === "approved") {
      return written
        ? `${approved}: ${h.what}. It is written: ${h.egress.clientId ? "every product's sessions of the client, and the client's own," : "the product's sessions"} reach it as the gateway in their cell takes the change, within a minute.`
        : `${approved}: ${h.what}, but the entry moved while the change waited, so nothing was written. list_egress, and propose again.`;
    }
    return `${declinedWhy(h)}. That was: ${h.what}. Nothing was written, and this exact change won't be. Work without the host, read it through the research session, or propose a narrower entry.`;
  }
  if (h.outcome === "approved") {
    return `${approved}: ${h.ref}'s change to ${h.guarded.join(", ")} on ${h.repoName}. Call land again with the same branch (s/${h.ref}/${h.branch}): it goes through as long as those files' change is exactly what was approved.`;
  }
  return declinedNext(h);
}

/** Hand the Do its verdict: into its turn where it is live, by reviving it where it has parked. */
async function tellDo(h: GuardrailHold): Promise<boolean> {
  if (!h.todoId) return false;
  const store = await db();
  if (!(await store.markHoldTold(h.id))) return false;
  try {
    const written = h.outcome === "approved" ? await WRITTEN[holdKind(h)](h) : true;
    const told = await sessionTells.tellDoOnTodo(h.todoId, platformText(settledMessage(h, written)), {
      type: "guardrail_settled",
      payload: { hold: h.id, outcome: h.outcome, repo: h.repoName },
    });
    if (!told) await store.markHoldUntold(h.id);
    return told;
  } catch (e) {
    await store.markHoldUntold(h.id);
    throw e;
  }
}

/**
 * Whether a stamped ask went into a session that ended before its first
 * turn (AFK-4616), so nobody heard it: the newest `guardrail_task` naming
 * the hold, read from the start of the life it went into, since a session
 * already up when told has no `init` after the task and would read as
 * failed once it ended. Not while that session is live, nor where it failed
 * on an OpenBao outage, whose stamp the lost-tells sweep puts back once
 * OpenBao is back, a restart in between included (AFK-6122).
 *
 * The ask's event carries its stamp as `told` too (AFK-5993), which the
 * boot sweep's `putBackLostTells` (AFK-5305) and the lost-tells sweep put
 * back by the time it was marked asked; the lost-tells sweep covers a
 * session that came up and then ended unheard. This rule still covers an
 * ask stamped before its event carried one, the put-back a restart drops
 * with its process, and a stamp written before `tell` put back words told
 * into a starting session (AFK-4905).
 */
async function askWentNowhere(h: GuardrailHold): Promise<boolean> {
  const { newestGuardrailTask, lifeStartedBefore } = await import("../store/bound/sessions");
  const task = await newestGuardrailTask(h.id, h.widenedAt ?? h.askedAt);
  if (!task || liveSessions.get(task.sessionId)) return false;
  const started = await lifeStartedBefore(task.sessionId, task.seq);
  const missed = await firstTurnMissed(task.sessionId, started ? new Date(Date.parse(started) - 1).toISOString() : undefined);
  return !!missed && !isOpenBaoOutage(missed.why);
}

/**
 * The sweep (on the lander's tick): a verdict never asked for (the role
 * just switched on, its standard just accepted, its writer just idle), a
 * widening the user has answered, a Do never told. Each was stamped only
 * once it went out, so here it goes out again.
 */
export async function guardrailSweep(): Promise<void> {
  const store = await db();
  for (const h of await store.openGuardrailHolds()) {
    if (h.verdict) continue;
    if (h.judgeAskedAt && !(await askWentNowhere(h).catch(() => false))) continue;
    if (h.judgeAskedAt) await store.unmarkJudgeAsked(h.id);
    await askForVerdict(h).catch(() => false);
  }
  await settleWidenings();
  const recent = await store.recentlySettledGuardrailHolds(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString());
  for (const h of recent) {
    if (!h.toldAt) await tellDo(h).catch(() => false);
  }
  await tellUntoldClientLeads(recent);
}

/* ---------------------------------------------------------------------------
 * What people see: never a change's diff, and never a verdict of theirs.
 * ------------------------------------------------------------------------- */

/** A wait in whole hours: "1 hour", "3 hours". */
function hours(ms: number): string {
  const h = Math.floor(ms / 3_600_000);
  return h === 1 ? "1 hour" : `${h} hours`;
}

/**
 * The Inbox's guardrail items, addressed to the product's Admins:
 *
 * - **the Security lead is off**: a held change on a product whose role is
 *   off waits behind an item naming it, whose one press switches the role
 *   on. Nothing else can judge it, and no person answers it;
 * - **an alert**: a change with the role on and no verdict two hours after
 *   it was held, or after its widening was accepted, naming the todo, the
 *   wait and the Security lead. It leaves once a verdict is given. None
 *   while the standard was never accepted: the first draft's own item lists
 *   the changes waiting on it (AFK-5356).
 */
export async function guardrailItems(now = Date.now()): Promise<InboxItem[]> {
  const store = await db();
  const open = await store.openGuardrailHolds();
  if (!open.length) return [];
  const todos = await store.todosByIds(open.flatMap((h) => (h.todoId ? [h.todoId] : [])));
  const standards = new Map<string, { id: string; acceptedAt: string | null } | null>();
  const items: InboxItem[] = [];
  for (const h of open) {
    const product = await store.getProduct(h.productId);
    if (!product) continue;
    const change = changeIn(h, h.todoId ? todos.get(h.todoId) : null);
    const base = {
      ref: h.ref,
      product: { id: product.id, name: product.name },
      client: null,
      count: 1,
      due: null,
      unblocks: [],
      behind: 0,
      settled: null,
    };
    if (!product.rolesOn.includes("security_lead")) {
      items.push({
        ...base,
        key: gateKey(h.id),
        kind: "guardrail",
        title: change,
        from: { lead: "afk", trail: null },
        subject: "Security lead is off",
        snippet: `Nothing can judge this ${kindWords(h)} while ${product.name}'s Security lead is off`,
        at: h.askedAt,
        unread: true,
        guardrail: { id: h.id, productId: product.id, change },
      });
      continue;
    }
    if (h.verdict) continue;
    const since = Date.parse(h.widenedAt ?? h.askedAt);
    if (now - since < VERDICT_ALERT_MS) continue;
    if (!standards.has(product.id)) standards.set(product.id, await standardOf(product.id));
    if (!standards.get(product.id)?.acceptedAt) continue;
    const what = h.egress || h.platform ? `${h.ref}'s ${kindWords(h)}, ${h.what.charAt(0).toLowerCase()}${h.what.slice(1)}` : `${h.ref}'s landing, ${change}`;
    const waiting = hours(now - since);
    items.push({
      ...base,
      key: `alert:guardrail-${h.id}`,
      kind: "alert",
      title: `${h.ref}'s held change has had no verdict for ${waiting}`,
      from: { lead: "afk", trail: null },
      subject: "No guardrail verdict",
      snippet: `${product.name}'s Security lead has given no verdict on it`,
      at: new Date(since + VERDICT_ALERT_MS).toISOString(),
      unread: false,
      alert: {
        id: `guardrail-${h.id}`,
        body: [
          `${what}, is held for a verdict from ${product.name}'s Security lead, and has waited ${waiting}${h.widenedAt ? " since its widening was accepted" : ""}.`,
          `The Security lead has been asked for its verdict and hasn't given one. Open the Security lead's page to see whether its session is running, or switch the product's Hold guardrail changes off there.`,
          "Nobody can answer the change itself here: only the Security lead judges it. This leaves the Inbox once it does.",
        ],
      },
    });
  }
  return items;
}

/** What the Security lead's page shows of held changes (AFK-2863). */
export interface GuardrailPage {
  hold: boolean;
  /** The last few verdicts that settled a change, newest first. */
  recent: { id: string; ref: string; title: string; outcome: "approved" | "declined"; byRole: boolean; rule: string | null; at: string }[];
  /** Changes waiting on the user's answer to a widening, each with its amendment's trust todo. */
  widenings: { id: string; ref: string; title: string; trust: { ref: string; title: string } | null }[];
}

/** How many settled holds the Security lead's page lists. */
const RECENT = 5;

export async function guardrailPage(productId: string): Promise<GuardrailPage> {
  const store = await db();
  // Only what the card draws (AFK-3567): a product's holds, and their diffs, grow with every guarded landing.
  const [{ settled, widenings: widening }, hold] = await Promise.all([store.guardrailPageHolds(productId, RECENT), holdOn(productId)]);
  const todos = await store.todosByIds([...settled, ...widening].flatMap((h) => [h.todoId, h.wideningTrustId].filter((id): id is string => !!id)));
  const title = (h: PageHold) => changeIn(h, h.todoId ? todos.get(h.todoId) : null);
  return {
    hold,
    recent: settled.map((h) => ({
      id: h.id,
      ref: h.ref,
      title: title(h),
      outcome: h.outcome as "approved" | "declined",
      byRole: h.byRole,
      rule: h.rule,
      at: h.settledAt!,
    })),
    widenings: widening.map((h) => {
      const trust = h.wideningTrustId ? todos.get(h.wideningTrustId) : null;
      return { id: h.id, ref: h.ref, title: title(h), trust: trust ? { ref: trust.ref, title: trust.title } : null };
    }),
  };
}
