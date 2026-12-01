import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { log } from "./log";
import { setSettingQuietly } from "@/lib/store/bound/settings";
import { addTodoNeed } from "@/lib/store/bound/needs";
import { createProduct, getTodo, listOpenOnActivity, markParkSurfaced, setTodoIced, setTodoOnActivity, setTodoRest, setTodoWait } from "@/lib/store/bound/products";
import { appendSessionEvent, createSession } from "@/lib/store/bound/sessions";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, type TodoWait, BY_PLATFORM } from "@/lib/domain/todos";
import { readHealth } from "./health-wait";
import { healthTickMet, LASTING_CLIENT_ERROR_MS } from "./health-reads";
import { carriesCommit } from "./place-carries";
import { impossibleWaits } from "./park-stuck";
import { filerDidNotWake, PARK_READERS, parkSweep, type ParkWorld } from "./park-sweep";
import { PARK_STALE_MS } from "./rest";
import { TODO_WAIT_KINDS, WAIT_KINDS } from "./wait-kinds";
import { conditionWorld } from "./condition-world.fixture";
import { restRevivalMessage } from "./wakes";
import { refusedLoopbackPort } from "../../cell-agent/free-ports.fixture.ts";

/**
 * The park sweep (AFK-472) against a scripted world: what is live, what a
 * tier answers and who was told are lists this suite writes. Parked-since is
 * the Do's last event, written now, so a stale park is a tick a day ahead.
 */
function world() {
  const live = new Set<string>();
  const healthy = new Set<string>();
  const installed = new Set<string>();
  const passing = new Set<string>();
  const surfaced: string[] = [];
  let nudges = 0;
  const w: ParkWorld = {
    liveTodoIds: async () => live,
    healthRead: async (wait, todo) => ({
      read: healthy.has(todo.id) ? { state: "commit", commit: wait.commit } : { state: "unanswered", why: "ECONNREFUSED" },
    }),
    healthCarries: async (deployed, awaited) => deployed === awaited,
    conditions: conditionWorld({
      // The running commit names the todo it carries, so each todo is installed apart.
      runningCommit: async () => "running",
      carries: async (_running, _awaited, todo) => installed.has(todo.id),
      check: async (todo) => ({ passed: passing.has(todo.id) }),
    }),
    surface: async (todoId) => {
      surfaced.push((await getTodo(todoId))!.ref);
      return true;
    },
    nudge: () => {
      nudges += 1;
    },
    deliverHeld: () => {},
  };
  return { w, live, healthy, installed, passing, surfaced, nudges: () => nudges };
}

const DAY_ON = Date.now() + PARK_STALE_MS + 60_000;

/** A todo on Activity whose Do ended now, however it ended. */
async function parked(by: "finished" | "you" = "finished") {
  const product = await createProduct(`Park ${Math.random()}`);
  const todo = await createTodo(product.id, "parked", BY_HUMAN);
  await setTodoOnActivity(BY_PLATFORM, todo.id, true);
  const row = await createSession("todo", todo.id, "Do", "do");
  await appendSessionEvent(row.id, "session_ended", { by });
  return todo;
}

beforeEach(async () => {
  for (const t of await listOpenOnActivity()) await setTodoOnActivity(BY_PLATFORM, t.id, false);
});

