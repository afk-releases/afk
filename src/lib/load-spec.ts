import { parse as parseYaml } from "yaml";
import type { SoakBuildCause } from "./domain/chrome-status";
import { parseDuration } from "./checks";
import type { SoakEndReport } from "./store/soak-events";

/**
 * `.afk/load.yaml`: a product's own load (AFK-5515, part 5 of AFK-5244's
 * plan), which afk runs against the place a candidate soaks on, once after
 * each journey round there, and reads from its standard output. afk adds
 * nothing to the product's code: the command is the product's, and runs
 * without afk too, pointed wherever `base_url:`'s variable says.
 *
 * ```yaml
 * base_url: LOAD_BASE_URL   # the variable the command reads the place's URL from
 * run: pnpm soak            # the command, run from the repo's root
 * check: e2e                # the check in .afk/checks.yaml whose image, memory and timeout it runs with
 * timeout: 45m              # optional: the run's own bound, in place of the check's timeout
 * ```
 *
 * The command reports what it did with lines of its own, anywhere in its
 * output, the last of each kind counting. A pod hands back only the last
 * 16,000 characters of its output, so afk moves these lines to the end of it
 * (`reportLast` in `delivery/soak-runs.ts`), and a long run loses none:
 *
 * ```
 * afk-soak: load 120      # what it exercised, in the product's own unit
 * afk-soak: memory 340    # the place's memory, in MiB, as the product reads it
 * afk-soak: heap 150      # optional: what its heap keeps, in MiB (AFK-13490)
 * afk-soak: external 12   # optional: its Buffers and ArrayBuffers, in MiB (AFK-13490)
 * afk-soak: native 380    # optional: its memory outside the heap, in MiB (AFK-13490)
 * afk-soak: crashes 0     # the place's crashes it saw
 * afk-soak: stalls 0      # the place's stalls it saw
 * afk-soak: proof passed PRF-12   # a real session's proof of the version, where the place runs one
 * ```
 *
 * A run that exits other than 0 counts nothing. The soak's lines sum `load`,
 * `crashes` and `stalls` over a candidate's runs, and read `memory` steady
 * while the newest run's is within 25% of the first's. Where both runs
 * printed `heap` and `external` (AFK-13490), those two are judged in its
 * place, `external` rising only past 32 MiB as well, and `native` is shown
 * unjudged: a working set counts garbage a collector hasn't yet taken,
 * which fills for an hour or two after a start with nothing kept.
 *
 * `proof` (AFK-5519) is the place's own release proof of the version it
 * runs: `passed`, `failed`, `running`, or `unrun` where it couldn't run (a
 * day's proofs spent, a start refused, the key's cap), then the todo it ran
 * on where it has one. The newest run's counts. A product whose load prints
 * none has no proof line in its soak. An `unrun` one may say why on a line of
 * its own (AFK-10322): `afk-soak: proof-cause spent` where the day's proofs
 * were spent, `cap` where the proof's key reached its spend limit. A place
 * that knows its proof key's monthly limit says where its month stands
 * (AFK-11646): `afk-soak: proof-spend 2026-11 usd=32.10 last72h=17.50
 * proofs-usd=22.00 proofs=19 limit=50.00`, dollars billed to the proof's
 * account this UTC month, of it the last 72 hours and the proofs', how many
 * proofs, and the limit.
 *
 * `timeout:` (AFK-12647) bounds the load's pod in place of its check's
 * timeout, so a load that waits on the place (its own build, say) is held to
 * a bound of its own while the check, and the journey replays that run in
 * it, keep theirs. Absent, the check's timeout bounds it.
 *
 * `build` (AFK-12618) is the place's own build of its release in its cell,
 * under the cell agent the version brought: `afk-soak: build passed
 * limit=1073741824 peak=412`, its state as `proof`'s reads, the memory limit
 * of the agent it built under in bytes, and the agent's peak across the build
 * in MiB, each where the place knew it. An `unrun` one may follow with
 * `afk-soak: build-cause agent`, what kept it from a verdict (`staging`,
 * `quiet`, `agent` or `commit`, `SoakBuildCause`). The newest run's counts.
 *
 * `ends` (AFK-13579) says what the place's store keeps of each crash it
 * counts: `afk-soak: ends 1`, how many it counted, then a line for each it
 * shows, at most {@link ENDS_READ}, `afk-soak: end {"holder":…,"role":…,
 * "lastAt":…}`, one JSON object with `SoakEndReport`'s fields: the process
 * that ended, when its finder started, its last write's time, working set,
 * limit, RSS and heap, and its last lease failure and error, which afk cuts
 * to {@link END_ERROR_CHARS} characters, and why it exited where it left a
 * note (`exitCause` and `exitReason`, AFK-13589), the reason cut to
 * {@link END_REASON_CHARS}, and, where the place read it, its
 * container's exit code, reason, signal and end (`termCode`, `termReason`,
 * `termSignal`, `termAt`, AFK-6322), never its last lines. A run with no `ends` line gave
 * none, which afk reads apart from none counted.
 */

