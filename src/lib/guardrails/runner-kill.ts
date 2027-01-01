/**
 * Whether a `pkill`, `killall`, or `kill` fed by a `pgrep` reaches the
 * session's own runner (AFK-15351), which the deny list asks of each Bash
 * command. Pid 1 in a cell pod is `sh -c` with its whole script on its
 * command line, so `pkill -f "while :"`, run to stop a session's own busy
 * loops, stops pid 1 too, and the runner with it.
 *
 * It matches as procps does: an extended regex, over a process's name, or
 * with `-f` over its whole command line. The pattern is a session's text run
 * on the hub's own thread, so only a pattern that can't backtrack without
 * limit is judged (`procps-pattern.ts`), and only so many to a command
 * (`COMMAND_POINTS`). Every other one goes through, as does one a shell
 * variable leaves unknowable. A guard against slips, not a wall.
 */
import { type Options, readOptions, signalOf } from "./procps-options";
import { readPattern } from "./procps-pattern";

/** One of the processes that hold the session up: what it is, its name (`comm`), and its command line, arguments joined by spaces. */
interface RunnerProcess {
  what: string;
  comm: string;
  line: string;
}

/** Pid 1's script: `SESSION_PID1` in `cell-agent/templates.mts`, which the server can't import. `runner-kill.test.ts` holds the two equal. */
export const PID1_SCRIPT = [
  "ulimit -c 0",
  "/opt/afk/bin/node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON /opt/afk/app/runner/runner.mts & r=$!",
  "trap 'kill -TERM $r 2>/dev/null; wait $r 2>/dev/null; exit 143' TERM INT",
  "wait $r",
  "while :; do sleep 3600 & wait $!; done",
].join("\n");

/** The runner's own command line, as pid 1's script starts it. */
const RUNNER_LINE = /^(\S*\/node .*) & r=\$!$/m.exec(PID1_SCRIPT)?.[1] ?? "";

/**
 * The words on a CLI's command line that are the same in every session, in
 * their order, with the session's name where it is known. Its model, its
 * tools and its files' names vary, and are left out.
 */
export function cliLine(sessionName = ""): string {
  return [
    "/opt/afk/bin/claude --output-format stream-json --verbose --input-format stream-json",
    "--permission-prompt-tool=stdio --setting-sources=user,project --permission-mode=bypassPermissions",
    "--allow-dangerously-skip-permissions --include-partial-messages --plugin-dir-no-mcp=/opt/afk/plugin/afk",
    `--name ${sessionName} --mcp-config /afk-secrets/ --replay-user-messages --settings /afk-secrets/`,
  ].join(" ");
}

/** kiro-cli's command line, as `kiro-engine.ts` starts it. */
export const KIRO_LINE = "/opt/afk/bin/kiro-cli acp --agent-engine v3";

/**
 * What one command line is judged with: the session's name, and how many
 * more points (`Pattern` in `procps-pattern.ts`) its patterns may cost in
 * all, nested `bash -c` strings included. A command can hold any number of
 * patterns, all judged in one turn of the hub's thread.
 */
export interface Judging {
  name?: string;
  pointsLeft: number;
}

/**
 * The points one command line is given: four of the dearest patterns judged,
 * or 36 of plain words. At about 4 ms a point that is 150 ms at most, where
 * the stall log tells of 500 (`AFK_STALL_MS`). A pattern past it goes through.
 */
export const COMMAND_POINTS = 36;

function runnerProcesses(sessionName?: string): RunnerProcess[] {
  return [
    { what: "pid 1, the shell its runner runs under", comm: "sh", line: `/bin/sh -c ${PID1_SCRIPT}` },
    { what: "its runner", comm: "MainThread", line: RUNNER_LINE },
    { what: "its CLI", comm: "claude", line: cliLine(sessionName) },
    { what: "its CLI", comm: "kiro-cli", line: KIRO_LINE },
  ];
}

/**
 * Options that narrow which processes match by what this doesn't read, so the
 * command goes through. `-A` leaves out the command's own ancestors, which
 * the session's own processes all are.
 */
const NARROWS = { pgrep: [..."AFgOPrst", "cgroup", "ns"], pkill: [..."AFgOPrst", "cgroup", "ns"], killall: [..."yonZ"] };

/** The commands that pick processes by a pattern or a name. */
type PatternCommand = keyof typeof NARROWS;

/** Whether a process is one a command's operands pick, or null where this can't tell. */
type Matcher = ((p: RunnerProcess) => boolean) | null;

/** `killall`'s operands, each a process's exact name. */
function byExactName({ flags, operands }: Options): Matcher {
  const named = (name: string) => (flags.has("I") ? name.toLowerCase() : name);
  return (p) => operands.some((o) => named(o) === named(p.comm));
}

