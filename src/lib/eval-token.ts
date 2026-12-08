/**
 * Which Claude account `npm run eval` draws on (AFK-3195).
 *
 * `claude plugin eval` starts CLI processes of its own, and none of afk's
 * account tokens reaches a session's Bash (AFK-859). Started bare, the CLI
 * falls back to the machine's claude.ai login in the Keychain: a person's
 * own sign-in, outside every pool and meter. So the wrapper starts it only
 * on a credential its run names, `--claude-token NAME`, where `NAME` is a
 * variable whose value is the path of a file holding a setup-token — the
 * shape the Credentials card hands a Do, and one a terminal outside afk can
 * make with an `export`. The token reaches the CLI as
 * `CLAUDE_CODE_OAUTH_TOKEN`, and every other provider variable is dropped
 * first (`withoutProviderEnv`), so nothing outranks it and nothing falls
 * back: an inherited `CLAUDE_CODE_OAUTH_TOKEN` is dropped, not honoured, so
 * there is one route. With none named, the run is refused before anything is
 * spent, and the wrapper exits with `REFUSED_EXIT`.
 *
 * The variable's value is read only as a path, never as the token itself,
 * and no refusal prints it, so a token pasted into the variable by mistake
 * is not echoed.
 *
 * **In a cell pod** (AFK-4069) there is no flag to name. A pod reaches no
 * Claude host but through its cell's egress gateway, which refuses
 * api.anthropic.com, and the gateway's model listener takes only the
 * session's own gateway token. A session's pod holds none: its
 * `ANTHROPIC_BASE_URL` names its runner's forwarder, which puts the token on
 * (AFK-9773). Nor does an eval's: its base URL and proxy name its pod's own
 * forwarder (AFK-9774). So there the CLI keeps `ANTHROPIC_BASE_URL` and is
 * handed a placeholder as `CLAUDE_CODE_OAUTH_TOKEN`, and the gateway
 * swaps in the session's own account (AFK-2758): the run draws on that
 * account's slot, inside its pool and meter, and nothing real sits in the
 * pod. `--claude-token` is refused there, since a token of its own would only
 * be refused at the gateway.
 */
import { withoutProviderEnv } from "./account-token";
import { placeholderFor } from "./gateway/launch";

/** The flag a run names its credential with. */
export const TOKEN_FLAG = "--claude-token";

/** How to get one, said by every refusal. */
const HOW =
  "A run never draws on this Mac's own claude.ai login, a file under ~/.afk/accounts or a Tier key. " +
  "In an afk session in a cell, a run draws on the session's own account with no flag. " +
  "In an afk session on a Mac, ask the ops manager (kind ops) for a Claude setup-token on the Credentials card " +
  "that reaches your todo; it arrives at your next start as a variable naming a file. " +
  "Outside afk, run `claude setup-token`, save the token to a mode-600 file and export a variable naming it.";

/** The wrapper's exit code for a refusal: not the CLI's 1 (threshold) or 2 (ceiling). */
export const REFUSED_EXIT = 3;

/** What a run in a cell pod draws on, as its spend row's label says. */
export const CELL_CREDENTIAL = "the session's own account";

export type EvalLaunch =
  | { args: string[]; env: Record<string, string | undefined>; credential: string; cell: boolean }
  | { refusal: string };

/**
 * The CLI's arguments with the flag taken out, and its environment, or why
 * the run is refused. `read` reads a file as text and throws where it can't.
 */
export function evalLaunch(
  argv: string[],
  env: Record<string, string | undefined>,
  read: (file: string) => string,
): EvalLaunch {
  const { name, args } = takeFlag(argv);
  const gateway = cellGatewayToken(env);
  if (gateway) {
    if (name !== undefined) {
      return {
        refusal:
          `refused: ${TOKEN_FLAG} has no use in a cell pod, whose gateway refuses every Claude host but its own ` +
          `model listener. Run without it: the run draws on this session's own account through the gateway.`,
      };
    }
    const child = withoutProviderEnv(env);
    child.ANTHROPIC_BASE_URL = env.ANTHROPIC_BASE_URL;
    // As gatewayLaunch sets it, so an eval scores the tool search production runs (AFK-5589).
    child.ENABLE_TOOL_SEARCH = "true";
    child.CLAUDE_CODE_OAUTH_TOKEN = gateway;
    return { args, env: child, credential: CELL_CREDENTIAL, cell: true };
  }
  if (name === undefined) {
    return {
      refusal:
        `refused: no Claude credential named. Name one with \`${TOKEN_FLAG} NAME\`, NAME a variable ` +
        `naming a file that holds a setup-token. ${HOW}`,
    };
  }
  if (name === "") return { refusal: `refused: ${TOKEN_FLAG} wants a variable's name after it. ${HOW}` };
  const file = env[name];
  if (!file) {
    return {
      refusal:
        `refused: ${name} is not set here. A credential on the Credentials card reaches only the jobs ` +
        `and todos its row names, and only at a session's start. ${HOW}`,
    };
  }
  let token: string;
  try {
    token = read(file).trim();
  } catch {
    return { refusal: `refused: ${name} does not name a file this run can read. ${HOW}` };
  }
  if (!token) return { refusal: `refused: the file ${name} names is empty. ${HOW}` };

  const child = withoutProviderEnv(env);
  delete child[name];
  child.CLAUDE_CODE_OAUTH_TOKEN = token;
  return { args, env: child, credential: name, cell: false };
}

