/**
 * A scripted Claude Code CLI (AFK-1369): what a pod's runner starts in place
 * of the real one for a session on a `scripted` Claude account, so a fixture
 * session in afk-integration costs nothing and needs no Claude key at all.
 *
 * It speaks the CLI's side of the Agent SDK's stream (`--input-format
 * stream-json --output-format stream-json`): it answers the SDK's control
 * requests, and for each user message runs one turn, emitting the `system`
 * init, `assistant` and `user` messages and the `result` a real CLI would,
 * so the hub sees an ordinary session. It calls no model. Its tool calls go
 * to the session's MCP servers as the real CLI's do: over HTTP to an `http`
 * server named in `--mcp-config`, such as the runner's own relay for the
 * harness, and to a `stdio` one, such as the session's `playwright`, on the
 * stdin of the process its `command`, `args` and `env` name, which the CLI
 * starts at the first call to it and ends with itself (AFK-10489).
 *
 * What it does is its script: the first fenced block marked `afk-script` in
 * the session's system prompt or its user message, which on a Do is the
 * todo's body in its briefing. Where neither carries one, it is the script
 * a fixture board's seed keyed by the user message's text, in the file
 * `AFK_SCRIPTED_SCRIPTS` names (AFK-1859), so a journey's prompt reads as a
 * person's words, or by words it contains, under a key `contains:<words>`
 * (AFK-7220), for a message, such as a role's routed one, that names a ref. The block is JSON: an array of steps for the
 * first turn, or `{ "turns": [[…], […]] }`, one array per turn, each later
 * turn taking the next. A step is `{ "say": "…" }`, assistant text, or
 * `{ "tool": "close_todo", "input": { … } }`, a call to a harness tool
 * (`"server"` names another MCP server, over HTTP or stdio alike, so
 * `{ "tool": "browser_navigate", "server": "playwright", "input": { "url": "…" } }`
 * opens a page in the session's own browser, which shows in its Screens;
 * a call to any server but the harness is first offered to the SDK's
 * PreToolUse hooks, as a real CLI's is, so a deny is its result), made as a Bash call to
 * `afk-tool <tool>` with its input in a quoted heredoc ({@link toolCommand})
 * where the session was handed no harness server (AFK-7502), or `{ "limit": { "until": "<ISO>" } }`,
 * a subscription's usage window used up until then (AFK-1230): before
 * `until` the turn ends there on a `rate_limit` refusal, as a real CLI's
 * does, and from `until` on the step passes, so a session revived after the
 * reset carries on with the steps after it. `{ "apiError": { "status": 400,
 * "kind": "unknown", "text": "API Error: 400 invalid base64 image data" } }`
 * ends the turn there on the provider's refusal (AFK-12823): the error kind
 * and text on the synthetic message, and the status as the result's
 * `api_error_status`, as a real CLI writes a refusal it met. It is not a turn
 * it ran either, so every message meets it again. `{ "allocate": { "mib": N,
 * "seconds": S } }` grows the CLI's memory by N MiB, every page of it
 * written, and holds it S seconds (300 by default) before letting it go
 * (AFK-2624): how a scripted Do is made to outgrow its pod on cue, to be
 * OOM-killed, evicted or throttled. `{ "replay": { "samples": [[s, cgroup, rss, cpu], …],
 * "delay": D } }` plays a recorded life back sample by sample (AFK-2629):
 * after D seconds holding nothing, each sample, for its `s` seconds, holds
 * anonymous memory to the smaller of its `cgroup` and `rss` MiB (`rss`
 * where `cgroup` is null), less what the CLI holds itself, as page cache
 * the rest of `cgroup` in a file in the working directory, written and
 * re-read each minute, and burns its `cpu` CPU-seconds on worker threads:
 * how a scripted Do loads a node as a real one did, from the figures
 * `resource_samples` keeps (`deploy/local/replay-profiles.json`, which
 * `deploy/local/replay.sh` plays on the local sample). `{ "shell": "<command>" }` runs the
 * command with `/bin/sh -c` in the session's working directory (AFK-4351),
 * as a real CLI's Bash tool would, with `AFK_SCRIPTED_REF` set to the ref
 * its briefing names it by, so a script can push under its own `s/<ref>/`:
 * how a fixture session commits, pushes and lands with no model. Its result
 * is `{ code, stdout, stderr }`, for later steps to name. With `"hooked": true` it is
 * first offered to the SDK's PreToolUse hooks as Bash, as a real CLI's call is,
 * and a deny is its result, unrun (AFK-7613): how a copy drives afk's deny list.
 * `{ "write": { "file_path": "…", "content": "…" } }` is a Write, offered to
 * the PreToolUse hooks for it as a real CLI offers one, and written, relative
 * to the session's working directory, only where no hook denies it, a deny
 * being its result (AFK-9117): how a copy drives a Do's plan hold. `{ "exit": { "until": "<ISO>" } }`, as
 * the first step of the first turn, ends the CLI before its init while
 * `until` is ahead (AFK-4262): a Do whose start never comes up, which a start
 * from `until` on comes up past. A session revived mid-hold runs the
 * turn again, allocation included. A string in a tool step's input that
 * reads whole `{{step:N:a.b.0}}` is replaced by that path in the JSON result
 * of the turn's Nth step, from 0 (AFK-3594): how a script names what an
 * earlier call made or heard, such as an epic's ref or an answer's id.
 * `{ "task": { "description": "…", "type": "local_bash", "subagent": true } }`
 * starts a background task that runs for the rest of the CLI's life, as a
 * real CLI announces one: `task_started`, then `background_tasks_changed`
 * with every task live (AFK-3842). With `subagent` a subagent owns it, so the
 * subagent is live too and the task names it as its `parent_task_id`. With
 * `"reportsAfter": N` it ends N seconds on, as a subagent reporting back does
 * (AFK-15176): `background_tasks_changed` without it (and its subagent), its
 * `task_notification`, and then the CLI's next turn by itself, an `init` with
 * no message, after any turn still running.
 * `{ "send": { "to": "<name>", "message": "…" } }` is a peer's `SendMessage`
 * (AFK-5119), offered to the SDK's PreToolUse hooks for it as a real CLI
 * offers a built-in tool's call, so afk's hook saves or relays it; a send no
 * hook takes reaches nobody here, and says so.
 * `{ "rest": { "state": "waiting", "line": "…" } }` is the verdict the turn
 * declares, carried on its `result` as `afk_rest`: a scripted account calls
 * no model, so afk judges that in the model's place, guards and all.
 * `{ "mcpDown": { "until": "<ISO>" } }`, as the first step of the first
 * turn, has the CLI's connection to the harness (or `server`) fail as it
 * starts while `until` is ahead (AFK-7271), as a real CLI's does when its
 * `initialize` times out: every `init` reports the server `failed`, and a
 * call to one of its tools gets "No such tool available". The CLI never
 * tries it again by itself; an `mcp_reconnect` from the SDK does, failing
 * while `until` is ahead and connecting from then on, so a script shows
 * whether afk brings a session's tools back once the hub answers.
 * `{ "mcpDown": { "while": "<path>" } }` holds it down while that file
 * exists instead, so a test ends the outage when it chooses, not at a time
 * its machine's load may already have passed (AFK-7784).
 * `{ "wake": { "seconds": N } }` has the CLI start its next turn by itself N
 * seconds after this one ends (AFK-7135), as a real CLI does on a
 * `ScheduleWakeup` with no background task running (AFK-12951) or a
 * background task's end: an `init` with no message
 * before it, so afk judges a turn nobody started, as it judges a role's turn
 * the platform woke. A message that arrives first takes that turn instead.
 * `{ "context": { "tokens": N } }` reports N tokens of context on every
 * assistant message after it, as cache reads (AFK-5687), so afk reads the
 * session as that large; `compactTo` is what a `/compact` then leaves,
 * `compactHangs` makes one run until it is interrupted, and `compactFails`
 * makes it fail. A user message that
 * is a `/compact` is no turn of the script: it is answered as a real CLI
 * answers one, `system/status` `compacting`, then `status: null` with its
 * `compact_result`, a `compact_boundary` carrying both token counts after a
 * success (AFK-7343), and the compaction's own init and empty result.
 * A Do with no script says so and
 * closes its todo done, so any fixture Do runs to its end; anything else
 * with no script, or past its last turn, says one line and rests
 * `finished`, so afk ends it as it ends a real session's sign-off (AFK-8187).
 *
 * Its transcript is one line per turn it ran, where the real CLI keeps a
 * session's (`cli-transcript.ts`), so a pod's runner takes it to the hub and
 * back as it does a real one. On `--resume` it starts at the turn after
 * those (AFK-1612), so a Do revived after a park carries on where it left
 * off rather than running its first turn again. A turn refused on a usage
 * limit is not one it ran: the revive after the reset runs it again. Nor
 * is a turn opening with `{ "again": { "unless": "<words>" } }` (AFK-12414)
 * where the message that started it lacks those words: the turn before it
 * runs again in its place, and the next message starts at the `again` turn
 * once more, so a Do revived without what it waited on, such as a person's
 * Revive rather than the answer to its question, sets up what it waits on
 * afresh. Without `unless` it always runs the turn before again; `unless` is
 * read in the message alone, since the briefing quotes the script. A
 * script that came in a user message rather than the system prompt, as a
 * replayed exploration's does, is kept there too as the turn begins, and a
 * resumed process whose briefing and message carry none takes it
 * (AFK-11779), so a revived life plays it again from the turn it was on.
 *
 * A call to any server but the harness that succeeds is then offered, with
 * its result, to the SDK's PostToolUse hooks, as a real CLI's is (AFK-10220), so afk
 * records a click op driver's press and takes its still.
 *
 * Not a real CLI: no hooks but the PreToolUse and PostToolUse calls above, no permission prompts, no plugins. Started by
 * `claude-scripted.mjs`, with node's own type stripping, as the runner is.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statfsSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { Worker } from "node:worker_threads";
import { transcriptPath } from "../src/lib/cli-transcript.ts";
import { hookMatches } from "../src/lib/guardrails/acp-hooks.ts";

/**
 * The catalogue the scripted CLI's handshake answers, no model called: opus
 * and sonnet take the effort levels a real CLI reports for them, so Settings
 * › Models and a job's effort click op offer levels on a scripted board as on
 * a real one (AFK-12463); haiku and the default take none.
 */
