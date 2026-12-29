import type { Answered, TaskAnswer } from "../dial-out/mailbox";
import { addCell, cellsNamingWildcardDomain, cellWildcardDomain, clientsOfCell, clientsWithCells, getCell, listCells, nameCellWildcardDomain, pauseJoinedCell, productsServedBy, releasedFromCell, releaseFromCell, reportCell, touchCell, unreleaseFromCell } from "../store/bound/cells";
import { getClient, listClients, updateClient } from "../store/bound/clients";
import { listAccounts } from "../store/bound/accounts";
import { forgetGatewayTrades, tradesHoldingIn, tradesReported } from "./gateway-trades";
import { listProductsForClient } from "../store/bound/products";
import { getEnvironment } from "../store/bound/environments";
import { isEnvironmentName } from "./names";
import { isRealBoard } from "../repo-path";
import { refreshPlaces } from "../environments/place";
import { cellRooms, localCell, type QueueReading } from "../capacity";
import { nudge } from "../live";
import { kube, ownNamespace } from "./kube";
import { mintCellJwt, type CellPurpose } from "./openbao-jwt";
import { gatewayOrders } from "../gateway/orders";
import { ensureGatewayBehindSource, forgetGatewayApplied, gatewayBehind, gatewayRecord, gatewayUnsynced, ordersReported, ordersSent } from "./gateway-applied";
import { clusterLine, keptRoom } from "./cluster";
import { cellFenceShort, cellPoolsOf, cellGateway, gatewayCells, noteCellCluster, recordCellOomKills, recordResized, reportSessions, resizeOrders, judgeSandboxes, sessionsRunningIn, cellQueue, waitingSessionsIn, warmOrders } from "./sessions";
import { ensureCellDiskSource } from "./registry-disk";
import { ensureGatewayMemorySource, forgetGatewayMemory, gatewayMemoryReported } from "./gateway-memory";
import { agentPodReported, ensureAgentRestartsSource, forgetAgentPods, keepAgentPod } from "./agent-restarts";
import { forgetWebhookPaths, webhookPathHeard } from "./webhook-path";
import { ensureBuildFailuresSource } from "./build-failures";
import { stillJoined } from "../dial-out/identity";
import { forgetIdentity, join } from "./joining";
import { checkResultOf, type CheckAnswer } from "./checks";
import type { CellSessionReport } from "./types";
import { nameWildcardDomainIn } from "./wildcard-domain";
import type { GatewayView, QuietCell } from "../kill-switch-reach";
import type { Cell, CellCard, CellChart, CellCommand, CellHello, CellOrders, CellRefusal, CellReport, CellTasks, CheckArgs, CheckPodPrep, CheckPodRoom, CopyArgs, DigestArgs } from "./types";
import { refusedChart, SERVED_CHART } from "./release";
import { researchVerdict } from "./research";
import { askCell, cellBox as box, wakeCell } from "./ask";
import { agentHeard, agentHeardWithin, agentPolling } from "./agent-gap";
import { AGENT_POLL_TIMEOUT_MS, answerBy, dropKeptOrders, forgetPollAnswers, HELLO_ANSWER_MS, holdFor, POLL_ANSWER_MS, type AnswerParts, type PollAnswer } from "./poll-answer";
import { latestAct } from "../kill-switch-engaged";
export { askCell, awaitGatewayRoute, GATEWAY_WAIT_MS, wakeCell } from "./ask";
import { log } from "../log";
import { forgetSessionCells } from "./runner-in-cell";

/**
 * The hub's side of its cells (AFK-811, H6 of AFK-805's plan).
 *
 * A cell's agent dials out to its hub through the front door and holds the
 * cell's one connection: it says hello with what the cell is, then long-polls
 * for its orders and reports back over HTTPS, as the Mac service's agents do
 * (`mac-service/coordinator.ts`). The hub never reaches into a cell, and
 * holds no credential for its cluster.
 *
 * **Orders are state, not a log.** Every poll carries the whole list of
 * clients the cell serves, those released from it, and the chart its hub
 * names, so a cell reconciles to them: a client assigned to it gets its
 * namespaces, a client released from it (moved away, or drained on the
 * Cells card) loses them, and a chart that isn't the named one is upgraded
 * to it. A client it holds that is neither keeps them, unclaimed (AFK-3154):
 * a board that doesn't know a cell's clients hasn't decided anything. A
 * release names when it was made, and a client served when it was given the
 * cell, so a restored store's release from before the client came back is
 * ignored and keeps it unclaimed too (AFK-3227). Only a
 * task with an answer (a delivery's copy, a lander's check) is a command,
 * handed over once.
 *
 * Who is polling, the tasks and their answers are the mailbox's
 * (`dial-out/mailbox.ts`), which the Mac service's coordinator shares.
 */

