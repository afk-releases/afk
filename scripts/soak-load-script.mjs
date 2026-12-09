/**
 * What afk's soak load files (AFK-5517): the script each soak todo carries,
 * and how a run reads what came of it. Apart from `soak-load.mjs`, which
 * runs it, so the fixture boards' seed (e2e/stories.ts) can import the
 * Verify's key without bundling a command that runs at load.
 */

/** The text a soak Do's proof carries, which the fixture board's scripted Verify is keyed by. */
export const VERIFY_KEY = "afk-soak-load-proof";

/** The repo and branch a soak Do lands. */
export const SOAK_REPO = "fixture";
export const SOAK_BRANCH = "soak";

/** Why a soak Do's note needs no reading after a delivery: the load reads its own landings. */
export const SOAK_UNCHECKED = "A soak note changes nothing a delivery runs; the soak load reads its landings itself.";

/** The turns of a soak Do: push and ask for its Verify; land; once landed, close its todo. */
export function doScript(product) {
  const push = [
    `git clone -q "$AFK_URL/git/${product}/${SOAK_REPO}.git" soak && cd soak`,
    `git checkout -q -b ${SOAK_BRANCH} && mkdir -p soak`,
    `printf '%s\\n' "Carried by $AFK_SCRIPTED_REF through afk's soak." > "soak/$AFK_SCRIPTED_REF.md"`,
    `git add soak && git -c user.name=Scripted -c user.email=scripted@fixture.invalid commit -qm "Add a soak note [$AFK_SCRIPTED_REF]"`,
    `git push -q origin HEAD:s/$AFK_SCRIPTED_REF/${SOAK_BRANCH}`,
  ].join(" && ");
  return {
    turns: [
      [
        { shell: push },
        { tool: "wait_for", input: { why: "its Verify reads the branch", verify: { repo: SOAK_REPO, branch: SOAK_BRANCH, proof: `${VERIFY_KEY}: one new note under soak/, and nothing else changed.` } } },
      ],
      [
        { tool: "land", input: { repo: SOAK_REPO, branch: SOAK_BRANCH } },
        { tool: "land", input: { repo: SOAK_REPO, branch: SOAK_BRANCH, what: "A soak note", paths: "{{step:0:confirm.paths}}", diff: "{{step:0:confirm.diff}}" } },
      ],
      // A note under soak/ is no document, so close_todo asks why nothing reads it after a delivery (AFK-7642).
      [{ shell: 'printf %s "$AFK_SCRIPTED_REF"' }, { tool: "close_todo", input: { todo_id: "{{step:0:stdout}}", outcome: "done", no_live_check: SOAK_UNCHECKED } }],
    ],
  };
}

/** A soak todo's body: what it is, and its Do's script. */
export function todoBody(product) {
  return [
    "afk's soak load (AFK-5517): a scripted Do carries this todo end to end and lands a note on Fixture's repo. Nothing here needs a person.",
    "",
    "```afk-script",
    JSON.stringify(doScript(product)),
    "```",
    "",
  ].join("\n");
}

/** Whether a todo's references show a landing that landed. */
export function landed(references) {
  return (references?.work ?? []).some((r) => r.kind === "landing" && r.landingState === "landed");
}

const PROOF_STATES = ["passed", "failed", "running", "unrun"];
const PROOF_CAUSES = ["spent", "cap"];

/**
 * The `afk-soak:` lines for a run: the load, each figure the board gave,
 * and the board's own release proof of the version it runs where it gave
 * one (AFK-5519): its state and the todo it ran on, then, for one that
 * couldn't run, why on a line of its own (`proof-cause`, AFK-10322), which
 * a hub that reads only the proof's line passes over; the proof's
 * account's month against the key's limit, where the board gave it
 * (`proof-spend`, AFK-11646), which the hub tells its ops manager of; and
 * the board's build of its own release, with the memory limit of the agent
 * it built under in bytes and its peak in MiB, where the board builds one
 * (`build`, AFK-12618).
 */
const isUsd = (n) => Number.isFinite(n) && n >= 0;
const isCount = (n) => Number.isInteger(n) && n >= 0;

/** The proof's account's month against the key's limit, as one line, where the board gave every figure of it (AFK-11646); none otherwise. */
function proofSpendLines(spend) {
  if (!spend) return [];
  if (!/^\d{4}-\d{2}$/.test(spend.month)) return [];
  if (![spend.usd, spend.last72hUsd, spend.proofsUsd, spend.limitUsd].every(isUsd)) return [];
  if (!isCount(spend.proofs)) return [];
  return [`afk-soak: proof-spend ${spend.month} usd=${spend.usd.toFixed(2)} last72h=${spend.last72hUsd.toFixed(2)} proofs-usd=${spend.proofsUsd.toFixed(2)} proofs=${spend.proofs} limit=${spend.limitUsd.toFixed(2)}`];
}

