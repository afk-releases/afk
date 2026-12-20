import { BY_PLATFORM } from "./domain/todos";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ReleaseMove, ReleasesPayload, ReleaseRow } from "./domain/releases";
import type { PlanPayload, PlanTodo } from "./plan-rows";

/**
 * A todo's journey (AFK-1663): its Do sessions, its landings, and where
 * each thing released in a repo it landed in has got to, by git ancestry
 * against each place's version.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-journey-"));
});

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("./store/bound/landings")), ...(await import("./store/bound/products")), ...(await import("./store/bound/sessions")), ...(await import("./store/bound/todo-writes")) };
const { journeyLanding, journeyThing, readJourney, readJourneyReleased, roadmapStart } = await import("./todo-journey");
const { EVERYTHING } = await import("./sight");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** A repo with three commits in a line: what stg, the landing and integration run. */
function line(): { dir: string; stg: string; landed: string; integration: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "afk-journey-git-"));
  git(dir, "init", "-q");
  const shas = ["one", "two", "three"].map((word) => {
    writeFileSync(path.join(dir, "f.txt"), word);
    git(dir, "add", "f.txt");
    git(dir, ...AUTHOR, "commit", "-qm", word);
    return git(dir, "rev-parse", "HEAD");
  });
  return { dir, stg: shas[0], landed: shas[1], integration: shas[2] };
}

const cell = (version: string | null, at: string | null = null) => ({ version, commit: !!version, at, line: null, empty: version ? null : "Not here yet", building: null });
const place = (label: string) => ({ key: label, label, line: "", health: null, url: null });

/** A move as Releases hands it over: its version a commit, or why nothing moves. */
const move = (m: Pick<ReleaseMove, "version" | "gates" | "quiet" | "deliveryId"> & { reason?: string | null }): ReleaseMove => ({ ...m, commit: !!m.version, reason: m.reason ?? null });

/** A row of app's, each place a commit of it, named as the row names it. */
function row(cells: ReturnType<typeof cell>[], moves: ReleaseMove[], key = "product", names = ["Workshop", "stg", "prd"]): ReleaseRow {
  const places = cells.map((_, i) => ({ name: names[i], target: null, carries: { by: "commit" as const, repo: "app" } }));
  return { key, name: "web", line: null, repo: "app", chain: null, takes: ["app"], places, cells, moves, waitsOnYou: false, onTheWay: false };
}

/** Whether `version` is `commit` or descends from it, in a plain repo: the journey's question of each place. */
const ancestry = (dir: string, commit: string) => async (_place: number, version: string) => {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", commit, version], { cwd: dir });
    return true;
  } catch {
    return false;
  }
};

describe("journeyThing", () => {
  it("reaches each place whose version carries the commit, and says what the next move waits on", async () => {
    const g = line();
    const carries = ancestry(g.dir, g.landed);
    const thing = await journeyThing(
      row(
        [cell(g.integration, "2026-10-20T07:43:00.000Z"), cell(g.stg), cell(null)],
        [
          move({ version: g.integration, gates: [{ key: "soak", label: "soak: 17h of 24h", mark: "under-way" }, { key: "card", label: "your approval", mark: "you" }], quiet: null, deliveryId: "d1" }),
          move({ version: null, gates: [], quiet: "—", deliveryId: null }),
        ],
      ),
      "app",
      carries,
    );
    expect(thing.places).toEqual([
      { label: "Workshop", reached: true, at: "2026-10-20T07:43:00.000Z", next: null },
      { label: "stg", reached: false, at: null, next: { words: "soak: 17h of 24h", you: false, underWay: true } },
      { label: "prd", reached: false, at: null, next: null },
    ]);
  });

  it("says nothing carrying it is on its way where the version moving predates it", async () => {
    const g = line();
    const carries = ancestry(g.dir, g.landed);
    const thing = await journeyThing(
      row([cell(g.integration), cell(g.stg), cell(null)], [
        move({ version: g.stg, gates: [{ key: "card", label: "your approval", mark: "you" }], quiet: null, deliveryId: null }),
        move({ version: null, gates: [], quiet: "—", deliveryId: null }),
      ]),
      "app",
      carries,
    );
    expect(thing.places[1].next).toEqual({ words: "nothing carrying it on its way yet", you: false, underWay: false });
  });

  it("reaches every place up to the furthest that carries it, peach where its gate waits on a person", async () => {
    const g = line();
    const carries = ancestry(g.dir, g.landed);
    const thing = await journeyThing(
      row([cell(g.integration), cell(g.landed), cell(g.stg)], [
        move({ version: null, gates: [], quiet: "nothing new", deliveryId: null }),
        move({ version: g.landed, gates: [{ key: "soak", label: "soak: 24h of 24h", mark: "met" }, { key: "card", label: "your approval", mark: "you" }], quiet: null, deliveryId: "d2" }),
      ]),
      "app",
      carries,
    );
    expect(thing.places.map((p) => p.reached)).toEqual([true, true, false]);
    expect(thing.places[2].next).toEqual({ words: "your approval", you: true, underWay: false });
  });
});

