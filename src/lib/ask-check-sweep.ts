import type { ClockSpec } from "./clock";
import { listClientCredentials, listCredentials } from "./store/bound/credentials";
import { claimAskCheckWake, getProduct, getTodo, lastAskCheckWakeAt, listProducts, listOpenHolds, listSweptAsks } from "./store/bound/products";
import { closeAskByCheck } from "./store/bound/todo-writes";
import { type Credential } from "./domain/credentials";
import { ASK_CHECK_WAKE_LABEL, ASK_STEPS_WAKE_LABEL, NOT_INVITED_RECHECK_WAKE_LABEL } from "./domain/sessions";
import { type AskCheck, type CredentialProbe, type Todo, BY_PLATFORM } from "./domain/todos";
import { ASK_CHECK_WAKE_TASK, ASK_STEPS_WAKE_TASK, NOT_INVITED_RECHECK_WAKE_TASK } from "./wakes";
import { getSetting, setSetting } from "./store/bound/settings";
import { readCredentialValuesAsJob } from "./credential-files";
import { probeCredential, probeProviderName, type ProbeResult } from "./credential-probe";
import { opsHeard, tellOpsManager, type OpsSettled, type OpsTell } from "./ops-tell";
import { tick as readyTick } from "./ready-sweep";
import { log } from "./log";
import { pasteStep } from "./holds";
import { withStamp } from "./told-stamp";

/**
 * The ask-check sweep (AFK-525, the plan's Decided 9): an ask lifts itself
 * when its done-check passes, and nobody has to say it is done.
 *
 * Only the fixed checks run here — code the platform runs with no agent,
 * never a stored command — and the same code runs when an ask is closed
 * done (`ask-close.ts`, AFK-684). That is a credential on afk's own store:
 * a row on the product's or its client's Credentials card by its variable,
 * read through the store's credential lookup. A check that passes closes
 * the ask done with a dated line in its body, and the ready sweep is ticked
 * so the work it held starts at once rather than at the next 15 seconds.
 *
 * A Key Vault secret's existence was the other, run with the server's own
 * `az`. The hub holds no `az` and no client's Azure sign-in, and reaching a
 * client's vault from it would cross the client boundary, so afk no longer
 * offers one (AFK-4533) and the platform runs none: a stored one is skipped
 * quietly here, and closing its ask done says the check cannot run, so only
 * the user can close it anyway. A world that scripts `run` still runs one,
 * for the suite.
 *
 * A check that cannot run — a key afk cannot read back, a probe that fails
 * — leaves the ask open and says why in the log: the next tick tries again,
 * and the user may close it anyway from its pane. An ask whose check is a
 * line the ops manager reads (`at_assembly`) is the ops manager's: the sweep
 * wakes it at most once a day per product (`wakeForOpsChecks`, AFK-1906)
 * with `ASK_CHECK_WAKE_TASK`.
 *
 * Every five minutes: the user acts on an ask at the sitting or after it,
 * and the work it holds waits a sitting anyway, so minutes do not matter.
 */
export const ASK_CHECK_SWEEP_MS = 5 * 60 * 1000;

/**
 * What a fixed check found: passed, not yet, or could not be run (and why).
 * A probe the provider refused (AFK-920) is not yet, with the provider's
 * own reason, stripped of the key.
 */
export type CheckResult = { passed: boolean; refused?: string } | { error: string };

/** The checks the platform runs itself (AFK-684): the ones Done runs before it closes. */
export type FixedCheck = Exclude<AskCheck, { kind: "assembly" }>;

/** What a tick needs of the world beyond the store — the suite scripts it. */
export interface AskCheckWorld {
  /** A Key Vault check (AFK-4533): the suite's alone, since the platform reads no client's vault. */
  run?: (check: Extract<AskCheck, { kind: "key_vault_secret" }>) => Promise<CheckResult>;
  /** A credential check's probe (AFK-920): one call to the provider with the key. */
  probe?: (probe: CredentialProbe, value: string) => Promise<ProbeResult>;
  /** The work an ask held may start now. */
  lifted: () => void | Promise<void>;
}

/** Why a stored Key Vault check cannot run (AFK-4533), as closing its ask says it. */
export const KEY_VAULT_UNREAD = "afk reads no Key Vault: the hub holds no client's Azure sign-in, so check the secret yourself";

