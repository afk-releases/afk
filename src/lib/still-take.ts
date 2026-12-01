import { BY_PLATFORM } from "./domain/todos";
import { execFile } from "node:child_process";
import { CHILD_OUTPUT_BYTES } from "./child-output";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { parseChecks, CHECKS_PATH, type Check } from "./checks";
import { checkShell, placeFor, STILL_FILE } from "./check-place";
import type { ClockSpec } from "./clock";
import { getEpic } from "./store/bound/epics";
import { landingsLandedSince } from "./store/bound/landings";
import { getProduct, getTodo, searchTodos, setTodoAcceptance } from "./store/bound/products";
import { getSetting, setSetting } from "./store/bound/settings";
import { endStill, landedLandingOf, openStills, requeueStill, fixesWithoutCriteria, setStillFix, startTakingQueued, startTakingStill, stillNeverNamed, stillsOfTodos } from "./store/bound/stills";
import { appendTodoBody, createTodo } from "./store/bound/todo-writes";
import type { Product, ProductRepo } from "./domain/products";
import { bareRepoPath } from "./git-remote";
import { readPlainFile, takeStillFrom } from "./journey-blob";
import { stillLineOf } from "./journey-lines";
import { redactText } from "./redaction";
import { currentRules } from "./redaction-rules";
import { removeTree } from "./remove-tree";
import { LANDER_ROOT, STILLS_ROOT, stillPath } from "./repo-path";
import { imageKind, STILL_MAX } from "./still-blob";
import type { Still } from "./store/stills";
import { acceptsMoved } from "./accepts-wait";
import { log } from "./log";

const exec = promisify(execFile);

/* ---------------------------------------------------------------------------
 * A todo's still, taken after it lands (AFK-1866, P8 of AFK-1826's plan).
 *
 * - **Named.** A todo whose criteria name `Still:` is met by a screenshot the
 *   product's own test takes at that screen and state, as an attachment in
 *   its standard report. Its Do names the check, the test and the
 *   attachment with `name_still` (`tools/stills.ts`), never in the repo.
 * - **Taken** by the stills sweep once that todo's landing of the repo has
 *   landed: the named check is run once more at the landed commit, on a
 *   tree of its own (`CheckPlace.record`, as a journey's slow run is), with
 *   only that test picked out and Playwright's blob reporter beside the
 *   product's, and with nothing of afk's preloaded, so the screenshot is
 *   the product's alone. The attachment is read from the blob report, never
 *   from the tree, and kept under `AFK_HOME/stills`. It runs on a Mac's
 *   Colima, or in a cell, which reads the report there and hands back only
 *   the image (AFK-3519).
 * - **Failed**, where the test failed, left no attachment by that name, or
 *   the check couldn't run, or where a todo whose criteria name `Still:`
 *   landed and closed with nothing named. A failed still keeps one fix todo
 *   in upkeep, filed by the still taker with the still's line as its
 *   criteria (AFK-5043), and never reaches the Inbox, since there is
 *   nothing to accept.
 * - **Put to a person** once taken: one Inbox item per still (`inbox.ts`),
 *   answered by a person's Accept or Redirect alone (`still-answer.ts`).
 * - **Before landing** (AFK-5505): a Do's `record_journeys` queues its named
 *   still at its branch head, and the sweep takes a queued one first, at
 *   that head, then tells the Do (`acceptsMoved`). Taken so, it is not
 *   taken again after landing; one that fails is the Do's to fix, with no
 *   fix todo.
 * ------------------------------------------------------------------------- */

export { stillLineOf } from "./journey-lines";

/** The criteria a todo is held to: its own, or its epic's where it has none. */
export async function criteriaOf(ref: string): Promise<string | null> {
  const todo = await getTodo(ref).catch(() => null);
  if (!todo) return null;
  if (todo.acceptance) return todo.acceptance;
  const epic = todo.epicId ? await getEpic(todo.epicId).catch(() => null) : null;
  return epic?.acceptance ?? null;
}

/* ---------- the run ---------- */

const regexEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The still's run, as a check: the named check with only the test picked
 * out (Playwright reads both arguments as patterns, the test's name matched
 * against the end of its titles), and the blob reporter beside the list one.
 * The check's command must pass extra arguments through to the runner, as a
 * journey's `slow` must.
 */
export function stillCheck(check: Check, test: { file: string; name: string }): Check {
  const pick = `${shellQuote(regexEscape(test.file))} --grep ${shellQuote(`${regexEscape(test.name)}$`)}`;
  return { ...check, run: `${check.run} ${pick} --reporter=list,blob`, report: null, handsBack: null, paths: null };
}

/* ---------- a failed still's fix todo ---------- */

/** The line a still's fix todo names it by. */
export function stillFixLine(stillId: string): string {
  return `- **Still:** ${stillId}`;
}

function utcMinute(d: Date): string {
  return d.toISOString().slice(0, 16).replace("T", " ") + " UTC";
}

/** The criteria's `Setup:` line, as written, where they have one. */
function setupLineOf(criteria: string | null): string | null {
  for (const l of (criteria ?? "").split("\n")) if (/^\s*(?:\d+[.)]\s*)?setup\s*:/i.test(l)) return l.trim().replace(/^\d+[.)]\s*/, "");
  return null;
}

/**
 * A fix todo's criteria (AFK-5043): the still's own `Still:` line, and the
 * `Setup:` line of the todo it was for, so its Do can name the still
 * (`name_still` reads criteria) and take it at its branch head before
 * landing, a branch at main's head where main already carries the test.
 */
export function stillFixCriteria(still: Pick<Still, "todoRef" | "line">, setup: string | null): string | null {
  if (!still.line) return null;
  return [`1. The product's own test takes the screen ${still.todoRef}'s still names, and a person accepts it in the Inbox.`, ...(setup ? [setup] : []), `Still: ${still.line}`].join("\n");
}

/** The open fix todo a still's next failure takes: found by its body's `- **Still:**` line, never its title. */
export async function openStillFix(productId: string, still: Pick<Still, "id" | "todoRef">) {
  return (await searchTodos(productId, still.todoRef, 50)).find((t) => t.state === "open" && t.body.includes(stillFixLine(still.id))) ?? null;
}

/**
 * Keep one open fix todo per failed still, in upkeep: a dated line on the
 * one it has, or a new one saying what the still was for and why it wasn't
 * taken, with the still's line as its criteria. Landing it doesn't take the
 * old still again: its own Do names one.
 */
