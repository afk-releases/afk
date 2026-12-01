/**
 * The jobs a Kiro session's shell calls leave running (AFK-10255), read by
 * its runner as the background tasks Claude Code reports of itself.
 *
 * Claude Code says what it runs in the background in
 * `system/background_tasks_changed`, which the hub reads into `liveTasks`:
 * whether a session is quiet, whether it rests, and what a rest records.
 * kiro-cli says nothing of the kind. On a POSIX shell its `execute_bash`
 * takes `run_in_background` by appending ` &` to the command, runs it as
 * `bash -c` in a process group of its own, and answers Exit Code 0 once the
 * shell's output closes (KAS 0.66.102, read in the runner image and in
 * production's Kiro transcripts of 22 and 23 Nov 2026). The job reparents
 * to the pod's PID 1, and ACP sends nothing while it runs or when it ends;
 * a `nohup … &` in a foreground call is the same.
 *
 * So the runner reads the processes itself, from `/proc`. A job is a process
 * group outside the runner's own tree, in the runner's own container (its
 * mount namespace, so a sidecar sharing the pod's process namespace is never
 * one), whose first process started while one of the session's `Bash` calls
 * was open: from its `tool_use` to its `tool_result`, give or take
 * {@link SLACK_MS}. That call names it. A process that was there before, or
 * that kiro-cli starts between calls, is no job. Where there is no `/proc`,
 * as on a Mac, nothing is read and nothing changes.
 *
 * Each change goes to the hub as `background_tasks_changed`, one
 * `local_bash` task per job, and a job that has ended wakes the session with
 * a prompt naming it, as Claude Code's own notice of a finished task does.
 *
 * Only erasable TypeScript here: the runner loads it under node's type
 * stripping.
 */
import { readdirSync, readFileSync, readlinkSync } from "node:fs";

/** How often a runner reads its session's jobs, beside each turn's end. */
export const KIRO_JOBS_MS = 10_000;

/** How far either side of a call's window a job's start may fall: `/proc`'s start and the runner's clock are read apart. */
export const SLACK_MS = 2_000;

/** How many calls' windows are kept: a job outlives its call, but not hundreds of them. */
const WINDOWS_KEPT = 500;

/** One process as `/proc` gives it. */
export interface ProcRow {
  pid: number;
  ppid: number;
  pgid: number;
  /** When it started, ms since the epoch. */
  startMs: number;
  /** In the reader's own container: the same mount namespace. */
  own: boolean;
}

/** One `Bash` call, open from its `tool_use` until its `tool_result`. */
export interface CallWindow {
  id: string;
  label: string;
  from: number;
  to: number | null;
}

/** One job: a process group the session's shell left running. */
export interface KiroJob {
  pgid: number;
  label: string;
}

/**
 * The jobs among `rows`: each process group outside `root`'s tree (and not
 * PID 1 or an ancestor of `root`), in the reader's own container, whose
 * earliest process started inside a call's window.
 */
export function jobsOf(rows: ProcRow[], root: number, windows: CallWindow[], slackMs: number = SLACK_MS): KiroJob[] {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const outside = (row: ProcRow): boolean => {
    // Walk up: a process beneath the root is the runner's, kiro-cli's or a call still running.
    const seen = new Set<number>();
    for (let at: ProcRow | undefined = row; at && !seen.has(at.pid); at = byPid.get(at.ppid)) {
      if (at.pid === root) return false;
      seen.add(at.pid);
    }
    return true;
  };
  const above = new Set<number>([1]);
  for (let at = byPid.get(root); at && !above.has(at.ppid); at = byPid.get(at.ppid)) above.add(at.ppid);
  const groups = new Map<number, ProcRow>();
  for (const row of rows) {
    if (!row.own || row.pid === root || above.has(row.pid) || !outside(row)) continue;
    const first = groups.get(row.pgid);
    if (!first || row.startMs < first.startMs) groups.set(row.pgid, row);
  }
  const jobs: KiroJob[] = [];
  for (const [pgid, first] of groups) {
    const call = windows.find((w) => first.startMs >= w.from - slackMs && (w.to === null || first.startMs <= w.to + slackMs));
    if (call) jobs.push({ pgid, label: call.label });
  }
  return jobs.sort((a, b) => a.pgid - b.pgid);
}