/**
 * The credential is on its Credentials card (AFK-684): a row by its
 * variable on the ask's product, or on that product's client, read through
 * the store's credential lookup — which AFK-643 turns into OpenBao
 * references, so this asks the store and never a file. Under a paste slot
 * for it, the row must reach the slot's jobs and todos (AFK-4005): another
 * job's row of the same variable is not the key the ask is for. On a todo
 * with no hold, the wait of a Do or of the work its next Do takes up, the
 * row must reach that Do (AFK-7275): job `do`, and this todo where the row
 * names todos, so a key the ops manager moves to it lifts the wait and one
 * still naming another todo does not. An ask's own check, and a hold's, stay
 * as they were. An ask's row must also have been written since the ask was
 * filed (AFK-3856): a key left from an earlier ask under the same variable,
 * such as a spent one-time code, is not the one this ask is for. A paste
 * and a key replaced on the card restamp `written_at`, so either closes it.
 * A Do's wait keeps no such time, and a reach move restamps nothing, so it
 * is not held to one. A retired row (AFK-11139) reaches no session, so it
 * meets neither a wait nor an ask (AFK-11740).
 */
export async function credentialOnCard(
  ask: Pick<Todo, "productId"> & Partial<Pick<Todo, "id" | "hold" | "askSteps" | "holdAction" | "createdAt">>,
  check: Extract<AskCheck, { kind: "credential" }>,
  world: Pick<AskCheckWorld, "probe"> = platformWorld,
): Promise<CheckResult> {
  const product = await getProduct(ask.productId);
  if (!product) return { error: "its product is gone" };
  const onCard = check.scope === "product" ? await listCredentials(ask.productId) : await listClientCredentials(product.clientId);
  const card = onCard.filter((c) => !c.retiredAt);
  const slot = ask.hold === "ask" ? pasteStep({ hold: ask.hold, askSteps: ask.askSteps ?? null, holdAction: ask.holdAction ?? null }) : null;
  const forSlot = slot && !slot.plain && slot.name === check.name && slot.scope === check.scope ? slot : null;
  const todoIds: string[] = [];
  for (const ref of forSlot?.todos ?? []) {
    const todo = await getTodo(ref);
    if (!todo) return { passed: false };
    todoIds.push(todo.id);
  }
  const waiting = !ask.hold && ask.id ? ask.id : null;
  const filed = ask.hold === "ask" && ask.createdAt ? Date.parse(ask.createdAt) : null;
  const row = card.find(
    (c) =>
      c.envVar === check.name &&
      (filed === null || Date.parse(c.writtenAt) >= filed) &&
      (!forSlot || (forSlot.jobs.every((job) => c.jobs.includes(job)) && todoIds.every((id) => c.todos.includes(id)))) &&
      (!waiting || (c.jobs.includes("do") && (c.todos.length === 0 || c.todos.includes(waiting)))),
  );
  if (!row) return { passed: false };
  if (!check.probe) return { passed: true };
  return await probeRow(row, check.probe, { productId: product.id, clientId: product.clientId }, world.probe ?? probeCredential);
}

/**
 * The probe (AFK-920): the key read as a session of one of its jobs would
 * read it, handed to the provider's fixed call, and nothing of it kept.
 * The provider refusing is not yet, with its reason; a probe that cannot
 * run, or a key afk cannot read back, is a check that cannot run.
 */
async function probeRow(
  row: Credential,
  probe: CredentialProbe,
  owner: { productId: string; clientId: string },
  run: NonNullable<AskCheckWorld["probe"]>,
): Promise<CheckResult> {
  let value: string;
  try {
    const values = await readCredentialValuesAsJob([row], { ...owner, job: row.jobs[0] });
    value = values[row.envVar];
  } catch (e) {
    return { error: `afk could not read ${row.envVar} back to try it (${(e instanceof Error ? e.message : String(e)).split("\n")[0]})` };
  }
  const found = await run(probe, value);
  if ("error" in found) return { error: found.error };
  if (found.accepted) return { passed: true };
  return { passed: false, refused: `${probeProviderName(probe)} refused ${row.envVar}: ${found.reason.replace(/\.$/, "")}.` };
}

/** Run an ask's fixed check: the vault through the world, a credential through the store. */
export async function runFixedCheck(
  ask: Pick<Todo, "productId">,
  check: FixedCheck,
  world: Pick<AskCheckWorld, "run" | "probe"> = platformWorld,
): Promise<CheckResult> {
  if (check.kind === "credential") return await credentialOnCard(ask, check, world);
  return world.run ? await world.run(check) : { error: KEY_VAULT_UNREAD };
}