describe("roadmapStart (AFK-1726)", () => {
  const todo = (ref: string, state: PlanTodo["state"]): PlanTodo => ({ ref, title: ref, kind: null, size: null, state, bar: null });
  const roadmap = (rows: PlanTodo[][], upkeep: PlanTodo[] = []) => ({ rows: rows.map((todos) => ({ todos })), upkeep: { todos: upkeep } }) as unknown as PlanPayload;

  it("is the start the Roadmap draws a queued todo at, in its row or upkeep", () => {
    const r = roadmap([[todo("FIX-1", { kind: "queued", startsAt: "2026-10-22T09:00:00.000Z" })]], [todo("FIX-2", { kind: "queued", startsAt: "2026-10-23T09:00:00.000Z" })]);
    expect(roadmapStart(r, "FIX-1")).toBe("2026-10-22T09:00:00.000Z");
    expect(roadmapStart(r, "FIX-2")).toBe("2026-10-23T09:00:00.000Z");
  });

  it("promises none the Roadmap doesn't: no pace, a readiness check pending, a todo it doesn't hold", () => {
    const r = roadmap([[todo("FIX-1", { kind: "none" }), todo("FIX-2", { kind: "checking" })]]);
    expect(roadmapStart(r, "FIX-1")).toBeNull();
    expect(roadmapStart(r, "FIX-2")).toBeNull();
    expect(roadmapStart(r, "FIX-3")).toBeNull();
    expect(roadmapStart(null, "FIX-1")).toBeNull();
  });
});

