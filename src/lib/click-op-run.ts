import { laterReading, readRun, refusalWords, RUN_CODE, RUN_DEADLINE_S, runEntrypoint, scriptLines, scriptOutput, STAND_IN_CLI, type DeviceCodeProvider, type RunReading } from "./click-op-device";
import { scriptAt } from "./click-op-script";
import { nextReading, sameReading, terraformMarks, terraformRunAt, type TerraformMarks } from "./click-op-terraform";
import { runPlan, type PlanWorld, type RunPlan } from "./click-op-plan";
import type { ClickOpRunArgs, ClickOpRunCodeArgs, ClickOpRunResult } from "./cells/types";
import type { RouteNeed } from "./cells/gateway-applied";
import { SESSION_PLAN } from "./gateway/token";
import type { Todo } from "./domain/todos";
import type { ClickOp, ClickOpDeviceSignIn, ClickOpPlanReading, ClickOpRun, ClickOpRunScript, ClickOpTerraform } from "./domain/click-ops";
import type { ClickOpRunPatch } from "./store/click-op-runs";
import { codeBackAgentWhy, runWaitEndWhy, runWaitWhy } from "./click-op-words";
import { log } from "./log";
import { pressBoundMs } from "./press-bound";
import { outsideRequest } from "./request-note";
import { outsideCount } from "./store/connection";
import { getClickOpRun, updateClickOpRun } from "./store/bound/click-op-runs";
import { getProduct } from "./store/bound/products";

/**
 * A click op's run that signs itself in by device code (AFK-10223, part 6
 * of the click ops plan; the Security standard's *Click ops › A device-code
 * run*), afk's server's side of it. Approve, *Open the sign-in* or *Try
 * again* start one, as they start a driver (`startDriver`), and each is a
 * run of its own in `click_op_runs`.
 *
 * - **Its pod is the cell's** (`click-op-run`, `clickOpRunManifests` in the
 *   cell agent): in the cell that serves the click op's client, leaving only
 *   through the gateway by a token minted for the run, to the hosts its plan
 *   names (`clickOpVariantsOf`), for an hour at most.
 * - **The hub reads only the code and the link** from the run's output as
 *   the cell sends it, checks the link against its provider's verification
 *   pages (`readRun`), and keeps the code, the link, the account read and
 *   the exit status on the run. The sign-in's lines go nowhere: neither the
 *   store nor the log ever holds them. The script's own lines, which the
 *   entrypoint prefixes, are kept on the run as its output, the last 32 KiB
 *   of them, through afk's redaction rules first (AFK-10227, the Security
 *   standard's *Click ops*).
 * - **The run executes one script** of the click op's product, read here
 *   from its repo at a commit on that repo's main, which the pod mounts
 *   read-only.
 * - **Its end:** the script's exit 0 closes the click op done through its
 *   check, as a driver's finish does; any other exit leaves it open,
 *   `unchecked`. A code nobody entered ends it `away`; the wrong account
 *   `stopped` by the account, before the script; a platform refusing the
 *   sign-in, or a link afk won't show, `refused`, saying why.
 * - **Its pod waits for room** in the cell's checks namespace as a check's
 *   does (AFK-11330, the Verification standard's 2.29), through the same
 *   `withRoom`: still `starting`, its `why` saying so, for `runRoomMs` at
 *   most, and `lost` past that in words naming the cell's room.
 */

/**
 * How long a run's pod waits for room in its cell (AFK-11330). It protects
 * the approver, who waits at the click op's pane while it does: 15 minutes,
 * the window afk already asks them to wait there for the code once it shows
 * (`DEVICE_CODE_MS`), so a wait for room asks no more of them than the
 * sign-in does. Past it the run ends lost, and Try again asks again.
 * Settable, so a test needn't wait it out.
 */
export const runRoomMs = () => Number(process.env.AFK_CLICK_OP_ROOM_MS) || 15 * 60_000;

/** How long a shown code is good for, from when the run printed it: a provider's device code lives 15 minutes. */
const DEVICE_CODE_MS = 15 * 60_000;

