/**
 * `npm run eval` — the plugin eval suite, and a record of what it cost
 * (AFK-320).
 *
 *   npm run eval                          # the full sweep, ceiling $150
 *   npm run eval:pilot                    # one run per arm, ceiling $20
 *   npm run eval -- --case do-todo-* -j 4 # anything else goes to the CLI
 *   npm run eval:pilot -- --case do-todo-small-change --tag by-command
 *                                         # its twin, with afk's tools as a command (AFK-7506)
 *
 * This is a thin wrapper around `claude plugin eval` and nothing more. It
 * runs the CLI with the flags the two scripts used to carry, forwards
 * whatever you pass after `--`, inherits stdio so the CLI's own progress
 * display is untouched, and exits with the CLI's own code — so
 * `--threshold`'s exit 1 still fails a check and exit 2 still means the cost
 * ceiling stopped it — or with its own 3, 4 or 5 where it refused before
 * anything was spent. **Recording what a run cost must not change how a run
 * is run**, or people route around the wrapper and the ledger goes blind
 * again, which is the whole thing this was built to fix.
 *
 * What it adds at the end is the run's cost posted to the afk that spawned
 * it, or a reason it was not, how each run ended, and the generator's lines
 * below. It also puts the runs' workspaces under the home rather than /tmp,
 * where the CLI's sandbox refuses their writes (AFK-15357).
 *
 * **And the suite it runs is this tree's** (AFK-5365). The case files'
 * briefings and the harness tools' descriptions are written from the code
 * by `scripts/gen-eval-suite.mts`, and the committed copies are the
 * lander's, so a branch holds them as main had them. The wrapper runs the
 * generator first, and a run scores the branch's own text; a failed
 * generation exits 5 before anything is spent. The generator also writes
 * each case's whole tool catalogue from its committed overlay, which the
 * CLI reads and git ignores (AFK-12919). After the run it says again,
 * one line a root, which files the generator rewrote or removed, or that it
 * rewrote nothing: those are now changed in the working tree, and stay the
 * lander's to commit. Like the account below, this changes what a run reads,
 * and on purpose.
 *
 * Each case's digest of that suite (AFK-12226, `eval-suite/digest.ts`) is
 * read before the CLI starts, and written after the run into its report as
 * `afkCaseDigests`, for each case the report holds: `run_eval` records them,
 * so a Verify ask counts the run for any head whose suite reads the same.
 *
 * **And the account it runs on** (AFK-3195). The CLI starts only on a Claude
 * credential the run names, `--claude-token NAME`, NAME a variable naming a
 * file that holds a setup-token; with none it is refused before anything is
 * spent, exiting 3. Started bare, it would fall back to the Mac's own
 * claude.ai login, outside every pool. `eval-token.ts` says how. This is the
 * one place the wrapper changes how a run is run, and on purpose.
 *
 *   npm run eval:pilot -- --case do-todo-small-change --claude-token MY_TOKEN
 *
 * In a cell pod (AFK-4069) no flag is named: the run draws on the session's
 * own account through the cell's gateway, and its cost is posted to the
 * session's own runner route, `/api/runner/<id>/eval-spend`, with the
 * session's runner token from the git config afk writes, since the cell
 * agent forwards a pod nothing else of the hub's. Until AFK-4320 a pod's
 * seccomp and AppArmor stop bubblewrap, which the CLI runs every child's
 * Bash in, so there the wrapper checks first and refuses, exiting 4, unless
 * `--no-sandbox-check` says to go ahead with the scores void.
 *
 * **Why a wrapper and not a harness tool.** The harness MCP server is
 * in-process, so a script has no way to call one; and a tool an agent must
 * remember to call is a tool an agent will forget. `sessionEnv()` gives every
 * session `AFK_URL` and `AFK_SESSION_ID`, so a `npm run eval` from any
 * session's Bash reports to the afk that started it, against that session's
 * own todo, with nothing to remember.
 *
 * **Exit 2 is not "nothing was spent".** The ceiling is checked *before each
 * run launches*, not before the first, so an aborted sweep has already paid
 * for everything up to the abort and its `costUsd` is the true figure —
 * AFK-308 spent $0.74 passing `0.001` to parse-check the case files. Of the
 * seven pilot reports on disk, `pilot5` is `partial: true` and cost $2.71. A
 * wrapper that discarded that would be wrong every time it mattered.
 *
 * **$0 is also a real answer.** Three of those seven pilots cost exactly
 * nothing, every run having errored before it spent anything. There is no row
 * to write, and saying so is not a failure.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { BY_COMMAND_EVAL_DIR, byCommandRun } from "../src/lib/eval-suite/by-command";
import { prepareAfkTool } from "./eval-afk-tool.mjs";
import { evalRuns } from "./eval-runs";
import { readEvalReport } from "../src/lib/eval-report";
import { caseDigests, casesAt, withDigests } from "../src/lib/eval-suite/digest";
import { evalLaunch, generatedFirst, REFUSED_EXIT, SANDBOX_EXIT, sandboxGate, withoutOwnAblation } from "../src/lib/eval-token";

/** Today's flags, moved here verbatim from the two package.json scripts. */
const COMMON = [
  "plugin",
  "eval",
  "./plugin/afk",
  "--ablation",
  "with-without",
  "--scaffold",
  "--trust-plugin",
  "--allow-tools",
  "Edit",
  "Write",
  "Bash",
  "ListAgents",
  "SendMessage",
  "--no-publish",
];

