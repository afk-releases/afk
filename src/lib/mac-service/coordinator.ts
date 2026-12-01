import type { ClockSpec } from "../clock";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { getClient, listClients } from "../store/bound/clients";
import { addMac, getMac, getMacJob, listDeviceClients, setDeviceClient, liveMacJobs, listMacs, macJobsEndedSince, macJobsUnnamed, pruneMacJobs, reportMac, touchMac, updateMacJob, dispatchMacJob, createMacJob, setMacDraining } from "../store/bound/macs";
import { getTodo } from "../store/bound/products";
import { getSession } from "../store/bound/sessions";
import { stillJoined } from "../dial-out/identity";
import { forgetIdentity } from "./joining";
import { leasesRefused, poolForSession, servedOnFor, whereServedIsSet } from "./device-clients";
import { mailbox, type Answered, type TaskAnswer } from "../dial-out/mailbox";
import { nudge } from "../live";
import { vmEgressFor } from "./vm-egress";
import { recordKit } from "../journey-kit";
import { macState, ordinal, place, placeInLine, slotsTaken, waitingFor, whyNoMacCanTake } from "./placement";
import { JOB_ENDED, MAC_LOST, MAC_ROLE_NAMES, printerKey, printerOn, tillOn, type Mac, type MacJob, type MacJobKind, type MacJobNeeds, type MacJobState, type MacNetworkDevice, type MacReport, type MacAction, type MacCommand, type MacJobSpecOf, type MacTasks, type MacHelloAnswer } from "./types";
import { log } from "../log";

/**
 * The Mac service's coordinator (AFK-646, P18 of AFK-634's plan), in afk's
 * server for now and in the cluster later. It keeps the queue in the store,
 * places each job on a Mac (`placement.ts`), and hands it over when that
 * Mac's agent next polls. An agent connects out: it says hello with what its
 * Mac has, then long-polls for work and reports back over HTTP, so afk can
 * restart under it and nothing is lost but a poll.
 *
 * What is in memory here is only what a restart may drop: the stops sent and
 * who is watching a job. Who is waiting on a poll and the short commands
 * (start a stream, install an app), which a restart fails anyway, are the
 * mailbox's (`dial-out/mailbox.ts`), which the cells' coordinator shares.
 */

/** A command an agent's poll hands it. */
export type AgentCommand = MacCommand;

const POLL_HOLD_MS = 25_000;
/** A Mac gone this long with work on it has that work ended. */
const LOST_MS = 2 * 60_000;
const KEEP_ENDED_MS = 7 * 24 * 60 * 60_000;

const box = mailbox<AgentCommand>("macs", {
  couldNot: "the Mac said it could not",
  timedOut: (action, ms) => `the Mac did not answer ${action} in ${Math.round(ms / 1000)}s`,
});

const g = globalThis as unknown as {
  __afkMacCoordinator?: {
    stopsSent: Set<string>;
    jobWatchers: Map<string, Set<() => void>>;
    placing: Promise<void>;
    leasedListeners: Map<string, (job: MacJob) => void>;
    endedListeners: Map<string, (job: MacJob) => void>;
  };
};
const state = (g.__afkMacCoordinator ??= {
  stopsSent: new Set(),
  jobWatchers: new Map(),
  placing: Promise.resolve(),
  leasedListeners: new Map(),
  endedListeners: new Map(),
});
// A state kept from before these fields were added.
state.leasedListeners ??= new Map();
state.endedListeners ??= new Map();

/**
 * Be told when a simulator lease comes up, wherever it was asked for: how a
 * session's screens and relay learn of a lease a script took (`simulators.ts`).
 */
export function onLeased(name: string, listener: (job: MacJob) => void): void {
  // By name, so a module reloaded in development replaces its listener.
  state.leasedListeners.set(name, listener);
}