/** What a run needs beyond the store: the cell, the gateway, the script's repo and the clock, which the suite scripts. */
export interface RunWorld {
  /** The cell serving the click op's client, with its name and whether its agent said it runs a code-back run (AFK-11666); null where it has none. */
  cellOf: (todo: Todo) => Promise<{ id: string; name: string; readsCodeBack?: boolean } | null>;
  /** Wait until the cell's gateway carries orders written since `since`, which hold the run's variant, and every certificate on `route`. */
  routed: (cellId: string, cellName: string, since: number, route: RouteNeed) => Promise<void>;
  /** A gateway token for the run, as the gateway logs it. */
  token: (o: { runId: string; clientId: string; productId: string; ttlS: number }) => string;
  /** Ask the cell for the run, its output so far coming to `onOutput`. */
  ask: (cellId: string, args: ClickOpRunArgs, timeoutMs: number, onOutput: (output: string) => void) => Promise<ClickOpRunResult>;
  /** Ask the cell to remove a run's pod, waiting `timeoutMs` at most for it to take the ask. */
  stop: (cellId: string, clientId: string, runId: string, timeoutMs: number) => Promise<void>;
  /** Hand the approver's pasted code to a code-back run's pod (AFK-11666): whether its cell wrote it there. */
  code: (cellId: string, args: ClickOpRunCodeArgs, timeoutMs: number) => Promise<boolean>;
  /** The script at a commit on its repo's main, or why not. */
  script: (todo: Todo, run: ClickOpRunScript) => Promise<{ text: string } | { refused: string }>;
  /** A Terraform click op's script, with its pinned list's lines (AFK-10226), or why not. */
  terraform: (todo: Todo, run: ClickOpRunScript, tf: ClickOpTerraform) => Promise<{ text: string; pinned: string[] } | { refused: string }>;
  /** The image a provider's command line runs on in the cell, by reference; null for the cell's Node image. */
  image: (provider: DeviceCodeProvider) => string | null | { refused: string };
  /** A script's output with afk's redaction rules run over it, as it may be kept and drawn. */
  redact: (text: string) => Promise<string>;
  /** Close the click op done through its check, as the run. */
  closeDone: (todo: Todo) => Promise<{ closed: true } | { closed: false; message: string }>;
  now: () => Date;
}

/**
 * The shell image as a cell's Zot holds it: afk's platform images are built
 * and copied together at one tag (`deploy/cell/platform-images.sh`), so it is
 * the runner's own tag under `afk/shell`. Null where the hub names no runner
 * by tag.
 */
export function cellShellImage(env: Record<string, string | undefined> = process.env): string | null {
  const runner = env.AFK_CELL_RUNNER_IMAGE?.trim() ?? "";
  const m = /^afk\/runner:([A-Za-z0-9._-]+)$/.exec(runner);
  return m ? `afk/shell:${m[1]}` : null;
}

/**
 * The route a run is on: its own variant of the product, keyed by the run as
 * the gateway keys a session's (AFK-3726), so the wait before it starts holds
 * for a certificate its variant brings, such as a full copy's stand-in host
 * (AFK-11432).
 */
export function runRoute(o: { runId: string; clientId: string; productId: string }): RouteNeed {
  return { client: o.clientId, product: o.productId, job: `${SESSION_PLAN}${o.runId}`, account: null };
}

/** The world a run lives in on a server: its cells, its gateway and the product's repos. */
export async function realWorld(): Promise<RunWorld> {
  const { cellOfProduct } = await import("./capacity");
  const { askCell, awaitGatewayRoute, GATEWAY_WAIT_MS } = await import("./cells/coordinator");
  const { mintGatewayToken } = await import("./gateway/token");
  return {
    cellOf: async (todo) => {
      const cell = await cellOfProduct(todo.productId);
      return cell && cell.kind !== "local" ? { id: cell.id, name: cell.name, readsCodeBack: cell.readsCodeBack === true } : null;
    },
    routed: async (cellId, cellName, since, route) => {
      await awaitGatewayRoute(cellId, cellName, route, since, undefined, GATEWAY_WAIT_MS, undefined, "a click op's run", "the run starts anyway");
    },
    token: (o) => mintGatewayToken({ session: o.runId, client: o.clientId, product: o.productId, job: "click_op" }, Date.now(), o.ttlS),
    ask: async (cellId, args, timeoutMs, onOutput) =>
      (await askCell(cellId, { action: "click-op-run", args }, timeoutMs, (p) => {
        if (typeof p.output === "string") onOutput(p.output);
      })) as ClickOpRunResult,
    stop: async (cellId, clientId, runId, timeoutMs) => {
      await askCell(cellId, { action: "click-op-run-stop", args: { clientId, runId } }, timeoutMs);
    },
    code: async (cellId, args, timeoutMs) => (await askCell(cellId, { action: "click-op-run-code", args }, timeoutMs)).sent,
    script: async (todo, run) => {
      const product = await getProduct(todo.productId);
      if (!product) return { refused: "its product is gone" };
      return scriptAt(product.slug, product.repos.map((r) => r.name), run);
    },
    terraform: async (todo, run, tf) => {
      const product = await getProduct(todo.productId);
      if (!product) return { refused: "its product is gone" };
      return terraformRunAt(product.slug, product.repos.map((r) => r.name), run, tf);
    },
    image: (provider) => {
      if (provider.image === "node") return null;
      return cellShellImage() ?? { refused: "this hub names no runner image for its cells, so it names no shell image for a run to sign in on" };
    },
    redact: async (text) => {
      const [{ currentRules }, { redactText }] = await Promise.all([import("./redaction-rules"), import("./redaction")]);
      return redactText(text, await currentRules()).text;
    },
    closeDone: async (todo) => {
      const { closeDone, sayRefusal } = await import("./ask-close");
      // afk itself closes it, as its own check does: no session or person stands behind a run.
      const r = await closeDone(todo.id, { by: "check" });
      return r.closed ? { closed: true } : { closed: false, message: sayRefusal(todo.ref, r) };
    },
    now: () => new Date(),
  };
}