const POLL_HOLD_MS = 25_000;
/** A cell unseen this long is offline on the Cells card. */
export const ONLINE_MS = 60_000;

interface State {
  moved: Map<string, (move: ClientMove) => void | Promise<void>>;
  /** Called after each poll's reports (`onCellReport`). */
  reportWatchers: Set<(cellId: string) => void>;
}

const g = globalThis as unknown as { __afkCellCoordinator?: State };
const state: State = (g.__afkCellCoordinator ??= { moved: new Map(), reportWatchers: new Set() });

/** Wake every cell's held poll, so the kill switch's orders go now; the cells that run a gateway. */
export function wakeAllCells(): string[] {
  dropKeptOrders();
  for (const cellId of box.polling()) wakeCell(cellId);
  return gatewayCells(ONLINE_MS);
}

/**
 * The gateway cells whose agent hasn't reported in the last minute (AFK-2339):
 * every hosted cell not forgotten that this process last heard report a
 * gateway, at any age, or whose agent last said its gateway's config. Each
 * with when its agent was last seen, and where this hub refuses it, why.
 */
export async function quietGatewayCells(): Promise<QuietCell[]> {
  const polling = new Set(gatewayCells(ONLINE_MS));
  const heard = new Set(gatewayCells(Infinity));
  const named = namedChart();
  return (await listCells())
    .filter((c) => !polling.has(c.id) && (heard.has(c.id) || c.gatewayConfig))
    .map((c) => ({ id: c.id, lastSeenAt: c.lastSeenAt, refused: refusedChart(c.chartVersion, named) ? { runs: c.chartVersion, serves: SERVED_CHART } : null }));
}

/**
 * These gateway cells, with what each was sent and reported (AFK-1710), and
 * the quiet ones as the engagement found them: what the kill switch's
 * gateway step reads, by `gatewayReach` in kill-switch-reach.ts, which decides.
 */
export function gatewayViews(cellIds: string[] = gatewayCells(ONLINE_MS), quiet: QuietCell[] = []): GatewayView[] {
  const q = new Map(quiet.map((c) => [c.id, c]));
  return [...new Set([...cellIds, ...q.keys()])].map((id) => ({ id, record: gatewayRecord(id), quiet: q.get(id) ?? null }));
}

/** Call `fn` after each poll's reports are read, so the kill switch can turn a step held at a quiet cell's report (AFK-2339); the call that stops it. */
export function onCellReport(fn: (cellId: string) => void): () => void {
  state.reportWatchers.add(fn);
  return () => state.reportWatchers.delete(fn);
}

// ---------------------------------------------------------------------------
// The chart a hub names.

/** The afk-cell chart this hub's cells run: its version and digest, from the hub chart's values. */
export function namedChart(): CellChart | null {
  const version = process.env.AFK_CELL_CHART_VERSION?.trim();
  const digest = process.env.AFK_CELL_CHART_DIGEST?.trim();
  return version && digest ? { version, digest } : null;
}

/**
 * The chart a cell is named (AFK-4677, AFK-7337): the hub's, where the
 * cell's last hello said its agent stamps, and otherwise none. Every chart
 * runs the agent from its own image, which an agent from before stamping
 * never pulls before it upgrades, so it would install a chart whose new pod
 * has nothing to pull through; such a cell stays on the chart it runs, as
 * the Cells card shows.
 */
export function chartFor(cell: { stampsAgentImage?: boolean } | null | undefined): CellChart | null {
  return cell?.stampsAgentImage === true ? namedChart() : null;
}

/**
 * Whether this hub is a tier that adopts every client into the cell that
 * joins (afk-integration, a pinned copy), whose slim cell comes up with its
 * own deploy and so starts unpaused (AFK-3927). Never the real board, where
 * the variable set by mistake would skip a fence's probe.
 */
export function tierAdopts(): boolean {
  return process.env.AFK_CELLS_ADOPT_ALL === "1" && !isRealBoard();
}

/**
 * Every client moves to the cell that has just joined (AFK-1210), where a
 * hub has one cell and nobody to pick it: afk-integration, whose slim cell
 * joins its own hub at install, and again if its identity is ever lost.
 */
export async function adoptAll(cellId: string): Promise<void> {
  for (const client of await listClients()) {
    if (client.cellId === cellId) continue;
    await updateClient(client.id, { cellId });
    await clientMoved({ clientId: client.id, from: client.cellId ?? null, to: cellId });
  }
}

/** A cell's join (`joining.ts`), then, where the hub adopts every client into the cell that joins (AFK-1210), each one's move to it. */
export async function joinCell(token: string, csr: string, name: string): ReturnType<typeof join> {
  const joined = await join(token, csr, name);
  if (process.env.AFK_CELLS_ADOPT_ALL === "1") await adoptAll(joined.cellId);
  return joined;
}

