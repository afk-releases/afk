
export type { SessionSize } from "./types";

/**
 * Sessions in cells (AFK-639, H8 of AFK-805's plan): on a hub, every session
 * runs as an agent-sandbox Sandbox in the cell that serves its client.
 *
 * - **Dispatch.** A spawn, a wake or a revive becomes a `session` task to the
 *   cell's agent, which applies the session's Sandbox. Its runner, in the pod,
 *   reaches the hub only through the agent's runner forwarder, and pulls its
 *   input and controls (`runner-link.ts`), since a hub can't reach a cell.
 * - **The boot channel.** The Sandbox is given only a one-time ticket, which
 *   its runner trades here for its boot as it starts. The boot carries the
 *   session's token, its options and env relocated into the pod, and the
 *   files its credentials and account need (AFK-630's call, 14 Oct): a pod
 *   holds no OpenBao token and no JWT. The boot and its ticket are
 *   `pod-boot.ts`'s, which the guardrail manifest holds. Its pod is asked
 *   for at admission, and the trade is held until the cell's gateway carries
 *   the session's route (AFK-4498).
 * - **Admission by node (AFK-1292).** A session starts only where it fits a
 *   node its pool has or can still make (`packing.ts`), from the pools the
 *   agent reports from its chart: a Do in the burst pool, a conversation in
 *   the steady pool first, then burst. A Do leaves room for the reserve's
 *   conversations across both pools, so a conversation always starts. A
 *   cell that reports no pools is admitted by its one budget, as before.
 *   Sessions wait in afk for room, saying "waiting for room in ⟨cell⟩", and
 *   as Pending pods only for a node their pool is making, saying "waiting
 *   for a node in ⟨cell⟩": the boot ticket lasts the hub's whole wait for it.
 * - **The scheduler as the queue (AFK-2627).** Under a cell's Kubernetes
 *   placement none of that arithmetic runs: a conversation is handed over at
 *   once, a Do in afk's order while the Dos waiting there for a node ask
 *   less than one node of their pool gives (one Do where the pool can't
 *   grow, AFK-8991), and a landing's check at once. A session's pod
 *   then waits Pending, and its transcript says why from the pod's own state.
 *   Only its client's sessions pods hold a start in afk (AFK-7831, AFK-7832),
 *   since the namespace's quota refuses a pod before any priority class
 *   acts: a new Do short of the reserve, any other start once none is left,
 *   each behind the starts its class ranks ahead of it (`podRank`).
 * - **Orders as state.** Each poll the agent reports the Sandboxes it holds,
 *   and is told which to keep running, which to suspend and which to delete
 *   (`sandboxVerdicts`). A rest suspends, a revive resumes, a closed todo
 *   deletes, and a missed answer costs nothing.
 * - **Warm pools (AFK-966).** A conversation a person waits on starts from
 *   a pod already running where its client's pool has one ready: the agent
 *   claims it, and the claim puts its ticket on the pod. Each poll the hub
 *   orders each client's pools' size (`warmOrders`), inside the cell's
 *   reserve, so a Do is admitted as before: the pools people started most
 *   sessions in over the last week first, and none to a pool they started
 *   none in (AFK-4344). Dos, and every start no person waits on, start cold,
 *   and each start's `cell_start` event says which it was.
 * - **Room for a landing's check (AFK-1286).** A check's pod runs beside the
 *   sessions on the cell's node, outside their budget, so while the lander
 *   has one in a cell it counts against that budget as a session does: the
 *   warm pods give way to it, and no session starts into the room it needs.
 */

// Each part lives in a module of its own beside this one (AFK-5965); this module re-exports what it
// exported before, for its importers, the guardrail files among them.
export { booting, reportSessions, UNBOUND_HOLD_MS, unbound, warmHeld, warmReady, reportedHere, noteCellCluster, gatewayCells, sandboxesRunningIn, reportedSandboxSessions, cellGateway, cellEvals, cellRunsSessions, cellPoolsOf, cellFenceShort, noteBooting, booted } from "./session-state";
export type { Worker, Placement } from "./session-state";
export { SESSION_SIZES, parseProductSizes, doesDoWork, sizeFor, learnedSizeFor, warmPoolFor, forStart, warmPoolSize, podResources, clientOf, placementOf, largestHeld, sessionCap, clampedSize } from "./session-sizes";
export { cellUse, cellQueue, waitingSessionsIn, waitsForRoomIn, checksWaitingIn, PACED_MOST, landingLanded, pacedIn, checkWaitsForRoom, podSaidRoom, landingWaitsFrom, landingsMoved, aheadOfNew, dosAheadIn, podsLeftIn, podReserve, podsHold, podRank, podsAhead, sessionsRunningIn } from "./session-queue";
export { roomForDo, roomsAtTick, releaseDoRoom, PROMISE_MS, promiseDoRoom, roomHandedTo, dosAheadOf, neverHoldsDo, cellPools, placeByNode, everHolds, neverHeld, doSlots, AdmitTimedOut, StartEnded, startEnded, admit, released } from "./session-room";
export { warmPlan, warmPlanByNode, WARM_USE_WINDOW_MS, byPersonUse, warmOrders, cellImages } from "./session-warm";
export type { CellImages } from "./session-warm";
export { ASKED_AGAIN, sizedOf, issuedAfter, sandboxName, agentWebhookDown, podRefusal, dispatchToCell, RoomClock, podWaits, onPodWaits, askAgainOnRestart, untilHello } from "./session-dispatch";
export type { CellDispatch } from "./session-dispatch";
export { KEEP_ENDED_MS, KEEP_UNSAVED_MS, KEEP_DELETES_PER_POLL, sandboxVerdicts, judgeSandboxes, resizeOrders, recordResized, recordCellOomKills, onPodEnd, MOVE_FRESH_MS, recordPodEnds, movePressured, moveDiskFull } from "./session-pods";
export type { ResearchVerdict, PodMove } from "./session-pods";
