import { BY_PLATFORM } from "../domain/todos";
import { createServer } from "node:http";
import { describe, expect, it, vi } from "vitest";
import type { TodoWait } from "../domain/todos";
import type { HarnessTool, TextTool } from "../harness-tool";

/**
 * `wait_for` built from its inputs' records (AFK-2555): every stored kind
 * has an input or says what writes it, the tool's shape and its exactly-one
 * check are the records', and its sentences on what is refused say what
 * `waitHoldRefusal` and the records' reads do.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-wait-inputs-"));
});

// afk's main, a stand-in for the git read (AFK-11130): one commit on it, answered only for afk's own bare copy.
const afkMain = vi.hoisted(() => ({ slug: "", sha: "facade0123456789abcdef0123456789abcdef01" }));
vi.mock("../install-decider", async (actual) => ({
  ...(await actual<typeof import("../install-decider")>()),
  readAfkMain: async (copy: { bare: string }) => (copy.bare === gitRemote.bareRepoPath(afkMain.slug, "afk") ? { bare: copy.bare, tip: afkMain.sha } : null),
  onAfkMain: async (_main: unknown, sha: string) => (afkMain.sha.startsWith(sha) ? { on: true, sha: afkMain.sha } : { on: false, resolved: false }),
  holdsCommit: async () => false,
}));
// The commit this process runs, which a dev server reads from its working directory's git: none here, so no git runs at
// the repo's root for an install's wait (AFK-14727).
vi.mock("../await-sweep", async (actual) => {
  const real = await actual<typeof import("../await-sweep")>();
  return { ...real, platformWorld: { ...real.platformWorld, runningCommit: async () => null } };
});

const gitRemote = await import("../git-remote");
const db = { ...(await import("../store/bound/needs")), ...(await import("../store/bound/products")), ...(await import("../store/bound/sessions")), ...(await import("../store/bound/todo-writes")) };
const { productTools } = await import("../harness-mcp");
const { waitHoldRefusal } = await import("../rest");
const { TODO_WAIT_KINDS, WAIT_KINDS } = await import("../wait-kinds");
const { SESSION_WAIT_REFUSAL, WAIT_INPUTS, WRITTEN_ELSEWHERE, dependentsSentence, filerSentence, heldTarget, metChecked, metSentence, unheld, unsurfaced, waitForDescription } = await import("./wait-inputs");
const { KEY_VAULT_REFUSAL } = await import("../holds");
type WaitOf<K extends TodoWait["kind"]> = Extract<TodoWait, { kind: K }>;

const C = "0123456789abcdef0123456789abcdef01234567";

/** One wait of every stored kind; tsc asks for a new kind's. */
const SAMPLE: { [K in TodoWait["kind"]]: WaitOf<K> } = {
  todo: { kind: "todo", todoId: "t", ref: "AFK-1" },
  session: { kind: "session", name: "afk/do/AFK-9" },
  health: { kind: "health", url: "http://tier.example/health", commit: C },
  sitting: { kind: "sitting" },
  card: { kind: "card" },
  role: { kind: "role", role: "ops manager" },
  origin: { kind: "origin", sessionId: "s", name: "AFK-9" },
  guardrail: { kind: "guardrail", holdId: "h" },
  verdicts: { kind: "verdicts", repo: "afk", through: C, roles: [] },
  verify: { kind: "verify", verificationId: "v", repo: "afk", branch: "b", round: 1 },
  landing: { kind: "landing", landingId: "l", repo: "afk", branch: "b" },
  accepted: { kind: "accepted", repo: "afk", branch: "b", head: "0123456789abcdef" },
  room: { kind: "room", cellId: "cell-1", holder: "session:s1", since: "2026-11-16T15:00:00.000Z", need: 5 },
  copy: { kind: "copy", group: "afk-tw-afk-1-copy", name: "copy", state: "queued", place: 1 },
  delivery: { kind: "delivery", target: "hub", repo: "afk", commit: C },
  install: { kind: "install", commit: C },
  colima_restart: { kind: "colima_restart", after: "2026-10-25T00:00:00.000Z" },
  check: { kind: "check", check: { kind: "key_vault_secret", vault: "v", secret: "s" } },
  written: { kind: "written", condition: "the world turns" },
  occurrence: { kind: "occurrence", occurrence: { on: "export" }, after: "2026-11-29T10:00:00.000Z" },
  needs: { kind: "needs" },
};

