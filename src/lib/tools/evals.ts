import { execFile } from "node:child_process";
import { PARSED_YAML_BYTES, rethrowNamed } from "../child-output";
import { randomUUID } from "node:crypto";
import { commandHold, outsideCall } from "../call-via";
import { promisify } from "node:util";
import { z } from "zod";
import { getCell } from "../store/bound/cells";
import { getProduct, getTodo } from "../store/bound/products";
import { appendSessionEvent, getSession, sessionSpawnAccount } from "../store/bound/sessions";
import { EVAL_ENDED_EVENT, type EvalEnded } from "../eval-cases";
import { sessionPushScope } from "../push-scope";
import { parseChecks } from "../checks";
import { checkEnv } from "../check-place/shared";
import { offerTree, reportFromCell, withdrawTree } from "../cells/checks";
import { takesAccountSlots } from "../cells/gateway-config";
import { cellEvals, cellRunsSessions } from "../cells/sessions";
import type { CheckArgs, CheckPodPrep, CheckPodRoom } from "../cells/types";
import { gitDirOf, resolveSha } from "../environments/deploy";
import { placeOfClientNow } from "../environments/place";
import { evalSpendFigures, recordEvalSpend } from "../eval-spend";
import { readEvalReport } from "../eval-report";
import { fitEvalReport } from "../eval-summary";
import { gatewayProductOf } from "../gateway/orders";
import { evalEnded, evalTokenIssued } from "../gateway/revocations";
import { liveEvalEnded, liveEvalStarted } from "../live-evals";
import { evalGateway } from "../gateway/token";
import { liveLink, type RunnerLink } from "../runner-link";
import { defTool, type HarnessTool } from "../harness-tool";
import { MAIN_UNREAD, MAIN_WORD, mainRefOf } from "../main-ref";
import { podNote } from "../landing-words";
import { log } from "../log";

const run = promisify(execFile);

/**
 * `run_eval` (AFK-4320): a Do runs its repo's plugin eval suite, at its own
 * pushed branch or main, in a pod of its own on its cell's eval pool. A
 * session's pod can't start the bubblewrap sandbox `claude plugin eval` puts
 * round each case's shell; the eval's pod runs under Kata, privileged in its
 * VM alone (the Security standard's *A privileged eval pod under Kata*), so
 * it can. The pod is the cell's: the commit's tree, the repo's own checks
 * image and setup, the eval's tools, and `scripts/eval.ts` with the Do's
 * arguments. It reaches the model on the Do's own session and account,
 * through the gateway, on an `eval` token that lives as long as the run may.
 * Its `aggregate-result.json` comes back as its report, passed or failed, and
 * its cost is recorded as the session's, as `eval-spend` records one a
 * session's pod posts.
 *
 * The token is revoked under the eval's own key (AFK-7672), so the run goes
 * on while its Do is suspended or preempted, and is refused once the run
 * ends or the session's Sandbox is deleted. A run that ends while its Do is
 * away is handed to the Do's next call before any new run starts (AFK-7673).
 */

/** Where the eval's tools, CLI and results live in the pod's checkout. */
const EVAL_DIR = ".afk-eval";
const RESULTS = `${EVAL_DIR}/results`;
const REPORT = `${RESULTS}/aggregate-result.json`;
/** What the tool hands back of a report whole: a longer one comes back as a summary of every run (AFK-6026). */
const REPORT_MAX_CHARS = 200_000;
/** How long one call waits before it hands back `running`: call again to keep waiting. */
const CALL_WAIT_MS = 20 * 60_000;
/** Room for the eval pool to scale up from nothing and pull, beside the pod's own deadline. */
const SCALE_UP_MS = 15 * 60_000;
/** A case's or a tag's glob: no shell in it. */
const GLOB = /^[A-Za-z0-9*?._\-[\]{}/]{1,100}$/;

interface EvalRun {
  id: string;
  sessionId: string;
  repo: string;
  commit: string;
  startedAt: string;
  output: string;
  /** Where its pod stands until the eval prints, as its cell says (AFK-10847): the room word, since when, and `podNote`'s line for it. */
  pod: { room: CheckPodRoom; since: string; line: string } | null;
  done: Promise<Record<string, unknown>>;
  result: Record<string, unknown> | null;
  /** Its result reached a call of the session's life now (AFK-7673): a call a preemption cut still looks live here, so one of an earlier life never counts. */
  read: boolean;
}

