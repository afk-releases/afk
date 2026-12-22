/**
 * The pipelines in a shell script that hand a reader which stops before its
 * input ends (rule 2.34 of the Verification standard, AFK-4661).
 *
 * Under `set -o pipefail` such a reader (`grep -q`, `grep -m`, `grep -l`,
 * `head`, an `awk` that calls `exit`, `sed … q`) leaves its writer with output
 * still to write, the writer dies of SIGPIPE, and the pipeline fails although
 * the reader matched. `earlyReaders` reads a script's text the way bash
 * splits it into pipelines, closely enough to find that shape: quotes,
 * `$( … )`, backticks, `<( … )`, arithmetic, comments, here-documents and
 * line continuations. It reads what a quoted string holds as a script too,
 * since a string handed to `sh -c` or a pod is one, so a quoted pipeline is
 * found and its line carries the marker, saying why its status can't matter.
 */

import { closeSync, openSync, readSync } from "node:fs";

/**
 * A reader that stops early: `line` is where it starts, and `markerLine` the
 * line that takes the marker, the first from there on whose end a comment can
 * follow, since a line continued with a backslash, or inside a quoted string,
 * can't carry one.
 */
export type EarlyReader = { line: number; markerLine: number; reader: string; text: string };

/** The marker a line carries where its pipeline's status can't matter: `# pipefail-ok: <why>`. */
export const MARKER = /#\s*pipefail-ok:\s*\S/;

/**
 * Whether a file with no extension starts with a shebang naming bash or sh.
 * It reads the file's first 200 bytes and no more, so a large file in the
 * tree, such as a crashed check's core dump, can't fail the read (AFK-14815).
 */
export function shebangShell(file: string): boolean {
  const fd = openSync(file, "r");
  try {
    const head = Buffer.alloc(200);
    const n = readSync(fd, head, 0, head.length, 0);
    return /^#!.*\b(ba)?sh\b/.test(head.subarray(0, n).toString("utf8").split("\n")[0]!);
  } finally {
    closeSync(fd);
  }
}

/** Whether a script sets pipefail, on a `set` line of its own (`set -euo pipefail`, `set -o pipefail`). */
export function setsPipefail(text: string): boolean {
  return /^\s*set\s+(-[A-Za-z]*o\s+pipefail|.*-o\s+pipefail)\b/m.test(text);
}

const GREP = /^(grep|egrep|fgrep)$/;
const GREP_STOPS = /^(-[A-Za-z0-9]*[qlLm][A-Za-z0-9]*|--quiet|--silent|--max-count(=.*)?|--files-with(out)?-match(es)?)$/;

