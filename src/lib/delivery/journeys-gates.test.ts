import { BY_PLATFORM } from "../domain/todos";
import { utcWords } from "../moment-words";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { EvidenceItem } from "../domain/declared-tools";
import type { DeliveryChainSpec } from "../domain/delivery-chains";
import type { DeliveryTarget, TerraformTargetSpec } from "../domain/releases";

/**
 * Production's journey gates (AFK-1867) on real git and a scratch store:
 * nothing to judge holds, a journey waits on a person's acceptance of its
 * newest recording and on a replay against the version, a change after the
 * acceptance needs a new one, a pinned repo's journeys are read at its pin,
 * and a chain step judges both.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-journey-gates-"));
  process.env.AFK_HOME = home;
  return { home };
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("../store/bound/chains")), ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/journey-answers")), ...(await import("../store/bound/journey-recordings")), ...(await import("../store/bound/journey-replays")), ...(await import("../store/bound/journey-runs")), ...(await import("../store/bound/journeys")), ...(await import("../store/bound/people")), ...(await import("../store/bound/products")), ...(await import("../store/bound/todo-writes")) };
const { bareRepoPath, prepareBare } = await import("../git-remote");
const { changesBetween, journeyGateReads, journeyGatesEvidence, journeyHold } = await import("./journeys-gates");
const { judgeChain } = await import("./chain");
const { evaluationAsks, replaysAsked } = await import("./evaluation-asks");
const { evidenceGates } = await import("../releases-gates");
const { readJourneys } = await import("../journeys-read");
const { forgetKept, keptSettled } = await import("../releases-kept");
const { BY_HUMAN } = await import("../domain/todos");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/**
 * Commits `files` on main and returns the new tip, read from main's ref file rather than asked of git: each spawn
 * stalls several-fold in a loaded check pod (AFK-7541), so a commit costs two.
 */
function commit(cwd: string, files: Record<string, string>, message: string): string {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    writeFileSync(path.join(cwd, file), text);
  }
  git(cwd, "add", ...Object.keys(files));
  git(cwd, ...AUTHOR, "commit", "-qm", message);
  return readFileSync(path.join(cwd, ".git", "refs", "heads", "main"), "utf8").trim();
}

const entry = (ref: string, name: string) =>
  `  ${ref}:\n    test:\n      file: e2e/pay.spec.ts\n      name: ${name}\n    fast: e2e\n    slow: npx playwright test e2e/pay.spec.ts\n    surfaces:\n      - kind: browser\n        name: Desk\n`;

const token = path.join(sandbox.home, "tfc-token");
writeFileSync(token, "a-tfc-token-for-the-stub");