/** Each session's eval in flight or last ended: one at a time. A restart of the hub loses it. */
const runs = new Map<string, EvalRun>();

/** One shell word, single-quoted. */
const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Setup, after the repo's own: bubblewrap, ripgrep and socat unpacked from
 * Debian without root, and the Claude Code CLI at the version afk's Agent SDK
 * names, both from hosts on afk's base list.
 */
export function evalSetup(own: string[]): string {
  // Every directory apt writes is the pod's own cache: setup runs as uid 1000, with no root to write /var.
  const apt = "-o Dir::State::Lists=/cache/apt/lists -o Dir::Cache=/cache/apt/cache -o Dir::Cache::archives=/cache/apt/cache/archives/ -o Debug::NoLocking=1 -qq";
  return [
    "set -e",
    ...own,
    `mkdir -p /cache/apt/lists/partial /cache/apt/cache/archives/partial /cache/apt/debs ${EVAL_DIR}/root ${EVAL_DIR}/cli`,
    `apt-get ${apt} update`,
    `(cd /cache/apt/debs && apt-get ${apt} download bubblewrap ripgrep socat libwrap0)`,
    `for d in /cache/apt/debs/*.deb; do dpkg -x "$d" ${EVAL_DIR}/root; done`,
    `v=$(node -p "require('./node_modules/@anthropic-ai/claude-agent-sdk/package.json').claudeCodeVersion")`,
    `npm install --prefix ${EVAL_DIR}/cli --no-audit --no-fund --loglevel=error "@anthropic-ai/claude-code@$v"`,
  ].join("\n");
}

/** The eval's command: its tools first on the path, the wrapper with the Do's arguments, and the pod's memory peak said after. */
export function evalCommand(args: string[]): string {
  const root = `/work/${EVAL_DIR}/root`;
  return [
    `a=$(uname -m)-linux-gnu`,
    `export PATH=${root}/usr/bin:/work/${EVAL_DIR}/cli/node_modules/.bin:$PATH`,
    `export LD_LIBRARY_PATH=${root}/usr/lib/$a:${root}/lib/$a`,
    `bwrap --version && claude --version`,
    `corepack pnpm exec tsx scripts/eval.ts ${[...args, "--output-dir", RESULTS].map(q).join(" ")}`,
    `code=$?`,
    `echo "[afk] the eval pod's memory peaked at $(cat /sys/fs/cgroup/memory.peak 2>/dev/null || echo '?') bytes"`,
    `exit $code`,
  ].join("\n");
}

/** The eval's own arguments, from the tool's: nothing but what the wrapper takes. */
export function evalArgs(a: { case?: string; tag?: string; runs?: number; concurrency?: number; ablation?: "none" | "with-without"; max_cost_usd: number }): string[] {
  if (a.case !== undefined && !GLOB.test(a.case)) throw new Error("case is a glob of letters, digits and * ? . _ - / [ ] { }");
  if (a.tag !== undefined && !GLOB.test(a.tag)) throw new Error("tag is a word of letters, digits and * ? . _ - / [ ] { }");
  return [
    ...(a.case ? ["--case", a.case] : []),
    ...(a.tag ? ["--tag", a.tag] : []),
    ...(a.runs ? ["--runs", String(a.runs)] : []),
    ...(a.concurrency ? ["-j", String(a.concurrency)] : []),
    // Unnamed, the wrapper's own `--ablation with-without` stands; named, the wrapper gives way to it (AFK-5359).
    ...(a.ablation ? ["--ablation", a.ablation] : []),
    "--max-cost-usd",
    String(a.max_cost_usd),
  ];
}