/** A pattern over a process's name, or with `-f` its whole line. `anyCase` is the flag its command spells that with. */
function byPattern({ flags, operands }: Options, anyCase: string, judging: Judging): Matcher {
  const pattern = readPattern(operands[0] ?? "");
  if (!pattern || pattern.points > judging.pointsLeft) return null;
  judging.pointsLeft -= pattern.points;
  const { source } = pattern;
  try {
    // Over the whole text, newlines included, as regexec reads it: `s`, and never `m`.
    const re = new RegExp(flags.has("x") ? `^(?:${source})$` : source, flags.has(anyCase) ? "is" : "s");
    return (p) => re.test(flags.has("f") ? p.line : p.comm);
  } catch {
    return null;
  }
}

function matcherOf(cmd: PatternCommand, options: Options, judging: Judging): Matcher {
  if (cmd === "killall") return options.flags.has("r") ? byPattern(options, "I", judging) : byExactName(options);
  const matches = byPattern(options, "i", judging);
  return matches && options.flags.has("v") ? (p) => !matches(p) : matches;
}

/**
 * Which of the session's own processes a `pkill`, `pgrep` or `killall`
 * matches, in words, or null for none. `-n` and `-o` pick one match by its
 * age, which this can't see, so they are judged as if they picked that one.
 */
export function reachesRunner(cmd: PatternCommand, args: string[], judging: Judging): string | null {
  const options = readOptions(cmd, args);
  if (signalOf(cmd, options) === "0" || NARROWS[cmd].some((flag) => options.flags.has(flag))) return null;
  const matches = matcherOf(cmd, options, judging);
  return (matches && runnerProcesses(judging.name).find(matches)?.what) ?? null;
}

/** What fills the variables it is given from its input. */
const READERS = new Set(["read", "mapfile", "readarray"]);

/**
 * The variables a line assigns only from `$!`, the pids of what it started
 * itself: `L=$!`, or `PIDS="$PIDS $!"`. One also assigned anything else isn't
 * one, nor is a `for` loop's, nor one a `read`, `mapfile` or `readarray`
 * fills. `run` is the line's commands past their prefixes.
 */
function ownPidVariables(commands: string[][], run: string[][]): Set<string> {
  const looped = commands.filter(([head]) => head === "for").map((words) => words[1]);
  const other = new Set([...looped, ...run.filter(([cmd]) => READERS.has(cmd)).flat()]);
  const own = new Set<string>();
  for (const word of commands.flat()) {
    const [, name, value] = /^(\w+)\+?=([^]*)$/.exec(word) ?? [];
    if (!name) continue;
    const rest = value.replace(/\$(?:\{(\w+|!)\}|(\w+|!))/g, (all, braced, bare) => ([name, "!"].includes(braced ?? bare) ? "" : all));
    (rest.trim() ? other : own).add(name);
  }
  return new Set([...own].filter((name) => !other.has(name)));
}

/** Whether a word of a `kill` is a pid of the line's own: a number, a job, `$!`, or a variable filled from `$!`. */
function isOwnPid(word: string, own: Set<string>): boolean {
  if (/^(?:-?\d+|%.*|\$!|\$\{!\})$/.test(word)) return true;
  const [, braced, bare] = /^-?\$(?:\{(\w+)\}|(\w+))$/.exec(word) ?? [];
  return own.has(braced ?? bare);
}

/** A `kill` whose pids come from elsewhere: another variable, a command's output, or `xargs`. */
function killsFoundPids([cmd, ...args]: string[], own: Set<string>): boolean {
  if (cmd !== "kill") return false;
  const options = readOptions("kill", args);
  const lists = options.flags.has("l") || options.flags.has("L");
  if (lists || signalOf("kill", options) === "0") return false;
  return !options.operands.length || options.operands.some((o) => !isOwnPid(o, own));
}

/** A command line with each command substitution unquoted and written `$(…)`, so that splitting it finds the commands inside. */
export function substitutionsOpened(line: string): string {
  return line.replace(/`([^`]*)`/g, "$($1)").replace(/"(\$\([^()]*\))"/g, "$1");
}

/**
 * Which of the session's own processes a `kill` on this line is fed by a
 * `pgrep`, in words, or null: `kill $(pgrep …)`, `pgrep … | xargs kill`, or a
 * `kill` after the `pgrep` of pids that aren't plainly the line's own. It
 * doesn't follow where those came from, so `pgrep -f sleep; kill $(cat
 * run.pid)` is taken as fed by the `pgrep` too. `commands` is the line's
 * simple commands in order, its substitutions opened, and `bare` takes the
 * prefixes off one.
 */
export function killFedByPgrep(commands: string[][], bare: (words: string[]) => string[], judging: Judging): string | null {
  const run = commands.map(bare);
  const own = ownPidVariables(commands, run);
  const kills = run.map((words) => killsFoundPids(words, own));
  const last = kills.lastIndexOf(true);
  for (const [i, [cmd, ...args]] of run.entries()) {
    // `kill $(pgrep …)` splits into `kill $` and the `pgrep`; every other form kills after it.
    const fed = last > i || (kills[i - 1] && run[i - 1].at(-1)?.endsWith("$"));
    const what = cmd === "pgrep" && fed ? reachesRunner("pgrep", args, judging) : null;
    if (what) return what;
  }
  return null;
}
