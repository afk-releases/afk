import { execFile } from "node:child_process";
import { CHILD_OUTPUT_BYTES } from "./child-output";
import { mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { checkShell, placeFor, tail } from "./check-place";
import { CHECKS_PATH, parseChecks, type Check } from "./checks";
import type { A11yCheck, A11yFinding, A11yPlace, A11yUndrawn } from "./domain/delivery-chains";
import type { Product } from "./domain/products";
import { bareRepoPath } from "./git-remote";
import { declarationsAt } from "./journey-changes";
import { POD_COPY_PORT, POD_COPY_WAIT_S, podReplayRun, roomWaitMs } from "./journey-replay";
import { JOURNEYS_PATH, type JourneyCopy } from "./journeys-spec";
import { removeTree } from "./remove-tree";
import { LANDER_ROOT } from "./repo-path";

const exec = promisify(execFile);

/**
 * The accessibility check's read of a hub's install (AFK-4511): a seeded
 * copy of afk at the installed commit, served and read in a pod of its own
 * in the cell that serves afk's client, never in the hub's pod. The pod is
 * afk's {@link A11Y_CHECK} check at that commit, whose image (Playwright's)
 * carries the headless shell, with `.afk/journeys.yaml`'s `copy:` serving
 * afk there as a replay's does (`podReplayRun`), but on the tier's board
 * (`E2E_SEED=tier`, `seed-tier.mts` at full size). The copy is a dev server,
 * so its own accessibility clock reads it over its loopback as its one
 * Admin, as any dev server's does, and, told {@link A11Y_REPORT_ENV}, writes
 * the read once it stands to {@link A11Y_REPORT} and tells nobody. The pod
 * hands that file back as a check's report (`readReport`), and the hub
 * judges it and tells Q8's owner (`checkAccessibilityOnHub`). No door,
 * token or client's data is involved: the copy holds the seed's rows alone.
 */

/** afk's check whose image and setup the read's pod runs: Playwright's image, with its headless shell. */
export const A11Y_CHECK = "e2e";
/** Where the copy writes its read, in the checkout, as the read's report. */
export const A11Y_REPORT = "test-results/a11y.json";
/** The variable that tells a dev server's accessibility clock to write its read there once it stands, and to tell nobody. */
export const A11Y_REPORT_ENV = "AFK_A11Y_REPORT";
/** How long the copy's read may take once it serves: its 2-minute settle, and every place in legs, with room to spare. */
export const READ_S = 60 * 60;
/** How often the pod looks for the read. */
const LOOK_S = 15;

/** What a copy's read came to, as the hub records it. */
export type CopyRead = Pick<A11yCheck, "outcome" | "detail" | "findings" | "unsettled" | "undrawn" | "tries">;

/**
 * What the pod waits on once the copy serves: the read's file, written
 * whole, or the copy's end, which fails the pod with its log's tail. It
 * names `podReplayRun`'s `$copy` and `$log`.
 */
export function waitForRead(report = A11Y_REPORT, lookS = LOOK_S): string {
  return [
    `until [ -s ${report} ]; do`,
    `  if ! kill -0 "$copy" 2>/dev/null; then echo "[afk] the copy ended before its accessibility read did:"; tail -n 80 "$log"; exit 1; fi`,
    `  sleep ${lookS}`,
    `done; echo "[afk] the copy's accessibility read is done: $(wc -c < ${report}) bytes"`,
  ].join("\n");
}

/** afk's {@link A11Y_CHECK} check as the read's pod runs it: the copy on the tier's board, waited on for its read, which it hands back as its report. */
export function a11yReadCheck(check: Check, copy: JourneyCopy): Check {
  const served: JourneyCopy = { ...copy, run: `${A11Y_REPORT_ENV}="$PWD/${A11Y_REPORT}" E2E_SEED=tier ${copy.run}` };
  const memoryBytes = copy.memoryBytes ?? check.memoryBytes;
  return {
    ...check,
    run: podReplayRun(served, "AFK_A11Y_COPY", waitForRead(), POD_COPY_PORT, POD_COPY_WAIT_S, { limitBytes: memoryBytes }, undefined, undefined, ""),
    report: A11Y_REPORT,
    handsBack: null,
    paths: null,
    // On the cell's own pool, as replays and recordings are, never the check pods' (AFK-5380): an 8g pod for up to 95 minutes would hold a node landings wait for.
    cellPool: true,
    timeoutMs: (POD_COPY_WAIT_S + READ_S) * 1000,
    memoryBytes,
    cpuMillis: copy.cpuMillis ?? check.cpuMillis,
  };
}

const isArray = (v: unknown): v is unknown[] => Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === "string";
const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** A copy's read from its report's text, or null where it isn't one: each finding, place and undrawn place checked for its shape. */
export function copyReadOf(text: string): CopyRead | null {
  let o: unknown;
  try {
    o = JSON.parse(text);
  } catch {
    return null;
  }
  if (!o || typeof o !== "object") return null;
  const r = o as Record<string, unknown>;
  if (!isText(r.outcome) || !(r.detail === null || isText(r.detail)) || !isNumber(r.tries)) return null;
  if (!isArray(r.findings) || !isArray(r.unsettled) || !isArray(r.undrawn)) return null;
  const finding = (f: unknown): f is A11yFinding => {
    const x = f as Record<string, unknown> | null;
    return !!x && isText(x.rule) && (x.impact === null || isText(x.impact)) && isText(x.help) && isText(x.page) && isNumber(x.width) && isNumber(x.nodes) && isArray(x.sample) && x.sample.every(isText);
  };
  // The requests a place still waited on (AFK-6723), where it names any.
  const waited = (w: unknown) => {
    const x = w as Record<string, unknown> | null;
    return !!x && isText(x.url) && isNumber(x.ms);
  };
  const place = (p: unknown): p is A11yPlace => {
    const x = p as Record<string, unknown> | null;
    return !!x && isText(x.page) && isNumber(x.width) && (x.waiting === undefined || (isArray(x.waiting) && x.waiting.every(waited)));
  };
  const undrawn = (u: unknown): u is A11yUndrawn => {
    const x = u as Record<string, unknown> | null;
    return !!x && isText(x.name) && (x.page === null || isText(x.page)) && isText(x.why);
  };
  if (!r.findings.every(finding) || !r.unsettled.every(place) || !r.undrawn.every(undrawn)) return null;
  return { outcome: r.outcome, detail: r.detail, findings: r.findings, unsettled: r.unsettled, undrawn: r.undrawn, tries: r.tries };
}

async function git(args: string[], cwd: string): Promise<string | null> {
  return exec("git", args, { cwd, timeout: 30_000, maxBuffer: CHILD_OUTPUT_BYTES }).then(
    (r) => r.stdout,
    () => null,
  );
}

/**
 * Remove every read's clone under `trees`: one read runs at a time in the
 * process, so any there is one a restart cut off, whatever install it read,
 * and nothing else clears the lander's .trees/.
 */
export async function clearLeftReads(trees: string): Promise<void> {
  const left = await readdir(trees).catch(() => [] as string[]);
  for (const d of left.filter((d) => d.startsWith("a11y-"))) await removeTree(path.join(/*turbopackIgnore: true*/ trees, d));
}

/**
 * Read `version`, afk's installed commit, in a copy in the cell that serves
 * afk's client: what the copy's read came to, or why there is none.
 */
export async function readCopyInCell(product: Product, version: string): Promise<CopyRead | { failed: string }> {
  const repo = product.repos.find((r) => r.name === product.slug) ?? product.repos[0];
  if (!repo) return { failed: `${product.name} has no repo to read the install from` };
  const bare = bareRepoPath(product.slug, repo.name);
  const sha = (await git(["rev-parse", "--verify", "--quiet", `${version}^{commit}`], bare))?.trim();
  if (!sha) return { failed: `afk's repo holds no commit ${version}, the install's, so there is nothing to serve a copy of` };
  const checksText = await git(["show", `${sha}:${CHECKS_PATH}`], bare);
  let checks: ReturnType<typeof parseChecks> | null = null;
  try {
    checks = checksText === null ? null : parseChecks(checksText);
  } catch {
    checks = null;
  }
  const check = checks?.checks.find((c) => c.name === A11Y_CHECK);
  if (!checks || !check || check.where !== "image") return { failed: `${CHECKS_PATH} at ${version} declares no ${A11Y_CHECK} check run in an image, whose image the read's copy runs in` };
  const at = await declarationsAt(bare, sha);
  const copy = at.state === "read" ? at.file.copy : null;
  if (!copy) return { failed: `${JOURNEYS_PATH} at ${version} names no copy:, how a pod serves afk at its commit` };
  const trees = path.join(/*turbopackIgnore: true*/ LANDER_ROOT, product.slug, ".trees");
  const scratch = path.join(/*turbopackIgnore: true*/ trees, `a11y-${sha.slice(0, 8)}`);
  try {
    await clearLeftReads(trees);
    await mkdir(scratch, { recursive: true });
    const clone = path.join(/*turbopackIgnore: true*/ scratch, "clone");
    if ((await git(["clone", "--quiet", "--shared", "--no-checkout", bare, clone], scratch)) === null) return { failed: `afk couldn't clone ${repo.name} to read it` };
    const ctx = { product, repo, clone, bare, sha, mainSha: sha, landingId: null, sessionId: null, trigger: "schedule" as const, shell: await checkShell() };
    const out = await placeFor(product).readReport(ctx, checks, a11yReadCheck(check, copy), { roomMs: roomWaitMs() });
    const lines = tail(out.output, 3000);
    if (!out.report || "missing" in out.report) return { failed: `the copy's pod ${out.state.replace("_", " ")} with no read (${out.report ? out.report.missing : "no report came back"}):\n${lines}` };
    return copyReadOf(out.report.text) ?? { failed: `the copy's pod handed back a report that isn't a read:\n${lines}` };
  } finally {
    await removeTree(scratch).catch(() => {});
  }
}