/**
 * The room an empty node of a cell's eval pool must leave an eval's pod
 * (AFK-10847), what `EVAL_TOP_CONCURRENCY` is held to: the most the pod may
 * ask, every container and sidecar by the scheduler's count, before the
 * RuntimeClass's overhead. Read at 21:30 UTC on 26 Nov 2026 on a Kata eval
 * pool's Standard_D4s_v6 (4 vCPU, 16 GiB): allocatable 3,860m and
 * 11,694,016Ki, less its DaemonSets' requests (azure-cns, ip-masq, cilium's
 * init, cloud-node-manager and the two CSI nodes: 310m and 576Mi) and Kata's
 * fixed 600Mi. A smaller node leaves a run at the top waiting for room no
 * node of the pool can make (the cell chart's `evals`).
 */
export const EVAL_NODE_ROOM = { cpuMillis: 3550, memoryBytes: 10_489_792 * 1024 };

/**
 * The most runs one eval takes at once (`-j`), which `run_eval` refuses past
 * before a run starts (AFK-10847): it protects an empty eval node's room,
 * `EVAL_NODE_ROOM`, and 3 is the largest whose pod fits it. At 3 the pod asks
 * 3,060m (`check`'s 3,000m, `hand-back`'s 50m, the forwarder's 10m) and
 * 7,296Mi; at 4 it asked 3,560m, 10m past the room once AFK-9774's forwarder
 * joined the pod, and never started. The Verification standard holds an eval
 * proof to 3 as well.
 */
export const EVAL_TOP_CONCURRENCY = 3;

/** What `run_eval` says to a concurrency past the top, before anything is offered or minted. */
export function evalTopRefusal(concurrency: number): string {
  return `concurrency ${concurrency} is more than an eval node's room holds, so its pod would wait for room no node can make and never start: ${EVAL_TOP_CONCURRENCY} is the most, so call again with concurrency ${EVAL_TOP_CONCURRENCY} or fewer`;
}

/**
 * The eval's container: 4 GiB and a CPU, and 1.5 GiB and a CPU for each child
 * beyond the first. A child is a `claude` CLI and its case's shell, so each
 * takes a CPU and its share of memory; at `EVAL_TOP_CONCURRENCY` that is
 * 3,000m and 7 GiB, which with the pod's helpers fits `EVAL_NODE_ROOM`
 * (`eval-room.test.ts` builds the pod and counts it).
 */
export function evalSize(concurrency: number): { memoryBytes: number; cpuMillis: number } {
  const extra = Math.max(0, concurrency - 1);
  return { memoryBytes: 4 * 1024 ** 3 + extra * 1.5 * 1024 ** 3, cpuMillis: 1000 + extra * 1000 };
}