/** The runs this process watches, by run id, with the cell each runs in and the stop of its wait for room: what a Stop reaches. */
const g = globalThis as unknown as { __afkClickOpRuns?: Map<string, { cellId: string; clientId: string; settled: Promise<void>; waiting?: AbortController }> };
const watched = (g.__afkClickOpRuns ??= new Map());

/** Whether this process is watching a run: one it isn't, still live, was lost with a server before it. */
export function watchingRun(runId: string): boolean {
  return watched.has(runId);
}

/** The cell and client of a run this process watches; undefined for any other. */
export function watchedAt(runId: string): { cellId: string; clientId: string } | undefined {
  return watched.get(runId);
}

/** Once a run this process watches has ended and been read: at once for any other. */
export async function runSettled(runId: string): Promise<void> {
  await watched.get(runId)?.settled;
}

/** A Stop of a run this process watches ends its wait for room at once, so no pod is asked for after it (AFK-11330). */
export function stopWaiting(runId: string): void {
  watched.get(runId)?.waiting?.abort();
}

/** Codes being sent in this process, by run id, so two presses can't both send one (AFK-11666): on `globalThis`, as the runs it watches are, so every route's copy shares it. */
const gs = globalThis as unknown as { __afkClickOpCodes?: Set<string> };
const sending = (gs.__afkClickOpCodes ??= new Set<string>());

/** A code's send: the run as it stands after it, or why it was refused, with the status the route answers. */
export type CodeSend = { ok: true; run: ClickOpRun } | { ok: false; status: number; error: string };

/**
 * The approver's pasted code for a code-back run (AFK-11666, the Security
 * standard's *Click ops* as AFK-11904 amends it): sent to the run's cell
 * once, while the run waits for it and this process watches it, and only
 * by the person whose Approve, Open the sign-in or Try again started it.
 * The run records when it went (`codeSentAt`), never the code, and nothing
 * here logs it: a send the cell refused or couldn't take reads as such,
 * and Try again starts a new run with a new link.
 */
export async function sendRunCode({ todo, run }: { todo: Todo; run: ClickOpRun }, person: { id: string | null }, code: string, world?: RunWorld): Promise<CodeSend> {
  // One deadline, taken as the press arrives, holds every wait below inside the door's cut.
  const by = Date.now() + codeSendMs();
  const pasted = code.trim();
  const refused = codeRefusal(run, person, pasted);
  if (refused) return refused;
  const at = watchedAt(run.id);
  if (!at || sending.has(run.id)) return refusedSend(409, "afk isn't waiting on this run's code any more. Try again starts a new run, with a new link.");
  sending.add(run.id);
  try {
    return await handCode(todo, run, { ...at, code: pasted, by }, world);
  } finally {
    sending.delete(run.id);
  }
}

const NOT_WAITING = "This run isn't waiting for a code.";

/**
 * How long a press of Send code waits on the cell, from its arrival
 * (Verification standard 2.33): the agent writes one Secret and patches one
 * pod, two calls to its own API server that take well under a second, so 6 s
 * is room for a slow one and still well inside the door's 15 s cut. Past it
 * the press is refused in words, and the run ends saying the code didn't go.
 */
export const CODE_SEND_MS = 6_000;

/** `CODE_SEND_MS`, read per call so a test shortens it with `AFK_CODE_SEND_MS`. */
export const codeSendMs = (): number => pressBoundMs("AFK_CODE_SEND_MS", CODE_SEND_MS);

/** A send refused, with the status the route answers. */
const refusedSend = (status: number, error: string): CodeSend => ({ ok: false, status, error });

/** Why a pasted code may not go to this run, or null where it may: the run must wait for one not yet sent, from its approver, in a code's shape. */
function codeRefusal(run: ClickOpRun, person: { id: string | null }, pasted: string): CodeSend | null {
  if (!waitsForCode(run)) return refusedSend(409, NOT_WAITING);
  if (run.device?.codeSentAt) return refusedSend(409, "The code for this run was already sent. Try again starts a new run, with a new link.");
  if (!isApprover(run, person)) return refusedSend(403, `Only ${run.approver.name}, whose sign-in this run is, may send its code.`);
  if (!RUN_CODE.test(pasted)) return refusedSend(400, "That isn't a sign-in code. Paste the code the sign-in page showed you, which starts 4/.");
  return null;
}