/** What a check that did not pass found, for the pane's *Not there yet* (AFK-684). */
export function notYetLine(check: FixedCheck, refused?: string): string {
  if (refused) return `${refused} The key stays saved, so you needn't make a new one.`;
  if (check.kind === "credential") {
    return `${check.name} is not on ${check.scope === "client" ? "the client's" : "this product's"} Credentials card yet, so this stays open.`;
  }
  return `${check.vault} has no secret named ${check.secret}, so this stays open.`;
}

const platformWorld: AskCheckWorld = {
  probe: probeCredential,
  lifted: async () => await readyTick(),
};

function sayDay(at: Date): string {
  return at.toISOString().slice(0, 16).replace("T", " ");
}

/**
 * The line a passed check writes into the ask's body before closing it:
 * found by the sweep, or run when the ask was closed done or its key
 * saved on it (AFK-684).
 */
export function liftedLine(check: AskCheck, at: Date, on: "sweep" | "done" | "paste" = "sweep"): string {
  const by =
    on === "done"
      ? "Closed on Done after the platform's ask check"
      : on === "paste"
        ? "Closed when the key was saved on the ask, after the platform's ask check"
        : "Closed by the platform's ask check";
  if (check.kind === "key_vault_secret") {
    return `${by}, ${sayDay(at)} UTC: the secret ${check.secret} exists in Key Vault ${check.vault}.`;
  }
  if (check.kind === "credential") {
    const probed = check.probe ? `, and ${probeProviderName(check.probe)} accepted it` : "";
    return `${by}, ${sayDay(at)} UTC: ${check.name} is on the ${check.scope === "client" ? "client's" : "product's"} Credentials card${probed}.`;
  }
  return `${by}, ${sayDay(at)} UTC.`;
}

/**
 * The line Done writes on an ask whose steps took answers (AFK-10867): each
 * field as `NAME is value`, in the person's words and never a key, so the work
 * that needs the ask reads them there with `read_todo`.
 */
export function answeredLine(answers: string, at: Date): string {
  return `Closed on Done, ${sayDay(at)} UTC: ${answers}.`;
}

/** The line a close made anyway writes (AFK-684, Decided 17): the user's word, and why the check could not say. */
export function anywayLine(error: string, at: Date): string {
  return `Closed anyway by the user, ${sayDay(at)} UTC: the platform's ask check could not run (${error.replace(/\.$/, "")}).`;
}

/**
 * One tick: run each swept ask's check, close those that pass. Returns the
 * refs it closed — only those the close actually landed on: a check takes
 * up to a minute, and an ask closed by hand, handed back or given another
 * check meanwhile is left as it is (AFK-654).
 */
export async function sweepAsks(world: AskCheckWorld = platformWorld, now: Date = new Date()): Promise<string[]> {
  const closed: string[] = [];
  for (const ask of await listSweptAsks()) {
    const check = ask.holdCheck;
    if (check?.kind !== "key_vault_secret" && check?.kind !== "credential") continue;
    // A Key Vault check the platform can't run is skipped, not logged every tick (AFK-4533).
    if (check.kind === "key_vault_secret" && !world.run) continue;
    const result = await runFixedCheck(ask, check, world);
    if ("error" in result) {
      log.warn("ask-check", `${ask.ref} could not be checked (${result.error})`);
      continue;
    }
    if (!result.passed) continue;
    if (await closeAskByCheck(BY_PLATFORM, ask.id, liftedLine(check, now), check)) closed.push(ask.ref);
  }
  if (closed.length > 0) await world.lifted();
  return closed;
}

/** What the steps wake needs of the world — the suite scripts it: the ops manager's door. */
export interface StepsWakeWorld {
  tell: OpsTell;
}

const platformStepsWake: StepsWakeWorld = { tell: tellOpsManager };

const stepsWoken = globalThis as unknown as { __afkAskStepsWoken?: Set<string> };

/** Whether a product has an open ask whose steps are still owed. */
async function stepsOwed(productId: string): Promise<boolean> {
  return (await listOpenHolds(productId)).some((t) => t.hold === "ask" && t.askSteps === null);
}