/**
 * What the board holds and can't give back (AFK-13490): its live heap and
 * V8's external, which the soak judges where both runs gave them, and its
 * native memory, shown unjudged; each only where the board gave it.
 */
function heldLines(figures) {
  return [
    ["heap", figures?.heapMib],
    ["external", figures?.externalMib],
    ["native", figures?.nativeMib],
  ]
    .filter(([, n]) => Number.isInteger(n))
    .map(([word, n]) => `afk-soak: ${word} ${n}`);
}

export function reportLines(load, figures) {
  const lines = [`afk-soak: load ${load}`];
  if (Number.isInteger(figures?.memoryMib)) lines.push(`afk-soak: memory ${figures.memoryMib}`);
  lines.push(...heldLines(figures));
  if (Number.isInteger(figures?.crashes)) lines.push(`afk-soak: crashes ${figures.crashes}`);
  if (Number.isInteger(figures?.stalls)) lines.push(`afk-soak: stalls ${figures.stalls}`);
  const proof = figures?.proof;
  if (proof && PROOF_STATES.includes(proof.state)) {
    lines.push(`afk-soak: proof ${proof.state}${/^[A-Z][A-Z0-9]{0,9}-\d{1,9}$/.test(proof.todo ?? "") ? ` ${proof.todo}` : ""}`);
    if (proof.state === "unrun" && PROOF_CAUSES.includes(proof.cause)) lines.push(`afk-soak: proof-cause ${proof.cause}`);
  }
  lines.push(...proofSpendLines(figures?.proofSpend));
  lines.push(...buildLines(figures?.build));
  return lines;
}

const BUILD_STATES = ["passed", "failed", "running", "unrun"];
/** What can keep the board's build from a verdict (`SoakBuildCause` in src/lib/domain/chrome-status.ts). */
const BUILD_CAUSES = ["staging", "quiet", "agent", "commit"];

/** The board's build of its own release in its cell (AFK-12618), with the agent's memory limit it built under in bytes and its peak in MiB, each where the board gave it, and an unrun one's cause on a line of its own. */
function buildLines(build) {
  if (!build || !BUILD_STATES.includes(build.state)) return [];
  const limit = Number.isSafeInteger(build.limitBytes) && build.limitBytes > 0 ? ` limit=${build.limitBytes}` : "";
  const peak = isCount(build.peakMib) && build.peakMib > 0 ? ` peak=${build.peakMib}` : "";
  return [`afk-soak: build ${build.state}${limit}${peak}`, ...causeLines(build)];
}

/** An unrun build's cause, on a line of its own, where the board gave one it knows. */
function causeLines(build) {
  return build.state === "unrun" && BUILD_CAUSES.includes(build.cause) ? [`afk-soak: build-cause ${build.cause}`] : [];
}

/** Whether the board is building its own release, or waiting to, so a load run now would share its cell with it (AFK-12618). */
export function building(figures) {
  return figures?.build?.state === "running";
}

/** The `timeout:` of `.afk/load.yaml`, which bounds the whole run in place of its check's (AFK-12647). */
export const TIMEOUT_MS = 45 * 60_000;
/** Kept for filing and starting the todos and the last read, beside the run's own wait for them. */
export const AROUND_MS = 60_000;

/** How long a run may wait for the board's build to end: what the load's timeout leaves past the run's own wait for its todos and {@link AROUND_MS}; 32 minutes at the defaults. */
export function buildWaitMs(waitMs, timeoutMs = TIMEOUT_MS) {
  return Math.max(0, timeoutMs - waitMs - AROUND_MS);
}

/**
 * Wait while the board builds its own release, or waits to (AFK-12618), so
 * the run loads the cell only once the build has it no more: reads the
 * figures every `everyMs` until the build isn't running, and returns them.
 * Past `boundMs` it throws, so the run loads nothing and counts nothing.
 */
export async function waitForBuild(read, base, { boundMs, sleep, now = Date.now, everyMs = 15_000 }) {
  const until = now() + boundMs;
  let figures = await read();
  while (building(figures)) {
    const left = until - now();
    if (left <= 0) throw new Error(`${base} was still building its release in its cell under the agent ${figures.version} brought, or waiting to, after ${Math.round(boundMs / 1000)}s, all the load's own timeout: (TIMEOUT_MS) leaves this run to wait, so it loads nothing and counts nothing`);
    await sleep(Math.min(everyMs, left));
    figures = await read();
  }
  return figures;
}