/** Whether a run is signing in by a code handed back: its sign-in showed a link and no code. */
const waitsForCode = (run: ClickOpRun): boolean => run.state === "signing_in" && run.device?.code === null;

/** Whether the person is the run's approver. */
const isApprover = (run: ClickOpRun, person: { id: string | null }): boolean => person.id !== null && person.id === run.approver.id;

/** Mark the code sent, then hand it to the run's cell: the run as marked, or why it didn't reach the run. */
async function handCode(todo: Todo, run: ClickOpRun, send: { cellId: string; clientId: string; code: string; by: number }, world?: RunWorld): Promise<CodeSend> {
  const marked = await updateClickOpRun(run.id, { device: { ...(run.device as ClickOpDeviceSignIn), codeSentAt: new Date().toISOString() } }, ["signing_in"]);
  if (!marked) return refusedSend(409, NOT_WAITING);
  const w = world ?? (await realWorld());
  const sent = await w.code(send.cellId, { clientId: send.clientId, runId: run.id, code: send.code }, Math.max(1, send.by - Date.now())).catch((e: Error) => {
    log.warn("click-ops", `couldn't send the code for run ${run.id}: ${e.message.slice(0, 200)}`);
    return false;
  });
  if (sent) return { ok: true, run: marked };
  // The code may never have reached the pod, so the run ends saying so, not as a code the platform refused, and its pod goes,
  // marked until the cell takes the stop (AFK-11329). Where the watch or a Stop ended it first, that end sent any stop it needed.
  const ended = await endRun(run.id, { state: "refused", why: UNSENT, stopUnsent: true });
  // The press answers inside its cut, so the stop goes behind it. A start or boot that sends it again
  // asks the cell to remove a pod already gone, which it ignores (AFK-11807).
  if (ended)
    outsideRequest(() =>
      outsideCount(
        () =>
          void sendStop(todo, ended, w).catch((e: Error) => log.warn("click-ops", `couldn't stop ${todo.ref}'s run ${run.id} after its code didn't go: ${e.message}`)),
      ),
    );
  return refusedSend(502, UNSENT);
}

/** What a run whose code didn't reach its pod ends with, and the press is told. */
const UNSENT = "afk couldn't hand your code to the run, so it ended the run. Try again starts a new run, with a new link.";

/**
 * Where a run's pod is, from what is stored as well as what this process
 * watches: the watch's own cell, or else the cell serving the click op's
 * client now. A run this process never watched, as after a restart, is
 * reached all the same, since the cell stops a run by its id alone.
 */
async function cellOfRun(todo: Todo, runId: string, world: RunWorld): Promise<{ cellId: string; clientId: string } | null> {
  const at = watchedAt(runId);
  if (at) return at;
  const cell = await world.cellOf(todo);
  const product = cell ? await getProduct(todo.productId) : null;
  return cell && product ? { cellId: cell.id, clientId: product.clientId } : null;
}

/**
 * How a stop is sent: `tries` times at most, and where `until` is given (a
 * press's deadline, as epoch ms), nothing past it, so the press answers inside
 * the door's cut (AFK-12289).
 */
export type StopSend = { tries?: number; until?: number };

/** Ask the run's cell to remove its pod, as `send` bounds it: whether it was asked. */
export async function stopPod(todo: Todo, runId: string, world: RunWorld, send: StopSend = {}): Promise<boolean> {
  const tries = send.tries ?? 1;
  for (let tried = 1; ; tried++) {
    try {
      await stopOnce(todo, runId, world, send.until);
      return true;
    } catch (e) {
      log.warn("click-ops", `couldn't stop ${todo.ref}'s run ${runId} (try ${tried} of ${tries}): ${(e as Error).message}`);
      if (tried >= tries || !timeToTryAgain(send.until)) return false;
      await new Promise((r) => setTimeout(r, STOP_AGAIN_MS));
    }
  }
}

/** Whether a try after `STOP_AGAIN_MS` still falls before `until`, where one is given. */
function timeToTryAgain(until: number | undefined): boolean {
  return until === undefined || Date.now() + STOP_AGAIN_MS < until;
}

/** One ask of the run's cell to remove its pod, given what is left before `until` and raced against it, so a cell that never answers ends it there too. */
async function stopOnce(todo: Todo, runId: string, world: RunWorld, until: number | undefined): Promise<void> {
  const asked = (async () => {
    const at = await cellOfRun(todo, runId, world);
    if (!at) throw new Error("its client is served by no cell");
    const left = until === undefined ? STOP_ASK_MS : until - Date.now();
    if (left <= 0) throw new Error(PAST_DEADLINE);
    await world.stop(at.cellId, at.clientId, runId, left);
  })();
  if (until === undefined) return await asked;
  // The losing ask still rejects at its own timeout, after the race has settled.
  asked.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([asked, new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error(PAST_DEADLINE)), Math.max(0, until - Date.now()))))]);
  } finally {
    clearTimeout(timer);
  }
}