/**
 * Asks filed before steps (AFK-684) read their one action as one step until
 * the ops manager rewrites them. Each tick tells the ops manager of every
 * live product that has one owing, once per boot, through its door
 * (AFK-4905): a live session is told, a finishing one at its turn end, and
 * with none the role is woken. The once-per-boot mark is set only once the
 * words are told or woken, and `say` reads what is owed when it runs; a
 * refusal is tried again next tick, and a rewrite it left undone waits for
 * the next boot or assembly rather than costing a session every five
 * minutes. Returns the products told or woken in the tick.
 */
export async function wakeForStepsOwed(world: StepsWakeWorld = platformStepsWake): Promise<string[]> {
  const woken = (stepsWoken.__afkAskStepsWoken ??= new Set());
  const out: string[] = [];
  for (const product of await listProducts()) {
    if (product.status !== "active" || !product.rolesOn.includes("ops_manager") || woken.has(product.id)) continue;
    if (!(await stepsOwed(product.id))) continue;
    await world.tell(
      product.id,
      { key: "ask-steps", label: ASK_STEPS_WAKE_LABEL },
      async () => (!woken.has(product.id) && (await stepsOwed(product.id)) ? { message: ASK_STEPS_WAKE_TASK, event: { type: "ask_steps_owed", payload: {} } } : null),
      async (r: OpsSettled) => {
        if ("refused" in r && r.refused === "start-failed") woken.delete(product.id);
        else if (opsHeard(r)) {
          woken.add(product.id);
          out.push(product.id);
        }
      },
    );
  }
  return out;
}

/**
 * The one-off recheck's settings (AFK-7278): the moment the first ask-check
 * tick of a release carrying the narrower No machine access wall ran,
 * written only where absent, and a mark per product once its ops manager
 * heard the wake.
 */
export const NOT_INVITED_RECHECK_KEY = "not_invited_recheck";
const recheckedKey = (productId: string) => `${NOT_INVITED_RECHECK_KEY}:${productId}`;

/** What the recheck wake needs of the world — the suite scripts it: the ops manager's door. */
export interface RecheckWakeWorld {
  tell: OpsTell;
}

const platformRecheckWake: RecheckWakeWorld = { tell: tellOpsManager };

/** Whether a product has an open No machine access ask filed before the cutoff. */
async function recheckOwed(productId: string, cutoff: string): Promise<boolean> {
  return (await listOpenHolds(productId)).some((t) => t.hold === "ask" && t.askWorking?.wall === "not_invited" && Date.parse(t.createdAt) < Date.parse(cutoff));
}

/**
 * The No machine access asks filed while the wall was judged per platform
 * are read again once against the API page for each act (AFK-7278). The
 * first tick after the boot carrying it stamps the cutoff; each live
 * product with an open such ask filed before it has its ops manager told
 * once through its door, as `wakeForStepsOwed` does, and the product's mark
 * is written once the words are heard. A start that failed, or any other
 * refusal, leaves no mark, so the next tick tries again. An ask filed after
 * the cutoff was filed under the new wall, so no later boot wakes anyone.
 * Returns the products told or woken in the tick.
 */
export async function wakeForNotInvitedRecheck(world: RecheckWakeWorld = platformRecheckWake, now: Date = new Date()): Promise<string[]> {
  await setSetting(NOT_INVITED_RECHECK_KEY, now.toISOString(), { ifAbsent: true });
  const cutoff = await getSetting(NOT_INVITED_RECHECK_KEY);
  if (!cutoff) return [];
  const out: string[] = [];
  for (const product of await listProducts()) {
    if (product.status !== "active" || !product.rolesOn.includes("ops_manager")) continue;
    if ((await getSetting(recheckedKey(product.id))) !== null) continue;
    if (!(await recheckOwed(product.id, cutoff))) continue;
    await world.tell(
      product.id,
      { key: "not-invited-recheck", label: NOT_INVITED_RECHECK_WAKE_LABEL },
      async () =>
        (await getSetting(recheckedKey(product.id))) === null && (await recheckOwed(product.id, cutoff))
          ? { message: NOT_INVITED_RECHECK_WAKE_TASK, event: { type: "not_invited_recheck", payload: {} } }
          : null,
      async (r: OpsSettled) => {
        if (!opsHeard(r)) return;
        if (await setSetting(recheckedKey(product.id), now.toISOString(), { ifAbsent: true })) out.push(product.id);
      },
    );
  }
  return out;
}