/**
 * Be told when a job ends, however it ended: its Mac's report, a hello that
 * no longer has it, the sweep, a forget. How a session learns that a lease it
 * holds has gone (AFK-681).
 */
export function onEnded(name: string, listener: (job: MacJob) => void): void {
  state.endedListeners.set(name, listener);
}

function wakeMac(macId: string): void {
  box.wake(macId);
}

function jobChanged(jobId: string): void {
  const watching = state.jobWatchers.get(jobId);
  if (watching) for (const tell of [...watching]) tell();
  nudge();
}

const now = () => new Date().toISOString();

/** The agent's own source, which the coordinator serves, and its version: a hash of it. */
export function agentSource(): { source: string; version: string } {
  const source = readFileSync(path.join(/*turbopackIgnore: true*/ process.cwd(), "mac-agent", "agent.mts"), "utf8");
  return { source, version: createHash("sha256").update(source).digest("hex").slice(0, 12) };
}

/**
 * An agent's hello: what its Mac has now, and the jobs it is still running.
 * Anything this Mac was given that the agent no longer has (it restarted)
 * ends here, so a slot is never held by work nobody is doing. The other way
 * round, a job the agent still runs that afk has ended without telling it
 * (the sweep, while afk was down for an install; a forget) is named in
 * `ended` and sent a stop (AFK-798): otherwise its companion serves on, and
 * the agent, never idle, never updates.
 *
 * `kept` is the builds and tests the agent holds files for; `unnamed` answers
 * those of them no session can name any more, for it to remove (AFK-872).
 * Only a job this board has a row for, on this Mac, is ever named: a second
 * agent sharing the Mac's folder with another board gets none of its files.
 */
export async function hello(
  macId: string,
  report: MacReport,
  running: string[],
  kept: string[] = [],
): Promise<Omit<MacHelloAnswer, "gone">> {
  const known = await getMac(macId);
  if (!stillJoined(known)) throw new Error("this Mac was forgotten from afk's pool: join it again with Add a Mac…");
  if (!known) await addMac(macId, report.name);
  await reportMac(macId, report);
  // A poll still held for it is a dead agent's (AFK-1794): it ends here, handed nothing.
  box.hello(macId);
  const still = new Set(running);
  const live = new Set<string>();
  for (const job of await liveMacJobs()) {
    if (job.macId !== macId) continue;
    live.add(job.id);
    if (!job.dispatchedAt || still.has(job.id)) continue;
    await endJob(job, job.kind === "simulator" && job.state === "leased" ? "released" : "failed", MAC_LOST.restarted);
  }
  const ended = running.filter((id) => !live.has(id));
  // An agent from before AFK-798 reads no `ended`, but it does obey a stop.
  for (const jobId of ended) tellMac(macId, { type: "stop", jobId });
  void placeQueued();
  const unnamed = await macJobsUnnamed(macId, kept);
  return { macId, agentVersion: agentSource().version, ended, unnamed };
}

// ---------------------------------------------------------------------------
// The agent's poll and reports.

/**
 * What the Mac is to do next, held up to 25 s while there is nothing.
 *
 * `held` is the tasks the agent holds as it polls (AFK-1794). A task handed
 * in an earlier poll's answer that it has never held went in an answer that
 * never reached it (a dead agent's poll took it), and is handed again
 * (AFK-4589); one it held and doesn't now fails rather than waiting out its
 * timeout. An agent that predates the list sends none, and its tasks wait
 * as before.
 */