/** Every process `/proc` shows, or null where there is no `/proc` to read. */
export function readProcs(proc: string = "/proc"): ProcRow[] | null {
  let ownNs: string;
  let bootMs: number;
  let names: string[];
  try {
    ownNs = readlinkSync(`${proc}/self/ns/mnt`);
    const btime = /^btime (\d+)$/m.exec(readFileSync(`${proc}/stat`, "utf8"));
    if (!btime) return null;
    bootMs = Number(btime[1]) * 1000;
    names = readdirSync(proc);
  } catch {
    return null;
  }
  const rows: ProcRow[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`${proc}/${name}/stat`, "utf8");
      // The command sits in parentheses and may hold anything: the fields start after its last `)`.
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      // A zombie has exited, whether or not the pod's PID 1 ever reaps it.
      if (fields[0] === "Z" || fields[0] === "X") continue;
      // state ppid pgrp …, and starttime the 20th after the command, in clock ticks since boot (100 a second on Linux).
      const row: ProcRow = { pid: Number(name), ppid: Number(fields[1]), pgid: Number(fields[2]), startMs: bootMs + Number(fields[19]) * 10, own: false };
      try {
        row.own = readlinkSync(`${proc}/${name}/ns/mnt`) === ownNs;
      } catch {
        // Another user's process, or gone: not this container's to count.
      }
      rows.push(row);
    } catch {
      // Gone between the listing and the read.
    }
  }
  return rows;
}

type Message = { type?: string; message?: { content?: unknown } };

/** A `Bash` call's name for its job: the description the model gave it, or the start of its command. */
function labelOf(input: Record<string, unknown> | undefined): string {
  const description = typeof input?.description === "string" ? input.description.trim() : "";
  if (description) return description;
  const command = typeof input?.command === "string" ? input.command.trim().replace(/\s+/g, " ") : "";
  return command.length > 80 ? `${command.slice(0, 79)}…` : command || "a shell command";
}

/** One runner's reading of its session's jobs, from the messages it passes on and `/proc`. */
export class KiroJobs {
  private windows: CallWindow[] = [];
  private listed: KiroJob[] = [];
  private readonly root: number;
  private readonly now: () => number;
  private readonly read: () => ProcRow[] | null;

  constructor(opts: { root: number; now?: () => number; read?: () => ProcRow[] | null }) {
    this.root = opts.root;
    this.now = opts.now ?? Date.now;
    this.read = opts.read ?? (() => readProcs());
  }

  /** A message on its way to the hub: a `Bash` call's `tool_use` opens its window, and its `tool_result` closes it. */
  observe(message: unknown): void {
    const m = message as Message;
    const blocks = Array.isArray(m?.message?.content) ? (m.message!.content as Record<string, unknown>[]) : [];
    for (const b of blocks) {
      if (m.type === "assistant" && b?.type === "tool_use" && b.name === "Bash" && typeof b.id === "string") {
        this.windows.push({ id: b.id, label: labelOf(b.input as Record<string, unknown>), from: this.now(), to: null });
        if (this.windows.length > WINDOWS_KEPT) this.windows.splice(0, this.windows.length - WINDOWS_KEPT);
      } else if (m.type === "user" && b?.type === "tool_result") {
        const call = this.windows.find((w) => w.id === b.tool_use_id && w.to === null);
        if (call) call.to = this.now();
      }
    }
  }

  /**
   * Read the jobs now. `changed` is the message for the hub where the list
   * differs from the last one sent, and `ended` the jobs gone since then.
   * Where nothing can be read, nothing changes.
   */
  poll(): { changed: Record<string, unknown> | null; ended: KiroJob[] } {
    if (this.windows.length === 0 && this.listed.length === 0) return { changed: null, ended: [] };
    const rows = this.read();
    if (!rows) return { changed: null, ended: [] };
    const jobs = jobsOf(rows, this.root, this.windows);
    const key = (j: KiroJob) => `${j.pgid}:${j.label}`;
    const now = new Set(jobs.map(key));
    const ended = this.listed.filter((j) => !now.has(key(j)));
    const same = jobs.length === this.listed.length && ended.length === 0;
    this.listed = jobs;
    return { changed: same ? null : tasksMessage(jobs), ended };
  }
}

/** The jobs as Claude Code's `background_tasks_changed` carries its tasks. */
export function tasksMessage(jobs: KiroJob[]): Record<string, unknown> {
  return {
    type: "system",
    subtype: "background_tasks_changed",
    tasks: jobs.map((j) => ({ task_id: `kiro-job-${j.pgid}`, task_type: "local_bash", description: j.label })),
  };
}

/** The prompt that wakes a session once jobs it started have ended. */
export function endedPrompt(jobs: KiroJob[]): { type: "user"; message: { role: "user"; content: string }; parent_tool_use_id: null } {
  const names = jobs.map((j) => `"${j.label}"`).join(", ");
  const content =
    jobs.length === 1
      ? `afk: the background job ${names} you started has exited. Read its output or its log to see how it went, then carry on.`
      : `afk: the background jobs ${names} you started have exited. Read their output or their logs to see how they went, then carry on.`;
  return { type: "user", message: { role: "user", content }, parent_tool_use_id: null };
}