describe("a tier wait", () => {
  const HEALTH: TodoWait = { kind: "health", url: "https://stg.example/health", commit: "abc1234" };

  it("is stamped met when the tier gets there, and nudges the ready sweep", async () => {
    const todo = await parked();
    await setTodoWait(BY_PLATFORM, todo.id, { on: HEALTH, why: "stg" });
    const { w, healthy, nudges } = world();

    expect((await parkSweep(w)).met).toEqual([]);
    expect((await getTodo(todo.id))!.waitMetAt).toBeNull();
    healthy.add(todo.id);
    expect((await parkSweep(w)).met).toEqual([todo.id]);
    expect((await getTodo(todo.id))!.waitMetAt).not.toBeNull();
    expect(nudges()).toBe(1);
  });

  it("is not polled while something is live on the todo", async () => {
    const todo = await parked();
    await setTodoWait(BY_PLATFORM, todo.id, { on: HEALTH, why: "stg" });
    const { w, healthy, live } = world();
    healthy.add(todo.id);
    live.add(todo.id);
    expect((await parkSweep(w)).met).toEqual([]);
  });

  it("whose poll throws is read as not met, and the tick goes on to the next todo (AFK-2017)", async () => {
    const broken = await parked();
    await setTodoWait(BY_PLATFORM, broken.id, { on: HEALTH, why: "stg" });
    const fine = await parked();
    await setTodoWait(BY_PLATFORM, fine.id, { on: { ...HEALTH, url: "https://prd.example/health" }, why: "prd" });
    const { w } = world();
    w.healthRead = async (wait) => {
      if (wait.url.startsWith("https://stg.")) throw new Error("no product");
      return { read: { state: "commit", commit: wait.commit } };
    };
    const errors = vi.spyOn(log, "error").mockImplementation(() => {});
    try {
      expect((await parkSweep(w)).met).toEqual([fine.id]);
      expect((await getTodo(broken.id))!.waitMetAt).toBeNull();
      expect(errors.mock.calls.some(([, line]) => String(line).includes(`${broken.ref}'s health wait`))).toBe(true);
    } finally {
      errors.mockRestore();
    }
  });
});

describe("a health wait's one read a tick (AFK-10049)", () => {
  let server: Server;
  let base = "";
  let status = 404;
  /** A URL where a connect is refused for the whole describe, its port held by `refusedLoopbackPort` (AFK-11448). */
  let NEVER = "";
  let unheld: () => Promise<void> = async () => {};
  const CARRYING = "def5678";

  beforeAll(async () => {
    server = createServer((_req, res) => {
      res.statusCode = status;
      res.setHeader("content-type", status === 200 ? "application/json" : "text/plain");
      res.end(status === 200 ? JSON.stringify({ ok: true }) : "afk's route manifest names no such route");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const refused = await refusedLoopbackPort();
    unheld = refused.close;
    NEVER = `http://${refused.host}:${refused.port}/api/version`;
  });

  afterAll(async () => {
    server.close();
    await unheld();
  });

  beforeEach(() => {
    status = 404;
  });

  /** The sweep's world over `readHealth`'s own fetch. */
  function reading() {
    const { w } = world();
    w.healthRead = async (wait) => ({ read: await readHealth(wait.url) });
    w.healthCarries = async (deployed) => deployed === CARRYING;
    w.impossible = async (todos, healthNever) => await impossibleWaits(todos, healthNever);
    return w;
  }

  async function waiting(url: string) {
    const todo = await parked();
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "health", url, commit: "abc1234" }, why: "integration" });
    return todo;
  }

  it("on a URL that never answers stays a wait", async () => {
    const todo = await waiting(NEVER);
    const w = reading();
    const t0 = Date.now();
    expect((await parkSweep(w, t0)).met).toEqual([]);
    expect((await parkSweep(w, t0 + 2 * LASTING_CLIENT_ERROR_MS)).met).toEqual([]);
    expect((await getTodo(todo.id))!.waitMetAt).toBeNull();
  });

  it("on a URL answering nothing but a 4xx for half an hour is told as never met, with the read", async () => {
    const todo = await waiting(`${base}/api/health`);
    const w = reading();
    const t0 = Date.now();
    expect((await parkSweep(w, t0)).met).toEqual([]);
    expect((await parkSweep(w, t0 + LASTING_CLIENT_ERROR_MS - 60_000)).met).toEqual([]);
    expect((await parkSweep(w, t0 + LASTING_CLIENT_ERROR_MS)).met).toEqual([todo.id]);
    const told = (await getTodo(todo.id))!;
    expect(told.waitMetAt).not.toBeNull();
    expect(restRevivalMessage(told)).toContain("has answered nothing but a 4xx for 30 minutes");
    expect(restRevivalMessage(told)).toContain("404, text/plain: afk's route manifest names no such route");
  });

  it("counts the half hour again from the next 4xx after any other answer", async () => {
    const todo = await waiting(`${base}/api/health`);
    const w = reading();
    const t0 = Date.now();
    await parkSweep(w, t0);
    status = 503;
    await parkSweep(w, t0 + 10 * 60_000);
    status = 404;
    expect((await parkSweep(w, t0 + 20 * 60_000)).met).toEqual([]);
    expect((await parkSweep(w, t0 + LASTING_CLIENT_ERROR_MS + 60_000)).met).toEqual([]);
    expect((await parkSweep(w, t0 + 20 * 60_000 + LASTING_CLIENT_ERROR_MS)).met).toEqual([todo.id]);
  });

  it("says what the URL answered once each time that changes, never each tick", async () => {
    const todo = await waiting(`${base}/api/health`);
    const w = reading();
    const info = vi.spyOn(log, "info").mockImplementation(() => {});
    try {
      const t0 = Date.now();
      await parkSweep(w, t0);
      await parkSweep(w, t0 + 60_000);
      status = 503;
      await parkSweep(w, t0 + 120_000);
      await parkSweep(w, t0 + 180_000);
      const lines = info.mock.calls.map(([, line]) => String(line)).filter((line) => line.startsWith(`${todo.ref}'s health wait`));
      expect(lines).toEqual([
        `${todo.ref}'s health wait on ${new URL(base).host} for abc1234 reads client_error: 404, text/plain: afk's route manifest names no such route`,
        `${todo.ref}'s health wait on ${new URL(base).host} for abc1234 reads unanswered: answered 503`,
      ]);
    } finally {
      info.mockRestore();
    }
  });

  it("names the error's code and the address it dialled where nothing answers", async () => {
    expect(await readHealth(NEVER)).toEqual({ state: "unanswered", why: `ECONNREFUSED at 127.0.0.1:${new URL(NEVER).port}` });
  });
});