export function evalTools(opts: { productId: string; sessionId: string }): HarnessTool[] {
  return [
    defTool(
      "run_eval",
      "Run this product's plugin eval suite (`scripts/eval.ts`, as `npm run eval` does) at your pushed branch or main, in an eval pod of your own on your cell's eval pool (a Do's only): the pod runs under Kata, so each case's shell starts inside the eval's bubblewrap sandbox, which a session's pod can't (AFK-4320). It installs the repo's `.afk/checks.yaml` setup, bubblewrap and the Claude Code CLI at the version the repo's Agent SDK names, then runs the wrapper with your arguments, on your own session's account through the gateway, so its cost is this session's. Push first (`git push origin HEAD:s/<ref>/<branch>`) and name the branch without the prefix, or `main`. The call waits up to 20 minutes, then hands back `running` with the run's id, and until the eval prints, `pod`: where its pod stands (waiting for a node the pool is adding, or for room no node of the pool can make) and since when. Call again with `run` to keep waiting. One eval at a time per session, and it runs on while your session is suspended or preempted: a run that ended while no call of yours waited on it comes back to your next call, before any new run starts. Returns the run's state, the wrapper's exit code, the tail of what it printed (the scores, and the pod's memory peak), the cost recorded, and `aggregate-result.json`, whole up to 200,000 characters and past that a summary that still parses: every case, arm and run with its graders' results, and the run's harness calls by tool and input (their outputs, and long strings in the inputs, cut as far as it takes to fit). Each run that ends with a report is recorded on your session with the commit and each case's digest, so `wait_for`'s verify counts it for the cases whose briefing your branch changes, at any head whose text of the case is the same (AFK-12226). A cell with no eval pool refuses it.",
      {
        branch: z.string().min(1).max(200).optional().describe("Your branch under s/<ref>/ on afk's remote, without the prefix, or main"),
        repo: z.string().min(1).max(64).optional().describe("The repo whose suite runs, by name: the product's first unless named"),
        case: z.string().min(1).max(100).optional().describe("`--case`: a case's name glob"),
        tag: z.string().min(1).max(100).optional().describe("`--tag`: cases by tag"),
        runs: z.number().int().min(1).max(10).optional().describe("`--runs`: runs per case, the case's own unless named"),
        // No maximum here: the run refuses past EVAL_TOP_CONCURRENCY itself, in words saying why (AFK-10847).
        concurrency: z.number().int().min(1).optional().describe(`\`-j\`: runs at once (1 unless named), at most ${EVAL_TOP_CONCURRENCY}, the most whose pod an eval node holds`),
        ablation: z.enum(["none", "with-without"]).optional().describe("`--ablation`: `none` runs the with-plugin arm alone, as a sweep comparing two commits needs; `with-without` (the default) runs both arms"),
        max_cost_usd: z.number().positive().max(50).describe("`--max-cost-usd`: the run's ceiling, required"),
        timeout_minutes: z.number().int().min(10).max(240).optional().describe("How long the eval may run (90 unless named)"),
        run: z.string().min(1).max(64).optional().describe("A run of yours to keep waiting on, by the id `running` handed back"),
      },
      async (a) => {
        const session = await getSession(opts.sessionId);
        if (!session) throw new Error("this session is not known to afk");
        const scope = await sessionPushScope(session, getTodo);
        // A Do's alone: a Chat on a todo shares its altitude, never its job.
        if (!scope || scope.productId !== opts.productId || session.altitude !== "todo" || session.job !== "do") throw new Error("only a Do runs an eval of its own");
        const life = liveLink(opts.sessionId);
        if (a.run) {
          const mine = runs.get(opts.sessionId);
          if (!mine || mine.id !== a.run) return JSON.stringify({ state: "unknown", why: `this session has no eval ${a.run}: the hub may have restarted since it started` });
          return JSON.stringify(await waitOn(mine, life));
        }
        const live = runs.get(opts.sessionId);
        if (live && !live.result) throw new Error(`eval ${live.id} is still running: call again with run: ${live.id}`);
        // An ended run no call of this life has had comes back first, never dropped for a new one (AFK-7673).
        if (live?.result && !live.read) {
          live.read = true;
          return JSON.stringify({ ...live.result, run: live.id, commit: live.commit, startedAt: live.startedAt, unread: `eval ${live.id} ended while no call of yours was waiting on it, so this is its result and no new run started: call again to start one` });
        }
        if (!a.branch) throw new Error("name the branch to run, or run: <id> to keep waiting");
        if ((a.concurrency ?? 1) > EVAL_TOP_CONCURRENCY) throw new Error(evalTopRefusal(a.concurrency!));
        const product = await getProduct(opts.productId);
        if (!product) throw new Error("this session's product is gone");
        const repo = a.repo ? product.repos.find((r) => r.name === a.repo) : product.repos[0];
        if (!repo) throw new Error(`no repo "${a.repo}" on this product`);
        const place = await placeOfClientNow(product.clientId);
        if (place.kind !== "cell") throw new Error("an eval runs in a cell's eval pool, and this product's client is served by no cell");
        // No report yet, as in the seconds after the hub starts, is not a cell without a pool (AFK-7349).
        if (!cellRunsSessions(place.cellId)) throw new Error("the hub has heard nothing from this product's cell since it started, so it can't yet tell whether the cell has an eval pool: try again in a minute");
        if (!cellEvals(place.cellId)) throw new Error("this product's cell names no eval pool (afk-cell's `evals`), so it runs no eval");
        const cell = await getCell(place.cellId);
        const gitDir = await gitDirOf(product, repo);
        const main = a.branch === MAIN_WORD ? await mainRefOf(gitDir) : null;
        if (a.branch === MAIN_WORD && !main) throw new Error(`${repo.name}: ${MAIN_UNREAD}`);
        const ref = main ?? `s/${scope.ref}/${a.branch.replace(/^s\/[^/]+\//, "")}`;
        const commit = await resolveSha(product, repo, ref);
        const text = (await run("git", ["show", `${commit}:.afk/checks.yaml`], { cwd: gitDir, maxBuffer: PARSED_YAML_BYTES }).catch((e) => rethrowNamed(e, PARSED_YAML_BYTES))).stdout;
        const file = parseChecks(text);
        if (!file.image) throw new Error(`${repo.name}'s .afk/checks.yaml names no top-level image, which its eval runs in`);
        const timeoutMs = (a.timeout_minutes ?? 90) * 60_000;
        // The pod's own deadline (setup and the eval, each up to the timeout, and its pulls), and the pool's scale-up before it.
        const lifeMs = 2 * timeoutMs + 600_000 + SCALE_UP_MS;
        const account = takesAccountSlots(cell) ? ((await sessionSpawnAccount(opts.sessionId)) ?? undefined) : undefined;
        const issued = Date.now();
        const gateway = evalGateway({ sessionId: opts.sessionId, clientId: product.clientId, productId: gatewayProductOf(product.clientId, product.id), account, ttlMs: lifeMs, now: issued });
        const iat = Math.floor(issued / 1000);
        evalTokenIssued(opts.sessionId, iat);
        const id = randomUUID().replace(/-/g, "").slice(0, 12);
        const tree = offerTree(place.cellId, gitDir, commit, lifeMs);
        const size = evalSize(a.concurrency ?? 1);
        const args: CheckArgs = {
          clientId: product.clientId,
          name: `afk-eval-${id}`,
          image: file.image,
          run: evalCommand(evalArgs({ case: a.case, tag: a.tag, runs: a.runs, concurrency: a.concurrency, ablation: a.ablation, max_cost_usd: a.max_cost_usd })),
          setup: evalSetup(file.setup),
          setupImage: file.image,
          env: { ...checkEnv(file, null), NO_COLOR: "1" },
          ...size,
          setupMemoryBytes: file.memoryBytes,
          setupCpuMillis: file.cpuMillis,
          timeoutMs,
          services: [],
          tree,
          repos: [],
          gateway,
          report: REPORT,
          eval: true,
        };
        const entry: EvalRun = { id, sessionId: opts.sessionId, repo: repo.name, commit, startedAt: new Date().toISOString(), output: "", pod: null, result: null, read: false, done: null as unknown as Promise<Record<string, unknown>> };
        // The run is its own work, never the call's (AFK-7504): only the wait for it is.
        // Its token goes at its end, stamped at its own issue (AFK-7672).
        // The no-eval gate reads it while it runs (AFK-9442), so a fence's apply never restarts the agent under it.
        liveEvalStarted(opts.sessionId, place.cellId, entry.startedAt);
        entry.done = outsideCall(() => runEval(place.cellId, args, lifeMs, entry)).finally(async () => {
          liveEvalEnded(opts.sessionId);
          withdrawTree(tree);
          await evalEnded(opts.sessionId, iat).catch(() => {});
        });
        runs.set(opts.sessionId, entry);
        return JSON.stringify({ ...(await waitOn(entry, life)), commit });
      },
    ),
  ];
}