const NEEDED_BY = [{ ref: "AFK-2", title: "What needs it" }];

/** Whether `waitHoldRefusal` refuses a wait of this input, read as wait_for reads it. */
function held(input: keyof typeof WAIT_INPUTS): boolean[] {
  return WAIT_INPUTS[input].writes.map(
    (k) => waitHoldRefusal(heldTarget(k === "needs" ? { on: SAMPLE.needs, need: { ref: "AFK-1", surfacesOn: null } } : { on: SAMPLE[k] }), NEEDED_BY, false) !== null,
  );
}

describe("wait_for's input records", () => {
  it("account for every stored kind: written by an input, or named as written elsewhere", () => {
    const written = new Set(Object.values(WAIT_INPUTS).flatMap((r) => r.writes));
    for (const kind of TODO_WAIT_KINDS) {
      expect(written.has(kind) !== (WRITTEN_ELSEWHERE[kind] !== undefined), kind).toBe(true);
    }
  });

  it("make the tool's shape, so every input is served", async () => {
    const product = await db.createProduct(`wait inputs ${Math.random().toString(36).slice(2)}`);
    const todo = await db.createTodo(product.id, "Wait", { creator: "agent" });
    const row = await db.createSession("todo", todo.id, "Do", "do");
    const tools: HarnessTool[] = await productTools(product.id, row.id, todo.id, { hooks: { finish: vi.fn(), speaker: () => null, holdsCard: true } });
    const waitFor = tools.find((t) => t.name === "wait_for")!;
    for (const name of Object.keys(WAIT_INPUTS)) expect(waitFor.schema, name).toHaveProperty(name);
    expect(waitFor.schema).toHaveProperty("commit");
    expect(waitFor.description).toBe(waitForDescription());

    const run = (args: Record<string, unknown>) => Promise.resolve().then(() => (waitFor as TextTool).run({ why: "w", ...args } as never));
    const everyName = new RegExp(Object.keys(WAIT_INPUTS).map((n) => `\`${n}\``).join(".*"));
    await expect(run({})).rejects.toThrow(everyName);
    await expect(run({ install: C, written: "x", recheck_on: "2099-01-01" })).rejects.toThrow(/name exactly one/);
    await expect(run({ todo: "AFK-9", recheck_on: "2099-01-01" })).rejects.toThrow(/recheck_on dates an install, credential, written or occurrence wait/);
  });

  /* AFK-1922: a wait on a peer's message held the sender to nothing, so it is refused, saying what to wait on instead. */
  it("refuse a `key_vault` wait (AFK-4533), with what to wait on instead, and write nothing", async () => {
    const product = await db.createProduct(`wait inputs ${Math.random().toString(36).slice(2)}`);
    const todo = await db.createTodo(product.id, "Wait", { creator: "agent" });
    const row = await db.createSession("todo", todo.id, "Do", "do");
    const finish = vi.fn();
    const tools: HarnessTool[] = await productTools(product.id, row.id, todo.id, { hooks: { finish, speaker: () => null, holdsCard: true } });
    const waitFor = tools.find((t) => t.name === "wait_for") as TextTool;
    expect(waitFor.schema).toHaveProperty("key_vault");
    const run = (args: Record<string, unknown>) => Promise.resolve().then(() => waitFor.run({ why: "w", ...args } as never));
    await expect(run({ key_vault: { vault: "kv-shop", secret: "stripe-key" }, recheck_on: "2099-01-01" })).rejects.toThrow(KEY_VAULT_REFUSAL);
    expect((await db.todoWaitOf(todo.id))?.waitOn ?? null).toBeNull();
    expect(finish).not.toHaveBeenCalled();
    expect(waitForDescription()).toContain("`key_vault` is refused");
    expect(waitForDescription()).not.toContain("revived once that secret is in that Key Vault");
  });

  // AFK-7110: the Do hears of an unmet shape gate in the answer, and asks its architect before the turn ends.
  it("say a Verify ask's answer carries the shape gate's notice, and send the Do to its architect in the same turn", () => {
    const clause = WAIT_INPUTS.verify.clause;
    expect(clause).toContain("the answer carries a `notice` naming each and the round still opens: ask your architect (ask_questions, kind architecture) in the same turn.");
    expect(waitForDescription()).toContain(clause);
  });

  it("refuse a `session` wait, whatever else the call names, with what to wait on instead, and write nothing", async () => {
    const product = await db.createProduct(`wait inputs ${Math.random().toString(36).slice(2)}`);
    const todo = await db.createTodo(product.id, "Wait", { creator: "agent" });
    const row = await db.createSession("todo", todo.id, "Do", "do");
    const finish = vi.fn();
    const tools: HarnessTool[] = await productTools(product.id, row.id, todo.id, { hooks: { finish, speaker: () => null, holdsCard: true } });
    const waitFor = tools.find((t) => t.name === "wait_for") as TextTool;
    expect(waitFor.schema).toHaveProperty("session");
    const run = (args: Record<string, unknown>) => Promise.resolve().then(() => waitFor.run({ why: "w", ...args } as never));
    for (const args of [{ session: "afk/do/AFK-9" }, { session: "afk/explore/AFK-1", dependents_need_it: true }, { session: "afk/do/AFK-9", written: "x", recheck_on: "2099-01-01" }]) {
      await expect(run(args)).rejects.toThrow(SESSION_WAIT_REFUSAL);
    }
    for (const instead of ["file it with add_todo where it isn't one yet, and wait_for that `todo`", "a `delivery` wait", "a card (ask_questions) or an ask"]) {
      expect(SESSION_WAIT_REFUSAL).toContain(instead);
    }
    expect((await db.todoWaitOf(todo.id))?.waitOn ?? null).toBeNull();
    expect(finish).not.toHaveBeenCalled();
    // The description says so, and lists no `session` wait among those it takes.
    expect(waitForDescription()).toContain("`session` is refused");
    expect(waitForDescription()).not.toContain("a peer you expect word from");
    expect(WAIT_INPUTS).not.toHaveProperty("session");
  });

  it("say which waits a todo others need is refused, as waitHoldRefusal refuses them", () => {
    const free = unheld();
    expect(free).toEqual(["verify", "landing", "accepted", "room", "copy"]);
    for (const input of Object.keys(WAIT_INPUTS) as (keyof typeof WAIT_INPUTS)[]) {
      const refused = held(input);
      // An input is named free exactly where none of its kinds is refused.
      expect(free.includes(input), input).toBe(refused.every((r) => !r));
      expect(refused.every((r) => r === refused[0]), `${input}'s kinds agree`).toBe(true);
    }
    const sentence = dependentsSentence();
    expect(waitForDescription()).toContain(sentence);
    expect(sentence).toContain("every wait but `verify`, `landing`, `accepted`, `room` and `copy` is refused unless you pass `dependents_need_it`");
  });

  it("say which parks are never put to the filer, as `surfacesToFiler` says (AFK-11205)", () => {
    expect(unsurfaced()).toEqual(["sitting", "guardrail", "role", "accepted", "room", "copy"]);
    for (const input of Object.keys(WAIT_INPUTS) as (keyof typeof WAIT_INPUTS)[]) {
      const surfaces = WAIT_INPUTS[input].writes.map((k) => WAIT_KINDS[k].surfacesToFiler);
      // An input whose kinds differ is worded by hand, never left to the built sentence.
      expect(surfaces.every((s) => s === surfaces[0]), `${input}'s kinds agree on surfacesToFiler`).toBe(true);
    }
    expect(waitForDescription()).toContain(filerSentence());
    expect(filerSentence()).toBe(
      "Parked a day with the wait unmet, you are put to whoever filed this todo, unless it is on `sitting`, `guardrail`, `role`, `accepted`, `room` or `copy`, which the filer can do nothing about.",
    );
  });

  it("send a Do to `copy` in pinned_copy's description too, as its answer's `next` does, keeping its full and kind copies (AFK-11205)", async () => {
    const { pinnedCopyTools } = await import("./land");
    const description = pinnedCopyTools({ productId: "p", sessionId: "s1" }).find((t) => t.name === "pinned_copy")!.description;
    expect(description).toContain(
      "While it is queued or being made, a Do parks on it with wait_for({ copy }), as the answer's `next` says, which keeps its place and the Do's full and kind copies, its pinned copies in the cell still ending; a Verify calls again with the same commit to keep waiting.",
    );
    expect(description).toContain("when you rest or park on anything but your Verify, your landing or one of your full or kind copies");
    expect(description).not.toContain("and you call it again with the same commit to keep waiting");
  });

  it("say which waits are refused as already met: the records whose read asks", () => {
    expect(metChecked()).toEqual(["todo", "health", "delivery", "verify", "landing", "accepted", "install"]);
    expect(waitForDescription()).toContain(metSentence());
    expect(metSentence()).toBe("Refused when a `todo`, `health`, `delivery`, `verify`, `landing`, `accepted` or `install` wait is already met or ended: carry on now.");
  });

  it("refuse a met todo wait, and hold a todo others need on a written one", async () => {
    const product = await db.createProduct(`wait inputs ${Math.random().toString(36).slice(2)}`);
    const todo = await db.createTodo(product.id, "Wait", { creator: "agent" });
    const after = await db.createTodo(product.id, "What needs it", { creator: "agent" });
    const closed = await db.createTodo(product.id, "Done already", { creator: "agent" });
    await db.setTodoState(BY_PLATFORM, closed.id, "closed", "done");
    await db.addTodoNeed(BY_PLATFORM, after.id, todo.ref);
    const row = await db.createSession("todo", todo.id, "Do", "do");
    const tools: HarnessTool[] = await productTools(product.id, row.id, todo.id, { hooks: { finish: vi.fn(), speaker: () => null, holdsCard: true } });
    const run = (args: Record<string, unknown>) => Promise.resolve().then(() => (tools.find((t) => t.name === "wait_for") as TextTool).run({ why: "w", ...args } as never));
    await expect(run({ todo: closed.ref })).rejects.toThrow(/has already closed — carry on now/);
    await expect(run({ written: "the world turns", recheck_on: "2099-01-01" })).rejects.toThrow(/dependents_need_it: true/);
  });

  it("refuse a health URL that answers without a commit, or 4xx, and take one that reports a commit or does not answer yet (AFK-2733)", async () => {
    const answers: Record<string, { status: number; type: string; body: string }> = {
      "/api/version": { status: 200, type: "application/json", body: JSON.stringify({ version: "tier-68b3da8d", pid: 1 }) },
      "/health": { status: 404, type: "text/html", body: "<html><body>This page could not be found.</body></html>" },
      "/booting": { status: 503, type: "text/plain", body: "starting" },
      "/ok": { status: 200, type: "application/json", body: JSON.stringify({ commit: "f".repeat(40) }) },
    };
    const server = createServer((req, res) => {
      const a = answers[req.url ?? ""];
      res.statusCode = a.status;
      res.setHeader("content-type", a.type);
      res.end(a.body);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const product = await db.createProduct(`wait inputs ${Math.random().toString(36).slice(2)}`);
    const waitFor = async () => {
      const todo = await db.createTodo(product.id, "Wait", { creator: "agent" });
      const row = await db.createSession("todo", todo.id, "Do", "do");
      const tools: HarnessTool[] = await productTools(product.id, row.id, todo.id, { hooks: { finish: vi.fn(), speaker: () => null, holdsCard: true } });
      const tool = tools.find((t) => t.name === "wait_for") as TextTool;
      return { todo, run: (path: string) => Promise.resolve().then(() => tool.run({ why: "w", health: `${base}${path}`, commit: C } as never)) };
    };
    try {
      const { run } = await waitFor();
      await expect(run("/api/version")).rejects.toThrow(
        `${base}/api/version answers without a \`commit\`, so a wait on it would never be met — it read 200, application/json: {"version":"tier-68b3da8d","pid":1}`,
      );
      await expect(run("/health")).rejects.toThrow(`${base}/health answers 404, text/html: <html><body>This page could not be found.</body></html>, so it reports no \`commit\``);
      for (const path of ["/ok", "/booting"]) {
        const { todo, run } = await waitFor();
        await run(path);
        expect((await db.getTodo(todo.id))!.waitOn).toEqual({ kind: "health", url: `${base}${path}`, commit: C });
      }
    } finally {
      server.close();
    }
  });

  it("refuse a URL answering 403, which reports no commit, whatever it is the URL of (AFK-10049, AFK-10549)", async () => {
    const server = createServer((_req, res) => {
      res.statusCode = 403;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "afk refused this request: the front door forwarded no ID token." }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const product = await db.createProduct(`wait inputs ${Math.random().toString(36).slice(2)}`);
    const todo = await db.createTodo(product.id, "Wait", { creator: "agent" });
    const row = await db.createSession("todo", todo.id, "Do", "do");
    const tools: HarnessTool[] = await productTools(product.id, row.id, todo.id, { hooks: { finish: vi.fn(), speaker: () => null, holdsCard: true } });
    const tool = tools.find((t) => t.name === "wait_for") as TextTool;
    const url = `${base}/api/version`;
    try {
      await expect(Promise.resolve().then(() => tool.run({ why: "w", health: url, commit: C } as never))).rejects.toThrow(`${url} answers 403, application/json`);
    } finally {
      server.close();
    }
  });
});

describe("wait_for's occurrence (AFK-11122)", () => {
  it("parks on an occurrence stamped with the moment it was written, refusing one its product can't meet", async () => {
    const product = await db.createProduct(`wait inputs ${Math.random().toString(36).slice(2)}`);
    const todo = await db.createTodo(product.id, "Wait", { creator: "agent" });
    const row = await db.createSession("todo", todo.id, "Do", "do");
    const tools: HarnessTool[] = await productTools(product.id, row.id, todo.id, { hooks: { finish: vi.fn(), speaker: () => null, holdsCard: true } });
    const tool = tools.find((t) => t.name === "wait_for") as TextTool;
    await expect(Promise.resolve().then(() => tool.run({ why: "w", occurrence: { alert: { source: "grafana" } } } as never))).rejects.toThrow(/has no grafana alert source/);
    expect((await db.getTodo(todo.id))!.waitOn).toBeNull();
    // A route is one afk's manifest holds, as its route readings name it, by one of the five methods (AFK-11802).
    const refused = async (route: { route: string; method?: string }) =>
      await Promise.resolve()
        .then(() => tool.run({ why: "w", occurrence: { route }, recheck_on: "2099-01-01" } as never))
        .then(() => "written", (e: Error) => e.message);
    expect(await refused({ route: "/the todo page" })).toBe("/the todo page is not one of afk's routes — name it as afk's route readings do, like /api/todos/[id]");
    expect(await refused({ route: "/api/todos/AFK-12" })).toBe("/api/todos/AFK-12 is a path, not a route — name it as afk's route readings do, like /api/todos/[id]");
    expect(await refused({ route: "/api/inbox", method: "fetch" })).toBe('"fetch" is not a method a route reading names — name one of GET, POST, PUT, PATCH, DELETE');
    expect((await db.getTodo(todo.id))!.waitOn).toBeNull();
    const before = new Date().toISOString();
    await tool.run({ why: "w", occurrence: { route: { route: "/api/inbox" } }, recheck_on: "2099-01-01" } as never);
    const on = (await db.getTodo(todo.id))!.waitOn as Extract<TodoWait, { kind: "occurrence" }>;
    expect(on).toMatchObject({ kind: "occurrence", occurrence: { on: "route", route: "/api/inbox" }, recheckOn: "2099-01-01" });
    expect(on.after >= before).toBe(true);
  });
});

describe("wait_for's install (AFK-11130)", () => {
  it("refuses a commit off afk's main, writing no wait, and stores one on it by its full sha", async () => {
    const saved = process.env.AFK_HISTORY_PLATFORM;
    const afk = await db.createProduct(`afk-11130 wait for ${Math.random().toString(36).slice(2, 8)}`);
    await db.createProductRepo(afk.id, "afk");
    afkMain.slug = afk.slug!;
    process.env.AFK_HISTORY_PLATFORM = afk.slug!;
    try {
      const product = await db.createProduct(`wait inputs ${Math.random().toString(36).slice(2)}`);
      const todo = await db.createTodo(product.id, "Wait", { creator: "agent" });
      const row = await db.createSession("todo", todo.id, "Do", "do");
      const tools: HarnessTool[] = await productTools(product.id, row.id, todo.id, { hooks: { finish: vi.fn(), speaker: () => null, holdsCard: true } });
      const tool = tools.find((t) => t.name === "wait_for") as TextTool;
      await expect(Promise.resolve().then(() => tool.run({ why: "w", install: "cffafb18" } as never))).rejects.toThrow(
        "cffafb18 is no commit of afk's, so no install of afk will ever carry it. An install wait names a commit on afk's main: name the commit of afk's main an install must carry instead.",
      );
      expect((await db.getTodo(todo.id))!.waitOn).toBeNull();
      await tool.run({ why: "w", install: "facade0" } as never);
      expect((await db.getTodo(todo.id))!.waitOn).toEqual({ kind: "install", commit: afkMain.sha });
    } finally {
      if (saved === undefined) delete process.env.AFK_HISTORY_PLATFORM;
      else process.env.AFK_HISTORY_PLATFORM = saved;
    }
  });
});
