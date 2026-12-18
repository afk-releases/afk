import { gitleaksFindings } from "./delivery/image-findings";
import { gitleaksFound, gitleaksStopped } from "./public-guard";
import { placeWords } from "./artefact-review";
import type { CheckOutcome } from "./check-place/shared";

/**
 * gitleaks over an artefact's version before it is sent for review
 * (AFK-14486, the Security standard's *Routes*). The scan is a pod at the
 * product's check place, about 11 s at the median, and the door cuts a
 * person's request at 15 s, so a send never waits on it: the first press
 * starts it and is answered at once, and the dialog asks again until the
 * verdict is in. A verdict is kept by the version's own words, so another
 * version or an edit scans afresh.
 *
 * It fails closed: a scan that stops, can't be placed or outlasts
 * {@link SCAN_BOUND_MS} refuses the send once, saying why, and the next
 * press scans again. A pass is kept for {@link PASS_KEPT_MS}, so a send an
 * hour on reads main's `.gitleaks.toml` again.
 */

/** A scan's verdict, as the send reads it. */
export type SecretsVerdict =
  | { state: "running" }
  | { state: "passed" }
  | { state: "found"; places: string[] }
  | { state: "stopped"; words: string };

/** How long a scan may run before it reads as stopped: the bound a Verify's round gives the same scan (`SCAN_BEFORE_ROUND_MS`). */
export const SCAN_BOUND_MS = 2 * 60_000;

/** How long a pass stands for the same words. */
export const PASS_KEPT_MS = 60 * 60_000;

/** The most verdicts kept at once; the oldest goes first. */
const KEPT = 500;

type Kept = SecretsVerdict & { at: number };

const g = globalThis as unknown as { __afkArtefactScans?: Map<string, Kept> };
const scans = (): Map<string, Kept> => (g.__afkArtefactScans ??= new Map());

/** The outcome of a run in the words a person reads, never the value it found. */
export function verdictOf(outcome: CheckOutcome | null): SecretsVerdict {
  if (!outcome) return { state: "stopped", words: "gitleaks gave no answer" };
  if (outcome.state === "passed" && !outcome.network) return { state: "passed" };
  if (gitleaksFound(outcome)) {
    const places = [...new Set(gitleaksFindings(outcome.output).map((f) => placeWords(f.path, f.line)))];
    return { state: "found", places: places.length > 0 ? places : ["the version"] };
  }
  if (outcome.network) return { state: "stopped", words: `gitleaks couldn't run, on the network: ${outcome.network}` };
  return { state: "stopped", words: `gitleaks ${gitleaksStopped(outcome)}` };
}

/**
 * The verdict on `key`'s words, starting `run` where none stands: `running`
 * while it runs, then its verdict. A stopped verdict is said once and
 * dropped, so the next press scans again. Where `run` can't start, it says
 * why, and that is the verdict, kept for nothing.
 */
export function secretsVerdict(key: string, run: () => Promise<CheckOutcome | null> | { refused: string }, now = Date.now()): SecretsVerdict {
  const all = scans();
  const kept = all.get(key);
  if (outlived(kept, now)) {
    all.delete(key);
    return { state: "stopped", words: `gitleaks gave no answer within ${SCAN_BOUND_MS / 60_000} minutes` };
  }
  if (kept?.state === "stopped") {
    all.delete(key);
    return { state: "stopped", words: kept.words };
  }
  if (kept && !stale(kept, now)) return strip(kept);
  const started = run();
  if ("refused" in started) return { state: "stopped", words: started.refused };
  keep(key, { state: "running", at: now });
  void started.then(
    (outcome) => settle(key, verdictOf(outcome)),
    (e: unknown) => settle(key, { state: "stopped", words: `gitleaks couldn't run: ${e instanceof Error ? e.message : String(e)}` }),
  );
  return { state: "running" };
}

/** Whether a pass is older than a pass is kept, so the words are scanned again. */
function stale(kept: Kept, now: number): boolean {
  return kept.state === "passed" && now - kept.at > PASS_KEPT_MS;
}

/** Whether a scan still running has outlived its bound. */
function outlived(kept: Kept | undefined, now: number): boolean {
  return kept?.state === "running" && now - kept.at > SCAN_BOUND_MS;
}

function settle(key: string, verdict: SecretsVerdict): void {
  // A run outlived by its bound was dropped already, and a later press started its own.
  if (scans().get(key)?.state !== "running") return;
  keep(key, { ...verdict, at: Date.now() });
}

function keep(key: string, v: Kept): void {
  const all = scans();
  all.delete(key);
  all.set(key, v);
  while (all.size > KEPT) all.delete(all.keys().next().value!);
}

function strip(k: Kept): SecretsVerdict {
  const { at: _at, ...v } = k;
  return v as SecretsVerdict;
}

/** Forget every verdict: for a test. */
export function forgetScans(): void {
  scans().clear();
}
