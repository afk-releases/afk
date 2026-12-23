import type { HookCallbackMatcher, PostToolUseHookInput, PreToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";
import type { CodeSend } from "./click-op-run";
import { voteRefusal } from "./approvals";
import { clickOpGateKey, isClickOp, noRowFor } from "./click-op";
import { keepsRefusal, type ClickOpPlatform } from "./click-op-platforms";
import { clickOpPrompt, driverPlan, specShapeOf, type DriverPlan, type PlanWorld } from "./click-op-plan";
import { answerText, browserTool, isPress, pressLine } from "./click-op-press";
import {
  challengeHosts,
  checkGate,
  driverSight,
  forgetDriverSight,
  gate,
  hostOfUrl,
  isJudged,
  judgePress,
  pressJudgePrompt,
  pressOf,
  pressTarget,
  targetOf,
  type Gate,
  type Named,
  type PageSeen,
  type Press,
  PRESS_JUDGE_MODEL,
  PRESS_JUDGE_RUBRIC,
} from "./click-op-judge";
import type { JudgeAsk } from "./guardrails/research-check";
import { elementOfRef, PAGE_REF, readFrom, typeInto, type KeyTarget } from "./click-op-keys";
import { keyShapeRules, makeRules, PATTERNS, redactValue } from "./redaction";
import { ANSWER_RULES, MASK_OFF, MASK_ON, REDACT_ENV } from "./playwright-inline";
import { CLICK_OPS_OFF, clickOpsOn, DECLARED_OFF } from "./click-ops-switch";
import { approvalMoved, boundHash, planWorldFor, platformOf } from "./click-op-declared";
import type { Actor } from "./domain/jobs";
import type { Todo } from "./domain/todos";
import { CLICK_OP_LIVE_STATES, CLICK_OP_SIGN_INS_TAKEN, signInTaken, type ClickOp, type ClickOpPress, type ClickOpRun } from "./domain/click-ops";
import type { AskKeyPaste } from "./domain/credentials";
import { log } from "./log";
import { outsideRequest } from "./request-note";
import { outsideCount } from "./store/connection";
export { controlRefusal, screenRefusal } from "./click-op-screen";
import type { RunWorld } from "./click-op-run";
import { pressBoundMs } from "./press-bound";
import { shown, type PageCdp } from "./screens";
import {
  addClickOpPress,
  clickOpRunOfSession,
  getClickOpRun,
  listClickOpRuns,
  setClickOpPressStill,
  startClickOpRun,
  updateClickOpRun,
} from "./store/bound/click-op-runs";
import { getProduct, getTodo } from "./store/bound/products";
import { noBrowserYet, OLD_RUN_UNSTOPPED, olderAgentWhy, signInUnopenedWhy } from "./click-op-words";
import { DRIVER_AFK_END } from "./driver-idle";
import { needsRefusal } from "./click-op-approve";
import { driverOf, openSignIn, readAccount, readAccountInPage, signOut, signOutRun, type IdleWorld } from "./click-op-end";

/**
 * A click op's driver (AFK-10220, part 2 of the click ops plan, the
 * Security standard's *Click ops*): the session afk's server starts once a
 * person in the group the act needs approves a click op, which does the act
 * in a browser of its own and ends.
 *
 * - **Its start** is afk's alone: Approve, *Open the sign-in* or *Try
 *   again*, with Click ops on, for an approved click op on a platform afk
 *   keeps, whose hosts are no afk board's. Each start is a run of its own
 *   (`click_op_runs`), and the person who pressed is its approver.
 * - **Its guards** are fixed at spawn (`driverGuarded`), and read from its spec by its start and its spawn alike (`specShapeOf`): the refused
 *   browser tools, the press judge and the redaction. Until all three are in
 *   the spec a driver starts only for a copy's stand-in platform.
 * - **`await_sign_in`** holds its turn until the approver hands back the
 *   screen, or 15 minutes pass; then afk's code reads the account the page
 *   shows. The wrong account, or one afk can't read, stops it before any
 *   press.
 * - **Each press** is recorded by afk's server from the driver's own call:
 *   a line worded from the call (`click-op-press.ts`) and a still taken over
 *   the browser's CDP pipe, never while a sign-in is pending.
 * - **Its end:** `finish_click_op`, a Stop, the account, nobody signing
 *   in, or its session sitting idle after a turn with its run live
 *   (`endIdleDriver`). afk signs out over CDP before the session ends, and
 *   records whether it did; a finish closes the click op done where its
 *   check passes.
 */

/** How long `await_sign_in` waits for the approver to hand back the screen. */
export const SIGN_IN_WAIT_MS = 15 * 60_000;

/* ---------- the world a driver acts in ---------- */

/** What the driver's acts need beyond the store: its browser, its session and the clock, which the suite scripts. */
export interface DriverWorld extends IdleWorld {
  /** Start the driver's session, returning its id; throws on a start refused. */
  startSession: (todo: Todo, runId: string, prompt: string) => Promise<string>;
  /** End the driver's session at once. */
  endSession: (sessionId: string, by: Actor | null) => Promise<void>;
  /** End the driver's session once its turn is over: its closing line reaches its transcript. */
  endAfterTurn: (sessionId: string) => void;
  /** End the driver's session as afk's own act once its turn is over (AFK-11406): `mark` is its one `session_ended`. */
  endByAfk: (sessionId: string, mark: Record<string, unknown>) => Promise<void>;
  /** Interrupt the driver's turn at once, before afk signs out (a Stop). */
  interrupt: (sessionId: string) => Promise<void>;
  /** Keep a still as an asset on the click op, returning its id. */
  keepStill: (todoId: string, png: Buffer, name: string) => Promise<string>;
  /** Close the click op done through its check, as the driver's session. */
  closeDone: (todo: Todo, sessionId: string) => Promise<{ closed: true } | { closed: false; message: string }>;
  /** Wait for the approver to hand back the screen, or the deadline: true on a hand back. */
  handedBack: (sessionId: string, deadline: number, signal?: AbortSignal) => Promise<boolean>;
  /** afk's press judge for this driver, on its own account, its cost recorded as the session's; null where it has no account to run on. */
  judge: (sessionId: string, productId: string) => Promise<{ ask: JudgeAsk; onSpend: Parameters<JudgeAsk>[1] } | null>;
  /** Whether the cell that serves this product says its agent honours a closed gateway variant (AFK-10222). */
  cellCloses: (productId: string) => Promise<boolean>;
  /** Write a key a page showed into one of the click op's kept slots, through the paste slot's path (AFK-10225), recorded as the driving session's where it revives a retired row (AFK-11740); throws why where it can't. */
  keepKey: (todo: Todo, slot: AskKeyPaste, value: string, sessionId: string) => Promise<void>;
  /** A credential the click op uses, read as its product's Credentials card holds it; null where the card has none of that name (AFK-10225). */
  credentialValue: (todo: Todo, name: string) => Promise<string | null>;
  /** Set or clear the withhold mark on the driver's runner (AFK-10221): true once the runner has it as asked. */
  withhold: (sessionId: string, on: boolean) => Promise<boolean>;
}

async function realWorld(): Promise<DriverWorld> {
  const screens = await import("./screens");
  const { liveSessions } = await import("./live-sessions");
  return {
    cdp: (sessionId) => screens.pageCdp(sessionId),
    heldByPerson: (sessionId) => screens.hasControl(sessionId),
    startSession: async (todo, runId, prompt) => {
      const { sessionStarts } = await import("./session-starts");
      return await sessionStarts.startClickOpDriver(todo, runId, prompt);
    },
    endSession: async (sessionId, by) => {
      await liveSessions.get(sessionId)?.endByHand({ by });
    },
    endAfterTurn: (sessionId) => {
      liveSessions.get(sessionId)?.endAfterTurn();
    },
    endByAfk: async (sessionId, mark) => {
      const live = liveSessions.get(sessionId);
      if (!live) return;
      await live.record("session_ended", mark);
      live.endAfterTurn();
    },
    interrupt: async (sessionId) => {
      await liveSessions.get(sessionId)?.interrupt();
    },
    keepStill: async (todoId, png, name) => {
      const { ingestAsset } = await import("./asset-ingest");
      return (await ingestAsset({ todoId }, { name, mediaType: "image/png", bytes: png })).asset.id;
    },
    closeDone: async (todo, sessionId) => {
      const { closeDone, sayRefusal } = await import("./ask-close");
      const r = await closeDone(todo.id, { by: sessionId });
      return r.closed ? { closed: true } : { closed: false, message: sayRefusal(todo.ref, r) };
    },
    handedBack: (sessionId, deadline, signal) =>
      new Promise<boolean>((resolve) => {
        const stop = screens.onHandBack(sessionId, () => done(true));
        const timer = setTimeout(() => done(false), Math.max(0, deadline - Date.now()));
        const abort = () => done(false);
        signal?.addEventListener("abort", abort, { once: true });
        function done(back: boolean) {
          clearTimeout(timer);
          stop();
          signal?.removeEventListener("abort", abort);
          resolve(back);
        }
      }),
    judge: async (sessionId, productId) => {
      const { ownCallAccount } = await import("./session-pick");
      const account = await ownCallAccount(sessionId);
      if (!account) return null;
      const { judgeOn } = await import("./guardrails/research-check");
      const { recordResearchSpend } = await import("./store/bound/spend");
      return {
        ask: judgeOn(account, PRESS_JUDGE_MODEL, PRESS_JUDGE_RUBRIC, "press-judge"),
        onSpend: (c) =>
          void recordResearchSpend({ sessionId, productId, accountId: account.id, label: "press judge", cumUsd: c.cumUsd, modelUsage: c.modelUsage, model: c.model }).catch((e) =>
            log.error("click-ops", `press judge spend for ${sessionId}: ${(e as Error).message}`),
          ),
      };
    },
    cellCloses: async (productId) => {
      const { cellOfProduct } = await import("./capacity");
      return (await cellOfProduct(productId))?.closesVariants === true;
    },
    keepKey: async (todo, slot, value, sessionId) => {
      const { readPastedCredential } = await import("./credential-files");
      const { storeKey } = await import("./ask-paste");
      const product = await getProduct(todo.productId);
      if (!product) throw new Error(`${todo.ref}'s product is gone`);
      const read = readPastedCredential(value);
      if ("error" in read) throw new Error(read.error.replace("the file's contents", "the key"));
      await storeKey(product, slot, read.content, { by: { session: sessionId } });
    },
    credentialValue: async (todo, name) => {
      const { credentialForClickOp } = await import("./store/bound/credentials");
      const { readCredentialValuesAsJob } = await import("./credential-files");
      const product = await getProduct(todo.productId);
      if (!product) return null;
      // The row a Do on the work this click op holds is handed (AFK-11002); one naming todos is read as a todo's copy.
      const row = await credentialForClickOp(product.id, name, await clickOpTodoIds(todo));
      if (!row) return null;
      return (await readCredentialValuesAsJob([row], { productId: product.id, clientId: product.clientId, job: row.jobs[0] }))[name] ?? null;
    },
    withhold: async (sessionId, on) => (await liveSessions.get(sessionId)?.withholdBrowser(on)) ?? false,
    now: () => new Date(),
  };
}

/** The todos a credential row may name to reach a click op (AFK-11002): its ask, and the open work that needs it. */
export async function clickOpTodoIds(ask: Pick<Todo, "id">): Promise<string[]> {
  const { needsForTodos } = await import("./store/bound/needs");
  const held = (await needsForTodos([ask.id])).get(ask.id)?.neededBy ?? [];
  return [ask.id, ...held.filter((w) => w.state === "open").map((w) => w.id)];
}

/* ---------- start ---------- */

export type DriverStart = { ok: true; run: ClickOpRun } | { ok: false; status: 403 | 404 | 409; error: string };

/** Why a click op on afk's own Settings starts no driver. */
export const SETTINGS_NO_DRIVER = "a click op on afk's own Settings starts no driver: Approve sends its one call from the approver's browser";

/**
 * How long a start press gives the cell to take the stop of the run before it
 * (AFK-12289): one deadline, taken as the press arrives, well inside the
 * door's 15 s cut, since all the press runs after it is store writes and
 * local git reads. Past it the press refuses with `OLD_RUN_UNSTOPPED`.
 */
export const START_STOP_MS = 6_000;

/** `START_STOP_MS`, read per call so a test shortens it with `AFK_START_STOP_MS`, never lengthens it. */
export const startStopMs = (): number => pressBoundMs("AFK_START_STOP_MS", START_STOP_MS);

/**
 * Start a device-code run (AFK-10223): a live run before it that no process
 * here watches was cut off by a restart, so it reads lost and its pod is
 * stopped first, never left beside a second. One that ended before with its
 * stop unsent has it sent again first, the same way (AFK-11329). The stop
 * is the cell's to take by `until`, the press's deadline (AFK-12289).
 */
async function startDeviceRun(todo: Todo & { clickOp: ClickOp }, approver: { id: string | null; name: string }, opts: { run?: RunWorld; plan?: PlanWorld }, until: number): Promise<DriverStart> {
  const { startRun } = await import("./click-op-run");
  const { cutOff, endUnwatched, stopUnsent } = await import("./click-op-run-ends");
  const prior = (await listClickOpRuns(todo.id, 1))[0];
  // Where its pod's stop couldn't be sent, no second pod starts beside it.
  const stopped = !prior ? true : cutOff(prior) ? await endUnwatched(todo, prior, opts.run, { until }) : await stopUnsent(todo, prior, opts.run, until);
  if (!stopped) return { ok: false, status: 409, error: OLD_RUN_UNSTOPPED };
  const run = await startClickOpRun(todo.id, approver);
  if (!run) return { ok: false, status: 409, error: `afk's browser is already on ${todo.ref}` };
  return { ok: true, run: await startRun(todo, run, { ...(opts.run ? { world: opts.run } : {}), ...(opts.plan ? { plan: opts.plan } : {}) }) };
}

/**
 * Why a click op starts nothing whatever its state: a write on afk's own
 * Settings is the approver's own press, sent from their browser, so no driver
 * acts on afk's boards (AFK-10224); and Approve takes the sign-ins the ops
 * manager's brief offers, and no other (AFK-11239).
 */
function noStartWhy(clickOp: ClickOp): string | null {
  if (clickOp.settings) return SETTINGS_NO_DRIVER;
  return signInTaken(clickOp.signIn.kind) ? null : `afk starts no click op signed in by ${clickOp.signIn.kind} yet: only by ${CLICK_OP_SIGN_INS_TAKEN.join(" or ")}`;
}

/** The approved, open click op a start is pressed on, or why none may start: Click ops on, no Settings write, the presser in its group. */
async function startable(ref: string, person: Actor | null, checkGroup: boolean): Promise<(Todo & { clickOp: ClickOp }) | Extract<DriverStart, { ok: false }>> {
  const todo = await getTodo(ref);
  if (!todo) return { ok: false, status: 404, error: `no todo ${ref}` };
  if (!isClickOp(todo) || todo.state !== "open") return { ok: false, status: 409, error: `${todo.ref} is not an open click op` };
  const held = await heldWhy(todo as Todo & { clickOp: ClickOp });
  if (held) return { ok: false, status: 409, error: held };
  const refused = checkGroup ? await groupRefusal(todo as Todo & { clickOp: ClickOp }, person) : null;
  if (refused) return { ok: false, status: 403, error: refused };
  return todo as Todo & { clickOp: ClickOp };
}

/**
 * Why an open click op starts nothing whoever presses: no driver for it, a
 * switch off, no approval yet, or a need not done (AFK-14767), which holds
 * an approval written before the need, or before this check, too.
 */
async function heldWhy(todo: Todo & { clickOp: ClickOp }): Promise<string | null> {
  const off = noStartWhy(todo.clickOp) ?? (await switchRefusal(todo));
  if (off) return off;
  if (!todo.clickOp.approved) return `${todo.ref} isn't approved yet`;
  return await needsRefusal(todo);
}

/** Why a switch refuses a start: Click ops off, or declared platforms off for a declared platform's click op (AFK-11816). */
async function switchRefusal(todo: Todo & { clickOp: ClickOp }): Promise<string | null> {
  if (!(await clickOpsOn())) return CLICK_OPS_OFF;
  const world = await planWorldFor(todo.productId);
  return platformOf(todo.clickOp, world)?.declared && !world.declaredOn ? DECLARED_OFF : null;
}

/**
 * Where a run's driver goes, given the spec it starts with, or why none
 * starts: its plan refused, its platform, declared (AFK-11816) or built-in
 * (AFK-12280), changed since Approve, since the approver approved where the
 * driver went then, or a key kept on a declared platform that names no shape
 * of its keys (AFK-11820).
 */
async function plannedFor(todo: Todo & { clickOp: ClickOp }, runId: string, given: PlanWorld | undefined): Promise<DriverPlan | { refused: string }> {
  const { driverGuarded } = await import("./session-specs");
  const plan = driverPlan(todo.clickOp, specShapeOf(await driverGuarded(runId), REDACT_ENV), given ?? (await planWorldFor(todo.productId)));
  if ("refused" in plan) return plan;
  const moved = approvalMoved(todo.clickOp, plan.platform) ?? keepsRefusal(plan.platform, todo.clickOp.keeps);
  return moved ? { refused: moved } : plan;
}

/**
 * Start a driver for an approved click op (Approve, *Open the sign-in*, *Try
 * again*): Click ops on, the click op approved and open, no run of it live,
 * the presser in its group, and a plan. A plan refused is recorded as a
 * refused run, so the pane says why nothing started.
 */
export async function startDriver(ref: string, person: Actor | null, opts: { world?: DriverWorld; run?: RunWorld; plan?: PlanWorld; checkGroup?: boolean } = {}): Promise<DriverStart> {
  // One deadline, taken as the press arrives, holds the reads below and the earlier run's stop inside the door's cut.
  const until = Date.now() + startStopMs();
  const todo = await startable(ref, person, opts.checkGroup !== false);
  if ("ok" in todo) return todo;
  const approver = person ? { id: person.id, name: person.name } : { id: todo.clickOp.approved!.by.id, name: todo.clickOp.approved!.by.name };
  // A device code signs a run in, in a pod of its own, rather than a person on afk's browser (AFK-10223).
  if (todo.clickOp.signIn.kind === "device_code") return await startDeviceRun(todo as Todo & { clickOp: ClickOp }, approver, opts, until);
  // A run whose session ended without saying so (its server stopped under it) reads lost, so it holds no start back.
  const prior = (await listClickOpRuns(todo.id, 1))[0];
  if (prior?.sessionId && CLICK_OP_LIVE_STATES.includes(prior.state)) {
    const { getSession } = await import("./store/bound/sessions");
    const { isLiveStatus } = await import("./domain/sessions");
    const held = await getSession(prior.sessionId);
    if (!held || !isLiveStatus(held.status)) await driverEnded(prior.sessionId);
  }
  const run = await startClickOpRun(todo.id, approver);
  if (!run) return { ok: false, status: 409, error: `afk's browser is already on ${todo.ref}` };
  const plan = await plannedFor(todo as Todo & { clickOp: ClickOp }, run.id, opts.plan);
  if ("refused" in plan) {
    const refused = await updateClickOpRun(run.id, { state: "refused", why: plan.refused, ended: true });
    log.warn("click-ops", `${todo.ref}'s driver was refused: ${plan.refused}`);
    return { ok: true, run: refused ?? run };
  }
  const world = opts.world ?? (await realWorld());
  // A cell agent from before the closed variant would lay the base list under a real platform's hosts (AFK-10222).
  if (!plan.platform.standIn && !(await world.cellCloses(todo.productId))) {
    const why = olderAgentWhy(plan.platform.name);
    const refused = await updateClickOpRun(run.id, { state: "refused", why, ended: true });
    log.warn("click-ops", `${todo.ref}'s driver was refused: ${why}`);
    return { ok: true, run: refused ?? run };
  }
  try {
    await world.startSession(todo, run.id, clickOpPrompt(todo as Todo & { clickOp: ClickOp }, plan, approver.name));
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    await updateClickOpRun(run.id, { state: "refused", why: `afk's browser didn't start: ${why}`, ended: true });
    return { ok: true, run: (await getClickOpRun(run.id)) ?? run };
  }
  return { ok: true, run: (await getClickOpRun(run.id)) ?? run };
}

/** Why this person may not press for this click op, or null where they are in its group, as Approve's own gate says. */
export async function groupRefusal(todo: Todo & { clickOp: ClickOp }, person: Actor | null): Promise<string | null> {
  const bound = boundHash(todo.clickOp, platformOf(todo.clickOp, await planWorldFor(todo.productId)));
  return await voteRefusal(
    {
      key: clickOpGateKey({ id: todo.id, clickOp: { hash: bound } }),
      group: todo.clickOp.approvers,
      scope: { kind: "product", id: todo.productId },
      what: `the click op on ${todo.ref}`,
      on: todo.ref,
    },
    person,
  );
}

/** Whether a session is a click op's driver. */
export async function isDriverSession(sessionId: string): Promise<boolean> {
  return (await clickOpRunOfSession(sessionId)) !== null;
}

/** Who ends a driver's session at `endRun`: a person's Stop, by them, or afk, writing `mark` as its one `session_ended` (AFK-11406). */
type Ender = { by: Actor | null } | { mark: Record<string, unknown> };

/** afk's own end of a driver, at its turn's end, as `DRIVER_AFK_END` reads. */
const AFK: Ender = { mark: DRIVER_AFK_END };

/**
 * End a run as `patch` says: sign out first, over the browser still up,
 * record it and whether the sign-out held (`signOutRun`), then end the
 * session. Only from a live state, so a Stop and a finish never both end one.
 */
async function endRun(
  sessionId: string,
  run: ClickOpRun,
  platform: ClickOpPlatform,
  patch: Parameters<typeof updateClickOpRun>[1],
  world: DriverWorld,
  ender: Ender,
  from: readonly ClickOpRun["state"][] = CLICK_OP_LIVE_STATES,
): Promise<ClickOpRun | null> {
  const ended = await signOutRun(await world.cdp(sessionId).catch(() => null), run, platform, patch, from);
  const end = "mark" in ender ? world.endByAfk(sessionId, ender.mark) : world.endSession(sessionId, ender.by);
  await end.catch((e) => log.error("click-ops", `couldn't end driver ${sessionId}`, e));
  return ended;
}

/* ---------- await_sign_in ---------- */

/**
 * `await_sign_in` (criterion 9): hold the driver's turn until the approver
 * hands back the screen, or 15 minutes pass. Then afk's code reads the
 * account; the approved one goes on, anything else stops it, signed out.
 * Called again on a platform's own re-check, it waits and reads again.
 * The run's first sign-in reads the account by opening its page; every
 * hand-back after it reads from inside the page the person left, which
 * stays where it is (AFK-14884). Where a check mid-act can't be read so,
 * the run goes on as the account its first sign-in found, saying why.
 */
export async function awaitSignIn(sessionId: string, opts: { world?: DriverWorld; signal?: AbortSignal; waitMs?: number } = {}): Promise<string> {
  const world = opts.world ?? (await realWorld());
  const of = await driverOf(sessionId);
  if (!of) throw new Error("await_sign_in is a click op driver's alone");
  const { run, todo, plan } = of;
  const first = run.state === "starting";
  // A run's first sign-in opens the platform's own page (AFK-12824); a check mid-act stays on the page it met.
  if (first) {
    const unopened = await openSignInPage(sessionId, run, plan.platform, world);
    if (unopened) return unopened;
  }
  const until = new Date(world.now().getTime() + (opts.waitMs ?? SIGN_IN_WAIT_MS));
  // The mark first, so no browser answer the driver gets from here on shows the sign-in (criterion 6).
  if (!(await world.withhold(sessionId, true))) {
    await endRun(sessionId, run, plan.platform, { state: "refused", why: WITHHOLD_REFUSED }, world, AFK);
    return "afk couldn't hold back this browser's answers for the sign-in, so it stopped this run. Stop now.";
  }
  const waiting = await updateClickOpRun(run.id, { state: "signing_in", signInUntil: until.toISOString() }, ["starting", "doing"]);
  if (!waiting) return "This run has ended: stop now.";
  // A check mid-act, handed back the same way, keeps its words (AFK-11816).
  const say = waitWords(waiting.check);
  // A Stop, or the session ending, while it waits ends the wait too.
  const stopWaiting = new AbortController();
  opts.signal?.addEventListener("abort", () => stopWaiting.abort(), { once: true });
  const watch = setInterval(() => {
    void getClickOpRun(run.id)
      .then((r) => {
        if (r?.state !== "signing_in") stopWaiting.abort();
      })
      .catch((e) => log.warn("click-ops", `couldn't read run ${run.id} while it waits for a sign-in: ${(e as Error).message}`));
  }, 1_000);
  let back: boolean;
  try {
    back = await world.handedBack(sessionId, until.getTime(), stopWaiting.signal);
  } finally {
    clearInterval(watch);
  }
  const now = await getClickOpRun(run.id);
  if (!now || now.state !== "signing_in") return "This run has ended: stop now.";
  if (!back) {
    await endRun(sessionId, now, plan.platform, { state: "away", why: say.away(until.toISOString()) }, world, AFK);
    return say.awayNext;
  }
  const { found, by, reason } = await accountOnHandBack(sessionId, { now, first }, plan.platform, world);
  const approved = todo.clickOp.account.trim().toLowerCase();
  if (!found || found.toLowerCase() !== approved) {
    await endRun(
      sessionId,
      now,
      plan.platform,
      { state: "stopped", stopped: "account", accountFound: found, why: found ? `Signed in as ${found}, not ${todo.clickOp.account}` : `afk couldn't read which account signed in on ${plan.platform.name}` },
      world,
      AFK,
    );
    return "The account signed in isn't the approved one, so afk signed out and stopped this run. Stop now.";
  }
  await updateClickOpRun(run.id, { state: "doing", accountFound: found, signInUntil: null, check: null }, ["signing_in"]);
  await addClickOpPress(run.id, { kind: say.kind, line: found, reason });
  // The account is the approved one: the driver's browser answers again, unless the approver has taken the screen once more.
  await syncWithhold(sessionId, world);
  return JSON.stringify({ signedInAs: found, next: say.next(found, by) });
}

/**
 * The account a hand-back finds (AFK-14884), how afk read it, and the
 * reason its line keeps where afk didn't: at the run's first sign-in by
 * opening the account page, and after it from inside the page the person
 * left. A check mid-act afk can't read from the page goes on as the account
 * the first sign-in found, and stops where there is none; a sign-in again
 * can't, and reads as no account.
 */
async function accountOnHandBack(
  sessionId: string,
  at: { now: ClickOpRun; first: boolean },
  platform: ClickOpPlatform,
  world: DriverWorld,
): Promise<{ found: string | null; by: ReadBy; reason: string | null }> {
  const by: ReadBy = at.first ? "opened" : "read";
  const cdp = await world.cdp(sessionId).catch(() => null);
  if (!cdp) return { found: null, by, reason: null };
  let read: { account: string | null } | { unread: string };
  try {
    read = at.first ? { account: await readAccount(cdp, platform) } : await readAccountInPage(cdp, platform);
  } finally {
    cdp.close();
  }
  if ("account" in read) return { found: read.account, by, reason: null };
  if (at.now.check) return { found: at.now.accountFound, by: "kept", reason: notReadAgain(read.unread) };
  log.warn("click-ops", `couldn't read the account on ${platform.name} from the page: ${read.unread}`);
  return { found: null, by, reason: null };
}

/** The runs whose driver was told its browser isn't open yet, so a second call with still none ends the run. */
const gt = globalThis as unknown as { __afkToldToOpen?: Set<string> };
const toldToOpen = (gt.__afkToldToOpen ??= new Set<string>());

/**
 * Open the platform's sign-in page in the driver's browser before a run's
 * first sign-in (AFK-12824): null once it shows there, otherwise what
 * `await_sign_in` answers. A driver's Chrome starts on its first browser
 * call, so one that calls `await_sign_in` first has none: it is told once to
 * open the page itself, and a second call with still none, or a page afk
 * can't open, ends the run refused, naming the platform.
 */
async function openSignInPage(sessionId: string, run: ClickOpRun, platform: ClickOpPlatform, world: DriverWorld): Promise<string | null> {
  const cdp = await world.cdp(sessionId).catch(() => null);
  if (!cdp && !toldToOpen.has(run.id)) {
    toldToOpen.add(run.id);
    return noBrowserYet(platform.name, platform.signIn);
  }
  toldToOpen.delete(run.id);
  let opened = false;
  try {
    opened = cdp ? await openSignIn(cdp, platform) : false;
  } finally {
    cdp?.close();
  }
  if (opened) return null;
  await endRun(sessionId, run, platform, { state: "refused", why: signInUnopenedWhy(platform.name) }, world, AFK);
  return `afk couldn't open ${platform.name}'s sign-in page, so it stopped this run. Stop now.`;
}

/** Why a check's hand-back went on as the account the first sign-in found, as its line keeps it (AFK-14884). */
function notReadAgain(unread: string): string {
  return `afk didn't read the account again, since it couldn't without leaving the page: ${unread}`;
}

/**
 * How afk read the account on a hand-back: by opening its page at the run's
 * first sign-in, from inside the page after it, or not again, keeping the
 * first sign-in's (AFK-14884).
 */
type ReadBy = "opened" | "read" | "kept";

/** What a wait for the approver says, for a sign-in or for a check mid-act from `check`'s host (AFK-11816): its end unmet, the line it adds, and the driver's next step. */
function waitWords(check: string | null | undefined): { away: (until: string) => string; awayNext: string; kind: "signed_in" | "checked"; next: (found: string, by: ReadBy) => string } {
  if (check) {
    return {
      away: (until) => `Nobody passed the check from ${check} by ${until}`,
      awayNext: "Nobody passed the check within 15 minutes, so afk closed this browser. Stop now.",
      kind: "checked",
      next: (found, by) =>
        by === "kept"
          ? `The approver passed the check. afk couldn't read the account without leaving the page, so it goes on as ${found}, the account the sign-in found. The page is where the approver left it: go on with the steps from there.`
          : `The approver passed the check, and the account is still ${found}. The page is where the approver left it: go on with the steps from there.`,
    };
  }
  return {
    away: (until) => `Nobody signed in by ${until}`,
    awayNext: "Nobody signed in within 15 minutes, so afk closed this browser. Stop now.",
    kind: "signed_in",
    next: (found, by) =>
      by === "opened"
        ? `Signed in as ${found}. afk opened the account page to read it: go on with the steps from there.`
        : `Signed in as ${found}. The page is where the approver left it: go on with the steps from there.`,
  };
}

/* ---------- presses ---------- */

/**
 * A still of the page as it shows now, over CDP, with every password field
 * painted over while it is taken (decision 21): the same mask the runner's
 * proxy lays under a screenshot the driver asks for.
 */
export async function takeStill(cdp: PageCdp): Promise<Buffer | null> {
  await cdp.call("Runtime.evaluate", { expression: MASK_ON, returnByValue: true }).catch(() => undefined);
  try {
    const shot = await cdp.call<{ data?: string }>("Page.captureScreenshot", { format: "png" });
    return shot.data ? Buffer.from(shot.data, "base64") : null;
  } finally {
    await cdp.call("Runtime.evaluate", { expression: MASK_OFF, returnByValue: true }).catch(() => undefined);
  }
}

/** The verdicts afk's judge gave presses still under way, by the call's id, for the line each press gets once it returns. */
type Judged = { verdict: "allowed"; reason: string; page: Partial<PageSeen> };
const gj = globalThis as unknown as { __afkPressVerdicts?: Map<string, Judged> };
const judgedCalls = (gj.__afkPressVerdicts ??= new Map<string, Judged>());

/**
 * A browser call the driver made (criterion 11), as afk's server heard it
 * return: a press while the run does the act gets its line, from the call
 * itself, with the judge's verdict on it (AFK-10222), and a still taken
 * over CDP. Nothing while a sign-in is pending or the run isn't doing the
 * act, and no still while a person holds control of the screen, before the
 * capture or after it.
 */
export async function notePress(sessionId: string, toolName: string, input: Record<string, unknown>, response: unknown, world?: DriverWorld, toolUseId?: string): Promise<void> {
  const judged = toolUseId ? judgedCalls.get(toolUseId) : undefined;
  if (toolUseId) judgedCalls.delete(toolUseId);
  if (!isPress(toolName)) return;
  const run = await clickOpRunOfSession(sessionId);
  if (!run || run.state !== "doing") return;
  const line = pressLine(toolName, input, response);
  if (!line) return;
  const press = await addClickOpPress(run.id, {
    kind: "press",
    tool: toolName.replace(/^mcp__playwright__/, ""),
    line,
    ...(judged ? { verdict: judged.verdict, reason: judged.reason, pageUrl: judged.page.url ?? null, pageTitle: judged.page.title ?? null } : {}),
  });
  await stillAfter(sessionId, run, press, world ?? (await realWorld()));
}

/** A press's still, taken over CDP once it has run: none while a person holds control, or once the run has stopped doing the act. */
async function stillAfter(sessionId: string, run: ClickOpRun, press: ClickOpPress, w: DriverWorld): Promise<void> {
  if (w.heldByPerson(sessionId)) return;
  const cdp = await w.cdp(sessionId).catch(() => null);
  if (!cdp) return;
  try {
    // With other tabs open the page afk reaches may not be the press's, so no still (AFK-14767).
    if ((await tabsOpen(cdp)) !== 1) return log.info("click-ops", `no still after ${press.line}: the browser has other than one tab open`);
    const png = await takeStill(cdp);
    if (!png) return;
    // Read again: a Stop, a sign-in or a person taking control may have come while the still was taken.
    if (w.heldByPerson(sessionId) || (await getClickOpRun(run.id))?.state !== "doing") return;
    const asset = await w.keepStill(run.todoId, png, `still-${press.id.slice(0, 8)}.png`);
    await setClickOpPressStill(press.id, asset);
  } catch (e) {
    log.warn("click-ops", `no still after ${press.line}: ${(e as Error).message}`);
  } finally {
    cdp.close();
  }
}

/** Why a driver's browser call is refused before it runs, or null: a run that has ended runs nothing more. */
export async function pressRefusal(sessionId: string): Promise<string | null> {
  const run = await clickOpRunOfSession(sessionId);
  if (!run) return null;
  return CLICK_OP_LIVE_STATES.includes(run.state) ? null : "This click op's run has ended: stop now.";
}

/**
 * The page the driver's browser shows, as afk's code reads it over CDP, and
 * how many tabs it has open (`tabsOpen`); what its last answer said where
 * the browser can't be read, its tabs uncounted, or none where it has no
 * page yet: the driver's first call opens its browser (AFK-14767).
 */
async function pageNow(sessionId: string, world: DriverWorld): Promise<{ seen: Partial<PageSeen>; tabs: number | null }> {
  const said = driverSight(sessionId).page;
  const cdp = await world.cdp(sessionId).catch(() => null);
  if (!cdp) return { seen: said, tabs: 0 };
  try {
    const tabs = await tabsOpen(cdp);
    const r = await cdp.call<{ result?: { value?: unknown } }>("Runtime.evaluate", { expression: "({ url: location.href, title: document.title })", returnByValue: true }, 5_000);
    const v = r.result?.value as { url?: unknown; title?: unknown } | undefined;
    return { seen: typeof v?.url === "string" ? { url: v.url, title: typeof v.title === "string" ? v.title : "" } : said, tabs };
  } catch {
    return { seen: said, tabs: null };
  } finally {
    cdp.close();
  }
}

/* ---------- one tab (AFK-14767) ---------- */

/**
 * How many tabs the driver's browser has open, read live over CDP from the
 * page afk reaches and counted as Screens counts pages; null where it can't
 * be read. afk reaches Chrome's newest tab, and nothing over CDP says which
 * tab Playwright acts in, so afk judges, reads, types and takes a still only
 * while one tab is open: then the page it reads is the one the driver acts on.
 */
async function tabsOpen(cdp: PageCdp): Promise<number | null> {
  try {
    const r = await cdp.call<{ targetInfos?: { type?: string; url?: string }[] }>("Target.getTargets", {}, 5_000);
    const tabs = Array.isArray(r.targetInfos) ? r.targetInfos.filter(shown).length : 0;
    return tabs > 0 ? tabs : null;
  } catch {
    return null;
  }
}

/** What afk tells a driver whose browser has more than one tab open, or tabs afk couldn't count, `did` saying what afk did instead; null with one, or none yet. */
function tabsRefusal(tabs: number | null, did: string): string | null {
  if (tabs === 1 || tabs === 0) return null;
  if (tabs === null) return `afk couldn't count this browser's tabs just now, so it ${did}: try again.`;
  return `This browser has ${tabs} tabs open, and afk reads only one page, so it ${did} while more than one is open. Close every tab but the one the steps need with browser_tabs (action list, then close), then call again.`;
}

/** Why afk refuses `browser_tabs` `new` in a run, with or without a url: a second tab holds every press back. */
export const NEW_TAB_REFUSED = "afk's browser does a click op in one tab, so it opens no other: go on in the tab you have, with browser_navigate to the page the steps need.";

/**
 * The page as afk keeps it and its judge reads it: its URL and title through
 * afk's redaction rules, so a code or a token in a query string, such as an
 * OAuth callback's, reaches neither the store nor the judge's model
 * (AFK-10225, criterion 6), with the key shapes a declared platform names
 * among them (AFK-11820).
 */
export function redactedPage(page: Partial<PageSeen>, platform?: Pick<ClickOpPlatform, "name" | "keyShapes">): Partial<PageSeen> {
  const shapes = platform?.keyShapes ?? [];
  return redactValue(page, shapes.length ? makeRules([], [...PATTERNS, ...keyShapeRules(platform!.name, shapes)]) : ANSWER_RULES).value;
}

/** What afk's judge, or its code before the judge, said of a driver's call: run it, or refuse it with why. */
export type CallVerdict = { allow: true } | { allow: false; why: string };

/**
 * Judge a driver's browser call before it runs (criteria 1 and 9): a call
 * that changes nothing runs while the run is live; a press is named by
 * afk's code from the call and what the driver was shown, gated by afk's
 * code, then read by afk's judge against the click op as the store holds
 * it. A press it can't name is refused without stopping the run, so the
 * driver presses by a ref instead. A press refused while the run is live
 * stops it (criterion 2): its line names the press, the page and why, with
 * a still of the page, and afk signs out and ends the driver.
 */
export async function judgeCall(
  sessionId: string,
  toolName: string,
  input: Record<string, unknown>,
  toolUseId: string | undefined,
  world?: DriverWorld,
): Promise<CallVerdict> {
  const run = await clickOpRunOfSession(sessionId);
  if (!run) return { allow: true };
  const unjudged = unjudgedVerdict(run, toolName, input);
  if (unjudged) return unjudged;
  const of = await driverOf(sessionId);
  if (!of) return { allow: false, why: "afk can't read this click op's approval just now, so it refuses every press." };
  const sight = driverSight(sessionId);
  const press = pressOf(toolName, input, sight.refs);
  if ("refused" in press) return { allow: false, why: press.refused };
  const said = await judgeNamed(sessionId, run, { ...of, frames: frameRefs(input) }, press, world ?? (await realWorld()));
  if (said.allow && toolUseId) judgedCalls.set(toolUseId, { verdict: "allowed", reason: said.reason, page: said.page });
  return said.allow ? { allow: true } : { allow: false, why: said.why };
}

/** The verdict on a call afk judges no press of: a new tab refused (AFK-14767), and any other call that changes nothing run while the run is live; null for a call `isJudged` reads. */
function unjudgedVerdict(run: ClickOpRun, toolName: string, input: Record<string, unknown>): CallVerdict | null {
  const live = CLICK_OP_LIVE_STATES.includes(run.state);
  const ended: CallVerdict = { allow: false, why: "This click op's run has ended: stop now." };
  if (browserTool(toolName) === "browser_tabs" && input.action === "new") return live ? { allow: false, why: NEW_TAB_REFUSED } : ended;
  if (isJudged(toolName, input)) return null;
  return live ? { allow: true } : ended;
}

/**
 * A press afk's code has named, gated and judged as `judgeCall` says, the
 * page read now and redacted: allowed, with the reason and page its line
 * keeps, or refused, a live run stopped first. A check a person must pass
 * (AFK-11816), in a challenge host's frame or as the judge reads it, is
 * refused without stopping the run, and handed to the approver.
 */
async function judgeNamed(
  sessionId: string,
  run: ClickOpRun,
  of: { todo: Todo & { clickOp: ClickOp }; plan: DriverPlan; frames?: readonly string[] },
  press: Press,
  w: DriverWorld,
): Promise<{ allow: true; reason: string; page: Partial<PageSeen> } | { allow: false; why: string }> {
  const g = await gatedPress({ sessionId, run, of, press, w });
  if ("done" in g) return g.done;
  const { at, gated } = g;
  const said = await verdictOf(gated, at);
  if (said.allow) return { allow: true, reason: said.reason, page: at.page };
  if (said.check) return await handBackForCheck(at, said.check, said.reason);
  await stopForPress(sessionId, run, of.todo.ref, of.plan.platform, press, at.page, said.reason, w);
  return { allow: false, why: `afk's judge refused this press, so afk stopped this click op before it ran: ${said.reason} Stop now: nothing more is yours.` };
}

/**
 * A press read and gated by afk's code before any judge: the page read now,
 * the tabs counted (AFK-14767), then `gate`. `done` where that settles it:
 * other than one tab open on a live run, a press the gate allows, or any
 * press once the run has ended.
 */
async function gatedPress(base: Omit<PressAt, "seen" | "page">): Promise<{ done: { allow: true; reason: string; page: Partial<PageSeen> } | { allow: false; why: string } } | { at: PressAt; gated: Exclude<Gate, { verdict: "allow" }> }> {
  const { sessionId, run, of, press, w } = base;
  const live = CLICK_OP_LIVE_STATES.includes(run.state);
  const { seen, tabs } = await pageNow(sessionId, w);
  // afk's code reads the page as it is; the store and the judge read it redacted.
  const at: PressAt = { ...base, seen, page: redactedPage(seen, of.plan.platform) };
  const many = live ? tabsRefusal(tabs, "presses nothing") : null;
  if (many) return { done: await refuseForTabs(at, many) };
  const gated = checkGate(gate(run, of.plan.platform, of.plan.hosts, press, seen), await challengeOf(at));
  if (gated.verdict === "allow") return { done: { allow: true, reason: `afk allows ${gated.why}.`, page: at.page } };
  if (!live) return { done: { allow: false, why: gated.verdict === "refuse" ? `${gated.why}.` : "This click op's run has ended: stop now." } };
  return { at, gated };
}

/**
 * A press refused for the tabs open (AFK-14767): the run goes on, and a run
 * doing the act gets a line naming the press and why, with no page and no
 * still, since afk can't say which tab the press was in.
 */
async function refuseForTabs(at: PressAt, why: string): Promise<{ allow: false; why: string }> {
  if (at.run.state === "doing") await addClickOpPress(at.run.id, { kind: "press", tool: at.press.tool, line: pressTarget(at.press), verdict: "refused", reason: why });
  return { allow: false, why };
}

/** A press being judged: its driver and run, the click op and plan, the frame refs it names, and the page as afk read it and as it keeps it. */
interface PressAt {
  sessionId: string;
  run: ClickOpRun;
  of: { todo: Todo & { clickOp: ClickOp }; plan: DriverPlan; frames?: readonly string[] };
  press: Press;
  w: DriverWorld;
  seen: Partial<PageSeen>;
  page: Partial<PageSeen>;
}

/** A gated press's verdict: allowed, refused, or a check from a host that the approver passes. */
type PressVerdict = { allow: true; reason: string } | { allow: false; reason: string; check?: string };

/** What a press that `gate` didn't allow comes to: a check, a refusal, or the judge's verdict. */
async function verdictOf(gated: Exclude<Gate, { verdict: "allow" }>, at: PressAt): Promise<PressVerdict> {
  if (gated.verdict === "check") return { allow: false, check: gated.host, reason: `afk handed the screen over: ${gated.why}.` };
  if (gated.verdict === "refuse") return { allow: false, reason: `${gated.why}.` };
  return await askJudge(at);
}

/** afk's judge on a press, a `check` naming the page's host as the check's. */
async function askJudge(at: PressAt): Promise<PressVerdict> {
  const judge = await at.w.judge(at.sessionId, at.of.todo.productId);
  if (!judge) return { allow: false, reason: "afk's judge has no account to run on just now." };
  const steps = (at.of.todo.askSteps ?? []).map((st) => st.text);
  const said = await judgePress(pressJudgePrompt(at.of.todo.clickOp, steps, at.page, at.press), judge.ask, judge.onSpend);
  if ("check" in said && said.check) return { allow: false, check: hostOfUrl(at.seen.url) ?? at.of.plan.platform.name, reason: said.reason };
  return said.allow ? said : { allow: false, reason: said.reason };
}

/** The frame refs a call names (`f3e5`), each the target of a press inside a frame. */
function frameRefs(input: Record<string, unknown>): string[] {
  const fields = Array.isArray(input.fields) ? (input.fields as Record<string, unknown>[]).map((f) => f?.target) : [];
  return [input.target, input.startTarget, input.endTarget, ...fields].filter((t): t is string => typeof t === "string" && /^f\d+e\d+$/.test(t.trim())).map((t) => t.trim());
}

/** Every frame of the driver's page, by id, with the URL it shows. */
function framesOf(tree: unknown): { id: string; url: string }[] {
  const out: { id: string; url: string }[] = [];
  const walk = (node: { frame?: { id?: string; url?: string }; childFrames?: unknown[] } | undefined) => {
    if (!node) return;
    if (node.frame?.id) out.push({ id: node.frame.id, url: node.frame.url ?? "" });
    for (const c of node.childFrames ?? []) walk(c as typeof node);
  };
  walk((tree as { frameTree?: Parameters<typeof walk>[0] })?.frameTree);
  return out;
}

/** The challenge host a press is in, read once the run does the act: never before, when nothing but the sign-in goes. */
async function challengeOf(at: PressAt): Promise<string | null> {
  if (at.run.state !== "doing") return null;
  return await challengeFrame(at.sessionId, at.of.plan, at.of.frames ?? [], at.w);
}

/**
 * The challenge host a press inside a frame is on (AFK-11816, decision 20),
 * or null: where the platform declares a `challenge` host and the page holds
 * a frame served from one, afk's code reads which frame each named ref sits
 * in, through the iframe the snapshot put it under, from the frame tree over
 * CDP. A frame afk can't place while such a frame is on the page counts as
 * the challenge's, so a press afk can't read never passes one.
 */
async function challengeFrame(sessionId: string, plan: DriverPlan, refs: readonly string[], w: DriverWorld): Promise<string | null> {
  const hosts = challengeHosts(plan.platform);
  if (!hosts.length || !refs.length) return null;
  const cdp = await w.cdp(sessionId).catch(() => null);
  if (!cdp) return hosts[0];
  try {
    return await frameChallenge(cdp, sessionId, hosts, refs);
  } catch (e) {
    log.warn("click-ops", `couldn't read the frames of ${sessionId}'s page: ${(e as Error).message}`);
    return hosts[0];
  } finally {
    cdp.close();
  }
}

/** Which challenge host the frames named are in, read from the page's frame tree; null where the page shows none, or none of them is in one. */
async function frameChallenge(cdp: PageCdp, sessionId: string, hosts: readonly string[], refs: readonly string[]): Promise<string | null> {
  const frames = framesOf(await cdp.call("Page.getFrameTree"));
  const challenged = frames.map((f) => hostOfUrl(f.url)).find((h): h is string => !!h && hosts.includes(h));
  if (!challenged) return null;
  for (const ref of refs) {
    const host = (await frameHostOf(cdp, sessionId, ref, frames)) ?? challenged;
    if (hosts.includes(host)) return host;
  }
  return null;
}

/** The host serving the frame a ref is in, through the iframe the snapshot put it under; null where afk can't place it. */
async function frameHostOf(cdp: PageCdp, sessionId: string, ref: string, frames: readonly { id: string; url: string }[]): Promise<string | null> {
  const owner = driverSight(sessionId).frames.get(/^(f\d+)/.exec(ref)![1]);
  const object = owner && PAGE_REF.test(owner) ? await elementOfRef(cdp, owner) : null;
  if (!object) return null;
  try {
    const node = await cdp.call<{ node?: { frameId?: string } }>("DOM.describeNode", { objectId: object });
    return hostOfUrl(frames.find((f) => f.id === node.node?.frameId)?.url);
  } finally {
    await cdp.call("Runtime.releaseObject", { objectId: object }).catch(() => undefined);
  }
}

/**
 * A check a person must pass (AFK-11816, decision 20): afk refuses the
 * press without stopping the run, records a line of its own naming the
 * check's host, and marks the run waiting on it, so the driver's
 * `await_sign_in` hands the approver the screen under the check's band.
 */
async function handBackForCheck(at: PressAt, host: string, reason: string): Promise<{ allow: false; why: string }> {
  const marked = await updateClickOpRun(at.run.id, { check: host }, ["doing"]);
  if (marked && at.run.check !== host) {
    await addClickOpPress(at.run.id, { kind: "check", tool: at.press.tool, line: host, verdict: "refused", reason, pageUrl: at.page.url ?? null, pageTitle: at.page.title ?? null });
    log.info("click-ops", `${at.of.todo.ref}'s driver ${at.sessionId} met a check from ${host}, and afk hands the approver the screen`);
  }
  return {
    allow: false,
    why: `${at.of.plan.platform.name} shows a check from ${host} that a person passes, and afk presses nothing on it. Call await_sign_in now: it hands the approver the screen and waits until they hand it back. The page is then where the approver left it: go on with the steps from there.`,
  };
}

/** A refused press ends its run (criterion 2): its line with a still of the page, the run stopped, then afk signs out and ends the driver. */
async function stopForPress(sessionId: string, run: ClickOpRun, ref: string, platform: ClickOpPlatform, press: Press, page: Partial<PageSeen>, reason: string, world: DriverWorld): Promise<void> {
  const marked = await updateClickOpRun(run.id, { state: "stopped", stopped: "press", why: reason, ended: true });
  if (!marked) return;
  let still: string | null = null;
  if (!world.heldByPerson(sessionId)) {
    const cdp = await world.cdp(sessionId).catch(() => null);
    try {
      const png = cdp ? await takeStill(cdp) : null;
      if (png) still = await world.keepStill(run.todoId, png, `refused-${run.id.slice(0, 8)}.png`);
    } catch (e) {
      log.warn("click-ops", `no still of the refused press on ${run.id}: ${(e as Error).message}`);
    } finally {
      cdp?.close();
    }
  }
  await addClickOpPress(run.id, {
    kind: "press",
    tool: press.tool,
    line: pressTarget(press),
    assetId: still,
    verdict: "refused",
    reason,
    pageUrl: page.url ?? null,
    pageTitle: page.title ?? null,
  });
  log.info("click-ops", `${ref}'s driver ${sessionId} stopped on a refused press (${browserTool(press.tool)}): ${reason}`);
  // Once the hook has answered: the session's end waits on nothing of its own turn.
  setTimeout(() => void endRun(sessionId, marked, platform, {}, world, AFK, ["stopped"]).catch((e) => log.error("click-ops", `couldn't end driver ${sessionId}`, e)), 0);
}

/* ---------- keys from and into a page (AFK-10225) ---------- */

/** What a key tool's refusal tells the driver: afk did nothing with the page. */
const NOTHING_DONE = "afk read and typed nothing.";

/** A key tool's refusal while a person holds the driver's screen (AFK-11002), read again after every wait before the act. */
const heldRefusal = (tool: string) => `The approver holds this screen just now, so afk moves no key. ${NOTHING_DONE} Wait for them to hand it back, then call ${tool} again.`;

/**
 * The driver's page over CDP for a key tool's act, or why not: none to
 * reach, a person took the screen while afk waited, or other tabs are open
 * (AFK-14767), which `refused` records as a line on the run where it is given.
 */
async function pageFor(sessionId: string, w: DriverWorld, tool: string, refused?: { runId: string; line: string }): Promise<PageCdp | string> {
  const cdp = await w.cdp(sessionId).catch(() => null);
  if (!cdp) return `afk can't reach this browser just now: try again. ${NOTHING_DONE}`;
  if (w.heldByPerson(sessionId)) {
    cdp.close();
    return heldRefusal(tool);
  }
  const tabs = tabsRefusal(await tabsOpen(cdp), "moves no key");
  if (!tabs) return cdp;
  cdp.close();
  if (refused) await addClickOpPress(refused.runId, { kind: "press", tool, line: refused.line, verdict: "refused", reason: tabs });
  return `${tabs} ${NOTHING_DONE}`;
}

/**
 * The element a key tool names, for a run that may act on the page now:
 * signed in as the approved account and doing the act. By a ref afk saw the
 * driver shown, in the page's own frame, or by a role and accessible name,
 * as a press names its target. Why not, where it may not.
 */
async function keyTarget(
  sessionId: string,
  raw: string,
  tool: string,
  w: DriverWorld,
): Promise<{ run: ClickOpRun; todo: Todo & { clickOp: ClickOp }; plan: DriverPlan; named: Named; target: KeyTarget } | { refused: string }> {
  const of = await driverOf(sessionId);
  if (!of) throw new Error(`${tool} is a click op driver's alone`);
  if (of.run.state !== "doing" || of.run.accountFound === null) return { refused: `afk moves a key only once the approved account has signed in and this run is doing the act. ${NOTHING_DONE}` };
  // The element under a person's hands is theirs while they hold the screen (AFK-11002).
  if (w.heldByPerson(sessionId)) return { refused: heldRefusal(tool) };
  const t = raw.trim();
  if (/^f\d+e\d+$/.test(t)) return { refused: `afk moves a key only to or from an element of the page's own frame. ${NOTHING_DONE}` };
  const named = targetOf(t, driverSight(sessionId).refs);
  if ("refused" in named) return { refused: `${named.refused}. ${NOTHING_DONE}` };
  return { ...of, named, target: PAGE_REF.test(t) ? { ref: t } : { role: named.role, name: named.name } };
}

/** An element's name as a line says it: "Private key", else its role. */
const elementName = (n: Named) => (n.name ? n.name : `a ${n.role}`).slice(0, 120);

/**
 * `keep_from_page` (criteria 1, 2 and 5): afk's server reads the value of
 * the element the driver names, over CDP, marks it hidden, and writes it
 * into one of the click op's kept slots through the paste slot's path, so
 * the Credentials card lists it under the slot's name, jobs and todos. The
 * driver hears only that it was kept, and its length.
 */
export async function keepFromPage(sessionId: string, element: string, slotName: string, world?: DriverWorld): Promise<string> {
  const w = world ?? (await realWorld());
  const found = await keyTarget(sessionId, element, "keep_from_page", w);
  if ("refused" in found) return found.refused;
  const { run, todo, named, target } = found;
  const slot = todo.clickOp.keeps.find((k) => k.name === slotName);
  if (!slot) return `This click op keeps no ${slotName}: ${todo.clickOp.keeps.length ? `it keeps ${todo.clickOp.keeps.map((k) => k.name).join(", ")}` : "it keeps no key"}. ${NOTHING_DONE}`;
  const cdp = await pageFor(sessionId, w, "keep_from_page", { runId: run.id, line: `Keep ${slot.name} from ${elementName(named)}` });
  if (typeof cdp === "string") return cdp;
  let value: string | null;
  try {
    value = await readFrom(cdp, target);
  } finally {
    cdp.close();
  }
  if (value === null) return `afk found no one element that is ${element} on the page: take a snapshot, then name it by its ref. ${NOTHING_DONE}`;
  const key = value.trim();
  if (!key) return `${elementName(named)} shows nothing to keep, so afk kept nothing.`;
  try {
    await w.keepKey(todo, slot, key, sessionId);
  } catch (e) {
    // The write's own refusal names the slot and the card, never the value.
    return `afk read the key but couldn't keep it as ${slot.name}: ${(e as Error).message}`;
  }
  log.info("click-ops", `${todo.ref}'s driver ${sessionId} kept ${slot.name} from the page (${key.length} characters)`);
  const press = await addClickOpPress(run.id, { kind: "press", tool: "keep_from_page", line: `Kept ${slot.name} from ${elementName(named)}, hidden` });
  await stillAfter(sessionId, run, press, w);
  return JSON.stringify({ kept: slot.name, length: key.length, next: "The key is on the Credentials card and hidden on this page from now on: go on with the steps." });
}

/**
 * `fill_from_credential` (criteria 3 and 5): afk's server reads one of the
 * credentials the click op uses, as its product's Credentials card holds it,
 * and types it into the field the driver names, over CDP, the field marked
 * hidden before the first keystroke. The fill is named and judged as a press
 * first, so a credential goes only where the approved act takes it. The
 * driver hears only that it was filled.
 */
export async function fillFromCredential(sessionId: string, element: string, name: string, world?: DriverWorld): Promise<string> {
  const w = world ?? (await realWorld());
  const found = await keyTarget(sessionId, element, "fill_from_credential", w);
  if ("refused" in found) return found.refused;
  const { run, todo, plan, named, target } = found;
  if (!todo.clickOp.uses.includes(name)) return `This click op uses no ${name}: ${todo.clickOp.uses.length ? `it uses ${todo.clickOp.uses.join(", ")}` : "it uses no credential"}. ${NOTHING_DONE}`;
  const press: Press = { tool: "fill_from_credential", verb: `type the credential ${name} into`, targets: [named] };
  const said = await judgeNamed(sessionId, run, { todo, plan }, press, w);
  if (!said.allow) return said.why;
  // The judge's wait is long enough for a person to take the screen.
  if (w.heldByPerson(sessionId)) return heldRefusal("fill_from_credential");
  let value: string | null;
  try {
    value = await w.credentialValue(todo, name);
  } catch (e) {
    log.warn("click-ops", `${todo.ref}'s driver couldn't read ${name}: ${(e as Error).message}`);
    return `afk couldn't read ${name} from the Credentials card just now. ${NOTHING_DONE}`;
  }
  if (!value) return `${noRowFor(name)} ${NOTHING_DONE}`;
  const cdp = await pageFor(sessionId, w, "fill_from_credential");
  if (typeof cdp === "string") return cdp;
  let typed: Awaited<ReturnType<typeof typeInto>>;
  try {
    typed = await typeInto(cdp, target, value);
  } finally {
    cdp.close();
  }
  if ("refused" in typed) return `afk didn't fill ${elementName(named)}: ${typed.refused}.`;
  const line = await addClickOpPress(run.id, {
    kind: "press",
    tool: "fill_from_credential",
    line: `Typed ${name} in ${elementName(named)}, hidden`,
    verdict: "allowed",
    reason: said.reason,
    pageUrl: said.page.url ?? null,
    pageTitle: said.page.title ?? null,
  });
  await stillAfter(sessionId, run, line, w);
  return JSON.stringify({ filled: name, next: "The field holds the credential and is hidden on this page from now on: go on with the steps." });
}

/* ---------- finish ---------- */

/**
 * `finish_click_op` (criterion 15): the driver's closing line. afk signs out,
 * records it, and closes the click op done where its check passes; where it
 * doesn't, the click op stays open and the pane says why.
 */
export async function finishClickOp(sessionId: string, line: string, done: boolean, world?: DriverWorld): Promise<string> {
  const w = world ?? (await realWorld());
  const of = await driverOf(sessionId);
  if (!of) throw new Error("finish_click_op is a click op driver's alone");
  const { run, todo, plan } = of;
  if (run.state !== "doing") return run.state === "signing_in" || run.state === "starting" ? "The approver hasn't signed in yet: call await_sign_in first." : "This run has ended: stop now.";
  const cdp = await w.cdp(sessionId).catch(() => null);
  let out = false;
  try {
    out = await signOut(cdp, plan.platform);
  } finally {
    cdp?.close();
  }
  let state: ClickOpRun["state"] = "done";
  let why: string | undefined;
  if (!done) {
    state = "unchecked";
    why = "afk's browser couldn't do it";
  } else {
    const closed = await w.closeDone(todo, sessionId);
    if (!closed.closed) {
      state = "unchecked";
      why = closed.message;
    }
  }
  await updateClickOpRun(run.id, { state, result: line.trim().slice(0, 2000), signedOut: out, ended: true, ...(why ? { why } : {}) }, ["doing"]);
  w.endAfterTurn(sessionId);
  return state === "done" ? `${todo.ref} is done${out ? ", and afk signed out" : ""}. Nothing more is yours.` : `${todo.ref} stays open: ${why}. Nothing more is yours.`;
}

/* ---------- Stop ---------- */

/** The click op a Stop is pressed on and its live run, or why there is none to stop, or the presser may not. */
async function liveRunFor(ref: string, person: Actor | null, checkGroup: boolean): Promise<{ todo: Todo & { clickOp: ClickOp }; run: ClickOpRun } | Extract<DriverStart, { ok: false }>> {
  const todo = await getTodo(ref);
  if (!todo || !isClickOp(todo)) return { ok: false, status: 404, error: `no click op ${ref}` };
  const refused = checkGroup ? await groupRefusal(todo as Todo & { clickOp: ClickOp }, person) : null;
  if (refused) return { ok: false, status: 403, error: refused };
  const run = (await listClickOpRuns(todo.id, 1))[0];
  if (!run || !CLICK_OP_LIVE_STATES.includes(run.state)) return { ok: false, status: 409, error: `afk's browser isn't on ${todo.ref}` };
  return { todo: todo as Todo & { clickOp: ClickOp }, run };
}

/**
 * Stop (criterion 12): end the act at once. The run is marked stopped and
 * ended as the press arrives; behind the reply, the driver's turn is
 * interrupted, then afk signs out and ends it (AFK-12264), so a page that
 * hangs never holds the press. Nothing done before is undone. Anyone in the
 * click op's group may press it, whatever the switch.
 */
export async function stopDriver(ref: string, person: Actor | null, opts: { world?: DriverWorld; run?: RunWorld; checkGroup?: boolean } = {}): Promise<DriverStart> {
  const live = await liveRunFor(ref, person, opts.checkGroup !== false);
  if ("error" in live) return live;
  const { todo, run } = live;
  const name = person?.name ?? "you";
  if (todo.clickOp.signIn.kind === "device_code") {
    const { stopRun } = await import("./click-op-run-ends");
    return { ok: true, run: await stopRun(todo, run, { id: person?.id ?? null, name }, opts.run) };
  }
  const w = opts.world ?? (await realWorld());
  const plan = driverPlan(todo.clickOp, null, await planWorldFor(todo.productId));
  if (!run.sessionId || "refused" in plan) {
    const ended = await updateClickOpRun(run.id, { state: "stopped", stopped: "you", stoppedBy: { id: person?.id ?? null, name }, ended: true });
    return { ok: true, run: ended ?? run };
  }
  // Mark it stopped and ended before anything else, so a press under way records nothing more and the band has its time.
  const marked = await updateClickOpRun(run.id, { state: "stopped", stopped: "you", stoppedBy: { id: person?.id ?? null, name }, ended: true });
  if (!marked) return { ok: true, run: (await getClickOpRun(run.id)) ?? run };
  const sessionId = run.sessionId;
  outsideRequest(() =>
    outsideCount(
      () =>
        void w
          .interrupt(sessionId)
          .catch(() => undefined)
          .then(() => endRun(sessionId, marked, plan.platform, {}, w, { by: person }, ["stopped"]))
          .catch((e) => log.error("click-ops", `couldn't end driver ${sessionId} after its Stop`, e)),
    ),
  );
  return { ok: true, run: marked };
}

/**
 * The approver's pasted code for a code-back run (AFK-11666): a person's
 * press in the click op's group, on its live run, sent as `sendRunCode`
 * says, whatever the switch, as a Stop is.
 */
export async function sendCode(ref: string, person: Actor | null, code: string): Promise<DriverStart | CodeSend> {
  const live = await liveRunFor(ref, person, true);
  if ("error" in live) return live;
  if (live.todo.clickOp.signIn.kind !== "device_code") return { ok: false, status: 409, error: `${live.todo.ref} signs in on afk's browser, not by a code` };
  const { sendRunCode } = await import("./click-op-run");
  const sent = await sendRunCode({ todo: live.todo, run: live.run }, { id: person?.id ?? null }, code);
  return sent.ok ? { ok: true, run: sent.run } : sent;
}

/* ---------- its session's end ---------- */

/**
 * The driver's session ended (every ending lands here): a run still live
 * had its session end under it, so it reads lost. Its browser is gone, and
 * whether the platform's session went with it afk can't say.
 */
export async function driverEnded(sessionId: string): Promise<void> {
  forgetDriverSight(sessionId);
  const run = await clickOpRunOfSession(sessionId);
  if (!run || !CLICK_OP_LIVE_STATES.includes(run.state)) return;
  await updateClickOpRun(run.id, { state: "lost", why: "afk's browser ended before the run did", ended: true });
}

/** Why a run stops where its runner can't hold back the browser's answers for a sign-in. */
export const WITHHOLD_REFUSED = "afk couldn't hold back what the browser answers during your sign-in, so it stopped before you signed in";

/**
 * Hold the driver's browser answers back before a person takes its screen
 * (AFK-10221 criterion 6): the control route gives control only once this
 * says the runner has the mark on. True for a session that is no driver's.
 */
export async function withholdForControl(sessionId: string, world?: DriverWorld): Promise<boolean> {
  if (!(await clickOpRunOfSession(sessionId))) return true;
  const w = world ?? (await realWorld());
  return await w.withhold(sessionId, true);
}

/**
 * Set the driver's withhold mark as its run stands now: on while a person
 * holds the screen or the sign-in is pending, off once neither is so. A run
 * that has ended keeps it as it was: where the account check failed, it
 * stays on until the session goes.
 */
export async function syncWithhold(sessionId: string, world?: DriverWorld): Promise<void> {
  const run = await clickOpRunOfSession(sessionId);
  if (!run || !CLICK_OP_LIVE_STATES.includes(run.state)) return;
  const w = world ?? (await realWorld());
  const on = w.heldByPerson(sessionId) || run.state === "signing_in";
  if (!(await w.withhold(sessionId, on))) log.warn("click-ops", `driver ${sessionId}'s withhold mark wasn't ${on ? "set" : "cleared"}`);
}

/* ---------- its hooks ---------- */

/**
 * A driver's hooks (AFK-10220, AFK-10222), beside every session's: each
 * browser call is judged before it runs (`judgeCall`), and once it returns
 * afk keeps what the driver was shown, for the next press's target, and
 * records a press with its line, verdict and still. Kiro runs the same
 * table through `AcpHooks.gate` (decision 24).
 */
export function clickOpDriverHooks(sessionId: string): { PreToolUse: HookCallbackMatcher[]; PostToolUse: HookCallbackMatcher[] } {
  return {
    PreToolUse: [
      {
        matcher: "^mcp__playwright__",
        hooks: [
          async (input) => {
            const pre = input as PreToolUseHookInput;
            // A hook that throws or outlasts its timeout lets the call through, so the judge's own deadline comes first and refuses.
            let timer: ReturnType<typeof setTimeout> | undefined;
            const late = new Promise<CallVerdict>((resolve) => {
              timer = setTimeout(() => resolve({ allow: false, why: "afk's judge didn't answer in time, so it refused this press." }), PRESS_JUDGE_WAIT_MS);
            });
            const judged = judgeCall(sessionId, pre.tool_name, (pre.tool_input ?? {}) as Record<string, unknown>, pre.tool_use_id).catch((e): CallVerdict => {
              log.error("click-ops", `couldn't judge a press of ${sessionId}`, e);
              return { allow: false, why: "afk couldn't judge this press, so it refused it." };
            });
            const said = await Promise.race([judged, late]).finally(() => clearTimeout(timer));
            if (said.allow) return { continue: true };
            return { continue: true, hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: said.why } };
          },
        ],
        // A judge's one turn, with room for the model to answer.
        timeout: PRESS_HOOK_TIMEOUT_S,
      },
    ],
    PostToolUse: [
      {
        matcher: "^mcp__playwright__",
        hooks: [
          async (input) => {
            const done = input as PostToolUseHookInput;
            driverSight(sessionId).saw(answerText(done.tool_response));
            await notePress(sessionId, done.tool_name, (done.tool_input ?? {}) as Record<string, unknown>, done.tool_response, undefined, done.tool_use_id).catch((e) =>
              log.error("click-ops", `couldn't record a press of ${sessionId}`, e),
            );
            return { continue: true };
          },
        ],
      },
    ],
  };
}

/** How long a press waits on afk's judge before afk refuses it: a one-turn call's start and answer. */
export const PRESS_JUDGE_WAIT_MS = 150_000;

/** The hook's own timeout, in seconds, past the judge's wait: a hook that outlasts it would let the call through. */
export const PRESS_HOOK_TIMEOUT_S = PRESS_JUDGE_WAIT_MS / 1000 + 30;
