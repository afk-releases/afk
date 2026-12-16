import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { putDeliveryChain } from "@/lib/store/bound/chains";
import { putDeliveryTarget } from "@/lib/store/bound/deliveries";
import { listUpkeepScores } from "@/lib/store/bound/delivery-lead";
import { endRecording, markJourneysChanged, recordingsOf, startRecording } from "@/lib/store/bound/journey-recordings";
import { claimRoundReplay } from "@/lib/store/bound/journey-replay-queue";
import { endJourneyReplay, roundRows } from "@/lib/store/bound/journey-replays";
import { completeJourneys } from "@/lib/store/bound/journey-runs";
import { addJourney } from "@/lib/store/bound/journeys";
import { createProduct, createProductRepo, getProduct, getTodo, listTodosForProduct, setTodoAcceptance, setTodoOnActivity } from "@/lib/store/bound/products";
import { setUpkeepPosition } from "@/lib/store/bound/roadmap";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";
import { bareRepoPath, prepareBare } from "./git-remote";
import { recordingFixLine } from "./domain/journeys";
import type { DeliveryChain } from "./domain/delivery-chains";
import type { DeliveryTarget } from "./domain/releases";
import { judgeRounds, type Round } from "./delivery/rounds";
import { closeRecordingFix, keepMainFailure, keepRecordingFix, markAfkFaults, settleRoundFix } from "./journey-fix-todos";
import { AFK_FAULTS_MARK, faultLine } from "./journey-faults";
import { heldPassLine, repoFixLine, stagingFixLine } from "./journey-fixes";
import { readOrders } from "./order-read";
import { UPKEEP } from "./order";

/**
 * A failed journey's fix todo (AFK-7101) on a scratch store: upkeep and not
 * its journey's item, at the tier its failure holds, one per staging step
 * and one per repo for main's recordings, each closing itself once its
 * journeys pass. The rounds are written as the rounds' tick reads them.
 */

const helm = { kind: "helm", repo: "app", script: "deploy/install.sh", context: "c", credential: null, health: null };
const SHA = (c: string) => c.repeat(40);

async function world(gates: "replayed" | "accepted" | "none") {
  const product = (await createProduct(`fixes ${Math.random().toString(36).slice(2)}`))!;
  const pays = await addJourney({ productId: product.id, title: "A guest pays", roles: ["Guest"], why: "Money." });
  const tips = await addJourney({ productId: product.id, title: "A guest tips", roles: ["Guest"], why: "Thanks." });
  await completeJourneys(product.id, [pays.ref, tips.ref]);
  await putDeliveryTarget(product.id, "stg", { ...helm, place: { installation: "Acme's staging", rung: "staging", group: "acme", url: null } } as never);
  await putDeliveryTarget(product.id, "prd", { ...helm, place: { installation: "Acme's live", rung: "production", group: "acme" } } as never);
  const prdGates = gates === "replayed" ? [{ gate: "journeys-replayed" as const }] : gates === "accepted" ? [{ gate: "journeys-accepted" as const }] : [];
  const chain = await putDeliveryChain(product.id, "app", { artefact: "app", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: prdGates }] }, "app", SHA("0"));
  const step = { chain: chain as DeliveryChain, staging: { name: "stg", spec: { place: { rung: "staging" } } } as unknown as DeliveryTarget, next: "prd" };
  return { product: (await getProduct(product.id))!, pays, tips, step };
}

type Try = { step: string; error: string } | null;

/**
 * Write a round's attempts on stg as the replays' runner does, one at a
 * time, each journey's tries in turn (a failure at `step`, or null for a
 * pass), and read the round back as the tick judges it. A round written
 * already is read as it stands.
 */
async function roundOf(w: Awaited<ReturnType<typeof world>>, sha: string, round: number, plan: { journey: { id: string; ref: string }; tries: Try[] }[], endedAt?: string): Promise<Round[]> {
  const journeys = plan.map((p) => roundJourney(p.journey, sha));
  for (const { journey, tries } of plan) {
    for (const [i, t] of tries.entries()) {
      if (!(await claimRoundReplay(w.product.id, { journeyId: journey.id, repoName: "app", sha, place: "Acme's staging", target: "stg", round, attempt: i + 1 }))) continue;
      const running = (await roundRows("stg", [journey.id], [sha])).find((r) => r.state === "running")!;
      await endJourneyReplay(running.id, t ? { state: "failed", failedStep: t.step, error: t.error } : { state: "passed" });
    }
  }
  const rounds = judgeRounds(journeys, await roundRows("stg", plan.map((p) => p.journey.id), [sha])).filter((r) => r.round === round);
  return endedAt ? rounds.map((r) => ({ ...r, endedAt })) : rounds;
}

const roundJourney = (j: { id: string; ref: string }, sha: string) => ({ journeyId: j.id, ref: j.ref, repo: "app", sha });