/**
 * How often the ops manager is woken for the checks it runs itself
 * (AFK-1906, the plan's Decided 8): at most once a day per product. A check
 * of this kind reads something a person does — a sign-up, an invitation
 * accepted — so a day is soon enough, and a wake costs a session.
 */
export const OPS_CHECK_WAKE_MS = 24 * 60 * 60 * 1000;

/** What the ops-check wake needs of the world — the suite scripts it: the ops manager's door. */
export interface OpsCheckWakeWorld {
  tell: OpsTell;
}

const platformOpsCheckWake: OpsCheckWakeWorld = { tell: tellOpsManager };

/** Whether a product has an open ask whose check the ops manager reads itself. */
async function opsChecksDue(productId: string): Promise<boolean> {
  return (await listOpenHolds(productId)).some((t) => t.hold === "ask" && t.holdCheck?.kind === "assembly");
}

/**
 * The checks the ops manager runs itself (AFK-525), on every product
 * (AFK-1906): an open ask whose check is a line it reads (`at_assembly`)
 * tells it `ASK_CHECK_WAKE_TASK` through its door (AFK-4905), at most once
 * every `OPS_CHECK_WAKE_MS`. They rode on a demo's assembly before, so a
 * product with no cadence never had them run. The stamp is the store's
 * (`last_ask_check_wake_at`), so a restart does not wake it again the same
 * day, and claimed before the words, so two ticks say them once; words
 * refused — the role off, the money tight — or a session that never comes
 * up put it back, and the next tick tries again; so does a restart that takes
 * the woken session before its first turn, from the stamp the words' event
 * carries (`told-stamp.ts`, AFK-5661). A run held for a turn end
 * keeps the claim until it says, and reads what is due then. Returns the
 * products told or woken in the tick.
 */
export async function wakeForOpsChecks(
  world: OpsCheckWakeWorld = platformOpsCheckWake,
  now: Date = new Date(),
): Promise<string[]> {
  const out: string[] = [];
  for (const product of await listProducts()) {
    if (product.status !== "active" || !product.rolesOn.includes("ops_manager")) continue;
    const prev = await lastAskCheckWakeAt(product.id);
    if (prev && now.getTime() - Date.parse(prev) < OPS_CHECK_WAKE_MS) continue;
    if (!(await opsChecksDue(product.id))) continue;
    const at = now.toISOString();
    if (!(await claimAskCheckWake(product.id, prev, at))) continue;
    let settled = false;
    const putBack = async () => void (await claimAskCheckWake(product.id, at, prev));
    try {
      await world.tell(
        product.id,
        // A scheduled check, so its wake waits while money is tight (AFK-1948).
        { key: "ask-checks", label: ASK_CHECK_WAKE_LABEL, waitsForMoney: true },
        async () =>
          (await opsChecksDue(product.id))
            ? { message: ASK_CHECK_WAKE_TASK, event: withStamp("ask_checks_due", {}, { kind: "ask-checks", at, prev }) }
            : null,
        async (r: OpsSettled) => {
          settled = true;
          if (opsHeard(r)) out.push(product.id);
          else await putBack();
        },
      );
    } catch (e) {
      // One product's throw puts its stamp back and leaves the rest of the tick to run (AFK-2920).
      if (!settled) await putBack();
      log.warn("ask-check", `could not wake ${product.name}'s ops manager for its ask checks (${e instanceof Error ? e.message : e})`);
    }
  }
  return out;
}

/** The sweep's clock: at once, then every five minutes. A tick's checks may outlast the interval: a probe may take a while. */
export const askCheckClock: ClockSpec = {
  name: "ask check sweep",
  everyMs: ASK_CHECK_SWEEP_MS,
  first: "now",
  tick: async () => {
    const refs = await sweepAsks();
    if (refs.length > 0) log.info("ask-check", `closed ${refs.join(", ")}`);
    const woken = await wakeForStepsOwed();
    if (woken.length > 0) log.info("ask-check", `woke ${woken.length} ops manager(s) to rewrite asks as steps`);
    const rechecking = await wakeForNotInvitedRecheck();
    if (rechecking.length > 0) log.info("ask-check", `woke ${rechecking.length} ops manager(s) to recheck their No machine access asks`);
    const checking = await wakeForOpsChecks();
    if (checking.length > 0) log.info("ask-check", `woke ${checking.length} ops manager(s) to run their own ask checks`);
  },
};