// ---------------------------------------------------------------------------
// The agent's hello, poll and reports.

/** What every answer carries: the clients the cell serves, those released from it, its chart and its commands. */
async function baseOrders(cellId: string, commands: CellCommand[], chart: CellChart | null): Promise<CellOrders> {
  // Each with its products, which its reader on the cell's Zot reads (AFK-6259); read together (AFK-5322).
  const [releases, products, clients] = await Promise.all([releasedFromCell(cellId), productsServedBy(cellId), clientsOfCell(cellId)]);
  return {
    clients: clients.map((c) => ({ ...c, products: products.get(c.id) ?? [] })),
    released: releases.map((r) => r.clientId),
    // Each release names its move (AFK-3227), so a restored store's stale one deletes nothing.
    releasedAt: Object.fromEntries(releases.map((r) => [r.clientId, r.at])),
    chart,
    commands,
  };
}

/**
 * The cell's orders by `deadline` (AFK-5322, `poll-answer.ts`). A cell that
 * runs an egress gateway (AFK-1000) gets its orders each time they are
 * built, so it reconciles to them as it does to its clients; they count as
 * sent only once an answer carries them, stamped when their build began
 * reading the store (AFK-2972), so orders whose reads began before a dispatch
 * wrote its credentials never count as sent since it.
 */
async function ordersBy(cellId: string, base: () => Promise<CellOrders>, sessions: AnswerParts["sessions"], deadline: number): Promise<PollAnswer> {
  const gateway = cellGateway(cellId) ? { gateway: () => gatewayOrders(cellId), actedAt: killSwitchActedAt } : {};
  const answer = await answerBy(cellId, { base, sessions, ...gateway }, deadline);
  if (answer.orders.gateway && answer.gatewayAt !== null) ordersSent(cellId, answer.orders.gateway, answer.gatewayAt);
  return answer;
}

/** When the kill switch last acted, engaged or released (AFK-1062), or null where it never has. */
async function killSwitchActedAt(): Promise<number | null> {
  const act = await latestAct();
  return act ? Date.parse(act.at) : null;
}

/**
 * An agent's hello: what the cell is now. A forgotten cell is refused; a row the board lost comes back.
 *
 * `held` is the tasks the agent is running now (AFK-1273). A task it held
 * before and no longer holds was lost to the agent's restart, which took its
 * pod or Job with it: it fails now, saying so, rather than waiting out its
 * whole timeout. One it never held went in a poll answer that never reached
 * it, and is handed again (AFK-4589). An agent that predates the report
 * sends none, and its tasks wait as before.
 */
export async function hello(cellId: string, report: Omit<CellHello, "tasks">, held?: string[], began = Date.now()): Promise<(CellOrders | CellRefusal) & { cellId: string }> {
  const known = await getCell(cellId);
  if (!stillJoined(known)) throw new Error("this cell was forgotten by its hub: join it again with Add a cell…");
  // A poll still held for it is a dead agent's (AFK-1794), or the live agent's extra poll, which its hello let go (AFK-13521): it ends here, handed nothing.
  box.hello(cellId);
  // Heard (AFK-7770): its runners' silence while it was away was its gap.
  agentHeard(cellId);
  if (held) failLostTasks(cellId, new Set(held), RESTARTED);
  if (!known) await addCell(cellId, report.name);
  // A cell's first hello pauses it at `turn` until its fence is probed (AFK-3927), but for a tier's own slim cell.
  if (!tierAdopts() && (await pauseJoinedCell(cellId))) log.info("cells", `${cellId}: paused at its first hello until its fence is probed`);
  // The room its pools' nodes last gave is the hub's to keep, through a hello whose pool has none now (AFK-6680).
  const capabilities = keptRoom(report.capabilities, known?.capabilities);
  await reportCell(cellId, { ...report, capabilities });
  noteCellCluster(cellId, capabilities);
  // The ops manager's alert poll watches every cell's Zot disk from the first one said (AFK-1813), and its BuildKits' (AFK-6222).
  if (report.registryDisk || report.buildkitDisks?.length) void ensureCellDiskSource().catch((e) => log.warn("cells", `the cells' Zot disk alert source: ${(e as Error).message}`));
  // Its agent's own pod (AFK-5351), whose restarts an alert source of its own watches from the first one read.
  if (report.agentPod) {
    agentPodReported(cellId, report.agentPod);
    // Kept in the store where it changed (AFK-12928); a failed write never holds the hello up.
    await keepAgentPod(cellId, report.agentPod, began).catch((e) => log.warn("cells", `${cellId}: its agent's pod record wasn't kept: ${(e as Error).message}`));
    if (report.agentPod.restarts !== null) void ensureAgentRestartsSource().catch((e) => log.warn("cells", `the cells' agent restarts alert source: ${(e as Error).message}`));
  }
  // Its webhook path (AFK-10973), which an alert source of its own watches from the first verdict read.
  webhookPathHeard(cellId, report.webhookPath);
  // And the toolchains and release builds its cells make, once any cell has said hello (AFK-2140).
  void ensureBuildFailuresSource().catch((e) => log.warn("cells", `the hub builds' alert source: ${(e as Error).message}`));
  if (JSON.stringify(known?.environments ?? null) !== JSON.stringify(report.environments ?? null)) await refreshPlaces();
  // An agent below the oldest chart this hub serves (AFK-3358) is told why, and the chart to upgrade to, and ordered nothing.
  const refused = refusedChart(report.chartVersion, namedChart());
  if (refused) {
    log.warn("cells", `${cellId}: refused at its hello: ${refused}`);
    return { cellId, refused, chart: chartFor(report) };
  }
  const base = () => baseOrders(cellId, [], chartFor(report));
  return { cellId, ...(await ordersBy(cellId, base, undefined, began + HELLO_ANSWER_MS)).orders };
}