export async function poll(macId: string, holdMs = POLL_HOLD_MS, held?: string[]): Promise<AgentCommand[]> {
  if (held) {
    const { failed, again } = box.lost(macId, new Set(held), (action) => `the Mac's agent restarted before it ran this ${action}, and lost it: nothing finished it, so it can be asked again`);
    for (const { taskId, action, handedMs } of again) log.warn("macs", `${macId}: handed ${action} ${taskId} again: no held list named it since its answer went ${(handedMs / 1000).toFixed(1)} s ago, so that answer never reached the agent`);
    for (const { taskId, action } of failed) log.warn("macs", `${macId}: its agent no longer holds ${action} ${taskId}, so it was lost`);
  }
  await touchMac(macId, new Date(Date.now() - LOST_MS).toISOString());
  // Its jobs to run or stop come first, from the store; then what it was told.
  return box.poll(macId, holdMs, async () => {
    const out: AgentCommand[] = [];
    for (const job of await liveMacJobs()) {
      if (job.macId !== macId) continue;
      if (job.state === "running" && !job.dispatchedAt) {
        const sent = await dispatchMacJob(job.id, macId);
        if (sent) out.push({ type: "run", job: await withEgress(sent) });
      } else if (job.stopRequestedAt && !state.stopsSent.has(job.id)) {
        state.stopsSent.add(job.id);
        out.push({ type: "stop", jobId: job.id });
      }
    }
    return out;
  });
}

/**
 * A build or test as it goes to its Mac, with what its VM may reach (AFK-2502), and a journey's recording with afk's kit (AFK-1864), read now rather than stored. A Do's
 * environment's agent (AFK-1683) gets its VM's list too, for its product, and the join code this hub mints for that
 * environment alone, here at the hand-over, so no code is ever stored.
 */
async function withEgress(job: MacJob): Promise<MacJob> {
  if (job.kind === "agent") {
    const spec = job.spec as unknown as MacJobSpecOf["agent"];
    const { mintEnvironmentJoinCode } = await import("../gateway/environment-token");
    const egress = await vmEgressFor({ repo: { slug: spec.environment.product } });
    return { ...job, spec: { ...spec, code: mintEnvironmentJoinCode(spec.environment.host).code, egress } } as unknown as MacJob;
  }
  if (job.kind !== "build" && job.kind !== "test") return job;
  const spec = job.spec as unknown as MacJobSpecOf["build"];
  // A journey's recording takes afk's kit with it, read now from afk's own plugin (AFK-1864).
  const kit = spec.journey?.record ? { kit: await recordKit() } : {};
  return { ...job, spec: { ...spec, egress: await vmEgressFor(spec), ...kit } } as MacJob;
}


/**
 * The most of a job's log its row keeps, in characters: the tail a session reads, rewritten at each
 * report, every 5 s while the job runs, so the store writes no build's whole log over and over. The
 * whole log stays on its Mac, fetched as the job's `log` file (`files.ts`, AFK-8995); the agent sends
 * no more than this (`tail` in agent.mts).
 */
export const JOB_LOG_TAIL = 64_000;

/** What a job's report says of its memory (AFK-9846): its high-water on the Mac, and in a VM the guest's own use, in MiB. */
export const MEMORY_KEYS = ["memoryPeakMib", "guestPeakMib"] as const;

/**
 * A job's result as afk keeps it: a memory reading only as a finite number
 * at or above 0, anything else in its place dropped, so a job with none
 * reads as unread (AFK-9846).
 */
export function readResult(result: Record<string, unknown>): Record<string, unknown> {
  const out = { ...result };
  for (const key of MEMORY_KEYS) {
    const v = out[key];
    if (key in out && !(typeof v === "number" && Number.isFinite(v) && v >= 0)) delete out[key];
  }
  return out;
}