describe("a Do's turn for room in its cell", () => {
  it("is read at the tick's own now, the same for every room wait the tick judges (AFK-11645)", async () => {
    const first = await parked();
    const second = await parked();
    for (const [t, who] of [[first, "a"], [second, "b"]] as const) {
      await setTodoWait(BY_PLATFORM, t.id, { on: { kind: "room", cellId: "cell-1", holder: `session:${who}`, since: new Date(0).toISOString(), need: 5 }, why: "its turn for room" });
    }
    const real = PARK_READERS.room;
    const nows: number[] = [];
    PARK_READERS.room = async (_wait, _todo, _world, { now }) => {
      nows.push(now);
      return false;
    };
    try {
      const tick = Date.now() + 60_000;
      expect((await parkSweep(world().w, tick)).met).toEqual([]);
      expect(nows).toEqual([tick, tick]);
    } finally {
      PARK_READERS.room = real;
    }
  });
});

describe("a Do's own sandbox copy (AFK-10914)", () => {
  const copy = (productId: string, o: Record<string, unknown>) => ({
    group: "afk-tw-afk-1-kind",
    product: productId,
    ref: "AFK-1",
    holder: "session:s1",
    sha: "0".repeat(40),
    name: "kind",
    nodes: "one",
    state: "queued",
    step: "queued",
    output: "",
    requestedAt: "2026-11-26T01:00:00.000Z",
    ...o,
  });
  const ahead = (productId: string) => copy(productId, { group: "afk-tw-afk-2-kind", ref: "AFK-2", holder: "session:s2", requestedAt: "2026-11-26T00:00:00.000Z" });
  const keep = async (...copies: ReturnType<typeof copy>[]) => await setSettingQuietly("full_copies", JSON.stringify(Object.fromEntries(copies.map((c) => [c.group, c]))));
  afterAll(async () => await setSettingQuietly("full_copies", "{}"));

  it("writes the copy's place where it changes, and meets the wait once the copy is ready, its revival saying so", async () => {
    const todo = await parked();
    await keep(ahead(todo.productId), copy(todo.productId, {}));
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "copy", group: "afk-tw-afk-1-kind", name: "kind", state: "queued", place: 2 }, why: "a kind copy" });
    const { w } = world();
    expect((await parkSweep(w)).met).toEqual([]);
    // The copy ahead is claimed: this one is first in the queue now.
    await keep({ ...ahead(todo.productId), state: "making" }, copy(todo.productId, {}));
    expect((await parkSweep(w)).met).toEqual([]);
    expect((await getTodo(todo.id))!.waitOn).toMatchObject({ kind: "copy", state: "queued", place: 1 });
    expect(WAIT_KINDS.copy.label((await getTodo(todo.id))!.waitOn as Extract<TodoWait, { kind: "copy" }>)).toBe("a kind copy, 1st in the sandbox's queue");
    await keep({ ...ahead(todo.productId), state: "making" }, copy(todo.productId, { state: "making", step: "making the cluster" }));
    expect((await parkSweep(w)).met).toEqual([]);
    expect((await getTodo(todo.id))!.waitOn).toMatchObject({ kind: "copy", state: "making", place: null });
    await keep(copy(todo.productId, { state: "ready", step: "ready" }));
    expect((await parkSweep(w)).met).toEqual([todo.id]);
    const met = (await getTodo(todo.id))!;
    expect(met.waitMetAt).not.toBeNull();
    expect(met.waitOn).toMatchObject({ kind: "copy", outcome: "ready" });
    expect(restRevivalMessage(met)).toContain("your kind copy in the sandbox is ready");
  });

  it("meets nothing where the copies can't be read, rather than read every copy as gone", async () => {
    const todo = await parked();
    await setSettingQuietly("full_copies", "{ not json");
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "copy", group: "afk-tw-afk-1-kind", name: "kind", state: "queued", place: 1 }, why: "a kind copy" });
    expect((await parkSweep(world().w)).met).toEqual([]);
    expect((await getTodo(todo.id))!.waitOn).toEqual({ kind: "copy", group: "afk-tw-afk-1-kind", name: "kind", state: "queued", place: 1 });
  });

  it("meets it with what happened where the copy failed or is gone", async () => {
    const failed = await parked();
    const gone = await parked();
    await keep(copy(failed.productId, { state: "failed" }));
    await setTodoWait(BY_PLATFORM, failed.id, { on: { kind: "copy", group: "afk-tw-afk-1-kind", name: "kind", state: "making" }, why: "a kind copy" });
    await setTodoWait(BY_PLATFORM, gone.id, { on: { kind: "copy", group: "afk-tw-afk-9-copy", name: "copy", state: "queued", place: 1 }, why: "a full copy" });
    expect((await parkSweep(world().w)).met.sort()).toEqual([failed.id, gone.id].sort());
    expect(restRevivalMessage((await getTodo(failed.id))!)).toContain("your kind copy in the sandbox has failed");
    expect(restRevivalMessage((await getTodo(gone.id))!)).toContain("your full copy in the sandbox has ended before it was ready");
  });
});