/**
 * The cell's orders, held up to 25 s while there is no task for it and
 * nothing about it changes. Where the agent reported its sessions (AFK-639),
 * the answer says what becomes of each Sandbox, judged as it is sent.
 *
 * `held` is the tasks the agent holds as it polls (AFK-1794). The agent
 * starts a poll's tasks before it polls again, so a task it was handed and
 * still runs is always in the list. One it never held went in an answer
 * that never reached it (a dead agent's poll took it, the agent gave up on
 * a slow answer, or it went to an extra poll its round let go, AFK-13521),
 * and is handed again (AFK-4589); one it held and
 * doesn't now fails, as at a hello, rather than waiting out its timeout.
 *
 * An agent below the oldest chart this hub serves (AFK-3358) is held as long
 * and answered as at its hello, ordered nothing, so its loop never spins.
 */
export async function poll(cellId: string, holdMs = POLL_HOLD_MS, sessions?: CellSessionReport, held?: string[], began = Date.now()): Promise<CellOrders | CellRefusal> {
  // Its agent is heard while the hub holds its poll (AFK-7770), not only at the poll's start.
  const ended = agentPolling(cellId);
  try {
    return await heldPoll(cellId, holdMs, sessions, held, began);
  } finally {
    ended();
  }
}

async function heldPoll(cellId: string, holdMs: number, sessions: CellSessionReport | undefined, held: string[] | undefined, began: number): Promise<CellOrders | CellRefusal> {
  if (held) failLostTasks(cellId, new Set(held), UNSTARTED);
  const cell = await getCell(cellId);
  // What its cluster can do (AFK-2628), as its last hello said, kept here across this server's restarts.
  noteCellCluster(cellId, cell?.capabilities);
  const refused = refusedChart(cell?.chartVersion, namedChart());
  if (refused) {
    await touchCell(cellId, new Date(Date.now() - ONLINE_MS).toISOString());
    await new Promise((r) => setTimeout(r, holdMs));
    return { refused, chart: chartFor(cell) };
  }
  if (sessions) await reportSessions(cellId, sessions);
  // What its gateway last applied (AFK-1710), read against the orders this hub sent it.
  if (sessions?.gateway) {
    ordersReported(cellId, sessions.gateway);
    // And the Roles Anywhere trades it can't make (AFK-15210), which hold their accounts' work in this cell.
    tradesReported(cellId, cell, sessions.gateway.trades);
    // And the ops manager's alert poll watches every gateway cell from the first one reported (AFK-2259).
    void ensureGatewayBehindSource().catch((e) => log.warn("cells", `the cells' gateway alert source: ${(e as Error).message}`));
    // Its replicas' memory (AFK-6687), watched by an alert source of its own.
    gatewayMemoryReported(cellId, sessions.gateway.replicas);
    void ensureGatewayMemorySource().catch((e) => log.warn("cells", `the cells' gateway memory alert source: ${(e as Error).message}`));
  }
  // Its sessions' OOM kills (AFK-1291): the agent stops sending them once this poll answers.
  // What became of the resizes it was asked (AFK-2628).
  if (sessions?.resized) await recordResized(cellId, sessions.resized).catch((e) => log.warn("cells", `${cellId}: its resizes were not recorded: ${(e as Error).message}`));
  if (sessions?.oomKills) await recordCellOomKills(cellId, sessions.oomKills).catch((e) => log.warn("cells", `${cellId}: its sessions' OOM kills were not recorded: ${(e as Error).message}`));
  await touchCell(cellId, new Date(Date.now() - ONLINE_MS).toISOString());
  if (sessions) for (const fn of state.reportWatchers) fn(cellId);
  const holding = Date.now();
  const commands = await box.poll(cellId, holdFor(cellId, holdMs, began));
  const after = Date.now();
  const { orders, left } = await answered(cellId, { commands, cell, sessions }, began + POLL_ANSWER_MS);
  const slow = slowPollLine(began, holding, after, orders.commands.length);
  if (slow) log.warn("cells", `${cellId}: ${slow}${without(left)}`);
  return orders;
}