/** An agent says how a job is going: leased, done, failed, released; with its log's tail and its result. */
export async function reportJob(
  macId: string,
  r: { jobId: string; state?: MacJobState; log?: string; result?: Record<string, unknown>; error?: string },
): Promise<MacJobState> {
  const job = await getMacJob(r.jobId);
  if (!job || job.macId !== macId) throw new Error(`job ${r.jobId} is not this Mac's`);
  if (JOB_ENDED.has(job.state)) return job.state;
  const patch: Parameters<typeof updateMacJob>[1] = {};
  if (r.log !== undefined) patch.log = r.log.slice(-JOB_LOG_TAIL);
  if (r.result !== undefined) patch.result = { ...(job.result ?? {}), ...readResult(r.result) };
  if (r.error !== undefined) patch.error = r.error;
  if (r.state && r.state !== job.state) {
    patch.state = r.state;
    if (JOB_ENDED.has(r.state)) {
      patch.endedAt = now();
      state.stopsSent.delete(job.id);
    }
  }
  // Only while the job is still live (AFK-654): a hello, a forget or the
  // sweep may have ended it since the read above, and a late report must not
  // bring it back as running or leased.
  const updated = await updateMacJob(job.id, patch, "live");
  if (!updated) {
    state.stopsSent.delete(job.id);
    return (await getMacJob(job.id))?.state ?? job.state;
  }
  jobChanged(job.id);
  if (updated?.state === "leased" && job.state !== "leased") {
    for (const tell of state.leasedListeners.values()) tell(updated);
    if (updated.kind === "simulator") void fenceSession(updated.sessionId);
  }
  if (patch.endedAt) {
    for (const tell of state.endedListeners.values()) tell(updated);
    void placeQueued();
  }
  return updated.state;
}

/** A command's answer from an agent. Only the Mac it was asked of may answer it (AFK-1095). */
export function reportTask(macId: string, taskId: string, r: TaskAnswer): Answered {
  return box.answer(macId, taskId, r);
}

/** Ask a Mac to do something short and say how it went: install an app, start a stream. */
export function askMac<A extends MacAction>(macId: string, action: A, args: MacTasks[A]["args"], timeoutMs = 120_000): Promise<MacTasks[A]["result"]> {
  // What the agent answers is off the wire: the catalogue says what the newest agent answers.
  return box.ask<MacTasks[A]["result"]>(macId, action, timeoutMs, (taskId) => ({ type: "task", taskId, action, args }) as MacCommand);
}

/** Hand a Mac a command with no answer expected. */
export function tellMac(macId: string, command: AgentCommand): void {
  box.tell(macId, command);
}

// ---------------------------------------------------------------------------
// Jobs.

/**
 * Queue a job, or refuse it at once where no Mac in the pool could ever take
 * it, saying what is missing against what the pool has (AFK-630, 9 Oct). The
 * pool is as the job's session may see it (AFK-4143): its tills and printers
 * only those that serve the session's client.
 */
export async function submit<K extends MacJobKind>(job: {
  kind: K;
  sessionId: string | null;
  label: string;
  needs: MacJobNeeds;
  spec: MacJobSpecOf[K];
}): Promise<MacJob> {
  const why = whyNoMacCanTake(await poolForSession(await listMacs(), job.sessionId), job.kind, job.needs);
  if (why) throw new Error(job.kind === "till" || job.kind === "printer" ? `${why}; ${whereServedIsSet(job.kind)}` : why);
  // Stored as the agent reads it; a stored spec is read back tolerantly, as older rows have it.
  const made = await createMacJob({ ...job, spec: { ...job.spec }, todoRef: job.sessionId ? await todoRefOf(job.sessionId) : null });
  await placeQueued();
  return (await getMacJob(made.id))!;
}

async function todoRefOf(sessionId: string): Promise<string | null> {
  const session = await getSession(sessionId);
  if (!session || session.altitude !== "todo") return null;
  return (await getTodo(session.attachId))?.ref ?? null;
}

/**
 * Place what can be placed now. One pass at a time. A printer or till lease
 * is the session's the moment it is placed: there is nothing for its Mac to
 * start, only prints, installs and screenshots to send it later, so it never
 * goes to the agent as a job.
 */