/** The run, to its end: what the cell answered, its report read, and its cost recorded as the session's. */
async function runEval(cellId: string, args: CheckArgs, lifeMs: number, entry: EvalRun): Promise<Record<string, unknown>> {
  const { checkInCell } = await import("../cells/coordinator");
  try {
    const r = await checkInCell(
      cellId,
      args,
      lifeMs,
      (output) => {
        entry.output = output;
      },
      // In a landing check's words (AFK-10847): a pod waiting for a node, or for room no node can make, says so from then.
      (room: CheckPodRoom, prep?: CheckPodPrep) => {
        const since = entry.pod?.room === room ? entry.pod.since : new Date().toISOString();
        entry.pod = { room, since, line: podNote(room, prep, since) };
      },
    );
    const step = r.check ?? r.setup;
    const tail = (step?.output ?? entry.output).slice(-8_000);
    const read = reportFromCell(r.report, REPORT);
    const out: Record<string, unknown> = {
      state: r.error ? "error" : r.check?.code === 0 ? "passed" : r.check ? "failed" : "error",
      ...(r.error ? { error: r.error } : {}),
      ...(r.setup && r.setup.code !== 0 ? { setup: { code: r.setup.code, reason: r.setup.reason ?? null, tail: r.setup.output.slice(-4_000) } } : {}),
      code: r.check?.code ?? null,
      tail,
    };
    if ("missing" in read) out.report = { missing: read.missing };
    else {
      out.report = fitEvalReport(read.text, REPORT_MAX_CHARS);
      await noteEnded(entry, out.state as string, read.text);
      const spend = readEvalReport(read.text, new Date(entry.startedAt));
      if ("error" in spend) out.spend = { recorded: false, why: spend.error };
      else {
        const figures = evalSpendFigures({ costUsd: spend.spend.costUsd, startedAt: spend.spend.startedAt, label: `${spend.spend.label} · on the session's own account, in an eval pod` });
        if ("error" in figures) out.spend = { recorded: false, costUsd: spend.spend.costUsd, why: figures.error };
        else {
          const written = await recordEvalSpend(figures, { sessionId: entry.sessionId });
          out.spend = "error" in written ? { recorded: false, costUsd: spend.spend.costUsd, why: written.error } : { recorded: true, costUsd: spend.spend.costUsd, partial: spend.spend.partial };
        }
      }
    }
    entry.result = out;
    return out;
  } catch (e) {
    entry.result = { state: "error", error: (e as Error).message, tail: entry.output ? entry.output.slice(-8_000) : (entry.pod?.line ?? "") };
    return entry.result;
  }
}

