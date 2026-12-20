import type { Check } from "../checks";
import type { CheckTimes } from "./types";
import { OUTPUT_TAIL } from "../output-tail";
import { BOUND_CLOCK_SH, carriedCheck, pastBoundSh } from "../check-readings";

/**
 * Checks that share a pod in a cell (AFK-5293): the gating checks of a file
 * that name one `pod:` run one after another in a single pod, after one tree
 * and one setup, each still a run of its own.
 *
 * The cell's agent runs a pod's check as it runs any check, so nothing of
 * this reaches it: the hub hands it one check whose command is the
 * members' commands in turn ({@link podCheck}), and splits what comes back
 * into a run per member ({@link podResults}). Each member's state, times,
 * output and report come back in a bundle the command writes, through the
 * pod's report (AFK-3178), since the pod's output is one tail for them all;
 * where no bundle came back, the markers the command prints between members
 * split the pod's output instead.
 */

/** The bundle's first line, and the version a reader takes. */
const BUNDLE_HEAD = "afk-pod 1";

/** What the command prints as each member starts and ends: what live output and a missing bundle are split by. */
export const POD_MARK = "[afk-pod]";

/** Where in the checkout a pod's command keeps its members' files and its bundle: outside the tree's own files, and gone with the pod. */
export const podDir = (pod: string) => `.afk-pod/${pod}`;

/** How much of each member's own output its bundle keeps: what a row keeps (`OUTPUT_TAIL`). */
const MEMBER_TAIL_BYTES = OUTPUT_TAIL;

/** The environment names a cell's agent never hands a check (`templates.mts`), so a member's own export doesn't either. */
const PROXY_NAME = /^(https?_proxy|no_proxy|all_proxy|anthropic_base_url)$/i;

/** A word for `sh`, single-quoted. */
export const shWord = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** A pod's members, in the file's order, by name. */
export const podMembersOf = (checks: Check[]): Map<string, Check[]> => {
  const pods = new Map<string, Check[]>();
  for (const c of checks) if (c.pod) pods.set(c.pod, [...(pods.get(c.pod) ?? []), c]);
  return pods;
};

/**
 * The one check a cell runs for a pod's members (AFK-5293): their commands
 * in turn ({@link podScript}), at the largest `memory:` and `cpu:` among
 * them, since none runs beside another, with their timeouts' sum as its own,
 * each member held to its own by `timeout` in the command. Its report is the
 * bundle. Its environment is the file's; each member's own is exported in
 * the command, with `AFK_CHECK` its name.
 */
export function podCheck(pod: string, members: Check[], o: { stopsAtFailure: boolean }): Check {
  const first = members[0];
  const cpus = members.map((m) => m.cpuMillis).filter((c): c is number => c !== null);
  return {
    ...first,
    name: `pod ${pod}`,
    // A member that declares readings runs as its carry's command, its report the carry (AFK-10240).
    run: podScript(pod, members.map((m) => (m.readings ? carriedCheck(m, { report: !!m.report, ownTimeout: false }) : m)), o),
    lane: null,
    needs: [],
    keep: [],
    key: null,
    // What its members start from warm, in one copy for the pod (AFK-13247).
    ...warmOf(members),
    shards: null,
    shard: null,
    paths: null,
    handsBack: null,
    report: `${podDir(pod)}/bundle`,
    timeoutMs: members.reduce((n, m) => n + m.timeoutMs, 0),
    memoryBytes: Math.max(...members.map((m) => m.memoryBytes)),
    cpuMillis: cpus.length > 0 ? Math.max(...cpus) : null,
    env: {},
    services: [],
    pod,
  };
}

/** The paths a pod's members start from warm (AFK-13247), each once, or nothing where none declares any. */
function warmOf(members: Check[]): { warm?: string[] } {
  const warm = [...new Set(members.flatMap((m) => m.warm ?? []))];
  return warm.length > 0 ? { warm } : {};
}