/** A held poll's answer by `deadline` (AFK-5322), with the resizes it orders and what came for it while it was made. */
async function answered(cellId: string, held: { commands: CellCommand[]; cell: Cell | null; sessions?: CellSessionReport }, deadline: number): Promise<PollAnswer> {
  const { commands, cell, sessions } = held;
  const answer = await ordersBy(cellId, () => baseOrders(cellId, commands, chartFor(cell)), sessions && verdictsOf(cellId, sessions), deadline);
  // Sessions past their requests grow where they are (AFK-2628).
  const resizes = sessions ? resizeOrders(cellId, sessions) : [];
  if (resizes.length > 0) answer.orders.resizes = resizes;
  // What came for it while its answer was made goes with it, unless a newer poll of its agent now waits for it.
  if (!box.polling().includes(cellId)) answer.orders.commands = [...commands, ...(await box.poll(cellId, 0))];
  return answer;
}

/** What a slow poll's line adds of the parts its answer went without. */
function without(left: string[]): string {
  return left.length > 0 ? `, without ${left.join(" or ")}` : "";
}

/** The verdicts on the sessions its agent reported (AFK-639), whose acts are made as an answer carries them, and its warm pools (AFK-966), ordered only to an agent that reports them. */
function verdictsOf(cellId: string, sessions: CellSessionReport): AnswerParts["sessions"] {
  return async () => {
    const warming = sessions.warm ? warmOrders(cellId).catch((e) => void log.warn("cells", `${cellId}: no warm pool orders this poll: ${(e as Error).message}`)) : undefined;
    const [judged, warm] = await Promise.all([judgeSandboxes(cellId, sessions, researchVerdict), warming]);
    return { orders: { sandboxes: judged.verdicts, ...(warm ? { warm } : {}) }, carry: judged.carry };
  };
}

export { AGENT_POLL_TIMEOUT_MS };

/**
 * What to warn of a poll answered too late for its agent (AFK-4589), or
 * null: one past its timeout never reaches it, and the tasks it carried are
 * handed again at its next hello. Each part is said, so the log shows which
 * to shorten.
 */
export function slowPollLine(began: number, holding: number, after: number, commands: number, now = Date.now()): string | null {
  if (now - began < AGENT_POLL_TIMEOUT_MS - 5_000) return null;
  const s = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
  return `its poll was answered after ${s(now - began)} (${s(holding - began)} before the hold, ${s(after - holding)} held, ${s(now - after)} after), carrying ${commands} command(s); its agent gives up at ${s(AGENT_POLL_TIMEOUT_MS)}`;
}

/** A task's answer from an agent. Only the cell it was asked of may answer it. */
export function reportTask(cellId: string, taskId: string, r: TaskAnswer): Answered {
  agentHeard(cellId);
  return box.answer(cellId, taskId, r);
}

/** What an agent says of a task it still runs (AFK-2288). Only the cell it was asked of may say it. */
export function progressTask(cellId: string, taskId: string, r: Record<string, unknown>): Answered {
  agentHeard(cellId);
  return box.progress(cellId, taskId, r);
}

/**
 * Why a lost task failed, said at a hello (AFK-1273) or a poll (AFK-1794).
 * Either rejects with a `LostTaskError`, so a deploy lost this way says
 * `interrupted` and a hub's sweep deploys it again (AFK-2013).
 */
const RESTARTED = (action: string) => `the cell's agent restarted while it ran this ${action}, and lost it: nothing finished it, so it can be asked again`;
const UNSTARTED = (action: string) => `the cell's agent restarted before it ran this ${action}, and lost it: nothing finished it, so it can be asked again`;

/**
 * Fail every task this cell's agent held and no longer holds (AFK-1273), and
 * hand again each it never held, whose answer never reached it (AFK-4589).
 */
function failLostTasks(cellId: string, held: Set<string>, why: (action: string) => string): void {
  const { failed, again } = box.lost(cellId, held, why);
  for (const { taskId, action, handedMs } of again) log.warn("cells", `${cellId}: handed ${action} ${taskId} again: no held list named it since its answer went ${(handedMs / 1000).toFixed(1)} s ago, so that answer never reached the agent`);
  for (const { taskId, action } of failed) log.warn("cells", `${cellId}: its agent no longer holds ${action} ${taskId}, so it was lost`);
}

/**
 * A delivery's copy (AFK-636), run in the cell that holds the client's Zot:
 * a Job in the client's delivery namespace, under the client's delivery
 * identity. Answers with the digest the target now holds.
 */