describe("a retired wait kind (AFK-1751)", () => {
  it("is met at once, read from WAIT_KINDS", async () => {
    const todo = await parked();
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "verdicts", repo: "afk", through: "abc1234", roles: [] }, why: "review" });
    expect((await parkSweep(world().w)).met).toEqual([todo.id]);
  });
});

describe("a wait kind a later release wrote", () => {
  it("is neither met nor a reason to stop the tick, and is surfaced past a day like any park", async () => {
    const todo = await parked();
    await setTodoWait(BY_PLATFORM, todo.id, { on: { kind: "harbour", commit: "abc1234" } as unknown as TodoWait, why: "later" });
    const { w, surfaced } = world();
    expect((await parkSweep(w)).met).toEqual([]);
    expect((await getTodo(todo.id))!.waitMetAt).toBeNull();
    await parkSweep(w, DAY_ON);
    expect(surfaced).toContain(todo.ref);
  });
});

describe("PARK_READERS", () => {
  it("names every wait kind, and reads none that WAIT_KINDS retires", () => {
    expect(Object.keys(PARK_READERS).sort()).toEqual([...TODO_WAIT_KINDS].sort());
    for (const kind of TODO_WAIT_KINDS) {
      if (WAIT_KINDS[kind].retired) expect(PARK_READERS[kind]).toBeNull();
    }
  });
});