/** The full sweep: three runs a case in each arm, and a cap rather than a budget. */
const SWEEP = ["--max-cost-usd", "150"];

/** One run per arm, a tighter ceiling, and the sandboxes kept for diagnosis. */
const PILOT = ["--runs", "1", "--max-cost-usd", "20", "--keep-temp"];

/** Where reports go when the caller does not say — gitignored, beside the cases. */
const RESULTS = path.join("plugin", "afk", "evals", "results");

async function main(): Promise<never> {
  const argv = process.argv.slice(2);
  const pilot = argv.includes("--pilot");
  const launch = evalLaunch(
    argv.filter((a) => a !== "--pilot"),
    process.env,
    (file) => readFileSync(file, "utf8"),
  );
  if ("refusal" in launch) {
    console.error(`[afk] ${launch.refusal}`);
    process.exit(REFUSED_EXIT);
  }
  // Before anything is spent: in a cell, whether the runs' sandbox can start (AFK-4320).
  const gate = sandboxGate(launch.cell, launch.args, sandboxStarts);
  if ("refusal" in gate) {
    console.error(`[afk] ${gate.refusal}`);
    process.exit(SANDBOX_EXIT);
  }
  const passed = gate.args;
  // Before anything is spent, and before prepareAfkTool copies the harness mocks out: the suite as this tree writes it (AFK-5365).
  process.exit(await generatedFirst(generateSuite, () => evaluate(launch, gate, passed, pilot), (line) => console.log(line)));
}

/** The run itself, once the suite is written: the CLI, then its cost posted. Resolves to the CLI's exit code. */
async function evaluate(
  launch: { env: Record<string, string | undefined>; credential: string; cell: boolean },
  gate: { scoresVoid: boolean },
  passed: string[],
  pilot: boolean,
): Promise<number> {
  // A directory we named, so the report can be found without globbing for
  // "the newest" — which would pick up a previous run's file whenever this
  // run died before writing one. A caller's own --output-dir wins, and the
  // startedAt guard below is what covers a caller who points it somewhere
  // that already holds a report.
  const told = outputDirIn(passed);
  const outputDir = told ?? path.join(RESULTS, stamp());
  if (!told) mkdirSync(outputDir, { recursive: true });

  // A caller's own ceiling replaces ours rather than following it, so the
  // CLI's first lines show the one they asked for.
  const ceiling = passed.some((a) => a === "--max-cost-usd" || a.startsWith("--max-cost-usd="));
  const preset = withoutCeiling(pilot ? PILOT : SWEEP, ceiling);
  // `--tag by-command` runs the command-mode twins (AFK-7506): their own
  // eval directory, where no harness mock applies, and the fake afk-tool on
  // the PATH, in a directory under the home that the runs' Bash can read.
  const byCommand = byCommandRun(passed);
  const toolDir = byCommand ? path.join(homedir(), ".afk-eval-tool", `${stamp()}-${process.pid}`) : null;
  let env = launch.env;
  if (toolDir) {
    prepareAfkTool(process.cwd(), toolDir);
    env = { ...env, PATH: `${toolDir}${path.delimiter}${env.PATH ?? process.env.PATH ?? ""}` };
    console.error(`[afk] afk's tools as a command: ${BY_COMMAND_EVAL_DIR}/, with afk-tool from ${toolDir}`);
  }
  const ownEvalDir = passed.some((a) => a === "--eval-dir" || a.startsWith("--eval-dir="));

  // A caller's own arm replaces ours the same way (AFK-5359): `--ablation none` runs the with-plugin arm alone.
  const args = [
    ...withoutOwnAblation(COMMON, passed),
    ...preset,
    ...(told ? [] : ["--output-dir", outputDir]),
    ...(byCommand && !ownEvalDir ? ["--eval-dir", BY_COMMAND_EVAL_DIR] : []),
    ...passed,
  ];

  // The suite as the generator just wrote it, before the CLI runs anything in the tree.
  const digests = caseDigests(process.cwd(), casesAt(process.cwd()));
  const startedAt = new Date();
  if (gate.scoresVoid) console.error(`[afk] ${VOID}`);
  const reportPath = path.join(outputDir, "aggregate-result.json");
  const settle = async () => {
    if (toolDir) rmSync(toolDir, { recursive: true, force: true });
    if (gate.scoresVoid) {
      writeFileSync(path.join(outputDir, "SCORES-VOID.txt"), `${VOID}\n`);
      console.error(`[afk] ${VOID}`);
    }
    stampDigests(reportPath, digests);
    await record(reportPath, startedAt, launch.credential, launch.cell, gate.scoresVoid);
  };
  return evalRuns({ home: homedir(), args, env, reportPath, start: (a, e) => run("claude", a, e), settle, say: (line) => console.log(line) });
}