export async function copyInCell(args: CopyArgs, timeoutMs = 15 * 60_000): Promise<{ digest: string; output: string }> {
  const client = await getClient(args.clientId);
  if (!client) throw new Error(`no client ${args.clientId}`);
  if (!client.cellId) throw new Error(`${client.name} is served by no cell, so nothing can copy its artefacts`);
  const result = await askCell(client.cellId, { action: "copy", args }, timeoutMs);
  return { digest: String(result.digest ?? ""), output: String(result.output ?? "") };
}

/**
 * The digest a delivery target's tag names now (AFK-1195), read in the cell
 * that serves the client, as its copy is: a Job in the client's delivery
 * namespace, under its delivery identity. Null where the tag names nothing.
 */
export async function digestInCell(args: DigestArgs, timeoutMs = 10 * 60_000): Promise<string | null> {
  const client = await getClient(args.clientId);
  if (!client) throw new Error(`no client ${args.clientId}`);
  if (!client.cellId) throw new Error(`${client.name} is served by no cell, so nothing can read its target registry`);
  const result = await askCell(client.cellId, { action: "digest", args }, timeoutMs);
  const d = result.digest;
  if (d === null || d === undefined) return null;
  if (typeof d !== "string" || !/^sha256:[0-9a-f]{64}$/.test(d)) throw new Error(`the cell answered ${String(d)} for ${args.ref}, not a digest`);
  return d;
}

/**
 * One of the lander's checks (AFK-812), run as a pod in the cell that serves
 * the client: `cellId` is the one the lander resolved, so the trees it
 * offered are that cell's alone. Answers with how setup and the check ended.
 */
export async function checkInCell(cellId: string, args: CheckArgs, timeoutMs: number, onOutput?: (output: string) => void, onPod?: (room: CheckPodRoom, prep?: CheckPodPrep) => void): Promise<CheckAnswer> {
  // Its output so far, as the agent reads it from the pod while it runs (AFK-2288), and where its pod stands (AFK-4435) and what it prepares (AFK-5810).
  // The scheduler places its pod in the landing class, which preempts Dos (AFK-2627): afk holds no room for it.
  const progress = (p: Record<string, unknown>) => {
    if (typeof p.output === "string") onOutput?.(p.output);
    if (typeof p.pod !== "string") return;
    // What a placed pod prepares, where its agent says (AFK-5810).
    const prep = typeof p.step === "string" ? { step: p.step as CheckPodPrep["step"], pulling: p.pulling === true } : undefined;
    onPod?.(p.pod as CheckPodRoom, prep);
  };
  const r: CellTasks["check"]["result"] = await askCell(cellId, { action: "check", args }, timeoutMs, progress);
  // Off the wire, field by field, its hand-back included (AFK-2585).
  return checkResultOf(r);
}

/**
 * A JWT for OpenBao's `jwt-cells` mount, for a client this cell serves: the
 * cell's External Secrets (`eso`) or a delivery's copy Job (`delivery`). A
 * cell asking for a client it doesn't serve is refused, so a cell reads only
 * its own clients' secrets, and each client's only under its own claim.
 *
 * An `eso` one names the environment it is for (AFK-2529), by the product's
 * slug and the environment's name as the agent knows them; the hub checks the
 * product is that client's and signs its id, so no environment's store reads
 * another's keys. It is refused where the product holds no row of that name
 * (AFK-11770): every deploy writes its row before it installs, so only a
 * namespace its end left behind asks without one.
 */
export async function openBaoJwt(
  cellId: string,
  clientId: string,
  purpose: CellPurpose,
  environment?: { product: string; environment: string },
): Promise<{ jwt: string; expiresAt: string }> {
  const client = await getClient(clientId);
  if (!client || client.cellId !== cellId) throw new Error("this cell does not serve that client");
  if (!environment) return mintCellJwt(cellId, clientId, purpose);
  if (purpose !== "eso") throw new Error("only an eso JWT names an environment");
  const product = (await listProductsForClient(clientId)).find((p) => p.slug === environment.product);
  if (!product) throw new Error("that client has no such product");
  const named = environment.environment;
  if (!isEnvironmentName(named) || !(await getEnvironment(product.id, named))) throw new Error(`${environment.product} has no ${environment.environment} environment`);
  return mintCellJwt(cellId, clientId, purpose, Date.now(), { product: product.id, environment: environment.environment });
}

/**
 * The wildcard the hub issued for a cell outside its cluster (AFK-813): the
 * Secret cert-manager keeps beside afk's server, for `*.<cell's domain>`,
 * since no cell writes DNS. Each cell reads only the one named for it: by a
 * chart entry that names only a domain (AFK-7716), where an Admin named that
 * domain for this cell at Add a cell and for no other joined cell, never by
 * what the cell's own hello reports; otherwise `cell-wildcard-<cellId>`.
 * Null until the hub's chart names one and it's issued.
 */
