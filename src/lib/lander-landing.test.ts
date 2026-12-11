/**
 * A landing's flow (AFK-648): a landing from rebase to push, taking over
 * landings in flight and a landing afk restarted under, pruning closed
 * namespaces, the lander's clone's pinned attributes, afk's signing key and a
 * signing refusal, and a Do asleep while it lands.
 *
 * One of the lander's test files, split from one by subject (AFK-4132). The
 * stand-ins every one of them opens with, and their shared world, are in
 * lander-stand-ins.ts and lander-testing.ts. Its gates before a landing
 * queues are in lander-verify.test.ts, its place in the queue in
 * lander-queue.test.ts, and landings checked together in
 * lander-train.test.ts (AFK-5727).
 */
import { BY_PLATFORM } from "./domain/todos";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import * as storeDeferredQuestions from "./store/bound/deferred-questions";
import * as storePeople from "./store/bound/people";
import * as storeProducts from "./store/bound/products";
import * as storeSessions from "./store/bound/sessions";
import * as storeTodoWrites from "./store/bound/todo-writes";
import * as storeLandings from "./store/bound/landings";
import { prepareBare } from "./git-remote";
import { LANDER_ROOT } from "./repo-path";
import { type CheckPlace } from "./check-place";
import { driftOf, ensureSigningKey, holdLanding, landingsWaitingForRoom, requestLanding, signingRefusal, SIGNING_KEY_PATH } from "./lander";
import { cellPlace } from "./check-place/cell";
import { pruneClosed, PRUNE_GRACE_MS } from "./lander-sweep";
import { requeueing } from "./lander-pulls-testing";
import { fakePlace, theirRuns, AUTHOR, git, commit, world, cellWorld, fakeCell, push, verifyRound, land, viaApp, leftMoved, movedHoldClock } from "./lander-testing";
// Its sandbox sets AFK_HOME, which ./repo-path and ./git-remote read at
// module load, so it is evaluated in vi.hoisted, ahead of every import.
const { shells } = await vi.hoisted(async () => await import("./lander-stand-ins"));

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
    movedHoldClock();
    const w = await world();
    await storeProducts.updateProductRepo(w.product.id, "app", { remoteUrl: "https://github.com/acme/x" });
    viaApp(w, { readFails: 99, readError: "Reading acme/x main as the App failed: Repository not found." });
    const d = await doLanding(w, "lost", "l.txt");
    const r = await d.confirm();
    const woken = await met(d.todo.id);
    expect(woken.waitOn).toMatchObject({ kind: "landing", outcome: "failed" });
    const done = (await storeLandings.getLanding(r.landing))!;
    expect(done.result?.infrastructure).toBe("lander");
    const tries = done.result?.tries as { at: string }[];
    // Gaps of 100, 200, 400 and 800 ms on the hold's clock reach the 1.5 s bound at the fifth try.
    expect(tries.map((t) => Date.parse(t.at))).toEqual([0, 100, 300, 700, 1_500]);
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
    movedHoldClock();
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
    // Gaps of 2.5 s, then 5 s, ending at the third try at the 7.5 s bound. Each gap is read on the hold's clock
    // (AFK-13114), from a try's failure to the next try's read of the shell, at the start of its turn: that
    // clock moves only by the hold's own waits, so a try's own time, over 2 s on a busy pool, never enters a gap
    // (AFK-5808), and each reads exactly.
    requeueing(7_500, 2_500);
    const clock = movedHoldClock();
    const starts: number[] = [];
    const fails: number[] = [];
    shells.onRead = () => void starts.push(clock.now());
    onTestFinished(() => void (shells.onRead = null));
    const base = fakePlace();
    const place: CheckPlace = {
      ...base,
      run: async (ctx, file, checks) => {
        if (checks.some((c) => c.name === "ok")) {
          fails.push(clock.now());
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
    expect(gaps).toEqual([2_500, 5_000]);
  });

  it("keeps the hold a probe lifted where that probe's checks run past the gap and meet a full disk (AFK-6215)", async () => {
    // Gaps of 1 s, then 2, on the hold's clock (AFK-13114). The second try lifts the hold at its checkout, and its
    // check runs 2.5 s on that clock, past the 2 s after a lift within which another try's failure carries the
    // hold on, before it meets a full disk: the hold it lifted carries on all the same, so the gap after it is
    // the second, not the first again. The third lands.
    requeueing(60_000, 1_000);
    const clock = movedHoldClock();
    const starts: number[] = [];
    const fails: number[] = [];
    shells.onRead = () => void starts.push(clock.now());
    onTestFinished(() => void (shells.onRead = null));
    const base = fakePlace();
    const place: CheckPlace = {
      ...base,
      run: async (ctx, file, checks) => {
        if (checks.some((c) => c.name === "ok") && fails.length < 2) {
          if (fails.length === 1) clock.advance(2_500);
          fails.push(clock.now());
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
    expect(gaps).toEqual([1_000, 2_000]);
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
