/**
 * A landing's flow (AFK-648): a Do's Verify before it lands, the confirming
 * call and the subject cap, Install now's hold, conflicts heard before a
 * landing's turn, an incident's landing first, landings checked beside those
 * ahead of them, main moving under a landing's checks, taking over landings
 * in flight, a Do asleep while it lands, pruning closed namespaces and afk's
 * signing key.
 *
 * One of the lander's test files, split from one by subject (AFK-4132). The
 * stand-ins every one of them opens with, and their shared world, are in
 * lander-stand-ins.ts and lander-testing.ts.
 */
import { BY_PLATFORM } from "./domain/todos";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { conditionWorld } from "./condition-world.fixture";
import * as storeDeferredQuestions from "./store/bound/deferred-questions";
import * as storePeople from "./store/bound/people";
import * as storeProducts from "./store/bound/products";
import * as storeSessions from "./store/bound/sessions";
import * as storeTodoWrites from "./store/bound/todo-writes";
import * as storeVerifications from "./store/bound/verifications";
import * as storeLandings from "./store/bound/landings";
import * as storeJourneys from "./store/bound/journeys";
import { prepareBare } from "./git-remote";
import { LANDER_ROOT } from "./repo-path";
import { recorded, type CheckPlace } from "./check-place";
import type { PodRoom, TrainSeat } from "./train-room";
import { DOCS_BRANCH, DOCS_REF, driftOf, ensureSigningKey, fixesRefusal, holdLanding, landingsWaitingForRoom, requestLanding, codeHealthOfBranch, secretsOfBranch, signingRefusal, SIGNING_KEY_PATH } from "./lander";
import { pacedIn, reportSessions } from "./cells/sessions";
import { cellPlace } from "./check-place/cell";
import { pruneClosed, PRUNE_GRACE_MS } from "./lander-sweep";
import { landingSaid } from "./landing-wait";
import { requeueing } from "./lander-pulls-testing";
import { fakePlace, theirRuns, landingReport, AUTHOR, git, commit, world, cellWorld, fakeCell, push, verifyRound, land, viaApp, leftMoved } from "./lander-testing";
// Its sandbox sets AFK_HOME, which ./repo-path and ./git-remote read at
// module load, so it is evaluated in vi.hoisted, ahead of every import.
const { sandbox, shells } = await vi.hoisted(async () => await import("./lander-stand-ins"));


// Each case runs real git, dozens of processes, so a starved host takes it
// past the suite's 15 s (AFK-2468). In a cell pod at 2 CPUs beside eight busy
// loops, one run at 15 s timed out five cases at 15.07 to 15.16 s; two runs at
// 60 s passed whole, with 5 and 14 cases past 15 s, the slowest at 34 and 51 s.
vi.setConfig({ testTimeout: 60_000 });

// The stand-ins, lander-stand-ins.ts says what each is for. Every
// lander-*.test.ts file opens with the same seven, so each of its cases runs
// over the stand-ins it always had. vitest takes a vi.mock in any module, so a
// shared module imported first could hold them, as cells/sessions.fixture.ts
// holds its file's (AFK-9566).
vi.mock("./git-of-record", async (actual) => (await import("./lander-stand-ins")).gitOfRecordStandIn(await actual()));
vi.mock("./connections/app-routes", async (actual) => (await import("./lander-stand-ins")).appRoutesStandIn(await actual()));
vi.mock("./connections/land-routes", async (actual) => (await import("./lander-stand-ins")).gitHostsStandIn(await actual()));
vi.mock("./mac-service/session-jobs", async (actual) => (await import("./lander-stand-ins")).macJobsStandIn(await actual()));
vi.mock("./check-place", async (actual) => (await import("./lander-stand-ins")).checkPlaceStandIn(await actual()));
vi.mock("./shell-env", async () => (await import("./lander-stand-ins")).shellEnvStandIn());
vi.mock("node:child_process", async (actual) => (await import("./exec-relay-testing")).execFileStandIn(await actual()));
// A case may hold the write of one landing's end until it lets go, to join another in the gap before it (AFK-10892).
const endGate = vi.hoisted(() => ({ hold: null as null | { id: string; reached: () => void; held: Promise<void> } }));
vi.mock("./store/bound/landings", async (actual) => {
  const real = await actual<typeof import("./store/bound/landings")>();
  return {
    ...real,
    updateLanding: async (...args: Parameters<typeof real.updateLanding>) => {
      const gate = endGate.hold;
      if (gate?.id === args[0] && args[1].state === "failed") {
        endGate.hold = null;
        gate.reached();
        await gate.held;
      }
      return await real.updateLanding(...args);
    },
  };
});