export async function cellWildcard(cellId: string): Promise<{ certificate: string; key: string } | null> {
  const domain = await cellWildcardDomain(cellId);
  if (domain && chartWildcardDomains().includes(domain)) {
    const named = await cellsNamingWildcardDomain(domain);
    if (named.length > 1) throw new Error(`${named.length} joined cells were named ${domain} at Add a cell: forget the ones no longer running`);
    return named[0] === cellId ? readWildcard(wildcardSecretOf(domain)) : null;
  }
  return readWildcard(`cell-wildcard-${cellId}`);
}

/** The domains the hub's chart issues a wildcard for by domain alone (AFK-7716). */
function chartWildcardDomains(): string[] {
  return (process.env.AFK_CELL_WILDCARD_DOMAINS ?? "").split(",").map((d) => d.trim()).filter(Boolean);
}

/** A domain's wildcard Secret, as the hub chart's `afk-hub.cellWildcard` names it: dots as dashes. */
export function wildcardSecretOf(domain: string): string {
  return `cell-wildcard-${domain.replaceAll(".", "-")}`;
}

/**
 * Name the domain a new cell's wildcard is for (AFK-7716), at Add a cell, by
 * the id its join token carries. Refused where a joined cell still holds it,
 * since the hub would then hand the wildcard to neither.
 */
export async function nameWildcardDomain(cellId: string, domain: string): Promise<void> {
  await nameWildcardDomainIn({ cellsNamingWildcardDomain, nameCellWildcardDomain }, cellId, domain);
}

async function readWildcard(name: string): Promise<{ certificate: string; key: string } | null> {
  const secret = await kube().get(`/api/v1/namespaces/${ownNamespace()}/secrets/${name}`);
  const data = (secret?.data ?? {}) as Record<string, string>;
  if (!data["tls.crt"] || !data["tls.key"]) return null;
  return { certificate: Buffer.from(data["tls.crt"], "base64").toString("utf8"), key: Buffer.from(data["tls.key"], "base64").toString("utf8") };
}

// ---------------------------------------------------------------------------
// Assigning clients.

/** A client moving between cells: from and to, either null for none. */
export interface ClientMove {
  clientId: string;
  from: string | null;
  to: string | null;
}

/**
 * Be told when a client moves to another cell (AFK-811's hook): environments
 * redeploy in the new cell there (AFK-814), and parked sessions revive there
 * from their pushed branches (AFK-639). Keyed, so a reload replaces rather
 * than repeats; returns the unsubscribe.
 */
export function onClientMoved(key: string, fn: (move: ClientMove) => void | Promise<void>): () => void {
  state.moved.set(key, fn);
  return () => {
    if (state.moved.get(key) === fn) state.moved.delete(key);
  };
}

/**
 * After a client's cell changed: both cells' agents are woken to reconcile
 * (the old drops the client's namespaces, the new makes them), and whatever
 * follows a move is told.
 */
export async function clientMoved(move: ClientMove): Promise<void> {
  if (move.from === move.to) return;
  // The move is the release the old cell's agent waits for, and the new one's is lifted (AFK-3154).
  if (move.from) await releaseFromCell(move.from, move.clientId);
  if (move.to) await unreleaseFromCell(move.to, move.clientId);
  await refreshPlaces();
  if (move.from) wakeCell(move.from);
  if (move.to) wakeCell(move.to);
  // Which cell each session runs in is read afresh; its sessions follow it
  // through the hook (AFK-639), which `session-wire.ts` joins (AFK-6048).
  forgetSessionCells();
  for (const fn of state.moved.values()) {
    try {
      await fn(move);
    } catch (e) {
      log.warn("cells", `a client's move to another cell was not followed through: ${(e as Error).message}`);
    }
  }
}

/**
 * Drain a client a cell holds unclaimed (AFK-3154): release it, so the
 * cell's agent removes its namespaces, and their volumes with them, at its
 * next poll. Only a hosted cell still joined, and only a client it doesn't
 * serve: one it serves moves away on its own Settings, which releases it.
 */
export async function releaseUnclaimed(cellId: string, clientId: string): Promise<"released" | "no-cell" | "serves"> {
  const cell = await getCell(cellId);
  if (!cell || cell.kind !== "hosted" || !stillJoined(cell)) return "no-cell";
  if ((await clientsOfCell(cellId)).some((c) => c.id === clientId)) return "serves";
  await releaseFromCell(cellId, clientId);
  wakeCell(cellId);
  return "released";
}