/** A round on stg refused by `pays` failing twice at a step, `tips` passing on its second try where given. */
function refused(w: Awaited<ReturnType<typeof world>>, sha: string, round = 1, withTips = false): Promise<Round[]> {
  const fail = { step: "2. Pays", error: "expect(locator).toBeVisible() failed\nat pay.spec.ts:12" };
  return roundOf(w, sha, round, [
    { journey: w.pays, tries: [fail, fail] },
    ...(withTips ? [{ journey: w.tips, tries: [{ step: "1. Tips", error: "Timeout `30s` exceeded" }, null] }] : []),
  ]);
}

/** A round on stg in which `pays` passes, ended at `endedAt`. */
function passed(w: Awaited<ReturnType<typeof world>>, sha: string, round: number, endedAt = new Date(Date.now() + 1000).toISOString()): Promise<Round[]> {
  return roundOf(w, sha, round, [{ journey: w.pays, tries: [null] }], endedAt);
}

const fixesOf = async (productId: string) => (await listTodosForProduct(productId)).filter((t) => t.filerPart === "journey_recorder");
const positionOf = async (productId: string, id: string) => (await listTodosForProduct(productId)).find((t) => t.id === id)!.upkeepPosition!;

describe("a round's refusal keeps its staging step's one fix todo (AFK-7101)", () => {
  it("files a tier 1 fix todo where the next step reads journeys-replayed: upkeep, scored and first, saying production can't take the candidate", async () => {
    const w = await world("replayed");
    const other = await createTodo(w.product.id, "Something else in upkeep", BY_HUMAN);
    await setUpkeepPosition(BY_PLATFORM, other.id, "front");
    const ref = await settleRoundFix(w.product, w.step, { version: SHA("a") }, await refused(w, SHA("a")));
    const [fix] = await fixesOf(w.product.id);
    expect(fix.ref).toBe(ref);
    expect(fix.title).toBe("Fix “A guest pays” failing its round on stg");
    const todo = (await getTodo(fix.id))!;
    // The journey's ref is in the body, not leading the title (AFK-11295).
    expect(todo.body).toContain(`${w.pays.ref} failed twice`);
    expect(todo.body.split("\n")[0]).toBe(
      "**Tier 1 under the Balance standard, scored by afk's journey recorder:** a release that can't finish. The step after stg, prd, reads `journeys-replayed`, so production can't take a candidate a round on stg refuses.",
    );
    expect(todo.body).toContain(`\n${stagingFixLine("stg")}\n`);
    expect(todo.body).toMatch(
      new RegExp(`\\n- \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC: round 1 on stg refused \`aaaaaaaaaaaa\`, and production can't take it, since prd reads journeys-replayed\\. ${w.pays.ref} failed twice at step 2\\. Pays: expect\\(locator\\)\\.toBeVisible\\(\\) failed\\.$`),
    );
    expect(todo.acceptance).toBe(`1. A round on stg passes every journey.\nJourney: ${w.pays.ref}`);
    expect(todo.filerPart).toBe("journey_recorder");
    // Scored tier 1 by no session, first in upkeep, and upkeep rather than the journey's item.
    expect((await listUpkeepScores(w.product.id)).find((s) => s.todoId === fix.id)).toMatchObject({ tier: 1, likelihood: "certain", scoredBySessionId: null });
    expect(await positionOf(w.product.id, fix.id)).toBeLessThan(await positionOf(w.product.id, other.id));
    expect((await readOrders()).byProduct.get(w.product.id)!.rowOf.get(fix.id)).toBe(UPKEEP);

    // Read again, the same round adds nothing.
    expect(await settleRoundFix(w.product, w.step, { version: SHA("a") }, await refused(w, SHA("a")))).toBeNull();
    expect((await getTodo(fix.id))!.body).toBe(todo.body);
  });

  it("adds one dated line for each later refused round, naming every journey that failed with its step and error, and the journeys to its criteria", async () => {
    const w = await world("replayed");
    await settleRoundFix(w.product, w.step, { version: SHA("a") }, await refused(w, SHA("a")));
    await settleRoundFix(w.product, w.step, { version: SHA("b") }, await refused(w, SHA("b"), 2, true));
    const fixes = await fixesOf(w.product.id);
    expect(fixes).toHaveLength(1);
    const todo = (await getTodo(fixes[0].id))!;
    const lines = todo.body.split("\n").filter((l) => / UTC: round \d on stg refused/.test(l));
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain(`round 2 on stg refused \`bbbbbbbbbbbb\``);
    expect(lines[1]).toContain(`${w.pays.ref} failed twice at step 2. Pays: expect(locator).toBeVisible() failed; ${w.tips.ref} failed once at step 1. Tips: Timeout '30s' exceeded.`);
    expect(todo.acceptance).toBe(`1. A round on stg passes every journey.\nJourney: ${w.pays.ref}, ${w.tips.ref}`);
  });

  it("settles a round once when the tick and the attempt that ended it settle it at the same time", async () => {
    const w = await world("replayed");
    const rounds = await refused(w, SHA("a"));
    const refs = await Promise.all([1, 2].map(() => settleRoundFix(w.product, w.step, { version: SHA("a") }, rounds)));
    expect(refs.filter(Boolean)).toHaveLength(1);
    const open = (await fixesOf(w.product.id)).filter((t) => t.state === "open");
    expect(open).toHaveLength(1);
    expect((await getTodo(open[0].id))!.body.split("\n").filter((l) => / UTC: round 1 on stg refused/.test(l))).toHaveLength(1);
    // And a passing round closes it with one line.
    const pass = await passed(w, SHA("c"), 2);
    await Promise.all([1, 2].map(() => settleRoundFix(w.product, w.step, { version: SHA("c") }, pass)));
    const closed = (await getTodo(open[0].id))!;
    expect(closed).toMatchObject({ state: "closed", outcome: "done" });
    expect(closed.body.split("\n").filter((l) => / UTC: round 2 on stg passed/.test(l))).toHaveLength(1);
  });

  it("files a tier 3 fix todo, unscored, where the next step reads no journeys-replayed, saying the refusal holds only staging", async () => {
    const w = await world("none");
    await settleRoundFix(w.product, w.step, { version: SHA("a") }, await refused(w, SHA("a")));
    const [fix] = await fixesOf(w.product.id);
    const todo = (await getTodo(fix.id))!;
    expect(todo.body.split("\n")[0]).toBe(
      "**Tier 3 under the Balance standard:** a journey people use is broken on a build that may reach them. The step after stg, prd, doesn't check `journeys-replayed`, so a refusal holds only stg.",
    );
    expect(todo.body).toContain("and it holds only stg, since prd doesn't check journeys-replayed.");
    expect((await listUpkeepScores(w.product.id)).some((s) => s.todoId === fix.id)).toBe(false);
    expect((await readOrders()).byProduct.get(w.product.id)!.rowOf.get(fix.id)).toBe(UPKEEP);
  });

  it("closes the open fix todo as done once a round passes every journey, naming the candidate and the round", async () => {
    const w = await world("replayed");
    await settleRoundFix(w.product, w.step, { version: SHA("a") }, await refused(w, SHA("a")));
    const [fix] = await fixesOf(w.product.id);
    // A round that ended before the todo was filed closes nothing.
    expect(await settleRoundFix(w.product, w.step, { version: SHA("c") }, await passed(w, SHA("c"), 1, new Date(Date.now() - 60_000).toISOString()))).toBeNull();
    expect((await getTodo(fix.id))!.state).toBe("open");
    expect(await settleRoundFix(w.product, w.step, { version: SHA("c") }, await passed(w, SHA("c"), 3))).toBe(fix.ref);
    const closed = (await getTodo(fix.id))!;
    expect(closed).toMatchObject({ state: "closed", outcome: "done" });
    expect(closed.body).toMatch(/\n- \d{4}-\d\d-\d\d \d\d:\d\d UTC: round 3 on stg passed every journey against `cccccccccccc`, so this closes as done\.$/);
    // A refusal after it files afresh.
    await settleRoundFix(w.product, w.step, { version: SHA("d") }, await refused(w, SHA("d")));
    expect((await fixesOf(w.product.id)).filter((t) => t.state === "open")).toHaveLength(1);
  });

  it("takes a per-journey fix todo filed before it as the step's, reading its old lines as kept, and closes it on a passing round", async () => {
    const w = await world("replayed");
    const old = await createTodo(
      w.product.id,
      `${w.pays.ref} fails on staging: A guest pays`,
      { creator: "agent", part: "journey_recorder" },
      `Filed by afk's journey replays on staging (AFK-5510).\n\n- **Journey replay:** ${w.pays.ref}\n\n**Failures**\n- 2026-11-13 15:56 UTC: on stg at \`aaaaaaaaaaaa\`, round 1, step 1. Pays: it failed`,
    );
    await setTodoAcceptance(BY_PLATFORM, old.id, `1. The journey passes a round on staging.\nJourney: ${w.pays.ref}`);
    // Its own line already says round 1 against that candidate.
    expect(await settleRoundFix(w.product, w.step, { version: SHA("a") }, await refused(w, SHA("a")))).toBeNull();
    expect(await settleRoundFix(w.product, w.step, { version: SHA("b") }, await refused(w, SHA("b")))).toBe(old.ref);
    expect(await fixesOf(w.product.id)).toHaveLength(1);
    expect((await getTodo(old.id))!.body).toContain("round 1 on stg refused `bbbbbbbbbbbb`");
    expect((await readOrders()).byProduct.get(w.product.id)!.rowOf.get(old.id)).toBe(UPKEEP);
    await settleRoundFix(w.product, w.step, { version: SHA("c") }, await passed(w, SHA("c"), 1));
    expect((await getTodo(old.id))!).toMatchObject({ state: "closed", outcome: "done" });
  });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=a@b", "-c", "user.name=a", ...args], { cwd, encoding: "utf8" }).trim();

/**
 * The world's product with its repo `app` on afk's remote, main at a root
 * commit, and a step's fix todo filed by a refused round: `push` puts a
 * branch under the todo's namespace that main lacks, as a Do's pushed fix.
 */
async function withRemote() {
  const w = await world("replayed");
  await createProductRepo(w.product.id, "app");
  const work = mkdtempSync(path.join(tmpdir(), "afk-fix-hold-"));
  git(work, "init", "-q", "-b", "main");
  git(work, "commit", "-q", "--allow-empty", "-m", "root");
  const product = (await getProduct(w.product.id))!;
  const bare = bareRepoPath(product.slug, "app");
  await prepareBare(bare, work);
  git(bare, "fetch", "-q", work, "+refs/heads/main:refs/heads/main");
  await settleRoundFix(product, w.step, { version: SHA("a") }, await refused(w, SHA("a")));
  const [fix] = await fixesOf(product.id);
  const push = () => {
    git(work, "commit", "-q", "--allow-empty", "-m", "The fix");
    git(bare, "fetch", "-q", work, `+HEAD:refs/heads/s/${fix.ref}/fix`);
  };
  return { ...w, product, fix, push };
}

describe("a passing round leaves open a fix todo whose Do holds work off main (AFK-14238)", () => {
  it("keeps it open with the round's line where its card is on Activity and a branch under its namespace is off main", async () => {
    const w = await withRemote();
    await setTodoOnActivity(BY_PLATFORM, w.fix.id, true);
    w.push();
    expect(await settleRoundFix(w.product, w.step, { version: SHA("c") }, await passed(w, SHA("c"), 2))).toBe(w.fix.ref);
    const held = (await getTodo(w.fix.id))!;
    expect(held).toMatchObject({ state: "open", outcome: null });
    expect(held.body).toMatch(
      new RegExp(`\\n- \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC: round 2 on stg passed every journey against \`cccccccccccc\`, but s/${w.fix.ref}/fix is on afk's remote in app and main doesn't carry it, so this stays open for its Do to land the fix and close it\\.$`),
    );
    expect(held.body).not.toContain("so this closes as done");
  });

  it("closes it as done where its card is on Activity with nothing pushed", async () => {
    const w = await withRemote();
    await setTodoOnActivity(BY_PLATFORM, w.fix.id, true);
    await settleRoundFix(w.product, w.step, { version: SHA("c") }, await passed(w, SHA("c"), 2));
    expect((await getTodo(w.fix.id))!).toMatchObject({ state: "closed", outcome: "done" });
  });

  it("closes it as done where a branch is off main but nobody is on it, as after a Do is stopped", async () => {
    const w = await withRemote();
    w.push();
    await settleRoundFix(w.product, w.step, { version: SHA("c") }, await passed(w, SHA("c"), 2));
    const closed = (await getTodo(w.fix.id))!;
    expect(closed).toMatchObject({ state: "closed", outcome: "done" });
    expect(closed.body).toMatch(/UTC: round 2 on stg passed every journey against `cccccccccccc`, so this closes as done\.$/);
  });

  it("names a main it can't read, and a push afk's remote refused, as what holds it open", () => {
    const at = new Date("2026-12-16T03:00:00Z");
    expect(heldPassLine(at, { staging: "stg", sha: SHA("c"), round: 4, off: [{ repo: "app", unread: true }, { repo: "infra", refused: { ref: "main", at: "2026-12-16T02:00:00.000Z" } }] })).toBe(
      "- 2026-12-16 03:00 UTC: round 4 on stg passed every journey against `cccccccccccc`, but app's main can't be read, so whether the fix landed can't be told; afk's remote refused a push to main in infra at 2026-12-16T02:00:00.000Z, and nothing from this todo has landed there since, so this stays open for its Do to land the fix and close it.",
    );
  });
});

describe("a failed recording of main keeps its repo's one fix todo (AFK-7101)", () => {
  async function record(journeyId: string, ref: string, productId: string, how: "recorded" | "failed") {
    await markJourneysChanged(productId, "app", [{ ref, reason: "its test changed" }]);
    const [row] = await recordingsOf(journeyId, 1);
    await startRecording(row.id, SHA("e"));
    await endRecording(row.id, how === "recorded" ? { state: "recorded", file: null, durationMs: 1000, steps: [] } : { state: "failed", failedStep: null, error: "it failed" });
  }

  it("keeps one todo for the repo, naming each journey that failed and a dated line for each, at tier 1 where production reads journeys-accepted", async () => {
    const w = await world("accepted");
    const first = await keepRecordingFix(w.product, w.pays, { repo: "app", sha: SHA("a"), failedStep: "2. Pays", error: "it failed\nmore" });
    await record(w.tips.id, w.tips.ref, w.product.id, "failed");
    const second = await keepRecordingFix(w.product, w.tips, { repo: "app", sha: SHA("b"), failedStep: null, error: "no browser `here`" });
    const again = await keepRecordingFix(w.product, w.pays, { repo: "app", sha: SHA("c"), failedStep: null, error: "still failing" });
    expect(new Set([first, second, again]).size).toBe(1);
    const [fix] = await fixesOf(w.product.id);
    const todo = (await getTodo(fix.id))!;
    expect(fix.title).toBe("Fix “A guest pays” failing its recording on app's main");
    expect(todo.body.split("\n")[0]).toBe(
      "**Tier 1 under the Balance standard, scored by afk's journey recorder:** a release that can't finish. On production, prd reads `journeys-accepted`, so production can't take a build until a person accepts a new recording of each journey below.",
    );
    for (const line of [repoFixLine("app"), recordingFixLine(w.pays.ref), recordingFixLine(w.tips.ref)]) expect(todo.body.split("\n")).toContain(line);
    const dated = todo.body.split("\n").filter((l) => / UTC: /.test(l));
    expect(dated.map((l) => l.replace(/^- .{20}: /, ""))).toEqual([
      `${w.pays.ref} at \`aaaaaaaaaaaa\`, step 2. Pays: it failed`,
      `${w.tips.ref} at \`bbbbbbbbbbbb\`: no browser 'here'`,
      `${w.pays.ref} at \`cccccccccccc\`: still failing`,
    ]);
    expect(todo.acceptance).toBe(`1. Every journey named here records again.\nJourney: ${w.pays.ref}, ${w.tips.ref}`);
    expect((await listUpkeepScores(w.product.id)).find((s) => s.todoId === fix.id)).toMatchObject({ tier: 1 });
    expect((await readOrders()).byProduct.get(w.product.id)!.rowOf.get(fix.id)).toBe(UPKEEP);
  });

  it("is tier 3, unscored, where no production step reads journeys-accepted", async () => {
    const w = await world("replayed");
    await keepRecordingFix(w.product, w.pays, { repo: "app", sha: SHA("a"), failedStep: null, error: "it failed" });
    const [fix] = await fixesOf(w.product.id);
    expect((await getTodo(fix.id))!.body.split("\n")[0]).toBe(
      "**Tier 3 under the Balance standard:** a journey people use is broken on a build that may reach them. On production, prd doesn't check `journeys-accepted`, so this holds no release.",
    );
    expect((await listUpkeepScores(w.product.id)).some((s) => s.todoId === fix.id)).toBe(false);
  });

  it("closes as done once every journey it names has recorded again, and takes a journey's fix todo from before it as the repo's", async () => {
    const w = await world("none");
    await record(w.pays.id, w.pays.ref, w.product.id, "failed");
    const old = await createTodo(w.product.id, `${w.pays.ref}'s recording fails: A guest pays`, { creator: "agent", part: "journey_recorder" }, `Filed by afk's journey recorder.\n\n${recordingFixLine(w.pays.ref)}\n\n**Failures**\n- 2026-11-13 10:00 UTC: at \`aaaaaaaaaaaa\`: it failed`);
    await setTodoAcceptance(BY_PLATFORM, old.id, `1. The journey's recording passes.\nJourney: ${w.pays.ref}`);
    await record(w.tips.id, w.tips.ref, w.product.id, "failed");
    expect(await keepRecordingFix(w.product, w.tips, { repo: "app", sha: SHA("b"), failedStep: null, error: "it failed" })).toBe(old.ref);
    expect((await getTodo(old.id))!.acceptance).toBe(`1. The journey's recording passes.\nJourney: ${w.pays.ref}, ${w.tips.ref}`);
    // One journey recorded: still open, as the other's newest recording failed.
    await record(w.pays.id, w.pays.ref, w.product.id, "recorded");
    expect(await closeRecordingFix(w.product, w.pays.ref)).toBeNull();
    expect((await getTodo(old.id))!.state).toBe("open");
    await record(w.tips.id, w.tips.ref, w.product.id, "recorded");
    expect(await closeRecordingFix(w.product, w.tips.ref)).toBe(old.ref);
    const closed = (await getTodo(old.id))!;
    expect(closed).toMatchObject({ state: "closed", outcome: "done" });
    expect(closed.body).toMatch(new RegExp(`UTC: ${w.pays.ref}, ${w.tips.ref} have recorded again on main, so this closes as done\\.$`));
  });
});

describe("a failed recording of main whose cause is afk's own goes to afk's own list (AFK-5912)", () => {
  /** afk's own product on this store, by the slug the platform reads as afk's. */
  async function afkProduct() {
    const afk = (await createProduct(`afk ${Math.random().toString(36).slice(2)}`))!;
    vi.stubEnv("AFK_HISTORY_PLATFORM", afk.slug!);
    return afk;
  }
  afterEach(() => void vi.unstubAllEnvs());

  /** A recording of main of `journeyId` ended failed with `error`, its id. */
  async function failed(w: Awaited<ReturnType<typeof world>>, journey: { id: string; ref: string }, error: string): Promise<string> {
    await markJourneysChanged(w.product.id, "app", [{ ref: journey.ref, reason: "its test changed" }]);
    const [row] = await recordingsOf(journey.id, 1);
    await startRecording(row.id, SHA("e"));
    await endRecording(row.id, { state: "failed", failedStep: null, error });
    return row.id;
  }
  async function recorded(w: Awaited<ReturnType<typeof world>>, journey: { id: string; ref: string }) {
    await markJourneysChanged(w.product.id, "app", [{ ref: journey.ref, reason: "its test changed" }]);
    const [row] = await recordingsOf(journey.id, 1);
    await startRecording(row.id, SHA("f"));
    await endRecording(row.id, { state: "recorded", file: null, durationMs: 1000, steps: [] });
  }
  const recorderTodos = async (productId: string) => (await listTodosForProduct(productId)).filter((t) => t.filerPart === "journey_recorder");

  it("keeps the product's fix todo for its own test's failure, and files afk's faults on afk's list, one todo per cause, naming nothing of the product's", async () => {
    const afk = await afkProduct();
    const w = await world("accepted");
    // The product's own test: its fix todo, as before.
    const own = await keepMainFailure(w.product, w.pays, { recording: "r-own", repo: "app", sha: SHA("a"), failedStep: "2. Pays", error: "expect(locator).toBeVisible() failed" });
    expect(own.fault).toBeNull();
    expect((await recorderTodos(w.product.id)).map((t) => t.ref)).toEqual([own.ref]);
    // afk's exception, whose message carries the product's paths: afk's list, not the product's.
    const exdev = `afk's recorder failed: EXDEV: cross-device link not permitted, rename '/data/afk/lander/${w.product.slug}/.trees/record-1/out/clip.mp4' -> '/data/afk/clips/journeys/x/1.mp4'`;
    const thrown = await keepMainFailure(w.product, w.tips, { recording: "r-1", repo: "app", sha: SHA("b"), failedStep: null, error: exdev });
    expect(thrown.fault).toBe("exception");
    const again = await keepMainFailure(w.product, w.pays, { recording: "r-2", repo: "app", sha: SHA("c"), failedStep: null, error: exdev });
    expect(again.ref).toBe(thrown.ref);
    const lost = await keepMainFailure(w.product, w.pays, { recording: "r-3", repo: "app", sha: SHA("c"), failedStep: null, error: "its recording didn't come back from where it ran (it interrupted): lost to the line\n[afk] app's pod" });
    const clone = await keepMainFailure(w.product, w.pays, { recording: "r-4", repo: "app", sha: SHA("c"), failedStep: null, error: "afk couldn't clone app to record it" });
    const kit = await keepMainFailure(w.product, w.pays, { recording: "r-5", repo: "app", sha: SHA("c"), failedStep: null, error: "its recording didn't come back from where it ran (it failed):\n[afk] setup:\nError: Cannot find module '/afk-kit/preload.cjs'" });
    expect([lost.fault, clone.fault, kit.fault]).toEqual(["lost", "clone", "kit"]);
    expect(new Set([thrown.ref, lost.ref, clone.ref, kit.ref]).size).toBe(4);
    // The product's list holds only its own failure, its fix todo no line of afk's.
    expect((await recorderTodos(w.product.id)).map((t) => t.ref)).toEqual([own.ref]);
    expect((await getTodo((await recorderTodos(w.product.id))[0].id))!.body.split("\n").filter((l) => / UTC: /.test(l))).toHaveLength(1);

    const mine = await recorderTodos(afk.id);
    expect(mine.map((t) => t.ref).sort()).toEqual([thrown.ref, lost.ref, clone.ref, kit.ref].sort());
    const exception = (await getTodo(mine.find((t) => t.ref === thrown.ref)!.id))!;
    expect(exception.title).toBe("Fix afk's journey recorder failing recordings of main: afk's recorder threw");
    expect(exception.body.split("\n")[0]).toBe(
      "**Tier 1 under the Balance standard, scored by afk's journey recorder:** a release that can't finish: a production step reads `journeys-accepted` for a journey this cause left with no recording to accept.",
    );
    expect(exception.body.split("\n")).toContain(faultLine("exception"));
    expect(exception.body.split("\n").filter((l) => / UTC: /.test(l)).map((l) => l.replace(/^- .{20}: /, ""))).toEqual([
      "recording `r-1` of another product: EXDEV: cross-device link not permitted, rename … -> …",
      "recording `r-2` of another product: EXDEV: cross-device link not permitted, rename … -> …",
    ]);
    const lostBody = (await getTodo(mine.find((t) => t.ref === lost.ref)!.id))!.body;
    expect(lostBody).toMatch(/UTC: recording `r-3` of another product: it ended interrupted with no recording$/);
    // Nothing of the product's: no name, slug, repo, journey, target or output.
    for (const t of mine) {
      const todo = (await getTodo(t.id))!;
      const text = `${todo.title}\n${todo.body}\n${todo.acceptance}`;
      for (const said of [w.product.name, w.product.slug!, w.pays.ref, w.tips.ref, "A guest", "prd", "stg", "app", "[afk]", "/data"]) expect(text).not.toContain(said);
    }
    expect((await listUpkeepScores(afk.id)).find((s) => s.todoId === exception.id)).toMatchObject({ tier: 1 });
  });

  it("names the journey on afk's own list where the recorded product is afk, and files nowhere where this installation has no afk product", async () => {
    const w = await world("none");
    vi.stubEnv("AFK_HISTORY_PLATFORM", w.product.slug!);
    const own = await keepMainFailure(w.product, w.pays, { recording: "r-9", repo: "app", sha: SHA("a"), failedStep: null, error: "afk couldn't clone app to record it" });
    const todo = (await getTodo((await recorderTodos(w.product.id)).find((t) => t.ref === own.ref)!.id))!;
    expect(todo.body).toMatch(new RegExp(`UTC: ${w.pays.ref} at \`aaaaaaaaaaaa\`, recording \`r-9\`: afk couldn't clone app to record it$`));
    expect(todo.body.split("\n")[0]).toBe("**Tier 3 under the Balance standard:** a journey this cause left unrecorded holds no release.");

    vi.stubEnv("AFK_HISTORY_PLATFORM", `none-${Math.random().toString(36).slice(2)}`);
    const other = await world("none");
    expect(await keepMainFailure(other.product, other.pays, { recording: "r-10", repo: "app", sha: SHA("a"), failedStep: null, error: "afk's recorder failed: boom" })).toEqual({ ref: null, fault: "exception" });
    expect(await recorderTodos(other.product.id)).toEqual([]);
  });

  it("marks a product's fix todo kept for afk's faults before them once, then closes it: as done where its journeys recorded again, else won't do", async () => {
    await afkProduct();
    const w = await world("none");
    // As the recorder kept them before AFK-5912: kit, EXDEV and a run lost, all on the product's list.
    const kitError = "its recording didn't come back from where it ran (it failed):\n[afk] setup:\nError: Cannot find module '/afk-kit/preload.cjs'";
    const exdev = "afk's recorder failed: EXDEV: cross-device link not permitted, rename 'a' -> 'b'";
    await failed(w, w.pays, kitError);
    const ref = await keepRecordingFix(w.product, w.pays, { repo: "app", sha: SHA("e"), failedStep: null, error: kitError });
    await failed(w, w.pays, exdev);
    await keepRecordingFix(w.product, w.pays, { repo: "app", sha: SHA("e"), failedStep: null, error: exdev });
    await recorded(w, w.pays);
    // A second product's, whose journey never recorded again, and a third's, mixed with its own test's failure.
    const lone = await world("none");
    const lostError = "its recording didn't come back from where it ran (it error): the candidate's tree did not reach the pod";
    await failed(lone, lone.pays, lostError);
    const loneRef = await keepRecordingFix(lone.product, lone.pays, { repo: "app", sha: SHA("e"), failedStep: null, error: lostError });
    const mixed = await world("none");
    await failed(mixed, mixed.pays, "expect(locator).toBeVisible() failed");
    const mixedRef = await keepRecordingFix(mixed.product, mixed.pays, { repo: "app", sha: SHA("e"), failedStep: null, error: "expect(locator).toBeVisible() failed" });
    await failed(mixed, mixed.pays, exdev);
    await keepRecordingFix(mixed.product, mixed.pays, { repo: "app", sha: SHA("e"), failedStep: null, error: exdev });

    const at = new Date("2026-11-18T09:30:00Z");
    const marked = await markAfkFaults(at);
    expect(marked).toEqual(expect.arrayContaining([ref, loneRef, mixedRef]));
    const byRef = async (productId: string, r: string) => (await getTodo((await recorderTodos(productId)).find((t) => t.ref === r)!.id))!;
    const done = await byRef(w.product.id, ref);
    expect(done).toMatchObject({ state: "closed", outcome: "done" });
    const line = done.body.split("\n").find((l) => l.includes(AFK_FAULTS_MARK))!;
    expect(line).toMatch(
      /^- 2026-11-18 09:30 UTC: afk's journey recorder: the failures at \d{4}-\d\d-\d\d \d\d:\d\d and \d{4}-\d\d-\d\d \d\d:\d\d UTC were in afk's own steps, not this product's: the kit's preload ran in setup, where the kit isn't mounted, mended in afk d9ce410 \(AFK-5330\); the clip moved across disks with a rename, mended in afk be404f2 \(AFK-5905\)\. None of this todo's failures is this product's work to fix\.$/,
    );
    // Its close follows the line.
    expect(done.body.indexOf(line)).toBeLessThan(done.body.indexOf(`${w.pays.ref} has recorded again on main`));
    const wont = await byRef(lone.product.id, loneRef);
    expect(wont).toMatchObject({ state: "closed", outcome: "wont_do" });
    expect(wont.body).toMatch(/UTC were in afk's own steps, not this product's: the run was lost where it ran, by afk's line or its cell, which afk's own list keeps since AFK-5912\. None of this todo's failures is this product's work to fix\.$/);
    const kept = await byRef(mixed.product.id, mixedRef);
    expect(kept.state).toBe("open");
    expect(kept.body).toMatch(/UTC were in afk's own steps, not this product's: the clip moved across disks with a rename, mended in afk be404f2 \(AFK-5905\)\. The other failures above are this product's own\.$/);
    // Written once.
    expect(await markAfkFaults(at)).toEqual([]);
    expect((await byRef(mixed.product.id, mixedRef)).body).toBe(kept.body);
  });

  it("leaves a product's fix todo alone where afk's fault came after it, kept on afk's own list", async () => {
    const afk = await afkProduct();
    const w = await world("none");
    const own = "expect(locator).toBeVisible() failed";
    await failed(w, w.pays, own);
    const ownRef = await keepRecordingFix(w.product, w.pays, { repo: "app", sha: SHA("e"), failedStep: null, error: own });
    const exdev = "afk's recorder failed: EXDEV: cross-device link not permitted, rename 'a' -> 'b'";
    const recording = await failed(w, w.pays, exdev);
    const kept = await keepMainFailure(w.product, w.pays, { recording, repo: "app", sha: SHA("e"), failedStep: null, error: exdev });
    expect((await recorderTodos(afk.id)).map((t) => t.ref)).toContain(kept.ref);

    const before = (await getTodo((await recorderTodos(w.product.id)).find((t) => t.ref === ownRef)!.id))!;
    expect(await markAfkFaults(new Date("2026-11-18T09:30:00Z"))).not.toContain(ownRef);
    const after = (await getTodo(before.id))!;
    expect(after).toMatchObject({ state: "open", body: before.body });
  });

  it("marks and closes a fix todo kept in the lines before AFK-7101, which name no journey", async () => {
    await afkProduct();
    const w = await world("none");
    const kitError = "its recording didn't come back from where it ran (it failed):\n[afk] setup:\nError: Cannot find module '/afk-kit/preload.cjs'";
    const exdev = "afk's recorder failed: EXDEV: cross-device link not permitted, rename '/data/x/clip.mp4' -> '/data/clips/y.mp4'";
    const lost = "its recording didn't come back from where it ran (it interrupted): lost to the line: its cell's agent was restarting";
    for (const e of [kitError, exdev, lost]) await failed(w, w.pays, e);
    // As recordFailure wrote them at be404f2: no journey ref, and a step or "before its first step" where it had one.
    const minute = (iso: string) => new Date(iso).toISOString().slice(0, 16).replace("T", " ");
    const ended = (await recordingsOf(w.pays.id, 10)).filter((r) => r.state === "failed").reverse();
    const lines = ended.map((r, i) => `- ${minute(r.endedAt!)} UTC: at \`eeeeeeeeeeee\`${i === 0 ? ", before its first step" : ""}: ${r.error!.split("\n")[0]}`);
    const body = [`Filed by afk's journey recorder (AFK-1861): the slow run of ${w.pays.ref} failed.`, "", recordingFixLine(w.pays.ref), "", "**Failures**", ...lines].join("\n");
    const fix = await createTodo(w.product.id, `${w.pays.ref}'s recording fails: A guest pays`, { creator: "agent", part: "journey_recorder" }, body);

    expect(await markAfkFaults(new Date("2026-11-18T09:30:00Z"))).toContain(fix.ref);
    const after = (await getTodo(fix.id))!;
    expect(after).toMatchObject({ state: "closed", outcome: "wont_do" });
    expect(after.body).toMatch(
      /the kit's preload ran in setup, where the kit isn't mounted, mended in afk d9ce410 \(AFK-5330\); the clip moved across disks with a rename, mended in afk be404f2 \(AFK-5905\); the run was lost where it ran, by afk's line or its cell, which afk's own list keeps since AFK-5912\. None of this todo's failures is this product's work to fix\.$/,
    );
  });

  it("matches a fix todo's line to its failure behind more than 200 newer recordings of the journey (AFK-8983)", async () => {
    await afkProduct();
    const w = await world("none");
    const lostError = "its recording didn't come back from where it ran (it error): the candidate's tree did not reach the pod";
    const failure = await failed(w, w.pays, lostError);
    const ref = await keepRecordingFix(w.product, w.pays, { repo: "app", sha: SHA("e"), failedStep: null, error: lostError });
    // 201 recordings of the journey ended after it, so the failure is the oldest, past the newest 200.
    const { connection } = await import("./store/bound/connection");
    const insert = connection.db.prepare("INSERT INTO journey_recordings (id, journey_id, repo_name, state, sha, changed_at, ended_at) VALUES (?, ?, ?, 'recorded', ?, ?, ?)");
    const from = Date.parse((await recordingsOf(w.pays.id, 10)).find((r) => r.id === failure)!.endedAt!);
    for (let i = 1; i <= 201; i++) {
      const at = new Date(from + i * 1000).toISOString();
      await insert.run(`${failure}-after-${i}`, w.pays.id, "app", SHA("f"), at, at);
    }
    expect((await recordingsOf(w.pays.id, 200)).map((r) => r.id)).not.toContain(failure);

    expect(await markAfkFaults(new Date("2026-11-18T09:30:00Z"))).toContain(ref);
    const after = (await getTodo((await recorderTodos(w.product.id)).find((t) => t.ref === ref)!.id))!;
    expect(after).toMatchObject({ state: "closed", outcome: "done" });
    expect(after.body).toMatch(/UTC were in afk's own steps, not this product's: the run was lost where it ran, by afk's line or its cell, which afk's own list keeps since AFK-5912\. None of this todo's failures is this product's work to fix\./);
  });
});