export function placeQueued(): Promise<void> {
  const run = state.placing.then(async () => {
    const jobs = await liveMacJobs();
    const macs = await listMacs();
    for (const { jobId, macId } of place(macs, jobs, Date.now(), await servedOnFor(jobs))) {
      const job = jobs.find((j) => j.id === jobId);
      if (job?.kind === "printer") {
        const mac = macs.find((m) => m.id === macId)!;
        const printer = printerOn(mac, job.needs.printer ?? "");
        const leased = await updateMacJob(jobId, { state: "leased", macId, startedAt: now(), result: { printer: printer?.name ?? job.needs.printer, ...printerWays(printer) } }, "queued");
        if (leased) {
          jobChanged(jobId);
          void fenceSession(job.sessionId);
        }
        continue;
      }
      if (job?.kind === "till") {
        const mac = macs.find((m) => m.id === macId)!;
        const till = tillOn(mac, job.needs.till ?? "");
        const result = { till: till?.name ?? job.needs.till, device: till?.id ?? null, ...(till?.model ? { model: till.model } : {}) };
        const leased = await updateMacJob(jobId, { state: "leased", macId, startedAt: now(), result }, "queued");
        if (leased) jobChanged(jobId);
        continue;
      }
      // Only a job still queued (AFK-654): `jobs` is a snapshot, and a stop
      // or a forget may have ended it since; placing it anyway would bring a
      // cancelled job back running and holding a slot.
      if (!(await updateMacJob(jobId, { state: "running", macId, startedAt: now() }, "queued"))) continue;
      jobChanged(jobId);
      wakeMac(macId);
    }
  });
  state.placing = run.catch((e) => log.error("mac-service", "placing failed", e));
  return state.placing;
}

/** How a printer takes a print: through CUPS (`lp`), raw on a socket, or both. */
function printerWays(p: MacNetworkDevice | null): Record<string, unknown> {
  if (!p) return {};
  return { ways: [...(p.destination ? ["lp"] : []), ...(p.host && p.port ? ["raw"] : [])], ...(p.model ? { model: p.model } : {}) };
}

/** A lease is given back; anything else is cancelled or failed. */
const isLease = (job: MacJob) => job.kind === "simulator" || job.kind === "printer" || job.kind === "till";

/**
 * End a job, only while it is in the state the caller read (AFK-654): never
 * one already ended, so the first end's state and error stand. Whether it
 * ended here.
 */
async function endJob(job: MacJob, to: MacJobState, error: string | null, guard: Parameters<typeof updateMacJob>[2] = "live"): Promise<boolean> {
  const ended = await updateMacJob(job.id, { state: to, endedAt: now(), ...(error ? { error } : {}) }, guard);
  if (!ended) return false;
  state.stopsSent.delete(job.id);
  jobChanged(job.id);
  for (const tell of state.endedListeners.values()) tell(ended);
  if (job.kind === "printer") void fenceSession(job.sessionId);
  return true;
}

/**
 * What a session's lease users may reach (AFK-1005): the raw printers it
 * holds leases on, as its Macs report them. Sent to each Mac holding one of
 * its simulator leases whose leases run as lease users, whenever either
 * changes: a printer leased or given back, a simulator leased. Its agent
 * adds them to that session's pf anchor, beside its own allow-list.
 */