/**
 * `scripts/gen-eval-suite.mts`, run by this node with wasm code GC off for
 * the PGlite it opens, as the lander's checks run every node with it
 * (AFK-2614). Its output goes to ours as it comes, and is kept for the lines
 * said again after the run.
 */
function generateSuite(): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    let output = "";
    const child = spawn(process.execPath, ["--no-wasm-code-gc", "--import", "tsx", "scripts/gen-eval-suite.mts"], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      process.stdout.write(chunk);
    });
    child.on("error", (e) => {
      console.error(`[afk] could not start the eval suite's generator: ${e.message}`);
      resolve({ code: 1, output });
    });
    child.on("close", (code, signal) => resolve({ code: code ?? (signal ? 1 : 1), output }));
  });
}

/** What a run past the sandbox check says, beside its report and in its row. */
const VOID =
  "this run went ahead without its sandbox (--no-sandbox-check): every run's Bash failed, so its scores mean nothing (AFK-4320)";

/** Whether bubblewrap can make the namespaces `claude plugin eval` runs each child's Bash in. */
function sandboxStarts(): boolean {
  const probe = spawnSync("bwrap", ["--unshare-all", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "true"], { stdio: "ignore" });
  return probe.status === 0;
}

/** The CLI, with our stdio and the env `evalLaunch` made, and whatever it exits with. A signal reads as 1. */
function run(command: string, args: string[], env: Record<string, string | undefined>): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: "inherit", env: env as NodeJS.ProcessEnv });
    child.on("error", (e) => {
      console.error(`[afk] could not start ${command}: ${e.message}`);
      resolve(1);
    });
    child.on("exit", (code, signal) => resolve(code ?? (signal ? 1 : 1)));
  });
}

/**
 * The digest of each case the report holds, written into it as
 * `afkCaseDigests` (AFK-12226). Never throws: a report it can't read or
 * write keeps none, and the run's code and cost are as they were.
 */
function stampDigests(reportPath: string, digests: Record<string, string>): void {
  try {
    const stamped = withDigests(readFileSync(reportPath, "utf8"), digests);
    if (stamped === null) throw new Error("the report is not JSON");
    writeFileSync(reportPath, stamped);
  } catch (e) {
    console.log(`[afk] the cases' digests weren't written into the report (${e instanceof Error ? e.message : String(e)})`);
  }
}

/**
 * Post the run's cost, and say in one line what became of it.
 *
 * Never throws and never touches the exit code: the code answers "did the
 * evals pass", and afk's bookkeeping must not change that answer in either
 * direction — a failed post must not turn a green $76 sweep red.
 *
 * Where the post fails, the line carries the report's path, so the figure
 * survives the scrollback and can be filed by hand.
 */