/**
 * What a run's CLI gives the gateway's model listener, where this is a cell
 * pod whose CLI reaches Claude through it, `ANTHROPIC_BASE_URL` set: in a
 * session's pod, whose base URL and proxy both name its runner's forwarder on
 * loopback with no userinfo (AFK-9773), a placeholder, which the forwarder
 * replaces with the session's token, and in an eval's pod the same (AFK-9774).
 * Null anywhere else, a proxy URL holding an afk gateway token included: no
 * cell agent makes that pod since AFK-9774 (AFK-10193).
 */
export function cellGatewayToken(env: Record<string, string | undefined>): string | null {
  if (!env.ANTHROPIC_BASE_URL) return null;
  const proxy = env.HTTPS_PROXY ?? env.https_proxy;
  if (!proxy) return null;
  let base: URL;
  let via: URL;
  try {
    base = new URL(env.ANTHROPIC_BASE_URL);
    via = new URL(proxy);
  } catch {
    return null;
  }
  return base.hostname === "127.0.0.1" && via.hostname === "127.0.0.1" && !via.username && !via.password
    ? placeholderFor("CLAUDE_CODE_OAUTH_TOKEN")
    : null;
}

/** `--claude-token NAME` or `--claude-token=NAME`, and the rest without it. */
function takeFlag(argv: string[]): { name: string | undefined; args: string[] } {
  let name: string | undefined;
  const args: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === TOKEN_FLAG) {
      name = argv[i + 1] ?? "";
      i++;
    } else if (a.startsWith(`${TOKEN_FLAG}=`)) {
      name = a.slice(TOKEN_FLAG.length + 1);
    } else {
      args.push(a);
    }
  }
  return { name, args };
}

/** The wrapper's exit code where a cell pod can't start the runs' sandbox. */
export const SANDBOX_EXIT = 4;

/** Runs anyway where the sandbox can't start, for a run that proves only the account or the spend row. */
export const NO_SANDBOX_FLAG = "--no-sandbox-check";

/**
 * Whether a run in a cell pod goes ahead, given whether bubblewrap can make
 * its namespaces there (`probe`). `claude plugin eval` runs each child's Bash
 * in bubblewrap and gives no way round it, and a cell pod's seccomp and
 * AppArmor refuse the user namespace it needs, so every run's Bash fails and
 * the scores measure that, not the plugin (AFK-4069's pilot). Such a run is
 * refused before anything is spent, until AFK-4320 lets the sandbox start;
 * `--no-sandbox-check` runs it anyway, with its scores void. The flag is
 * taken out of the arguments wherever it is given, and outside a cell
 * nothing is probed.
 */
export function sandboxGate(
  cell: boolean,
  argv: string[],
  probe: () => boolean,
): { args: string[]; scoresVoid: boolean } | { refusal: string } {
  const override = argv.includes(NO_SANDBOX_FLAG);
  const args = argv.filter((a) => a !== NO_SANDBOX_FLAG);
  if (!cell || probe()) return { args, scoresVoid: false };
  if (override) return { args, scoresVoid: true };
  return {
    refusal:
      `refused: bubblewrap can't make its namespaces in this cell pod, so every run's Bash would fail and ` +
      `the scores would measure that, not the plugin. Nothing was spent. AFK-4320 is the fix. To prove only ` +
      `the account or the spend row, pass ${NO_SANDBOX_FLAG}: the run goes ahead and its scores mean nothing.`,
  };
}

/** The flag that names which arms `claude plugin eval` runs: `with-without`, or `none` for the with-plugin arm alone. */
export const ABLATION_FLAG = "--ablation";