/** Why a stop bounded by a press's deadline wasn't sent. */
const PAST_DEADLINE = "the cell didn't take it inside the press's deadline";

/** How long a stop with no press waiting on it gives the cell to take its ask. */
const STOP_ASK_MS = 60_000;

/**
 * Ask an ended run's cell to remove its pod, the run having been marked
 * `stopUnsent` in the write that ended it (AFK-11329): the mark clears once
 * the cell takes the stop, and otherwise stays for the next start or boot.
 */
export async function sendStop(todo: Todo, run: ClickOpRun, world: RunWorld, send: StopSend = {}): Promise<boolean> {
  if (!(await stopPod(todo, run.id, world, send))) return false;
  await updateClickOpRun(run.id, { stopUnsent: false }, [run.state]);
  return true;
}

/** How long a stop afk couldn't send waits before it is sent again, while a cell comes back to a restarted hub. */
const STOP_AGAIN_MS = 30_000;

/** End a run whose sign-in named a page afk doesn't know as its provider's, its stop marked until the cell takes it (AFK-11329); where a Stop ended the run first, that Stop sent its own. */
async function endUntrusted(todo: Todo, run: ClickOpRun, provider: string, world: RunWorld): Promise<void> {
  const ended = await endRun(run.id, { state: "refused", why: `${provider}'s sign-in named a page afk doesn't know as its own, so afk showed nothing and stopped the run.`, stopUnsent: true });
  if (ended) await sendStop(todo, ended, world);
}

/**
 * End a run as `patch` says, from a live state alone, so its watch and a
 * Stop never both end it. An end that gives no `why` of its own clears the
 * line a wait for room left there (AFK-11330), since `why` records why a run
 * ended.
 */
export async function endRun(runId: string, patch: Parameters<typeof updateClickOpRun>[1]): Promise<ClickOpRun | null> {
  return await updateClickOpRun(runId, { why: null, ...patch, ended: true });
}

/**
 * Start a device-code run for an approved click op, on the run its press
 * wrote. A plan refused, a script afk won't run or a cell with no gateway is
 * a refused run saying why; the approval stands. Otherwise it asks the
 * cell, answers at once, and watches the run in the background.
 */
export async function startRun(todo: Todo & { clickOp: ClickOp }, run: ClickOpRun, opts: { world?: RunWorld; plan?: PlanWorld } = {}): Promise<ClickOpRun> {
  const plan = runPlan(todo.clickOp, opts.plan);
  const world = opts.world ?? (await realWorld());
  const ready = "refused" in plan ? plan : await prepare(todo, run, plan, world);
  if ("refused" in ready) {
    log.warn("click-ops", `${todo.ref}'s run was refused: ${ready.refused}`);
    return (await endRun(run.id, { state: "refused", why: ready.refused })) ?? run;
  }
  const waiting = new AbortController();
  // The watch outlives the press that started it, so its work is the server's own (Verification standard 2.44).
  const settled = outsideRequest(() => outsideCount(() => watch({ todo, run, plan: plan as RunPlan, cell: ready.cell, args: ready.args, pinned: ready.pinned, world, signal: waiting.signal }))).finally(() => watched.delete(run.id));
  watched.set(run.id, { cellId: ready.cell.id, clientId: ready.args.clientId, settled, waiting });
  return (await getClickOpRun(run.id)) ?? run;
}

/** What the cell is asked for a run: its image, its script, its cell and its token; or why none may start. */
async function prepare(
  todo: Todo & { clickOp: ClickOp },
  run: ClickOpRun,
  plan: RunPlan,
  world: RunWorld,
): Promise<{ args: ClickOpRunArgs; cell: { id: string; name: string }; pinned: string[] | null } | { refused: string }> {
  // A Terraform run needs terraform, which afk's shell image carries, whichever provider signs it in (AFK-10226).
  const image = world.image(todo.clickOp.terraform ? { ...plan.provider, image: "shell" } : plan.provider);
  const script = image !== null && typeof image === "object" ? image : await scriptFor(todo, world);
  if ("refused" in script) return script;
  const cell = await world.cellOf(todo);
  const product = cell ? await getProduct(todo.productId) : null;
  const { unansweredMs } = await import("./check-place/cell");
  if (!cell || !product) return { refused: "its client is served by no cell with a gateway, so a run has no way out held to its hosts" };
  const older = olderAgent(plan, cell);
  if (older) return older;
  const args: ClickOpRunArgs = {
    clientId: product.clientId,
    runId: run.id,
    image: image as string | null,
    ...runInputs(todo, plan, script.text),
    gateway: { id: run.id, token: world.token({ runId: run.id, clientId: product.clientId, productId: product.id, ttlS: RUN_DEADLINE_S + Math.ceil((runRoomMs() + unansweredMs()) / 1000) + 600 }) },
    deadlineS: RUN_DEADLINE_S,
  };
  return { args, cell, pinned: script.pinned };
}

