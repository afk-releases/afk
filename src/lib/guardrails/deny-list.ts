import path from "node:path";
import type { HookCallbackMatcher, PreToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";
import { isAfkToolCall } from "./afk-tool-call";

/**
 * afk's deny list (AFK-1008, ADR 0098): what a session in a cell is refused
 * though nothing else stops it. In a cell a session runs in Claude Code's
 * full bypass, so no call is asked about: the boundary is its pod, its
 * credentials and its egress. Those keep the session's work in the pod, but
 * not the pod's own work from the session, so this refuses the two footguns
 * that lose it mid-task:
 *
 * 1. **A recursive delete of where the session stands:** `rm -r` (or a
 *    `find … -delete` with nothing to pick what it deletes) whose target is its working directory, a directory
 *    above it, its scratch root, its HOME or `/`, or every entry in one of
 *    them (`rm -rf ./*`).
 * 2. **Killing its runner:** `kill` of pid 1, 0 or -1, or `pkill`/`killall`
 *    of node or claude, which the runner and its CLI are.
 *
 * Short on purpose, as AFK-870 settled at AFK-1008's grilling: git's resets
 * and cleans are routine in a Do, and afk's remote already fences a push.
 * It reads the command as a shell would split it, into `bash -c` strings
 * too, and judges only what it can resolve: a target behind a variable it
 * doesn't know is let through. A guard, not a wall: a script that deletes
 * on the session's behalf goes past it, and the session's disk and
 * transcript are still there to recover from.
 */

/** The roots a session in a cell must not delete: its HOME and its scratch directory (`cells/pod-boot.ts`). */
export interface DenyRoots {
  home: string;
  scratch: string;
}

/** A cell pod's HOME and scratch directory, as its boot sets them (`POD.home`, `AFK_SCRATCH` in `cells/pod-boot.ts`). */
export const POD_ROOTS: DenyRoots = { home: "/afk-disk/home", scratch: "/afk-disk/scratch" };

/**
 * The shell, the only tool the list reads: Claude Code's Bash, and kiro-cli's
 * own names for its shell (AFK-6743), which a Kiro session's runner maps to
 * `Bash` but which the list also reads as they come, should one ever reach
 * it unmapped. Each carries `command`.
 */
export const DENY_LIST_TOOLS = ["Bash", "run_command", "execute_bash"] as const;
export const DENY_LIST_MATCHER = `^(${DENY_LIST_TOOLS.join("|")})$`;

const SEPARATORS = new Set([";", "&", "|", "&&", "||", "(", ")", "\n"]);
const PREFIXES = new Set(["command", "exec", "nohup", "time", "env", "sudo", "builtin", "xargs", "timeout", "nice", "stdbuf", "ionice"]);
/** A prefix's short options that take a value as the next word (`sudo -u root`, `timeout -s KILL`, `nice -n 5`). */
const PREFIX_SHORT_VALUES: Record<string, string> = { sudo: "CDghprtTuU", env: "CSu", timeout: "ks", nice: "n", stdbuf: "eio", ionice: "cn" };
/** A prefix's long options that take a value as the next word where no `=` joins it. */
const PREFIX_LONG_VALUES: Record<string, string[]> = {
  sudo: ["--chdir", "--close-from", "--group", "--host", "--prompt", "--role", "--type", "--user", "--other-user", "--command-timeout"],
  env: ["--chdir", "--split-string", "--unset"],
  timeout: ["--kill-after", "--signal"],
  nice: ["--adjustment"],
  stdbuf: ["--error", "--input", "--output"],
  ionice: ["--class", "--classdata"],
};
/** Operands a prefix takes before its command: `timeout`'s duration. */
const PREFIX_OPERANDS: Record<string, number> = { timeout: 1 };
const SHELLS = new Set(["sh", "bash", "zsh", "dash"]);
/**
 * Reserved words that open a command in a compound command's body (AFK-8321):
 * `for …; do rm -rf ~; done` runs `rm` after `do`, so the list reads past
 * them to the command they head, as it reads past a prefix.
 */
const RESERVED = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{"]);

/**
 * A command line in words, quotes taken off, split into its simple commands
 * at `;`, `&`, `|`, `&&`, `||`, parentheses and newlines. Rough by design:
 * no expansion beyond what `resolveTarget` does, no here-docs.
 */
export function simpleCommands(line: string): string[][] {
  const out: string[][] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  const endWord = () => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length) out.push(words);
    words = [];
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "'") {
      const close = line.indexOf("'", i + 1);
      const end = close === -1 ? line.length : close;
      word += line.slice(i + 1, end);
      inWord = true;
      i = end;
    } else if (c === '"') {
      let j = i + 1;
      while (j < line.length && line[j] !== '"') {
        if (line[j] === "\\" && j + 1 < line.length) j++;
        word += line[j];
        j++;
      }
      inWord = true;
      i = j;
    } else if (c === "\\" && i + 1 < line.length) {
      if (line[i + 1] !== "\n") word += line[i + 1];
      inWord = true;
      i++;
    } else if (c === " " || c === "\t") {
      endWord();
    } else if (SEPARATORS.has(c)) {
      endCommand();
    } else if (c === "#" && !inWord) {
      const nl = line.indexOf("\n", i);
      i = nl === -1 ? line.length : nl - 1;
    } else {
      word += c;
      inWord = true;
    }
  }
  endCommand();
  return out;
}