/** The reader a pipeline's later command is, where it stops before its input ends. */
export function stopsEarly(command: string): string | null {
  const words = command.trim().split(/\s+/).filter(Boolean);
  while (words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]) || words[0] === "!" || words[0] === "command" || /^(then|do|else|elif|if|while|until|\{|\()$/.test(words[0]))) words.shift();
  const [name = "", ...args] = words.map((w) => w.replace(/^\(+/, ""));
  if (GREP.test(name)) {
    const options = args.slice(0, args.indexOf("--") < 0 ? undefined : args.indexOf("--"));
    const stop = options.find((a) => GREP_STOPS.test(a.replace(/^['"]|['"]$/g, "")));
    return stop ? `${name} ${stop}` : null;
  }
  if (name === "head") return "head";
  if (name === "awk" || name === "gawk" || name === "mawk") return /\bexit\b/.test(args.join(" ")) ? `${name} … exit` : null;
  if (name === "sed") return /(^|[\s;{}'"/0-9$])q(\s*[0-9]+)?(?=[\s;}'"]|$)/.test(args.join(" ")) ? "sed … q" : null;
  return null;
}

/** Every reader in a script's pipelines, after the first command, that stops before its input ends. */
export function earlyReaders(text: string): EarlyReader[] {
  const found: Omit<EarlyReader, "markerLine">[] = [];
  const ends = new Set<number>();
  scan(text, 1, found, 0, undefined, ends);
  const endLines = [...ends].sort((a, b) => a - b);
  const seen = new Set<string>();
  return found
    .map((r) => ({ ...r, markerLine: endLines.find((n) => n >= r.line) ?? r.line }))
    .filter((r) => !seen.has(`${r.line} ${r.reader}`) && seen.add(`${r.line} ${r.reader}`))
    .sort((a, b) => a.line - b.line);
}

/**
 * Reads `text` from `at` as commands until `close` (a `)` or a backtick) or
 * its end, splitting each pipeline into its commands, and returns where it
 * stopped. Each command after the first in a pipeline is read with
 * `stopsEarly`, and each nested script (a quoted string, a substitution) is
 * read the same way.
 */
function scan(text: string, startLine: number, found: Omit<EarlyReader, "markerLine">[], from = 0, close?: string, ends?: Set<number>): number {
  let line = startLine;
  let i = from;
  let command = "";
  let commandLine = line;
  let position = 0; // the command's place in its pipeline
  const heredocs: string[] = [];
  let depth = 0; // ( … ) groups and case patterns inside this scan

  const end = (pipeline: boolean) => {
    if (position > 0 && command.trim()) {
      const reader = stopsEarly(command);
      if (reader) found.push({ line: commandLine, reader, text: command.trim() });
    }
    if (pipeline) position += 1;
    else position = 0;
    command = "";
  };
  const nested = (body: string, line0: number) => {
    scan(body, line0, found);
  };

  while (i < text.length) {
    const c = text[i];
    if (close && depth === 0 && text.startsWith(close, i)) {
      end(false);
      return i + close.length;
    }
    if (!command.trim()) commandLine = line;
    if (c === "\\") {
      if (text[i + 1] === "\n") line += 1;
      else command += text.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (c === "#" && (i === 0 || /[\s;|&()]/.test(text[i - 1]))) {
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }
    if (c === "\n") {
      ends?.add(line);
      line += 1;
      i += 1;
      while (heredocs.length) {
        const delimiter = heredocs.shift()!;
        while (i < text.length) {
          const nl = text.indexOf("\n", i);
          const row = text.slice(i, nl < 0 ? undefined : nl);
          i = nl < 0 ? text.length : nl + 1;
          line += 1;
          if (row.replace(/^\t+/, "") === delimiter) break;
        }
      }
      // A newline after `|` carries the pipeline on; any other ends it.
      if (command.trim() || position === 0) end(false);
      continue;
    }
    if (c === "'" || (c === "$" && text[i + 1] === "'")) {
      const open = c === "$" ? i + 2 : i + 1;
      let j = open;
      while (j < text.length && text[j] !== "'") j += c === "$" && text[j] === "\\" ? 2 : 1;
      const body = text.slice(open, j);
      nested(body, line);
      command += text.slice(i, j + 1);
      line += (body.match(/\n/g) ?? []).length;
      i = j + 1;
      continue;
    }
    if (c === '"') {
      // A double-quoted string: read as a script itself, with what its `$( … )` hold.
      let j = i + 1;
      while (j < text.length && text[j] !== '"') {
        if (text[j] === "\\") j += 2;
        else if (text.startsWith("$((", j)) j = arithmetic(text, j);
        else if (text.startsWith("$(", j)) j = skipSubstitution(text, j + 2, ")");
        else if (text[j] === "`") j = skipSubstitution(text, j + 1, "`");
        else j += 1;
      }
      const body = text.slice(i + 1, j);
      nested(body, line);
      command += text.slice(i, j + 1);
      line += (body.match(/\n/g) ?? []).length;
      i = j + 1;
      continue;
    }
    if (text.startsWith("$((", i)) {
      const j = arithmetic(text, i);
      line += (text.slice(i, j).match(/\n/g) ?? []).length;
      command += "$((…))";
      i = j;
      continue;
    }
    if (text.startsWith("$(", i) || text.startsWith("<(", i) || text.startsWith(">(", i) || c === "`") {
      const closer = c === "`" ? "`" : ")";
      const open = c === "`" ? i + 1 : i + 2;
      const j = scan(text, line, found, open, closer);
      line += (text.slice(i, j).match(/\n/g) ?? []).length;
      command += "$(…)";
      i = j;
      continue;
    }
    if (text.startsWith("<<<", i)) {
      command += "<<<";
      i += 3;
      continue;
    }
    if (text.startsWith("<<", i)) {
      const m = /^<<-?\s*(['"]?)([A-Za-z0-9_.-]+)\1/.exec(text.slice(i));
      if (m) {
        heredocs.push(m[2]);
        command += m[0];
        i += m[0].length;
        continue;
      }
    }
    if (c === "|" && text[i + 1] === "|") {
      end(false);
      i += 2;
      continue;
    }
    if (c === "|") {
      // In a case pattern (`a|b)`), `|` joins patterns; read as a pipe it ends
      // a command that is no reader, so it finds nothing it shouldn't.
      end(true);
      i += text[i + 1] === "&" ? 2 : 1;
      continue;
    }
    if (c === ";" || c === "&") {
      end(false);
      i += text[i + 1] === c ? 2 : 1;
      continue;
    }
    if (c === "(") depth += 1;
    if (c === ")") {
      if (depth > 0) depth -= 1;
      end(false);
      i += 1;
      continue;
    }
    command += c;
    i += 1;
  }
  end(false);
  ends?.add(line);
  return i;
}

/** Past the `$(( … ))` at `i`, which holds no pipeline. */
function arithmetic(text: string, i: number): number {
  let depth = 0;
  for (let j = i + 1; j < text.length; j++) {
    if (text[j] === "(") depth += 1;
    else if (text[j] === ")" && --depth === 0) return j + 1;
  }
  return text.length;
}

/** Past the substitution whose body starts at `from`, inside a double-quoted string. */
function skipSubstitution(text: string, from: number, close: string): number {
  return scan(text, 0, [], from, close);
}
