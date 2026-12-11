/**
 * A landing's gates before it queues (AFK-648): a Do's Verify before it
 * lands, the subject cap, the confirming call, and who may mark a landing as
 * fixing a check red on main.
 *
 * One of the lander's test files, split from one by subject (AFK-4132, and
 * from lander-landing.test.ts by AFK-5727). The stand-ins every one of them
 * opens with, and their shared world, are in lander-stand-ins.ts and
 * lander-testing.ts.
 */
import { BY_PLATFORM } from "./domain/todos";
import { execFileSync } from "node:child_process";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { conditionWorld } from "./condition-world.fixture";
import * as storeProducts from "./store/bound/products";
import * as storeSessions from "./store/bound/sessions";
import * as storeTodoWrites from "./store/bound/todo-writes";
import * as storeVerifications from "./store/bound/verifications";
import * as storeLandings from "./store/bound/landings";
import { prepareBare } from "./git-remote";
import { fixesRefusal, holdLanding, requestLanding, codeHealthOfBranch, secretsOfBranch } from "./lander";
import { AUTHOR, git, commit, world, push, verifyRound, land } from "./lander-testing";
// Its sandbox sets AFK_HOME, which ./repo-path and ./git-remote read at
// module load, so it is evaluated in vi.hoisted, ahead of every import.
await vi.hoisted(async () => await import("./lander-stand-ins"));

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