/** The command a simple command runs, past assignments, reserved words such as `do`, and prefixes such as `sudo` and `env`. */
function stripPrefixes(words: string[]): string[] {
  let i = 0;
  while (i < words.length) {
    const w = words[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || RESERVED.has(w)) i++;
    else if (PREFIXES.has(w)) {
      i++;
      // A prefix's own flags (`env -i`, `xargs -0`) are skipped as words, and
      // an option's value with it (`sudo -u root`, `timeout -s KILL`).
      const shortValues = PREFIX_SHORT_VALUES[w] ?? "";
      const longValues = PREFIX_LONG_VALUES[w] ?? [];
      while (i < words.length && words[i].startsWith("-")) {
        const flag = words[i++];
        if (flag === "--") break;
        // In a cluster the first letter that takes a value takes the rest of
        // the word (`-uroot`), or the next word where it ends the cluster (`-Eu root`).
        const at = flag.startsWith("--") ? -1 : [...flag.slice(1)].findIndex((c) => shortValues.includes(c));
        if (flag.startsWith("--") ? longValues.includes(flag) : at !== -1 && at === flag.length - 2) i++;
      }
      i += PREFIX_OPERANDS[w] ?? 0;
    } else break;
  }
  return words.slice(i);
}

/**
 * A target as the shell would see it from `cwd`: `~`, `$HOME`, `$AFK_SCRATCH`
 * and `$PWD` expanded, `*` or `.*` as its last part taken as every entry of
 * its directory (`contents`), and null where any other variable or glob
 * leaves it unknowable.
 */
export function resolveTarget(raw: string, cwd: string, roots: DenyRoots): { path: string; contents: boolean } | null {
  let t = raw;
  if (t === "~" || t.startsWith("~/")) t = roots.home + t.slice(1);
  t = t
    .replace(/\$\{HOME\}|\$HOME\b/g, roots.home)
    .replace(/\$\{AFK_SCRATCH\}|\$AFK_SCRATCH\b/g, roots.scratch)
    .replace(/\$\{PWD\}|\$PWD\b/g, cwd);
  if (t.includes("$") || t.includes("`")) return null;
  let contents = false;
  const base = path.posix.basename(t);
  if (base === "*" || base === ".*") {
    contents = true;
    t = path.posix.dirname(t);
  }
  if (/[*?[\]{}]/.test(t)) return null;
  return { path: path.posix.resolve(cwd, t), contents };
}

function within(dir: string, target: string): boolean {
  const rel = path.posix.relative(dir, target);
  return rel === "" || (!rel.startsWith("..") && !path.posix.isAbsolute(rel));
}

/** What a resolved delete would take of where the session stands, or null where it takes none of it. */
function protectedBy(target: string, cwd: string, roots: DenyRoots): string | null {
  if (target === "/") return "the root of the filesystem";
  if (target === path.posix.resolve(roots.home)) return "the session's HOME";
  if (target === path.posix.resolve(roots.scratch)) return "the session's scratch directory";
  if (within(target, path.posix.resolve(cwd))) return target === path.posix.resolve(cwd) ? "the session's working directory" : "a directory the session's working directory is in";
  return null;
}

/** `rm`'s targets where it deletes recursively, else none. */
function rmTargets(args: string[]): string[] {
  let recursive = false;
  const targets: string[] = [];
  let flags = true;
  for (const a of args) {
    if (flags && a === "--") flags = false;
    else if (flags && a.startsWith("--")) recursive ||= a === "--recursive";
    else if (flags && a.startsWith("-") && a.length > 1) recursive ||= /[rR]/.test(a);
    else targets.push(a);
  }
  return recursive ? targets : [];
}