describe("readJourney", () => {
  it("reads its Do sessions and its landings, and its things released apart", async () => {
    const product = await db.createProduct(`journey ${Math.random().toString(36).slice(2)}`);
    await db.createProductRepo(product.id, "app");
    const todo = await db.createTodo(product.id, "Ship it", { creator: "human" });
    const first = await db.createSession("todo", todo.id, "Do", "do");
    const second = await db.createSession("todo", todo.id, "Do", "do");
    const landing = await db.createLanding({ productId: product.id, repoName: "app", sessionId: second.id, ref: todo.ref, branch: "b", headSha: "a" });
    await db.updateLanding(landing.id, { state: "landed", landedSha: "abc1234" });
    // Another todo's landing is not this one's.
    await db.createLanding({ productId: product.id, repoName: "app", sessionId: null, ref: "OTHER-1", branch: "b", headSha: "a" });

    const payload: ReleasesPayload = {
      productId: product.id,
      productName: product.name,
      source: "product",
      placed: true,
      environmentError: null,
      serves: [],
      groups: [{ key: "product", heading: product.name, places: [place("Workshop")], rows: [row([cell("def5678", "2026-10-20T08:00:00.000Z")], [])] }],
    };
    const asked: [string, string][] = [];
    const world = {
      releases: async () => payload,
      ready: async () => ({ ready: true }) as const,
      carries: (_product: unknown, _place: unknown, _repo: string, commit: string, version: string) => {
        asked.push([commit, version]);
        return true;
      },
      projectedStart: async () => "never asked: it has a Do",
      standing: async () => ({ kind: "queued" }) as const,
    };
    const fresh = (await db.getTodo(todo.id))!;
    const journey = await readJourney(fresh, world);
    expect(journey!.dos).toMatchObject({ firstId: first.id, lastId: second.id, count: 2 });
    expect(journey!.landings).toEqual([{ id: landing.id, repo: "app", sha: "abc1234", at: expect.any(String), sessionId: second.id }]);
    expect(journey!.projectedStart).toBeNull();
    expect(journey!.releasesHref).toBe(`/p/${product.slug}/releases`);
    // Where its change has got to is a read of its own.
    expect(asked).toEqual([]);
    expect(await readJourneyReleased(fresh, world)).toEqual([
      { name: "web", repo: "app", places: [{ label: "Workshop", reached: true, at: "2026-10-20T08:00:00.000Z", next: null }] },
    ]);
    expect(asked).toEqual([["abc1234", "def5678"]]);
  });

  it("names whose approval its move onto a place waits on as its reader reads it (AFK-14586)", async () => {
    const product = await db.createProduct(`journey approval ${Math.random().toString(36).slice(2)}`);
    await db.createProductRepo(product.id, "app");
    const todo = await db.createTodo(product.id, "Ship it", { creator: "human" });
    const landing = await db.createLanding({ productId: product.id, repoName: "app", sessionId: null, ref: todo.ref, branch: "b", headSha: "a" });
    await db.updateLanding(landing.id, { state: "landed", landedSha: "abc1234" });
    const stored = { key: "card", label: "your approval", mark: "you" as const, card: "questions:q1", approval: "stored" as const };
    const payload: ReleasesPayload = {
      productId: product.id,
      productName: product.name,
      source: "product",
      placed: true,
      environmentError: null,
      serves: [],
      groups: [{ key: "product", heading: product.name, places: [place("Workshop"), place("prd")], rows: [row([cell("def5678"), cell(null)], [move({ version: "def5678", gates: [stored], quiet: null, deliveryId: "d1" })], "product", ["Workshop", "prd"])] }],
    };
    const world = { releases: async () => payload, ready: async () => ({ ready: true }) as const, carries: () => true, projectedStart: async () => null, standing: async () => ({ kind: "queued" }) as const };
    const fresh = (await db.getTodo(todo.id))!;
    const next = async (approves: boolean) => (await readJourneyReleased(fresh, world, EVERYTHING, { id: "p-1", signOut: "/oauth2/logout", approves }))![0].places[1].next;
    expect(await next(true)).toEqual({ words: "your approval", you: true, underWay: false });
    expect(await next(false)).toEqual({ words: "the Production approvers' approval", you: false, underWay: true });
  });

  it("reads the landing its Do sleeps on: its place in its repo's queue, the check running now, then landed (AFK-2292)", async () => {
    const product = await db.createProduct(`journey landing ${Math.random().toString(36).slice(2)}`);
    await db.createProductRepo(product.id, "app");
    const todo = await db.createTodo(product.id, "Land it", { creator: "human" });
    const landing = (ref: string) => db.createLanding({ productId: product.id, repoName: "app", sessionId: null, ref, branch: "b", headSha: "a" });
    // Ahead of it: one running, one queued; one that ended ahead, and one behind it, count for nothing.
    const ended = await landing("OTHER-0");
    await db.updateLanding(ended.id, { state: "landed", landedSha: "fff0000" });
    const runningAhead = await landing("OTHER-1");
    await db.updateLanding(runningAhead.id, { state: "running", step: "rebasing" });
    await landing("OTHER-2");
    const mine = await landing(todo.ref);
    await landing("OTHER-3");
    await db.setTodoOnActivity(BY_PLATFORM, todo.id, true);
    await db.setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "landing", landingId: mine.id, repo: "app", branch: "b" }, why: "landing" });
    const read = async () => journeyLanding((await db.getTodo(todo.id))!, (await db.getProduct(product.id))!);

    expect(await read()).toEqual({ id: mine.id, state: "queued", repo: "app", ahead: 2 });
    expect((await readJourney((await db.getTodo(todo.id))!))!.landing).toEqual({ id: mine.id, state: "queued", repo: "app", ahead: 2 });
    // A second landing on the train counts with the first, as its card counts it (AFK-5129).
    const runningBehind = await landing("OTHER-4");
    await db.updateLanding(runningBehind.id, { state: "running", step: "checking: suite" });
    expect(await read()).toMatchObject({ state: "queued", ahead: 2 });
    await db.updateLanding(runningBehind.id, { state: "landed", landedSha: "eee0000" });

    // Running: the step names every gating check, the check run says which runs now.
    await db.updateLanding(mine.id, { state: "running", step: "checking: types, suite" });
    const types = await db.startCheckRun({ productId: product.id, repoName: "app", landingId: mine.id, name: "types", trigger: "land", sha: "a" });
    await db.finishCheckRun(types.id, "passed", "ok");
    const suite = await db.startCheckRun({ productId: product.id, repoName: "app", landingId: mine.id, name: "suite", trigger: "land", sha: "a" });
    expect(await read()).toEqual({ id: mine.id, state: "running", repo: "app", step: "checking: suite", since: suite.startedAt });
    // A check waiting for room isn't named (AFK-4951): with nothing else running, the step waits for room.
    const e2e = await db.startCheckRun({ productId: product.id, repoName: "app", landingId: mine.id, name: "e2e", trigger: "land", sha: "a" });
    await db.waitCheckRunForRoom(e2e.id, "2026-11-04T10:00:00.000Z");
    expect(await read()).toMatchObject({ step: "checking: suite" });
    await db.finishCheckRun(suite.id, "passed", "ok");
    expect(await read()).toEqual({ id: mine.id, state: "running", repo: "app", step: "waiting for room", since: "2026-11-04T10:00:00.000Z" });
    await db.updateLanding(mine.id, { step: "pushing" });
    expect(await read()).toMatchObject({ state: "running", step: "pushing" });

    // Landed at the push: the runs restarting to serve it (none here).
    await db.updateLanding(mine.id, { state: "landed", landedSha: "9d41c7b0000", result: { restart: { state: "restarting" } } });
    expect(await read()).toEqual({ id: mine.id, state: "landed", repo: "app", sha: "9d41c7b0000" });

    // Met, the Do's own wait says the rest; and nothing on a todo not asleep on a landing.
    await db.markWaitMet(todo.id);
    expect(await read()).toBeNull();
    const other = await db.createTodo(product.id, "Not landing", { creator: "human" });
    expect(await journeyLanding(other, (await db.getProduct(product.id))!)).toBeNull();
  });

  it("reads afk's release row only for an Admin at All clients, as Releases shows it (AFK-1723)", async () => {
    const product = await db.createProduct(`journey ${Math.random().toString(36).slice(2)}`);
    await db.createProductRepo(product.id, "app");
    const todo = await db.createTodo(product.id, "Ship afk", { creator: "human" });
    const landing = await db.createLanding({ productId: product.id, repoName: "app", sessionId: null, ref: todo.ref, branch: "b", headSha: "a" });
    await db.updateLanding(landing.id, { state: "landed", landedSha: "abc1234" });
    const payload: ReleasesPayload = {
      productId: product.id,
      productName: product.name,
      source: "product",
      placed: true,
      environmentError: null,
      serves: [],
      groups: [{ key: "afk-release", heading: "afk's release", places: [place("Workshop")], rows: [row([cell("def5678")], [], "afk")] }],
    };
    const world = { releases: async () => payload, carries: () => true, ready: async () => ({ ready: true }) as const, projectedStart: async () => null, standing: async () => ({ kind: "queued" }) as const };
    const fresh = (await db.getTodo(todo.id))!;
    expect(await readJourneyReleased(fresh, world, { all: "admin", clients: {}, products: {} })).toHaveLength(1);
    expect(await readJourneyReleased(fresh, world, { all: null, clients: {}, products: { [product.id]: "admin" } })).toEqual([]);
  });

  it("asks the Roadmap where an unstarted todo starts, and reads no Releases without a landing", async () => {
    const product = await db.createProduct(`journey ${Math.random().toString(36).slice(2)}`);
    const todo = await db.createTodo(product.id, "Not yet", { creator: "human" });
    const journey = await readJourney((await db.getTodo(todo.id))!, {
      releases: async () => {
        throw new Error("no landing, no Releases");
      },
      carries: () => false, ready: async () => ({ ready: true }) as const,
      projectedStart: async () => "2026-10-21T07:30:00.000Z",
      standing: async () => ({ kind: "queued" }) as const,
    });
    expect(journey).toMatchObject({ dos: null, landings: [], projectedStart: "2026-10-21T07:30:00.000Z", standing: { kind: "queued" } });
    expect(await readJourneyReleased((await db.getTodo(todo.id))!, { releases: async () => { throw new Error("no landing, no Releases"); }, carries: () => false, ready: async () => ({ ready: true }) as const, projectedStart: async () => null, standing: async () => ({ kind: "queued" }) as const })).toEqual([]);
  });

  it("asks the Roadmap nothing for an open ask or trust todo, which Start never starts (AFK-2203)", async () => {
    const product = await db.createProduct(`journey ${Math.random().toString(36).slice(2)}`);
    const work = await db.createTodo(product.id, "The work", { creator: "human" });
    const asked: string[] = [];
    const world = {
      releases: async () => {
        throw new Error("no landing, no Releases");
      },
      carries: () => false, ready: async () => ({ ready: true }) as const,
      projectedStart: async (t: { ref: string }) => {
        asked.push(t.ref);
        return "2026-10-21T07:30:00.000Z";
      },
      standing: async () => ({ kind: "queued" }) as const,
    };
    for (const hold of ["ask", "trust"] as const) {
      const { hold: filed } = await db.fileHold({
        productId: product.id,
        hold,
        title: `A ${hold}`,
        body: "Its body.",
        action: null,
        steps: hold === "ask" ? [{ text: "Do the one thing" }] : null,
        check: null,
        working: null,
        filedBy: { creator: "agent", sessionId: null },
        forTodos: [work.ref],
      });
      const journey = await readJourney((await db.getTodo(filed.id))!, world);
      expect(journey, hold).toMatchObject({ dos: null, landings: [], projectedStart: null });
    }
    expect(asked).toEqual([]);
    // The work it holds is still asked.
    expect((await readJourney((await db.getTodo(work.id))!, world))!.projectedStart).toBe("2026-10-21T07:30:00.000Z");
    expect(asked).toEqual([work.ref]);
  });
});