describe("a Do's Verify (AFK-1746)", () => {
  async function doOn(w: Awaited<ReturnType<typeof world>>, title = "Change a") {
    const { landTools } = await import("./tools/land");
    const todo = await storeTodoWrites.createTodo(w.product.id, title, { creator: "human" });
    const session = await storeSessions.createSession("todo", todo.id, "Do", "do");
    const tool = landTools({ productId: w.product.id, sessionId: session.id }).find((t) => t.name === "land")!;
    const call = async (args: Record<string, unknown>) => JSON.parse((await tool.run(args as never)) as string);
    return { todo, session, call };
  }
  const SENT: import("./verify").VerifyVerdict = {
    verdict: "send_back",
    findings: [{ id: "F1", kind: "verification", severity: "major", rule: "Verification standard: a change is proved by a test", where: "a.txt", why: "nothing pins it", fix: "add a test" }],
  };

  it("refuses a Do's land until its Verify passes, and the landing names the pass and the head it passed", async () => {
    const w = await world();
    const { todo, session, call } = await doOn(w);
    commit(w.work, "a.txt", "mine\n", "Add a");
    push(w.bare, w.work, todo.ref, "a");
    await expect(call({ repo: "app", branch: "a" })).rejects.toThrow(/has no Verify pass: no Verify has read it[\s\S]*wait_for\(\{ verify/);

    // Round 1 sends it back: the Do's wait is met with the findings, and land still refuses.
    const one = await verifyRound(w.product, todo, session.id, "a", SENT);
    expect(one).toMatchObject({ round: 1, state: "sent_back" });
    const parked = (await storeProducts.getTodo(todo.id))!;
    expect(parked.waitMetAt).not.toBeNull();
    expect(parked.waitOn).toMatchObject({ kind: "verify", round: 1, outcome: "sent_back" });
    const { restRevivalMessage } = await import("./wakes");
    expect(restRevivalMessage(parked)).toContain("sent round 1 of " + todo.ref + "'s change on app back with 1 finding");
    expect(restRevivalMessage(parked)).toContain('"add a test"');
    await expect(call({ repo: "app", branch: "a" })).rejects.toThrow(/its Verify sent round 1 back/);

    // Round 2, on the fix, passes; land lets it through and the landing links the two.
    commit(w.work, "a.test.txt", "pinned\n", "Pin a");
    push(w.bare, w.work, todo.ref, "a");
    const two = await verifyRound(w.product, todo, session.id, "a");
    expect(two).toMatchObject({ round: 2, state: "passed" });
    expect((await storeProducts.getTodo(todo.id))!.waitOn).toMatchObject({ outcome: "passed" });
    const preview = await call({ repo: "app", branch: "a" });
    expect(preview.state).toBe("confirm");
    const landed = await call({ repo: "app", branch: "a", what: "a", paths: preview.confirm.paths, diff: preview.confirm.diff });
    expect(landed.state).toBe("landed");
    const [landing] = await storeLandings.listLandings(w.product.id, "app", 5);
    expect(landing).toMatchObject({ verificationId: two.id, headSha: two.headSha, state: "landed" });
    expect(landing.landedSha).toBe(git(w.repo.localPath, "rev-parse", "HEAD"));
  });

  it("keeps a pass through a rebase that leaves the diff as it was, and not through a change to it", async () => {
    const w = await world();
    const { todo, session, call } = await doOn(w);
    commit(w.work, "a.txt", "mine\n", "Add a");
    push(w.bare, w.work, todo.ref, "a");
    await verifyRound(w.product, todo, session.id, "a");
    commit(w.repo.localPath, "b.txt", "theirs\n", "Main moved");
    await prepareBare(w.bare, w.repo.localPath);
    git(w.work, "fetch", "-q", "origin", "main");
    git(w.work, ...AUTHOR, "rebase", "-q", "origin/main");
    push(w.bare, w.work, todo.ref, "a");
    expect((await call({ repo: "app", branch: "a" })).state).toBe("confirm");
    commit(w.work, "a.txt", "mine, changed\n", "Change a");
    push(w.bare, w.work, todo.ref, "a");
    await expect(call({ repo: "app", branch: "a" })).rejects.toThrow(/passed round 1 on a different change/);
  });

  it("holds a pass only for the commit messages its Verify read: a reworded subject or body asks for a new round (AFK-2716)", async () => {
    const w = await world();
    const { todo, session, call } = await doOn(w);
    commit(w.work, "a.txt", "mine\n", "Add a");
    push(w.bare, w.work, todo.ref, "a");
    await verifyRound(w.product, todo, session.id, "a");
    expect((await call({ repo: "app", branch: "a" })).state).toBe("confirm");
    const reworded = /its commit messages changed since round (\d) passed it[\s\S]*Ask for a Verify again: wait_for\(\{ verify/;
    // The subject reworded, the diff as it was.
    git(w.work, ...AUTHOR, "commit", "-q", "--amend", "-m", "Add a, said another way");
    push(w.bare, w.work, todo.ref, "a");
    await expect(call({ repo: "app", branch: "a" })).rejects.toThrow(reworded);
    // A new round on the reworded subject passes, and land lets it through.
    expect(await verifyRound(w.product, todo, session.id, "a")).toMatchObject({ round: 2, state: "passed" });
    expect((await call({ repo: "app", branch: "a" })).state).toBe("confirm");
    // The subject put back, and the body reworded.
    git(w.work, ...AUTHOR, "commit", "-q", "--amend", "-m", "Add a", "-m", "A body no Verify read.");
    push(w.bare, w.work, todo.ref, "a");
    await expect(call({ repo: "app", branch: "a" })).rejects.toThrow(reworded);
    // Asking again opens a round rather than saying it already passed, and that round passing lets it through.
    expect(await verifyRound(w.product, todo, session.id, "a")).toMatchObject({ round: 3, state: "passed" });
    expect((await call({ repo: "app", branch: "a" })).state).toBe("confirm");
  });

  it("holds a pass only for the change it read, whitespace included (AFK-2103)", async () => {
    const w = await world();
    const { todo, session, call } = await doOn(w);
    commit(w.work, "clean.sh", 'rm -rf "$W"/tmp\n', "Add clean");
    push(w.bare, w.work, todo.ref, "a");
    await verifyRound(w.product, todo, session.id, "a");
    expect((await call({ repo: "app", branch: "a" })).state).toBe("confirm");
    // One space, which `git patch-id --stable` would not see: now it removes /tmp.
    commit(w.work, "clean.sh", 'rm -rf "$W" /tmp\n', "Space clean");
    push(w.bare, w.work, todo.ref, "a");
    await expect(call({ repo: "app", branch: "a" })).rejects.toThrow(/passed round 1 on a different change/);
  });

  it("reads a pass the release before AFK-2103 recorded on a --stable patch-id: its own head lands, a whitespace change to it does not", async () => {
    const w = await world();
    const { todo, session, call } = await doOn(w);
    commit(w.work, "clean.sh", 'rm -rf "$W"/tmp\n', "Add clean");
    push(w.bare, w.work, todo.ref, "a");
    const head = git(w.work, "rev-parse", "HEAD");
    const diff = git(w.work, "diff", "--binary", "origin/main", "HEAD");
    const stable = execFileSync("git", ["patch-id", "--stable"], { cwd: w.work, input: diff + "\n", encoding: "utf8" }).trim().split(/\s+/)[0];
    // As the release before wrote it: the head it read, and --stable's id.
    const old = await storeVerifications.createVerification({
      productId: w.product.id, todoId: todo.id, doSessionId: session.id, repoName: "app", branch: "a",
      headSha: head, patchId: stable, messagesId: "m".repeat(64), round: 1, proof: "p", disputes: [], rulings: [],
    });
    const verify = await storeSessions.createSession("product", w.product.id, "Verify", "verify");
    expect(await storeVerifications.startVerification(old.id, verify.id)).toBe(true);
    const { recordVerify } = await import("./verify");
    expect(await recordVerify(verify.id, { verdict: "pass", findings: [] })).toMatchObject({ outcome: "passed" });
    expect((await call({ repo: "app", branch: "a" })).state).toBe("confirm");
    commit(w.work, "clean.sh", 'rm -rf "$W" /tmp\n', "Space clean");
    push(w.bare, w.work, todo.ref, "a");
    await expect(call({ repo: "app", branch: "a" })).rejects.toThrow(/passed round 1 on a different change/);
  });

  it("marks a finding argued twice, and holds a fourth round for a ruling on each finding still standing", async () => {
    const w = await world();
    const { todo, session } = await doOn(w);
    commit(w.work, "a.txt", "mine\n", "Add a");
    push(w.bare, w.work, todo.ref, "a");
    await verifyRound(w.product, todo, session.id, "a", SENT);
    const dispute = { disputes: [{ finding: "F1", why: "the tier drive proves it" }] };
    const two = await verifyRound(w.product, todo, session.id, "a", SENT, dispute);
    expect(two.findings[0]).toMatchObject({ id: "F1", arguedTwice: true });
    expect(two.disputes).toEqual(dispute.disputes);
    const { restRevivalMessage } = await import("./wakes");
    const said = restRevivalMessage((await storeProducts.getTodo(todo.id))!);
    expect(said).toContain("F1 was argued twice");
    expect(said).toContain("ask it with ask_questions");
    // A dispute naming no finding of the last round is refused.
    const { askVerify } = await import("./verify");
    expect(await askVerify(w.product, (await storeProducts.getTodo(todo.id))!, session.id, { repo: "app", branch: "a", proof: "p", disputes: [{ finding: "F9", why: "?" }] }, secretsOfBranch, codeHealthOfBranch)).toMatch(/raised no finding F9/);
    const three = await verifyRound(w.product, todo, session.id, "a", SENT);
    expect(three.round).toBe(3);
    expect(restRevivalMessage((await storeProducts.getTodo(todo.id))!)).toContain("F1 has now been sent back 3 times under the same id");
    // The cap: F1 sent back a third time, so a fourth round only with a ruling on it, which binds it, and is kept with who gave it.
    expect(await askVerify(w.product, (await storeProducts.getTodo(todo.id))!, session.id, { repo: "app", branch: "a", proof: "p" }, secretsOfBranch, codeHealthOfBranch)).toMatch(/sent F1 back 3 times under the same id[\s\S]*a ruling on it/);
    // A ruling is never the Do's words (AFK-2104): the old shape, a question
    // nobody answered, and one not naming the finding are each refused.
    const ask = (rulings: import("./domain/chrome-status").RulingAsk[]) => askVerify(w.product, todo, session.id, { repo: "app", branch: "a", proof: "p", rulings }, secretsOfBranch, codeHealthOfBranch);
    expect(await ask([{ finding: "F1", ruling: "out of scope", by: "Laurence" }])).toMatch(/names no question/);
    const question = "The Verify's F1 asks for a test; the tier drive proves it. Is that enough?";
    expect(await ask([{ finding: "F1", question }])).toMatch(/no answer is recorded[\s\S]*None naming F1/);
    const head = { question, header: "F1", options: [{ label: "Enough", recommended: true }, { label: "Add a test" }] };
    await storeSessions.appendSessionEvent(session.id, "origin_answered", { origin: "AFK-1676", originSessionId: "s", role: "tech lead", question: head, answer: "Enough", why: "the drive is the proof" });
    expect(await ask([{ finding: "F1", question: "Is that enough?" }])).toMatch(/doesn't name F1/);
    expect(await ask([{ finding: "F1", question: "F1: is that enough?" }])).toMatch(/no answer is recorded[\s\S]*verbatim: \["The Verify's F1/);
    const four = await verifyRound(w.product, todo, session.id, "a", { verdict: "pass", findings: [] }, { rulings: [{ finding: "F1", question: `  ${question.replace(" ", "\n")}` }] });
    expect(four).toMatchObject({ round: 4, state: "passed", rulings: [{ finding: "F1", ruling: "Enough", by: "the tech lead (AFK-1676)", question, why: "the drive is the proof" }] });
    expect(four.rulings[0].answer).toMatchObject({ sessionId: session.id });
  });

  it("says the cap where askVerify enforces it: after a pass, a changed diff and two send-backs, the words name no cap and a plain round opens (AFK-2008)", async () => {
    const { askVerify } = await import("./verify");
    const { restRevivalMessage } = await import("./wakes");
    const w = await world();
    const { todo, session } = await doOn(w);
    commit(w.work, "a.txt", "mine\n", "Add a");
    push(w.bare, w.work, todo.ref, "a");
    await verifyRound(w.product, todo, session.id, "a");
    commit(w.work, "a.txt", "mine, changed\n", "Change a");
    push(w.bare, w.work, todo.ref, "a");
    await verifyRound(w.product, todo, session.id, "a", SENT);
    const three = await verifyRound(w.product, todo, session.id, "a", SENT);
    expect(three.round).toBe(3);
    const threeSaid = restRevivalMessage((await storeProducts.getTodo(todo.id))!);
    expect(threeSaid).toContain("sent round 3");
    expect(threeSaid).not.toContain("cap");
    // Round 4 opens with no ruling, as the words said; its send-back is the third, and its words say so.
    const four = await verifyRound(w.product, todo, session.id, "a", SENT);
    expect(four.round).toBe(4);
    const fourSaid = restRevivalMessage((await storeProducts.getTodo(todo.id))!);
    expect(fourSaid).toContain("F1 has now been sent back 3 times under the same id, so its fix was rejected twice: another round opens only with a ruling on it.");
    expect(await askVerify(w.product, (await storeProducts.getTodo(todo.id))!, session.id, { repo: "app", branch: "a", proof: "p" }, secretsOfBranch, codeHealthOfBranch)).toMatch(/sent F1 back 3 times under the same id/);
  });

  it("lapses a round whose session ended without a verdict, which counts for nothing", async () => {
    const { parkSweep } = await import("./park-sweep");
    const { askVerify } = await import("./verify");
    const w = await world();
    const { todo, session } = await doOn(w);
    commit(w.work, "a.txt", "mine\n", "Add a");
    push(w.bare, w.work, todo.ref, "a");
    const asked = await askVerify(w.product, todo, session.id, { repo: "app", branch: "a", proof: "p" }, secretsOfBranch, codeHealthOfBranch);
    if (typeof asked === "string") throw new Error(asked);
    await storeProducts.setTodoWait(BY_PLATFORM, todo.id, { on: asked.wait, why: "its Verify" });
    const verify = await storeSessions.createSession("product", w.product.id, "Verify", "verify");
    await storeVerifications.startVerification(asked.verification.id, verify.id);
    await parkSweep({
      liveTodoIds: async () => new Set(),
      healthRead: async () => ({ read: { state: "unanswered" as const, why: "unread" }, environment: null }),
      healthCarries: async () => false,
      conditions: conditionWorld(),
      surface: async () => false,
      nudge: () => {},
      deliverHeld: () => {},
      runningVerifies: async () => (await storeVerifications.runningVerifications()).filter((v) => v.id === asked.verification.id),
      verifyGone: async () => true,
    });
    expect((await storeVerifications.getVerification(asked.verification.id))!.state).toBe("lapsed");
    expect((await storeProducts.getTodo(todo.id))!.waitOn).toMatchObject({ outcome: "lapsed" });
    // It counts for nothing: the next round is round 1 again.
    const again = await askVerify(w.product, (await storeProducts.getTodo(todo.id))!, session.id, { repo: "app", branch: "a", proof: "p" }, secretsOfBranch, codeHealthOfBranch);
    if (typeof again === "string") throw new Error(again);
    expect(again.verification.round).toBe(1);
  });

  it("queues again a round a restart cut before its first turn, leaving its Do parked with a note of why (AFK-5298)", async () => {
    const { parkSweep } = await import("./park-sweep");
    const { askVerify } = await import("./verify");
    const { missedStartWords } = await import("./first-turn");
    const { untoldDoMessagesFor } = await import("@/lib/store/bound/do-messages");
    const w = await world();
    const { todo, session } = await doOn(w);
    commit(w.work, "a.txt", "mine\n", "Add a");
    push(w.bare, w.work, todo.ref, "a");
    const asked = await askVerify(w.product, todo, session.id, { repo: "app", branch: "a", proof: "p" }, secretsOfBranch, codeHealthOfBranch);
    if (typeof asked === "string") throw new Error(asked);
    await storeProducts.setTodoWait(BY_PLATFORM, todo.id, { on: asked.wait, why: "its Verify" });
    const verify = await storeSessions.createSession("product", w.product.id, "Verify", "verify");
    await storeVerifications.startVerification(asked.verification.id, verify.id);
    await storeSessions.appendSessionEvent(verify.id, "status", { status: "starting" });
    await storeSessions.appendSessionEvent(verify.id, "cell_waiting", { line: "waiting for a node in Acme's cell" });
    // What the boot sweep writes of a row mid-start when afk restarts.
    await storeSessions.appendSessionEvent(verify.id, "error", { message: "the platform restarted before this turn finished" });
    await storeSessions.setSessionStatus(verify.id, "error");
    const sweep = () =>
      parkSweep({
        liveTodoIds: async () => new Set(),
        healthRead: async () => ({ read: { state: "unanswered" as const, why: "unread" }, environment: null }),
        healthCarries: async () => false,
        conditions: conditionWorld(),
        surface: async () => false,
        nudge: () => {},
        deliverHeld: () => {},
        runningVerifies: async () => (await storeVerifications.runningVerifications()).filter((v) => v.id === asked.verification.id),
        verifyGone: async () => true,
        verifyMissed: async (v) => await missedStartWords(v.sessionId!),
      });
    await sweep();
    expect((await storeVerifications.getVerification(asked.verification.id))!).toMatchObject({ state: "queued", sessionId: null, round: 1 });
    // Not met: the Do stays parked on the same round, and hears why at its next wake.
    expect((await storeProducts.getTodo(todo.id))!.waitMetAt).toBeNull();
    expect((await storeProducts.getTodo(todo.id))!.waitOn).toMatchObject({ kind: "verify", verificationId: asked.verification.id });
    expect((await storeProducts.getTodo(todo.id))!.waitOn).not.toHaveProperty("outcome");
    const notes = await untoldDoMessagesFor(todo.id);
    expect(notes.map((m) => m.message)).toEqual([
      expect.stringContaining("Round 1 of your Verify did not start: the platform restarted before this turn finished, while waiting for a node in Acme's cell."),
    ]);
    expect(notes[0].message).not.toMatch(/without recording a verdict/);
  });

  it("lapses, never queues again, a round whose session a person ended before its first turn (AFK-5298's F1)", async () => {
    const { parkSweep } = await import("./park-sweep");
    const { askVerify } = await import("./verify");
    const { missedStartWords } = await import("./first-turn");
    const w = await world();
    const { todo, session } = await doOn(w);
    commit(w.work, "a.txt", "mine\n", "Add a");
    push(w.bare, w.work, todo.ref, "a");
    const asked = await askVerify(w.product, todo, session.id, { repo: "app", branch: "a", proof: "p" }, secretsOfBranch, codeHealthOfBranch);
    if (typeof asked === "string") throw new Error(asked);
    await storeProducts.setTodoWait(BY_PLATFORM, todo.id, { on: asked.wait, why: "its Verify" });
    const verify = await storeSessions.createSession("product", w.product.id, "Verify", "verify");
    await storeVerifications.startVerification(asked.verification.id, verify.id);
    await storeSessions.appendSessionEvent(verify.id, "status", { status: "starting" });
    await storeSessions.appendSessionEvent(verify.id, "cell_waiting", { line: "waiting for a node in Acme's cell" });
    // A person's End, to free the slot, before it came up.
    await storeSessions.appendSessionEvent(verify.id, "session_ended", { by: "you" });
    await storeSessions.recordSessionStatus(verify.id, "ended");
    await parkSweep({
      liveTodoIds: async () => new Set(),
      healthRead: async () => ({ read: { state: "unanswered" as const, why: "unread" }, environment: null }),
      healthCarries: async () => false,
      conditions: conditionWorld(),
      surface: async () => false,
      nudge: () => {},
      deliverHeld: () => {},
      runningVerifies: async () => (await storeVerifications.runningVerifications()).filter((v) => v.id === asked.verification.id),
      verifyGone: async () => true,
      verifyMissed: async (v) => await missedStartWords(v.sessionId!),
    });
    expect((await storeVerifications.getVerification(asked.verification.id))!.state).toBe("lapsed");
    expect((await storeProducts.getTodo(todo.id))!.waitOn).toMatchObject({ outcome: "lapsed" });
  });

  it("is the lander's to decide: a Do's request with no pass is refused at requestLanding, on the preview and the confirming call (AFK-2006)", async () => {
    const w = await world();
    const { todo, session } = await doOn(w);
    commit(w.work, "a.txt", "mine\n", "Add a");
    push(w.bare, w.work, todo.ref, "a");
    const req = { productId: w.product.id, repoName: "app", sessionId: session.id, ref: todo.ref, todoRef: todo.ref, branch: "a" };
    await expect(requestLanding(req)).rejects.toThrow(/has no Verify pass: no Verify has read it/);
    const head = git(w.bare, "rev-parse", `s/${todo.ref}/a`);
    await expect(requestLanding({ ...req, confirm: { what: "a", paths: ["a.txt"], diff: " a.txt | 1 +" } })).rejects.toThrow(/has no Verify pass/);
    expect(await storeLandings.listLandings(w.product.id, "app", 5)).toEqual([]);
    // A pass on the change opens it, and the landing names it.
    const pass = await verifyRound(w.product, todo, session.id, "a");
    const first = await requestLanding(req);
    if (!("preview" in first)) throw new Error("the first call should only preview");
    expect(first.preview.head).toBe(head);
    const second = await requestLanding({ ...req, confirm: { what: "a", ...first.preview } });
    if (!("landing" in second)) throw new Error("the confirming call should land");
    expect(second.landing.verificationId).toBe(pass.id);
    expect((await holdLanding(second.landing.id, 60_000))!.state).toBe("landed");
  });

  it("refuses a request from a session afk doesn't know, and a Do's from a namespace not its todo's (AFK-2006)", async () => {
    const w = await world();
    const { todo, session } = await doOn(w);
    commit(w.work, "a.txt", "mine\n", "Add a");
    push(w.bare, w.work, todo.ref, "a");
    push(w.bare, w.work, "AFK-77", "a");
    await expect(requestLanding({ productId: w.product.id, repoName: "app", sessionId: "no-such-session", ref: todo.ref, todoRef: todo.ref, branch: "a" })).rejects.toThrow(
      /session is not known to afk/,
    );
    await verifyRound(w.product, todo, session.id, "a");
    await expect(requestLanding({ productId: w.product.id, repoName: "app", sessionId: session.id, ref: "AFK-77", todoRef: "AFK-77", branch: "a" })).rejects.toThrow(
      new RegExp(`lands only from s/${todo.ref}/`),
    );
  });

  it("leaves a role's or an exploration's landing ungated", async () => {
    const { landTools } = await import("./tools/land");
    const w = await world();
    const explorer = await storeSessions.createSession("product", w.product.id, "Explore");
    commit(w.work, "a.txt", "mine\n", "Add a");
    push(w.bare, w.work, explorer.ref!, "a");
    const tool = landTools({ productId: w.product.id, sessionId: explorer.id }).find((t) => t.name === "land")!;
    expect(JSON.parse((await tool.run({ repo: "app", branch: "a" } as never)) as string).state).toBe("confirm");
  });

  it("lists a far share apart from the overlap on each answer, names only the overlap in next, and records both (AFK-2565)", async () => {
    const text = (edit: (l: string[]) => void) => {
      const l = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
      edit(l);
      return `${l.join("\n")}\n`;
    };
    const w = await world({ "long.txt": text(() => {}) });
    const near = await storeTodoWrites.createTodo(w.product.id, "Near", { creator: "agent" });
    const far = await storeTodoWrites.createTodo(w.product.id, "Far", { creator: "agent" });
    commit(w.work, "long.txt", text((l) => (l[20] = "near 21")), "Near");
    push(w.bare, w.work, near.ref, "n");
    git(w.work, "reset", "-q", "--hard", "HEAD~1");
    commit(w.work, "long.txt", text((l) => (l[39] = "far 40")), "Far");
    push(w.bare, w.work, far.ref, "f");
    git(w.work, "reset", "-q", "--hard", "HEAD~1");
    const { todo, session, call } = await doOn(w);
    commit(w.work, "long.txt", text((l) => (l[19] = "mine 20")), "Mine");
    push(w.bare, w.work, todo.ref, "a");
    await verifyRound(w.product, todo, session.id, "a");
    // Both of the others' Dos are live; only the one whose change meets is owed a message.
    const { peerMessages } = await import("./peer-messages");
    const { productSessionName } = await import("./session-name");
    const live = [near.ref, far.ref].map((ref) => ({ name: productSessionName(w.product.slug, "do", ref) }));
    const peers = vi.spyOn(peerMessages, "relayPeers").mockResolvedValue(live as never);
    onTestFinished(() => peers.mockRestore());
    const preview = await call({ repo: "app", branch: "a" });
    expect(preview.state).toBe("confirm");
    expect(preview.overlaps).toEqual([{ branch: `s/${near.ref}/n`, ref: near.ref, session: live[0].name, messaged: false, files: ["long.txt"] }]);
    expect(preview.shares).toEqual([{ branch: `s/${far.ref}/f`, ref: far.ref, files: ["long.txt"], owed: false }]);
    expect(preview.next).toContain(live[0].name);
    expect(preview.next).not.toContain(live[1].name);
    const created = vi.spyOn(storeLandings, "createLanding");
    onTestFinished(() => created.mockRestore());
    const landed = await call({ repo: "app", branch: "a", what: "a", paths: preview.confirm.paths, diff: preview.confirm.diff });
    expect(landed.state).toBe("landed");
    expect(landed.overlaps.map((o: { ref: string }) => o.ref)).toEqual([near.ref]);
    expect(landed.shares).toEqual(preview.shares);
    expect(landed.next ?? "").not.toContain(live[1].name);
    const [landing] = await storeLandings.listLandings(w.product.id, "app", 5);
    const share = { branch: `s/${far.ref}/f`, ref: far.ref, files: ["long.txt"] };
    // The request keeps both, so a takeover's rerun ends with them too.
    expect(created.mock.calls[0][0].request).toMatchObject({ shares: [share], overlaps: [{ ref: near.ref, files: ["long.txt"] }] });
    expect(landing.result).toMatchObject({ shares: [share], overlaps: [{ ref: near.ref, files: ["long.txt"] }] });
  });
});

describe("a landing", () => {
  it("rebases onto main with trailers and afk's signature, fast-forwards the checkout and deletes the branch", async () => {
    const w = await world();
    commit(w.work, "a.txt", "mine\n", "Add a");
    push(w.bare, w.work, "AFK-1", "work");
    commit(w.repo.localPath, "b.txt", "theirs\n", "Main moved");

    const done = await land(w.product.id, "AFK-1", "work");
    expect(done.state).toBe("landed");
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(done.landedSha);
    const message = git(w.repo.localPath, "log", "-1", "--format=%B");
    expect(message).toContain("Afk-Todo: AFK-1");
    expect(message).toContain(`Afk-Session: ${done.sessionId}`);
    expect(git(w.repo.localPath, "cat-file", "commit", "HEAD")).toContain("gpgsig -----BEGIN SSH SIGNATURE-----");
    // An agent never poses as a person (AFK-1042): a commit that came
    // authored by a person's gitconfig is authored afk, named with its ref.
    expect(git(w.repo.localPath, "log", "-1", "--format=%an <%ae> | %cn <%ce>")).toBe("afk (AFK-1) <noreply@afk.test> | afk <noreply@afk.test>");
    expect(git(w.repo.localPath, "log", "--format=%s", "-3")).toBe("Add a\nMain moved\ninit");
    expect(git(w.bare, "for-each-ref", "refs/heads/s/")).toBe("");
    expect(git(w.bare, "rev-parse", "main")).toBe(done.landedSha);
    expect(done.result?.pushed).toMatch(/nowhere/);
  });

  it("starts on a full ceiling, holds a slot of the local cell while it runs, and gives it back at its end (AFK-2287)", async () => {
    const { setLocalCeiling } = await import("./capacity");
    const { slotHolders, slotsHeld } = await import("./slots");
    await setLocalCeiling(1);
    onTestFinished(async () => void (await setLocalCeiling(4)));
    const seen: number[] = [];
    const w = await world({}, fakePlace({ during: async () => void seen.push(slotsHeld(await slotHolders(live))) }));
    // A Do on another todo holds the only slot.
    const busy = await storeTodoWrites.createTodo(w.product.id, "Busy", { creator: "human" });
    const doRow = await storeSessions.createSession("todo", busy.id, "Do", "do");
    const live = [{ id: doRow.id, status: "running" as const }];
    expect(slotsHeld(await slotHolders(live))).toBe(1);
    commit(w.work, "a.txt", "mine\n", "Add a");
    push(w.bare, w.work, "AFK-1", "work");

    const done = await land(w.product.id, "AFK-1", "work");
    expect(done.state).toBe("landed");
    // While its checks ran, the landing held a slot beside the Do.
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen)).toEqual(new Set([2]));
    expect(slotsHeld(await slotHolders(live))).toBe(1);
  });

  it("keeps a commit afk already authored, and names the owner the work was done for (AFK-1042)", async () => {
    const w = await world();
    const sam = await storePeople.signInPerson({ issuer: "https://idp.example", subject: `sam-${Math.random()}`, name: "Sam Okafor", email: "sam@example.com" });
    const todo = await storeTodoWrites.createTodo(w.product.id, "Tips on the till", { creator: "human", person: { id: sam.id, name: sam.name } });
    const session = await storeSessions.createSession("todo", todo.id, "Do", "do");
    commit(w.work, "a.txt", "one\n", "By a person's gitconfig");
    writeFileSync(path.join(w.work, "b.txt"), "two\n");
    git(w.work, "add", "b.txt");
    git(w.work, "-c", "user.name=afk (AFK-9)", "-c", "user.email=noreply@afk.test", "commit", "-qm", "By a session told who it is");
    push(w.bare, w.work, todo.ref, "owned");
    await verifyRound(w.product, todo, session.id, "owned");

    const req = { productId: w.product.id, repoName: "app", sessionId: session.id, ref: todo.ref, todoRef: todo.ref, branch: "owned" };
    const first = await requestLanding(req);
    if (!("preview" in first)) throw new Error("the first call should only preview");
    const second = await requestLanding({ ...req, confirm: { what: "owned", ...first.preview } });
    if (!("landing" in second)) throw new Error("the confirming call should land");
    expect((await holdLanding(second.landing.id, 60_000))!.state).toBe("landed");
    expect(git(w.repo.localPath, "log", "--format=%an", "-2")).toBe(`afk (AFK-9)\nafk (${todo.ref})`);
    const message = git(w.repo.localPath, "log", "-1", "--format=%B");
    expect(message).toContain(`Afk-Todo: ${todo.ref}`);
    expect(message).toContain(`Afk-Session: ${session.id}`);
    expect(message).toContain("On-behalf-of: Sam Okafor <sam@example.com>");
    expect(message).not.toContain("Signed-off-by");
  });

  it("refuses a DCO repo's landing that carries no certification, and signs off one that does (AFK-1042)", async () => {
    const w = await world();
    await storeProducts.updateProductRepo(w.product.id, "app", { dco: true });
    commit(w.work, "a.txt", "mine\n", "Add a");
    push(w.bare, w.work, "AFK-5", "dco");
    const req = { productId: w.product.id, repoName: "app", sessionId: null, ref: "AFK-5", todoRef: "AFK-5", branch: "dco" };
    const first = await requestLanding(req);
    if (!("preview" in first)) throw new Error("the first call should only preview");
    const confirm = { what: "dco", ...first.preview };
    await expect(requestLanding({ ...req, confirm })).rejects.toThrow(/certified to DCO 1.1 by the work's owner, and this one carries no certification/);

    const second = await requestLanding({ ...req, confirm, signedOffBy: "Sam Okafor <sam@example.com>" });
    if (!("landing" in second)) throw new Error("the confirming call should land");
    expect((await holdLanding(second.landing.id, 60_000))!.state).toBe("landed");
    expect(git(w.repo.localPath, "log", "-1", "--format=%B")).toContain("Signed-off-by: Sam Okafor <sam@example.com>");
  });

  it("puts a DCO repo's certification to the todo's owner through land, and lands signed off once they certify (AFK-1042)", async () => {
    const { landTools } = await import("./tools/land");
    const { storedCards } = await import("./deferred-questions");
    const { answerStoredCard } = await import("./stored-card-answers");
    const w = await world();
    await storeProducts.updateProductRepo(w.product.id, "app", { dco: true });
    const sam = await storePeople.signInPerson({ issuer: "https://idp.example", subject: `sam-${Math.random()}`, name: "Sam Okafor", email: "sam@example.com" });
    const todo = await storeTodoWrites.createTodo(w.product.id, "Offer the fix upstream", { creator: "human", person: { id: sam.id, name: sam.name } });
    const session = await storeSessions.createSession("todo", todo.id, "Do", "do");
    commit(w.work, "a.txt", "mine\n", "Add a");
    push(w.bare, w.work, todo.ref, "up");
    await verifyRound(w.product, todo, session.id, "up");
    const land = landTools({ productId: w.product.id, sessionId: session.id }).find((t) => t.name === "land")!;
    const call = async (args: Record<string, unknown>) => JSON.parse((await land.run(args as never)) as string);

    const asked = await call({ repo: "app", branch: "up" });
    expect(asked.state).toBe("certify");
    const [card] = (await storedCards()).filter((q) => q.certifies === "app" && q.todoId === todo.id);
    expect(card).toMatchObject({ header: "Certify DCO 1.1", sessionId: session.id });
    expect(card.question).toContain("Developer Certificate of Origin 1.1");
    expect(card.question).toContain("a.txt");
    // Asked once per contribution: a second call puts nothing new.
    expect((await call({ repo: "app", branch: "up" })).state).toBe("certify");
    expect(await storeDeferredQuestions.certificationsFor(todo.id, "app")).toHaveLength(1);

    await answerStoredCard(card.id, ["Certify"], null, `person:${sam.id}`);
    const preview = await call({ repo: "app", branch: "up" });
    expect(preview.state).toBe("confirm");
    const landed = await call({ repo: "app", branch: "up", what: "up", paths: preview.confirm.paths, diff: preview.confirm.diff });
    expect(landed.state).toBe("landed");
    const message = git(w.repo.localPath, "log", "-1", "--format=%B");
    expect(message).toContain("Signed-off-by: Sam Okafor <sam@example.com>");
    expect(message).toContain("On-behalf-of: Sam Okafor <sam@example.com>");
  });

  it("lands nothing of a todo whose owner didn't certify it (AFK-1042)", async () => {
    const { landTools } = await import("./tools/land");
    const { answerStoredCard } = await import("./stored-card-answers");
    const w = await world();
    await storeProducts.updateProductRepo(w.product.id, "app", { dco: true });
    const sam = await storePeople.signInPerson({ issuer: "https://idp.example", subject: `sam-${Math.random()}`, name: "Sam Okafor" });
    const todo = await storeTodoWrites.createTodo(w.product.id, "Offer it upstream", { creator: "human", person: { id: sam.id, name: sam.name } });
    const session = await storeSessions.createSession("todo", todo.id, "Do", "do");
    commit(w.work, "a.txt", "mine\n", "Add a");
    push(w.bare, w.work, todo.ref, "up");
    await verifyRound(w.product, todo, session.id, "up");
    const land = landTools({ productId: w.product.id, sessionId: session.id }).find((t) => t.name === "land")!;
    const call = async (args: Record<string, unknown>) => JSON.parse((await land.run(args as never)) as string);
    await call({ repo: "app", branch: "up" });
    const [q] = await storeDeferredQuestions.certificationsFor(todo.id, "app");
    await answerStoredCard(q.id, ["Don't certify"], null, `person:${sam.id}`);
    expect(await call({ repo: "app", branch: "up" })).toMatchObject({ state: "declined", declinedBy: "Sam Okafor" });
  });

  it("says nothing landed when main already carries the branch", async () => {
    const w = await world();
    push(w.bare, w.work, "AFK-2", "same");
    expect((await land(w.product.id, "AFK-2", "same")).state).toBe("nothing");
  });

  it("ends nothing, with no empty commit, for a change main already carries by another commit (AFK-2273)", async () => {
    const w = await world({ "shared.txt": "one\ntwo\nthree\n" });
    git(w.work, "pull", "-q");
    git(w.work, "checkout", "-q", "-b", "first");
    commit(w.work, "shared.txt", "one\nMINE\nthree\n", "Mine");
    push(w.bare, w.work, "AFK-6", "first");
    // The same change redone with more beside it, as a rebase onto a moved main makes it, lands first.
    git(w.work, "checkout", "-q", "-B", "redo", "origin/main");
    commit(w.work, "shared.txt", "one\nMINE\nthree\nfour\n", "Mine, redone");
    push(w.bare, w.work, "AFK-6", "redo");
    expect((await land(w.product.id, "AFK-6", "redo")).state).toBe("landed");
    const tip = git(w.repo.localPath, "rev-parse", "HEAD");

    // The first branch's landing asked again, once its change is on main.
    const again = await land(w.product.id, "AFK-6", "first");
    expect(again.state).toBe("nothing");
    expect(again.landedSha).toBe(tip);
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(tip);
    expect(git(w.bare, "rev-parse", "main")).toBe(tip);
  });

  it("drops a commit main already carries by another, and lands the rest on main's own tip, stamped once (AFK-2273)", async () => {
    const w = await world({ "shared.txt": "one\ntwo\nthree\n" });
    git(w.work, "pull", "-q");
    commit(w.work, "shared.txt", "one\nMINE\nthree\n", "Mine");
    commit(w.work, "rest.txt", "rest\n", "The rest");
    push(w.bare, w.work, "AFK-7", "part");
    commit(w.repo.localPath, "shared.txt", "one\nMINE\nthree\nfour\n", "Mine, redone");
    const tip = git(w.repo.localPath, "rev-parse", "HEAD");

    const done = await land(w.product.id, "AFK-7", "part");
    expect(done.state).toBe("landed");
    expect(git(w.repo.localPath, "log", "--format=%s", "-3")).toBe("The rest\nMine, redone\nadd shared.txt");
    expect(git(w.repo.localPath, "rev-parse", "HEAD~1")).toBe(tip);
    const message = git(w.repo.localPath, "log", "-1", "--format=%B");
    expect(message.match(/Afk-Todo: AFK-7/g)).toHaveLength(1);
  });

  it("hands back a conflict naming the files and the commits on main it met", async () => {
    const w = await world({ "shared.txt": "base\n" });
    git(w.work, "pull", "-q");
    commit(w.work, "shared.txt", "mine\n", "Mine");
    push(w.bare, w.work, "AFK-3", "clash");
    commit(w.repo.localPath, "shared.txt", "theirs\n", "Theirs\n\nAfk-Todo: AFK-99\nAfk-Session: other");

    const done = await land(w.product.id, "AFK-3", "clash");
    expect(done.state).toBe("conflict");
    const conflict = done.result?.conflict as { files: string[]; applying: { subject: string }; met: { subject: string; todo: string; session: string }[] };
    expect(conflict.files).toEqual(["shared.txt"]);
    expect(conflict.applying.subject).toBe("Mine");
    expect(conflict.met).toEqual([expect.objectContaining({ subject: "Theirs", todo: "AFK-99", session: "other" })]);
    expect(git(w.repo.localPath, "log", "-1", "--format=%s")).toBe("Theirs");
    // The branch stays for the session to rebase.
    expect(git(w.bare, "for-each-ref", "--format=%(refname)", "refs/heads/s/")).toBe("refs/heads/s/AFK-3/clash");
  });

  it("refuses a branch cut before main was re-rooted, so the old history is never replayed onto it (AFK-1045)", async () => {
    const w = await world();
    git(w.work, "pull", "-q");
    commit(w.work, "old.txt", "cut from the old history\n", "Old base");
    git(w.work, "branch", "stale-base");
    // main re-rooted: one fresh commit with main's tree, as afk was published.
    const root = git(w.repo.localPath, ...AUTHOR, "commit-tree", "HEAD^{tree}", "-m", "root");
    git(w.repo.localPath, "reset", "-q", "--hard", root);
    await prepareBare(w.bare, w.repo.localPath);
    push(w.bare, w.work, "AFK-5", "stale");
    const req = { productId: w.product.id, repoName: "app", sessionId: null, ref: "AFK-5", todoRef: "AFK-5", branch: "stale" };
    await expect(requestLanding(req)).rejects.toThrow(/shares no history with main, which was re-rooted since you cut it: re-cut it from main/);
    expect(git(w.repo.localPath, "rev-list", "--count", "main")).toBe("1");

    // Re-cut, but with the old history merged back in: a root in its range, refused the same way.
    git(w.work, "fetch", "-q", "origin");
    git(w.work, "checkout", "-q", "-b", "merged", "origin/main");
    git(w.work, ...AUTHOR, "merge", "-q", "--allow-unrelated-histories", "-m", "Merge the old history", "stale-base");
    push(w.bare, w.work, "AFK-5", "merged");
    await expect(requestLanding({ ...req, branch: "merged" })).rejects.toThrow(/shares no history with main/);
    git(w.work, "checkout", "-q", "stale-base");

    // Re-cut from the new main, it lands.
    git(w.work, "fetch", "-q", "origin");
    git(w.work, ...AUTHOR, "rebase", "-q", "--onto", "origin/main", "HEAD~1");
    push(w.bare, w.work, "AFK-5", "recut");
    expect((await land(w.product.id, "AFK-5", "recut")).state).toBe("landed");
    expect(git(w.repo.localPath, "rev-list", "--count", "main")).toBe("2");
  });

  it("refuses a repo not on the lander, and a branch afk's remote doesn't have", async () => {
    const w = await world();
    await expect(requestLanding({ productId: w.product.id, repoName: "app", sessionId: null, ref: "AFK-4", todoRef: null, branch: "nope" })).rejects.toThrow(
      /has no s\/AFK-4\/nope: push your branch there first/,
    );
    await storeProducts.updateProductRepo(w.product.id, "app", { lander: false });
    await expect(requestLanding({ productId: w.product.id, repoName: "app", sessionId: null, ref: "AFK-4", todoRef: null, branch: "nope" })).rejects.toThrow(
      /does not land through the lander/,
    );
  });
});

describe("the subject cap (AFK-2218)", () => {
  /** A subject of exactly `n` characters, ending in `tail`. */
  const subject = (n: number, tail = "") => `${"s".repeat(n - [...tail].length)}${tail}`;
  const req = (w: Awaited<ReturnType<typeof world>>, ref: string, branch: string) => ({
    productId: w.product.id,
    repoName: "app",
    sessionId: null,
    ref,
    todoRef: ref,
    branch,
  });

  it("lands a subject of 72 characters", async () => {
    const w = await world();
    commit(w.work, "a.txt", "a\n", subject(72));
    push(w.bare, w.work, "AFK-6", "fits");
    expect((await land(w.product.id, "AFK-6", "fits")).state).toBe("landed");
  });

  it("names a subject of 73 at the first call, refuses it at the confirming one, and lands it reworded", async () => {
    const w = await world();
    commit(w.work, "b.txt", "b\n", subject(73));
    commit(w.work, "c.txt", "c\n", "A short tip");
    push(w.bare, w.work, "AFK-6", "long");
    const main = git(w.repo.localPath, "rev-parse", "HEAD");
    const first = await requestLanding(req(w, "AFK-6", "long"));
    if (!("preview" in first)) throw new Error("the first call should only preview");
    const sha = git(w.work, "rev-parse", "--short", "HEAD~1");
    expect(first.longSubjects).toEqual([{ sha, subject: subject(73), length: 73 }]);
    const { paths, diff } = first.preview;
    await expect(requestLanding({ ...req(w, "AFK-6", "long"), confirm: { what: "land long", paths, diff } })).rejects.toThrow(
      new RegExp(`A commit on this branch carries a subject over 72 characters.*${sha} \\(73 characters\\).*Nothing landed, and main didn't move.*git commit --amend.*git rebase --exec.*Interactive rebase isn't open to a session`),
    );
    expect(await storeLandings.listLandings(w.product.id, "app", 5)).toHaveLength(0);
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(main);

    // Reworded as one commit, it lands.
    git(w.work, "reset", "-q", "--soft", "HEAD~2");
    git(w.work, ...AUTHOR, "commit", "-qm", `${subject(72)}\n\nThe detail goes in the body, ${"however long it runs, ".repeat(10)}`);
    push(w.bare, w.work, "AFK-6", "long");
    expect((await land(w.product.id, "AFK-6", "long")).state).toBe("landed");
  });

  it("counts a multibyte character as one, and reads only the first line", async () => {
    const w = await world();
    // 72 characters, more than 72 bytes, over a long body.
    expect(Buffer.byteLength(subject(72, " — the · end"))).toBeGreaterThan(72);
    commit(w.work, "a.txt", "a\n", `${subject(72, " — the · end")}\n\n${"A body line. ".repeat(20)}`);
    push(w.bare, w.work, "AFK-7", "wide");
    const fits = await requestLanding(req(w, "AFK-7", "wide"));
    expect("preview" in fits && fits.longSubjects).toEqual([]);

    commit(w.work, "b.txt", "b\n", subject(73, "—"));
    push(w.bare, w.work, "AFK-7", "wider");
    const first = await requestLanding(req(w, "AFK-7", "wider"));
    expect("preview" in first && first.longSubjects.map((l) => l.length)).toEqual([73]);
  });

  it("refuses an over-long subject from no session too, as the release train and a person's Install now land", async () => {
    const w = await world();
    commit(w.work, "a.txt", "a\n", `Revert "${subject(70)}"`);
    push(w.bare, w.work, "AFK-8", "revert");
    const first = await requestLanding(req(w, "AFK-8", "revert"));
    if (!("preview" in first)) throw new Error("the first call should only preview");
    const { paths, diff } = first.preview;
    await expect(requestLanding({ ...req(w, "AFK-8", "revert"), confirm: { what: "revert", paths, diff } })).rejects.toThrow(/over 72 characters/);
  });

  it("refuses a Do's Verify until they're reworded", async () => {
    const w = await world();
    const { askVerify } = await import("./verify");
    const todo = await storeTodoWrites.createTodo(w.product.id, "Change a", { creator: "human" });
    const session = await storeSessions.createSession("todo", todo.id, "Do", "do");
    commit(w.work, "a.txt", "a\n", subject(80));
    push(w.bare, w.work, todo.ref, "work");
    const refused = await askVerify(w.product, (await storeProducts.getTodo(todo.id))!, session.id, { repo: "app", branch: "work", proof: "ran it" }, secretsOfBranch, codeHealthOfBranch);
    expect(refused).toMatch(/A commit on this branch carries a subject over 72 characters.*\(80 characters\).*No Verify was asked for.*ask for your Verify again/);
    expect(await storeVerifications.verificationsOf(todo.id)).toEqual([]);

    git(w.work, ...AUTHOR, "commit", "-q", "--amend", "-m", subject(72));
    push(w.bare, w.work, todo.ref, "work");
    expect((await verifyRound(w.product, todo, session.id, "work")).state).toBe("passed");
  });

  it("names them on land's first call, where it says to reword before confirming", async () => {
    const w = await world();
    const { landTools } = await import("./tools/land");
    const role = await storeSessions.createSession("product", w.product.id, "Role", "tech_lead");
    commit(w.work, "a.txt", "a\n", subject(73));
    push(w.bare, w.work, role.ref ?? role.id, "work");
    const tool = landTools({ productId: w.product.id, sessionId: role.id }).find((t) => t.name === "land")!;
    const first = JSON.parse((await tool.run({ repo: "app", branch: "work" } as never)) as string);
    expect(first.state).toBe("confirm");
    expect(first.longSubjects).toEqual([expect.objectContaining({ length: 73 })]);
    expect(first.next).toMatch(/^Nothing has landed\. This commit's subject runs past 72 characters, and the confirming call refuses it: .*Then call land again for a fresh preview\.$/);
  });
});

describe("a conflict heard before its turn (AFK-2279)", () => {
  type Conflict = { files: string[]; applying: { subject: string }; met: { subject: string; todo: string | null }[] };
  const CHECKS = { ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: echo fine\n", "shared.txt": "one\ntwo\nthree\n" };

  /** A branch of its own off main as the work clone last fetched it. */
  function branchOff(w: Awaited<ReturnType<typeof world>>, name: string, file: string, text: string, message: string) {
    git(w.work, "fetch", "-q", "origin");
    git(w.work, "checkout", "-q", "-B", name, "origin/main");
    commit(w.work, file, text, message);
  }

  /** `land`'s confirming call, without waiting for the landing to end. */
  async function confirmed(productId: string, ref: string, branch: string) {
    const req = { productId, repoName: "app", sessionId: null, ref, todoRef: ref, branch };
    const first = await requestLanding(req);
    if (!("preview" in first)) throw new Error("the first call should only preview");
    const second = await requestLanding({ ...req, confirm: { what: `land ${branch}`, paths: first.preview.paths, diff: first.preview.diff } });
    if (!("landing" in second)) throw new Error("the confirming call should land");
    return { preview: first, landing: second.landing };
  }

  it("answers both calls with the conflict at once, never queueing, carrying what a conflict at its turn carries", async () => {
    const place = fakePlace();
    const w = await world(CHECKS, place);
    branchOff(w, "clash", "shared.txt", "one\nMINE\nthree\n", "Mine");
    push(w.bare, w.work, "AFK-3", "clash");
    commit(w.repo.localPath, "shared.txt", "one\nTHEIRS\nthree\n", "Theirs\n\nAfk-Todo: AFK-99\nAfk-Session: other");

    const { preview, landing } = await confirmed(w.product.id, "AFK-3", "clash");
    expect((preview as { conflict?: Conflict }).conflict).toMatchObject({ files: ["shared.txt"], applying: { subject: "Mine" }, met: [{ subject: "Theirs", todo: "AFK-99" }] });
    expect(landing.state).toBe("conflict");
    expect(landing.result).toMatchObject({
      what: "land clash",
      caught: "when land was called, without queueing",
      conflict: { files: ["shared.txt"], applying: { subject: "Mine" }, met: [{ subject: "Theirs", todo: "AFK-99", session: "other" }] },
      next: expect.stringMatching(/^Main moved under shared\.txt\./),
    });
    expect(landing.endedAt).not.toBeNull();
    expect(place.asked).toEqual([]);
    expect(git(w.repo.localPath, "log", "-1", "--format=%s")).toBe("Theirs");
    expect(git(w.bare, "for-each-ref", "--format=%(refname)", "refs/heads/s/")).toBe("refs/heads/s/AFK-3/clash");
  });

  it("says so on land's preview, offering nothing to confirm", async () => {
    const { landTools } = await import("./tools/land");
    const w = await world(CHECKS);
    const explorer = await storeSessions.createSession("product", w.product.id, "Explore");
    branchOff(w, "clash", "shared.txt", "one\nMINE\nthree\n", "Mine");
    push(w.bare, w.work, explorer.ref!, "clash");
    commit(w.repo.localPath, "shared.txt", "one\nTHEIRS\nthree\n", "Theirs");
    const tool = landTools({ productId: w.product.id, sessionId: explorer.id }).find((t) => t.name === "land")!;
    const got = JSON.parse((await tool.run({ repo: "app", branch: "clash" } as never)) as string);
    expect(got).toMatchObject({ state: "conflict", conflict: { files: ["shared.txt"] } });
    expect(got.confirm).toBeUndefined();
    expect(got.next).toMatch(/^Nothing has landed, and it can't as it stands/);
    expect(await storeLandings.listLandings(w.product.id, "app")).toEqual([]);
  });

  it("catches a conflict only an earlier commit meets, which a merge of the two tips misses", async () => {
    const w = await world(CHECKS);
    // The branch changes a line and then puts it back, so its tip agrees with main's.
    branchOff(w, "undone", "shared.txt", "one\nMINE\nthree\n", "Change two");
    commit(w.work, "shared.txt", "one\ntwo\nthree\n", "Put two back");
    commit(w.work, "other.txt", "x\n", "Add other");
    push(w.bare, w.work, "AFK-4", "undone");
    commit(w.repo.localPath, "shared.txt", "one\nTHEIRS\nthree\n", "Theirs");
    expect(execFileSync("git", ["merge-tree", "--write-tree", "main", "s/AFK-4/undone"], { cwd: w.bare }).toString()).toMatch(/^[0-9a-f]{40}\n?$/);

    const { landing } = await confirmed(w.product.id, "AFK-4", "undone");
    expect(landing.state).toBe("conflict");
    expect(landing.result?.conflict).toMatchObject({ files: ["shared.txt"], applying: { subject: "Change two" } });
  });

  it("lands a branch carrying a patch main already has, as the rebase drops it", async () => {
    const w = await world(CHECKS);
    branchOff(w, "picked", "shared.txt", "one\nSAME\nthree\n", "Same change");
    commit(w.work, "mine.txt", "mine\n", "Mine");
    push(w.bare, w.work, "AFK-5", "picked");
    // Main took the same patch by another commit, then changed the line again.
    commit(w.repo.localPath, "shared.txt", "one\nSAME\nthree\n", "Same change, landed first");
    commit(w.repo.localPath, "shared.txt", "one\nSAME\nthree\nfour\n", "Then four");

    const { landing } = await confirmed(w.product.id, "AFK-5", "picked");
    expect(landing.state).toBe("queued");
    expect((await holdLanding(landing.id, 60_000))?.state).toBe("landed");
    expect(git(w.repo.localPath, "log", "--format=%s", "-1")).toBe("Mine");
  });

  it("ends a queued landing on the conflict as soon as main moves under it, before its turn, and lands the rest", async () => {
    // Each landing's check holds until its case lets it go.
    const gates = new Map<string, { reached: () => void; at: Promise<void>; release: () => void; held: Promise<void> }>();
    const gate = (id: string) => {
      if (!gates.has(id)) {
        let reached!: () => void;
        let release!: () => void;
        const at = new Promise<void>((r) => (reached = r));
        const held = new Promise<void>((r) => (release = r));
        gates.set(id, { reached, at, release, held });
      }
      return gates.get(id)!;
    };
    const ran: string[] = [];
    const place = fakePlace({
      during: async (ctx) => {
        if (!ctx.landingId) return;
        ran.push(ctx.landingId);
        gate(ctx.landingId).reached();
        await gate(ctx.landingId).held;
      },
    });
    const w = await world(CHECKS, place);
    branchOff(w, "first", "shared.txt", "one\nFIRST\nthree\n", "First");
    push(w.bare, w.work, "AFK-6", "first");
    branchOff(w, "second", "second.txt", "second\n", "Second");
    push(w.bare, w.work, "AFK-7", "second");
    branchOff(w, "third", "shared.txt", "one\nTHIRD\nthree\n", "Third");
    push(w.bare, w.work, "AFK-8", "third");

    const first = (await confirmed(w.product.id, "AFK-6", "first")).landing;
    await gate(first.id).at;
    const second = (await confirmed(w.product.id, "AFK-7", "second")).landing;
    // Main hasn't moved yet, so the third rebases cleanly and queues.
    const third = (await confirmed(w.product.id, "AFK-8", "third")).landing;
    expect(third.state).toBe("queued");

    gate(first.id).release();
    expect((await holdLanding(first.id, 60_000))?.state).toBe("landed");
    const ended = await holdLanding(third.id, 10_000);
    expect(ended?.state).toBe("conflict");
    expect(ended?.result).toMatchObject({
      what: "land third",
      caught: "when main moved, before its turn",
      conflict: { files: ["shared.txt"], applying: { subject: "Third" }, met: [{ subject: "First", todo: "AFK-6" }] },
    });
    // The second still holds its turn: the third ended without one.
    await gate(second.id).at;
    expect((await storeLandings.getLanding(second.id))?.state).toBe("running");
    gate(second.id).release();
    expect((await holdLanding(second.id, 60_000))?.state).toBe("landed");
    await new Promise((r) => setTimeout(r, 100));
    expect([...new Set(ran)]).toEqual([first.id, second.id]);
    expect((await storeLandings.getLanding(third.id))?.state).toBe("conflict");
  });
});

describe("an incident's landing first (AFK-4073)", () => {
  /** Each landing's check holds until its case lets it go; `ran` is the order the lander took them. */
  function gated() {
    const gates = new Map<string, { reached: () => void; at: Promise<void>; release: () => void; held: Promise<void> }>();
    const gate = (id: string) => {
      if (!gates.has(id)) {
        let reached!: () => void;
        let release!: () => void;
        const at = new Promise<void>((r) => (reached = r));
        const held = new Promise<void>((r) => (release = r));
        gates.set(id, { reached, at, release, held });
      }
      return gates.get(id)!;
    };
    const ran: string[] = [];
    const place = fakePlace({
      during: async (ctx) => {
        if (!ctx.landingId) return;
        if (!ran.includes(ctx.landingId)) ran.push(ctx.landingId);
        gate(ctx.landingId).reached();
        await gate(ctx.landingId).held;
      },
    });
    return { gate, ran, place };
  }

  /** A todo of the world's product with a branch of its own off main, pushed under its ref, and its landing confirmed. */
  async function queued(w: Awaited<ReturnType<typeof world>>, title: string) {
    const todo = await storeTodoWrites.createTodo(w.product.id, title, { creator: "human" });
    git(w.work, "fetch", "-q", "origin");
    git(w.work, "checkout", "-q", "-B", todo.ref, "origin/main");
    commit(w.work, `${todo.ref}.txt`, `${title}\n`, title);
    push(w.bare, w.work, todo.ref, "work");
    const req = { productId: w.product.id, repoName: "app", sessionId: null, ref: todo.ref, todoRef: todo.ref, branch: "work" };
    const first = await requestLanding(req);
    if (!("preview" in first)) throw new Error("the first call should only preview");
    const second = await requestLanding({ ...req, confirm: { what: title, paths: first.preview.paths, diff: first.preview.diff } });
    if (!("landing" in second)) throw new Error("the confirming call should land");
    return { todo, landing: second.landing };
  }

  /** Let each landing go as it is reached, in the order the lander takes them, until all have landed. */
  async function drain(g: ReturnType<typeof gated>, count: number) {
    for (let i = 0; i < count; i++) {
      await vi.waitFor(() => expect(g.ran.length).toBeGreaterThan(i), { timeout: 30_000 });
      g.gate(g.ran[i]!).release();
      expect((await holdLanding(g.ran[i]!, 60_000))?.state).toBe("landed");
    }
  }

  it("takes an incident's landing next, ahead of ordinary ones queued before it, never interrupting the one running", async () => {
    const g = gated();
    const w = await world({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: echo fine\n" }, g.place);
    const running = await queued(w, "Running");
    await g.gate(running.landing.id).at;
    const plain = [await queued(w, "Plain one"), await queued(w, "Plain two"), await queued(w, "Plain three")];
    const incident = await queued(w, "The fix");
    await storeProducts.setTodoIncident(BY_PLATFORM, incident.todo.id, "prd returns 502");

    // Its turn reads as next, on land's report and Activity's card alike.
    expect((await landingReport((await storeLandings.getLanding(incident.landing.id))!)).ahead).toBe(1);
    expect((await landingReport((await storeLandings.getLanding(plain[0]!.landing.id))!)).ahead).toBe(2);
    const { landingsOnBoard } = await import("./landing-read");
    const onCard = { id: incident.todo.id, state: "open", waitOn: { kind: "landing", landingId: incident.landing.id } };
    const card = (await landingsOnBoard([onCard] as never, () => w.product)).get(incident.todo.id);
    expect(card).toMatchObject({ state: "queued", ahead: 1 });

    // The running landing is left to finish; an incident arriving meanwhile only waits.
    await new Promise((r) => setTimeout(r, 200));
    expect(g.ran).toEqual([running.landing.id]);
    expect((await storeLandings.getLanding(running.landing.id))?.state).toBe("running");
    await drain(g, 5);
    expect(g.ran).toEqual([running, incident, ...plain].map((x) => x.landing.id));
    // Each was checked on main as it landed: main carries all five, the incident's second.
    expect(git(w.repo.localPath, "log", "--format=%s", "-5").split("\n").reverse()).toEqual(["Running", "The fix", "Plain one", "Plain two", "Plain three"]);
  });

  it("takes two incidents' landings in the order of their marks, both ahead of ordinary ones queued earlier", async () => {
    const g = gated();
    const w = await world({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: echo fine\n" }, g.place);
    const running = await queued(w, "Running");
    await g.gate(running.landing.id).at;
    const plain = await queued(w, "Plain");
    const later = await queued(w, "Marked later");
    const earlier = await queued(w, "Marked earlier");
    await storeProducts.setTodoIncident(BY_PLATFORM, earlier.todo.id, "stg is down");
    await new Promise((r) => setTimeout(r, 5));
    await storeProducts.setTodoIncident(BY_PLATFORM, later.todo.id, "prd is down");

    expect((await landingReport((await storeLandings.getLanding(earlier.landing.id))!)).ahead).toBe(1);
    expect((await landingReport((await storeLandings.getLanding(later.landing.id))!)).ahead).toBe(2);
    expect((await landingReport((await storeLandings.getLanding(plain.landing.id))!)).ahead).toBe(3);
    await drain(g, 4);
    expect(g.ran).toEqual([running, earlier, later, plain].map((x) => x.landing.id));
  });

  it("takes the tech lead's fix for a check red on main ahead of an incident's and the plain ones queued before it (AFK-8433)", async () => {
    const g = gated();
    const w = await world({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: echo fine\n  charts: echo fine\n" }, g.place);
    const running = await queued(w, "Running");
    await g.gate(running.landing.id).at;
    const plain = [await queued(w, "Plain one"), await queued(w, "Plain two")];
    const incident = await queued(w, "The incident");
    await storeProducts.setTodoIncident(BY_PLATFORM, incident.todo.id, "prd returns 502");
    // `charts` failed at the newest landing that ran it to a verdict.
    const red = await storeLandings.startCheckRun({ productId: w.product.id, repoName: "app", landingId: plain[0]!.landing.id, name: "charts", trigger: "land", sha: "a" });
    await storeLandings.finishCheckRun(red.id, "failed", "charts: 1 failed");

    const lead = await storeSessions.createSession("product", w.product.id, "Tech lead", "tech_lead");
    git(w.work, "fetch", "-q", "origin");
    git(w.work, "checkout", "-q", "-B", "charts-root", "origin/main");
    commit(w.work, "charts.txt", "fixed\n", "The red check's fix");
    push(w.bare, w.work, lead.ref!, "charts-root");
    const req = { productId: w.product.id, repoName: "app", sessionId: lead.id, ref: lead.ref!, todoRef: null, branch: "charts-root" };
    await expect(requestLanding({ ...req, fixes: "chart" })).rejects.toThrow(`main's .afk/checks.yaml in app declares no check "chart"; its checks are ok, charts`);
    await expect(requestLanding({ ...req, fixes: "ok" })).rejects.toThrow(/"ok" isn't red on app's landings/);
    await expect(requestLanding({ ...req, sessionId: null, fixes: "charts" })).rejects.toThrow(/only this product's tech lead/);
    const first = await requestLanding({ ...req, fixes: "charts" });
    if (!("preview" in first)) throw new Error("the first call should only preview");
    const second = await requestLanding({ ...req, fixes: "charts", confirm: { what: "Fix charts", paths: first.preview.paths, diff: first.preview.diff } });
    if (!("landing" in second)) throw new Error("the confirming call should land");
    const fix = second.landing;

    expect((await landingReport((await storeLandings.getLanding(fix.id))!)).ahead).toBe(1);
    expect((await landingReport((await storeLandings.getLanding(incident.landing.id))!)).ahead).toBe(2);
    expect((await landingReport((await storeLandings.getLanding(plain[0]!.landing.id))!)).ahead).toBe(3);

    await drain(g, 5);
    expect(g.ran).toEqual([running.landing.id, fix.id, incident.landing.id, ...plain.map((x) => x.landing.id)]);
  });
});

describe("a re-ask after a conflict keeps its place (AFK-5118)", () => {
  it("lands the re-ask behind the landings asked before its first ask and ahead of those asked after", async () => {
    const gates = new Map<string, { reached: () => void; at: Promise<void>; release: () => void; held: Promise<void> }>();
    const gate = (id: string) => {
      if (!gates.has(id)) {
        let reached!: () => void;
        let release!: () => void;
        const at = new Promise<void>((r) => (reached = r));
        const held = new Promise<void>((r) => (release = r));
        gates.set(id, { reached, at, release, held });
      }
      return gates.get(id)!;
    };
    const ran: string[] = [];
    const place = fakePlace({
      during: async (ctx) => {
        if (!ctx.landingId) return;
        if (!ran.includes(ctx.landingId)) ran.push(ctx.landingId);
        gate(ctx.landingId).reached();
        await gate(ctx.landingId).held;
      },
    });
    const w = await world({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: echo fine\n", "shared.txt": "one\ntwo\nthree\n" }, place);
    const ask = async (ref: string, branch: string, file: string, text: string, message: string, base = "origin/main") => {
      git(w.work, "fetch", "-q", "origin");
      git(w.work, "checkout", "-q", "-B", `${ref}-${branch}`, base);
      commit(w.work, file, text, message);
      push(w.bare, w.work, ref, branch);
      const req = { productId: w.product.id, repoName: "app", sessionId: null, ref, todoRef: ref, branch };
      const first = await requestLanding(req);
      if (!("preview" in first)) throw new Error("the first call should only preview");
      const second = await requestLanding({ ...req, confirm: { what: message, paths: first.preview.paths, diff: first.preview.diff } });
      if (!("landing" in second)) throw new Error("the confirming call should land");
      return second.landing;
    };

    const running = await ask("AFK-10", "run", "shared.txt", "one\nRUN\nthree\n", "Running");
    await gate(running.id).at;
    const before = await ask("AFK-11", "before", "before.txt", "b\n", "Before");
    // Asked on main as it was, so it rebases cleanly now and conflicts once the running one lands.
    const clash = await ask("AFK-12", "clash", "shared.txt", "one\nCLASH\nthree\n", "Clash");
    const after = await ask("AFK-13", "after", "after.txt", "a\n", "After");
    expect(clash.state).toBe("queued");

    gate(running.id).release();
    expect((await holdLanding(running.id, 60_000))?.state).toBe("landed");
    const ended = await holdLanding(clash.id, 10_000);
    expect(ended?.state).toBe("conflict");
    expect(ended?.result?.next).toMatch(/keeps this one's place in the queue/);
    await gate(before.id).at;

    // Its Do rebases onto main, resolves, pushes the same branch and asks again.
    git(w.work, "fetch", "-q", "origin");
    git(w.work, "checkout", "-q", "-B", "AFK-12-clash", "origin/main");
    const again = await ask("AFK-12", "clash", "shared.txt", "one\nRUN CLASH\nthree\n", "Clash, rebased", "origin/main");
    expect(again.state).toBe("queued");
    expect(again.askedAt).toBe(clash.askedAt);
    const report = await landingReport((await storeLandings.getLanding(again.id))!);
    expect(report.ahead).toBe(1);
    expect((await landingReport((await storeLandings.getLanding(after.id))!)).ahead).toBe(2);
    const { landingView } = await import("./landing-read");
    const view = await landingView(again.id, async () => w.product);
    expect(view?.queue?.ahead.map((n) => n.ref)).toEqual(["AFK-11"]);

    for (const id of [before.id, again.id, after.id]) {
      await vi.waitFor(() => expect(ran).toContain(id), { timeout: 30_000 });
      gate(id).release();
      expect((await holdLanding(id, 60_000))?.state).toBe("landed");
    }
    expect(ran).toEqual([running.id, before.id, again.id, after.id]);
    expect(git(w.repo.localPath, "log", "--format=%s", "-4").split("\n").reverse()).toEqual(["Running", "Before", "Clash, rebased", "After"]);
  });
});

/**
 * A place whose checks of main's file each hold until the case lets that
 * landing's run go, the lander's own (run on a tree of their own) passing at once:
 * `runs` is every run of each landing, with the commit it checked and the
 * main it was checked on, in the order they began, and `fails` the
 * landings whose checks fail.
 */
function train() {
  const runs: { id: string; sha: string; on: string; checks: string[]; changed?: string[]; release: () => void }[] = [];
  const fails = new Set<string>();
  /** The landings whose check hands back gen/out.txt, which it regenerates: `gen`'s only, where the file has one. */
  const handsBack = new Set<string>();
  /** The report each check by name reads, on every landing's run of it. */
  const reports = new Map<string, string>();
  /**
   * Where each landing's pods stand as its cell says (AFK-4435), placed
   * unless the case says otherwise; `silent` is an agent that says nothing.
   */
  const rooms = new Map<string, PodRoom | "silent">();
  /** Each landing's seat on its train, once its checks begin. */
  const seats = new Map<string, TrainSeat>();
  /** Whether its cell's agent said it has a checks pool (AFK-5387), as Dev Squad's does. */
  const pool = { said: true };
  const place: CheckPlace = {
    ...fakePlace(),
    where: "cell",
    byRoom: async () => (pool.said ? "cell-1" : null),
    run: async (ctx, _file, checks) => {
      const mine = ctx.landingId && !ctx.tree;
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      if (mine && ctx.train) {
        seats.set(ctx.landingId!, ctx.train);
        ctx.train.checking(checks.map((c) => c.name));
        const room = rooms.get(ctx.landingId!) ?? "placed";
        for (const c of checks) ctx.train.pod(c.name, room === "silent" ? "asked" : room);
      }
      if (mine) runs.push({ id: ctx.landingId!, sha: ctx.sha, on: ctx.mainSha, checks: checks.map((c) => c.name), changed: ctx.changed, release });
      if (mine) await held;
      if (mine) for (const c of checks) ctx.train?.pod(c.name, "ended");
      return await Promise.all(
        checks.map((c) =>
          recorded(ctx, c.name, async () => {
            const back = mine && handsBack.has(ctx.landingId!) && (c.name === "gen" || !checks.some((k) => k.name === "gen")) ? mkdtempSync(path.join(sandbox.home, "handback-")) : null;
            if (back) {
              mkdirSync(path.join(back, "files", "gen"), { recursive: true });
              writeFileSync(path.join(back, "files", "gen", "out.txt"), "regenerated\n");
            }
            const report = reports.get(c.name);
            return { name: c.name, state: mine && fails.has(ctx.landingId!) ? ("failed" as const) : ("passed" as const), output: "ran nowhere", ...(back ? { handedBack: back } : {}), ...(report ? { report: { text: report } } : {}) };
          }),
        ),
      );
    },
  };
  const runsOf = (id: string) => runs.filter((r) => r.id === id);
  /** Until `n` runs of the landing have begun. */
  const begun = async (id: string, n = 1) => await vi.waitFor(() => expect(runsOf(id).length).toBeGreaterThanOrEqual(n), { timeout: 30_000 });
  return { runs, runsOf, fails, handsBack, reports, rooms, seats, pool, begun, place };
}

/** A landing of its own todo, off main, changing `file`, confirmed. */
async function queued(w: Awaited<ReturnType<typeof world>>, title: string, file = `${title.replace(/\W+/g, "-")}.txt`) {
  const todo = await storeTodoWrites.createTodo(w.product.id, title, { creator: "human" });
  git(w.work, "fetch", "-q", "origin");
  git(w.work, "checkout", "-q", "-B", todo.ref, "origin/main");
  commit(w.work, file, `${title}\n`, title);
  push(w.bare, w.work, todo.ref, "work");
  const req = { productId: w.product.id, repoName: "app", sessionId: null, ref: todo.ref, todoRef: todo.ref, branch: "work" };
  const first = await requestLanding(req);
  if (!("preview" in first)) throw new Error("the first call should only preview");
  const second = await requestLanding({ ...req, confirm: { what: title, paths: first.preview.paths, diff: first.preview.diff } });
  if (!("landing" in second)) throw new Error("the confirming call should land");
  return second.landing.id;
}

/** The held train place and a landing queued on it, for the train's cases. */
const trainKit = () => ({ train, queued });

describe("landings checked on main plus those ahead of them (AFK-2437)", () => {

  const checksFile = (depth: number) => `depth: ${depth}\nimage: alpine:3\nchecks:\n  ok: echo fine\n`;
  const subjects = (w: { repo: { localPath: string } }, n: number) => git(w.repo.localPath, "log", "--format=%s", `-${n}`).split("\n").reverse();

  it("checks three on overlapping runs, each on main plus those ahead, and lands them in order, each as checked", async () => {
    const t = train();
    const w = await world({ ".afk/checks.yaml": checksFile(3) }, t.place);
    const start = git(w.repo.localPath, "rev-parse", "HEAD");
    const [a, b, c] = [await queued(w, "One"), await queued(w, "Two"), await queued(w, "Three")];
    // All three are checked at once, none yet landed.
    for (const id of [a, b, c]) await t.begun(id);
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(start);
    // Each on main plus the candidates ahead of it.
    expect(t.runsOf(a)[0].on).toBe(start);
    expect(t.runsOf(b)[0].on).toBe(t.runsOf(a)[0].sha);
    expect(t.runsOf(c)[0].on).toBe(t.runsOf(b)[0].sha);
    // Each is handed its own change's paths alone, never those of the landings ahead (AFK-3257).
    expect([a, b, c].map((id) => t.runsOf(id)[0].changed)).toEqual([["One.txt"], ["Two.txt"], ["Three.txt"]]);

    // Let the last go first: it still waits for those ahead, and main moves in order.
    t.runsOf(c)[0].release();
    t.runsOf(b)[0].release();
    await vi.waitFor(async () => expect((await storeLandings.getLanding(c))?.step).toBe("waiting for the landings ahead of it to land as it was checked on them"), { timeout: 30_000 });
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(start);
    t.runsOf(a)[0].release();
    const done = await Promise.all([a, b, c].map(async (id) => (await holdLanding(id, 60_000))!));
    expect(done.map((l) => l.state)).toEqual(["landed", "landed", "landed"]);
    expect(subjects(w, 3)).toEqual(["One", "Two", "Three"]);
    // Each landed commit is the one its checks ran on, once each.
    for (const [i, l] of done.entries()) {
      expect(t.runsOf(l.id)).toHaveLength(1);
      expect(l.landedSha).toBe(t.runsOf(l.id)[0].sha);
      expect(l.result?.checkedOn).toEqual({ main: t.runsOf(l.id)[0].on, ahead: i === 0 ? null : done[i - 1].id, sha: t.runsOf(l.id)[0].sha });
    }
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(done[2].landedSha);
  });

  it("checks the ones behind a failure again without it, and lands them", async () => {
    const t = train();
    const w = await world({ ".afk/checks.yaml": checksFile(3) }, t.place);
    const [a, b, c] = [await queued(w, "One"), await queued(w, "Two"), await queued(w, "Three")];
    t.fails.add(b);
    for (const id of [a, b, c]) await t.begun(id);
    // The second fails while the first is still checked: the third, checked on it, is checked again without it.
    t.runsOf(b)[0].release();
    t.runsOf(c)[0].release();
    await t.begun(c, 2);
    expect(t.runsOf(c)[1].on).toBe(t.runsOf(a)[0].sha);
    t.runsOf(a)[0].release();
    t.runsOf(c)[1].release();
    const [da, db_, dc] = await Promise.all([a, b, c].map(async (id) => (await holdLanding(id, 60_000))!));
    expect([da.state, db_.state, dc.state]).toEqual(["landed", "failed", "landed"]);
    expect(db_.result?.error).toMatch(/^ok failed/);
    expect(subjects(w, 2)).toEqual(["One", "Three"]);
    expect(dc.landedSha).toBe(t.runsOf(c)[1].sha);
    // The second was checked once: the first landed as it was checked on, so its failure stands.
    expect(t.runsOf(b)).toHaveLength(1);
    expect(t.runsOf(c)).toHaveLength(2);
  });

  it("lists the runs of an attempt checked on a landing that failed ahead apart, naming it (AFK-6351)", async () => {
    const t = train();
    const w = await world({ ".afk/checks.yaml": checksFile(3) }, t.place);
    const [a, b, c] = [await queued(w, "One"), await queued(w, "Two"), await queued(w, "Three")];
    // The first fails, and the third's first check, run on a candidate carrying it, fails with it.
    t.fails.add(a);
    t.fails.add(c);
    for (const id of [a, b, c]) await t.begun(id);
    expect(t.runsOf(c)[0].on).toBe(t.runsOf(b)[0].sha);
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("failed");
    t.runsOf(b)[0].release();
    t.runsOf(c)[0].release();
    await t.begun(c, 2);
    t.fails.delete(c);
    await t.begun(b, 2);
    t.runsOf(b)[1].release();
    t.runsOf(c)[1].release();
    expect((await holdLanding(b, 60_000))?.state).toBe("landed");
    const done = (await holdLanding(c, 60_000))!;
    expect(done.state).toBe("landed");
    expect(done.landedSha).toBe(t.runsOf(c)[1].sha);
    const row = (await storeLandings.getLanding(c))!;
    const first = (await storeLandings.getLanding(a))!.ref;
    const report = await landingReport(row);
    const line = `checked first on ${first}'s landing, which failed, then again without it`;
    expect(report.checks).toEqual([{ name: "ok", state: "passed", ms: expect.any(Number) }]);
    expect(report.checkedBefore).toEqual([{ checked: line, checks: [{ name: "ok", state: "failed", ms: expect.any(Number), output: "ran nowhere" }] }]);
    expect(report.checkedOn).toMatchObject({ sha: t.runsOf(c)[1].sha });
    expect(report).not.toHaveProperty("checkedAgain");
    // What its parked Do hears carries the line, and the earlier runs without their output.
    const said = landingSaid(row.ref, row, "landed", report);
    expect(said).toContain(`It was ${line}`);
    expect(said).toContain(JSON.stringify({ checked: line, checks: [{ name: "ok", state: "failed" }] }));
  });

  it("checks one joining after a failure ahead on no base carrying it, waiting for the next candidate instead (AFK-5821)", async () => {
    const t = train();
    const w = await world({ ".afk/checks.yaml": checksFile(3) }, t.place);
    const start = git(w.repo.localPath, "rev-parse", "HEAD");
    const [a, b] = [await queued(w, "One"), await queued(w, "Two")];
    t.fails.add(a);
    for (const id of [a, b]) await t.begun(id);
    expect(t.runsOf(b)[0].on).toBe(t.runsOf(a)[0].sha);
    // The first fails while the second's checks still run on its candidate, and only then does the third join.
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("failed");
    const c = await queued(w, "Three");
    await new Promise((r) => setTimeout(r, 300));
    expect(t.runsOf(c)).toHaveLength(0);
    // The second is checked again on main, and the third on that candidate, once.
    t.runsOf(b)[0].release();
    await t.begun(b, 2);
    expect(t.runsOf(b)[1].on).toBe(start);
    await t.begun(c);
    expect(t.runsOf(c)[0].on).toBe(t.runsOf(b)[1].sha);
    t.runsOf(b)[1].release();
    t.runsOf(c)[0].release();
    const [db_, dc] = await Promise.all([b, c].map(async (id) => (await holdLanding(id, 60_000))!));
    expect([db_.state, dc.state]).toEqual(["landed", "landed"]);
    expect(t.runsOf(c)).toHaveLength(1);
    expect(subjects(w, 2)).toEqual(["Two", "Three"]);
    expect(git(w.repo.localPath, "log", "--format=%s").split("\n")).not.toContain("One");
  });

  it("reads a failure ahead down the chain, so one joining behind two checked on it waits too (AFK-5821)", async () => {
    const t = train();
    const w = await world({ ".afk/checks.yaml": checksFile(4) }, t.place);
    const [a, b, c] = [await queued(w, "One"), await queued(w, "Two"), await queued(w, "Three")];
    t.fails.add(a);
    for (const id of [a, b, c]) await t.begun(id);
    expect(t.runsOf(c)[0].on).toBe(t.runsOf(b)[0].sha);
    // The first fails while the second and third still check: the third's base carries it only through the second's.
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("failed");
    const d = await queued(w, "Four");
    await new Promise((r) => setTimeout(r, 300));
    expect(t.runsOf(d)).toHaveLength(0);
    t.runsOf(b)[0].release();
    t.runsOf(c)[0].release();
    await t.begun(c, 2);
    await t.begun(d);
    expect(t.runsOf(d)[0].on).toBe(t.runsOf(c)[1].sha);
    await t.begun(b, 2);
    for (const r of [t.runsOf(b)[1], t.runsOf(c)[1], t.runsOf(d)[0]]) r.release();
    const done = await Promise.all([b, c, d].map(async (id) => (await holdLanding(id, 60_000))!));
    expect(done.map((l) => l.state)).toEqual(["landed", "landed", "landed"]);
    expect(t.runsOf(d)).toHaveLength(1);
    expect(subjects(w, 3)).toEqual(["Two", "Three", "Four"]);
  });

  it("checks one joining after a failure on main, before its end is written, on main, never on its candidate (AFK-10892)", async () => {
    const t = train();
    const w = await world({ ".afk/checks.yaml": checksFile(3) }, t.place);
    const start = git(w.repo.localPath, "rev-parse", "HEAD");
    const a = await queued(w, "One");
    t.fails.add(a);
    await t.begun(a);
    // Its checks end failed, and its end is held unwritten, its pods already ended.
    let reached!: () => void;
    const atEnd = new Promise<void>((r) => (reached = r));
    let letGo!: () => void;
    endGate.hold = { id: a, reached, held: new Promise<void>((r) => (letGo = r)) };
    t.runsOf(a)[0].release();
    await atEnd;
    const b = await queued(w, "Two");
    await t.begun(b);
    expect(t.runsOf(b)[0].on).toBe(start);
    letGo();
    t.runsOf(b)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("failed");
    const done = (await holdLanding(b, 60_000))!;
    expect(done.state).toBe("landed");
    expect(t.runsOf(b)).toHaveLength(1);
    expect(subjects(w, 1)).toEqual(["Two"]);
  });

  it("checks those behind a failed first landing again on main, never landing its commits", async () => {
    const t = train();
    const w = await world({ ".afk/checks.yaml": checksFile(2) }, t.place);
    const start = git(w.repo.localPath, "rev-parse", "HEAD");
    const [a, b] = [await queued(w, "One"), await queued(w, "Two")];
    t.fails.add(a);
    for (const id of [a, b]) await t.begun(id);
    // The second passes on the first's candidate, which never lands.
    t.runsOf(b)[0].release();
    t.runsOf(a)[0].release();
    await t.begun(b, 2);
    expect(t.runsOf(b)[1].on).toBe(start);
    t.runsOf(b)[1].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("failed");
    const done = (await holdLanding(b, 60_000))!;
    expect(done.state).toBe("landed");
    expect(subjects(w, 1)).toEqual(["Two"]);
    expect(git(w.repo.localPath, "log", "--format=%s").split("\n")).not.toContain("One");
    expect(git(w.repo.localPath, "rev-parse", "HEAD^")).toBe(start);
  });

  it("holds a conflict met on a landing ahead until that one lands, and checks again where it doesn't", async () => {
    const t = train();
    const w = await world({ ".afk/checks.yaml": checksFile(2) }, t.place);
    const start = git(w.repo.localPath, "rev-parse", "HEAD");
    const a = await queued(w, "One", "same.txt");
    await t.begun(a);
    t.fails.add(a);
    // Off main it applies, but not on the first's candidate, which changes the same file.
    const b = await queued(w, "Two", "same.txt");
    await new Promise((r) => setTimeout(r, 300));
    expect((await storeLandings.getLanding(b))?.state).toBe("running");
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("failed");
    await t.begun(b);
    expect(t.runsOf(b)[0].on).toBe(start);
    t.runsOf(b)[0].release();
    expect((await holdLanding(b, 60_000))?.state).toBe("landed");
    expect(readFileSync(path.join(w.repo.localPath, "same.txt"), "utf8")).toBe("Two\n");
  });

  it("checks the one behind again on what the one ahead landed, where its checks handed a commit back", async () => {
    const t = train();
    const w = await world({ "gen/out.txt": "stale\n", ".afk/checks.yaml": "depth: 2\nimage: alpine:3\nchecks:\n  gen: { run: regenerate, hands_back: [gen] }\n" }, t.place);
    const [a, b] = [await queued(w, "One"), await queued(w, "Two")];
    t.handsBack.add(a);
    for (const id of [a, b]) await t.begun(id);
    expect(t.runsOf(b)[0].on).toBe(t.runsOf(a)[0].sha);
    t.runsOf(b)[0].release();
    t.runsOf(a)[0].release();
    const first = (await holdLanding(a, 60_000))!;
    expect(first.state).toBe("landed");
    expect(first.landedSha).not.toBe(t.runsOf(a)[0].sha);
    await t.begun(b, 2);
    expect(t.runsOf(b)[1].on).toBe(first.landedSha);
    t.runsOf(b)[1].release();
    const second = (await holdLanding(b, 60_000))!;
    expect(second.state).toBe("landed");
    expect(git(w.repo.localPath, "rev-parse", "HEAD^")).toBe(first.landedSha);
    expect(readFileSync(path.join(w.repo.localPath, "gen/out.txt"), "utf8")).toBe("regenerated\n");
  });

  describe("behind a candidate that gains what its checks handed back (AFK-7991)", () => {
    const withGen = "depth: 2\nimage: alpine:3\nchecks:\n  gen: { run: regenerate, hands_back: [gen] }\n  ok: echo fine\n  after: { run: read gen, needs: [gen] }\n";

    it("runs again only the checks the commit names and those that need them, keeping the rest as reused", async () => {
      const t = train();
      const w = await world({ "gen/out.txt": "stale\n", ".afk/checks.yaml": withGen }, t.place);
      const [a, b] = [await queued(w, "One"), await queued(w, "Two")];
      t.handsBack.add(a);
      for (const id of [a, b]) await t.begun(id);
      expect(t.runsOf(b)[0]).toMatchObject({ on: t.runsOf(a)[0].sha, checks: ["gen", "ok", "after"] });
      t.runsOf(b)[0].release();
      t.runsOf(a)[0].release();
      const first = (await holdLanding(a, 60_000))!;
      expect(first.state).toBe("landed");
      expect(first.landedSha).not.toBe(t.runsOf(a)[0].sha);
      // Checked again on what the first landed, it runs gen and what needs it, and nothing else.
      await t.begun(b, 2);
      expect(t.runsOf(b)[1]).toMatchObject({ on: first.landedSha, checks: ["gen", "after"] });
      t.runsOf(b)[1].release();
      const second = (await holdLanding(b, 60_000))!;
      expect(second.state).toBe("landed");
      expect(second.landedSha).toBe(t.runsOf(b)[1].sha);
      expect(git(w.repo.localPath, "rev-parse", "HEAD^")).toBe(first.landedSha);
      expect(readFileSync(path.join(w.repo.localPath, "gen/out.txt"), "utf8")).toBe("regenerated\n");
      // ok ran once, on its first candidate, and its second row is that pass, reused.
      const oks = (await theirRuns(b)).filter((r) => r.name === "ok");
      expect(oks.map((r) => ({ state: r.state, sha: r.sha, reusedFrom: r.reusedFrom }))).toEqual([
        { state: "passed", sha: t.runsOf(b)[0].sha, reusedFrom: null },
        { state: "passed", sha: t.runsOf(b)[1].sha, reusedFrom: t.runsOf(b)[0].sha },
      ]);
      expect((await theirRuns(b)).filter((r) => r.name === "gen" && !r.reusedFrom)).toHaveLength(2);
    });

    it("keeps a complete journey's fast check with the report it read, so the journey reads as passed", async () => {
      const t = train();
      t.reports.set("e2e", JSON.stringify({
        suites: [{ title: "pay.spec.ts", file: "pay.spec.ts", specs: [{ title: "a guest pays", file: "pay.spec.ts", tests: [{ projectName: "chromium", status: "expected", results: [{ status: "passed" }] }] }], suites: [] }],
      }));
      const w = await world({ "gen/out.txt": "stale\n", ".afk/checks.yaml": "depth: 2\nimage: alpine:3\nchecks:\n  gen: { run: regenerate, hands_back: [gen] }\n  e2e: { run: npx playwright test, report: test-results/e2e.json }\n" }, t.place);
      // A journey whose test passed as it was declared, and so is complete.
      const pays = await storeJourneys.addJourney({ productId: w.product.id, title: "A guest pays", roles: ["Guest"], why: "Money." });
      const todo = await storeTodoWrites.createTodo(w.product.id, "Declare", { creator: "human" });
      git(w.work, "fetch", "-q", "origin");
      git(w.work, "checkout", "-q", "-B", todo.ref, "origin/main");
      commit(w.work, "e2e/pay.spec.ts", "test('a guest pays')\n", "The test");
      commit(w.work, ".afk/journeys.yaml", `journeys:\n  ${pays.ref}:\n    test: { file: e2e/pay.spec.ts, name: a guest pays }\n    fast: e2e\n    slow: npx playwright test e2e/pay.spec.ts\n    surfaces: [{ kind: browser, name: Desk }]\n`, "Declare the journey");
      push(w.bare, w.work, todo.ref, "work");
      const req = { productId: w.product.id, repoName: "app", sessionId: null, ref: todo.ref, todoRef: todo.ref, branch: "work" };
      const preview = await requestLanding(req);
      if (!("preview" in preview)) throw new Error("the first call should only preview");
      const declared = await requestLanding({ ...req, confirm: { what: "Declare", paths: preview.preview.paths, diff: preview.preview.diff } });
      if (!("landing" in declared)) throw new Error("the confirming call should land");
      await t.begun(declared.landing.id);
      t.runsOf(declared.landing.id)[0].release();
      expect((await holdLanding(declared.landing.id, 60_000))?.state).toBe("landed");
      expect((await storeJourneys.getJourney(pays.ref))!.state).toBe("complete");

      const [a, b] = [await queued(w, "One"), await queued(w, "Two")];
      t.handsBack.add(a);
      for (const id of [a, b]) await t.begun(id);
      t.runsOf(b)[0].release();
      t.runsOf(a)[0].release();
      expect((await holdLanding(a, 60_000))?.state).toBe("landed");
      await t.begun(b, 2);
      expect(t.runsOf(b)[1].checks).toEqual(["gen"]);
      t.runsOf(b)[1].release();
      const second = (await holdLanding(b, 60_000))!;
      expect(second.state).toBe("landed");
      expect(second.result!.journeys).toEqual([{ ref: pays.ref, check: "e2e", result: "passed", why: null }]);
      expect((await theirRuns(b)).filter((r) => r.name === "e2e").map((r) => r.reusedFrom)).toEqual([null, t.runsOf(b)[0].sha]);
    });

    it("keeps them for every landing behind, each checked on the one ahead of it", async () => {
      const t = train();
      const w = await world({ "gen/out.txt": "stale\n", ".afk/checks.yaml": withGen.replace("depth: 2", "depth: 3") }, t.place);
      const [a, b, c] = [await queued(w, "One"), await queued(w, "Two"), await queued(w, "Three")];
      t.handsBack.add(a);
      for (const id of [a, b, c]) await t.begun(id);
      expect(t.runsOf(c)[0].on).toBe(t.runsOf(b)[0].sha);
      t.runsOf(c)[0].release();
      t.runsOf(b)[0].release();
      t.runsOf(a)[0].release();
      await t.begun(b, 2);
      await t.begun(c, 2);
      // The third, checked on the second's first candidate, waits for its second and runs again on it alone.
      expect(t.runsOf(c)[1]).toMatchObject({ on: t.runsOf(b)[1].sha, checks: ["gen", "after"] });
      expect(t.runsOf(b)[1].checks).toEqual(["gen", "after"]);
      t.runsOf(b)[1].release();
      t.runsOf(c)[1].release();
      const done = await Promise.all([a, b, c].map(async (id) => (await holdLanding(id, 60_000))!));
      expect(done.map((l) => l.state)).toEqual(["landed", "landed", "landed"]);
      expect(subjects(w, 4)).toEqual(["One", expect.stringMatching(/^What gen handed back is regenerated/), "Two", "Three"]);
      for (const id of [b, c]) expect(t.runsOf(id)).toHaveLength(2);
      for (const id of [b, c]) expect((await theirRuns(id)).filter((r) => r.name === "ok").map((r) => r.reusedFrom)).toEqual([null, t.runsOf(id)[0].sha]);
    });

    it("checks everything again where it failed on the first candidate", async () => {
      const t = train();
      const w = await world({ "gen/out.txt": "stale\n", ".afk/checks.yaml": withGen }, t.place);
      const [a, b] = [await queued(w, "One"), await queued(w, "Two")];
      t.handsBack.add(a);
      t.fails.add(b);
      for (const id of [a, b]) await t.begun(id);
      t.runsOf(b)[0].release();
      t.runsOf(a)[0].release();
      expect((await holdLanding(a, 60_000))?.state).toBe("landed");
      await t.begun(b, 2);
      expect(t.runsOf(b)[1].checks).toEqual(["gen", "ok", "after"]);
      t.runsOf(b)[1].release();
      expect((await holdLanding(b, 60_000))?.state).toBe("failed");
    });

    it("checks everything again where the one ahead never lands", async () => {
      const t = train();
      const w = await world({ "gen/out.txt": "stale\n", ".afk/checks.yaml": withGen }, t.place);
      const [a, b] = [await queued(w, "One"), await queued(w, "Two")];
      t.handsBack.add(a);
      for (const id of [a, b]) await t.begun(id);
      t.runsOf(b)[0].release();
      // The first fails instead, handing nothing back: the second is checked again on main, all of it.
      t.fails.add(a);
      t.runsOf(a)[0].release();
      expect((await holdLanding(a, 60_000))?.state).toBe("failed");
      await t.begun(b, 2);
      expect(t.runsOf(b)[1].checks).toEqual(["gen", "ok", "after"]);
      t.runsOf(b)[1].release();
      expect((await holdLanding(b, 60_000))?.state).toBe("landed");
    });
  });

  it.each([
    ["at depth 1", 1, "cell"],
  ] as const)("checks one landing at a time %s, as before", async (_, depth, where) => {
    const t = train();
    const w = await world({ ".afk/checks.yaml": checksFile(depth) }, { ...t.place, where });
    const [a, b] = [await queued(w, "One"), await queued(w, "Two")];
    await t.begun(a);
    await new Promise((r) => setTimeout(r, 300));
    expect(t.runsOf(b)).toHaveLength(0);
    expect((await storeLandings.getLanding(b))?.state).toBe("queued");
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("landed");
    await t.begun(b);
    expect(t.runsOf(b)[0].on).toBe((await storeLandings.getLanding(a))?.landedSha);
    t.runsOf(b)[0].release();
    expect((await holdLanding(b, 60_000))?.result?.checkedOn).toMatchObject({ ahead: null });
  });
});

describe("a train in a cell that takes landings by room (AFK-4435)", () => {
  /** The same held place as the train's above, its checks file declaring no depth. */
  async function byRoom(rooms: Record<string, PodRoom | "silent"> = {}, file = "image: alpine:3\nchecks:\n  ok: echo fine\n", pool = true) {
    const { train, queued } = trainKit();
    const t = train();
    t.pool.said = pool;
    const w = await world({ ".afk/checks.yaml": file }, t.place);
    return { t, w, queued: async (title: string) => {
      const id = await queued(w, title);
      if (rooms[title]) t.rooms.set(id, rooms[title]);
      return id;
    } };
  }
  /** That `id` is still queued a moment on, its checks never begun. */
  const stillQueued = async (t: { runsOf: (id: string) => unknown[] }, id: string) => {
    await new Promise((r) => setTimeout(r, 300));
    expect(t.runsOf(id)).toHaveLength(0);
    expect((await storeLandings.getLanding(id))?.state).toBe("queued");
  };

  it("adds landings while every pod on the train is placed, with no depth declared", async () => {
    const { t, queued } = await byRoom();
    const ids = [await queued("One"), await queued("Two"), await queued("Three")];
    for (const id of ids) await t.begun(id);
    for (const id of ids) t.runsOf(id)[0].release();
    for (const id of ids) expect((await holdLanding(id, 60_000))?.state).toBe("landed");
  });

  it("adds a ninth landing while every pod on the train is placed, with no ceiling but room (AFK-8991)", async () => {
    const { t, queued } = await byRoom();
    const ids: string[] = [];
    for (let i = 1; i <= 9; i++) ids.push(await queued(`Car ${i}`));
    // All nine are checked at once: none waits for the eight ahead to land.
    for (const id of ids) await t.begun(id);
    for (const id of ids) t.runsOf(id)[0].release();
    for (const id of ids) expect((await holdLanding(id, 60_000))?.state).toBe("landed");
  });

  it.each([
    ["a pod Pending on the checks pool for room it can't make", "room"],
    ["a check the checks quota refuses", "quota"],
    ["a pod whose cell hasn't said where it stands", "asked"],
  ] as const)("adds none behind %s, and takes the next once it ends", async (_, room) => {
    const { t, queued } = await byRoom({ One: room });
    const a = await queued("One");
    await t.begun(a);
    const b = await queued("Two");
    await stillQueued(t, b);
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("landed");
    await t.begun(b);
    t.runsOf(b)[0].release();
    expect((await holdLanding(b, 60_000))?.state).toBe("landed");
  });

  it("adds one behind a pod waiting for a node the autoscaler is making: that is no want of room", async () => {
    const { t, queued } = await byRoom({ One: "node" });
    const [a, b] = [await queued("One"), await queued("Two")];
    for (const id of [a, b]) await t.begun(id);
    for (const id of [a, b]) t.runsOf(id)[0].release();
    for (const id of [a, b]) expect((await holdLanding(id, 60_000))?.state).toBe("landed");
  });

  it("adds none while the head has fallen back to the cell's pool, though its pods are placed there", async () => {
    const { t, queued } = await byRoom();
    const a = await queued("One");
    await t.begun(a);
    t.seats.get(a)!.fellBack();
    const b = await queued("Two");
    await stillQueued(t, b);
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("landed");
    await t.begun(b);
    t.runsOf(b)[0].release();
    expect((await holdLanding(b, 60_000))?.state).toBe("landed");
  });

  it("keeps the train one landing deep where its cell's agent says nothing of where a pod stands", async () => {
    const { t, queued } = await byRoom({ One: "silent", Two: "silent" });
    const [a, b] = [await queued("One"), await queued("Two")];
    await t.begun(a);
    await stillQueued(t, b);
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("landed");
    await t.begun(b);
    t.runsOf(b)[0].release();
    expect((await holdLanding(b, 60_000))?.state).toBe("landed");
  });

  it("holds the train to a declared depth, though its pods have room", async () => {
    const { t, queued } = await byRoom({}, "depth: 2\nimage: alpine:3\nchecks:\n  ok: echo fine\n");
    const [a, b] = [await queued("One"), await queued("Two")];
    for (const id of [a, b]) await t.begun(id);
    const c = await queued("Three");
    await stillQueued(t, c);
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("landed");
    await t.begun(c);
    for (const id of [b, c]) t.runsOf(id)[0].release();
    for (const id of [b, c]) expect((await holdLanding(id, 60_000))?.state).toBe("landed");
  });

  it("takes one landing at a time in a cell whose agent says it has no checks pool, its pods placed and no depth declared (AFK-5387)", async () => {
    const { t, queued } = await byRoom({}, undefined, false);
    const [a, b] = [await queued("One"), await queued("Two")];
    await t.begun(a);
    await stillQueued(t, b);
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("landed");
    await t.begun(b);
    t.runsOf(b)[0].release();
    expect((await holdLanding(b, 60_000))?.state).toBe("landed");
  });

  it("takes as many as a declared depth in a cell with no checks pool, though a pod waits for room (AFK-5387)", async () => {
    const { t, queued } = await byRoom({ One: "room" }, "depth: 2\nimage: alpine:3\nchecks:\n  ok: echo fine\n", false);
    const [a, b] = [await queued("One"), await queued("Two")];
    for (const id of [a, b]) await t.begun(id);
    const c = await queued("Three");
    await stillQueued(t, c);
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("landed");
    await t.begun(c);
    for (const id of [b, c]) t.runsOf(id)[0].release();
    for (const id of [b, c]) expect((await holdLanding(id, 60_000))?.state).toBe("landed");
  });

  /** The landings of these ids the lander says wait for room, each with its cell (AFK-7973). */
  const waitingOf = (...ids: string[]) => new Map([...landingsWaitingForRoom()].filter(([id]) => ids.includes(id)));
  const ONE_DEEP = "depth: 1\nimage: alpine:3\nchecks:\n  ok: echo fine\n";

  it("says a new Do in its cell waits behind each landing, from queued until its pods are placed (AFK-7973)", async () => {
    const { t, queued } = await byRoom({ One: "room" });
    const a = await queued("One");
    await t.begun(a);
    const b = await queued("Two");
    await stillQueued(t, b);
    // The head's pod waits for room, and the one behind waits its turn: both hold new Dos.
    expect(waitingOf(a, b)).toEqual(new Map([[a, "cell-1"], [b, "cell-1"]]));
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("landed");
    await t.begun(b);
    // Its pods placed, it holds nothing more.
    expect(waitingOf(a, b)).toEqual(new Map());
    t.runsOf(b)[0].release();
    expect((await holdLanding(b, 60_000))?.state).toBe("landed");
  });

  it("keeps the next landing waiting for room in the gap after the head's pods are placed and before its own are asked (AFK-7973)", async () => {
    // 17 Nov 2026: AFK-6813's suite pod placed at 20:07:27, AFK-6596's Pending at 20:13:36, and 11 new Dos started between.
    const { t, queued } = await byRoom({}, ONE_DEEP);
    const a = await queued("One");
    await t.begun(a);
    const b = await queued("Two");
    await stillQueued(t, b);
    expect(waitingOf(a, b)).toEqual(new Map([[b, "cell-1"]]));
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("landed");
    await t.begun(b);
    t.runsOf(b)[0].release();
    expect((await holdLanding(b, 60_000))?.state).toBe("landed");
    expect(waitingOf(a, b)).toEqual(new Map());
  });

  it("says no landing waits for room while its train waits only for a node its pool is adding (AFK-7973)", async () => {
    const { t, queued } = await byRoom({ One: "node" }, ONE_DEEP);
    const a = await queued("One");
    await t.begun(a);
    const b = await queued("Two");
    await stillQueued(t, b);
    expect(waitingOf(a, b)).toEqual(new Map());
    // The node comes: the one queued behind holds again at once.
    t.seats.get(a)!.pod("ok", "placed");
    expect(waitingOf(a, b)).toEqual(new Map([[b, "cell-1"]]));
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("landed");
    await t.begun(b);
    t.runsOf(b)[0].release();
    expect((await holdLanding(b, 60_000))?.state).toBe("landed");
  });

  it("says no landing waits for room in a cell with no checks pool (AFK-7973)", async () => {
    const { t, queued } = await byRoom({ One: "room" }, undefined, false);
    const a = await queued("One");
    await t.begun(a);
    const b = await queued("Two");
    await stillQueued(t, b);
    expect(waitingOf(a, b)).toEqual(new Map());
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("landed");
    await t.begun(b);
    t.runsOf(b)[0].release();
    expect((await holdLanding(b, 60_000))?.state).toBe("landed");
  });

  /** The docs export's landing, as the lander's sweep asks it (AFK-1463): a change under docs/store/ alone. */
  const docsQueued = async (w: Awaited<ReturnType<typeof world>>) => {
    git(w.work, "fetch", "-q", "origin");
    git(w.work, "checkout", "-q", "-B", "docs-export", "origin/main");
    commit(w.work, "docs/store/README.md", "re-exported\n", "docs/store re-exported from the store");
    push(w.bare, w.work, DOCS_REF, DOCS_BRANCH);
    const req = { productId: w.product.id, repoName: "app", sessionId: null, ref: DOCS_REF, todoRef: null, branch: DOCS_BRANCH };
    const first = await requestLanding(req);
    if (!("preview" in first)) throw new Error("the first call should only preview");
    const second = await requestLanding({ ...req, confirm: { what: "docs/store/ re-exported from the store", paths: first.preview.paths, diff: first.preview.diff } });
    if (!("landing" in second)) throw new Error("the confirming call should land");
    return second.landing.id;
  };

  it("says the docs export, which puts no pod on the checks pool, waits for no room while it waits its turn (AFK-8178)", async () => {
    // 18 Nov 2026: one asked at 06:39:55 waited until 07:11:55, holding every new Do in Dev Squad's cell.
    const { t, w, queued } = await byRoom({ One: "room" }, ONE_DEEP);
    const a = await queued("One");
    await t.begun(a);
    const d = await docsQueued(w);
    await new Promise((r) => setTimeout(r, 300));
    expect((await storeLandings.getLanding(d))?.state).toBe("queued");
    expect(waitingOf(a, d)).toEqual(new Map([[a, "cell-1"]]));
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("landed");
    expect((await holdLanding(d, 60_000))?.state).toBe("landed");
    // It ran none of main's checks, and its end owes no new Do.
    expect(t.runsOf(d)).toHaveLength(0);
    expect(waitingOf(a, d)).toEqual(new Map());
  });

  it("owes its cell one new Do for each landing that lands while others wait for room there, and none for the docs export (AFK-8178)", async () => {
    // Nothing but these landings waits for room in the cell.
    reportSessions("cell-1", { budget: { memoryBytes: 64 * 1024 ** 3, reserveBytes: 0 }, server: "", sandboxes: [] });
    // Two's and Three's pods wait for room on the checks pool, so each holds new Dos until it lands.
    const { t, w, queued } = await byRoom({ Two: "room", Three: "room" }, ONE_DEEP);
    const [a, b] = [await queued("One"), await queued("Two")];
    await t.begun(a);
    await stillQueued(t, b);
    expect(pacedIn("cell-1")).toBe(0);
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("landed");
    // Two still waits for room as the head lands: the cell owes a new Do.
    expect(pacedIn("cell-1")).toBe(1);
    await t.begun(b);
    expect(pacedIn("cell-1")).toBe(1);
    const d = await docsQueued(w);
    const c = await queued("Three");
    t.runsOf(b)[0].release();
    expect((await holdLanding(b, 60_000))?.state).toBe("landed");
    // At most one is owed (AFK-8991): no start is banked for a Do not yet there.
    expect(pacedIn("cell-1")).toBe(1);
    await t.begun(c);
    expect((await holdLanding(d, 60_000))?.state).toBe("landed");
    expect(pacedIn("cell-1")).toBe(1);
    t.runsOf(c)[0].release();
    expect((await holdLanding(c, 60_000))?.state).toBe("landed");
    // None waits once the last lands: nothing is owed.
    expect(pacedIn("cell-1")).toBe(0);
  });

  it("owes its cell nothing for a landing that fails or meets a conflict while others wait for room there: 22 Nov's ends (AFK-9291)", async () => {
    reportSessions("cell-1", { budget: { memoryBytes: 64 * 1024 ** 3, reserveBytes: 0 }, server: "", sandboxes: [] });
    const { t, w, queued: inLine } = await byRoom({ Two: "room", Four: "room" }, ONE_DEEP);
    // One fails its checks; Clash changes the file Two adds, so it meets a conflict once Two lands.
    const a = await inLine("One");
    t.fails.add(a);
    await t.begun(a);
    const [b, c, d] = [await inLine("Two"), await queued(w, "Clash", "Two.txt"), await inLine("Four")];
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("failed");
    // Three still wait for room, but a failure drains none of them.
    expect(pacedIn("cell-1")).toBe(0);
    await t.begun(b);
    t.runsOf(b)[0].release();
    expect((await holdLanding(b, 60_000))?.state).toBe("landed");
    expect(pacedIn("cell-1")).toBe(1);
    expect((await holdLanding(c, 60_000))?.state).toBe("conflict");
    expect(pacedIn("cell-1")).toBe(1);
    await t.begun(d);
    t.runsOf(d)[0].release();
    expect((await holdLanding(d, 60_000))?.state).toBe("landed");
    expect(pacedIn("cell-1")).toBe(0);
  });

  it("stamps when each landing became the head, and tells its seat", async () => {
    const { t, queued } = await byRoom();
    const [a, b] = [await queued("One"), await queued("Two")];
    for (const id of [a, b]) await t.begun(id);
    const [sa, sb] = [t.seats.get(a)!, t.seats.get(b)!];
    expect(sa.headAt()).not.toBeNull();
    expect(sb.headAt()).toBeNull();
    expect([sa.place(), sb.place()]).toEqual([0, 1]);
    const heard: number[] = [];
    sb.onHead((at) => heard.push(at));
    t.runsOf(a)[0].release();
    expect((await holdLanding(a, 60_000))?.state).toBe("landed");
    await vi.waitFor(() => expect(heard).toHaveLength(1), { timeout: 30_000 });
    expect(sb.headAt()).toBe(heard[0]);
    t.runsOf(b)[0].release();
    expect((await holdLanding(b, 60_000))?.state).toBe("landed");
  });
});

describe("main moving under a landing's checks", () => {
  // A landing by hand on the checkout, while the checks run.
  const moveMain = (w: { repo: { localPath: string } }, n: number) => commit(w.repo.localPath, `hand-${n}.txt`, `${n}\n`, `by hand ${n}`);

  it("rebases and checks again when main moves while its checks run, and lands on top of it", async () => {
    let moved = 0;
    const place = fakePlace({ during: (_ctx, check) => void (check === "ok" && moved === 0 && moveMain(w, ++moved)) });
    const w = await world({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: echo fine\n" }, place);
    git(w.work, "pull", "-q");
    commit(w.work, "b.txt", "b\n", "B");
    push(w.bare, w.work, "AFK-1101", "moved");
    const done = await land(w.product.id, "AFK-1101", "moved");
    expect(done.state).toBe("landed");
    expect(place.asked.filter((c) => c === "ok")).toHaveLength(2);
    expect(git(w.repo.localPath, "log", "--format=%s", "-3").split("\n")).toEqual(["B", "by hand 1", "add .afk/checks.yaml"]);
  });

  describe("the kill switch thrown while a landing's checks run (AFK-2037)", () => {
    // The check itself throws the switch, so the read before the fast-forward
    // is the first to see it, and nothing races a sleep.
    async function thrownDuringChecks() {
      const { recordKillSwitch } = await import("./kill-switch");
      onTestFinished(async () => void (await recordKillSwitch({ act: "release", person: null, personName: "ops on call", why: "drill over" })));
      const place = fakePlace({ during: async (_ctx, check) => void (check === "ok" && (await recordKillSwitch({ act: "engage", person: null, personName: "ops on call", why: "a drill" }))) });
      const w = await world({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: echo fine\n" }, place);
      git(w.work, "pull", "-q");
      commit(w.work, "b.txt", "b\n", "B");
      return { w, place };
    }

    it("stops a session's landing before main moves, keeping its branch to land again", async () => {
      const { killSwitchRefusal } = await import("./kill-switch");
      const { w, place } = await thrownDuringChecks();
      push(w.bare, w.work, "AFK-2037", "thrown");
      const before = git(w.repo.localPath, "rev-parse", "HEAD");
      const done = await land(w.product.id, "AFK-2037", "thrown");
      expect(place.asked).toContain("ok");
      expect(done.state).toBe("failed");
      expect(done.result?.error).toBe(await killSwitchRefusal("This landing"));
      expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(before);
      expect(git(w.bare, "rev-parse", "refs/heads/main")).toBe(before);
      expect(git(w.bare, "for-each-ref", "--format=%(refname)", "refs/heads/s/")).toBe("refs/heads/s/AFK-2037/thrown");
    });

    it("still lands a person's own landing, so the fix can be installed", async () => {
      const { w } = await thrownDuringChecks();
      push(w.bare, w.work, "AFK-2037", "person");
      const req = { productId: w.product.id, repoName: "app", sessionId: null, ref: "AFK-2037", todoRef: "AFK-2037", branch: "person" };
      const first = await requestLanding(req);
      if (!("preview" in first)) throw new Error("the first call should only preview");
      const second = await requestLanding({ ...req, confirm: { what: "person", ...first.preview } });
      if (!("landing" in second)) throw new Error("the confirming call should land");
      const done = (await holdLanding(second.landing.id, 60_000))!;
      expect(done.result?.error ?? null).toBeNull();
      expect(done.state).toBe("landed");
      expect(git(w.repo.localPath, "log", "--format=%s", "-1")).toBe("B");
    });
  });

  it("gives up once main has moved under every attempt, landing nothing", async () => {
    let moved = 0;
    const w = await world({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: echo fine\n" }, fakePlace({ during: (_ctx, check) => void (check === "ok" && moveMain(w, ++moved)) }));
    git(w.work, "pull", "-q");
    commit(w.work, "b.txt", "b\n", "B");
    push(w.bare, w.work, "AFK-1101", "racing");
    const done = await land(w.product.id, "AFK-1101", "racing");
    expect(done.state).toBe("failed");
    expect(done.result?.error).toMatch(/^main kept moving under the landing/);
    expect(moved).toBe(3);
    expect(git(w.repo.localPath, "log", "--format=%s", "-1")).toBe("by hand 3");
  });

  it("refuses, in words, to move a workspace checkout left on another branch, and main stays main (AFK-9926)", async () => {
    const w = await world({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: echo fine\n" });
    git(w.work, "pull", "-q");
    commit(w.work, "b.txt", "b\n", "B");
    push(w.bare, w.work, "AFK-9926", "off-main");
    const before = git(w.repo.localPath, "rev-parse", "main");
    git(w.repo.localPath, "checkout", "-q", "-b", "side");
    const done = await land(w.product.id, "AFK-9926", "off-main");
    expect(done.state).toBe("failed");
    expect(done.result?.error).toBe("the workspace checkout is not on main, so the lander will not move it");
    expect(git(w.bare, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    expect(git(w.repo.localPath, "rev-parse", "main")).toBe(before);
    expect(git(w.bare, "rev-parse", "refs/heads/main")).toBe(before);
  });
});

describe("taking over landings in flight (AFK-1066, AFK-2013)", () => {
  it("runs once a landing confirmed while a takeover is under way: the takeover leaves this server's own landing to it", async () => {
    // The takeover is held until the landing is mid-check, as on a hub whose door moved before its boot took over.
    let midCheck!: () => void;
    const reached = new Promise<void>((r) => (midCheck = r));
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const place = fakePlace({ during: async (_ctx, check) => (check === "ok" ? (midCheck(), await held) : undefined) });
    const w = await world({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: echo fine\n" }, place);
    git(w.work, "pull", "-q");
    commit(w.work, "b.txt", "b\n", "B");
    push(w.bare, w.work, "AFK-2013", "gap");
    const landing = land(w.product.id, "AFK-2013", "gap");
    await reached;
    const { landingsInFlight } = await import("./lander-sweep");
    const taken = await landingsInFlight.takeOver();
    const mine = (await storeLandings.listLandings(w.product.id, "app")).find((l) => l.branch === "gap")!;
    // Neither queued again nor its running check marked lost.
    expect(mine.state).toBe("running");
    expect((await theirRuns(mine.id)).map((r) => r.state)).toEqual(["running"]);
    expect(taken.resumed).toBe(0);
    release();
    const done = await landing;
    expect(done.state).toBe("landed");
    expect(place.asked.filter((c) => c === "ok")).toHaveLength(1);
    // Nothing runs it a second time behind itself.
    await new Promise((r) => setTimeout(r, 200));
    expect((await storeLandings.getLanding(done.id))?.state).toBe("landed");
    expect(place.asked.filter((c) => c === "ok")).toHaveLength(1);
  });

  it("queues again a landing another server left running, and marks its running check interrupted", async () => {
    const w = await world({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: echo fine\n" });
    git(w.work, "pull", "-q");
    commit(w.work, "c.txt", "c\n", "C");
    push(w.bare, w.work, "AFK-2013", "left");
    const first = await requestLanding({ productId: w.product.id, repoName: "app", sessionId: null, ref: "AFK-2013", todoRef: null, branch: "left" });
    if (!("preview" in first)) throw new Error("the first call should only preview");
    const share = { branch: "s/AFK-2014/far", ref: "AFK-2014", files: ["c.txt"] };
    // What a previous server left: a landing running with its request kept, and a check it was running.
    const left = await storeLandings.createLanding({
      productId: w.product.id,
      repoName: "app",
      sessionId: null,
      ref: "AFK-2013",
      branch: "left",
      headSha: git(w.bare, "rev-parse", "refs/heads/s/AFK-2013/left"),
      verificationId: null,
      request: { todoRef: null, signedOffBy: null, confirm: { what: "land left", paths: first.preview.paths, diff: first.preview.diff }, overlaps: [], shares: [share] },
    });
    await storeLandings.updateLanding(left.id, { state: "running" });
    const run = await storeLandings.startCheckRun({ productId: w.product.id, repoName: "app", landingId: left.id, name: "ok", trigger: "land", sha: left.headSha });
    const { landingsInFlight } = await import("./lander-sweep");
    expect((await landingsInFlight.takeOver()).resumed).toBeGreaterThanOrEqual(1);
    expect((await storeLandings.checkRunsOfLanding(left.id)).find((r) => r.id === run.id)?.state).toBe("interrupted");
    const ended = await holdLanding(left.id, 60_000);
    expect(ended?.state).toBe("landed");
    // A far share the request kept ends in the result beside the overlaps (AFK-2565).
    expect(ended?.result).toMatchObject({ overlaps: [], shares: [share] });
  });
});

describe("a landing afk restarted under after it moved main (AFK-2273)", () => {
  it("records it landed at the commit it stamped, never nothing, and moves main no further", async () => {
    const w = await world();
    commit(w.work, "d.txt", "d\n", "D");
    push(w.bare, w.work, "AFK-2273", "pushed");
    const done = await land(w.product.id, "AFK-2273", "pushed");
    expect(done.state).toBe("landed");
    const tip = git(w.repo.localPath, "rev-parse", "HEAD");
    // What a server that died after moving main left: its landing running, its commit stamped.
    push(w.bare, w.work, "AFK-2273", "pushed");
    const left = await storeLandings.createLanding({
      productId: w.product.id,
      repoName: "app",
      sessionId: null,
      ref: "AFK-2273",
      branch: "pushed",
      headSha: git(w.bare, "rev-parse", "refs/heads/s/AFK-2273/pushed"),
      verificationId: null,
      request: { todoRef: "AFK-2273", signedOffBy: null, overlaps: [] },
    });
    await storeLandings.updateLanding(left.id, { state: "running", landedSha: tip });
    const { landingsInFlight } = await import("./lander-sweep");
    expect((await landingsInFlight.takeOver()).resumed).toBeGreaterThanOrEqual(1);

    const after = (await holdLanding(left.id, 60_000))!;
    expect(after.state).toBe("landed");
    expect(after.landedSha).toBe(tip);
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(tip);
    expect(git(w.bare, "for-each-ref", "refs/heads/s/")).toBe("");
  });

  it("runs a resumed landing whose push met a server error on every try again, its landedSha kept, and lands it once a push passes (AFK-11218)", async () => {
    requeueing(10 * 60_000, 100);
    const { pushFaultRetry } = await import("./lander");
    const was = pushFaultRetry.delaysMs;
    pushFaultRetry.delaysMs = [0, 0, 0];
    onTestFinished(() => void (pushFaultRetry.delaysMs = was));
    const w = await world();
    await storeProducts.updateProductRepo(w.product.id, "app", { remoteUrl: "https://github.com/acme/x" });
    const fault = "GitHub answered the push of acme/x main → 0000000 with a server error: !\trefs/heads/main:refs/heads/main\t[remote rejected] (fatal error in commit_refs_rules)";
    const app = viaApp(w, { faults: [fault, fault, fault, fault] });
    const left = await leftMoved(w, "AFK-11218", "faulted");
    const { landingsInFlight } = await import("./lander-sweep");
    await landingsInFlight.takeOver();
    const done = (await holdLanding(left.id, 60_000))!;
    expect(done).toMatchObject({ state: "landed", landedSha: left.tip });
    expect({ calls: app.pushCalls, pushed: app.pushed }).toEqual({ calls: 5, pushed: [left.tip] });
    expect(done.result?.tries).toEqual([{ at: expect.any(String), kind: "push", error: expect.stringMatching(/^the git of record answered the push with a server error on each of 4 tries \(fatal error in commit_refs_rules\): the lander's own step failed/) }]);
  });

  it("puts main back where the earlier life moved it from, where the git of record refuses the resumed push, and a later landing lands (AFK-11423)", async () => {
    const w = await world();
    await storeProducts.updateProductRepo(w.product.id, "app", { remoteUrl: "https://github.com/acme/x" });
    const app = viaApp(w, { refuse: "GitHub refused acme/x main: push declined due to repository rule violations" });
    const left = await leftMoved(w, "AFK-11423", "refused");
    const { landingsInFlight } = await import("./lander-sweep");
    await landingsInFlight.takeOver();
    const done = (await holdLanding(left.id, 60_000))!;
    expect(done).toMatchObject({ state: "failed", landedSha: null });
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(left.from);
    expect(git(w.bare, "rev-parse", "main")).toBe(left.from);
    expect(done.movedFrom).toBeNull();
    expect(done.result?.main).toBe(`put back at ${left.from.slice(0, 7)}`);
    expect(done.result?.error).toMatch(new RegExp(`refused the push of what an earlier run of this landing put on main, so nothing landed; main is put back at ${left.from.slice(0, 7)}: GitHub refused`));
    expect(app.pushed).toEqual([]);

    // The next landing on the repo rebases onto the main the record has, and lands.
    app.refuse = null;
    git(w.work, "reset", "-q", "--hard", left.from);
    commit(w.work, "later.txt", "later\n", "Later (AFK-11423)");
    push(w.bare, w.work, "AFK-11423", "later");
    const later = await land(w.product.id, "AFK-11423", "later");
    expect(later.state).toBe("landed");
    expect(git(w.repo.localPath, "rev-parse", "HEAD~1")).toBe(left.from);
    expect(app.pushed).toEqual([later.landedSha]);
  });

  it("leaves main as it stands, saying so, where a resumed landing kept before AFK-11423 has no main it moved from and its push is refused", async () => {
    const w = await world();
    await storeProducts.updateProductRepo(w.product.id, "app", { remoteUrl: "https://github.com/acme/x" });
    viaApp(w, { refuse: "GitHub refused acme/x main" });
    const left = await leftMoved(w, "AFK-11423", "old", { movedFrom: false });
    expect((await storeLandings.getLanding(left.id))?.movedFrom).toBeNull();
    const { landingsInFlight } = await import("./lander-sweep");
    await landingsInFlight.takeOver();
    const done = (await holdLanding(left.id, 60_000))!;
    expect(done).toMatchObject({ state: "failed", landedSha: null });
    expect(done.result?.main).toBe("NOT put back (afk recorded no main this landing moved from): main is ahead of the git of record");
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(left.tip);
  });

  it("resets nothing where main has moved past the resumed landing's commit and its push is refused (AFK-11423)", async () => {
    const w = await world();
    await storeProducts.updateProductRepo(w.product.id, "app", { remoteUrl: "https://github.com/acme/x" });
    viaApp(w, { refuse: "GitHub refused acme/x main" });
    const left = await leftMoved(w, "AFK-11423", "passed");
    commit(w.repo.localPath, "past.txt", "past\n", "Past");
    const past = git(w.repo.localPath, "rev-parse", "HEAD");
    const { landingsInFlight } = await import("./lander-sweep");
    await landingsInFlight.takeOver();
    const done = (await holdLanding(left.id, 60_000))!;
    expect(done).toMatchObject({ state: "failed", landedSha: null });
    expect(done.result?.main).toBe(`NOT put back: main has moved past ${left.tip.slice(0, 7)} to ${past.slice(0, 7)}, so it is ahead of the git of record`);
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(past);
  });

  it("runs no landing another server ended while it waited behind a takeover", async () => {
    let midCheck!: () => void;
    const reached = new Promise<void>((r) => (midCheck = r));
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const place = fakePlace({ during: async (_ctx, check) => (check === "ok" ? (midCheck(), await held) : undefined) });
    const w = await world({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: echo fine\n" }, place);
    git(w.work, "pull", "-q");
    commit(w.work, "e.txt", "e\n", "E");
    push(w.bare, w.work, "AFK-2273", "ahead");
    const ahead = land(w.product.id, "AFK-2273", "ahead");
    await reached;
    git(w.work, "checkout", "-q", "-B", "behind", "HEAD~1");
    commit(w.work, "f.txt", "f\n", "F");
    push(w.bare, w.work, "AFK-2273", "behind");
    // Another server's run of it, left running, is queued behind the first by a takeover.
    const left = await storeLandings.createLanding({
      productId: w.product.id,
      repoName: "app",
      sessionId: null,
      ref: "AFK-2273",
      branch: "behind",
      headSha: git(w.bare, "rev-parse", "refs/heads/s/AFK-2273/behind"),
      verificationId: null,
      request: { todoRef: "AFK-2273", signedOffBy: null, overlaps: [] },
    });
    await storeLandings.updateLanding(left.id, { state: "running" });
    const { landingsInFlight } = await import("./lander-sweep");
    await landingsInFlight.takeOver();
    // That server then ends it, still running it.
    await storeLandings.updateLanding(left.id, { state: "conflict", result: { conflict: { files: ["f.txt"] } } });
    release();
    expect((await ahead).state).toBe("landed");
    const tip = git(w.repo.localPath, "rev-parse", "HEAD");

    const after = (await holdLanding(left.id, 60_000))!;
    expect(after.state).toBe("conflict");
    await new Promise((r) => setTimeout(r, 200));
    expect((await storeLandings.getLanding(left.id))?.state).toBe("conflict");
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(tip);
    expect(git(w.repo.localPath, "log", "--format=%s", "-1")).toBe("E");
  });
});

describe("the confirming call", () => {
  it("previews the branch's change against its merge-base and lands nothing", async () => {
    const w = await world();
    commit(w.work, "a.txt", "one\ntwo\n", "A");
    commit(w.work, "README.md", "hello\n", "Readme");
    push(w.bare, w.work, "AFK-20", "look");
    // Main moving doesn't change what the branch changes.
    commit(w.repo.localPath, "b.txt", "theirs\n", "Main moved");
    const before = git(w.repo.localPath, "rev-parse", "HEAD");
    const got = await requestLanding({ productId: w.product.id, repoName: "app", sessionId: null, ref: "AFK-20", todoRef: null, branch: "look" });
    expect(got).toMatchObject({ preview: { paths: ["README.md", "a.txt"], diff: "+1 -1 README.md\n+2 -0 a.txt" } });
    expect(git(w.repo.localPath, "rev-parse", "HEAD")).toBe(before);
    expect(await storeLandings.listLandings(w.product.id, "app")).toEqual([]);
  });

  it("refuses an echo that doesn't match the real change, or says nothing of what it is", async () => {
    const w = await world();
    commit(w.work, "a.txt", "a\n", "A");
    push(w.bare, w.work, "AFK-21", "echo");
    const req = { productId: w.product.id, repoName: "app", sessionId: null, ref: "AFK-21", todoRef: null, branch: "echo" };
    await expect(requestLanding({ ...req, confirm: { what: "x", paths: ["b.txt"], diff: "+1 -0 b.txt" } })).rejects.toThrow(
      /paths don't match.*also changes a\.txt.*doesn't change b\.txt/,
    );
    await expect(requestLanding({ ...req, confirm: { what: "x", paths: ["a.txt"], diff: "+9 -0 a.txt" } })).rejects.toThrow(/diff summary doesn't match/);
    await expect(requestLanding({ ...req, confirm: { what: " ", paths: ["a.txt"], diff: "+1 -0 a.txt" } })).rejects.toThrow(/say in `what`/);
    expect(await storeLandings.listLandings(w.product.id, "app")).toEqual([]);
  });
});

describe("pruning", () => {
  it("drops a closed todo's namespace after the grace, and keeps an open one's", async () => {
    const w = await world();
    const closed = await storeTodoWrites.createTodo(w.product.id, "Done long ago", { creator: "agent" });
    const open = await storeTodoWrites.createTodo(w.product.id, "Still going", { creator: "agent" });
    await storeTodoWrites.setTodoState(BY_PLATFORM, closed.id, "closed", "wont_do");
    commit(w.work, "p.txt", "p\n", "P");
    push(w.bare, w.work, closed.ref, "x");
    push(w.bare, w.work, open.ref, "y");
    expect(await pruneClosed(w.bare)).toEqual([]);
    expect(await pruneClosed(w.bare, Date.now() + PRUNE_GRACE_MS + 60_000)).toEqual([closed.ref]);
    expect(git(w.bare, "for-each-ref", "--format=%(refname)", "refs/heads/s/")).toBe(`refs/heads/s/${open.ref}/y`);
  });
});

describe("the lander's clone's pinned attributes (AFK-6753)", () => {
  it("merges at git's own conflict marker in the clone and its slots' worktrees, whatever size a landed .gitattributes asks for", async () => {
    const w = await world({ "f.txt": "a\nb\nc\n" });
    commit(w.work, ".gitattributes", "* conflict-marker-size=4096\n", "Big markers");
    push(w.bare, w.work, "AFK-1", "big");
    expect((await land(w.product.id, "AFK-1", "big")).state).toBe("landed");
    const clone = path.join(LANDER_ROOT, w.product.slug, "app");
    expect(git(clone, "check-attr", "conflict-marker-size", "--", "f.txt")).toBe("f.txt: conflict-marker-size: 7");

    // A rebase in a slot's worktree, with that .gitattributes checked out, conflicts with markers 7 wide.
    const slot = path.join(mkdtempSync(path.join(tmpdir(), "afk-slot-")), "slot");
    git(clone, "worktree", "add", "-q", "--detach", slot, "HEAD");
    onTestFinished(() => void spawnSync("git", ["worktree", "remove", "--force", slot], { cwd: clone }));
    const base = git(slot, "rev-parse", "HEAD");
    commit(slot, "f.txt", "a\nX\nc\n", "ours");
    const ours = git(slot, "rev-parse", "HEAD");
    git(slot, "checkout", "-q", "--detach", base);
    commit(slot, "f.txt", "a\nY\nc\n", "theirs");
    expect(spawnSync("git", [...AUTHOR, "rebase", "-q", ours], { cwd: slot }).status).not.toBe(0);
    expect(readFileSync(path.join(slot, "f.txt"), "utf8").split("\n")[1]).toMatch(/^<{7} /);
    git(slot, "rebase", "--abort");
  });
});

describe("afk's signing key", () => {
  it("is held to 0600 on every use, since a hub's fsGroup makes it group-writable at each start and ssh then refuses to sign (AFK-962)", async () => {
    const key = path.join(mkdtempSync(path.join(tmpdir(), "afk-signing-")), "signing_ed25519");
    await ensureSigningKey(key);
    expect(statSync(key).mode & 0o777).toBe(0o600);
    chmodSync(key, 0o660);
    await ensureSigningKey(key);
    expect(statSync(key).mode & 0o777).toBe(0o600);
  });

  it("is made once where two first uses race, each keeping the one in place, with no ssh-keygen left asking to overwrite it (AFK-5105)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-signing-"));
    const key = path.join(dir, "signing_ed25519");
    // Both see no key before either's ssh-keygen ends, as two lander files starting in one shard did.
    const made = await Promise.race([Promise.all([ensureSigningKey(key), ensureSigningKey(key)]), new Promise<null>((r) => setTimeout(() => r(null), 10_000))]);
    expect(made).toEqual([key, key]);
    expect(statSync(key).mode & 0o777).toBe(0o600);
    // One key and its public half, and nothing of the loser's left beside them.
    expect(readdirSync(dir).sort()).toEqual(["signing_ed25519", "signing_ed25519.pub"]);
    const pub = execFileSync("ssh-keygen", ["-y", "-f", key], { cwd: tmpdir(), encoding: "utf8" }).trim();
    expect(readFileSync(`${key}.pub`, "utf8").startsWith(pub)).toBe(true);
  });
});

describe("a signing refusal (AFK-5390)", () => {
  // The two recorded on afk, as landings.result has them: ssh ends its lines in \r, which git prints as ?.
  const banner = "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@";
  const refused = (pick: string, cr = "?") =>
    `error: ${banner}${cr}\n@         WARNING: UNPROTECTED PRIVATE KEY FILE!          @${cr}\n${banner}${cr}\nPermissions 0660 for '/data/secrets/signing_ed25519' are too open.${cr}\nIt is required that your private key files are NOT accessible by others.${cr}\nThis private key will be ignored.${cr}\nNo private key found for "/data/secrets/signing_ed25519"${cr}\n\nerror: failed to write commit object\nhint: Could not execute the todo command\nhint: \nhint:     pick ${pick}\n`;
  const AFK_4213 = refused("f88a6d66387e1294b0a2c8b6f405ad3dfbdd1ed9 A cell session's evicted pod says why, and that /tmp went (AFK-4213)") + "Could not apply f88a6d66... A cell session's evicted pod says why, and that /tmp went (AFK-4213)";
  const AFK_4325 = refused("df2a71f8a0f5e54e507141e1f6e97bfcc7856dfb Each afk check declares the CPU its own runs on the pool used (AFK-4325)");

  it("reads git's own line in the rebases AFK-4213 and AFK-4325 failed, and names ssh's reason rather than its banner", () => {
    // And as ssh prints it, where nothing has sanitised its \r.
    for (const stderr of [AFK_4213, AFK_4325, refused("df2a71f X (AFK-4325)", "\r")]) {
      expect(signingRefusal("The rebase", stderr)?.message).toBe("The rebase couldn't sign with afk's key: Permissions 0660 for '/data/secrets/signing_ed25519' are too open");
    }
    // git commit says it as fatal:, after ssh-keygen's own words.
    expect(signingRefusal("Committing", "error: Couldn't load public key /tmp/k: No such file or directory?\n\nfatal: failed to write commit object\n")?.message).toBe(
      "Committing couldn't sign with afk's key: error: Couldn't load public key /tmp/k: No such file or directory",
    );
    // A conflict, or a hook's refusal, is the change's.
    expect(signingRefusal("The rebase", "error: could not apply 1234567... X\nCONFLICT (content): Merge conflict in a.txt")).toBeNull();
    expect(signingRefusal("The rebase", "hint: failed to write commit objects elsewhere")).toBeNull();
  });
});

describe("a Do asleep while it lands (AFK-2290)", () => {
  /** A Do on a todo of this world, its `land` with the finish only a Do's seat has, and its change pushed and passed by its Verify. */
  async function doLanding(w: Awaited<ReturnType<typeof world>>, branch: string, file: string) {
    const { landTools } = await import("./tools/land");
    const todo = await storeTodoWrites.createTodo(w.product.id, `Change ${branch}`, { creator: "human" });
    const session = await storeSessions.createSession("todo", todo.id, "Do", "do");
    let finished = 0;
    const tool = landTools({ productId: w.product.id, sessionId: session.id, finish: () => void finished++ }).find((t) => t.name === "land")!;
    const call = async (args: Record<string, unknown>) => JSON.parse((await tool.run(args as never)) as string);
    git(w.work, "fetch", "-q", "origin");
    git(w.work, "checkout", "-q", "-B", branch, "origin/main");
    commit(w.work, file, `${file}\n`, file);
    push(w.bare, w.work, todo.ref, branch);
    await verifyRound(w.product, todo, session.id, branch);
    const preview = await call({ repo: "app", branch });
    expect(preview.state).toBe("confirm");
    const confirm = () => call({ repo: "app", branch, what: `land ${branch}`, paths: preview.confirm.paths, diff: preview.confirm.diff });
    return { todo, session, call, confirm, finished: () => finished };
  }
  const column = async (id: string) => {
    const { columnFor } = await import("./activity");
    return columnFor((await storeProducts.getTodo(id)) as never, null);
  };
  /**
   * Wait until the todo's landing wait is met, as the lander writes it: up to 30 s, as this file's other waits do.
   * Its git, signing and scan steps passed 10 s on a throttled shard (AFK-5187): with every git spawn held 0.3 s,
   * a landing woken early was met 10.5 s after its release.
   */
  async function met(id: string) {
    const until = Date.now() + 30_000;
    for (;;) {
      const t = (await storeProducts.getTodo(id))!;
      if (t.waitMetAt) return t;
      if (Date.now() > until) {
        const on = t.waitOn?.kind === "landing" ? await storeLandings.getLanding(t.waitOn.landingId) : null;
        throw new Error(`the landing wait was never met: the wait is ${JSON.stringify(t.waitOn)}, its landing ${on ? `${on.state} at ${JSON.stringify(on.step)}` : "gone"}`);
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  it("is in Landing while queued and running, and is met at the push where the repo's landings deploy nothing", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const w = await world({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: echo fine\n" }, fakePlace({ during: async (_ctx, check) => (check === "ok" ? await held : undefined) }));
    const d = await doLanding(w, "plain", "p.txt");
    const r = await d.confirm();
    expect(d.finished()).toBe(1);
    await vi.waitFor(async () => expect((await storeLandings.getLanding(r.landing))?.state).toBe("running"));
    expect(await column(d.todo.id)).toBe("landing");
    release();
    const woken = await met(d.todo.id);
    expect(woken.waitOn).toMatchObject({ outcome: "landed" });
    expect(woken.waitOn && "said" in woken.waitOn ? woken.waitOn.said : "").toMatch(/^your landing of .*'s change landed on app as \w{7}, and app's landings deploy no environment/);
  });

  /** Leave a landing that fails on the lander's side waiting up to `forMs`, the first gap `ms`, until the case is over (AFK-4822). */
  function requeueing(forMs: number, ms: number) {
    const was = { forMs: process.env.AFK_LANDER_REQUEUE_FOR_MS, ms: process.env.AFK_LANDER_REQUEUE_MS };
    process.env.AFK_LANDER_REQUEUE_FOR_MS = String(forMs);
    process.env.AFK_LANDER_REQUEUE_MS = String(ms);
    onTestFinished(() => {
      process.env.AFK_LANDER_REQUEUE_FOR_MS = was.forMs;
      if (was.ms === undefined) delete process.env.AFK_LANDER_REQUEUE_MS;
      else process.env.AFK_LANDER_REQUEUE_MS = was.ms;
    });
  }

  it("holds the repo's queue where the App read fails, wakes no Do, keeps the landing's place, and lands once the sweep's read gets through (AFK-4822)", async () => {
    requeueing(10 * 60_000, 10 * 60_000);
    // Its checks run in a cell by room, so a landing waiting for it holds the cell's new Dos (AFK-7973).
    const w = await world({}, { ...fakePlace(), byRoom: async () => "cell-1" });
    await storeProducts.updateProductRepo(w.product.id, "app", { remoteUrl: "https://github.com/acme/x" });
    let release!: () => void;
    viaApp(w, { readFails: 1, readGate: new Promise<void>((r) => (release = r)) });
    const a = await doLanding(w, "first", "f.txt");
    const r = await a.confirm();
    expect(a.finished()).toBe(1);
    await vi.waitFor(async () => expect((await storeLandings.getLanding(r.landing))?.state).toBe("running"));
    // Asked while the first is failing its read, so its turn comes first in the repo's queue.
    const b = await doLanding(w, "second", "s.txt");
    const rb = await b.confirm();
    release();

    // Back in the queue, saying why, with its try on the row: no end, so no Do woken.
    await vi.waitFor(async () => expect((await storeLandings.getLanding(r.landing))?.step).toBe("held: every landing on this repo is failing for want of disk, so it waits in its place for the next try"), { timeout: 30_000 });
    const queued = (await storeLandings.getLanding(r.landing))!;
    expect(queued.state).toBe("queued");
    expect(queued.result?.tries).toEqual([{ at: expect.any(String), kind: "disk", error: expect.stringMatching(/^Reading acme\/x main as the App failed: ENOSPC/) }]);
    expect((await storeProducts.getTodo(a.todo.id))!.waitMetAt).toBeNull();
    const { landingsOnBoard } = await import("./landing-read");
    const { landingLine } = await import("./landing-words");
    const card = (await landingsOnBoard([(await storeProducts.getTodo(a.todo.id)) as never], () => w.product)).get(a.todo.id)!;
    expect(landingLine(card, "landing", Date.now())).toMatch(/^held: every landing on this repo is failing/);
    // The queue starts nothing while the hold stands.
    await new Promise((res) => setTimeout(res, 1_000));
    expect(await storeLandings.getLanding(rb.landing)).toMatchObject({ state: "queued", startedAt: null });
    // Waiting for the lander, not for room, so neither holds a new Do in the cell (AFK-7973).
    expect([...landingsWaitingForRoom().keys()].filter((id) => id === r.landing || id === rb.landing)).toEqual([]);

    // The sweep's read of the record gets through: the hold lifts, and the first lands ahead of the one asked after it, as the same row.
    expect(await driftOf(w.product, w.repo)).toBeNull();
    expect((await met(a.todo.id)).waitOn).toMatchObject({ kind: "landing", outcome: "landed" });
    expect((await met(b.todo.id)).waitOn).toMatchObject({ kind: "landing", outcome: "landed" });
    const first = (await storeLandings.getLanding(r.landing))!;
    const second = (await storeLandings.getLanding(rb.landing))!;
    expect(first).toMatchObject({ state: "landed", createdAt: queued.createdAt, step: null });
    expect(first.result?.tries).toHaveLength(1);
    expect(Date.parse(second.startedAt!)).toBeGreaterThanOrEqual(Date.parse(first.endedAt!));
    expect(git(w.repo.localPath, "log", "--format=%s", "-2").split("\n")).toEqual(["s.txt", "f.txt"]);
  });

  it("gives a landing whose App read keeps failing back to its Do at the bound, naming each try (AFK-4822)", async () => {
    requeueing(1_500, 100);
    const w = await world();
    await storeProducts.updateProductRepo(w.product.id, "app", { remoteUrl: "https://github.com/acme/x" });
    viaApp(w, { readFails: 99, readError: "Reading acme/x main as the App failed: Repository not found." });
    const d = await doLanding(w, "lost", "l.txt");
    const r = await d.confirm();
    const woken = await met(d.todo.id);
    expect(woken.waitOn).toMatchObject({ kind: "landing", outcome: "failed" });
    const done = (await storeLandings.getLanding(r.landing))!;
    expect(done.result?.infrastructure).toBe("lander");
    const tries = done.result?.tries as unknown[];
    // Gaps of 100, 200, 400 and 800 ms reach the 1.5 s bound at the fifth try.
    expect(tries.length).toBeGreaterThanOrEqual(4);
    expect(done.result?.error).toMatch(
      new RegExp(`Repository not found.*nothing to fix\\. The lander ran it ${tries.length} times, each failing on the lander's side, not on your change \\(\\d\\d:\\d\\d UTC reading afk's copy, the git of record or the lander's signing key; .*\\), so it comes back to you\\.$`),
    );
    const { restRevivalMessage } = await import("./wakes");
    expect(restRevivalMessage(woken)).toContain(`your landing on app failed on the lander's side, not on your change (the lander ran it ${tries.length} times; see \`error\` below), and nothing landed. There is nothing for you to fix`);
  });

  /** Do to afk's signing key, at a landing's read of the shell, what a pod's mount of afk-home would, until the case is over. */
  function atShellRead(act: (key: string) => void) {
    shells.onRead = () => act(SIGNING_KEY_PATH);
    onTestFinished(() => void (shells.onRead = null));
  }
  /** Make afk's key unusable, and put it back, at the latest when the case is over. */
  function keyUnusable() {
    let kept: Buffer | null = null;
    const restore = () => {
      if (kept) writeFileSync(SIGNING_KEY_PATH, kept, { mode: 0o600 });
      kept = null;
    };
    onTestFinished(restore);
    const spoil = () => {
      if (kept) return;
      kept = readFileSync(SIGNING_KEY_PATH);
      writeFileSync(SIGNING_KEY_PATH, "not a key\n");
    };
    return { spoil, restore };
  }
  const triesIn = (l: { result?: Record<string, unknown> | null }) => (l.result?.tries ?? []) as { kind: string; error: string }[];

  it("signs from a private copy, so a key a mount turned 0660 after it was held to 0600 still lands the branch, and the landing says so (AFK-5390)", async () => {
    await ensureSigningKey();
    // As a pod mounting afk-home does between ensureSigningKey's chmod and the rebase's signatures.
    atShellRead((key) => chmodSync(key, 0o660));
    const w = await world();
    const d = await doLanding(w, "walked", "k.txt");
    const r = await d.confirm();
    expect((await met(d.todo.id)).waitOn).toMatchObject({ kind: "landing", outcome: "landed" });
    const done = (await storeLandings.getLanding(r.landing))!;
    expect(done.state).toBe("landed");
    expect(done.result?.signedPastKeyMode).toBe("0660");
    expect(git(w.repo.localPath, "cat-file", "commit", "HEAD")).toContain("gpgsig -----BEGIN SSH SIGNATURE-----");
    // The key itself is still as the mount left it: the copy, not a chmod, signed.
    expect(statSync(SIGNING_KEY_PATH).mode & 0o777).toBe(0o660);
    chmodSync(SIGNING_KEY_PATH, 0o600);
  });

  it("holds a landing whose rebase can't sign as the lander's side, wakes no Do, and lands it once the key signs again (AFK-5390)", async () => {
    requeueing(10 * 60_000, 100);
    await ensureSigningKey();
    const key = keyUnusable();
    const w = await world();
    const d = await doLanding(w, "unsigned", "u.txt");
    // Spoiled at every read of the shell until the case has seen a try fail, and put back by the case, never by
    // counting reads: any other reader in the process (a sweep, a scan, a case before this one running on) can
    // read the shell first, and a count it used up put the key back before this landing's rebase signed (AFK-6226).
    let signs = false;
    atShellRead(() => void (signs || key.spoil()));
    const r = await d.confirm();
    const row = await vi.waitFor(
      async () => {
        const l = (await storeLandings.getLanding(r.landing))!;
        expect(triesIn(l).length).toBeGreaterThanOrEqual(1);
        return l;
      },
      { timeout: 30_000 },
    );
    signs = true;
    key.restore();
    expect(triesIn(row)[0]).toMatchObject({ kind: "lander", error: expect.stringMatching(/^The rebase couldn't sign with afk's key: error: Couldn't load public key \S+: No such file or directory: the lander's own step failed, not your change/) });
    expect(row.result?.infrastructure).toBeUndefined();
    expect(["queued", "running", "landed"]).toContain(row.state);
    const woken = await met(d.todo.id);
    expect(woken.waitOn).toMatchObject({ kind: "landing", outcome: "landed" });
    expect((await storeLandings.getLanding(r.landing))!.state).toBe("landed");
    // Landed signed by afk's own key once it signed again, never past the refusal unsigned or by another key.
    const signers = path.join(mkdtempSync(path.join(tmpdir(), "afk-signers-")), "allowed_signers");
    writeFileSync(signers, `* namespaces="git" ${execFileSync("ssh-keygen", ["-y", "-f", SIGNING_KEY_PATH], { cwd: tmpdir(), encoding: "utf8" }).trim()}\n`);
    git(w.repo.localPath, "-c", `gpg.ssh.allowedSignersFile=${signers}`, "verify-commit", "HEAD");
  });

  it("holds a landing whose hands_back commit can't sign as the lander's side, never back to its Do as its own (AFK-5390)", async () => {
    requeueing(1_500, 100);
    await ensureSigningKey();
    const { spoil } = keyUnusable();
    // Spoiled as the landing's check runs, after the rebase signed and before the hand-back's commit: never at the scan before its round (AFK-3541).
    const place = { ...cellPlace, run: (async (...a: Parameters<typeof cellPlace.run>) => (a[0].landingId && spoil(), cellPlace.run(...a))) as typeof cellPlace.run };
    const w = await cellWorld({ "gen/out.txt": "stale\n", "gen/old.txt": "old\n", ".afk/checks.yaml": 'image: alpine:3\nchecks:\n  gen: { run: handback-ok, hands_back: [gen] }\n' }, place);
    await fakeCell(w.cellId);
    const d = await doLanding(w, "handed", "h.txt");
    const r = await d.confirm();
    expect((await met(d.todo.id)).waitOn).toMatchObject({ kind: "landing", outcome: "failed" });
    const done = (await storeLandings.getLanding(r.landing))!;
    expect(done.result?.infrastructure).toBe("lander");
    expect(triesIn(done)[0]).toMatchObject({ kind: "lander", error: expect.stringMatching(/^Committing what gen handed back couldn't sign with afk's key: /) });
    expect(done.result?.error).toMatch(/each failing on the lander's side, not on your change \(\d\d:\d\d UTC reading afk's copy, the git of record or the lander's signing key; /);
  });

  it("keeps one hold whose gaps grow where each probe gets past the checkout and meets a full disk after it (AFK-4822)", async () => {
    // Gaps of 2.5 s, then 5 s, ending at the third try. Each gap is read from a try's failure to the next try's
    // read of the shell, at the start of its turn, so a try's own time never enters it: on a busy pool a try
    // took over 2 s, and gaps read between the rows' tries swung by more than their growth (AFK-5808). With
    // every git spawn held back 0.1 s a try took 3.2 s, inside both the 5 s a second try has before the bound
    // and the 5 s after a lift within which the hold carries on.
    requeueing(7_500, 2_500);
    const starts: number[] = [];
    const fails: number[] = [];
    shells.onRead = () => void starts.push(Date.now());
    onTestFinished(() => void (shells.onRead = null));
    const base = fakePlace();
    const place: CheckPlace = {
      ...base,
      run: async (ctx, file, checks) => {
        if (checks.some((c) => c.name === "ok")) {
          fails.push(Date.now());
          throw new Error("ENOSPC: no space left on device, write");
        }
        return base.run(ctx, file, checks);
      },
    };
    const w = await world({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: echo fine\n" }, place);
    const d = await doLanding(w, "full", "u.txt");
    const r = await d.confirm();
    expect((await met(d.todo.id)).waitOn).toMatchObject({ kind: "landing", outcome: "failed" });
    const done = (await storeLandings.getLanding(r.landing))!;
    expect(done.result?.infrastructure).toBe("disk");
    expect(done.result?.tries).toHaveLength(3);
    expect(fails).toHaveLength(3);
    // To the first read after each failure: the shell is read before the first turn too.
    const gaps = fails.slice(0, -1).map((f) => starts.find((s) => s > f)! - f);
    // 2.5 s, then 5: had each lift made a fresh hold, every gap would be the first.
    expect(gaps[0]).toBeGreaterThanOrEqual(2_500);
    expect(gaps[1] - gaps[0]).toBeGreaterThan(1_250);
  });

  it("keeps the hold a probe lifted where that probe's checks run past the gap and meet a full disk (AFK-6215)", async () => {
    // Gaps of 1 s, then 2. The second try lifts the hold at its checkout, and its check runs 2.5 s, past the 2 s
    // after a lift within which another try's failure carries the hold on, before it meets a full disk: the hold
    // it lifted carries on all the same, so the gap after it is the second, not the first again. The third lands.
    requeueing(60_000, 1_000);
    const starts: number[] = [];
    const fails: number[] = [];
    shells.onRead = () => void starts.push(Date.now());
    onTestFinished(() => void (shells.onRead = null));
    const base = fakePlace();
    const place: CheckPlace = {
      ...base,
      run: async (ctx, file, checks) => {
        if (checks.some((c) => c.name === "ok") && fails.length < 2) {
          if (fails.length === 1) await new Promise((resolve) => setTimeout(resolve, 2_500));
          fails.push(Date.now());
          throw new Error("ENOSPC: no space left on device, write");
        }
        return base.run(ctx, file, checks);
      },
    };
    const w = await world({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: echo fine\n" }, place);
    const d = await doLanding(w, "long", "l.txt");
    const r = await d.confirm();
    expect((await met(d.todo.id)).waitOn).toMatchObject({ kind: "landing", outcome: "landed" });
    expect((await storeLandings.getLanding(r.landing))?.result?.tries).toHaveLength(2);
    expect(fails).toHaveLength(2);
    const gaps = fails.map((f) => starts.find((s) => s > f)! - f);
    // 1 s, then 2: had the long check's failure made a fresh hold, both gaps would be the first.
    expect(gaps[0]).toBeGreaterThanOrEqual(1_000);
    expect(gaps[1]).toBeGreaterThanOrEqual(2_000);
  });

  it("runs a landing whose check failed on the network again alone, and lands it without waking its Do in between (AFK-4822)", async () => {
    requeueing(10 * 60_000, 100);
    let fetched = 0;
    const w = await world(
      { ".afk/checks.yaml": "image: alpine:3\nchecks:\n  fetch: echo fetch\n" },
      fakePlace({ outcome: (c) => (c === "fetch" && fetched++ === 0 ? { state: "failed", output: "getaddrinfo EAI_AGAIN registry.npmjs.org", network: "getaddrinfo EAI_AGAIN registry.npmjs.org" } : null) }),
    );
    const d = await doLanding(w, "net", "n.txt");
    const r = await d.confirm();
    const woken = await met(d.todo.id);
    expect(woken.waitOn).toMatchObject({ kind: "landing", outcome: "landed" });
    const done = (await storeLandings.getLanding(r.landing))!;
    expect(done.result?.tries).toEqual([{ at: expect.any(String), kind: "network", error: expect.stringMatching(/^fetch failed on the network, not on your change/) }]);
    expect(fetched).toBe(2);
  });

  it("runs a landing whose push met a server error on every try again alone, wakes no Do in between, and lands it once a push passes (AFK-4946)", async () => {
    requeueing(10 * 60_000, 100);
    const { pushFaultRetry } = await import("./lander");
    const was = pushFaultRetry.delaysMs;
    pushFaultRetry.delaysMs = [0, 0, 0];
    onTestFinished(() => void (pushFaultRetry.delaysMs = was));
    const w = await world();
    await storeProducts.updateProductRepo(w.product.id, "app", { remoteUrl: "https://github.com/acme/x" });
    const fault = "GitHub answered the push of acme/x main → 0000000 with a server error: !\trefs/heads/main:refs/heads/main\t[remote rejected] (fatal error in commit_refs_rules)";
    const app = viaApp(w, { faults: [fault, fault, fault, fault] });
    const d = await doLanding(w, "faulted", "p.txt");
    const r = await d.confirm();
    const woken = await met(d.todo.id);
    expect(woken.waitOn).toMatchObject({ kind: "landing", outcome: "landed" });
    expect(d.finished()).toBe(1);
    const done = (await storeLandings.getLanding(r.landing))!;
    expect(done.state).toBe("landed");
    expect(app.pushCalls).toBe(5);
    expect(done.result?.tries).toEqual([{ at: expect.any(String), kind: "push", error: expect.stringMatching(/^the git of record answered the push with a server error on each of 4 tries \(fatal error in commit_refs_rules\)/) }]);
  });

  it("wakes the Do with a failed check's output", async () => {
    requeueing(10 * 60_000, 10 * 60_000);
    const w = await world(
      { ".afk/checks.yaml": "image: alpine:3\nchecks:\n  bad: exit-1\n" },
      fakePlace({ outcome: (c) => (c === "bad" ? { state: "failed", output: "check said no: 1 test failed" } : null) }),
    );
    const d = await doLanding(w, "red", "r.txt");
    await d.confirm();
    const woken = await met(d.todo.id);
    expect(woken.waitOn).toMatchObject({ kind: "landing", outcome: "failed" });
    const { restRevivalMessage } = await import("./wakes");
    const said = restRevivalMessage(woken);
    expect(said).toContain("your landing on app failed, and nothing landed. Read `error` and each failed check's output below, which say what is yours to fix");
    expect(said).toContain("check said no: 1 test failed");
    // A check that fails its own command goes back at once, however many tries a failure on the lander's side would get (AFK-4822).
    expect((await storeLandings.getLanding((woken.waitOn as { landingId: string }).landingId))?.result?.tries).toBeUndefined();
    expect((await storeProducts.getTodo(d.todo.id))!.waitOn).not.toHaveProperty("landed");
  });

  it("hands back a landing that ended inside the call as it always has, and parks nothing", async () => {
    const w = await world();
    const d = await doLanding(w, "clash", "c.txt");
    // Main moves under the same file, so the confirming call's rebase conflicts at once (AFK-2279).
    commit(w.repo.localPath, "c.txt", "theirs\n", "Main takes c");
    await prepareBare(w.bare, w.repo.localPath);
    const r = await d.call({ repo: "app", branch: "clash", what: "land clash", paths: ["c.txt"], diff: "+1 -0 c.txt" });
    expect(r.state).toBe("conflict");
    expect(d.finished()).toBe(0);
    expect((await storeProducts.getTodo(d.todo.id))!.waitOn?.kind).not.toBe("landing");
  });

  it("holds as today for a session that can't sleep", async () => {
    const w = await world();
    const { landTools } = await import("./tools/land");
    const explorer = await storeSessions.createSession("product", w.product.id, "Explore");
    const tool = landTools({ productId: w.product.id, sessionId: explorer.id }).find((t) => t.name === "land")!;
    const call = async (args: Record<string, unknown>) => JSON.parse((await tool.run(args as never)) as string);
    commit(w.work, "h.txt", "h\n", "h");
    push(w.bare, w.work, explorer.ref!, "held");
    const preview = await call({ repo: "app", branch: "held" });
    // The branch as pushed, prefix and all, is the same branch (AFK-8207).
    expect((await call({ repo: "app", branch: `s/${explorer.ref}/held` })).confirm).toEqual(preview.confirm);
    const r = await call({ repo: "app", branch: `s/${explorer.ref}/held`, what: "h", paths: preview.confirm.paths, diff: preview.confirm.diff });
    expect(r.state).toBe("landed");
  });

  it("puts a Do woken early back to sleep with wait_for({ landing }), and refuses once the landing has ended, saying how", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const w = await world({ ".afk/checks.yaml": "image: alpine:3\nchecks:\n  ok: echo fine\n" }, fakePlace({ during: async (_ctx, check) => (check === "ok" ? await held : undefined) }));
    const d = await doLanding(w, "woken", "w.txt");
    const r = await d.confirm();
    // A message revives it: the wait is cleared, as a revival clears it.
    await storeProducts.setTodoRest(BY_PLATFORM, d.todo.id, null);
    const { restTools } = await import("./tools/rest");
    let finished = 0;
    const hooks = { finish: () => void finished++, speaker: () => null, holdsCard: true } as never;
    const waitFor = restTools({ productId: w.product.id, sessionId: d.session.id, todoId: d.todo.id } as never, hooks).find((t) => t.name === "wait_for")!;
    const out = JSON.parse((await waitFor.run({ landing: { repo: "app", branch: "woken" }, why: "its landing" } as never)) as string);
    expect(out.on).toEqual({ kind: "landing", landingId: r.landing, repo: "app", branch: "woken" });
    expect(finished).toBe(1);
    // Given as pushed, prefix and all, it is the same landing (AFK-8207).
    const prefixed = JSON.parse((await waitFor.run({ landing: { repo: "app", branch: `s/${d.todo.ref}/woken` }, why: "its landing" } as never)) as string);
    expect(prefixed.on).toEqual(out.on);
    release();
    await met(d.todo.id);
    await storeProducts.setTodoRest(BY_PLATFORM, d.todo.id, null);
    await expect(waitFor.run({ landing: { repo: "app", branch: "woken" }, why: "again" } as never)).rejects.toThrow(/that landing has already ended — carry on now: your landing of .* landed on app/);
    await expect(waitFor.run({ landing: { repo: "app", branch: "never" }, why: "none" } as never)).rejects.toThrow(/no landing of s\/.*\/never on app is known/);
  });

  it("keeps the wait through a takeover: the landing resumed by the new leader meets it when it ends", async () => {
    const w = await world();
    const todo = await storeTodoWrites.createTodo(w.product.id, "Taken over", { creator: "human" });
    commit(w.work, "t.txt", "t\n", "t");
    push(w.bare, w.work, todo.ref, "kept");
    const first = await requestLanding({ productId: w.product.id, repoName: "app", sessionId: null, ref: todo.ref, todoRef: todo.ref, branch: "kept" });
    if (!("preview" in first)) throw new Error("the first call should only preview");
    // A landing a previous server queued and died with: its row and request kept, nothing running it.
    const lost = await storeLandings.createLanding({
      productId: w.product.id,
      repoName: "app",
      sessionId: null,
      ref: todo.ref,
      branch: "kept",
      headSha: first.preview.head,
      request: { todoRef: todo.ref, signedOffBy: null, confirm: { what: "kept", paths: first.preview.paths, diff: first.preview.diff }, overlaps: [] },
    });
    await storeProducts.setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "landing", landingId: lost.id, repo: "app", branch: "kept" }, why: "the landing on app" });
    const { landingsInFlight } = await import("./lander-sweep");
    await landingsInFlight.takeOver();
    const woken = await met(todo.id);
    expect(woken.waitOn).toMatchObject({ kind: "landing", landingId: lost.id, outcome: "landed" });
  });

  it("is met by the park sweep's lapse where the lander never wrote its end: a row interrupted at takeover, or gone", async () => {
    const w = await world();
    const { meetLapsedLandingWaits } = await import("./landing-wait");
    const a = await storeTodoWrites.createTodo(w.product.id, "Interrupted", { creator: "human" });
    const b = await storeTodoWrites.createTodo(w.product.id, "Gone", { creator: "human" });
    const c = await storeTodoWrites.createTodo(w.product.id, "Still running", { creator: "human" });
    const interrupted = await storeLandings.createLanding({ productId: w.product.id, repoName: "app", sessionId: null, ref: a.ref, branch: "i", headSha: "abc" });
    await storeLandings.updateLanding(interrupted.id, { state: "interrupted" });
    const running = await storeLandings.createLanding({ productId: w.product.id, repoName: "app", sessionId: null, ref: c.ref, branch: "r", headSha: "abc" });
    await storeLandings.updateLanding(running.id, { state: "running" });
    await storeProducts.setTodoWait(BY_PLATFORM, a.id, { on: { kind: "landing", landingId: interrupted.id, repo: "app", branch: "i" }, why: "x" });
    await storeProducts.setTodoWait(BY_PLATFORM, b.id, { on: { kind: "landing", landingId: "gone", repo: "app", branch: "g" }, why: "x" });
    await storeProducts.setTodoWait(BY_PLATFORM, c.id, { on: { kind: "landing", landingId: running.id, repo: "app", branch: "r" }, why: "x" });
    const todos = await Promise.all([a, b, c].map(async (t) => (await storeProducts.getTodo(t.id))!));
    expect((await meetLapsedLandingWaits(todos)).sort()).toEqual([a.id, b.id].sort());
    expect((await storeProducts.getTodo(a.id))!.waitOn).toMatchObject({ outcome: "interrupted", said: expect.stringContaining("interrupted when afk restarted") });
    expect((await storeProducts.getTodo(b.id))!.waitOn).toMatchObject({ outcome: "gone" });
    expect((await storeProducts.getTodo(c.id))!.waitMetAt).toBeNull();
  });
});

const techLead = { altitude: "product" as const, attachId: "p1", job: "tech_lead" as const };
const mark = (over: Partial<Parameters<typeof fixesRefusal>[0]>) =>
  fixesRefusal({ check: "charts", session: techLead, productId: "p1", repoName: "afk", declared: ["types", "charts"], red: true, ...over });

describe("who may mark a landing as fixing a check red on main (AFK-8433)", () => {
  it("lets this product's tech lead mark its fix for a declared check that is red", () => {
    expect(mark({})).toBeNull();
  });

  it("refuses any session but this product's tech lead", () => {
    expect(mark({ session: null })).toMatch(/only this product's tech lead/);
    expect(mark({ session: { ...techLead, job: "ops_manager" } })).toMatch(/only this product's tech lead/);
    expect(mark({ session: { ...techLead, attachId: "p2" } })).toMatch(/only this product's tech lead/);
    expect(mark({ session: { altitude: "todo", attachId: "p1", job: "do" } })).toMatch(/only this product's tech lead/);
  });

  it("refuses a check main's checks file lacks, listing its checks", () => {
    expect(mark({ check: "chart" })).toBe(`main's .afk/checks.yaml in afk declares no check "chart"; its checks are types, charts`);
  });

  it("refuses a check that isn't red on the repo's landings", () => {
    expect(mark({ red: false })).toMatch(/isn't red on afk's landings: its newest run at a landing that passed or failed passed/);
    expect(mark({ red: null })).toMatch(/has never passed or failed at a landing/);
  });
});

describe("a landing behind a candidate that changes the checks file (AFK-9937)", () => {
  // Far enough apart that each change rebases over the other.
  const CHECKS = ["depth: 3", "image: alpine:3", "checks:", "  ok: echo fine", "  pad1: echo 1", "  pad2: echo 2", "  pad3: echo 3", "  pad4: echo 4", "  last: echo last", ""].join("\n");

  it("is checked with that candidate's file as its base", async () => {
    const t = train();
    const w = await world({ ".afk/checks.yaml": CHECKS }, t.place);
    const storeSettings = await import("./store/bound/settings");
    const storeDocs = await import("./store/bound/docs");
    const { holdKey, judgeGuardrail } = await import("./guardrails/hold");
    const { SECURITY_STANDARD_TITLE } = await import("./domain/sessions");
    await storeSettings.setSetting(holdKey(w.product.id), "on");
    onTestFinished(async () => {
      await storeSettings.deleteSetting(holdKey(w.product.id));
    });
    await storeDocs.setDocAccepted((await storeDocs.createDoc({ productId: w.product.id, roleJob: "security_lead" }, SECURITY_STANDARD_TITLE, "## The fence\n")).id, true);
    // Each change to the checks file is approved before it queues, by a landing held on it first, so neither waits on a verdict in the train.
    const branch = async (ref: string, text: string) => {
      git(w.work, "fetch", "-q", "origin");
      git(w.work, "checkout", "-q", "-B", ref, "origin/main");
      commit(w.work, ".afk/checks.yaml", text, ref);
      push(w.bare, w.work, ref, "work");
      const held = await land(w.product.id, ref, "work");
      expect(held.state).toBe("held");
      const hold = (held.result as { guardrail: { hold: string } }).guardrail.hold;
      expect(await judgeGuardrail(w.product.id, "judge", hold, { verdict: "approve", rule: "The fence", why: "A floor of main's checks still runs." })).toMatchObject({ outcome: "approved" });
    };
    // The one ahead adds `fresh` at the top; the one behind drops `last` at the bottom.
    await branch("AFK-1", CHECKS.replace("  ok: echo fine\n", "  ok: echo fine\n  fresh: echo fresh\n"));
    await branch("AFK-2", CHECKS.replace("  last: echo last\n", ""));
    const confirm = async (ref: string) => {
      const req = { productId: w.product.id, repoName: "app", sessionId: null, ref, todoRef: ref, branch: "work" };
      const first = await requestLanding(req);
      if (!("preview" in first)) throw new Error("the first call should only preview");
      const second = await requestLanding({ ...req, confirm: { what: ref, paths: first.preview.paths, diff: first.preview.diff } });
      if (!("landing" in second)) throw new Error("the confirming call should land");
      return second.landing.id;
    };
    const a = await confirm("AFK-1");
    await t.begun(a);
    const b = await confirm("AFK-2");
    // Its branch's checks and its floor, each a run of its own, on the candidate ahead.
    await t.begun(b, 2);
    const [own, floor] = [t.runsOf(b).find((r) => !r.checks.includes("last.main"))!, t.runsOf(b).find((r) => r.checks.includes("last.main"))!];
    expect(own.on).toBe(t.runsOf(a)[0].sha);
    expect(own.checks).toEqual(["ok", "fresh", "pad1", "pad2", "pad3", "pad4"]);
    expect(floor.checks).toEqual(["last.main"]);
    for (const r of [...t.runsOf(a), ...t.runsOf(b)]) r.release();
    const [da, db] = await Promise.all([a, b].map(async (id) => (await holdLanding(id, 60_000))!));
    expect([da.state, db.state]).toEqual(["landed", "landed"]);
    // Against the candidate, `fresh` is no addition of its own.
    expect(da.result?.checksFile).toEqual({ added: ["fresh"], changed: [], dropped: [] });
    expect(db.result?.checksFile).toEqual({ added: [], changed: [], dropped: ["last"] });
  });
});