describe("a park past a day", () => {
  it("is surfaced once, on nothing or on a wait that has not come", async () => {
    const nothing = await parked();
    const word = await parked();
    await setTodoWait(BY_PLATFORM, word.id, { on: { kind: "session", name: "x/role/X-1" }, why: "word" });
    const { w, surfaced } = world();

    expect((await parkSweep(w)).surfaced).toEqual([]);
    await parkSweep(w, DAY_ON);
    expect(surfaced.sort()).toEqual([nothing.ref, word.ref].sort());
    expect((await getTodo(nothing.id))!.parkSurfacedAt).not.toBeNull();
    await parkSweep(w, DAY_ON + PARK_STALE_MS);
    expect(surfaced).toHaveLength(2);
  });

  it("is judged afresh after a start clears the stamp", async () => {
    const todo = await parked();
    const { w, surfaced } = world();
    await parkSweep(w, DAY_ON);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    expect((await getTodo(todo.id))!.parkSurfacedAt).toBeNull();
    await parkSweep(w, DAY_ON);
    expect(surfaced).toEqual([todo.ref, todo.ref]);
  });

  it("leaves a clock rest still ahead, a Do the user ended, a live todo, and a card no Do ran on", async () => {
    const resting = await parked();
    await setTodoRest(BY_PLATFORM, resting.id, { at: new Date(DAY_ON + 60_000).toISOString(), why: "later", for: "blocked" });
    await parked("you");
    const live = await parked();
    const product = await createProduct(`Park ${Math.random()}`);
    const bare = await createTodo(product.id, "never run", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, bare.id, true);
    const { w, surfaced, live: liveSet } = world();
    liveSet.add(live.id);

    await parkSweep(w, DAY_ON);
    expect(surfaced).toEqual([]);
  });

  /* AFK-600: a clock rest still ahead holds whatever needs its todo, so with
     an open, un-iced dependent it is judged like any other park — the
     backstop for a need written after the rest, or an escape used wrongly. */
  it("judges a clock rest still ahead once after a day when an open todo needs it", async () => {
    const resting = await parked();
    await setTodoRest(BY_PLATFORM, resting.id, { at: new Date(DAY_ON + 6 * PARK_STALE_MS).toISOString(), why: "a clean week", for: "proving" });
    const waiting = await createTodo(resting.productId, "needs it", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, waiting.ref, resting.ref);
    const { w, surfaced } = world();

    expect((await parkSweep(w)).surfaced).toEqual([]);
    await parkSweep(w, DAY_ON);
    expect(surfaced).toEqual([resting.ref]);
    await parkSweep(w, DAY_ON + PARK_STALE_MS);
    expect(surfaced).toEqual([resting.ref]);
  });

  it("leaves a clock rest still ahead whose dependents are all closed or iced", async () => {
    const resting = await parked();
    await setTodoRest(BY_PLATFORM, resting.id, { at: new Date(DAY_ON + 6 * PARK_STALE_MS).toISOString(), why: "a clean week", for: "proving" });
    const done = await createTodo(resting.productId, "done", BY_HUMAN);
    const iced = await createTodo(resting.productId, "iced", BY_HUMAN);
    await addTodoNeed(BY_PLATFORM, done.ref, resting.ref);
    await addTodoNeed(BY_PLATFORM, iced.ref, resting.ref);
    await setTodoState(BY_PLATFORM, done.id, "closed");
    await setTodoIced(BY_PLATFORM, iced.id, true);
    const { w, surfaced } = world();

    await parkSweep(w, DAY_ON);
    expect(surfaced).toEqual([]);
  });
});