async function record(reportPath: string, startedAt: Date, credential: string, cell: boolean, scoresVoid: boolean): Promise<void> {
  const url = process.env.AFK_URL;
  const sessionId = process.env.AFK_SESSION_ID;

  let json: string;
  try {
    json = readFileSync(reportPath, "utf8");
  } catch {
    console.log(`[afk] no report at ${reportPath} — nothing recorded`);
    return;
  }

  const read = readEvalReport(json, startedAt);
  if ("error" in read) {
    console.log(`[afk] ${read.error} (${reportPath}) — nothing recorded`);
    return;
  }
  // The row says which credential paid: its variable's name, never its value, or in a cell the session's own account.
  const spend = { ...read.spend, label: `${read.spend.label} · on ${credential}${scoresVoid ? " · scores void, no sandbox" : ""}` };
  const cost = `$${spend.costUsd.toFixed(2)}`;

  if (spend.costUsd <= 0) {
    console.log(`[afk] this run cost nothing — no spend recorded (${spend.label})`);
    return;
  }
  if (!url) {
    console.log(
      `[afk] AFK_URL is not set — ${cost} was not recorded. ` +
        `An eval run reports its cost to the afk that started it; this one was started outside afk.`,
    );
    return;
  }

  const base = url.replace(/\/+$/, "");
  const post = cell ? cellPost(base, sessionId) : { endpoint: `${base}/api/spend/eval`, headers: {} };
  if ("error" in post) {
    console.log(`[afk] ${post.error} — ${cost} was not recorded, ${reportPath}`);
    return;
  }
  const { endpoint } = post;
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", ...post.headers },
      body: JSON.stringify({
        costUsd: spend.costUsd,
        startedAt: spend.startedAt,
        label: spend.label,
        ...(cell ? {} : { sessionId: sessionId ?? null, cwd: process.cwd() }),
      }),
    });
    if (!res.ok) {
      const said = (await res.text().catch(() => "")).slice(0, 200);
      console.log(`[afk] afk refused the cost (${res.status} ${said}) — ${cost}, ${reportPath}`);
      return;
    }
    console.log(
      `[afk] recorded ${cost}${spend.partial ? " (partial run)" : ""} — ${spend.label}` +
        `${sessionId ? "" : ", against no todo"}`,
    );
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    console.log(`[afk] could not reach afk at ${endpoint}: ${why} — ${cost}, ${reportPath}`);
  }
}

/**
 * Where a cell pod posts its cost: its session's own runner route, as that
 * session's runner, by the bearer in the git config afk writes for afk's
 * remote. The hub reads the todo and account from the session, never the body.
 */
function cellPost(base: string, sessionId: string | undefined): { endpoint: string; headers: Record<string, string> } | { error: string } {
  const config = process.env.AFK_GIT_CONFIG;
  if (!sessionId || !config) return { error: "AFK_SESSION_ID or AFK_GIT_CONFIG is not set in this pod" };
  let header = "";
  try {
    header = execFileSync("git", ["config", "--file", config, "--get-urlmatch", "http.extraheader", `${base}/git/`], { encoding: "utf8" }).trim();
  } catch {
    // No header for afk's remote: said below, without the file's contents.
  }
  const bearer = /^authorization:\s*(Bearer \S+)$/i.exec(header)?.[1];
  if (!bearer) return { error: "the git config afk wrote holds no session token for afk's remote" };
  return { endpoint: `${base}/api/runner/${sessionId}/eval-spend`, headers: { authorization: bearer } };
}

/** A preset with its `--max-cost-usd` pair taken out, where the caller names one. */
function withoutCeiling(preset: string[], drop: boolean): string[] {
  if (!drop) return preset;
  const at = preset.indexOf("--max-cost-usd");
  return at < 0 ? preset : [...preset.slice(0, at), ...preset.slice(at + 2)];
}

/** A caller's own `--output-dir`, in either spelling the CLI accepts. */
function outputDirIn(args: string[]): string | null {
  const flag = args.indexOf("--output-dir");
  if (flag >= 0 && args[flag + 1]) return args[flag + 1];
  const joined = args.find((a) => a.startsWith("--output-dir="));
  return joined ? joined.slice("--output-dir=".length) : null;
}

/** `20260919-142233` — sortable, and one per run to the second. */
function stamp(): string {
  const iso = new Date().toISOString();
  return `${iso.slice(0, 10).replace(/-/g, "")}-${iso.slice(11, 19).replace(/:/g, "")}`;
}

void main();