const SCRIPTED_MODELS = [
  { value: "default" },
  { value: "haiku" },
  { value: "sonnet", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"] },
  { value: "opus", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
].map((m) => ({ ...m, displayName: m.value, description: "afk's scripted CLI: no model is called" }));

export type Step =
  | { say: string }
  | { tool: string; input?: Record<string, unknown>; server?: string }
  | { limit: { until: string } }
  | { apiError: { status: number; kind: string; text: string } }
  | { allocate: { mib: number; seconds?: number } }
  | { replay: { samples: ReplaySample[]; delay?: number } }
  | { shell: string; hooked?: boolean }
  | { write: { file_path: string; content: string } }
  | { exit: { until: string } }
  | { mcpDown: { until?: string; while?: string; server?: string } }
  | { task: { description: string; type?: string; subagent?: boolean; reportsAfter?: number } }
  | { rest: { state: string; line?: string } }
  | { send: { to: string; message: string } }
  | { wake: { seconds: number } }
  | { again: { unless?: string } }
  | { context: { tokens: number; compactTo?: number; compactHangs?: boolean; compactFails?: boolean } };

/** An allocation's pieces, each written through so it is resident, not merely reserved. */
const ALLOCATE_CHUNK_MIB = 64;

/**
 * Memory on cue (AFK-2624): `mib` MiB in written chunks, held `seconds` or
 * until `stop` says so, then let go. Returns how many MiB it held.
 */
export async function allocate(mib: number, seconds: number, stop: () => boolean = () => false): Promise<number> {
  const held: Buffer[] = [];
  for (let got = 0; got < mib && !stop(); got += ALLOCATE_CHUNK_MIB) {
    const n = Math.min(ALLOCATE_CHUNK_MIB, mib - got) * 1024 * 1024;
    held.push(Buffer.allocUnsafe(n).fill(1 + (held.length % 255)));
    // A breath between chunks, so a cgroup's pressure is felt as it grows, as a real build's is.
    await new Promise((r) => setTimeout(r, 20));
  }
  const total = held.reduce((n, b) => n + b.length, 0) / (1024 * 1024);
  for (const until = Date.now() + seconds * 1000; Date.now() < until && !stop(); ) await new Promise((r) => setTimeout(r, 250));
  held.length = 0;
  return total;
}

/**
 * One sample of a recorded life (AFK-2629), as `resource_samples` keeps it:
 * its interval in seconds, the pod's cgroup memory and the tree's resident
 * memory in MiB (cgroup null where it wasn't read), and the CPU-seconds the
 * tree used in the interval.
 */
export type ReplaySample = [intervalS: number, cgroupMib: number | null, rssMib: number, cpuS: number];

/**
 * What a sample asks a replay to hold. The cgroup counts page cache and the
 * resident sum counts a shared page once per process, so neither alone is
 * what the kernel can't reclaim: the smaller is held as anonymous memory,
 * and the rest of the cgroup as page cache, which the kernel reclaims under
 * pressure as it did the real build's.
 */
export function replayTargets([intervalS, cgroupMib, rssMib, cpuS]: ReplaySample): { anonMib: number; cacheMib: number; cores: number } {
  const rss = Math.max(0, Number(rssMib) || 0);
  const cgroup = cgroupMib === null || cgroupMib === undefined ? rss : Math.max(0, Number(cgroupMib) || 0);
  const anonMib = Math.min(cgroup, rss);
  const interval = Math.max(0, Number(intervalS) || 0);
  return { anonMib, cacheMib: cgroup - anonMib, cores: interval > 0 ? Math.max(0, Number(cpuS) || 0) / interval : 0 };
}

/** What a replay did: the samples it played, its longest hold of each kind, whether the disk cut its cache, and the CPU it used. */
export interface ReplayResult {
  samples: number;
  peakAnonMib: number;
  peakCacheMib: number;
  cacheCapMib: number;
  cacheClipped: boolean;
  cpuS: number;
}

/** The slice a burning thread works and rests within, so its share of a core holds over any sample. */
const BURN_SLICE_MS = 100;

/** A thread burning `duty[i]` of a core until `duty[i]` is negative. */
const BURNER = `
const { workerData } = require("node:worker_threads");
const duty = new Float64Array(workerData.duty);
const nap = new Int32Array(new SharedArrayBuffer(4));
for (;;) {
  const d = duty[workerData.i];
  if (d < 0) break;
  const until = Date.now() + d * ${BURN_SLICE_MS};
  while (Date.now() < until);
  Atomics.wait(nap, 0, 0, Math.max(1, (1 - d) * ${BURN_SLICE_MS}));
}`;

/** Node's collector, where the flag can still be set: a replay letting memory go must give it back now, not at the next GC. */
function collector(): (() => void) | null {
  try {
    setFlagsFromString("--expose-gc");
    return runInNewContext("gc") as () => void;
  } catch {
    return null;
  }
}

/** Threads burning a share of a core each, so a process can use `cores` of CPU, fractions included. */
class Burners {
  readonly duty: Float64Array;
  readonly workers: Worker[];
  constructor(threads: number) {
    this.duty = new Float64Array(new SharedArrayBuffer(8 * Math.max(1, threads)));
    this.workers = Array.from({ length: threads }, (_, i) => new Worker(BURNER, { eval: true, workerData: { duty: this.duty.buffer, i } }));
  }
  set(cores: number): void {
    for (let t = 0; t < this.workers.length; t++) this.duty[t] = Math.min(1, Math.max(0, cores - t));
  }
  async stop(): Promise<void> {
    this.duty.fill(-1);
    await Promise.all(this.workers.map((w) => new Promise((r) => w.once("exit", r))));
  }
}

/** Anonymous memory held in written chunks, grown with a breath between them and let go at once. */
class AnonHold {
  readonly chunks: Buffer[] = [];
  readonly gc = collector();
  async to(chunks: number, stop: () => boolean): Promise<void> {
    if (this.chunks.length > chunks) {
      this.chunks.length = chunks;
      this.gc?.();
    }
    while (this.chunks.length < chunks && !stop()) {
      this.chunks.push(Buffer.allocUnsafe(ALLOCATE_CHUNK_MIB * 1024 * 1024).fill(1 + (this.chunks.length % 255)));
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  get mib(): number {
    return this.chunks.length * ALLOCATE_CHUNK_MIB;
  }
  release(): void {
    this.chunks.length = 0;
    this.gc?.();
  }
}

/** A size of page cache held as a file written in 4 MiB blocks, re-read each minute, and removed. */
class CacheHold {
  readonly file: string;
  readonly fd: number;
  readonly block = Buffer.alloc(4 * 1024 * 1024, 7);
  blocks = 0;
  lastRead = Date.now();
  constructor(dir: string) {
    this.file = path.join(dir, `.afk-replay-cache-${process.pid}`);
    this.fd = openSync(this.file, "w+");
  }
  to(mib: number, stop: () => boolean): void {
    const blocks = Math.floor(mib / 4);
    if (blocks < this.blocks) ftruncateSync(this.fd, blocks * this.block.length);
    for (let b = this.blocks; b < blocks && !stop(); b++) writeSync(this.fd, this.block, 0, this.block.length, b * this.block.length);
    this.blocks = blocks;
    // Re-read now and then, so what the kernel dropped under pressure comes back as a build's reads bring it.
    if (Date.now() - this.lastRead < 60_000) return;
    for (let b = 0; b < this.blocks && !stop(); b++) readSync(this.fd, this.block, 0, this.block.length, b * this.block.length);
    this.lastRead = Date.now();
  }
  get mib(): number {
    return this.blocks * 4;
  }
  close(): void {
    closeSync(this.fd);
    rmSync(this.file, { force: true });
  }
}

/** Seconds of waiting, in steps short enough that `stop` ends it soon. */
async function waitUnless(seconds: number, stop: () => boolean): Promise<void> {
  for (const until = Date.now() + seconds * 1000; Date.now() < until && !stop(); ) await new Promise((r) => setTimeout(r, Math.min(250, Math.max(1, until - Date.now()))));
}

/** The disk's free space at `dir`, in MiB. */
function freeMib(dir: string): number {
  const s = statfsSync(dir);
  return (Number(s.bavail) * Number(s.bsize)) / (1024 * 1024);
}

/**
 * A recorded life played back (AFK-2629), sample by sample, after `delay`
 * seconds holding nothing: see the `replay` step. `baseMib` is what the
 * process holds already, taken off each sample's anonymous memory (its own
 * resident memory unless named); the page cache goes in `dir`, at most
 * `cacheCapMib`, the disk's free space less 1 GiB unless named.
 */
export async function replay(
  samples: ReplaySample[],
  { delay = 0, dir = process.cwd(), baseMib, cacheCapMib, stop = () => false }: { delay?: number; dir?: string; baseMib?: number; cacheCapMib?: number; stop?: () => boolean } = {},
): Promise<ReplayResult> {
  const base = baseMib ?? process.memoryUsage().rss / (1024 * 1024);
  const cap = Math.max(0, Math.floor(cacheCapMib ?? freeMib(dir) - 1024));
  const plan = samples.map(replayTargets);
  const burners = new Burners(Math.ceil(Math.max(0, ...plan.map((p) => p.cores))));
  const anon = new AnonHold();
  const cache = new CacheHold(dir);
  const result: ReplayResult = { samples: 0, peakAnonMib: 0, peakCacheMib: 0, cacheCapMib: cap, cacheClipped: false, cpuS: 0 };
  const cpuBefore = process.cpuUsage();
  try {
    await waitUnless(delay, stop);
    for (let i = 0; i < samples.length && !stop(); i++) {
      // The threads' shares first, so the CPU follows the sample while memory moves.
      burners.set(plan[i].cores);
      await anon.to(Math.max(0, Math.round((plan[i].anonMib - base) / ALLOCATE_CHUNK_MIB)), stop);
      result.cacheClipped ||= plan[i].cacheMib > cap;
      cache.to(Math.min(plan[i].cacheMib, cap), stop);
      result.samples++;
      result.peakAnonMib = Math.max(result.peakAnonMib, anon.mib);
      result.peakCacheMib = Math.max(result.peakCacheMib, cache.mib);
      await waitUnless(Number(samples[i][0]) || 0, stop);
    }
  } finally {
    await burners.stop();
    anon.release();
    cache.close();
    const used = process.cpuUsage(cpuBefore);
    result.cpuS = Math.round((used.user + used.system) / 10_000) / 100;
  }
  return result;
}

/** The script in some text, as one array of steps per turn; null where there is none. */
export function findScript(text: string): Step[][] | null {
  const m = /```afk-script[^\n]*\n([\s\S]*?)```/.exec(text);
  if (!m) return null;
  return turnsOf(JSON.parse(m[1]) as unknown);
}

/** A script's JSON, as one array of steps per turn. */
function turnsOf(parsed: unknown): Step[][] {
  const turns = Array.isArray(parsed) ? [parsed] : (parsed as { turns?: unknown } | null)?.turns;
  if (!Array.isArray(turns) || !turns.every((t) => Array.isArray(t))) {
    throw new Error("an afk-script is an array of steps, or { \"turns\": [[steps], …] }");
  }
  return turns as Step[][];
}

/**
 * The script a fixture board's seed keyed by this prompt (AFK-1859), or
 * null where there is none: `file` is a JSON object from a prompt's text,
 * trimmed and out of its speaker's block, to its script, as an afk-script block holds one. So a journey
 * types a person's words, and no script shows on its pages.
 */
export function keyedScript(prompt: string, file: string | undefined): Step[][] | null {
  if (!file || !existsSync(file)) return null;
  const scripts = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  // What a person typed reaches the CLI inside its speaker's block (`speaker.ts`).
  const typed = (/<afk-message[^>]*>\n([\s\S]*?)\n<\/afk-message>/.exec(prompt)?.[1] ?? prompt).trim();
  if (Object.hasOwn(scripts, typed)) return turnsOf(scripts[typed]);
  return containedScript(prompt, file);
}

/**
 * The script under a key `contains:<words>` whose words the prompt holds
 * (AFK-7220), or null: a role's routed message names its asker's ref, so it
 * can't be keyed whole. Read for every message, not only the first, since a
 * role session is routed one asker's questions after another's.
 */
export function containedScript(prompt: string, file: string | undefined): Step[][] | null {
  if (!file || !existsSync(file)) return null;
  const scripts = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const key = Object.keys(scripts).find((k) => k.startsWith(CONTAINS) && k.length > CONTAINS.length && prompt.includes(k.slice(CONTAINS.length)));
  return key === undefined ? null : turnsOf(scripts[key]);
}

/** A keyed script's mark for a prompt it matches by containing words, not whole (AFK-7220). */
export const CONTAINS = "contains:";

/** The todo a Do's briefing says it was started on (`preambles.ts`), or null. */
export function doTodoRef(text: string): string | null {
  return /You were started to do exactly one todo — ([A-Z][A-Z0-9]*-\d+):/.exec(text)?.[1] ?? null;
}

/** The ref a session's briefing names it by (`preambles.ts`): a Do's todo, or the ref above a todo that a session is; null where none. */
export function selfRef(text: string): string | null {
  return doTodoRef(text) ?? /This [a-zA-Z ]+ is ([A-Z][A-Z0-9]*-\d+): a ref names/.exec(text)?.[1] ?? null;
}

/** A shell step's run (AFK-4351): the command under `/bin/sh -c`, to its exit, its output whole. */
export function runShell(command: string, env: Record<string, string | undefined>, cwd = process.cwd()): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn("/bin/sh", ["-c", command], { cwd, env: env as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
    child.on("error", (e) => resolve({ code: 127, stdout, stderr: stderr + e.message }));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

/**
 * The shell command that calls a harness tool through `afk-tool` (AFK-7502):
 * its input as one line of JSON in a quoted heredoc, so no shell expands it.
 */
export function toolCommand(tool: string, input: unknown): string {
  return `afk-tool ${tool} <<'JSON'\n${JSON.stringify(input)}\nJSON`;
}

/**
 * The rest a session with nothing left to run declares (AFK-8187): `finished`,
 * so afk's finish hold ends it ten minutes on, as a real role's sign-off is.
 * Declaring none left no verdict at all, which nothing ends: staging's
 * scripted roles each held a pod and its disk for days. A Do declares none,
 * since it closes its todo, or the park takes it.
 */
const NOTHING_LEFT: Step = { rest: { state: "finished", line: "Scripted session: nothing left to run" } };

/** Each turn's steps where the text carries no script: a Do closes its todo; anything else speaks and finishes. */
export function defaultScript(text: string): Step[][] {
  const ref = doTodoRef(text);
  if (!ref) return [[{ say: "Scripted session: there is no afk-script here, so there is nothing to do." }, NOTHING_LEFT]];
  return [[
    { say: `Scripted session: ${ref} carries no afk-script, so it is closed as done.` },
    { tool: "close_todo", input: { todo_id: ref, outcome: "done" } },
  ]];
}

/** A turn past a script's last: it says so, and, where it is no Do, finishes (AFK-8187). */
export function pastLastTurn(text: string): Step[] {
  const said: Step = { say: "Scripted session: the script has no more turns." };
  return doTodoRef(text) ? [said] : [said, NOTHING_LEFT];
}

/**
 * Whether a turn opening with an `again` step runs the turn before it in its
 * place (AFK-12414): always, or, given `unless`, where the message that
 * started the turn lacks those words. The message alone, never the system
 * prompt, whose briefing quotes the script and so every word in it.
 */
export function runsAgain(again: { unless?: string }, userText: string): boolean {
  return !again.unless || !userText.includes(again.unless);
}

/**
 * The steps a turn runs where it opens with an `again` step (AFK-12414): the
 * turn before it, as a re-run, where `runsAgain` says so, and otherwise its
 * own steps after the `again`. A first turn has none before it to run.
 */
export function againTurn(turns: Step[][], index: number, steps: Step[], userText: string): { steps: Step[]; rerun: boolean } {
  const opening = steps[0];
  if (!opening || !("again" in opening)) return { steps, rerun: false };
  const rerun = index > 0 && runsAgain(opening.again, userText);
  return rerun ? { steps: turns[index - 1], rerun } : { steps: steps.slice(1), rerun };
}

/** A transcript line recording one turn the scripted CLI ran. */
const TURN_LINE = "afk-scripted-turn";

/** A transcript line keeping the script a user message carried (AFK-11779). */
const SCRIPT_LINE = "afk-scripted-script";

/** The lines of a scripted session's transcript of one type: none where it has none. */
function linesOf(file: string | null, type: string): { turns?: unknown }[] {
  if (!file || !existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .flatMap((line) => {
      try {
        const v = JSON.parse(line) as { type?: unknown; turns?: unknown };
        return v.type === type ? [v] : [];
      } catch {
        return [];
      }
    });
}

/** How many turns a scripted session's transcript says it already ran: 0 where it has none. */
export function turnsRun(file: string | null): number {
  return linesOf(file, TURN_LINE).length;
}

/**
 * The script a scripted session's transcript kept from a user message
 * (AFK-11779), or null: how a revived exploration, whose script came in its
 * first message and whose revive brings only a nudge, plays it again, as a
 * real CLI's resumed history holds its first prompt.
 */
export function keptScript(file: string | null): Step[][] | null {
  const kept = linesOf(file, SCRIPT_LINE).at(-1);
  return kept ? turnsOf({ turns: kept.turns }) : null;
}

/**
 * A session's script, read at its first turn in this process: the briefing's
 * or the message's, else the one its transcript kept where it was resumed,
 * else a keyed one, else the default. A script only the message carried is
 * kept in the transcript as the turn begins, so a life killed in that turn
 * still leaves it for the revive (AFK-11779).
 */
function sessionScript(systemText: string, userText: string, session: { transcript: string; sessionId: string; resumed: boolean }): Step[][] {
  const text = `${systemText}\n${userText}`;
  const found = findScript(text);
  if (found && !findScript(systemText)) keepScript(session.transcript, session.sessionId, found);
  return found ?? (session.resumed ? keptScript(session.transcript) : null) ?? keyedScript(userText, process.env.AFK_SCRIPTED_SCRIPTS) ?? defaultScript(text);
}

/** A script a message carried, written to the session's transcript (AFK-11779). */
function keepScript(transcript: string, sessionId: string, turns: Step[][]) {
  try {
    mkdirSync(path.dirname(transcript), { recursive: true });
    appendFileSync(transcript, `${JSON.stringify({ type: SCRIPT_LINE, turns, sessionId, timestamp: new Date().toISOString() })}\n`, { mode: 0o600 });
  } catch {
    // Nowhere to write: a revive finds no script, as before AFK-11779.
  }
}

/** Where a session's transcript goes, by the real CLI's naming (`cli-transcript.ts`). */
function newTranscriptPath(cwd: string, sessionId: string): string {
  const root = process.env.CLAUDE_CONFIG_DIR ?? path.join(homedir(), ".claude");
  return path.join(root, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${sessionId}.jsonl`);
}

/**
 * A server as `--mcp-config` names it: over HTTP at `url`, or a stdio one the
 * CLI starts itself from `command`, `args` and `env` (AFK-10489).
 */
type McpServer = { type?: string; url?: string; headers?: Record<string, string>; command?: string; args?: string[]; env?: Record<string, string> };

/**
 * A stdio MCP server the CLI started, as a real CLI starts the session's
 * Playwright server (AFK-10489): newline-delimited JSON-RPC on its stdin and
 * stdout, each answer matched to its call by id. A request the server makes
 * of the CLI is refused, since it offers no roots, sampling or elicitation.
 */
export class StdioMcp {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  /** The last line the server wrote to stderr, which its exit error quotes. */
  private lastError = "";
  private gone: Error | null = null;

  constructor(server: McpServer, env: NodeJS.ProcessEnv = process.env) {
    this.child = spawn(server.command!, server.args ?? [], { env: { ...env, ...server.env }, stdio: ["pipe", "pipe", "pipe"] });
    createInterface({ input: this.child.stderr }).on("line", (line) => {
      if (line.trim()) this.lastError = line.trim();
    });
    const fail = (e: Error) => {
      this.gone ??= e;
      for (const p of this.pending.values()) p.reject(this.gone);
      this.pending.clear();
    };
    this.child.on("error", fail);
    this.child.on("exit", (code, signal) => fail(new Error(`the MCP server ${server.command} exited (${signal ?? code})${this.lastError ? `: ${this.lastError}` : ""}`)));
    this.child.stdin.on("error", () => {});
    createInterface({ input: this.child.stdout }).on("line", (line) => this.read(line));
  }

  private read(line: string) {
    let m: { id?: number | string | null; method?: string; result?: unknown; error?: { message?: string } };
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (m.method !== undefined) {
      if (m.id !== undefined && m.id !== null) this.send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `afk's scripted CLI answers no ${m.method}` } });
      return;
    }
    const waiting = typeof m.id === "number" ? this.pending.get(m.id) : undefined;
    if (!waiting) return;
    this.pending.delete(m.id as number);
    if (m.error) waiting.reject(new Error(m.error.message ?? "the MCP server refused the call"));
    else waiting.resolve(m.result);
  }

  private send(message: object) {
    if (!this.child.stdin.destroyed) this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  /** One call, or a notification where `id` is null, as {@link mcpCall} makes one over HTTP. */
  call(method: string, params: unknown, id: number | null): Promise<unknown> {
    if (this.gone) return Promise.reject(this.gone);
    if (id === null) {
      this.send({ jsonrpc: "2.0", method, params });
      return Promise.resolve(null);
    }
    const answered = new Promise<unknown>((resolve, reject) => this.pending.set(id, { resolve, reject }));
    this.send({ jsonrpc: "2.0", id, method, params });
    return answered;
  }

  /** Ends it: its stdin closed, and the process told to stop. */
  close() {
    this.child.stdin.end();
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill();
  }
}

/** One JSON-RPC call to an HTTP MCP server, read from its JSON or its event stream. */
export async function mcpCall(server: McpServer, method: string, params: unknown, id: number | null): Promise<unknown> {
  const reply = await fetch(server.url!, {
    method: "POST",
    headers: { ...server.headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", ...(id === null ? {} : { id }), method, params }),
  });
  const text = await reply.text();
  if (id === null) return null;
  const data = reply.headers.get("content-type")?.includes("text/event-stream")
    ? text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).pop() ?? ""
    : text;
  const message = JSON.parse(data) as { result?: unknown; error?: { message?: string } };
  if (message.error) throw new Error(message.error.message ?? "the MCP server refused the call");
  return message.result;
}

/** A flag's value, as the SDK passes it: `--name=value` or `--name value`. */
function arg(argv: string[], name: string): string | undefined {
  const joined = argv.find((a) => a.startsWith(`${name}=`));
  if (joined) return joined.slice(name.length + 1);
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((b) => (b && typeof b === "object" && (b as { type?: string }).type === "text" ? [String((b as { text?: unknown }).text ?? "")] : [])).join("\n");
}

/** A block of a tool's result as the CLI puts it in its `tool_result`: text, or a picture. */
type ResultBlock = { type: "text"; text: string } | { type: "image"; source: { type: "base64"; media_type: string; data: string } };

/**
 * An MCP result's text and image blocks (`{ type: "image", data, mimeType }`),
 * in their order, as a real CLI carries them into the `tool_result` it writes
 * (AFK-4868), so a scripted `read_design` leaves each board's name beside its
 * picture in the transcript, as a model's does. Any other block is left out.
 */
export function blocksOf(content: unknown): ResultBlock[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((b): ResultBlock[] => {
    const block = b as { type?: unknown; text?: unknown; data?: unknown; mimeType?: unknown };
    if (!block) return [];
    if (block.type === "text") return [{ type: "text", text: String(block.text ?? "") }];
    return block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string"
      ? [{ type: "image", source: { type: "base64", media_type: block.mimeType, data: block.data } }]
      : [];
  });
}

/** The CLI itself, as `claude-scripted.mjs` starts it. */
export async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--version") || argv.includes("-v")) {
    process.stdout.write("0.0.0 (afk scripted CLI)\n");
    return;
  }
  const resumed = arg(argv, "--resume");
  const sessionId = resumed ?? arg(argv, "--session-id") ?? randomUUID();
  const transcript = (resumed && transcriptPath(process.cwd(), sessionId)) || newTranscriptPath(process.cwd(), sessionId);
  const model = arg(argv, "--model") ?? "scripted";
  // Reported at init as the real CLI does: afk stops a session not in the mode it asked for.
  const permissionMode = arg(argv, "--permission-mode") ?? "default";
  // Started as the runner starts a real CLI (AFK-10649): each message is replayed as it joins the conversation.
  const replays = argv.includes("--replay-user-messages");
  const configFile = arg(argv, "--mcp-config");
  const servers: Record<string, McpServer> = configFile
    ? ((JSON.parse(readFileSync(configFile, "utf8")) as { mcpServers?: Record<string, McpServer> }).mcpServers ?? {})
    : {};
  const write = (m: object) => process.stdout.write(`${JSON.stringify(m)}\n`);
  let systemText = "";
  let turnScript: Step[][] | null = null;
  let turnIndex = resumed ? turnsRun(transcript) : 0;
  let interrupted = false;
  let rpcId = 0;
  const initialized = new Set<string>();
  // Each stdio server, started at its first call and ended with the CLI (AFK-10489).
  const stdio = new Map<string, StdioMcp>();
  const reachable = (server: McpServer | undefined) => Boolean(server?.url || server?.command);
  /** A call to `name`'s server: over HTTP, or on the stdin of the process it started for a stdio one. */
  const rpc = (name: string, method: string, params: unknown, id: number | null): Promise<unknown> => {
    const server = servers[name];
    if (server.url) return mcpCall(server, method, params, id);
    let started = stdio.get(name);
    if (!started) {
      started = new StdioMcp(server);
      stdio.set(name, started);
      if (stdio.size === 1) {
        process.once("exit", () => stdio.forEach((s) => s.close()));
        // The SDK ends a CLI with SIGTERM, which would leave the servers it started running.
        process.once("SIGTERM", () => process.exit(143));
      }
    }
    return started.call(method, params, id);
  };
  // Each server's state as the CLI reports it, and whether one an `mcpDown` step failed is still down (AFK-7271).
  const serverStatus = new Map(Object.keys(servers).map((name) => [name, "connected"]));
  const stillDown = new Map<string, () => boolean>();
  const queue: { text: string; uuid?: string }[] = [];
  let running: Promise<void> | null = null;
  // The SDK's PreToolUse hooks, from its initialize, and its answers to the hook calls a `send` makes (AFK-5119).
  let preToolUse: { matcher?: string; hookCallbackIds?: string[] }[] = [];
  // And its PostToolUse hooks (AFK-10220).
  let postToolUse: { matcher?: string; hookCallbackIds?: string[] }[] = [];
  const answers = new Map<string, (response: unknown) => void>();
  // Every task a `task` step started, live until the CLI ends (AFK-3842).
  const tasks: { task_id: string; task_type: string; description: string; parent_task_id?: string }[] = [];

  const usage = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  const assistant = (content: object[]) =>
    write({
      type: "assistant",
      message: { id: `msg_${randomUUID()}`, type: "message", role: "assistant", model, content, stop_reason: null, stop_sequence: null, usage },
      parent_tool_use_id: null,
      session_id: sessionId,
      uuid: randomUUID(),
    });

  async function callTool(step: { tool: string; input?: Record<string, unknown>; server?: string }): Promise<{ text: string; isError: boolean; blocks?: ResultBlock[] }> {
    const name = step.server ?? "harness";
    const server = servers[name];
    if (!reachable(server)) return { text: `No MCP server "${name}" reaches this session.`, isError: true };
    if (serverStatus.get(name) === "failed") return { text: `No such tool available: mcp__${name}__${step.tool}`, isError: true };
    try {
      if (!initialized.has(name)) {
        await rpc(name, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "afk-scripted-cli", version: "1" } }, ++rpcId);
        await rpc(name, "notifications/initialized", {}, null);
        initialized.add(name);
      }
      const result = (await rpc(name, "tools/call", { name: step.tool, arguments: step.input ?? {} }, ++rpcId)) as { content?: unknown; isError?: boolean };
      return { text: textOf(result?.content), isError: result?.isError === true, blocks: blocksOf(result?.content) };
    } catch (e) {
      return { text: e instanceof Error ? e.message : String(e), isError: true };
    }
  }

  /** A harness call through `afk-tool`, as a Bash call runs it: its output, an error where it exits other than 0. */
  async function viaCommand(command: string): Promise<{ text: string; isError: boolean }> {
    const ran = await runShell(command, process.env);
    return { text: ran.code === 0 ? ran.stdout : [ran.stdout, ran.stderr, `(exit ${ran.code})`].filter(Boolean).join("\n"), isError: ran.code !== 0 };
  }

  /** A call offered to each PreToolUse hook whose matcher takes its tool: a peer's SendMessage (AFK-5119), a hooked shell step's Bash (AFK-7613), or a write step's Write (AFK-9117). The first deny's reason, or null. */
  async function throughHooks(tool: string, id: string, input: Record<string, unknown>): Promise<string | null> {
    const ids = preToolUse.filter((m) => hookMatches(m.matcher, tool)).flatMap((m) => m.hookCallbackIds ?? []);
    for (const callbackId of ids) {
      const requestId = `scripted-${randomUUID()}`;
      const answered = new Promise<unknown>((resolve) => answers.set(requestId, resolve));
      write({
        type: "control_request",
        request_id: requestId,
        request: {
          subtype: "hook_callback",
          callback_id: callbackId,
          input: { hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, tool_use_id: id, session_id: sessionId, transcript_path: transcript, cwd: process.cwd() },
          tool_use_id: id,
        },
      });
      const out = (await answered) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } } | null;
      if (out?.hookSpecificOutput?.permissionDecision === "deny") return out.hookSpecificOutput.permissionDecisionReason ?? "";
    }
    return null;
  }

  /** A call's result, offered to each PostToolUse hook whose matcher takes its tool, as a real CLI offers it (AFK-10220), each answered before the next. */
  async function afterHooks(tool: string, id: string, input: Record<string, unknown>, response: unknown): Promise<void> {
    const ids = postToolUse.filter((m) => hookMatches(m.matcher, tool)).flatMap((m) => m.hookCallbackIds ?? []);
    for (const callbackId of ids) {
      const requestId = `scripted-${randomUUID()}`;
      const answered = new Promise<unknown>((resolve) => answers.set(requestId, resolve));
      write({
        type: "control_request",
        request_id: requestId,
        request: {
          subtype: "hook_callback",
          callback_id: callbackId,
          input: { hook_event_name: "PostToolUse", tool_name: tool, tool_input: input, tool_response: response, tool_use_id: id, session_id: sessionId, transcript_path: transcript, cwd: process.cwd() },
          tool_use_id: id,
        },
      });
      await answered;
    }
  }

  /** A background task, announced as a real CLI announces one (AFK-3842). */
  function startTask(task: { description: string; type?: string; subagent?: boolean; reportsAfter?: number }) {
    const id = () => `b${randomUUID().replace(/-/g, "").slice(0, 8)}`;
    let parent: string | undefined;
    if (task.subagent) {
      parent = `a${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      tasks.push({ task_id: parent, task_type: "local_agent", description: "Scripted subagent" });
    }
    const started = { task_id: id(), task_type: task.type ?? "local_bash", description: task.description, ...(parent ? { parent_task_id: parent } : {}) };
    tasks.push(started);
    write({ type: "system", subtype: "task_started", ...started, owned_by_subagent: Boolean(parent), is_backgrounded: true, session_id: sessionId, uuid: randomUUID() });
    write({ type: "system", subtype: "background_tasks_changed", tasks: [...tasks], session_id: sessionId, uuid: randomUUID() });
    if (task.reportsAfter !== undefined) setTimeout(reports, Math.max(0, Number(task.reportsAfter) || 0) * 1000);

    /** Its end and its report, then the turn the report starts (AFK-15176). */
    function reports() {
      const gone = new Set([started.task_id, parent]);
      tasks.splice(0, tasks.length, ...tasks.filter((t) => !gone.has(t.task_id)));
      write({ type: "system", subtype: "background_tasks_changed", tasks: [...tasks], session_id: sessionId, uuid: randomUUID() });
      write({ type: "system", subtype: "task_notification", task_id: parent ?? started.task_id, status: "completed", summary: "Scripted task reported back", session_id: sessionId, uuid: randomUUID() });
      queue.push({ text: "" });
      drain();
    }
  }

  // What a `/compact` leaves and whether it hangs, from a `context` step (AFK-5687).
  let compactTo: number | null = null;
  let compactHangs = false;
  let compactFails = false;
  const status = (value: string | null, extra: object = {}) => write({ type: "system", subtype: "status", status: value, ...extra, session_id: sessionId, uuid: randomUUID() });

  /** A `/compact`, answered as a real CLI answers one (AFK-5687). */
  async function compact() {
    const began = Date.now();
    interrupted = false;
    status("compacting");
    const pre = usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens + usage.output_tokens;
    while (compactHangs && !interrupted) await new Promise((r) => setTimeout(r, 100));
    if (interrupted || compactFails) {
      status(null, { compact_result: "failed", compact_error: interrupted ? "interrupted" : "scripted to fail" });
    } else {
      await new Promise((r) => setTimeout(r, 50));
      const post = compactTo ?? Math.round(pre / 6);
      // The real CLI's order (AFK-7343): its result, then the boundary some 60 ms later.
      status(null, { compact_result: "success" });
      await new Promise((r) => setTimeout(r, 60));
      write({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: pre, post_tokens: post, duration_ms: Date.now() - began }, session_id: sessionId, uuid: randomUUID() });
      Object.assign(usage, { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: post });
    }
    writeInit();
    write({ type: "result", subtype: "success", is_error: false, duration_ms: Date.now() - began, duration_api_ms: 0, num_turns: 0, result: "", session_id: sessionId, total_cost_usd: 0, usage, modelUsage: {}, permission_denials: [], uuid: randomUUID() });
  }

  /** The SDK's `reconnectMcpServer`, as a real CLI answers it: refused while the server is down, and connected for real after. */
  async function reconnect(name: string): Promise<void> {
    const server = servers[name];
    if (!reachable(server)) throw new Error(`No MCP server found with name: ${name}`);
    if (stillDown.get(name)?.()) throw new Error(`MCP server "${name}" connection timed out after 30000ms`);
    initialized.delete(name);
    stdio.get(name)?.close();
    stdio.delete(name);
    await rpc(name, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "afk-scripted-cli", version: "1" } }, ++rpcId);
    await rpc(name, "notifications/initialized", {}, null);
    initialized.add(name);
    serverStatus.set(name, "connected");
  }

  function writeInit() {
    write({ type: "system", subtype: "init", session_id: sessionId, uuid: randomUUID(), model, cwd: process.cwd(), tools: [], mcp_servers: [...serverStatus].map(([name, status]) => ({ name, status })), permissionMode, apiKeySource: "none", slash_commands: [], output_style: "default", claude_code_version: "0.0.0-scripted" });
  }

  async function turn(userText: string, uuid?: string) {
    if (/^\s*\/compact(\s|$)/.test(userText)) return await compact();
    const began = Date.now();
    interrupted = false;
    let steps: Step[];
    let error: string | null = null;
    const index = turnIndex;
    // A turn an `again` step opened, which runs the turn before it in its place (AFK-12414).
    let rerun = false;
    try {
      // A message a `contains:` key matches runs that script's first turn,
      // however many turns came before it, resumed ones included (AFK-7220).
      const contained = findScript(`${systemText}\n${userText}`) ? null : containedScript(userText, process.env.AFK_SCRIPTED_SCRIPTS);
      turnScript ??= sessionScript(systemText, userText, { transcript, sessionId, resumed: Boolean(resumed) });
      steps = contained ? contained[0] : (turnScript[turnIndex] ?? pastLastTurn(`${systemText}\n${userText}`));
      turnIndex++;
      if (!contained) ({ steps, rerun } = againTurn(turnScript, index, steps, userText));
      // Not a turn it ran: the next message starts at this turn again.
      if (rerun) turnIndex = index;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      steps = [{ say: `Scripted session: its afk-script could not be read: ${error}` }];
    }
    // A process that dies before its first turn (AFK-4262): it exits before
    // init, so it never comes up, until `until`, from which the step passes.
    const first = steps[0];
    if (index === 0 && first && "exit" in first && Date.parse(first.exit.until) > Date.now()) process.exit(1);
    // A server whose connection failed as the CLI started (AFK-7271).
    if (index === 0 && first && "mcpDown" in first) {
      const { until, while: file } = first.mcpDown;
      const down = () => (until !== undefined && Date.parse(until) > Date.now()) || (file !== undefined && existsSync(file));
      const name = first.mcpDown.server ?? "harness";
      if (down() && serverStatus.has(name)) {
        serverStatus.set(name, "failed");
        stillDown.set(name, down);
      }
    }
    writeInit();
    // As a real CLI does at each request (AFK-9860): what it was told before
    // now is in what it reads, so afk marks it heard.
    status("requesting");
    // Its replay of the message, where it was started with
    // `--replay-user-messages`, as a real CLI writes it at a turn's start:
    // after the request began (AFK-10649).
    if (replays && uuid !== undefined) write({ type: "user", message: { role: "user", content: [{ type: "text", text: userText }] }, parent_tool_use_id: null, isReplay: true, uuid, session_id: sessionId });
    let last = "";
    let turns = 0;
    // The status of a refusal the turn ended on, a usage window's 429 or an `apiError`'s.
    let refused: number | null = null;
    let rest: { state: string; line?: string } | null = null;
    let wakeIn: number | null = null;
    // Each step's result this turn, by index, for `{{step:N:path}}` (AFK-3594).
    const results: unknown[] = [];
    for (const step of steps) {
      if (interrupted) break;
      turns++;
      if ("limit" in step) {
        const until = Date.parse(step.limit.until);
        if (!(until > Date.now())) continue;
        // What a real CLI emits when the window is used up: the account's
        // readings, refused, then the synthetic error message ending the turn.
        const resetsAt = Math.floor(until / 1000);
        write({
          type: "rate_limit_event",
          rate_limit_info: { status: "rejected", resetsAt, rateLimitType: "five_hour", utilization: 1, unifiedWindows: { five_hour: { utilization: 1, resetsAt } } },
          session_id: sessionId,
          uuid: randomUUID(),
        });
        write({
          type: "assistant",
          error: "rate_limit",
          message: { id: `msg_${randomUUID()}`, type: "message", role: "assistant", model, content: [{ type: "text", text: "API Error: 429 You've hit your usage limit." }], stop_reason: null, stop_sequence: null, usage },
          parent_tool_use_id: null,
          session_id: sessionId,
          uuid: randomUUID(),
        });
        refused = 429;
        break;
      }
      if ("apiError" in step) {
        write({
          type: "assistant",
          error: step.apiError.kind,
          message: { id: `msg_${randomUUID()}`, type: "message", role: "assistant", model, content: [{ type: "text", text: step.apiError.text }], stop_reason: null, stop_sequence: null, usage },
          parent_tool_use_id: null,
          session_id: sessionId,
          uuid: randomUUID(),
        });
        refused = step.apiError.status;
        break;
      }
      // Past its `until`, a start comes up through it (AFK-4262).
      if ("exit" in step || "mcpDown" in step) continue;
      if ("rest" in step) {
        rest = step.rest;
        continue;
      }
      // Only a turn's opening step means anything (AFK-12414).
      if ("again" in step) continue;
      if ("wake" in step) {
        wakeIn = Math.max(0, Number(step.wake.seconds) || 0);
        continue;
      }
      if ("task" in step) {
        startTask(step.task);
        continue;
      }
      if ("context" in step) {
        Object.assign(usage, { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: Math.max(0, Number(step.context.tokens) || 0) });
        compactTo = step.context.compactTo ?? null;
        compactHangs = step.context.compactHangs === true;
        compactFails = step.context.compactFails === true;
        continue;
      }
      if ("say" in step) {
        assistant([{ type: "text", text: step.say }]);
        last = step.say;
        continue;
      }
      if ("allocate" in step) {
        const mib = Math.max(0, Math.floor(Number(step.allocate.mib) || 0));
        const seconds = Math.max(0, Number(step.allocate.seconds ?? 300) || 0);
        const held = await allocate(mib, seconds, () => interrupted);
        last = `Scripted session: held ${held} MiB for ${seconds} s.`;
        assistant([{ type: "text", text: last }]);
        continue;
      }
      if ("replay" in step) {
        const done = await replay(Array.isArray(step.replay.samples) ? step.replay.samples : [], { delay: Math.max(0, Number(step.replay.delay) || 0), stop: () => interrupted });
        last = `Scripted session: replayed ${done.samples} samples, holding at most ${done.peakAnonMib} MiB and ${done.peakCacheMib} MiB of page cache${done.cacheClipped ? ` (cut to the disk's ${done.cacheCapMib} MiB)` : ""}, using ${done.cpuS} CPU-seconds.`;
        assistant([{ type: "text", text: last }]);
        continue;
      }
      const id = `toolu_${randomUUID().replace(/-/g, "")}`;
      if ("send" in step) {
        assistant([{ type: "tool_use", id, name: "SendMessage", input: step.send }]);
        const said = await throughHooks("SendMessage", id, step.send);
        const text = said ?? `No session named ${step.send.to} is reachable from a scripted CLI.`;
        results[turns - 1] = text;
        write({
          type: "user",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text }], is_error: true }] },
          parent_tool_use_id: null,
          session_id: sessionId,
          uuid: randomUUID(),
        });
        continue;
      }
      if ("write" in step) {
        assistant([{ type: "tool_use", id, name: "Write", input: step.write }]);
        const denied = await throughHooks("Write", id, step.write);
        if (denied === null) {
          const file = path.resolve(process.cwd(), step.write.file_path);
          mkdirSync(path.dirname(file), { recursive: true });
          writeFileSync(file, step.write.content);
        }
        const text = denied ?? `File created successfully at: ${step.write.file_path}`;
        results[turns - 1] = text;
        write({
          type: "user",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text }], is_error: denied !== null }] },
          parent_tool_use_id: null,
          session_id: sessionId,
          uuid: randomUUID(),
        });
        continue;
      }
      if ("shell" in step) {
        assistant([{ type: "tool_use", id, name: "Bash", input: { command: step.shell } }]);
        const ref = selfRef(`${systemText}\n${userText}`);
        const denied = step.hooked ? await throughHooks("Bash", id, { command: step.shell }) : null;
        const ran = denied !== null ? { code: 1, stdout: "", stderr: denied } : await runShell(step.shell, { ...process.env, ...(ref ? { AFK_SCRIPTED_REF: ref } : {}) });
        results[turns - 1] = ran;
        const text = [ran.stdout, ran.stderr].filter(Boolean).join("\n") + (ran.code === 0 ? "" : `\n(exit ${ran.code})`);
        write({
          type: "user",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text }], is_error: ran.code !== 0 }] },
          parent_tool_use_id: null,
          session_id: sessionId,
          uuid: randomUUID(),
        });
        continue;
      }
      const server = step.server ?? "harness";
      const input = fromResults(step.input ?? {}, results, userText) as Record<string, unknown>;
      // Handed no harness server, it reaches the tool as a shell does (AFK-7502).
      const command = server === "harness" && !servers.harness?.url ? toolCommand(step.tool, input) : null;
      assistant([command ? { type: "tool_use", id, name: "Bash", input: { command } } : { type: "tool_use", id, name: `mcp__${server}__${step.tool}`, input }]);
      // A call to any server but the harness is first offered to the PreToolUse hooks, as a real CLI's is, so
      // afk's screen hold sees a browser call, waits it while a person has control, and a deny is its result (AFK-10489).
      const denied = command || server === "harness" ? null : await throughHooks(`mcp__${server}__${step.tool}`, id, input);
      const result: { text: string; isError: boolean; blocks?: ResultBlock[] } = denied !== null ? { text: denied, isError: true } : command ? await viaCommand(command) : await callTool({ ...step, input });
      if (denied === null && !command && server !== "harness" && !result.isError) await afterHooks(`mcp__${server}__${step.tool}`, id, input, [{ type: "text", text: result.text }]);
      results[turns - 1] = (() => {
        try {
          return JSON.parse(result.text);
        } catch {
          return result.text;
        }
      })();
      write({
        type: "user",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: result.blocks?.some((b) => b.type === "image") ? result.blocks : [{ type: "text", text: result.text }], is_error: result.isError }] },
        parent_tool_use_id: null,
        session_id: sessionId,
        uuid: randomUUID(),
      });
    }
    if (refused !== null) {
      turnIndex = index;
    } else if (!rerun) {
      try {
        mkdirSync(path.dirname(transcript), { recursive: true });
        appendFileSync(transcript, `${JSON.stringify({ type: TURN_LINE, turn: index + 1, sessionId, timestamp: new Date().toISOString() })}\n`, { mode: 0o600 });
      } catch {
        // Nowhere to write: a revive starts at the first turn again, as before AFK-1612.
      }
    }
    write({
      type: "result",
      subtype: interrupted ? "error_during_execution" : "success",
      is_error: interrupted || error !== null || refused !== null,
      ...(refused !== null ? { api_error_status: refused } : {}),
      ...(rest ? { afk_rest: rest } : {}),
      duration_ms: Date.now() - began,
      duration_api_ms: 0,
      num_turns: turns,
      result: last,
      session_id: sessionId,
      total_cost_usd: 0,
      usage,
      modelUsage: {},
      permission_denials: [],
      uuid: randomUUID(),
    });
    // Its next turn, unprompted, unless a message has started one by then (AFK-7135).
    if (wakeIn !== null && refused === null && !interrupted) {
      const after = turnIndex;
      setTimeout(() => {
        if (turnIndex !== after || running || queue.length > 0) return;
        queue.push({ text: "" });
        drain();
      }, wakeIn * 1000);
    }
  }

  function drain() {
    if (running || queue.length === 0) return;
    const { text, uuid } = queue.shift()!;
    running = turn(text, uuid).finally(() => {
      running = null;
      drain();
    });
  }

  const lines = createInterface({ input: process.stdin });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let m: {
      type?: string;
      request_id?: string;
      request?: { subtype?: string; systemPrompt?: unknown; appendSystemPrompt?: unknown; hooks?: { PreToolUse?: typeof preToolUse; PostToolUse?: typeof postToolUse } };
      response?: { request_id?: string; response?: unknown };
      message?: { content?: unknown };
      uuid?: unknown;
    };
    try {
      m = JSON.parse(line);
    } catch {
      continue;
    }
    if (m.type === "control_request" && m.request_id) {
      const req = m.request ?? {};
      let response: object = {};
      if (req.subtype === "initialize") {
        const parts = [req.systemPrompt, req.appendSystemPrompt].flat().filter((p): p is string => typeof p === "string");
        systemText = parts.join("\n");
        preToolUse = req.hooks?.PreToolUse ?? [];
        postToolUse = req.hooks?.PostToolUse ?? [];
        response = { commands: [], agents: [], output_style: "default", available_output_styles: ["default"], models: SCRIPTED_MODELS, account: {}, pid: process.pid };
      } else if (req.subtype === "interrupt") {
        interrupted = true;
      } else if (req.subtype === "mcp_status") {
        response = { mcpServers: [...serverStatus].map(([name, status]) => ({ name, status })) };
      } else if (req.subtype === "mcp_reconnect") {
        const requestId = m.request_id;
        const name = String((req as { serverName?: unknown }).serverName ?? "");
        // Answered once it has tried, as the real CLI's is; the loop reads on meanwhile.
        void reconnect(name).then(
          () => write({ type: "control_response", response: { subtype: "success", request_id: requestId, response: {} } }),
          (e) => write({ type: "control_response", response: { subtype: "error", request_id: requestId, error: e instanceof Error ? e.message : String(e) } }),
        );
        continue;
      }
      write({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response } });
    } else if (m.type === "control_response" && m.response?.request_id && answers.has(m.response.request_id)) {
      const resolve = answers.get(m.response.request_id)!;
      answers.delete(m.response.request_id);
      resolve(m.response.response ?? null);
    } else if (m.type === "user") {
      queue.push({ text: textOf(m.message?.content), ...(typeof m.uuid === "string" ? { uuid: m.uuid } : {}) });
      drain();
    }
  }
  while (running) await running;
  stdio.forEach((s) => s.close());
}

/**
 * A step's input with each string that reads whole `{{step:N:path}}`
 * replaced by that dotted path in step N's result this turn (AFK-3594), and
 * `{{asker}}` by the ref a role's routed message opens on, "**REF asks you"
 * (AFK-7220), so a scripted role answers whoever asked it. One that names
 * nothing is left as it was, so the call shows what went wrong.
 */
export function fromResults(value: unknown, results: readonly unknown[], prompt = ""): unknown {
  if (typeof value === "string") {
    if (value === "{{asker}}") return /\*\*([A-Z][A-Z0-9]*-\d+) ask(?:s|ed) you/.exec(prompt)?.[1] ?? value;
    const m = /^\{\{step:(\d+):([^}]*)\}\}$/.exec(value);
    if (!m) return value;
    let at: unknown = results[Number(m[1])];
    for (const key of m[2].split(".").filter(Boolean)) {
      if (at === null || typeof at !== "object") return value;
      at = (at as Record<string, unknown>)[key];
    }
    return at === undefined ? value : at;
  }
  if (Array.isArray(value)) return value.map((v) => fromResults(v, results, prompt));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fromResults(v, results, prompt)]));
  }
  return value;
}