describe("healthTickMet over readHealth", () => {
  let server: Server;
  let url = "";
  let deployed = "";
  let repo = "";
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();

  beforeAll(async () => {
    repo = mkdtempSync(path.join(tmpdir(), "afk-health-"));
    execFileSync("git", ["init", "-q"], { cwd: repo });
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "one");
    server = createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, commit: deployed }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as { port: number };
    url = `http://127.0.0.1:${address.port}/health`;
  });

  afterAll(() => {
    server.close();
  });

  const healthWaitMet = async (wait: { url: string; commit: string }, checkouts: string[]) =>
    (await healthTickMet({ kind: "health", ...wait }, { read: await readHealth(wait.url) }, (d, a) => carriesCommit(d, a, checkouts))) !== null;

  it("is met on the commit itself, by either prefix, and on a descendant — not on an ancestor", async () => {
    const first = git("rev-parse", "HEAD");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "two");
    const second = git("rev-parse", "HEAD");

    deployed = first;
    expect(await healthWaitMet({ url, commit: first.slice(0, 7) }, [repo])).toBe(true);
    deployed = first.slice(0, 7);
    expect(await healthWaitMet({ url, commit: first }, [repo])).toBe(true);
    deployed = second;
    expect(await healthWaitMet({ url, commit: first.slice(0, 7) }, [repo])).toBe(true);
    deployed = first;
    expect(await healthWaitMet({ url, commit: second }, [repo])).toBe(false);
  });

  it("is not met where nothing answers, or no checkout knows the commit", async () => {
    deployed = "f".repeat(40);
    expect(await healthWaitMet({ url, commit: "abc1234" }, [repo])).toBe(false);
    expect(await healthWaitMet({ url: "http://127.0.0.1:9/health", commit: "abc1234" }, [repo])).toBe(false);
  });
});

describe("a filer the stale park was put to that never came up", () => {
  it("takes the stamp back, so the backoff tries again (AFK-548)", async () => {
    const todo = await parked();
    await markParkSurfaced(todo.id);
    await filerDidNotWake(todo.id, "Personal's Claude token could not be read from /x (EACCES).", "AFK-9");
    expect(await getTodo(todo.id)).toMatchObject({
      parkSurfacedAt: null,
      startFailures: 1,
      startFailedWhy: "AFK-9 didn't wake · Personal's Claude token could not be read from /x (EACCES).",
    });
  });

  it("keeps the stamp where Claude Code no longer has its conversation, so nothing tries again (AFK-2212)", async () => {
    const todo = await parked();
    await markParkSurfaced(todo.id);
    await filerDidNotWake(
      todo.id,
      "Claude Code returned an error result: No conversation found with session ID: 62a48245-8bc2-4211-b22a-823929cd12eb",
      "AFK-9",
    );
    const after = (await getTodo(todo.id))!;
    expect(after.parkSurfacedAt).not.toBeNull();
    expect(after.startFailedWhy).toBe(
      "AFK-9 didn't wake · Claude Code returned an error result: No conversation found with session ID: 62a48245-8bc2-4211-b22a-823929cd12eb",
    );
    // A day on and past the backoff, the sweep surfaces it no more.
    const { w, surfaced } = world();
    await parkSweep(w, DAY_ON + 2 * 60 * 60_000);
    expect(surfaced).not.toContain(todo.ref);
  });
});