/**
 * `find`'s starting points where it deletes everything under them: `-delete`
 * with no test to pick what it deletes (`-name`, `-type` and the like), only
 * the options that change how it walks. Else none.
 */
function findTargets(args: string[]): string[] {
  if (!args.includes("-delete")) return [];
  const starts: string[] = [];
  let i = 0;
  for (; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("-") || a === "(" || a === "!") break;
    starts.push(a);
  }
  const rest = args.slice(i);
  for (let j = 0; j < rest.length; j++) {
    const a = rest[j];
    if (a === "-mindepth" || a === "-maxdepth") j++;
    else if (!["-delete", "-depth", "-xdev", "-mount", "-H", "-L", "-P"].includes(a)) return [];
  }
  return starts.length ? starts : ["."];
}

/** Why `kill`, `pkill` or `killall` would kill the runner, or null. */
function killsRunner(cmd: string, args: string[]): string | null {
  const operands = args.filter((a) => !/^-[A-Za-z]/.test(a) && !/^-\d+$/.test(a) && a !== "-s" && a !== "--");
  if (cmd === "kill") {
    // `kill -9 -1` has the -1 among its flags; every number is read here.
    const pids = args.filter((a) => /^-?\d+$/.test(a));
    const hit = pids.find((p, i) => ["1", "0", "-1"].includes(p) && !(i === 0 && /^-\d+$/.test(p) && pids.length > 1 && args[0] === p));
    return hit ? `kill ${hit} reaches the session's runner, which is pid 1 in its pod` : null;
  }
  const named = operands.find((a) => /(^|[^A-Za-z])(node|claude)([^A-Za-z]|$)/i.test(a));
  return named ? `${cmd} ${named} would kill the session's runner and its CLI, which run as node` : null;
}

/**
 * Why a Bash command is refused by afk's deny list, or null where it isn't.
 * `cwd` is the session's working directory as its hook is told it. An
 * `afk-tool` call is let through unread (AFK-7505): it runs nothing else,
 * and its heredoc's lines are a tool's input, never commands.
 */
export function denyListVerdict(command: string, cwd: string, roots: DenyRoots, depth = 0): string | null {
  if (isAfkToolCall(command)) return null;
  for (const words of simpleCommands(command)) {
    const [cmd0, ...args] = stripPrefixes(words);
    if (!cmd0) continue;
    const cmd = path.posix.basename(cmd0);
    if (SHELLS.has(cmd) && depth < 3) {
      const c = args.indexOf("-c");
      if (c !== -1 && args[c + 1]) {
        const inner = denyListVerdict(args[c + 1], cwd, roots, depth + 1);
        if (inner) return inner;
      }
      continue;
    }
    const targets = cmd === "rm" ? rmTargets(args) : cmd === "find" ? findTargets(args) : [];
    for (const raw of targets) {
      const resolved = resolveTarget(raw, cwd, roots);
      if (!resolved) continue;
      const what = protectedBy(resolved.path, cwd, roots);
      if (what) {
        return (
          `afk's deny list refused this: \`${words.join(" ")}\` would delete ${resolved.contents ? "everything in " : ""}${what} (${resolved.path}), ` +
          "and the session's work with it. Delete what you mean by name, or cd out of a clone before removing it."
        );
      }
    }
    if (cmd === "kill" || cmd === "pkill" || cmd === "killall") {
      const why = killsRunner(cmd, args);
      if (why) return `afk's deny list refused this: ${why}. Stop the process you mean by its pid.`;
    }
  }
  return null;
}

/** The PreToolUse hook that applies the deny list, for a session in a cell. */
export function denyListHooks(roots: DenyRoots): HookCallbackMatcher[] {
  return [
    {
      matcher: DENY_LIST_MATCHER,
      hooks: [
        async (input) => {
          const pre = input as PreToolUseHookInput;
          const command = (pre.tool_input as { command?: unknown } | null)?.command;
          if (!(DENY_LIST_TOOLS as readonly string[]).includes(pre.tool_name) || typeof command !== "string") return { continue: true };
          const reason = denyListVerdict(command, pre.cwd, roots);
          if (!reason) return { continue: true };
          return {
            continue: true,
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: reason,
            },
          };
        },
      ],
    },
  ];
}