/**
 * A code-back run on a cell whose agent didn't say it runs one (AFK-11666):
 * an agent older than that would make the pod with no code Secret and
 * refuse the code, so no pod is made, and the run says why.
 */
function olderAgent(plan: RunPlan, cell: { name: string; readsCodeBack?: boolean }): { refused: string } | null {
  if (!plan.provider.codeBack || cell.readsCodeBack) return null;
  return { refused: codeBackAgentWhy(cell.name, plan.provider.name) };
}

/** What a run's pod is handed beside its image: its files, its env, and whether its sign-in takes a code back (AFK-11666). */
function runInputs(todo: Todo & { clickOp: ClickOp }, plan: RunPlan, script: string): Pick<ClickOpRunArgs, "files" | "env" | "codeBack"> {
  const standIn: { files: { standIn?: string }; env: Record<string, string> } = plan.standIn ? { files: { standIn: STAND_IN_CLI }, env: { AFK_STAND_IN: plan.standIn } } : { files: {}, env: {} };
  return {
    files: { entrypoint: runEntrypoint(plan.provider), script, ...standIn.files },
    ...(plan.provider.codeBack ? { codeBack: true as const } : {}),
    env: { AFK_ACCOUNT: todo.clickOp.account, ...plan.env, ...standIn.env },
  };
}

/** The run's script: a Terraform click op's afk writes, with its pinned lines; any other's from its repo. */
async function scriptFor(todo: Todo & { clickOp: ClickOp }, world: RunWorld): Promise<{ text: string; pinned: string[] | null } | { refused: string }> {
  const tf = todo.clickOp.terraform;
  if (tf) return world.terraform(todo, todo.clickOp.run!, tf);
  const script = await world.script(todo, todo.clickOp.run!);
  return "refused" in script ? script : { text: script.text, pinned: null };
}

/**
 * How a run ended, as its last output reads (criterion 9), the code it showed
 * with the exit beside it: `close` where the script ended 0, so the click op
 * closes done through its check first; a patch for every other end. Away
 * only where a code was shown and nobody signed in with it; a sign-in that
 * failed before it showed one is no wait of the person's.
 */
export function endingOf(r: RunReading, ended: ClickOpRunResult["ended"], device: ClickOpDeviceSignIn | undefined, provider: string): { close: true } | { patch: ClickOpRunPatch } {
  const withCode = device ? { device } : {};
  if (r.refusal) return { patch: { state: "refused", why: refusalWords(r.refusal), ...withCode } };
  if (r.wrongAccount) return { patch: { state: "stopped", stopped: "account", accountFound: r.account, ...withCode } };
  if (!r.signedIn) return unsignedEnding(r, ended, device, provider);
  if (r.exit === 0) return { close: true };
  if (r.exit !== null) return { patch: { state: "unchecked", why: `The script ended with exit ${r.exit}.`, ...withCode } };
  return { patch: { state: "lost", why: ended === "deadline" ? "the run passed its hour" : "the run's pod ended before its script did", ...withCode } };
}

/**
 * How a run that never signed in ended: refused where the platform didn't
 * take a pasted code (AFK-11666), not a wait nobody answered; away where it
 * showed a sign-in nobody completed in time; lost otherwise.
 */
function unsignedEnding(r: RunReading, ended: ClickOpRunResult["ended"], device: ClickOpDeviceSignIn | undefined, provider: string): { patch: ClickOpRunPatch } {
  if (device?.codeSentAt) return { patch: { state: "refused", why: `${provider} didn't sign the run in with the code you pasted. Try again starts a new run, with a new link.`, device } };
  const lapsed = r.signInFailed || ended === "deadline";
  if (device && lapsed) return { patch: { state: "away", device } };
  return { patch: { state: "lost", why: device ? "the run's pod ended before it signed in" : `${provider}'s sign-in ended before it showed a code` } };
}

/**
 * How a Terraform run ended where its own steps say more than its exit
 * (AFK-10226): a plan that didn't match its pin, or no longer did just
 * before the apply, stops it, with nothing applied (desk-stopped-plan); a
 * step that failed says which. Null where the generic ending reads it: a run
 * not yet signed in, or one whose script ended 0.
 */