/**
 * The command a pod runs (AFK-5293), for `sh`. Each member runs in a
 * subshell with its own environment exported, under `timeout` at its own
 * `timeout:` where the image has it, its output both printed and kept. Its
 * state, start and end go on a line of the bundle, base64 with its output's
 * tail and its own report: `<index> <code> <started> <ended> <output> <report>`,
 * where code is the exit code, `t` for its timeout, `s` for stopped or
 * `k<i>` for skipped since member i didn't pass. A member needing one of its
 * pod that didn't pass is skipped; on a landing, the first that doesn't pass
 * stops the rest, as a landing's first failure stops every check (AFK-2483).
 * The command exits 0 only where every member passed.
 */
export function podScript(pod: string, members: Check[], o: { stopsAtFailure: boolean; root?: string }): string {
  // The checkout, where the pod's check runs; a test runs it elsewhere.
  const root = o.root ?? "/work";
  const d = `${root}/${podDir(pod)}`;
  const lines = [
    `d=${shWord(d)}; b="$d/bundle"; rm -rf "$d"; mkdir -p "$d"; printf '%s\\n' ${shWord(BUNDLE_HEAD)} > "$b"`,
    `now() { date -u +%Y-%m-%dT%H:%M:%SZ; }`,
    `b64() { if [ -f "$1" ]; then base64 < "$1" | tr -d '\\n'; else printf -; fi; }`,
    `if command -v timeout >/dev/null 2>&1; then to=1; else to=; fi`,
    `all=0; stop=`,
  ];
  members.forEach((m, i) => {
    const env = { ...Object.fromEntries(Object.entries(m.env).filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && !PROXY_NAME.test(k))), AFK_CHECK: m.declared ?? m.name };
    const exports = Object.entries(env).map(([k, v]) => `export ${k}=${shWord(v)}`).join("; ");
    const secs = Math.max(1, Math.round(m.timeoutMs / 1000));
    const needs = m.needs.map((n) => members.findIndex((x) => x.name === n)).filter((j) => j >= 0 && j < i);
    const report = m.report ? `"$(b64 ${shWord(`${root}/${m.report}`)})"` : "-";
    lines.push(
      `c=`,
      ...needs.map((j) => `[ -z "$c" ] && [ "$ok_${j}" != 1 ] && c=k${j}`),
      `[ -n "$stop" ] && c=s`,
      `s=$(now); ${BOUND_CLOCK_SH}`,
      `if [ -z "$c" ]; then`,
      `  echo "${POD_MARK} ${i} started $s"`,
      `  ( ( ${exports}; cd ${shWord(root)}; if [ -n "$to" ]; then exec timeout -k 10 ${secs} sh -c ${shWord(m.run!)}; else exec sh -c ${shWord(m.run!)}; fi ); echo $? > "$d/${i}.code" ) 2>&1 | tee "$d/${i}.out"`,
      `  c=$(cat "$d/${i}.code" 2>/dev/null || echo 1)`,
      `  if [ -n "$to" ] && { [ "$c" = 124 ] || [ "$c" = 137 ]; } && ${pastBoundSh(secs)}; then c=t; fi`,
      `fi`,
      `e=$(now)`,
      `if [ "$c" = 0 ]; then ok_${i}=1; else all=1; ${o.stopsAtFailure ? `stop=1; ` : ""}fi`,
      `echo "${POD_MARK} ${i} ended $c $e"`,
      `printf '%s %s %s %s %s %s\\n' ${i} "$c" "$s" "$e" "$(tail -c ${MEMBER_TAIL_BYTES} "$d/${i}.out" 2>/dev/null | base64 | tr -d '\\n')" ${report} >> "$b"`,
    );
  });
  lines.push(`exit $all`);
  return lines.join("\n");
}

/** How one member of a pod ended, as its bundle or its markers say (AFK-5293). */
export interface PodMemberResult {
  state: "passed" | "failed" | "timed_out" | "stopped" | "skipped";
  /** The member of the pod whose end skipped it, where it was skipped. */
  skippedFor?: number;
  startedAt: string | null;
  endedAt: string | null;
  output: string;
  /** Its own report's text, where it declares one and its bundle carried it; null where the bundle carried none. */
  report: string | null;
}

