/**
 * e2e/playwright.config.ts's reporter of the server's lines (AFK-14330):
 * prints again, as the run ends, what the server said while each failed test
 * ran. Playwright hands a piped webServer's lines to every reporter through
 * onStdOut and onStdErr with no test; the list reporter prints them as they
 * come, which in the lander's `e2e` puts them before the failure list, and
 * the hub keeps only the last 16,000 characters of a check's output, so a
 * failed run's output never said why a session didn't start or didn't run.
 *
 * With `workers: 1` one attempt runs at a time, so each line is credited to
 * the attempt running when it came. It keeps the server's warnings and errors
 * (its stderr, where `log.warn` and `log.error` write) and its stdout lines
 * that name a session; the boot's, from serve.sh's `e2e: serving on` to the
 * first test, and each failed attempt's, dropping a passed attempt's at its
 * end. In onExit, after the list reporter's summary and before build-peak.ts's
 * line, it prints them for each failed test, with the tail of each scripted
 * runner's log begun while it ran, where the runner's own stderr goes. A
 * still's or a journey's run replaces the config's reporters, so this one
 * never runs there.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { FullResult, Reporter, TestCase, TestResult } from "@playwright/test/reporter";

/**
 * The most this prints, in characters. The hub keeps a check's last 16,000
 * (`OUTPUT_MAX` in the lander's check output); after this come the list
 * reporter's summary (about 1,000 for a few failures), build-peak.ts's line
 * (about 900) and scripts/cpu-use.sh's two `[afk]` lines and pnpm's (about
 * 300). 8,000 leaves the summary, those lines and about 5,000 of the failure
 * list inside what the hub keeps.
 */
export const PRINT_MAX = 8_000;

/**
 * The most characters held for one attempt, or for the boot, before the
 * oldest go: a bound on the runner's memory on a server that writes a warning
 * a second, at many times what the print can take of one attempt.
 */
export const HELD_MAX = 64_000;

/**
 * The most of one line printed, so one long line can't take an attempt's
 * share. At four failed tests of two attempts each, the 16 Dec run's count,
 * an attempt's share is about 800 characters: PRINT_MAX less the boot's
 * fifth, over eight. 400 is half of that, so a long error line still leaves
 * room for the frames under it that say where it was thrown.
 */
const LINE_MAX = 400;

/**
 * The most of one runner's log printed, on one line: its last lines, where a
 * runner that dies says why, as "no Agent SDK beside this runner" did. Its
 * line goes through LINE_MAX like any other, and starts with
 * `runner <session id>.log, its last lines: ` (about 70 characters), so 300
 * keeps the whole tail inside LINE_MAX's 400 with room to spare. Its stack
 * frames are left out first (`tail`), so the 300 hold the error itself.
 */
const RUNNER_TAIL_MAX = 300;

/** The line serve.sh prints once it starts the server, after the build's and the seed's. */
const SERVING = /^e2e: serving on /;

/** A stdout line kept: one naming a session, as the session manager's lines and the runner's do. */
const SESSION_LINE = /\bsession\b/i;

type Line = { text: string; err: boolean };

type Held = { lines: Line[]; chars: number; dropped: number };

type Attempt = { retry: number; startedAt: number; endedAt: number; held: Held };

function held(): Held {
  return { lines: [], chars: 0, dropped: 0 };
}

function hold(into: Held, line: Line): void {
  into.lines.push(line);
  into.chars += line.text.length;
  while (into.chars > HELD_MAX && into.lines.length > 1) {
    into.chars -= into.lines.shift()!.text.length;
    into.dropped++;
  }
}