export function terraformEnding(r: RunReading, reading: ClickOpPlanReading | null, marks: TerraformMarks, tf: ClickOpTerraform): { patch: ClickOpRunPatch } | null {
  if (!r.signedIn || r.wrongAccount) return null;
  if (r.exit === 0) return null;
  const why = planStopWhy(reading, marks, tf);
  if (why) return { patch: { state: "stopped", stopped: "plan", why } };
  return marks.failed && r.exit !== null ? { patch: { state: "unchecked", why: failedWhy(marks.failed, r.exit, !!reading?.applying) } } : null;
}

/** Why a run stopped on its plan: it didn't match the pin, or the saved plan didn't just before its apply. */
function planStopWhy(reading: ClickOpPlanReading | null, marks: TerraformMarks, tf: ClickOpTerraform): string | null {
  if (reading?.matched?.match === false) return `The plan didn't match the changes pinned in ${tf.expected}, so afk applied nothing.`;
  if (marks.failed === "recheck") return `The saved plan no longer matched ${tf.expected} just before its apply, so afk applied nothing.`;
  return null;
}

/** A failed step, and whether the apply had started: so whether the root's state may have moved. */
const failedWhy = (step: string, exit: number, applying: boolean) =>
  `Terraform's ${step} failed (exit ${exit})${applying ? "; the apply had started, so read the root's state before trying again" : ", so nothing was applied"}.`;

/** Whether a run has signed in as the account it should, as its output so far reads. */
const signedInRight = (r: RunReading): boolean => r.signedIn && !r.wrongAccount && r.account !== null;

/** A run's sign-in as it ended, where it showed one: with its exit, and when the code was sent, which the stored run carries and the watch's own copy doesn't (AFK-11666). */
async function endedDevice(runId: string, shown: ClickOpDeviceSignIn | null, exit: number | null): Promise<ClickOpDeviceSignIn | undefined> {
  if (!shown) return undefined;
  const sent = (await getClickOpRun(runId))?.device?.codeSentAt;
  return { ...shown, ...(sent ? { codeSentAt: sent } : {}), exit };
}

/** A run being watched: what it is, where its pod runs, what it was asked with, its world, and the stop of its wait for room. */
interface Watch {
  todo: Todo & { clickOp: ClickOp };
  run: ClickOpRun;
  plan: RunPlan;
  cell: { id: string; name: string };
  args: ClickOpRunArgs;
  /** A Terraform run's pinned list, by line (AFK-10226); null on any other run. */
  pinned: string[] | null;
  world: RunWorld;
  signal: AbortSignal;
}

/**
 * The cell's answer for a run, its pod waiting for room in the cell as a
 * check's pod does (`withRoom`, AFK-11330), woken last as a record run's
 * is, so a landing's check takes the room a pod's end frees first. Every end
 * of the ask but a refusal for room or a race frees room, and wakes the
 * others. While it waits, the run's `why` says so in its own words, written
 * once for each kind of wait.
 */
async function askForRoom(w: Watch, onOutput: (output: string) => void): Promise<ClickOpRunResult> {
  const { cellPodEnded, onCellPodEnd, refusalOf, unansweredMs, withRoom } = await import("./check-place/cell");
  const { todo, run, cell } = w;
  let said: string | null = null;
  const say = (why: string) => {
    if (why === said) return;
    said = why;
    void updateClickOpRun(run.id, { why }, ["starting"]).catch((e) => log.warn("click-ops", `couldn't say ${todo.ref}'s run waits for its cell: ${(e as Error).message}`));
  };
  const ask = () =>
    w.world.ask(cell.id, w.args, (RUN_DEADLINE_S + 300) * 1000, onOutput).then(
      (r) => (cellPodEnded(cell.id), r),
      (e: Error) => {
        if (!refusalOf(e.message)) cellPodEnded(cell.id);
        else log.warn("click-ops", `${todo.ref}'s run waits for its cell, which said: ${e.message.slice(0, 300)}`);
        throw e;
      },
    );
  return await withRoom(ask, {
    bound: runRoomMs(),
    signal: w.signal,
    waiting: () => say(runWaitWhy("room", runRoomMs())),
    raced: () => say(runWaitWhy("room", runRoomMs())),
    unanswered: () => say(runWaitWhy("unanswered", unansweredMs())),
    wake: (again) => onCellPodEnd(cell.id, () => Number.MAX_SAFE_INTEGER, again),
  });
}

/**
 * A run whose ask threw: nothing more where a Stop ended its wait, since the
 * Stop has ended the run; lost in its own words naming the cell's room where
 * it waited out its bound for room or for the cell's webhook (AFK-11330);
 * otherwise lost with what the cell said, so a pod the cell refused reads as
 * that, not as a cell gone quiet.
 */
