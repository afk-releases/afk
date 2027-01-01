/**
 * The options of `kill`, `pkill`, `pgrep` and `killall`, read as getopt
 * reads them (AFK-15351), for `runner-kill.ts`: a value is never taken for
 * the pattern, and a redirection is no operand.
 */

/** A command's options by their short letter, each with its value where it takes one, and its operands. */
export interface Options {
  flags: Map<string, string>;
  operands: string[];
}

/** A command's options that take a value (by short letter, or a long name that has none), and its long names' short letters. */
interface OptionTable {
  values: string[];
  long: Record<string, string>;
}

const PROCPS = {
  values: ["d", "F", "g", "G", "O", "P", "r", "s", "t", "u", "U", "signal", "cgroup", "ns", "nslist"],
  long: {
    delimiter: "d", pidfile: "F", pgroup: "g", group: "G", older: "O", parent: "P", runstates: "r", session: "s", terminal: "t",
    euid: "u", uid: "U", full: "f", exact: "x", "ignore-case": "i", inverse: "v", queue: "q", "ignore-ancestors": "A",
  },
};
const TABLES = {
  pgrep: PROCPS,
  pkill: { ...PROCPS, values: [...PROCPS.values, "q"] },
  kill: { values: ["s", "n", "signal"], long: {} },
  killall: {
    values: ["y", "o", "s", "u", "n", "Z"],
    long: { "ignore-case": "I", "younger-than": "y", "older-than": "o", regexp: "r", signal: "s", user: "u", ns: "n", context: "Z" },
  },
};
/** A command whose options this reads. */
export type KillCommand = keyof typeof TABLES;

/** A signal as an option of its own: `-9`, `-KILL`, `-SIGTERM`. */
const SIGNAL = /^-(\d+|(?:SIG)?(?:HUP|INT|QUIT|ILL|TRAP|ABRT|BUS|FPE|KILL|USR1|SEGV|USR2|PIPE|ALRM|TERM|CHLD|CONT|STOP|TSTP|TTIN|TTOU|WINCH))$/;
const REDIRECT = /^\d*(?:<|>)/;

/** A command's words with its redirections taken out, each with its file where that is the next word. */
function withoutRedirects(words: string[]): string[] {
  return words.filter((w, i) => !REDIRECT.test(w) && !/^\d*(?:<|>>?)$/.test(words[i - 1] ?? ""));
}

/** A long option read into `flags`, and its letter where its value is the word after it, or null. */
function readLong(word: string, table: OptionTable, flags: Map<string, string>): string | null {
  const [name, value] = word.slice(2).split(/=([^]*)/);
  const key = table.long[name] ?? name;
  flags.set(key, value ?? "");
  return value === undefined && table.values.includes(key) ? key : null;
}

/**
 * A cluster of short options read into `flags`, and the one whose value is
 * the word after it, or null. The first letter that takes a value takes the
 * rest of the word, or the next word where it ends the cluster.
 */
function readCluster(word: string, table: OptionTable, flags: Map<string, string>): string | null {
  const letters = [...word.slice(1)];
  const at = letters.findIndex((c) => table.values.includes(c));
  const plain = at === -1 ? letters : letters.slice(0, at);
  for (const c of plain) flags.set(c, "");
  if (at === -1) return null;
  const value = letters.slice(at + 1).join("");
  flags.set(letters[at], value);
  return value ? null : letters[at];
}

/** One word read into `options`, and the option whose value is the word after it, or null. */
function readWord(word: string, table: OptionTable, { flags, operands }: Options): string | null {
  if (word.startsWith("--")) return readLong(word, table, flags);
  if (/^-./.test(word)) return readCluster(word, table, flags);
  operands.push(word);
  return null;
}

/** A command's options and operands, read as getopt does: options may follow the pattern, until `--`. */
export function readOptions(cmd: KillCommand, args: string[]): Options {
  const words = withoutRedirects(args);
  const end = words.includes("--") ? words.indexOf("--") : words.length;
  const options: Options = { flags: new Map(), operands: [] };
  let awaiting: string | null = null;
  for (const word of words.slice(0, end)) {
    const signal = SIGNAL.exec(word)?.[1];
    if (awaiting) options.flags.set(awaiting, word);
    else if (signal) options.flags.set("signal", signal);
    awaiting = awaiting || signal ? null : readWord(word, TABLES[cmd], options);
  }
  options.operands.push(...words.slice(end + 1));
  return options;
}

/** The signal a command sends where its options name one: `-9`, `-s KILL`, `--signal 0`. */
export function signalOf(cmd: KillCommand, { flags }: Options): string | undefined {
  // `pkill -s` and `pgrep -s` take a session, not a signal.
  const short = cmd === "kill" || cmd === "killall" ? (flags.get("s") ?? flags.get("n")) : undefined;
  return flags.get("signal") ?? short;
}