function cut(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** A runner's log under that directory, with when it began, where it is a file. */
export type RunnerLog = { name: string; bornAt: number; text: string };

/**
 * The scripted runners' logs (`runner-link.ts`'s spawnRunner writes
 * `<RUNNERS_ROOT>/<session id>.log`). The directory copies serve.sh's
 * `AFK_HOME=$E2E_HOME/home` and repo-path.ts's `RUNNERS_ROOT` (`$AFK_HOME/runners`):
 * imported here, repo-path would read this process's AFK_HOME, not the server's.
 */
export function runnerLogs(home: string | undefined): RunnerLog[] {
  if (!home) return [];
  const dir = path.join(home, "home", "runners");
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".log"));
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    try {
      const file = path.join(dir, name);
      const st = statSync(file);
      // Not every filesystem keeps a birth time; the first write is near it.
      return [{ name, bornAt: st.birthtimeMs || st.mtimeMs, text: readFileSync(file, "utf8") }];
    } catch {
      return [];
    }
  });
}

export default class ServerLines implements Reporter {
  private boot: Held | null = null;
  private current: Attempt | null = null;
  private failed = new Map<TestCase, Attempt[]>();
  private passed = new Set<TestCase>();
  private partial = { out: "", err: "" };

  constructor(
    private readonly opts: {
      write?: (text: string) => void;
      runners?: () => RunnerLog[];
      now?: () => number;
    } = {},
  ) {}

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  onStdOut(chunk: string | Buffer, test?: TestCase): void {
    if (!test) this.take(chunk, false);
  }

  onStdErr(chunk: string | Buffer, test?: TestCase): void {
    if (!test) this.take(chunk, true);
  }

  /** A webServer chunk, cut into whole lines, each with its `[WebServer] ` prefix taken off. */
  private take(chunk: string | Buffer, err: boolean): void {
    const key = err ? "err" : "out";
    const text = this.partial[key] + String(chunk);
    const parts = text.split("\n");
    this.partial[key] = parts.pop() ?? "";
    for (const raw of parts) this.line(raw.replace(/^\[WebServer\] ?/, ""), err);
  }

  private line(text: string, err: boolean): void {
    if (SERVING.test(text)) {
      this.boot = held();
      return;
    }
    // Before serve.sh serves, every line is the build's or the seed's.
    if (!this.boot) return;
    if (!err && !SESSION_LINE.test(text)) return;
    hold(this.current?.held ?? this.boot, { text, err });
  }

  onTestBegin(_test: TestCase, result: TestResult): void {
    this.current = { retry: result.retry, startedAt: this.now(), endedAt: 0, held: held() };
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    const attempt = this.current;
    this.current = null;
    if (!attempt) return;
    attempt.endedAt = this.now();
    if (result.status === "passed" || result.status === "skipped") {
      this.passed.add(test);
      return;
    }
    this.failed.set(test, [...(this.failed.get(test) ?? []), attempt]);
  }

  onEnd(_result: FullResult): void {
    // A test that passed on its retry is flaky, not failed: nothing of it prints.
    for (const test of this.passed) this.failed.delete(test);
  }

  async onExit(): Promise<void> {
    const text = this.render();
    if (text) (this.opts.write ?? ((t: string) => process.stdout.write(t)))(text);
  }

  /** What onExit prints: nothing where no test failed. */
  render(): string {
    if (this.failed.size === 0) return "";
    const runners = (this.opts.runners ?? (() => runnerLogs(process.env.E2E_HOME)))();
    const boot = this.bootPart(Math.floor(PRINT_MAX / (this.failed.size + 1)));
    const share = Math.floor((PRINT_MAX - boot.length) / this.failed.size);
    const parts = [...this.failed].map(([test, attempts]) => testPart(test, attempts, runners, share));
    return cut(boot + parts.join(""), PRINT_MAX);
  }

  /** The server's warnings and errors from its start to the first test, where it wrote any. */
  private bootPart(max: number): string {
    const said = this.boot?.lines.filter((l) => l.err) ?? [];
    if (said.length === 0) return "";
    return section("e2e: the server's warnings and errors (!) from its start to the first test", tidy(said), this.boot!.dropped, max);
  }
}