const stateOf = (code: string): Pick<PodMemberResult, "state" | "skippedFor"> =>
  code === "0" ? { state: "passed" } : code === "t" ? { state: "timed_out" } : code === "s" ? { state: "stopped" } : /^k\d+$/.test(code) ? { state: "skipped", skippedFor: Number(code.slice(1)) } : { state: "failed" };

/** A stamp as the pod's `date -u` writes it, or null: what the store is given is never what a check printed in its place. */
const stampOf = (s: string | undefined): string | null => (s && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(s) && Number.isFinite(Date.parse(s)) ? s : null);

const unbase = (s: string | undefined) => (s && s !== "-" ? Buffer.from(s, "base64").toString("utf8") : null);

/**
 * Each member's end (AFK-5293), by its index, from the pod's bundle where it
 * came back, and otherwise from the markers in the pod's output: a member
 * the markers show ending is timed and given what it printed between them,
 * and one they show only starting is left out, as one that never ended.
 */
export function podResults(count: number, bundle: string | null, output: string): Map<number, PodMemberResult> {
  const out = new Map<number, PodMemberResult>();
  const [head, ...rows] = (bundle ?? "").split("\n");
  if (bundle !== null && head === BUNDLE_HEAD) {
    for (const row of rows) {
      const [i, code, started, ended, said, report] = row.split(" ");
      const index = Number(i);
      if (!Number.isInteger(index) || index < 0 || index >= count || code === undefined) continue;
      out.set(index, { ...stateOf(code), startedAt: stampOf(started), endedAt: stampOf(ended), output: unbase(said) ?? "", report: unbase(report) });
    }
    return out;
  }
  const marks = [...output.matchAll(/^\[afk-pod\] (\d+) (started|ended) (?:(\S+) )?(\S+)$/gm)];
  marks.forEach((m, k) => {
    if (m[2] !== "ended") return;
    const index = Number(m[1]);
    const start = marks.slice(0, k).reverse().find((s) => s[1] === m[1] && s[2] === "started");
    const said = start ? output.slice(start.index! + start[0].length + 1, m.index) : "";
    out.set(index, { ...stateOf(m[3] ?? ""), startedAt: stampOf(start?.[4]), endedAt: stampOf(m[4]), output: said, report: null });
  });
  return out;
}

/**
 * What a pod whose first member ran printed before that member started:
 * setup's line and the agent's notes, which go on the first member's row.
 * Only member 0's start marker bounds it, since member 0 always starts first;
 * where the output's tail lost that marker, a later member's marker would
 * hand the row other members' output (AFK-5655), so the row gets a line
 * saying that part was cut instead.
 */
export function podPreamble(output: string, pod: string, first: string): string {
  const at = output.search(/^\[afk-pod\] 0 started /m);
  return at < 0 ? `[afk] what pod ${pod} printed before ${first} started was cut from its output` : output.slice(0, at).trimEnd();
}

/**
 * The member live output is from (AFK-5293), and what it has printed so
 * far: the last member the pod's output shows starting, or none before the
 * first starts.
 */
export function podLive(output: string): { index: number; startedAt: string | null; output: string } | null {
  const marks = [...output.matchAll(/^\[afk-pod\] (\d+) started (\S+)$/gm)];
  const last = marks[marks.length - 1];
  if (!last) return null;
  const after = output.slice(last.index! + last[0].length + 1);
  const end = after.search(/^\[afk-pod\] \d+ ended /m);
  return { index: Number(last[1]), startedAt: stampOf(last[2]), output: end < 0 ? after : after.slice(0, end) };
}

/** A member's steps (AFK-5293): its pod's, with the command its own, so each row times its own command. */
export function memberTimes(times: CheckTimes, r: Pick<PodMemberResult, "startedAt" | "endedAt">): CheckTimes {
  if (!r.startedAt) return times;
  return { ...times, steps: times.steps.map((s) => (s.name === "check" ? { ...s, startedAt: r.startedAt!, endedAt: r.endedAt } : s)) };
}
