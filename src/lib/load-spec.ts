import { parse as parseYaml } from "yaml";
import type { SoakBuildCause } from "./domain/chrome-status";
import { parseDuration } from "./checks";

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
  /** The agent's highest working set across the build, in MiB; null where the place didn't say. */
  peakMib: number | null;
  /** What kept an `unrun` build from a verdict, from its `build-cause` line; null or absent where the place said none. */
  cause?: SoakBuildCause | null;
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
}

const REPORT = /^\s*afk-soak:\s*(load|memory|heap|native|external|crashes|stalls)\s+(\d{1,9})\s*$/;
const PROOF = /^\s*afk-soak:\s*proof\s+(passed|failed|running|unrun)(?:\s+([A-Z][A-Z0-9]{0,9}-\d{1,9}))?\s*$/;
const PROOF_CAUSE = /^\s*afk-soak:\s*proof-cause\s+(spent|cap)\s*$/;
const BUILD = /^\s*afk-soak:\s*build\s+(passed|failed|running|unrun)(?:\s+limit=(\d{1,15}))?(?:\s+peak=(\d{1,7}))?\s*$/;
const BUILD_CAUSE = /^\s*afk-soak:\s*build-cause\s+(staging|quiet|agent|commit)\s*$/;
const USD = String.raw`(\d{1,7}(?:\.\d{1,2})?)`;
const PROOF_SPEND = new RegExp(String.raw`^\s*afk-soak:\s*proof-spend\s+(\d{4}-\d{2})\s+usd=${USD}\s+last72h=${USD}\s+proofs-usd=${USD}\s+proofs=(\d{1,6})\s+limit=${USD}\s*$`);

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
  const out: LoadReport = { load: null, memoryMib: null, heapMib: null, nativeMib: null, externalMib: null, crashes: null, stalls: null, proof: null, proofSpend: null, build: null };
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
  return { ...out, proofSpend: proofSpendOf(output), build: buildOf(output) };
}

/** The last `build` line a run printed (AFK-12618), or null. */
function buildOf(output: string): LoadBuild | null {
  const b = output.split("\n").map((line) => BUILD.exec(line)).filter((m) => m !== null).at(-1);
  if (!b) return null;
  const c = output.split("\n").map((line) => BUILD_CAUSE.exec(line)).filter((m) => m !== null).at(-1);
  const cause = b[1] === "unrun" && c ? (c[1] as SoakBuildCause) : null;
  return { state: b[1] as LoadProofState, limitBytes: b[2] ? Number(b[2]) : null, peakMib: b[3] ? Number(b[3]) : null, cause };
}

/** The last `proof-spend` line a run printed (AFK-11646), or null. */
function proofSpendOf(output: string): LoadProofSpend | null {
  const s = output.split("\n").map((line) => PROOF_SPEND.exec(line)).filter((m) => m !== null).at(-1);
  if (!s) return null;
  return { month: s[1], usd: Number(s[2]), last72hUsd: Number(s[3]), proofsUsd: Number(s[4]), proofs: Number(s[5]), limitUsd: Number(s[6]) };
}
