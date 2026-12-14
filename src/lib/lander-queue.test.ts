/**
 * A landing's place in its repo's queue (AFK-648): a conflict heard before
 * its turn, an incident's landing first, and a re-ask after a conflict that
 * keeps its place.
 *
 * One of the lander's test files, split from one by subject (AFK-4132, and
 * from lander-landing.test.ts by AFK-5727). The stand-ins every one of them
 * opens with, and their shared world, are in lander-stand-ins.ts and
 * lander-testing.ts.
 */
import { BY_PLATFORM } from "./domain/todos";
import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import * as storeProducts from "./store/bound/products";
import * as storeSessions from "./store/bound/sessions";
import * as storeTodoWrites from "./store/bound/todo-writes";
import * as storeLandings from "./store/bound/landings";
import { holdLanding, requestLanding } from "./lander";
import { fakePlace, landingReport, git, commit, world, push, land } from "./lander-testing";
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
    // A landing that ends otherwise names its error on one line, so a sighting of it says why (AFK-14102).
    const held = await holdLanding(landing.id, 60_000);
    expect(held?.state, `ended ${held?.state}: ${String(held?.result?.error ?? "no error")}`.replace(/\s+/g, " ")).toBe("landed");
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