/** A product whose repo `app` declares one journey, A guest pays, still being built. */
async function world() {
  const p = await db.createProduct(`gates ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "app");
  mkdirSync(repo.localPath, { recursive: true });
  git(repo.localPath, "init", "-q", "-b", "main");
  const product = (await db.getProduct(p.id))!;
  const bare = bareRepoPath(product.slug, "app");
  const pays = await db.addJourney({ productId: product.id, title: "A guest pays", roles: ["Guest"], why: "Money." });
  let main = commit(repo.localPath, { "e2e/pay.spec.ts": "test('a guest pays')\n", ".afk/journeys.yaml": `journeys:\n${entry(pays.ref, "a guest pays")}` }, "Declare the journey and its test");
  await prepareBare(bare, repo.localPath);
  const land = (file: string, text: string, message: string) => {
    main = commit(repo.localPath, { [file]: text }, message);
    git(bare, "fetch", "-q", repo.localPath, "+main:main");
    return main;
  };
  /** Main's head in afk's copy, as `land` left it: a fork less on every read of it (AFK-6880). */
  const head = () => main;
  const spec: TerraformTargetSpec = { kind: "terraform", api: "stub://tfc", organization: "acme", workspace: `prd-${product.slug}`, repo: "app", directory: "aws", credential: token, config: null, health: null };
  await db.putDeliveryTarget(product.id, "prd", spec);
  const target = (await db.listDeliveryTargets(product.id)).find((t) => t.name === "prd")!;
  const judge = (version = head(), names = { accepted: true, replayed: true }) => journeyGatesEvidence({ product, target, repo: "app", git: bare, version }, names);
  /** A recording of the journey, run to its end at `sha`. */
  const record = async (sha: string) => {
    await db.markJourneysChanged(product.id, "app", [{ ref: pays.ref, reason: "it became complete" }]);
    const [waiting] = (await db.recordingsOf(pays.id)).filter((r) => r.state === "waiting");
    await db.startRecording(waiting.id, sha);
    await db.endRecording(waiting.id, { state: "recorded", file: `${waiting.id}.mp4`, durationMs: 30_000, steps: [{ title: "Opens the bill", offsetMs: 0 }] });
    return waiting.id;
  };
  const personId = (await db.signInPerson({ issuer: "test", subject: Math.random().toString(36).slice(2), name: "Pat" })).id;
  return { product, repo, bare, pays, land, head, judge, record, personId, target };
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

const line = (items: EvidenceItem[], key: string) => items.find((e) => e.key === key)!;

/**
 * The bound of every case here, each of which forks git (AFK-6880, AFK-7541). The lander's check pods stall spawns at
 * times: AFK-6880's sighting ran the file at about 6 times its median, and AFK-7541's was a run whose pod was throttled
 * a fifth of the time, with seven cases in four other git-heavy files timing out. With a `git` first on PATH that
 * sleeps 0.15 s, the Journeys case timed out at 15 s on main; with `head()` and the world forking less, it and "reads a
 * target whose images run the pin's commit" took 15.1 to 15.6 s and 10.4 to 10.7 s. At 0.5 s a spawn, five more cases
 * took 12.4 to 19.2 s, and at 1.6 s the first case took 10 s, where it timed out with the world's old ten spawns.
 */
const SPAWN_HEAVY_BOUND = 25_000;

describe("production's journey gates", { timeout: SPAWN_HEAVY_BOUND }, () => {
  it("holds both with no complete journey yet", async () => {
    const w = await world();
    const items = await w.judge();
    expect(items.map((e) => [e.key, e.label, e.met])).toEqual([
      ["journeys-accepted", "journeys accepted: no complete journey yet", false],
      ["journeys-replayed", "journeys replayed: no complete journey yet", false],
    ]);
    expect(evidenceGates(items).map((g) => [g.label, g.mark])).toEqual([
      ["journeys accepted: no complete journey yet", "not-yet"],
      ["journeys replayed: no complete journey yet", "not-yet"],
    ]);
  });

  it("holds a complete journey nobody has accepted, and one with no replay, then opens on a person's acceptance and a passing replay", async () => {
    const w = await world();
    await db.completeJourneys(w.product.id, [w.pays.ref]);
    const version = w.head();

    expect(line(await w.judge(), "journeys-accepted").label).toContain(`${w.pays.ref} has no recording at or before ${version.slice(0, 7)} for a person to accept`);
    expect(line(await w.judge(), "journeys-replayed")).toMatchObject({ label: `journeys replayed: no replay yet of the complete journey against ${version.slice(0, 7)}`, met: false });

    const recording = await w.record(version);
    expect(line(await w.judge(), "journeys-accepted")).toMatchObject({ met: false, label: `journeys accepted: 1 of 1 complete journey not accepted: ${w.pays.ref}'s recording at ${version.slice(0, 7)} waits for a person's acceptance` });
    expect(evidenceGates([line(await w.judge(), "journeys-accepted")])[0].label).toBe("journeys accepted: 1 waiting");

    // An acceptance against another version than the recording's counts for nothing.
    await db.acceptJourneyRecording({ journeyId: w.pays.id, version: "0".repeat(40), recording: recording, personId: w.personId });
    expect(line(await w.judge(), "journeys-accepted").met).toBe(false);
  });

  it("opens only on an acceptance of the exact recording and version, and a replay against that version that passed", async () => {
    const w = await world();
    await db.completeJourneys(w.product.id, [w.pays.ref]);
    const version = w.head();
    const recording = await w.record(version);
    await db.acceptJourneyRecording({ journeyId: w.pays.id, version, recording, personId: w.personId });
    expect(line(await w.judge(), "journeys-accepted")).toMatchObject({ met: true, label: "journeys accepted: the complete journey is accepted, with nothing changed since" });

    // A replay against another version is no replay of this one.
    const elsewhere = await db.startJourneyReplay({ journeyId: w.pays.id, repoName: "app", sha: "f".repeat(40), place: "stg" });
    await db.endJourneyReplay(elsewhere.id, { state: "passed" });
    expect(line(await w.judge(), "journeys-replayed").met).toBe(false);

    const replay = await db.startJourneyReplay({ journeyId: w.pays.id, repoName: "app", sha: version, place: "stg" });
    const running = line(await w.judge(), "journeys-replayed");
    expect(running).toMatchObject({ met: false, label: `journeys replayed: 1 journey replaying against ${version.slice(0, 7)}` });
    expect(evidenceGates([running])[0]).toMatchObject({ label: "journeys replayed: replaying", mark: "under-way" });

    await db.endJourneyReplay(replay.id, { state: "failed", failedStep: "2. Pays by card", error: "the card reader answered late\nat line 4" });
    const failed = line(await w.judge(), "journeys-replayed");
    expect(failed).toMatchObject({ met: false, label: `journeys replayed: ${w.pays.ref} failed on stg at step 2. Pays by card: the card reader answered late` });
    expect(evidenceGates([failed])[0]).toMatchObject({ label: `journeys replayed: ${w.pays.ref} failed on stg at step 2`, mark: "not-yet" });
    // Its row on Journeys, and its page, say where it failed.
    const { readJourneys, readJourneyPage } = await import("../journeys-read");
    expect((await readJourneys(w.product.id))!.journeys[0].replayFailed).toEqual({ place: "stg", step: 2 });
    expect((await readJourneyPage(w.product.id, w.pays.ref))!.replays.map((r) => [r.place, r.state, r.failedStep])).toEqual([
      ["stg", "failed", "2. Pays by card"],
      ["stg", "passed", null],
    ]);

    const again = await db.startJourneyReplay({ journeyId: w.pays.id, repoName: "app", sha: version, place: "stg" });
    await db.endJourneyReplay(again.id, { state: "passed" });
    const passed = line(await w.judge(), "journeys-replayed");
    expect(passed).toMatchObject({ met: true, label: `journeys replayed: the complete journey passed against ${version.slice(0, 7)}` });
    expect(evidenceGates([passed])[0]).toMatchObject({ label: "journeys replayed: passed", mark: "met" });
  });

  it("holds a replay its cell lost once as under way, saying when it runs again, and fails one lost twice with both reasons (AFK-6522)", async () => {
    const w = await world();
    await db.completeJourneys(w.product.id, [w.pays.ref]);
    const version = w.head();
    const first = await db.startJourneyReplay({ journeyId: w.pays.id, repoName: "app", sha: version, place: "a copy" });
    await db.endJourneyReplay(first.id, { state: "failed", failedStep: null, error: "its replay didn't come back from its cell (it error):\npulling the image timed out", lost: true });
    const [row] = await db.replaysAt([w.pays.id], [version]);
    expect(row).toMatchObject({ lost: true, tries: 1, earlierError: null });
    const at = utcWords(Date.parse(row.endedAt!) + 5 * 60_000);
    const once = line(await w.judge(), "journeys-replayed");
    expect(once).toMatchObject({ met: false, label: `journeys replayed: ${w.pays.ref}'s replay on a copy was lost, and runs again at ${at}: its replay didn't come back from its cell (it error):` });
    expect(once.untilReevaluated).toBeUndefined();
    expect(evidenceGates([once])[0]).toMatchObject({ label: `journeys replayed: lost once, runs again at ${at}`, mark: "under-way" });

    const second = await db.startJourneyReplay({ journeyId: w.pays.id, repoName: "app", sha: version, place: "a copy" });
    await db.endJourneyReplay(second.id, { state: "failed", failedStep: null, error: "its test a guest pays never ran (it failed):\nno node", lost: true });
    expect((await db.replaysAt([w.pays.id], [version]))[0]).toMatchObject({ id: second.id, tries: 2, earlierError: expect.stringContaining("pulling the image") });
    const twice = line(await w.judge(), "journeys-replayed");
    expect(twice).toMatchObject({
      met: false,
      untilReevaluated: true,
      label: `journeys replayed: ${w.pays.ref} failed on a copy, lost twice: 1. its replay didn't come back from its cell (it error):; 2. its test a guest pays never ran (it failed):`,
    });
    expect(evidenceGates([twice])[0]).toMatchObject({ label: `journeys replayed: ${w.pays.ref} failed on a copy, lost twice`, mark: "not-yet" });
  });

  it("holds a replay that passed with a step waiting: doesn't name over the Q2 target it read, naming the slowest, and lists every step's time (AFK-4637)", async () => {
    const w = await world();
    await db.completeJourneys(w.product.id, [w.pays.ref]);
    const version = w.head();
    const steps = [
      { title: "Opens the bill", ms: 600, waiting: false },
      { title: "Pays by card", ms: 3400, waiting: false },
      { title: "Prints the receipt", ms: 2100, waiting: false },
      { title: "The card reader answers", ms: 9000, waiting: true },
    ];
    const slow = await db.startJourneyReplay({ journeyId: w.pays.id, repoName: "app", sha: version, place: "stg" });
    await db.endJourneyReplay(slow.id, { state: "passed", steps, targetMs: 2000 });
    const held = line(await w.judge(), "journeys-replayed");
    expect(held).toMatchObject({
      met: false,
      overridable: true,
      untilReevaluated: true,
      label: `journeys replayed: ${w.pays.ref}'s step 2. Pays by card took 3.4 s on stg against ${version.slice(0, 7)}, over the 2 s Q2 target, and 1 more step`,
      detail: [
        `${w.pays.ref}'s step 2. Pays by card took 3.4 s on stg against ${version.slice(0, 7)}, over the 2 s Q2 target, and 1 more step`,
        "  2. Pays by card: 3.4 s, over the 2 s target",
        "  3. Prints the receipt: 2.1 s, over the 2 s target",
        "  1. Opens the bill: 0.6 s of 2 s",
        "  4. The card reader answers: 9 s, waits on work, so not judged",
      ],
    });
    // Releases' grid line: the journey, the step, its time and the target.
    expect(evidenceGates([held])[0]).toMatchObject({ label: `journeys replayed: ${w.pays.ref} step 2 took 3.4 s, over 2 s`, mark: "not-yet", overridable: true });
    // Its page lists the newest replay's steps the same way.
    const { readJourneyPage } = await import("../journeys-read");
    expect((await readJourneyPage(w.product.id, w.pays.ref))!.replays[0].steps).toEqual([
      { step: "2. Pays by card", time: "3.4 s, over the 2 s target", over: true },
      { step: "3. Prints the receipt", time: "2.1 s, over the 2 s target", over: true },
      { step: "1. Opens the bill", time: "0.6 s of 2 s", over: false },
      { step: "4. The card reader answers", time: "9 s, waits on work, so not judged", over: false },
    ]);

    // Within the target, or with no target signed, it passes, the steps listed in the order they ran.
    const again = await db.startJourneyReplay({ journeyId: w.pays.id, repoName: "app", sha: version, place: "stg" });
    await db.endJourneyReplay(again.id, { state: "passed", steps, targetMs: 4000 });
    const passed = line(await w.judge(), "journeys-replayed");
    expect(passed).toMatchObject({ met: true });
    expect(passed.detail?.slice(1)).toEqual([
      "  1. Opens the bill: 0.6 s of 4 s",
      "  2. Pays by card: 3.4 s of 4 s",
      "  3. Prints the receipt: 2.1 s of 4 s",
      "  4. The card reader answers: 9 s, waits on work, so not judged",
    ]);
    const unsigned = await db.startJourneyReplay({ journeyId: w.pays.id, repoName: "app", sha: version, place: "stg" });
    await db.endJourneyReplay(unsigned.id, { state: "passed", steps, targetMs: null });
    const unjudged = line(await w.judge(), "journeys-replayed");
    expect(unjudged.met).toBe(true);
    expect(unjudged.detail?.[2]).toBe("  2. Pays by card: 3.4 s, not judged: no Q2 target signed");

    // Just over the target, in ms, so neither line reads the target itself (UX standard's threshold rule).
    const close = await db.startJourneyReplay({ journeyId: w.pays.id, repoName: "app", sha: version, place: "stg" });
    await db.endJourneyReplay(close.id, { state: "passed", steps: [{ title: "Pays by card", ms: 2049, waiting: false }], targetMs: 2000 });
    const just = line(await w.judge(), "journeys-replayed");
    expect(just.label).toBe(`journeys replayed: ${w.pays.ref}'s step 1. Pays by card took 2,049 ms on stg against ${version.slice(0, 7)}, over the 2 s Q2 target`);
    expect(evidenceGates([just])[0].label).toBe(`journeys replayed: ${w.pays.ref} step 1 took 2,049 ms, over 2 s`);
  });

  it("needs a new acceptance once the journey's test, its entry or a todo naming it changes after the accepted recording", async () => {
    const w = await world();
    await db.completeJourneys(w.product.id, [w.pays.ref]);
    const accepted = w.head();
    const recording = await w.record(accepted);
    await db.acceptJourneyRecording({ journeyId: w.pays.id, version: accepted, recording, personId: w.personId });

    // A commit that touches neither keeps it accepted.
    const elsewhere = w.land("src/a.ts", "export {};\n", "Not the journey's");
    expect(line(await w.judge(elsewhere), "journeys-accepted")).toMatchObject({ met: true });
    expect(line(await w.judge(elsewhere), "journeys-accepted").detail).toEqual([`${w.pays.ref} accepted by Pat at ${accepted.slice(0, 7)}, unchanged since`]);

    const test = w.land("e2e/pay.spec.ts", "test('a guest pays')\n// by card\n", "Pay by card");
    expect(line(await w.judge(test), "journeys-accepted")).toMatchObject({ met: false });
    expect(line(await w.judge(test), "journeys-accepted").label).toContain(`${w.pays.ref} changed after it was accepted at ${accepted.slice(0, 7)}: its test changed (e2e/pay.spec.ts), so it needs a new acceptance`);

    // A recording of the version, accepted, opens it again; then its entry changes.
    const again = await w.record(test);
    await db.acceptJourneyRecording({ journeyId: w.pays.id, version: test, recording: again, personId: w.personId });
    expect(line(await w.judge(test), "journeys-accepted").met).toBe(true);
    const yaml = w.land(".afk/journeys.yaml", `journeys:\n${entry(w.pays.ref, "a guest pays").replace("npx playwright test", "npx playwright test --headed")}`, "Run it headed");
    expect(line(await w.judge(yaml), "journeys-accepted").label).toContain(`its entry in .afk/journeys.yaml changed`);

    // A landed todo whose Journey: line names it changes it too, read from its commit's Afk-Todo trailer.
    const third = await w.record(yaml);
    await db.acceptJourneyRecording({ journeyId: w.pays.id, version: yaml, recording: third, personId: w.personId });
    const todo = await db.createTodo(w.product.id, "Tips at the till", BY_HUMAN);
    await db.setTodoAcceptance(BY_PLATFORM, todo.id, `1. A guest tips.\nJourney: ${w.pays.ref}`);
    const named = w.land("src/tips.ts", "export {};\n", `Tips (${todo.ref})\n\nAfk-Todo: ${todo.ref}`);
    expect(line(await w.judge(named), "journeys-accepted").label).toContain(`${todo.ref} landed`);
  });

  it("says where a new recording stands while there is nothing to accept: waiting and what holds it, recording, failed with its fix todo (AFK-5906)", async () => {
    const w = await world();
    await db.completeJourneys(w.product.id, [w.pays.ref]);
    const accepted = w.head();
    const recording = await w.record(accepted);
    await db.acceptJourneyRecording({ journeyId: w.pays.id, version: accepted, recording, personId: w.personId });
    const changed = w.land("e2e/pay.spec.ts", "test('a guest pays')\n// by card\n", "Pay by card");
    const needs = `${w.pays.ref} changed after it was accepted at ${accepted.slice(0, 7)}: its test changed (e2e/pay.spec.ts), so it needs a new acceptance`;
    const accepts = async () => line(await w.judge(changed, { accepted: true, replayed: false }), "journeys-accepted");
    const reads = async () => JSON.stringify(await journeyGateReads(w.product.id));
    expect((await accepts()).detail).toEqual([needs]);

    // 2. Waiting: its turn, then held by a todo naming it on Activity with work off main.
    await db.markJourneysChanged(w.product.id, "app", [{ ref: w.pays.ref, reason: "its test changed (e2e/pay.spec.ts)" }]);
    const turn = `${needs}; its new recording waits its turn to be recorded, so there is nothing to accept yet`;
    expect((await accepts()).detail).toEqual([turn]);
    const naming = await db.createTodo(w.product.id, "Tips at the till", BY_HUMAN);
    await db.setTodoAcceptance(BY_PLATFORM, naming.id, `1. A guest tips.\nJourney: ${w.pays.ref}`);
    // On Activity, parked with nothing off main, it holds nothing, as the recordings sweep reads it (AFK-14355).
    await db.setTodoOnActivity(BY_PLATFORM, naming.id, true);
    expect((await accepts()).detail).toEqual([turn]);
    let before = await reads();
    const wip = git(w.bare, ...AUTHOR, "commit-tree", "main^{tree}", "-p", "main", "-m", "Work in progress");
    git(w.bare, "update-ref", `refs/heads/s/${naming.ref}/wip`, wip);
    expect((await accepts()).detail).toEqual([`${needs}; its new recording waits to be recorded while ${naming.ref}, which names it, is on Activity with work off main, so there is nothing to accept yet`]);
    expect(await reads()).not.toBe(before);

    // 3. Recording now.
    const [waiting] = (await db.recordingsOf(w.pays.id)).filter((r) => r.state === "waiting");
    before = await reads();
    await db.startRecording(waiting.id, changed);
    expect((await accepts()).detail).toEqual([`${needs}; its new recording is being recorded now, so there is nothing to accept yet`]);
    expect(await reads()).not.toBe(before);

    // 1. Failed: when, the step, and the recorder's open fix todo, found by its body's line and not a longer ref's.
    await db.createTodo(w.product.id, "Another journey's fix", { creator: "agent", part: "journey_recorder" }, `- **Journey recording:** ${w.pays.ref}0\n`);
    // Only the recorder's own rows are read for it: a person's todo quoting the line is no fix.
    await db.createTodo(w.product.id, "Notes on the recorder", BY_HUMAN, `Quoting it:\n- **Journey recording:** ${w.pays.ref}\n`);
    const fix = await db.createTodo(w.product.id, `${w.pays.ref}'s recording fails: A guest pays`, { creator: "agent", part: "journey_recorder" }, `Filed by afk's journey recorder.\n\n- **Journey recording:** ${w.pays.ref}\n\n**Done when** the journey's recording passes.`);
    before = await reads();
    await db.endRecording(waiting.id, { state: "failed", failedStep: "2. Pays", error: "no browser here" });
    const ended = new Date((await db.getRecording(waiting.id))!.endedAt!);
    const when = utcWords(ended);
    const failed = `${needs}; its new recording failed on ${when} at step 2. Pays, so there is nothing to accept yet, and ${fix.ref} is its fix`;
    // 5. Still unmet, and still overridable.
    expect(await accepts()).toMatchObject({ met: false, overridable: true, label: `journeys accepted: 1 of 1 complete journey not accepted: ${failed}`, detail: [failed] });
    expect(evidenceGates([await accepts()])[0].label).toBe("journeys accepted: nothing to accept yet");
    expect(await reads()).not.toBe(before);
    // 6. The fix closing moves the key, and the line stops naming it.
    before = await reads();
    await db.setTodoState(BY_PLATFORM, fix.id, "closed", "done");
    expect(await reads()).not.toBe(before);
    expect((await accepts()).detail).toEqual([`${needs}; its new recording failed on ${when} at step 2. Pays, so there is nothing to accept yet`]);
    // With no recording at or before the version, the first one's line says the same.
    const first = await world();
    await db.completeJourneys(first.product.id, [first.pays.ref]);
    await db.markJourneysChanged(first.product.id, "app", [{ ref: first.pays.ref, reason: "it became complete" }]);
    expect(line(await first.judge(first.head(), { accepted: true, replayed: false }), "journeys-accepted").detail).toEqual([
      `${first.pays.ref} has no recording at or before ${first.head().slice(0, 7)} for a person to accept; its new recording waits its turn to be recorded, so there is nothing to accept yet`,
    ]);

    // 4. A recording after the failed one is the one to accept, and its line reads as ever.
    await pause(5);
    const again = await w.record(changed);
    expect((await accepts()).detail).toEqual([`${w.pays.ref}'s recording at ${changed.slice(0, 7)} waits for a person's acceptance`]);
    expect(evidenceGates([await accepts()])[0].label).toBe("journeys accepted: 1 waiting");
    await db.acceptJourneyRecording({ journeyId: w.pays.id, version: changed, recording: again, personId: w.personId });
    expect(await accepts()).toMatchObject({ met: true, detail: [`${w.pays.ref} accepted by Pat at ${changed.slice(0, 7)}`] });
  });

  it("says a new recording that failed in afk's own steps failed there, naming no fix todo of the product's (AFK-5912)", async () => {
    const w = await world();
    await db.completeJourneys(w.product.id, [w.pays.ref]);
    const accepted = w.head();
    const recording = await w.record(accepted);
    await db.acceptJourneyRecording({ journeyId: w.pays.id, version: accepted, recording, personId: w.personId });
    const changed = w.land("e2e/pay.spec.ts", "test('a guest pays')\n// by card\n", "Pay by card");
    const needs = `${w.pays.ref} changed after it was accepted at ${accepted.slice(0, 7)}: its test changed (e2e/pay.spec.ts), so it needs a new acceptance`;
    await db.markJourneysChanged(w.product.id, "app", [{ ref: w.pays.ref, reason: "its test changed (e2e/pay.spec.ts)" }]);
    const [waiting] = (await db.recordingsOf(w.pays.id)).filter((r) => r.state === "waiting");
    await db.startRecording(waiting.id, changed);
    // A fix todo of the product's naming the journey, from before: the line names it no more.
    await db.createTodo(w.product.id, `${w.pays.ref}'s recording fails: A guest pays`, { creator: "agent", part: "journey_recorder" }, `- **Journey recording:** ${w.pays.ref}\n`);
    await db.endRecording(waiting.id, { state: "failed", failedStep: null, error: "its recording didn't come back from where it ran (it interrupted): lost to the line\nmore" });
    const ended = new Date((await db.getRecording(waiting.id))!.endedAt!);
    const when = utcWords(ended);
    expect(line(await w.judge(changed, { accepted: true, replayed: false }), "journeys-accepted").detail).toEqual([
      `${needs}; its new recording failed on ${when} in afk's own steps, not this product's (the run was lost where it ran, by afk's line or its cell), so there is nothing to accept yet`,
    ]);
  });

  it("holds the Journeys page to the gate's answer: a test-only change, an entry-only change and a named todo landing (AFK-3754)", async () => {
    const w = await world();
    await db.completeJourneys(w.product.id, [w.pays.ref]);
    /**
     * The gate's line on main's head, and where the Journeys page says the journey stands, read afresh: looked
     * at again until no reading is on its way, since a cold look past its wait reads accepted (AFK-6880).
     */
    const both = async () => {
      forgetKept();
      let page = (await readJourneys(w.product.id))!;
      while (await keptSettled()) page = (await readJourneys(w.product.id))!;
      return { met: line(await w.judge(), "journeys-accepted").met, standing: page.journeys.find((j) => j.ref === w.pays.ref)!.standing.kind };
    };
    const accept = async () => {
      const recording = await w.record(w.head());
      await db.acceptJourneyRecording({ journeyId: w.pays.id, version: w.head(), recording, personId: w.personId });
    };
    await accept();
    expect(await both()).toEqual({ met: true, standing: "accepted" });
    w.land("src/a.ts", "export {};\n", "Not the journey's");
    expect(await both()).toEqual({ met: true, standing: "accepted" });

    // Its test alone, with no todo naming it: the defect AFK-3754 fixed, where the page read Accepted.
    w.land("e2e/pay.spec.ts", "test('a guest pays')\n// by card\n", "Pay by card");
    expect(await both()).toEqual({ met: false, standing: "changed" });

    // A person's Accept shows on the very next look, with the older reading still kept, though git is slower than a look waits for a refresh.
    await accept();
    w.land("src/b.ts", "export {};\n", "Not the journey's either");
    const look = async () => (await readJourneys(w.product.id))!.journeys.find((j) => j.ref === w.pays.ref)!.standing.kind;
    const slowGit = path.join(sandbox.home, "slow-git");
    writeFileSync(slowGit, '#!/bin/sh\nsleep 0.4\nexec git "$@"\n', { mode: 0o755 });
    process.env.AFK_GIT = slowGit;
    try {
      expect(await look()).toBe("accepted");
    } finally {
      delete process.env.AFK_GIT;
    }
    expect(await both()).toEqual({ met: true, standing: "accepted" });
    w.land(".afk/journeys.yaml", `journeys:\n${entry(w.pays.ref, "a guest pays").replace("npx playwright test", "npx playwright test --headed")}`, "Run it headed");
    expect(await both()).toEqual({ met: false, standing: "changed" });

    await accept();
    const todo = await db.createTodo(w.product.id, "Tips at the till", BY_HUMAN);
    await db.setTodoAcceptance(BY_PLATFORM, todo.id, `1. A guest tips.\nJourney: ${w.pays.ref}`);
    w.land("src/tips.ts", "export {};\n", `Tips (${todo.ref})\n\nAfk-Todo: ${todo.ref}`);
    expect(await both()).toEqual({ met: false, standing: "changed" });
  });

  it("says a range it can't read couldn't be read, never that the journey changed (AFK-3754)", async () => {
    const w = await world();
    const decl = { ref: w.pays.ref, test: { file: "e2e/pay.spec.ts", name: "a guest pays" }, fast: "e2e", slow: "x", surfaces: [], waiting: [], onCopy: false };
    expect(await changesBetween({ git: w.bare, decl }, "0".repeat(40), w.head())).toEqual({ changed: [], unread: ["0000000 isn't in afk's copy of the repo"] });
  });

  it("reads a range git can't read at most once a minute on the Journeys page (AFK-3754)", async () => {
    const w = await world();
    await db.completeJourneys(w.product.id, [w.pays.ref]);
    const recording = await w.record(w.head());
    await db.acceptJourneyRecording({ journeyId: w.pays.id, version: w.head(), recording, personId: w.personId });
    w.land("src/c.ts", "export {};\n", "Not the journey's");
    forgetKept();
    // git answers nothing for the range's diff, so the range can't be read; every call is counted.
    const calls = path.join(sandbox.home, `git-calls-${w.product.slug}`);
    const failing = path.join(sandbox.home, `failing-git-${w.product.slug}`);
    writeFileSync(failing, `#!/bin/sh\necho "$@" >> ${calls}\n[ "$1" = diff ] && exit 1\nexec git "$@"\n`, { mode: 0o755 });
    const forks = () => (existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean).length : 0);
    process.env.AFK_GIT = failing;
    try {
      const look = async () => (await readJourneys(w.product.id))!.journeys.find((j) => j.ref === w.pays.ref)!.standing.kind;
      // Nothing good kept: it reads accepted, as the closing body says, while the gate holds it as unread.
      expect(await look()).toBe("accepted");
      const once = forks();
      expect(once).toBeGreaterThan(0);
      await pause(1000);
      expect(await look()).toBe("accepted");
      expect(forks()).toBe(once);
      expect(line(await w.judge(), "journeys-accepted").label).toContain("but what changed since couldn't be read");
    } finally {
      delete process.env.AFK_GIT;
    }
  });

  it("says a redirected recording has no acceptance", async () => {
    const w = await world();
    await db.completeJourneys(w.product.id, [w.pays.ref]);
    const recording = await w.record(w.head());
    await db.redirectJourneyRecording({ journeyId: w.pays.id, recording, step: 1, stepTitle: "Opens the bill", words: "Not like that.", personId: w.personId, sentTo: "exploration", sessionId: null });
    expect(line(await w.judge(), "journeys-accepted").label).toMatch(new RegExp(`${w.pays.ref}'s recording at [0-9a-f]{7} was redirected at step 1 by Pat, so it has no acceptance`));
  });

  it("words the line with no replay yet as afk's promotion reads it to evaluate again (AFK-12501)", async () => {
    const w = await world();
    await db.completeJourneys(w.product.id, [w.pays.ref]);
    const items = await w.judge();
    const none = line(items, "journeys-replayed");
    expect(replaysAsked(none)).toBe(true);
    expect(evaluationAsks({ evidence: items }, false)).toBe(none.label);
  });

  it("reads the journeys of the code a target runs at its pin", async () => {
    const w = await world();
    await db.completeJourneys(w.product.id, [w.pays.ref]);
    const deploy = await db.createProductRepo(w.product.id, "deploy");
    mkdirSync(deploy.localPath, { recursive: true });
    git(deploy.localPath, "init", "-q", "-b", "main");
    const pinned = commit(deploy.localPath, { "afk.commit": `${w.head()}\n` }, "Pin the app");
    const deployBare = bareRepoPath(w.product.slug, "deploy");
    await prepareBare(deployBare, deploy.localPath);
    const target = { spec: { kind: "helm", source: { repo: "app", pin: "afk.commit" } } } as unknown as DeliveryTarget;
    const items = await journeyGatesEvidence({ product: w.product, target, repo: "deploy", git: deployBare, version: pinned }, { accepted: true, replayed: true });
    expect(line(items, "journeys-replayed").label).toBe(`journeys replayed: no replay yet of the complete journey against ${w.head().slice(0, 7)}`);
  });

  it("holds both where a pin names no commit, or one afk's copy doesn't have, however the version's own journey stands", async () => {
    const w = await world();
    await db.completeJourneys(w.product.id, [w.pays.ref]);
    await db.createProductRepo(w.product.id, "other");
    const garbage = w.land("other.commit", "not a commit\n", "Pin nothing");
    const missing = w.land("other.commit", `${"a".repeat(40)}\n`, "Pin a commit nobody has");
    // The version's own journey is accepted and replayed at each, so only the pin can hold it.
    for (const version of [garbage, missing]) {
      const recording = await w.record(version);
      await db.acceptJourneyRecording({ journeyId: w.pays.id, version, recording, personId: w.personId });
      const replay = await db.startJourneyReplay({ journeyId: w.pays.id, repoName: "app", sha: version, place: "stg" });
      await db.endJourneyReplay(replay.id, { state: "passed" });
      expect((await w.judge(version)).every((e) => e.met)).toBe(true);
    }
    const target = { spec: { kind: "helm", source: { repo: "other", pin: "other.commit" } } } as unknown as DeliveryTarget;
    const judge = (version: string) => journeyGatesEvidence({ product: w.product, target, repo: "app", git: w.bare, version }, { accepted: true, replayed: true });
    expect((await judge(garbage)).map((e) => [e.label, e.met])).toEqual([
      [`journeys accepted: other.commit at ${garbage.slice(0, 7)} names no commit of other, so its journeys can't be read`, false],
      [`journeys replayed: other.commit at ${garbage.slice(0, 7)} names no commit of other, so its journeys can't be read`, false],
    ]);
    expect((await judge(missing)).map((e) => [e.label, e.met])).toEqual([
      ["journeys accepted: other at aaaaaaa isn't in afk's copy of the repo, so the journeys it declares can't be read", false],
      ["journeys replayed: other at aaaaaaa isn't in afk's copy of the repo, so the journeys it declares can't be read", false],
    ]);
    expect(evidenceGates(await judge(missing)).map((g) => g.label)).toEqual(["journeys accepted: can't be judged", "journeys replayed: can't be judged"]);
  });

  /** A deploy repo whose one commit pins the app at `pin` and names its images' commits in hub/release.json, as the hub's afk-deploy does (AFK-3847). */
  async function hubDeploy(w: Awaited<ReturnType<typeof world>>, pin: string, release: Record<string, string> | null, from: Record<string, string> | null) {
    const deploy = await db.createProductRepo(w.product.id, "deploy");
    mkdirSync(deploy.localPath, { recursive: true });
    git(deploy.localPath, "init", "-q", "-b", "main");
    if (release) commit(deploy.localPath, { "hub/release.json": JSON.stringify(release) }, "Name the image");
    const version = commit(deploy.localPath, { "afk.commit": `${pin}\n` }, "Pin the app");
    const deployBare = bareRepoPath(w.product.slug, "deploy");
    await prepareBare(deployBare, deploy.localPath);
    const target = { spec: { kind: "helm", source: { repo: "app", pin: "afk.commit" }, ...(from ? { images: { repo: "app", from } } : {}) } } as unknown as DeliveryTarget;
    return (names = { accepted: true, replayed: true }) => journeyGatesEvidence({ product: w.product, target, repo: "deploy", git: deployBare, version }, names);
  }

  it("judges a hub's gates at the commit its image is built at, not the one its pin names, and says which it stands in for (AFK-3847)", async () => {
    const w = await world();
    await db.completeJourneys(w.product.id, [w.pays.ref]);
    const a = w.head();
    const b = w.land("README.md", "B\n", "B");
    // The pin moved on to B alone, as an install script's change moves it; the image the hub runs is still built at A.
    const judge = await hubDeploy(w, b, { commit: a }, { hub: "hub/release.json#commit" });
    const swap = `app judged at ${a.slice(0, 7)}, the commit its images are built at (hub/release.json#commit), not ${b.slice(0, 7)}, which afk.commit names`;
    // A replay and an acceptance at the pin's commit count for nothing.
    const atB = await w.record(b);
    await db.acceptJourneyRecording({ journeyId: w.pays.id, version: b, recording: atB, personId: w.personId });
    const replayB = await db.startJourneyReplay({ journeyId: w.pays.id, repoName: "app", sha: b, place: "stg" });
    await db.endJourneyReplay(replayB.id, { state: "passed" });
    let items = await judge();
    expect(items.map((e) => [e.label, e.met])).toEqual([
      [`journeys accepted: 1 of 1 complete journey not accepted: ${w.pays.ref} has no recording at or before ${a.slice(0, 7)} for a person to accept`, false],
      [`journeys replayed: no replay yet of the complete journey against ${a.slice(0, 7)}`, false],
    ]);
    expect(items.map((e) => e.detail?.[0])).toEqual([swap, swap]);
    // At the image's commit, both open.
    const atA = await w.record(a);
    await db.acceptJourneyRecording({ journeyId: w.pays.id, version: a, recording: atA, personId: w.personId });
    const replayA = await db.startJourneyReplay({ journeyId: w.pays.id, repoName: "app", sha: a, place: "stg" });
    await db.endJourneyReplay(replayA.id, { state: "passed" });
    items = await judge();
    expect(items.map((e) => [e.label, e.met])).toEqual([
      ["journeys accepted: the complete journey is accepted, with nothing changed since", true],
      [`journeys replayed: the complete journey passed against ${a.slice(0, 7)}`, true],
    ]);
    expect(items.map((e) => e.detail?.filter((l) => l === swap).length)).toEqual([1, 1]);
  });

  it("judges the oldest of several images' commits, by ancestry (AFK-3847)", async () => {
    const w = await world();
    await db.completeJourneys(w.product.id, [w.pays.ref]);
    const a = w.head();
    const b = w.land("README.md", "B\n", "B");
    const c = w.land("README.md", "C\n", "C");
    const judge = await hubDeploy(w, c, { commit: b, runner: a }, { hub: "hub/release.json#commit", runner: "hub/release.json#runner" });
    const items = await judge();
    expect(line(items, "journeys-replayed").label).toBe(`journeys replayed: no replay yet of the complete journey against ${a.slice(0, 7)}`);
    expect(line(items, "journeys-replayed").detail![0]).toBe(`app judged at ${a.slice(0, 7)}, the commit its images are built at (hub/release.json#commit, hub/release.json#runner), not ${c.slice(0, 7)}, which afk.commit names`);
  });

  it("holds both where the commit an image is built at can't be read, as where a pin names none (AFK-3847)", async () => {
    const w = await world();
    await db.completeJourneys(w.product.id, [w.pays.ref]);
    const missing = await hubDeploy(w, w.head(), null, { hub: "hub/release.json#commit" });
    const items = await missing();
    expect(items.map((e) => [e.met, e.detail])).toEqual([
      [false, undefined],
      [false, undefined],
    ]);
    expect(items[0].label).toMatch(/^journeys accepted: the commit app's images are built at can't be read at [0-9a-f]{7}: hub\/release\.json isn't in the version, and hub's commit is read from it$/);
    const w2 = await world();
    await db.completeJourneys(w2.product.id, [w2.pays.ref]);
    const nobody = await hubDeploy(w2, w2.head(), { commit: "f".repeat(40) }, { hub: "hub/release.json#commit" });
    expect(line(await nobody(), "journeys-replayed").label).toMatch(/^journeys replayed: the commit app's images are built at can't be read at [0-9a-f]{7}: hub\/release\.json#commit names f{40}, which isn't a commit of app$/);
  });

  it("reads a target whose images run the pin's commit, or name none, exactly as one with no images (AFK-3847)", async () => {
    const pinOnly = { spec: { kind: "helm", source: { repo: "app", pin: "afk.commit" } } } as unknown as DeliveryTarget;
    for (const value of ["pin", ""]) {
      const w = await world();
      await db.completeJourneys(w.product.id, [w.pays.ref]);
      const recording = await w.record(w.head());
      await db.acceptJourneyRecording({ journeyId: w.pays.id, version: w.head(), recording, personId: w.personId });
      const withImages = await hubDeploy(w, w.head(), { commit: value === "pin" ? w.head() : "" }, { hub: "hub/release.json#commit" });
      const deployBare = bareRepoPath(w.product.slug, "deploy");
      const before = await journeyGatesEvidence({ product: w.product, target: pinOnly, repo: "deploy", git: deployBare, version: git(deployBare, "rev-parse", "main") }, { accepted: true, replayed: true });
      expect(before.map((e) => e.met)).toEqual([true, false]);
      expect(await withImages()).toEqual(before);
    }
  });

  it("counts a replay only against exactly the version it names, and keeps no replay that names less than a full commit", async () => {
    const w = await world();
    await db.completeJourneys(w.product.id, [w.pays.ref]);
    const version = w.head();
    for (const sha of ["", version.slice(0, 7), version.toUpperCase()]) {
      const refused = await db.startJourneyReplay({ journeyId: w.pays.id, repoName: "app", sha, place: "stg" }).then(
        () => null,
        (e: Error) => e.message,
      );
      expect(refused).toMatch(/full commit/);
    }
    expect(line(await w.judge(), "journeys-replayed").met).toBe(false);
  });

  it("moves its reading whenever any replay starts or ends, the older of two included", async () => {
    const w = await world();
    await db.completeJourneys(w.product.id, [w.pays.ref]);
    const v1 = w.head();
    const older = await db.startJourneyReplay({ journeyId: w.pays.id, repoName: "app", sha: v1, place: "stg" });
    const v2 = w.land("src/a.ts", "export {};\n", "Elsewhere");
    await db.startJourneyReplay({ journeyId: w.pays.id, repoName: "app", sha: v2, place: "stg" });
    const before = JSON.stringify(await journeyGateReads(w.product.id));
    expect(line(await w.judge(v1), "journeys-replayed").label).toContain("replaying");
    await pause(5);
    await db.endJourneyReplay(older.id, { state: "passed" });
    expect(JSON.stringify(await journeyGateReads(w.product.id))).not.toBe(before);
    expect(line(await w.judge(v1), "journeys-replayed").met).toBe(true);
  });

  it("judges both on a chain step, and the release train reads them through journeyHold", async () => {
    const w = await world();
    const spec: DeliveryChainSpec = { artefact: "app", steps: [{ target: "prd", gates: [{ gate: "journeys-accepted" }, { gate: "journeys-replayed" }] }] };
    await db.putDeliveryChain(w.product.id, "app", spec, "app", w.head());
    const judged = await judgeChain({ product: w.product, target: w.target, version: w.head(), prior: null, schedule: null, git: w.bare });
    expect(judged!.evidence.filter((e) => e.key.startsWith("journeys-")).map((e) => [e.key, e.met, e.overridable])).toEqual([
      ["journeys-accepted", false, true],
      ["journeys-replayed", false, true],
    ]);
    const hold = await journeyHold(w.product.id);
    expect(await hold!(w.head())).toBe("journeys accepted: no complete journey yet; journeys replayed: no complete journey yet");

    await db.completeJourneys(w.product.id, [w.pays.ref]);
    const recording = await w.record(w.head());
    await db.acceptJourneyRecording({ journeyId: w.pays.id, version: w.head(), recording, personId: w.personId });
    const replay = await db.startJourneyReplay({ journeyId: w.pays.id, repoName: "app", sha: w.head(), place: "a copy pinned to the release" });
    await db.endJourneyReplay(replay.id, { state: "passed" });
    expect(await hold!(w.head())).toBeNull();
    expect(await journeyHold((await db.createProduct(`ungated ${Math.random().toString(36).slice(2)}`)).id)).toBeNull();
  });
});