async function endUnread(w: Watch, e: Error): Promise<void> {
  if (w.signal.aborted) return;
  const { NoCellRoom, unansweredMs, WebhookUnanswered } = await import("./check-place/cell");
  if (e instanceof NoCellRoom || e instanceof WebhookUnanswered) {
    log.warn("click-ops", `${w.todo.ref}'s run stopped waiting for its cell: ${e.message}`);
    await endRun(w.run.id, { state: "lost", why: e instanceof NoCellRoom ? runWaitEndWhy("room", runRoomMs()) : runWaitEndWhy("unanswered", unansweredMs()) });
    return;
  }
  log.warn("click-ops", `${w.todo.ref}'s run ended unread: ${e.message}`);
  await endRun(w.run.id, { state: "lost", why: `afk lost the run's cell before it ended: ${e.message.slice(0, 200)}` });
}

/**
 * The run's life as afk reads it: the cell's gateway carrying its variant,
 * then the cell's answer (`askForRoom`), each piece of output read as it
 * comes, in order. Only what `readRun` reads is kept of the sign-in's
 * lines, and of the script's, its output, redacted (AFK-10227). A reading
 * keeps what the ones before it read, since a script that prints a lot
 * pushes the sign-in's lines out of the tail the cell sends.
 */
async function watch(w: Watch): Promise<void> {
  const { todo, run, plan, cell, args, world } = w;
  const startedAt = world.now().getTime();
  let shown: ClickOpDeviceSignIn | null = null;
  let refused = false;
  let reading: RunReading | null = null;
  let kept: string | null = null;
  let reads: Promise<void> = Promise.resolve();
  // A Terraform run's steps so far (AFK-10226), kept as read.
  let planReading: ClickOpPlanReading | null = null;
  // Each read writes only what moved, so the store sees a few writes a run.
  const onOutput = (output: string) => {
    reads = reads.then(() => seen(output)).catch((e) => log.warn("click-ops", `couldn't read ${todo.ref}'s run: ${(e as Error).message}`));
  };
  const seen = async (output: string) => {
    const r = (reading = laterReading(reading, readRun(output, plan.provider)));
    if (r.untrusted && !refused) {
      refused = true;
      log.warn("click-ops", `${todo.ref}'s run printed a sign-in link on no verification page of ${plan.provider.name}'s: none shown`);
      await endUntrusted(todo, run, plan.provider.name, world);
      return;
    }
    if (r.shown && !shown) {
      // The code lives from when the run printed it, not from the watch's start, which a wait for room can push back.
      shown = { code: r.shown.code, link: r.shown.link, until: new Date(world.now().getTime() + DEVICE_CODE_MS).toISOString(), exit: null };
      await updateClickOpRun(run.id, { state: "signing_in", device: shown, signInUntil: shown.until, why: null }, ["starting"]);
    }
    if (signedInRight(r)) await updateClickOpRun(run.id, { state: "doing", accountFound: r.account, why: null }, ["starting", "signing_in"]);
    if (w.pinned) await readPlan(output, signedInRight(r), w.pinned);
    if (r.signedIn) await keep(output);
  };
  // A Terraform run's steps, written whenever one moves.
  const readPlan = async (output: string, signedIn: boolean, pinned: string[]) => {
    const next = nextReading(planReading, { signedIn, marks: terraformMarks(scriptLines(output)), pinned, now: world.now().toISOString() });
    if (sameReading(planReading, next)) return;
    planReading = next;
    await updateClickOpRun(run.id, { plan: next });
  };
  // The script's lines, redacted, written whenever they move.
  const keep = async (output: string) => {
    const out = scriptOutput(output);
    if (out === null) return;
    const redacted = await world.redact(out);
    if (redacted === kept) return;
    kept = redacted;
    await updateClickOpRun(run.id, { output: redacted });
  };
  try {
    await world.routed(cell.id, cell.name, startedAt, runRoute({ runId: run.id, clientId: args.clientId, productId: todo.productId }));
    const answer = await askForRoom(w, onOutput);
    await reads;
    await seen(answer.output);
    if (refused || answer.ended === "stopped") return;
    const r = reading ?? readRun(answer.output, plan.provider);
    const device = await endedDevice(run.id, shown, r.exit);
    const tf = w.pinned && todo.clickOp.terraform;
    const ending = (tf && terraformEnding(r, planReading, terraformMarks(scriptLines(answer.output)), tf)) || endingOf(r, answer.ended, device, plan.provider.name);
    if ("patch" in ending) {
      await endRun(run.id, ending.patch);
      return;
    }
    const result = tf ? `Applied the plan that matched ${tf.expected}.` : "The script ended with exit 0.";
    const closed = await world.closeDone(todo);
    await endRun(run.id, closed.closed ? { state: "done", result, device } : { state: "unchecked", why: closed.message, result, device });
  } catch (e) {
    await endUnread(w, e as Error);
  }
}
