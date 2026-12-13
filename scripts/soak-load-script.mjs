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
 * (`build`, AFK-12618); what the board's store keeps of each crash it
 * counts (`ends` and `end`, AFK-13579), where it gives them; and the
 * board's run of afk's own setup in its cell, where it runs one (`setup`,
 * AFK-14021).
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
  lines.push(...endLines(figures?.ends));
  if (Number.isInteger(figures?.stalls)) lines.push(`afk-soak: stalls ${figures.stalls}`);
  const proof = figures?.proof;
  if (proof && PROOF_STATES.includes(proof.state)) {
    lines.push(`afk-soak: proof ${proof.state}${/^[A-Z][A-Z0-9]{0,9}-\d{1,9}$/.test(proof.todo ?? "") ? ` ${proof.todo}` : ""}`);
    if (proof.state === "unrun" && PROOF_CAUSES.includes(proof.cause)) lines.push(`afk-soak: proof-cause ${proof.cause}`);
  }
  lines.push(...proofSpendLines(figures?.proofSpend));
  lines.push(...buildLines(figures?.build));
  lines.push(...setupLines(figures?.setup));
  return lines;
}

/** The most ends a run prints, its newest: each line is at most about 2,200 characters, an error and an exit's reason of quotes escaped included, so five stay inside the 16,000 a pod hands back (`OUTPUT_TAIL`). */
export const ENDS_SHOWN = 5;
/**
 * The longest lease error an end line carries, and the longest holder or
 * role: they keep each `end` line within the ~1,500 characters
 * {@link ENDS_SHOWN} budgets against the pod's tail. The place keeps a
 * lease error cut to 500 already (`noteLeaseFailure` in
 * src/lib/server-readings.ts), so 500 cuts nothing it keeps; doubled by
 * JSON's escaping of quotes it is 1,000. A holder (`<pod>/<pid>/<8 hex>`) is under 80
 * characters, a pod's name being at most 63, and a role one word, so 120
 * cuts neither; two of them and the numbers and times take the other ~500.
 * An exit's reason (AFK-13589) is cut to {@link END_REASON_CHARS}, as the
 * place's note keeps it (`REASON_CHARS` in src/lib/exit-note.ts), 600
 * escaped, and its cause is one word. A container's exit (AFK-6322) adds
 * about 250 more, its reason cut to {@link END_TERM_REASON_CHARS}: so a line
 * runs to about 2,450, and five to about 12,250.
 */
export const END_ERROR_CHARS = 500;
export const END_REASON_CHARS = 300;
const END_NAME_CHARS = 120;

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const bytesOr = (n) => (Number.isSafeInteger(n) && n >= 0 ? n : null);
const isoOr = (t) => (typeof t === "string" && ISO.test(t) ? t : null);
/** A string on one line, cut to `max`: control characters become spaces, so JSON never escapes one six-fold. */
const oneLine = (t, max) => (typeof t === "string" ? t.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, max) : null);
const intOr = (n) => (Number.isSafeInteger(n) ? n : null);
/** The longest container exit reason an end line carries: Kubernetes's are a word (OOMKilled, Error). */
export const END_TERM_REASON_CHARS = 120;
/**
 * An end's container exit (AFK-6322), where the board read one: its code,
 * Kubernetes's reason, its signal and when it ended. Never its last lines,
 * which stay on the board that read them.
 */
function termOf(e) {
  const t = { termCode: intOr(e?.termCode), termReason: oneLine(e?.termReason, END_TERM_REASON_CHARS), termSignal: intOr(e?.termSignal), termAt: isoOr(e?.termAt) };
  return Object.values(t).some((v) => v !== null) ? t : {};
}

/**
 * The board's unclean ends of the version (AFK-13579): `ends <n>`, how many
 * it gave, so a hub reads none given apart from none, then its newest
 * {@link ENDS_SHOWN}, each as `end <JSON>` with the store's figures for it.
 * None where the board gave no list, as one before AFK-13579 gives none.
 */
function endLines(ends) {
  if (!Array.isArray(ends)) return [];
  const shown = ends
    .slice(-ENDS_SHOWN)
    .map((e) => ({
      holder: oneLine(e?.holder, END_NAME_CHARS),
      role: oneLine(e?.role, END_NAME_CHARS),
      foundAt: isoOr(e?.foundAt),
      lastAt: isoOr(e?.lastAt),
      cgBytes: bytesOr(e?.cgBytes),
      cgMax: bytesOr(e?.cgMax),
      rssBytes: bytesOr(e?.rssBytes),
      heapBytes: bytesOr(e?.heapBytes),
      heapLimit: bytesOr(e?.heapLimit),
      liveHeapBytes: bytesOr(e?.liveHeapBytes),
      leaseFailedAt: isoOr(e?.leaseFailedAt),
      leaseError: oneLine(e?.leaseError, END_ERROR_CHARS),
      exitCause: oneLine(e?.exitCause, END_NAME_CHARS),
      exitReason: oneLine(e?.exitReason, END_REASON_CHARS),
      ...termOf(e),
    }))
    .filter((e) => e.holder && e.role && e.lastAt);
  return [`afk-soak: ends ${ends.length}`, ...shown.map((e) => `afk-soak: end ${JSON.stringify(e)}`)];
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

/** The most characters a setup tail or why line carries, past JSON's escaping: with {@link ENDS_SHOWN} ends they stay inside the pod's 16,000. */
export const SETUP_LINE_CHARS = 1500;

/**
 * The board's run of afk's own setup in its cell (AFK-14021): its state and
 * what each pod did with the kept copy, an unrun one's cause, and a failed
 * or unrun one's why and the tail of setup's output, each as a JSON string
 * on a line of its own, where the board gave them.
 */
function setupLines(setup) {
  if (!setup || !BUILD_STATES.includes(setup.state)) return [];
  const head = `afk-soak: setup ${setup.state}${podsWords(setup.pods)}`;
  if (setup.state !== "failed" && setup.state !== "unrun") return [head];
  const cause = setup.state === "unrun" && BUILD_CAUSES.includes(setup.cause) ? [`afk-soak: setup-cause ${setup.cause}`] : [];
  return [head, ...cause, ...setupText("why", setup.why), ...setupText("tail", setup.tail)];
}

/** What each pod did with the kept copy, as the setup line's ` pods=…`, each a word, ten at most; none where the board said none. */
function podsWords(pods) {
  const said = (Array.isArray(pods) ? pods : []).filter((p) => /^[a-z]{1,12}$/.test(p)).slice(0, 10);
  return said.length ? ` pods=${said.join(",")}` : "";
}

/** A setup run's why or tail as a JSON string on a line of its own, cut at {@link SETUP_LINE_CHARS}; none where the board gave none. */
function setupText(word, text) {
  return typeof text === "string" && text ? [`afk-soak: setup-${word} ${JSON.stringify(text).slice(0, SETUP_LINE_CHARS)}`] : [];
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