async function recordFailure(product: Product, still: Still, error: string): Promise<string | null> {
  const line = `- ${utcMinute(new Date())}: ${still.sha ? `at \`${still.sha.slice(0, 12)}\`, ` : ""}${error.split("\n")[0].replace(/`/g, "'").slice(0, 300)}`;
  const open = await openStillFix(product.id, still);
  if (open) {
    await appendTodoBody(BY_PLATFORM, open.id, line);
    return open.ref;
  }
  const named = still.test
    ? `Its Do named \`${still.test.file}\` › ${still.test.name}, run by the check \`${still.check}\` in ${still.repoName}, and its attachment \`${still.attachment}\`.`
    : `Its Do named no still (\`name_still\`) before it landed.`;
  const body = [
    `Filed by afk's still taker (AFK-1866): ${still.todoRef}'s still wasn't taken, so the screen its \`Still:\` line names has not been put to a person to accept. ${named}`,
    "",
    stillFixLine(still.id),
    ...(still.line ? [`- **Still line:** ${still.line}`] : []),
    "",
    `**Done when** the product's own test takes that screenshot as an attachment in its report, and this todo's Do names it with \`name_still\` and takes it with \`record_journeys\` at its pushed branch's head, so its still reaches the Inbox. Where main already carries the test, that branch is at main's head and nothing lands.`,
    "",
    "**Failures**",
    line,
  ].join("\n");
  const todo = await createTodo(product.id, `Take ${still.todoRef}'s still`, { creator: "agent", part: "still_taker" }, body);
  const criteria = stillFixCriteria(still, setupLineOf(await criteriaOf(still.todoRef)));
  if (criteria) await setTodoAcceptance(BY_PLATFORM, todo.id, criteria);
  return todo.ref;
}

async function fail(product: Product, still: Still, error: string): Promise<void> {
  const said = redactText(error, await currentRules()).text;
  await endStill(still.id, { state: "failed", error: said });
  // One taken before landing (AFK-5505) is its Do's to fix on its branch, which hears of it.
  if (still.branch) {
    log.info("stills", `${still.todoRef}'s still at ${still.sha?.slice(0, 12) ?? "?"}, before landing, failed: ${said.split("\n")[0]}`);
    return;
  }
  const fix = await recordFailure(product, still, said).catch((e) => {
    log.warn("stills", `${still.todoRef}'s still fix todo wasn't kept`, e);
    return null;
  });
  if (fix) await setStillFix(still.id, fix);
  log.info("stills", `${still.todoRef}'s still${still.sha ? ` at ${still.sha.slice(0, 12)}` : ""} failed: ${said.split("\n")[0]}${fix ? `; ${fix} keeps it` : ""}`);
}

/**
 * A fix todo filed before the still taker gave it criteria (AFK-5043) gets
 * them now, as one filed today would (AFK-5443), so its Do can name the
 * still. Only an open one with none, so criteria written since are kept.
 */
async function backfillFixCriteria(only?: { productId: string }): Promise<void> {
  for (const still of await fixesWithoutCriteria()) {
    if (only && still.productId !== only.productId) continue;
    const fix = await getTodo(still.fixRef!).catch(() => null);
    const criteria = stillFixCriteria(still, setupLineOf(await criteriaOf(still.todoRef)));
    if (!fix || fix.productId !== still.productId || !criteria) continue;
    // Only where it is still open with none: criteria written or a close since the read stand.
    if (!(await setTodoAcceptance(BY_PLATFORM, fix.id, criteria, { onlyWhereNone: true }))) continue;
    log.info("stills", `${fix.ref}, the fix todo for ${still.todoRef}'s still, now has that still's line as its criteria`);
  }
}

/* ---------- taking one ---------- */

async function git(args: string[], cwd: string): Promise<string | null> {
  return exec("git", args, { cwd, timeout: 30_000, maxBuffer: CHILD_OUTPUT_BYTES }).then(
    (r) => r.stdout,
    () => null,
  );
}

/**
 * Take one still to its end: a clone of the repo at the landed commit, the
 * named check run once more for the one test, the attachment kept. Never
 * throws: whatever goes wrong is its failure.
 */
async function takeOne(product: Product, repo: ProductRepo, still: Still & { sha: string }): Promise<void> {
  const bare = bareRepoPath(product.slug, repo.name);
  const scratch = path.join(/*turbopackIgnore: true*/ LANDER_ROOT, product.slug, ".trees", `still-${still.id.slice(0, 8)}`);
  const clone = path.join(/*turbopackIgnore: true*/ scratch, "clone");
  const out = path.join(/*turbopackIgnore: true*/ scratch, "out");
  try {
    if (!still.check || !still.test || !still.attachment) return await fail(product, still, "it names no check, test or attachment");
    await removeTree(scratch);
    await mkdir(out, { recursive: true });
    // Whatever user the check's image runs as writes the report.
    await chmod(out, 0o777);
    if ((await git(["clone", "--quiet", "--shared", "--no-checkout", bare, clone], scratch)) === null) return await fail(product, still, `afk couldn't clone ${repo.name} to take it`);
    const checksText = await git(["show", `${still.sha}:${CHECKS_PATH}`], bare);
    const file = checksText === null ? null : parseChecks(checksText);
    const named = file?.checks.find((c) => c.name === still.check);
    if (!file || !named) return await fail(product, still, `${CHECKS_PATH} at ${still.sha.slice(0, 12)} declares no check ${still.check}`);
    if (!named.run) return await fail(product, still, `the check ${still.check} runs no command of its own, so it can't take a still`);
    const shell = await checkShell();
    const outcome = await placeFor(product).record(
      { product, repo, clone, bare, sha: still.sha, mainSha: still.sha, landingId: null, sessionId: null, trigger: "schedule", shell },
      file,
      stillCheck(named, still.test),
      { kit: null, out, test: still.test, attachment: still.attachment },
    );
    // Its pod found no room in its cell within its bound (AFK-8989): it waits again in its place, never failed.
    if (outcome.room) {
      await requeueStill(still.id);
      log.info("stills", `${still.todoRef}'s still at ${still.sha.slice(0, 12)} found no room in its cell, and waits again in its place`);
      return;
    }
    const said = `(it ${outcome.state.replace("_", " ")}):\n${outcome.output.slice(-2000)}`;
    // A cell reads the run where it ran, and hands back only the image and what it came to (AFK-3519); here, it is read now.
    let here: Buffer | null = null;
    const taken =
      outcome.still !== undefined
        ? outcome.still
        : await takeStillFrom(out, still.test, still.attachment, STILL_FILE, async (_file, b) => {
            here = b;
          });
    if (!taken) return await fail(product, still, `its run's still didn't come back from where it ran ${said}`);
    if (taken.kind === "no-run") return await fail(product, still, `its run never ran the test ${still.test.name} ${said}`);
    if (taken.kind === "failed") return await fail(product, still, `the test ${still.test.name} ${taken.status}: ${taken.error ?? outcome.output.slice(-2000)}`);
    if (taken.kind === "no-attachment") return await fail(product, still, `the test ${still.test.name} passed but attached nothing named ${still.attachment}`);
    const bytes = taken.kind !== "taken" ? null : outcome.still !== undefined ? await readPlainFile(path.join(/*turbopackIgnore: true*/ out, STILL_FILE), STILL_MAX) : here;
    const kind = bytes ? imageKind(bytes) : null;
    if (!bytes || !kind) return await fail(product, still, `the attachment ${still.attachment} isn't a PNG, JPEG or WebP image of at most 16 MiB`);
    await mkdir(STILLS_ROOT, { recursive: true });
    const name = `${still.id}.${kind.ext}`;
    await writeFile(stillPath(name), bytes);
    await endStill(still.id, { state: "taken", file: name, mediaType: kind.mediaType });
    log.info("stills", `${still.todoRef}'s still taken at ${still.sha.slice(0, 12)} (${Math.round(bytes.length / 1024)} KiB)`);
  } catch (e) {
    await fail(product, still, `afk's still taker failed: ${(e as Error).message}`).catch(() => {});
  } finally {
    await removeTree(scratch);
  }
}

/* ---------- never named ---------- */

/** The setting that dates when stills began, so landings before them are never judged unnamed. */
export const STILLS_SINCE = "stills_since";

/** How far back the sweep looks for a landed todo that named no still. */
const NEVER_NAMED_WINDOW_MS = 24 * 3_600_000;

/** Landings this server has already judged for a missing still. */
const judged = new Set<string>();

/**
 * A todo whose criteria name `Still:` and that landed and closed done with
 * no still named: a failed still, never named, with its fix todo. Judged
 * once the todo has closed, so a Do landing two repos may name it on either.
 */
async function neverNamed(now: Date, only?: { productId: string }): Promise<void> {
  let since = await getSetting(STILLS_SINCE);
  if (!since) {
    since = now.toISOString();
    await setSetting(STILLS_SINCE, since);
  }
  const from = new Date(Math.max(Date.parse(since), now.getTime() - NEVER_NAMED_WINDOW_MS)).toISOString();
  const landings = (await landingsLandedSince(from)).filter((l) => !judged.has(l.id) && (!only || l.productId === only.productId));
  // The newest landing of each todo, on whichever repo it landed last.
  const newest = new Map<string, (typeof landings)[number]>();
  for (const l of landings) newest.set(`${l.productId}:${l.ref}`, l);
  for (const l of newest.values()) {
    const todo = await getTodo(l.ref).catch(() => null);
    if (!todo || todo.productId !== l.productId || todo.state !== "closed") continue;
    for (const x of landings) if (x.ref === l.ref && x.productId === l.productId) judged.add(x.id);
    if (todo.outcome !== "done" || !l.landedSha) continue;
    const line = stillLineOf(await criteriaOf(todo.ref));
    if (!line) continue;
    if ((await stillsOfTodos([todo.id])).length > 0) continue;
    const product = await getProduct(l.productId);
    if (!product) continue;
    const still = await stillNeverNamed({
      productId: product.id,
      todoId: todo.id,
      todoRef: todo.ref,
      repoName: l.repoName,
      line,
      landingId: l.id,
      sha: l.landedSha,
      error: "never named: its criteria name Still:, and it landed and closed with no still named (name_still)",
    });
    const fix = await recordFailure(product, still, still.error!).catch(() => null);
    if (fix) await setStillFix(still.id, fix);
    log.info("stills", `${todo.ref} landed with a Still: line and named no still${fix ? `; ${fix} keeps it` : ""}`);
  }
}

/* ---------- the sweep ---------- */

/** The stills this server is taking, by id. */
const running = new Map<string, Promise<void>>();

/**
 * The cell a still of the product would be handed to now, "" where it has
 * none, or null where it has no room or was handed one this tick
 * (AFK-8989), as a journey's recording is.
 */
async function roomFor(product: Product, handed: ReadonlySet<string>): Promise<string | null> {
  const place = placeFor(product);
  const cell = place.recordRoom ? await place.recordRoom(product) : "";
  return cell === null || (cell && handed.has(cell)) ? null : cell;
}

/**
 * One tick: a still this server lost back to named; landed todos that named
 * no still judged; older fix todos given their criteria; and, oldest first,
 * each queued still and each named one whose todo's landing of its repo has
 * landed started, where its cell has room (`roomFor`, AFK-8989). Returns the first ref whose still it started,
 * if any. `only` keeps it to one product's, for tests.
 */
export async function sweepStills(only?: { productId: string }, now: Date = new Date()): Promise<string | null> {
  const open = (await openStills()).filter((s) => !only || s.productId === only.productId);
  for (const s of open) if (s.state === "taking" && !running.has(s.id)) await requeueStill(s.id);
  await neverNamed(now, only).catch((e) => log.warn("stills", "judging landed todos for a missing still failed", e));
  await backfillFixCriteria(only).catch((e) => log.warn("stills", "giving older fix todos their criteria failed", e));
  const handed = new Set<string>();
  let first: string | null = null;
  for (const s of open.filter((x) => x.state === "queued" && x.sha)) {
    const product = await getProduct(s.productId);
    const repo = product?.repos.find((r) => r.name === s.repoName);
    if (!product || !repo) continue;
    const cell = await roomFor(product, handed);
    if (cell === null || !(await startTakingQueued(s.id))) continue;
    if (cell) handed.add(cell);
    const id = s.id;
    running.set(
      id,
      takeOne(product, repo, { ...s, state: "taking", sha: s.sha! })
        .then(async () => void (await acceptsMoved(s.todoId)))
        .finally(() => running.delete(id)),
    );
    log.info("stills", `taking ${s.todoRef}'s still at ${s.sha!.slice(0, 12)}, before it lands`);
    first ??= s.todoRef;
  }
  for (const s of open) {
    if (s.state !== "named") continue;
    const product = await getProduct(s.productId);
    const repo = product?.repos.find((r) => r.name === s.repoName);
    if (!product || !repo) continue;
    const landed = await landedLandingOf(product.id, repo.name, s.todoRef);
    if (!landed) continue;
    const cell = await roomFor(product, handed);
    if (cell === null || !(await startTakingStill(s.id, landed.id, landed.sha))) continue;
    if (cell) handed.add(cell);
    const id = s.id;
    running.set(
      id,
      takeOne(product, repo, { ...s, state: "taking", landingId: landed.id, sha: landed.sha }).finally(() => running.delete(id)),
    );
    log.info("stills", `taking ${s.todoRef}'s still at ${landed.sha.slice(0, 12)}`);
    first ??= s.todoRef;
  }
  return first;
}

/** The stills' clock: every two minutes, so a still reaches the Inbox within minutes of its todo landing. */
export const stillsClock: ClockSpec = {
  name: "stills sweep",
  everyMs: 2 * 60_000,
  first: 90_000,
  tick: () => sweepStills(),
};

/** Settles once every still this server started has ended: for tests. */
export async function stillsSettled(): Promise<void> {
  await Promise.all([...running.values()]);
}