export async function fenceSession(sessionId: string | null): Promise<void> {
  if (!sessionId) return;
  try {
    const jobs = (await liveMacJobs()).filter((j) => j.sessionId === sessionId && j.state === "leased" && j.macId);
    const macs = await listMacs();
    const printers: { host: string; port: number }[] = [];
    for (const j of jobs) {
      if (j.kind !== "printer") continue;
      const mac = macs.find((m) => m.id === j.macId);
      const p = mac ? printerOn(mac, j.needs.printer ?? "") : null;
      if (p?.host && p.port) printers.push({ host: p.host, port: p.port });
    }
    const refused: string[] = [];
    for (const macId of new Set(jobs.filter((j) => j.kind === "simulator").map((j) => j.macId!))) {
      const mac = macs.find((m) => m.id === macId);
      if (!mac?.leaseUsers) continue;
      await askMac(macId, "fence", { sessionId, printers }).catch((e: Error) => {
        log.error("mac-service", `fencing ${sessionId} on ${macId}`, e.message);
        refused.push(`${mac.name}: ${e.message}`);
      });
    }
    // Where a Mac refused, each printer lease says so, as print_on and mac_job show it, rather than the session's app finding the printer unreachable unexplained (AFK-8995).
    const fence = refused.length ? `the session's simulators can't reach its printers, so an app on one can't print: ${refused.join("; ")}` : undefined;
    for (const j of jobs) {
      if (j.kind !== "printer" || j.result?.fence === fence) continue;
      const { fence: _was, ...rest } = j.result ?? {};
      await updateMacJob(j.id, { result: fence ? { ...rest, fence } : rest }, "live");
    }
  } catch (e) {
    log.error("mac-service", `fencing ${sessionId}`, (e as Error).message);
  }
}

/**
 * Give a job up: one still queued ends here; one running or leased is asked
 * to stop, and ends when its Mac says so.
 */
export async function stopJob(jobId: string): Promise<MacJob | null> {
  let job = await getMacJob(jobId);
  if (!job || JOB_ENDED.has(job.state)) return job;
  if (job.state === "queued" || !job.dispatchedAt) {
    // Ends here only while still undispatched (AFK-654): placement or a poll
    // may have moved it since the read; then read it again and stop it the
    // way it now stands.
    const ended = await endJob(job, isLease(job) && job.state !== "queued" ? "released" : "cancelled", null, "undispatched");
    if (ended) void placeQueued();
    else job = await getMacJob(jobId);
  }
  if (!job || JOB_ENDED.has(job.state)) return job;
  if (job.dispatchedAt) {
    await updateMacJob(job.id, { stopRequestedAt: now() });
    wakeMac(job.macId!);
  }
  return getMacJob(jobId);
}

/** Wait until a job satisfies `done`, or the time is up; the job as it then stands. */
export async function awaitJob(jobId: string, done: (job: MacJob) => boolean, timeoutMs: number): Promise<MacJob | null> {
  let job = await getMacJob(jobId);
  if (!job || done(job)) return job;
  return new Promise((resolve) => {
    let watchers = state.jobWatchers.get(jobId);
    if (!watchers) state.jobWatchers.set(jobId, (watchers = new Set()));
    const finish = () => {
      clearTimeout(timer);
      watchers!.delete(check);
      if (watchers!.size === 0) state.jobWatchers.delete(jobId);
      resolve(job);
    };
    const check = () => {
      void getMacJob(jobId).then((j) => {
        job = j;
        if (!j || done(j)) finish();
      });
    };
    const timer = setTimeout(finish, timeoutMs);
    watchers.add(check);
  });
}

/** A queued job's place in line, in words: "next for a simulator", "2nd for a build slot". */
/** What a waiting job's place in line is read from: the live jobs and the pool, read once for a list of jobs (AFK-1744). */
export interface Line {
  live: MacJob[];
  macs: Mac[];
}

export async function readLine(): Promise<Line> {
  return { live: await liveMacJobs(), macs: await listMacs() };
}

export async function lineOf(job: MacJob, line?: Line): Promise<string> {
  const { live, macs } = line ?? (await readLine());
  const n = placeInLine(job, live);
  const any = macs.some((m) => macState(m) === "connected");
  if (!any) return "waiting for a Mac to connect";
  return `${ordinal(n)} for ${waitingFor(job)}`;
}

// ---------------------------------------------------------------------------
// The pool, as the Macs card shows it.

export interface MacCardJob {
  id: string;
  kind: MacJobKind;
  label: string;
  todoRef: string | null;
  state: MacJobState;
  /** When it started (running, leased) or was asked for (waiting). */
  since: string;
  /** A waiting job's place in line, in words. */
  line: string | null;
}