/**
 * An ended run's record on its session (AFK-12226): the commit it ran and
 * each case its report held, with the digest `scripts/eval.ts` wrote for it,
 * which the eval-cases gate before a Verify round counts. A run in error, or
 * a report with no cases, records nothing; one that isn't JSON, or a write that fails, is
 * logged and leaves the run's answer as it was.
 */
async function noteEnded(entry: EvalRun, state: string, text: string): Promise<void> {
  if (state === "error") return;
  try {
    const report = JSON.parse(text) as { cases?: { name?: unknown }[]; afkCaseDigests?: Record<string, unknown> };
    const digests = report.afkCaseDigests ?? {};
    const names = (report.cases ?? []).map((c) => c.name).filter((n): n is string => typeof n === "string");
    if (names.length === 0) return;
    const cases = Object.fromEntries(names.map((n) => [n, typeof digests[n] === "string" ? (digests[n] as string) : null]));
    const ended: EvalEnded = { run: entry.id, repo: entry.repo, commit: entry.commit, state, cases };
    await appendSessionEvent(entry.sessionId, EVAL_ENDED_EVENT, ended);
  } catch (e) {
    log.warn("run_eval", `eval ${entry.id}'s end wasn't recorded for the eval-cases gate (${e instanceof Error ? e.message : String(e)})`);
  }
}

/**
 * The run's end, or `running` with its id and output so far after a call's
 * wait. The end counts as read only where the call's life, its runner link,
 * is still the session's live one (AFK-7673).
 */
async function waitOn(entry: EvalRun, life: RunnerLink | undefined): Promise<Record<string, unknown>> {
  let timer: NodeJS.Timeout | undefined;
  const waited = new Promise<null>((resolve) => {
    // No longer than a shell call may, for a call through afk-tool (AFK-7504).
    timer = setTimeout(() => resolve(null), commandHold(CALL_WAIT_MS));
  });
  try {
    const r = await Promise.race([entry.done, waited]);
    if (r && liveLink(entry.sessionId) === life && !life?.died) entry.read = true;
    if (r) return r;
    // Until the eval prints, where its pod stands is all there is to say, and the tail says it too (AFK-10847).
    const waiting = entry.output ? null : (entry.pod?.line ?? null);
    return { state: "running", run: entry.id, since: entry.startedAt, ...(waiting ? { pod: waiting } : {}), tail: waiting ?? entry.output.slice(-4_000), next: `call run_eval again with run: ${entry.id} to keep waiting` };
  } finally {
    clearTimeout(timer);
  }
}