export const LOAD_PATH = ".afk/load.yaml";

export interface LoadFile {
  baseUrl: string;
  run: string;
  check: string;
  /** The run's own bound from `timeout:`, in ms; null where the file names none and the check's timeout bounds it (AFK-12647). */
  timeoutMs: number | null;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const CHECK_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const KEYS = ["base_url", "run", "check", "timeout"];

/** Parse a load file. Throws, saying where, on anything it would misread. */
export function parseLoad(source: string): LoadFile {
  let doc: unknown;
  try {
    doc = parseYaml(source);
  } catch (e) {
    throw new Error(`${LOAD_PATH} is not YAML: ${(e as Error).message}`);
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error(`${LOAD_PATH} must be a map with base_url:, run: and check:, and timeout: where it bounds itself`);
  const d = doc as Record<string, unknown>;
  for (const key of Object.keys(d)) if (!KEYS.includes(key)) throw new Error(`${LOAD_PATH} has ${key}:, which it doesn't know — it holds only base_url:, run:, check: and timeout:`);
  const text = (key: string, what: string) => {
    const v = d[key];
    if (typeof v !== "string" || !v.trim()) throw new Error(`${LOAD_PATH}'s ${key}: is missing — write ${what}`);
    return v.trim();
  };
  const baseUrl = text("base_url", "the variable the command reads the place's URL from, such as LOAD_BASE_URL");
  if (!ENV_NAME.test(baseUrl)) throw new Error(`${LOAD_PATH}'s base_url: is ${baseUrl} — write the name of an environment variable`);
  const run = text("run", "the command afk runs against the place");
  const check = text("check", "the check in .afk/checks.yaml whose image it runs in");
  if (!CHECK_NAME.test(check)) throw new Error(`${LOAD_PATH}'s check: is ${check} — write a check's name from .afk/checks.yaml`);
  const timeoutMs = d.timeout === undefined ? null : parseDuration(d.timeout, `${LOAD_PATH}'s timeout:`);
  return { baseUrl, run, check, timeoutMs };
}

/** How a place's release proof of the version stands, as a load run reported it (AFK-5519). */
export type LoadProofState = "passed" | "failed" | "running" | "unrun";
/** Why an `unrun` proof couldn't run, where the load said (AFK-10322). */
export type LoadProofCause = "spent" | "cap";
export interface LoadProof {
  state: LoadProofState;
  /** The todo the proof ran on, such as `PRF-12`; null where it has none. */
  todo: string | null;
  /** Why an `unrun` one couldn't run; null where the load said nothing of it, and on any other state. */
  cause: LoadProofCause | null;
}

/** The proof's account's month on the place's ledger, against its key's limit (AFK-11646). Dollars. */
export interface LoadProofSpend {
  month: string;
  usd: number;
  last72hUsd: number;
  proofsUsd: number;
  proofs: number;
  limitUsd: number;
}

/** A place's build of its own release in its cell, as a load run reported it (AFK-12618). */
export interface LoadBuild {
  state: LoadProofState;
  /** The memory limit of the cell agent it built under, in bytes; null where the place didn't say. */
  limitBytes: number | null;
  /** The agent's highest own memory across the build (`peaks` in `CellAgentPod`), in MiB; null where the place didn't say. */
  peakMib: number | null;
  /** What kept an `unrun` build from a verdict, from its `build-cause` line; null or absent where the place said none. */
  cause?: SoakBuildCause | null;
}

/** A place's run of afk's own setup in its cell, as a load run reported it (AFK-14021). */
export interface LoadSetup {
  state: LoadProofState;
  /** What each pod of its newest try did with the kept copy, in order. */
  pods: string[];
  /** What kept an `unrun` run from a verdict; null where the place said none. */
  cause: SoakBuildCause | null;
  /** Why a failed or unrun run stands so; null where the place said none. */
  why: string | null;
  /** The tail of setup's output in the pod that decided a failed run; null where the place said none. */
  tail: string | null;
}

/** What one load run reported: each figure null where its output printed no line of it. */
export interface LoadReport {
  load: number | null;
  memoryMib: number | null;
  /** What the place's heap keeps, in MiB, where it said (AFK-13490). */
  heapMib: number | null;
  /** The place's memory outside its heap, in MiB, where it said (AFK-13490). */
  nativeMib: number | null;
  /** The place's Buffers and ArrayBuffers, in MiB, where it said (AFK-13490). */
  externalMib: number | null;
  crashes: number | null;
  stalls: number | null;
  proof: LoadProof | null;
  proofSpend: LoadProofSpend | null;
  build: LoadBuild | null;
  /** The place's run of afk's own setup, where it printed one (AFK-14021); null otherwise. */
  setup: LoadSetup | null;
  /** What the place keeps of each crash it showed (AFK-13579); null where the run printed no `ends` line. */
  ends: SoakEndReport[] | null;
}

const REPORT = /^\s*afk-soak:\s*(load|memory|heap|native|external|crashes|stalls)\s+(\d{1,9})\s*$/;
const PROOF = /^\s*afk-soak:\s*proof\s+(passed|failed|running|unrun)(?:\s+([A-Z][A-Z0-9]{0,9}-\d{1,9}))?\s*$/;
const PROOF_CAUSE = /^\s*afk-soak:\s*proof-cause\s+(spent|cap)\s*$/;
const BUILD = /^\s*afk-soak:\s*build\s+(passed|failed|running|unrun)(?:\s+limit=(\d{1,15}))?(?:\s+peak=(\d{1,7}))?\s*$/;
const BUILD_CAUSE = /^\s*afk-soak:\s*build-cause\s+(staging|quiet|agent|commit)\s*$/;
const SETUP = /^\s*afk-soak:\s*setup\s+(passed|failed|running|unrun)(?:\s+pods=([a-z]{1,12}(?:,[a-z]{1,12}){0,9}))?\s*$/;
const SETUP_CAUSE = /^\s*afk-soak:\s*setup-cause\s+(staging|quiet|agent|commit)\s*$/;
const SETUP_TEXT = /^\s*afk-soak:\s*setup-(why|tail)\s+(".*)$/;
/** The most characters of a setup why or tail the hub keeps, as afk's load prints it (`SETUP_LINE_CHARS` in scripts/soak-load-script.mjs, before JSON's escaping). */
export const SETUP_TEXT_CHARS = 1500;
const USD = String.raw`(\d{1,7}(?:\.\d{1,2})?)`;
const PROOF_SPEND = new RegExp(String.raw`^\s*afk-soak:\s*proof-spend\s+(\d{4}-\d{2})\s+usd=${USD}\s+last72h=${USD}\s+proofs-usd=${USD}\s+proofs=(\d{1,6})\s+limit=${USD}\s*$`);

const ENDS = /^\s*afk-soak:\s*ends\s+(\d{1,9})\s*$/;
const END = /^\s*afk-soak:\s*end\s+(\{.*\})\s*$/;
/**
 * The most `end` lines a run's report keeps, its last: it bounds what one
 * run puts in `soak_events.ends` to ten ends of at most ~1,300 characters,
 * about 13 KB a row, whatever a product's load prints. afk's own load prints
 * five (`ENDS_SHOWN` in `scripts/soak-load-script.mjs`, held by the pod's
 * 16,000-character tail); twice that lets a load at a later commit print
 * more without the hub dropping any of what fits the tail, while staging
 * frees a candidate on its first crash, so a run past ten is a place
 * crashing over and over, whose newest ten say it.
 */
export const ENDS_READ = 10;
/**
 * The longest lease error an end keeps, and the longest holder or role: the
 * same as afk's load prints (`END_ERROR_CHARS` and `END_NAME_CHARS` in
 * `scripts/soak-load-script.mjs`, which say how they follow), so the hub
 * cuts nothing afk's load printed and holds another product's load to the
 * same row size. An exit's reason (AFK-13589) is cut to
 * {@link END_REASON_CHARS}, as `END_REASON_CHARS` there and the place's note
 * (`REASON_CHARS` in `exit-note.ts`) keep it.
 */
export const END_ERROR_CHARS = 500;
export const END_REASON_CHARS = 300;
const END_NAME_CHARS = 120;
/** The longest container exit reason an end keeps (AFK-6322), as afk's load prints it (`END_TERM_REASON_CHARS` in `scripts/soak-load-script.mjs`). */
const END_TERM_REASON_CHARS = 120;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/** The report's field each `afk-soak:` count line fills. */
const REPORT_FIELD = {
  load: "load",
  memory: "memoryMib",
  heap: "heapMib",
  native: "nativeMib",
  external: "externalMib",
  crashes: "crashes",
  stalls: "stalls",
} as const satisfies Record<string, keyof LoadReport>;

/** A run's report, read from its output: the last line of each kind counts. */
export function readLoadReport(output: string): LoadReport {
  const out: LoadReport = { load: null, memoryMib: null, heapMib: null, nativeMib: null, externalMib: null, crashes: null, stalls: null, proof: null, proofSpend: null, build: null, setup: null, ends: null };
  let cause: LoadProofCause | null = null;
  for (const line of output.split("\n")) {
    const p = PROOF.exec(line);
    if (p) {
      out.proof = { state: p[1] as LoadProofState, todo: p[2] ?? null, cause: null };
      continue;
    }
    const c = PROOF_CAUSE.exec(line);
    if (c) {
      cause = c[1] as LoadProofCause;
      continue;
    }
    const m = REPORT.exec(line);
    if (!m) continue;
    out[REPORT_FIELD[m[1] as keyof typeof REPORT_FIELD]] = Number(m[2]);
  }
  if (out.proof?.state === "unrun") out.proof.cause = cause;
  return { ...out, proofSpend: proofSpendOf(output), build: buildOf(output), setup: setupOf(output), ends: endsOf(output) };
}

/** The ends a run showed (AFK-13579), its last {@link ENDS_READ}, where it printed an `ends` line; null where it printed none. A line that isn't an end is passed over. */
function endsOf(output: string): SoakEndReport[] | null {
  const lines = output.split("\n");
  if (!lines.some((line) => ENDS.test(line))) return null;
  return lines
    .map((line) => END.exec(line))
    .filter((m) => m !== null)
    .map((m) => endOf(m[1]))
    .filter((e) => e !== null)
    .slice(-ENDS_READ);
}

const intOr = (n: unknown): number | null => (Number.isSafeInteger(n) ? (n as number) : null);
const bytesOr = (n: unknown): number | null => (Number.isSafeInteger(n) && (n as number) >= 0 ? (n as number) : null);
const timeOr = (t: unknown): string | null => (typeof t === "string" && ISO_TIME.test(t) ? t : null);
const textOr = (t: unknown, max: number): string | null => (typeof t === "string" && t.trim() ? t.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, max) : null);

/** One `end` line's object, its fields checked one by one; null where it names no process or last write. */
function endOf(json: string): SoakEndReport | null {
  let e: Record<string, unknown>;
  try {
    const v: unknown = JSON.parse(json);
    if (!v || typeof v !== "object") return null;
    e = v as Record<string, unknown>;
  } catch {
    return null;
  }
  const named = { holder: textOr(e.holder, END_NAME_CHARS), role: textOr(e.role, END_NAME_CHARS), lastAt: timeOr(e.lastAt) };
  if (Object.values(named).includes(null)) return null;
  return {
    ...(named as Pick<SoakEndReport, "holder" | "role" | "lastAt">),
    foundAt: timeOr(e.foundAt),
    cgBytes: bytesOr(e.cgBytes),
    cgMax: bytesOr(e.cgMax),
    rssBytes: bytesOr(e.rssBytes),
    heapBytes: bytesOr(e.heapBytes),
    heapLimit: bytesOr(e.heapLimit),
    liveHeapBytes: bytesOr(e.liveHeapBytes),
    leaseFailedAt: timeOr(e.leaseFailedAt),
    leaseError: textOr(e.leaseError, END_ERROR_CHARS),
    exitCause: textOr(e.exitCause, END_NAME_CHARS),
    exitReason: textOr(e.exitReason, END_REASON_CHARS),
    ...termOf(e),
  };
}

/** An end's container exit (AFK-6322), where the line gave any of it; nothing where it gave none. */
function termOf(e: Record<string, unknown>): Pick<SoakEndReport, "termCode" | "termReason" | "termSignal" | "termAt"> {
  const t = { termCode: intOr(e.termCode), termReason: textOr(e.termReason, END_TERM_REASON_CHARS), termSignal: intOr(e.termSignal), termAt: timeOr(e.termAt) };
  return Object.values(t).some((v) => v !== null) ? t : {};
}

/** The last `build` line a run printed (AFK-12618), or null. */
function buildOf(output: string): LoadBuild | null {
  const b = output.split("\n").map((line) => BUILD.exec(line)).filter((m) => m !== null).at(-1);
  if (!b) return null;
  const c = output.split("\n").map((line) => BUILD_CAUSE.exec(line)).filter((m) => m !== null).at(-1);
  const cause = b[1] === "unrun" && c ? (c[1] as SoakBuildCause) : null;
  return { state: b[1] as LoadProofState, limitBytes: b[2] ? Number(b[2]) : null, peakMib: b[3] ? Number(b[3]) : null, cause };
}

/**
 * A JSON string a load printed, read back: whole where it is whole; where the
 * load cut it at its limit, as far as it reads once closed, an escape the cut
 * split dropped. Null where neither reads, or it is no string.
 */
function jsonText(raw: string): string | null {
  for (let cut = -1; cut <= 6 && cut < raw.length; cut++) {
    const text = cut < 0 ? raw : `${raw.slice(0, raw.length - cut)}"`;
    try {
      const v: unknown = JSON.parse(text);
      return typeof v === "string" ? v.slice(0, SETUP_TEXT_CHARS) : null;
    } catch {
      // Cut one more character, to the escape the load's cut split.
    }
  }
  return null;
}

/** The last `setup` line a run printed (AFK-14021), with its cause, why and tail, or null. */
function setupOf(output: string): LoadSetup | null {
  const lines = output.split("\n");
  const s = lines.map((line) => SETUP.exec(line)).filter((m) => m !== null).at(-1);
  if (!s) return null;
  const c = lines.map((line) => SETUP_CAUSE.exec(line)).filter((m) => m !== null).at(-1);
  const text = (word: string): string | null => {
    const m = lines.map((line) => SETUP_TEXT.exec(line)).filter((x) => x !== null && x[1] === word).at(-1);
    if (!m) return null;
    return jsonText(m[2]);
  };
  const said = s[1] === "failed" || s[1] === "unrun";
  return { state: s[1] as LoadProofState, pods: s[2] ? s[2].split(",") : [], cause: s[1] === "unrun" && c ? (c[1] as SoakBuildCause) : null, why: said ? text("why") : null, tail: said ? text("tail") : null };
}

/** The last `proof-spend` line a run printed (AFK-11646), or null. */
function proofSpendOf(output: string): LoadProofSpend | null {
  const s = output.split("\n").map((line) => PROOF_SPEND.exec(line)).filter((m) => m !== null).at(-1);
  if (!s) return null;
  return { month: s[1], usd: Number(s[2]), last72hUsd: Number(s[3]), proofsUsd: Number(s[4]), proofs: Number(s[5]), limitUsd: Number(s[6]) };
}