export interface MacCard {
  id: string;
  name: string;
  model: string | null;
  memoryGb: number | null;
  state: "connected" | "draining" | "offline";
  lastSeenAt: string | null;
  slots: { builds: { taken: number; total: number }; sims: { taken: number; total: number } };
  xcodes: string[];
  runtimes: string[];
  running: MacCardJob[];
  waiting: MacCardJob[];
  /**
   * Printers and tills on its network, in words: "HP ENVY 4520 series", "Test iPhone · iPhone 15",
   * each with the client it serves (AFK-4143), null where nobody has set one.
   */
  network: { kind: "printer" | "till"; name: string; model: string | null; clientId: string | null }[];
  /** Its roles, in words: "VM host", "simulator host" (AFK-1005). */
  roles: string[];
  /** Its simulator leases run as one-shot lease users. */
  leaseUsers: boolean;
  /** Each role it can't run now, in words, with why (AFK-2550): "VM host: its VM runner … does not answer"; and its Appium, apart (AFK-5012). */
  unready: string[];
}

/** A client a device may serve, as the Macs card offers it (AFK-4143). */
export interface MacCardClient {
  id: string;
  name: string;
}

export async function poolView(): Promise<{ macs: MacCard[]; clients: MacCardClient[] }> {
  const [macs, jobs, deviceClients, allClients] = await Promise.all([listMacs(), liveMacJobs(), listDeviceClients(), listClients()]);
  const served = new Map(deviceClients.map((d) => [`${d.macId}\0${d.kind}\0${d.key}`, d.clientId]));
  const clients = allClients.map((c) => ({ id: c.id, name: c.name }));
  const queued = jobs.filter((j) => j.state === "queued");
  const cardJob = (j: MacJob): MacCardJob => ({
    id: j.id,
    kind: j.kind,
    label: j.label,
    todoRef: j.todoRef,
    state: j.state,
    since: j.startedAt ?? j.createdAt,
    line: j.state === "queued" ? `${ordinal(placeInLine(j, jobs))} for ${waitingFor(j)}` : null,
  });
  return {
    macs: macs.map((m) => {
      const taken = slotsTaken(m.id, jobs);
      return {
        id: m.id,
        name: m.name,
        model: m.model,
        memoryGb: m.memoryGb,
        state: macState(m),
        lastSeenAt: m.lastSeenAt,
        slots: { builds: { taken: taken.builds, total: m.buildSlots }, sims: { taken: taken.sims, total: m.simSlots } },
        // A VM host lists an image beside the host's own Xcode of its version (AFK-5063): one word for both.
        xcodes: [...new Set(m.xcodes.map((x) => `Xcode ${x.version}`))],
        runtimes: m.runtimes.map((r) => `${r.platform} ${r.version}`),
        running: jobs.filter((j) => j.macId === m.id && (j.state === "running" || j.state === "leased")).map(cardJob),
        // A waiting job shows under each Mac that could take it.
        waiting: queued.filter((j) => canWaitOn(m, j)).map(cardJob),
        network: m.network.map((d) => ({
          kind: d.kind,
          name: d.name,
          model: d.model ?? null,
          clientId: served.get(`${m.id}\0${d.kind}\0${printerKey(d.name)}`) ?? null,
        })),
        roles: m.roles.map((r) => MAC_ROLE_NAMES[r]),
        leaseUsers: m.leaseUsers,
        unready: [
          ...m.roles.filter((r) => m.unready?.[r]).map((r) => `${MAC_ROLE_NAMES[r]}: ${m.unready![r]}`),
          // Its Appium apart from the rest of the simulator role (AFK-5012), said only while that role can run otherwise.
          ...(m.roles.includes("simulator") && !m.unready?.simulator && m.unready?.appium ? [`${MAC_ROLE_NAMES.simulator} for Appium leases: ${m.unready.appium}`] : []),
          // A failed upkeep of its root parts (AFK-2892), whatever its roles read.
          ...(m.unready?.upkeep ? [`Host upkeep: ${m.unready.upkeep}`] : []),
        ],
      };
    }),
    clients,
  };
}