/** One failed test's part: each attempt's lines within an even share of `max`. */
function testPart(test: TestCase, attempts: Attempt[], runners: RunnerLog[], max: number): string {
  const title = `${path.basename(test.location.file)}:${test.location.line} › ${test.title}`;
  const each = Math.floor(max / attempts.length);
  const body = attempts.map((a) => section(`  attempt ${a.retry + 1}:`, attemptLines(a, runners), a.held.dropped, each));
  return `e2e: the server while ${cut(title, 200)} failed, its warnings and errors marked !\n${body.join("")}`;
}

/** An attempt's warnings and errors first, then each runner's log begun in it, then its session lines: a section cuts from the end. */
function attemptLines(a: Attempt, runners: RunnerLog[]): Line[] {
  const born = runners.filter((r) => r.bornAt >= a.startedAt && r.bornAt <= a.endedAt);
  const said = tidy(a.held.lines.filter((l) => l.err));
  const note = (text: string): Line => ({ text, err: false });
  return [
    ...(said.length > 0 ? said : [note("(the server wrote no warning or error)")]),
    ...(born.length > 0 ? born.map((r) => note(`runner ${r.name}, its last lines: ${tail(r.text)}`)) : [note("(no scripted runner's log began)")]),
    ...a.held.lines.filter((l) => !l.err),
  ];
}

/** A heading and its lines, the newest cut first where they pass `max`. */
function section(heading: string, lines: Line[], dropped: number, max: number): string {
  const out: string[] = [];
  let used = heading.length + 1;
  let cutLines = dropped;
  for (const l of lines) {
    const text = `    ${l.err ? "!" : " "} ${cut(l.text, LINE_MAX)}\n`;
    if (used + text.length > max) {
      cutLines++;
      continue;
    }
    out.push(text);
    used += text.length;
  }
  const more = cutLines > 0 ? `    … ${cutLines} more line${cutLines === 1 ? "" : "s"} not shown\n` : "";
  return `${heading}\n${out.join("")}${more}`;
}

/**
 * Lines as they print: blank lines and Node's hint under a warning left out,
 * each error's stack cut to its first two frames, which name where it was
 * thrown, and a line said again, as every child's `(node:<pid>)` warning is,
 * printed once with its count.
 */
function tidy(lines: Line[]): Line[] {
  return counted(lines.filter(shown()));
}

/** Whether a line prints: a filter that counts the stack frames in a row. */
function shown(): (l: Line) => boolean {
  let frames = 0;
  return (l) => {
    frames = /^\s+at /.test(l.text) ? frames + 1 : 0;
    return frames <= 2 && l.text.trim() !== "" && !/^\(Use `node --trace-warnings/.test(l.text);
  };
}

/** Lines with each said again, a stack frame aside, kept once where first said and given its count. */
function counted(lines: Line[]): Line[] {
  const seen = new Map<string, { line: Line; times: number }>();
  for (const [i, l] of lines.entries()) {
    const text = l.text.replace(/^\(node:\d+\)/, "(node)");
    // A frame is its own key, so no two frames are taken for one line said again.
    const key = /^\s+at /.test(text) ? `\0frame ${i}` : text;
    const again = seen.get(key);
    if (again) again.times++;
    else seen.set(key, { line: { ...l, text }, times: 1 });
  }
  return [...seen.values()].map(({ line, times }) => (times > 1 ? { ...line, text: `${line.text} (×${times})` } : line));
}

/** A runner log's last lines on one line, its stack frames left out, within RUNNER_TAIL_MAX. */
function tail(text: string): string {
  // A stack's frames and Node's version line under it say less than the error above them.
  const flat = text
    .trim()
    .split("\n")
    .filter((l) => l.trim() !== "" && !/^\s+at /.test(l) && !/^Node\.js v/.test(l))
    .join(" ⏎ ");
  return flat.length > RUNNER_TAIL_MAX ? `…${flat.slice(-(RUNNER_TAIL_MAX - 1))}` : flat || "(empty)";
}