/** Forget a cell: its token is refused from now on, and its clients are left with no cell. */
export async function forget(cellId: string): Promise<boolean> {
  const served = await clientsOfCell(cellId);
  const changed = await forgetIdentity(cellId);
  if (changed) {
    forgetGatewayApplied(cellId);
    forgetGatewayTrades(cellId);
    forgetPollAnswers(cellId);
    forgetGatewayMemory(cellId);
    forgetAgentPods(cellId);
    forgetWebhookPaths(cellId);
    wakeCell(cellId);
    for (const c of served) await clientMoved({ clientId: c.id, from: cellId, to: null });
    nudge();
  }
  return changed;
}

// ---------------------------------------------------------------------------
// The Cells card.

export function cellState(cell: Pick<Cell, "lastSeenAt">, at = Date.now()): CellCard["state"] {
  if (!cell.lastSeenAt) return "new";
  return at - Date.parse(cell.lastSeenAt) > ONLINE_MS ? "offline" : "connected";
}

/** A Kubernetes-placed cell's sessions running and waiting (AFK-2627), as the Cells card shows them. */
function queueOf(cellId: string): { queue?: { running: number; waiting: number } } {
  const q = cellQueue(cellId);
  return q ? { queue: { running: q.running, waiting: q.waiting } } : {};
}

/**
 * Every joined cell as the Cells card shows it, with the chart this hub
 * names; `queue` is the ready sweep's, which the Cells card counts as
 * queued. Every room comes from `cellRooms`' one pass (AFK-2467), so a look
 * reads the same statements whatever the live Dos and however many cells.
 */
export async function cellsView(queue: QueueReading | null = null): Promise<{ cells: CellCard[]; chart: CellChart | null }> {
  const chart = namedChart();
  // The machine afk runs on, off a hub (AFK-1188): always connected, its
  // ceiling set here, serving every client.
  const [cells, clients, local] = await Promise.all([listCells(), clientsWithCells(), localCell()]);
  // What a cell holds unclaimed, named where this board knows the client (AFK-3154).
  const names = new Map(clients.map((c) => [c.id, c.name]));
  // Each account its gateway can't trade for, by name (AFK-15210): the accounts read only where a trade holds.
  const trades = new Map(cells.map((c) => [c.id, tradesHoldingIn(c.id)]));
  const accountNames = [...trades.values()].some((t) => t.length > 0) ? new Map((await listAccounts()).map((a) => [a.id, a.name])) : new Map<string, string>();
  const rooms = await cellRooms(local ? [local, ...cells] : cells, { queue, waitingIn: waitingSessionsIn, clients });
  const hosted = cells.map((c): CellCard => ({
    ...c,
    ...rooms.get(c.id)!,
    state: cellState(c),
    unclaimed: (c.unclaimed ?? []).map((u) => ({ ...u, name: names.get(u.clientId) ?? null })),
    sessionsRunning: sessionsRunningIn(c.id),
    ...queueOf(c.id),
    fenceShort: cellFenceShort(c.id),
    gatewayBehind: gatewayBehind(c.id),
    gatewayUnsynced: gatewayUnsynced(c.id),
    gatewayTrades: trades.get(c.id)!.map((t) => ({ ...t, account: accountNames.get(t.account) ?? t.account })),
    clusterLine: c.capabilities ? clusterLine(c.capabilities, cellPoolsOf(c.id)) : null,
    current: !chart || c.chartVersion === chart.version,
    refused: refusedChart(c.chartVersion, chart),
  }));
  if (!local) return { chart, cells: hosted };
  const room = rooms.get(local.id)!;
  const localCard: CellCard = {
    ...local,
    ...room,
    state: "connected",
    sessionsRunning: room.running.length,
    fenceShort: [],
    gatewayBehind: null,
    gatewayUnsynced: null,
    gatewayTrades: [],
    clusterLine: null,
    current: true,
    refused: null,
  };
  return { chart, cells: [localCard, ...hosted] };
}

/**
 * A cell's state as this server last heard its agent (AFK-3922), so a row
 * kept since an earlier read still says connected: the row's own stamp only
 * where this server hasn't heard the agent, and `new` while neither has.
 */
export function cellStateHeard(cell: Pick<Cell, "id" | "lastSeenAt">, at = Date.now()): CellCard["state"] {
  const heard = agentHeardWithin(cell.id, ONLINE_MS, at);
  return heard === null ? cellState(cell, at) : heard ? "connected" : "offline";
}

/**
 * The hosted cells' charts and states, with the chart this hub names: what
 * Releases shows of the cells, read without their rooms (AFK-2467). Given
 * the rows a kept reading holds (AFK-3922), it reads nothing, and each
 * state is as this server last heard the cell's agent.
 */
export async function cellsAtChart(rows?: Cell[]): Promise<{ cells: (Cell & { state: CellCard["state"] })[]; chart: CellChart | null }> {
  return { chart: namedChart(), cells: (rows ?? (await listCells())).map((c) => ({ ...c, state: cellStateHeard(c) })) };
}