function canWaitOn(mac: Mac, job: MacJob): boolean {
  return whyNoMacCanTake([mac], job.kind, job.needs) === null;
}

export async function drain(macId: string, draining: boolean): Promise<void> {
  await setMacDraining(macId, draining);
  if (!draining) void placeQueued();
}

/**
 * Set the client a till or printer on this Mac serves, or none (AFK-4143):
 * the device by its kind and its name there, as the Macs card shows it. What
 * it served before, or why it can't be set.
 */
export async function serveDevice(
  macId: string,
  device: { kind: MacNetworkDevice["kind"]; name: string },
  clientId: string | null,
): Promise<{ device: MacNetworkDevice; before: string | null } | { refused: string }> {
  const mac = await getMac(macId);
  if (!mac || mac.forgottenAt) return { refused: "no such Mac in the pool" };
  const found = device.kind === "till" ? tillOn(mac, device.name) : printerOn(mac, device.name);
  if (!found) return { refused: `${mac.name} has no ${device.kind} named ${device.name}` };
  if (clientId && !(await getClient(clientId))) return { refused: "no such client" };
  const before = await setDeviceClient(macId, found.kind, found.name, clientId);
  await endRefusedLeases();
  nudge();
  return { device: found, before };
}

/**
 * End every till and printer lease, queued or leased, whose device no longer
 * serves its session's client (AFK-4143): after a change of owner, and at
 * each sweep, so the first after a boot ends what an older afk let through.
 */
async function endRefusedLeases(): Promise<void> {
  for (const { job, why } of await leasesRefused(await listMacs(), await liveMacJobs())) {
    await endJob(job, job.state === "leased" ? "released" : "cancelled", why);
  }
}

/**
 * Forget a Mac: its token stops working, its live work ends, and what was
 * queued for it waits for another Mac or is given up where none could take it.
 */
export async function forget(macId: string): Promise<boolean> {
  if (!(await forgetIdentity(macId))) return false;
  for (const job of await liveMacJobs()) {
    if (job.macId === macId) await endJob(job, job.state === "leased" ? "released" : "failed", MAC_LOST.forgotten);
  }
  const left = await listMacs();
  for (const job of await liveMacJobs()) {
    if (job.state === "queued" && whyNoMacCanTake(left, job.kind, job.needs)) await endJob(job, "cancelled", "no Mac left in the pool can take it", "queued");
  }
  wakeMac(macId);
  return true;
}

// ---------------------------------------------------------------------------
// The sweep.

/**
 * Every 15 s: a Mac gone two minutes has its work ended, so its slots and
 * its sessions are not held by a Mac that is not coming back soon; jobs that
 * ended a week ago are dropped; and whatever can be placed is.
 */
export async function sweepMacService(at = Date.now()): Promise<void> {
  const macs = await listMacs();
  const lost = new Set(macs.filter((m) => !m.lastSeenAt || at - Date.parse(m.lastSeenAt) > LOST_MS).map((m) => m.id));
  for (const job of await liveMacJobs()) {
    if (job.macId && lost.has(job.macId) && job.state !== "queued") {
      await endJob(job, job.state === "leased" ? "released" : "failed", MAC_LOST.offline);
    }
  }
  await pruneMacJobs(new Date(at - KEEP_ENDED_MS).toISOString());
  await endRefusedLeases();
  await placeQueued();
}

/** The coordinator's clock: at once, then every 15 s. */
export const macServiceClock: ClockSpec = {
  name: "Mac service sweep",
  everyMs: 15_000,
  first: "now",
  tick: () => sweepMacService(),
};

/** Recently ended jobs, for a session's tools and the card's history. */
export { macJobsEndedSince };