/**
 * The wrapper's own arguments, less its `--ablation` pair where the caller
 * names one, in either spelling (AFK-5359). A caller's arm replaces the
 * wrapper's rather than following it, as a caller's ceiling does, so the
 * CLI's first lines show the arm asked for and nothing leans on which of two
 * flags the CLI keeps.
 */
export function withoutOwnAblation(own: string[], passed: string[]): string[] {
  const named = passed.some((a) => a === ABLATION_FLAG || a.startsWith(`${ABLATION_FLAG}=`));
  const at = own.indexOf(ABLATION_FLAG);
  return !named || at < 0 ? own : [...own.slice(0, at), ...own.slice(at + 2)];
}

/** The wrapper's exit code where the suite's generator failed: no run started, nothing spent, no report to post. */
export const GENERATE_EXIT = 5;

/** What each root's generator line starts with, so the wrapper can find it in the generator's output. */
const GENERATED = "[afk] generated ";

/**
 * The generator's line for one root (AFK-5365): what it rewrote and removed
 * there, paths relative to the root, or that it rewrote nothing. One line a
 * root, since a shared preamble paragraph renders in some sixty briefings
 * and `run_eval` hands back only the tail of what a run printed.
 */
export function generatedLine(root: string, rewrote: string[], removed: string[]): string {
  if (rewrote.length === 0 && removed.length === 0) return `${GENERATED}${root}: rewrote nothing`;
  const parts = [
    ...(rewrote.length > 0 ? [`rewrote ${rewrote.length}: ${rewrote.join(" ")}`] : []),
    ...(removed.length > 0 ? [`removed ${removed.length}: ${removed.join(" ")}`] : []),
  ];
  return `${GENERATED}${root}: ${parts.join("; ")}`;
}

/** Every root's line in the generator's output, and whether any rewrote or removed a file. */
export function generatedLines(output: string): { lines: string[]; changed: boolean } {
  const lines = output.split("\n").filter((l) => l.startsWith(GENERATED));
  return { lines, changed: lines.some((l) => !l.endsWith(": rewrote nothing")) };
}

/**
 * What the eval suite's hand-back prints whenever it hands anything back
 * (AFK-12596), from `gen-eval-suite.mts --hand-back` and from the `copies`
 * check's `eval-suite.test.ts` alike (`eval-suite/hand-back.ts`, AFK-13378):
 * the `copies` check's own words for the day a cell refuses the hand-back for
 * its size, which a landing's failure carries above the refusal, since the
 * refusal names no product's command.
 */
export const HAND_BACK_BY_HAND =
  "[afk] if a cell refuses this hand-back for its size, run `pnpm eval:gen` and " +
  "`AFK_TOOLS_BASELINE=write pnpm vitest run src/lib/tools/schema-compat.test.ts`, and commit what they write: the landing then hands nothing back.";

/**
 * What the eval suite's hand-back prints of each root it handed back,
 * and `HAND_BACK_BY_HAND` after them wherever it handed anything back.
 */
export function handedBackLines(roots: { dir: string; stale: string[]; orphaned: string[] }[]): string[] {
  const lines = roots.map(({ dir, stale, orphaned }) => `${dir}: handed back ${stale.length} stale files` + (orphaned.length > 0 ? `, and ${orphaned.length} removed` : ""));
  return roots.some((r) => r.stale.length > 0 || r.orphaned.length > 0) ? [...lines, HAND_BACK_BY_HAND] : lines;
}

/** The wrapper's last line where the generator changed anything in the tree. */
export const GENERATED_TREE =
  "[afk] the files listed above are now changed in this working tree: the committed copies are the lander's " +
  "(Verification standard 1.2), so leave them out of your commits, or put one back with `git checkout -- <file>`.";

/**
 * Write the suite from the tree being run, then run it (AFK-5365). The case
 * files and the harness tools' descriptions are the lander's copies, so a
 * branch commits them as main had them; generating first makes a run score
 * the branch's own briefings and tools. A failed generation stops the run
 * before anything is spent. After the run, each root's line is said again,
 * last, where the tail of a long run still holds it.
 */
export async function generatedFirst(
  generate: () => Promise<{ code: number; output: string }>,
  run: () => Promise<number>,
  say: (line: string) => void,
): Promise<number> {
  const made = await generate();
  if (made.code !== 0) {
    say(`[afk] the eval suite's generator failed (exit ${made.code}), so no run started and nothing was spent`);
    return GENERATE_EXIT;
  }
  const code = await run();
  const { lines, changed } = generatedLines(made.output);
  for (const line of lines) say(line);
  if (changed) say(GENERATED_TREE);
  return code;
}
