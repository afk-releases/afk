/**
 * What a session sends and is spawned with: attachments, events, control
 * requests, jobs, ask_questions, its model and its effort.
 *
 * One of the session manager's test files, split from one by what each tests
 * (AFK-3334). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 */
import { platformText } from "./platform-text";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screenConfigPath } from "./screens";
import { SCRATCH_ROOT, SIMS_ROOT } from "./repo-path";
import { LiveSession } from "@/lib/live-session";
import { sessionRevives } from "@/lib/session-revives";
import type { QueryFn } from "@/lib/session-runner";
import { PRODUCT_JOBS, CLIENT_JOBS, TODO_MODES, PLAYWRIGHT_MCP_PACKAGE } from "@/lib/session-specs";
import { Transcript } from "@/lib/transcript";
import { effortLevelsFor } from "@/lib/model-catalogue";
import { effortFor, modelRungs, modelScopeOf, resolveEffort, resolveModel, setStoredEffort, setStoredModel, storedEffort, storedModel } from "@/lib/model-dials";
import { sessionEnv } from "@/lib/session-launch";
import { afkModels } from "@/lib/account-check";
import { createAccount, defaultAccount, getAccount } from "@/lib/store/bound/accounts";
import { createClient, getClient } from "@/lib/store/bound/clients";
import { createDoc, setDocAccepted } from "@/lib/store/bound/docs";
import { setPool } from "@/lib/store/bound/pools";
import { createProduct, setProductRole } from "@/lib/store/bound/products";
import { createSession, getSession, getSessionAttachment, setSessionCliId, listSessionEvents } from "@/lib/store/bound/sessions";
import { deleteSetting, getSetting, setSetting } from "@/lib/store/bound/settings";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { PERSONAL_CLIENT_ID } from "@/lib/store/clients";
import { notifySessionBlocked } from "@/lib/push";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SessionEvent } from "@/lib/domain/chrome-status";
import type { EffortLevel } from "@/lib/domain/effort";
import { SESSION_JOBS } from "@/lib/domain/jobs";
import { CELL_START_EVENT, isResumable, type SessionStatus } from "@/lib/domain/sessions";
import { BY_HUMAN } from "@/lib/domain/todos";
import { classifyRest, classifyPeerTurn } from "./rest-verdict";
import { notifySessionWaiting, notifyProviderStop } from "@/lib/push";
import {
  tokenAccount,
  initMessage,
  resultMessage,
  ScriptedCli,
  testSpec,
  makeSession,
  drain,
  until,
  eventTypes,
  card,
  running,
} from "./session-manager-testing";
// Its sessions are spawned with a harness server, so it wires the tool factories the helper leaves unwired (AFK-11079).
import "./session-wire";

vi.mock("@/lib/push", async (real) => ({
  sessionWarrant: (await real<typeof import("@/lib/push")>()).sessionWarrant,
  notifySessionBlocked: vi.fn(),
  notifySessionWaiting: vi.fn(),
  notifyProviderStop: vi.fn(),
  notifyBudgetSpent: vi.fn(),
}));
vi.mock("./shell-env", () => ({ recentShellEnv: async () => ({ PATH: "/stub/bin" }) }));
const storeOut = vi.hoisted(() => ({ reads: false }));
vi.mock("./store/bound/sessions", async (real) => {
  const db = await real<typeof import("./store/bound/sessions")>();
  return {
    ...db,
    getSession: async (...args: Parameters<typeof db.getSession>) => {
      if (storeOut.reads) throw new Error("connect ECONNREFUSED 127.0.0.1:5432");
      return await db.getSession(...args);
    },
  };
});
vi.mock("./rest-verdict", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./rest-verdict")>()),
  SETTLE_MS: 20,
  classifyRest: vi.fn(async () => null),
  classifyPeerTurn: vi.fn(async () => null),
}));


describe("attachments", () => {
  const png = { name: "shot.png", mediaType: "image/png", data: "iVBORw0KGgo=" };
  const log = {
    name: "server.log",
    mediaType: "application/octet-stream",
    data: Buffer.from("boom", "utf8").toString("base64"),
  };

  it("sends attachments ahead of the typed words, as content blocks", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);

    await session.start({ text: "what went wrong?", attachments: [png, log] });
    expect(await until(() => cli.contents.length === 1)).toBe(true);

    expect(cli.contents[0]).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/png", data: png.data } },
      {
        type: "document",
        source: { type: "text", media_type: "text/plain", data: "boom" },
        title: "server.log",
      },
      { type: "text", text: "what went wrong?" },
    ]);
  });

  it("stores the bytes and puts only refs in the transcript", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);

    await session.start({ text: "look", attachments: [png] });

    const input = (await listSessionEvents(id)).find((e) => e.type === "user_input")!.payload as {
      text: string;
      attachments: { id: string; name: string; mediaType: string; size: number }[];
    };
    expect(input.text).toBe("look");
    expect(input.attachments).toHaveLength(1);
    const [ref] = input.attachments;
    expect(ref).toMatchObject({ name: "shot.png", mediaType: "image/png", size: 8 });
    // The event carries no bytes — that is the whole point of the table.
    expect(JSON.stringify(input)).not.toContain(png.data);

    const stored = (await getSessionAttachment(id, ref.id))!;
    expect(stored.bytes.toString("base64")).toBe(png.data);
    // Scoped to its session: the same id under another one is not found.
    const other = await createSession("product", "prod-1", "another");
    expect(await getSessionAttachment(other.id, ref.id)).toBeNull();
  });

  it("drops an unsupported file rather than sending or storing it", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);

    await session.start({
      text: "and this",
      attachments: [{ name: "clip.mov", mediaType: "video/quicktime", data: "AAAA" }],
    });
    expect(await until(() => cli.contents.length === 1)).toBe(true);

    expect(cli.contents[0]).toEqual([{ type: "text", text: "and this" }]);
    const input = (await listSessionEvents(id)).find((e) => e.type === "user_input")!.payload as {
      attachments: unknown[];
    };
    expect(input.attachments).toEqual([]);
  });
});

describe("event persistence", () => {
  it("persists every beat in order and fans the same rows out to viewers", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    const seen: SessionEvent[] = [];
    session.emitter.on("event", (e: SessionEvent) => seen.push(e));

    await running(cli, session);
    const decision = card(session, "Bash", { command: "ls" });
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);
    const { requestId } = (await listSessionEvents(id)).find(
      (e) => e.type === "permission_request",
    )!.payload as { requestId: string };
    await session.resolvePermission(requestId, true);
    await decision;
    cli.close();
    expect(await until(() => session.status === "ended")).toBe(true);

    expect(await eventTypes(id)).toEqual([
      "status", // starting
      "user_input", // said before the spawn (AFK-4343)
      "dials", // what it spawns on (AFK-1112)
      "sdk", // init
      "status", // running
      "status", // awaiting_permission
      "permission_request",
      "permission_resolved",
      "status", // running
      "status", // ended
    ]);
    // The emitter carries the persisted rows themselves, seq and all — the
    // stream route resumes from that seq, so it has to be the stored one.
    expect(seen.map((e) => e.seq)).toEqual((await listSessionEvents(id)).map((e) => e.seq));
    expect(seen.map((e) => e.type)).toEqual(await eventTypes(id));

    const statuses = (await listSessionEvents(id))
      .filter((e) => e.type === "status")
      .map((e) => (e.payload as { status: SessionStatus }).status);
    expect(statuses).toEqual([
      "starting",
      "running",
      "awaiting_permission",
      "running",
      "ended",
    ]);
  });

  it("fans out writes made at once in seq order, and leaves the row on the last status set (AFK-654)", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await running(cli, session);
    const seen: number[] = [];
    session.emitter.on("event", (e: SessionEvent) => seen.push(e.seq));
    await Promise.all(
      Array.from({ length: 8 }, async (_, i) => await session.sendPlatformMessage(platformText(`note ${i}`), { type: "note", payload: { i } })),
    );
    expect(seen.length).toBeGreaterThanOrEqual(8);
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
    cli.push(resultMessage());
    expect(await until(() => session.status === "idle")).toBe(true);
    expect(await until(async () => (await getSession(id))!.status === session.status)).toBe(true);
    cli.close();
  });
});

describe("control requests", () => {
  it("passes interrupt, model change and context usage through to the process", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await running(cli, session);

    await session.interrupt();
    expect(cli.interrupts).toBe(1);

    expect((await session.supportedModels()).map((m) => m.value)).toEqual([
      "claude-opus-5",
    ]);

    await session.setModel("claude-sonnet-5");
    expect(cli.model).toBe("claude-sonnet-5");
    // Persisted, so every attached viewer and every later replay sees it.
    expect(
      (await listSessionEvents(id)).find((e) => e.type === "model_changed")!.payload,
    ).toEqual({ model: "claude-sonnet-5" });

    // The effort dial is the model switch's twin: one flag-layer merge, one
    // persisted event, and null is a value it genuinely holds (AFK-116).
    await session.setEffort("max");
    expect(cli.flagSettings).toEqual({ effortLevel: "max" });
    expect(session.effort).toBe("max");

    await session.setEffort(null);
    expect(cli.flagSettings).toEqual({ effortLevel: null });
    expect(session.effort).toBeNull();
    expect(
      (await listSessionEvents(id))
        .filter((e) => e.type === "effort_changed")
        .map((e) => e.payload),
    ).toEqual([{ effort: "max" }, { effort: null }]);
  });

  /* AFK-1112: an adoption spawns nothing, so it reads what the running CLI
     was given — its spawn's `dials` and every switch since — rather than
     the chain as Settings say now. */
  it("adopts the dials its runner's CLI is on, switches included", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await session.start({ text: "go" }, "claude-opus-5", "high");
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);
    await session.setModel("claude-sonnet-5");
    await session.setEffort("max");

    const next = new ScriptedCli();
    let q: Record<string, unknown> | null = null;
    const link = new Proxy({} as Record<string, unknown>, {
      get(_, key) {
        if (key === "bind" || key === "close") return () => {};
        if (key === "forward") {
          return (prompt: unknown) => {
            q = next.fn({ prompt, options: {} } as never) as unknown as Record<string, unknown>;
          };
        }
        const value = q?.[key as string];
        return typeof value === "function" ? value.bind(q) : value;
      },
    });
    const adopted = new LiveSession(id, async () => testSpec(), { query: next.fn });
    await adopted.adopt(link as never, false);
    expect(adopted.model).toBe("claude-sonnet-5");
    expect(adopted.effort).toBe("max");
  });

  it("answers control requests harmlessly before there is a process", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    await expect(session.interrupt()).resolves.toBeUndefined();
    expect(await session.supportedModels()).toEqual([]);
    await expect(session.setModel("claude-opus-5")).rejects.toThrow("still starting");
    await expect(session.setEffort("high")).rejects.toThrow("still starting");
  });
});

/**
 * The todo altitude's one job, and which one a stored session was doing — a
 * row on the session, the only thing `relaunchFor` has to rebuild a resumed
 * spec from, and what keeps a session of a retired job from coming back.
 */
describe("a todo's jobs", () => {
  let n = 0;

  async function aTodo() {
    // A fresh product name each time: names are unique and the file shares
    // one store.
    const product = await createProduct(`A product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    return await createTodo(product.id, "Build the thing", BY_HUMAN, "and here is why");
  }

  it("gives Do the do-todo skill and the landing protocol", async () => {
    const spec = await TODO_MODES.do.spec((await aTodo()).id, "a-session");
    expect(spec.skills).toContain("afk:do-todo");
    expect(spec.systemPromptAppend).toContain("merge --ff-only");
  });

  // AFK-3920, AFK-4626: every session a hub spawns runs in a cell, whose workspace starts empty; off a hub (AFK-2282) the words are the same.
  it("tells a Do, an exploration and a role that the workspace starts empty, on a hub or off one", async () => {
    const todo = await aTodo();
    const off = (await TODO_MODES.do.spec(todo.id, "a-session")).systemPromptAppend!;
    expect(off).toContain("It starts with no repo checked out, and you never work in it");
    expect(off).not.toContain("shared checkout");
    vi.stubEnv("AFK_HUB", "1");
    try {
      const cell = (await TODO_MODES.do.spec(todo.id, "a-session")).systemPromptAppend!;
      expect(cell).toContain("It starts with no repo checked out, and you never work in it");
      // Its product names no toolchain, so no setup.
      expect(cell).not.toContain("mise install");
      expect(cell).not.toContain("shared checkout");
      for (const job of ["explore", "tech_lead"] as const) {
        const talk = (await PRODUCT_JOBS[job](todo.productId, "a-session")).systemPromptAppend!;
        expect(talk).toContain("It starts with no repo checked out. Where you need to read a repo's code, clone it from afk's remote into that path");
        expect(talk).not.toContain("shared checkout");
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  /* Do's design gate (AFK-120): `afk:do-todo` step 3 draws when the grilling
     says the pixels want settling, with afk's own `afk:design` (AFK-847), so
     it has to be reachable — an allowlist omission hides a skill rather than
     out-ranking it. No artifact skill: the Artifact tool is gone (AFK-850).

     Asserted whole, so a skill added to this list is a decision. */
  it("gives Do afk:design, and no artifact skill", async () => {
    const spec = await TODO_MODES.do.spec((await aTodo()).id, "a-session");
    expect(spec.skills).toEqual([
      "afk:do-todo",
      "afk:design",
      "afk:grilling",
      "afk:domain-modeling",
      "afk:grill-with-docs",
    ]);
  });

  it("hands a Do session what an earlier pass attached", async () => {
    const todo = await aTodo();
    const doc = await createDoc({ todoId: todo.id }, "The seam", "openapi: 3.1.0");
    const spec = await TODO_MODES.do.spec(todo.id, "a-session");
    expect(spec.systemPromptAppend).toContain(`${todo.ref} has one attached document`);
    expect(spec.systemPromptAppend).toContain(`The seam (${doc.id})`);
  });

  /* The entrypoint stays at the host every bump was verified on, for what
     the host's kind steers besides the Artifact tool (AFK-822, AFK-850),
     and nothing turns that tool back on (AFK-850). */
  it("spawns sessions at the claude-vscode entrypoint, without CLAUDE_CODE_ARTIFACT", async () => {
    const env = await sessionEnv(tokenAccount("sk-ant-oat01-test"));
    expect(env.CLAUDE_CODE_ENTRYPOINT).toBe("claude-vscode");
    expect(env).not.toHaveProperty("CLAUDE_CODE_ARTIFACT");
  });

  /* So the CLI words an interrupt's cancel as nobody refusing it, and forks no subagent (AFK-15171). */
  it("spawns sessions with CLAUDE_CODE_FIZZY_GROVE on and fork subagents off", async () => {
    const env = await sessionEnv(tokenAccount("sk-ant-oat01-test"));
    expect(env.CLAUDE_CODE_FIZZY_GROVE).toBe("1");
    expect(env.CLAUDE_CODE_FORK_SUBAGENT).toBe("0");
  });

  /* AFK-24's other half. That the probe itself cannot carry the platform's
     environment is shell-env.test.ts's canary, asserted against a real shell
     because only a real shell can prove it. What is left here is the
     composition, and it is the half that could regress by accident: sessionEnv
     adds named variables to what the shell said and merges nothing else —
     least of all process.env, which is where TURBOPACK=1 sits in this very
     process and which is what a denylist used to be needed for. `toEqual` on
     the whole object rather than a list of names, so the next variable Next
     invents is excluded before it is named.

     `afkOrigin()` reads AFK_URL/__NEXT_PRIVATE_ORIGIN/PORT straight off
     process.env, bypassing the shellEnv mock above, so a real session's own
     ambient AFK_URL (afk tells every session it spawns, per afk-url.ts)
     would otherwise leak into this assertion (AFK-359). Stubbed rather than
     assumed absent. */
  it("adds only what it names to the shell's environment, and merges nothing else", async () => {
    process.env.AFK_SESSION_ENV_CANARY = "leaked";
    vi.stubEnv("AFK_URL", "");
    vi.stubEnv("__NEXT_PRIVATE_ORIGIN", "");
    vi.stubEnv("PORT", "");
    try {
      expect(await sessionEnv(tokenAccount("sk-ant-oat01-test"))).toEqual({
        PATH: "/stub/bin",
        CLAUDE_CODE_ENTRYPOINT: "claude-vscode",
        CLAUDE_CODE_FIZZY_GROVE: "1",
        CLAUDE_CODE_FORK_SUBAGENT: "0",
        CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-test",
        ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-6",
        ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5-5",
        ANTHROPIC_DEFAULT_FABLE_MODEL: "claude-fable-5-1",
        // No default kube context (AFK-1084).
        KUBECONFIG: expect.stringMatching(/no-default-context\.yaml:.*\.kube\/config$/),
      });
    } finally {
      delete process.env.AFK_SESSION_ENV_CANARY;
      vi.unstubAllEnvs();
    }
  });

  /* AFK-320. A session's CLI cannot reach the harness MCP server from a
     script — it is in-process — so a script that wants to report something,
     as `npm run eval` does, has to be told over HTTP where afk is and whose
     work it is doing. Both travel in the environment, and the origin is read
     from Next's own answer rather than configured (afk-url.ts).

     Asserted with a stubbed origin because the real one is only ever set by
     the Next server; the sessionId half is afk's own session row id, which is
     what the endpoint resolves to a todo and a product. */
  it("tells a session where afk is and which session it is", async () => {
    process.env.AFK_URL = "http://127.0.0.1:2393";
    try {
      expect(await sessionEnv(tokenAccount("sk-ant-oat01-test"), "session-7")).toEqual({
        PATH: "/stub/bin",
        CLAUDE_CODE_ENTRYPOINT: "claude-vscode",
        CLAUDE_CODE_FIZZY_GROVE: "1",
        CLAUDE_CODE_FORK_SUBAGENT: "0",
        CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-test",
        ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-6",
        ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5-5",
        ANTHROPIC_DEFAULT_FABLE_MODEL: "claude-fable-5-1",
        AFK_URL: "http://127.0.0.1:2393",
        AFK_SESSION_ID: "session-7",
        // Its own simulator's companion and device set (AFK-611), whether or
        // not it ever opens one: `idb` reaches nobody else's.
        IDB_COMPANION: "/tmp/idb/afk-session7.sock",
        AFK_SIM_SET: path.join(SIMS_ROOT, "session-7"),
        // Its own scratch directory (AFK-2132), which its briefing has it clone into.
        AFK_SCRATCH: path.join(SCRATCH_ROOT, "session-7"),
        KUBECONFIG: expect.stringMatching(/no-default-context\.yaml:/),
      });
      // The model probe spawns a CLI that belongs to no session at all.
      expect(await sessionEnv(tokenAccount("sk-ant-oat01-test"))).not.toHaveProperty("AFK_SESSION_ID");
    } finally {
      delete process.env.AFK_URL;
    }
  });

  /* AFK-428. No spawn falls back to the Keychain: an account whose token
     cannot be read stops the spawn, and says which account, because falling
     back would bill a subscription nobody chose. */
  it("refuses to build a session's environment without its account's token", async () => {
    const missing = { ...tokenAccount("sk-ant-oat01-test"), name: "Acme", tokenPath: "/nonexistent/acme.token" };
    await expect(sessionEnv(missing)).rejects.toThrow(/Acme's Claude token could not be read/);
  });

  it("starts Do with its opening line", () => {
    expect(TODO_MODES.do.firstPrompt("TODO-7")).toContain("afk:do-todo");
  });

  /* AFK-661. Do is a todo's one job. A stored session of a job that is gone —
     the line's four (AFK-154), or Chat — reads as what it was and comes back
     as nothing: its transcript is history. */
  it("offers Do alone, and never resumes a session of a retired job", async () => {
    expect(Object.keys(TODO_MODES)).toEqual(["do"]);
    const todo = await aTodo();
    for (const retired of ["chat", "refine", "design", "architect", "implement"] as const) {
      const row = await createSession("todo", todo.id, `${retired} ${todo.ref}`, retired);
      // Even one still holding a resume handle — migration 94 cleared them.
      await setSessionCliId(row.id, `cli-${retired}`);
      const stored = (await getSession(row.id))!;
      expect(stored.mode).toBe(retired);
      expect(isResumable(stored)).toBe(false);
      await expect(async () => await sessionRevives.resume(row.id, { text: "Hello?" })).rejects.toThrow(/retired job/);
    }
  });
});

/**
 * A product's two jobs (AFK-157). Both stand on the product spec; only an
 * exploration is told what it is, and handed `afk:design`, which travels
 * with the design gate that telling gives it. The start and a revival read the
 * same table, so a resumed pass stays a pass.
 */
describe("a product's jobs", () => {
  let n = 0;

  async function aProduct() {
    return await createProduct(`A product to explore ${++n}`, { clientId: PERSONAL_CLIENT_ID });
  }

  /* Asserted whole, as Do's and Chat's are, so a skill added to this list is a
     decision. */
  it("tells an exploration what it is, and gives it afk:design and no artifact skill", async () => {
    const spec = await PRODUCT_JOBS.explore((await aProduct()).id, "a-session");
    expect(spec.skills).toEqual([
      "afk:improve-codebase-architecture",
      "afk:improve-ux",
      "afk:security-pass",
      "afk:design",
      "afk:grilling",
      "afk:domain-modeling",
      "afk:grill-with-docs",
    ]);
    expect(spec.systemPromptAppend).toContain("This session is an exploration");
    expect(spec.systemPromptAppend).toContain("merge --ff-only");
  });

  it("runs a codebase pass on the product preamble alone", async () => {
    const spec = await PRODUCT_JOBS.architecture((await aProduct()).id, "a-session");
    expect(spec.systemPromptAppend).not.toContain("This session is an exploration");
    expect(spec.systemPromptAppend).toContain("merge --ff-only");
    // It is an origin like any other filer (AFK-284), and hears the whole
    // rule — never the finder's half, which would deny the shape it agreed.
    expect(spec.systemPromptAppend).toContain("asks you its questions first");
    expect(spec.systemPromptAppend).not.toContain("You found what you filed rather than designed it");
  });

  /* AFK-393: the UX pass's twin, run by hand where `ux_manager` is off —
     the same shape, naming itself for what it is, and able to load the skill
     its prompt names, which the allowlist would otherwise reject. */
  it("runs a UX pass in the codebase pass's shape, under its own name", async () => {
    const product = await aProduct();
    const row = await createSession("product", product.id, "UX pass", "ux");
    const spec = await PRODUCT_JOBS.ux(product.id, row.id);
    expect(spec.skills).toContain("afk:improve-ux");
    // AFK-847: a UX pass draws its visual candidates, and so does any role.
    expect(spec.skills).toContain("afk:design");
    expect(spec.systemPromptAppend).toContain(`This UX pass is ${row.ref}`);
    expect(spec.systemPromptAppend).not.toContain("This session is an exploration");
    expect(spec.systemPromptAppend).toContain("asks you its questions first");
  });

  /* AFK-373: the product manager measures everything it proposes against
     goals, and is told when there are none to measure against yet. */
  it("tells the product manager its goals are what it measures against, or that there are none yet", async () => {
    const withGoals = await createProduct(`A PM goals product ${++n}`, {
      clientId: PERSONAL_CLIENT_ID,
      ask: "Sell tables to restaurants.",
    });
    await setProductRole(withGoals.id, "product_manager", true);
    const withSpec = await PRODUCT_JOBS.product_manager(withGoals.id, "a-session");
    expect(withSpec.systemPromptAppend).toContain("## Goals");
    expect(withSpec.systemPromptAppend).toContain("Sell tables to restaurants.");
    expect(withSpec.systemPromptAppend).toContain(
      "Everything you propose is measured against this product's goals, above.",
    );

    const withoutGoals = await createProduct(`A PM goals product ${++n}`, {
      clientId: PERSONAL_CLIENT_ID,
    });
    await setProductRole(withoutGoals.id, "product_manager", true);
    const withoutSpec = await PRODUCT_JOBS.product_manager(withoutGoals.id, "a-session");
    expect(withoutSpec.systemPromptAppend).not.toContain("## Goals");
    expect(withoutSpec.systemPromptAppend).toContain(
      "This product has no goals yet — ask for them at the kick-off, before proposing anything.",
    );
  });

  /* AFK-2880: where the accepted Ops policy names the places a product
     serves people from (AFK-2876), the product manager measures each goal
     in use; anywhere else it hears nothing about it. */
  it("tells the product manager to measure each goal in use only where the accepted Ops policy names a serving place", async () => {
    const pmOn = async (policy: string | null, accepted: boolean) => {
      const product = await createProduct(`A PM in-use product ${++n}`, { clientId: PERSONAL_CLIENT_ID, ask: "Sell tables to restaurants." });
      await setProductRole(product.id, "product_manager", true);
      if (policy !== null) {
        const doc = await createDoc({ productId: product.id, roleJob: "ops_manager" }, "Ops policy", policy);
        if (accepted) await setDocAccepted(doc.id, true);
      }
      return (await PRODUCT_JOBS.product_manager(product.id, "a-session")).systemPromptAppend;
    };
    const serving = "## Delivery\n\n```ops-schedule\nserves: prd-eu\nserves: prd-us\ndeliver: stg by do\ndeliver: prd-eu by ops_manager, ask\ndeliver: prd-us by ops_manager, ask\n```\n";
    const told = await pmOn(serving, true);
    expect(told).toContain("By its accepted Ops policy, this product serves people from `prd-eu`, `prd-us`.");
    expect(told).toContain("the Roadmap says, for each goal, what measures it in use and where that is collected");
    expect(told).toContain("under *Classes of data*");
    expect(told).toContain("ask first, as a question of kind `security`");

    for (const quiet of [await pmOn(serving, false), await pmOn("```ops-schedule\nserves: none\n```", true), await pmOn(null, false)]) {
      expect(quiet).toContain("Everything you propose is measured against this product's goals, above.");
      expect(quiet).not.toContain("what measures it in use");
    }
  });

  /* AFK-460: with no shape given, every outcome a briefing sent to the
     Roadmap was appended, and it grew into a log of sittings and
     corrections. */
  it("tells the product manager the Roadmap is the plan as it stands, corrected in place", async () => {
    const product = await createProduct(`A PM roadmap product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(product.id, "product_manager", true);
    const spec = await PRODUCT_JOBS.product_manager(product.id, "a-session");
    expect(spec.systemPromptAppend).toContain(
      "The Roadmap is what is planned now, not how the plan got here",
    );
    expect(spec.systemPromptAppend).toContain("A correction replaces the wrong text where it stands");
    expect(spec.systemPromptAppend).toContain("rather than appending it");
    // AFK-12524: every roadmap milestone is a Plan milestone, a feature an epic in one, and a step that builds nothing a need.
    expect(spec.systemPromptAppend).toContain(
      "Every milestone of the Roadmap is an outcome a person can check on what is live, and a Plan milestone a kick-off's close files; a feature is an epic in one, and a step that builds nothing is its need, never a milestone.",
    );

    const ops = await createProduct(`A PM roadmap product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    await setProductRole(ops.id, "ops_manager", true);
    const opsSpec = await PRODUCT_JOBS.ops_manager(ops.id, "a-session");
    expect(opsSpec.systemPromptAppend).not.toContain("The Roadmap is what is planned now");
  });

  /* AFK-565: every session drives a browser of its own, isolated and headed,
     never the user's entry and its one shared profile. The product manager's
     is the same since AFK-1853: it no longer records, so it needs no cursor,
     pacing or recorder. */
  it("gives every job its own isolated, headless playwright server with the session's debugging-port config, each call bounded to five minutes", async () => {
    const product = await createProduct(`A browser product ${++n}`, { clientId: PERSONAL_CLIENT_ID });
    for (const role of ["product_manager", "ux_manager", "tech_lead", "ops_manager"] as const) {
      await setProductRole(product.id, role, true);
    }
    const client = await createClient(`A browser client ${++n}`);
    const todo = await createTodo(product.id, "Build the thing", BY_HUMAN);

    type Spec = Awaited<ReturnType<typeof TODO_MODES.do.spec>>;
    const specs: [string, Spec][] = [
      ...(await Promise.all(
        // A click op's driver's spec is built from its run alone (`click-op-spec.test.ts`), and afk's go-ahead
        // check's from its wake, holding no browser (`question-routes-go-ahead.test.ts`, AFK-10942); a
        // conversation's reader runs at a client alone, from its filed conversation, holding no browser
        // either (`session-manager-conversation.test.ts`, AFK-14297).
        Object.entries(PRODUCT_JOBS)
          .filter(([job]) => !["click_op", "go_ahead", "conversation"].includes(job))
          .map(async ([job, spec]) => [job, await spec(product.id, "a-session")] as [string, Spec]),
      )),
      ...(await Promise.all(
        Object.entries(CLIENT_JOBS)
          .filter(([job]) => job !== "conversation")
          .map(async ([job, spec]) => [`client ${job}`, await spec(client.id, "a-session")] as [string, Spec]),
      )),
      ["do", await TODO_MODES.do.spec(todo.id, "a-session")],
    ];
    for (const [job, spec] of specs) {
      const server = spec.mcpServers?.playwright as { command: string; args: string[]; timeout?: number } | undefined;
      expect(server, job).toBeDefined();
      // AFK-597: a hung call comes back as an error in minutes, not the CLI's 30.
      expect(server?.timeout, job).toBe(5 * 60_000);
      expect(server?.command, job).toBe("npx");
      expect(server?.args[0], job).toBe("@playwright/mcp@0.0.83");
      // AFK-613: headless, never closed for want of a call while the user
      // has control, and reading the config that names its debugging port.
      expect(server?.args, job).toEqual([
        "@playwright/mcp@0.0.83",
        "--isolated",
        "--headless",
        "--idle-timeout",
        "0",
        "--config",
        screenConfigPath("a-session"),
      ]);
    }
  });

  /* AFK-1493: never a floating tag, and the same pin the runner image installs
     for cell pods (its own package.json, AFK-6337), so a sweep bumping one is
     held to bump the other. */
  it("pins the local browser to the exact @playwright/mcp the runner image installs", () => {
    const runner = JSON.parse(readFileSync(path.join(process.cwd(), "images/runner/package.json"), "utf8"));
    const pinned = runner.dependencies["@playwright/mcp"];
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
    expect(PLAYWRIGHT_MCP_PACKAGE).toBe(`@playwright/mcp@${pinned}`);
  });
});

/**
 * The session's half of `ask_questions` (AFK-102): the call parks on the same
 * pending slot a permission does — one card channel, one bell — and what the
 * agent reads back is the formatted result, not the raw resolution.
 *
 * The queue itself is the session's too now (AFK-111) — `grill.ts` has the
 * reconciliation tests. These pin the seam: what the viewers are told, what
 * an answer does to a parked call, the refill that never reaches a card at
 * all, and the one case where the promise must be unparked by force.
 */
describe("ask_questions on the session", () => {
  const QUESTIONS = {
    questions: [
      {
        question: "Which way?",
        options: [{ label: "left", recommended: true }, { label: "right" }],
      },
      {
        question: "How far?",
        options: [{ label: "a mile", recommended: true }, { label: "a league" }],
      },
    ],
    remaining_estimate: 1,
  };

  /** Every `grill` event written, in order — what the viewers were told. */
  async function grillEvents(id: string) {
    return (await listSessionEvents(id))
      .filter((e) => e.type === "grill")
      .map((e) => e.payload as { current?: { question: string }; upcoming?: unknown[] } | null);
  }

  it("parks on the permission slot and hands back the answers formatted", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await running(cli, session);

    const call = session.askQuestions(QUESTIONS as never);
    await drain();
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);
    expect(session.pendingPermission!.toolName).toBe("mcp__harness__ask_questions");
    // The queue is announced to every viewer, not held by whoever answers.
    expect(session.grillState!.current.question).toBe("Which way?");
    expect((await grillEvents(id)).at(-1)!.current!.question).toBe("Which way?");

    expect(await session.answerQuestion("Which way?", ["left"])).toBe(true);
    const result = JSON.parse(await call);
    expect(result.answers).toEqual([
      { question: "Which way?", answer: "left", recommended: true, answerId: expect.stringMatching(/^event:\d+$/) },
    ]);
    // The half still on the human's screen, for the refill to repeat.
    expect(result.onScreen).toEqual(["How far?"]);
    expect(session.status).toBe("running");
    // And the tail is up, on the session, for whichever surface is looking.
    expect(session.grillState!.current.question).toBe("How far?");
  });

  /* AFK-152: text typed into Other can ask something back. It reaches the
     agent marked, with the line that says a prose reply comes first. */
  it("hands back typed text marked, with the reply-first note", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    await running(cli, session);

    const call = session.askQuestions(QUESTIONS as never);
    await drain();
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);
    await session.answerQuestion("Which way?", ["Other"], "which way is the sea?");
    const result = JSON.parse(await call);
    expect(result.answers).toEqual([
      { question: "Which way?", answer: "which way is the sea?", recommended: false, typed: true, answerId: expect.stringMatching(/^event:\d+$/) },
    ]);
    expect(result.divergedAt).toBe("Which way?");
    expect(result.note).toMatch(/reply to it in prose BEFORE your next ask_questions call/);
  });

  /* The press that lost the race: a second surface answering a question the
     queue has already moved past changes nothing (AFK-111). */
  it("refuses an answer to a question that is no longer on offer", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    await running(cli, session);

    const call = session.askQuestions(QUESTIONS as never);
    await drain();
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);
    await session.answerQuestion("Which way?", ["left"]);
    await call;

    expect(await session.answerQuestion("Which way?", ["right"])).toBe(false);
    expect(session.grillState!.current.question).toBe("How far?");
  });

  /* The refill protocol, end to end: an answer given from the tail while the
     session was re-planning meets the next call and resolves it on arrival,
     so that question never reaches a card twice. */
  it("meets the refill with an answer already given, without parking again", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    await running(cli, session);

    const first = session.askQuestions(QUESTIONS as never);
    await drain();
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);
    await session.answerQuestion("Which way?", ["left"]);
    await first;
    // Answered from the held tail — nothing is parked to take it.
    expect(await session.answerQuestion("How far?", ["a mile"])).toBe(true);
    expect(session.grillState).toBeNull();

    const refill = JSON.parse(
      await session.askQuestions({
        questions: [QUESTIONS.questions[1]],
        remaining_estimate: 0,
      } as never),
    );
    expect(refill.answers).toEqual([
      { question: "How far?", answer: "a mile", recommended: true, answerId: expect.stringMatching(/^event:\d+$/) },
    ]);
    expect(session.pendingPermission).toBeNull();
  });

  /* A card left up past the end of the turn is the bug AFK-111 was filed for.
     The queue goes when the turn does. */
  it("clears the queue when the turn ends", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await running(cli, session);

    const call = session.askQuestions(QUESTIONS as never);
    await drain();
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);
    await session.answerQuestion("Which way?", ["left"]);
    await call;
    expect(session.grillState).not.toBeNull();

    cli.push(resultMessage());
    expect(await until(() => session.status === "idle")).toBe(true);
    expect(session.grillState).toBeNull();
    expect((await grillEvents(id)).at(-1)).toBeNull();
  });

  /* The deny path arrives wearing the extension's STOP boilerplate; the agent
     gets the declined shape instead, with the human's words unpicked from it. */
  it("hands a deny back as declined, reason unpicked from the boilerplate", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);
    await running(cli, session);

    const call = session.askQuestions(QUESTIONS as never);
    await drain();
    expect(await until(() => session.status === "awaiting_permission")).toBe(true);
    const { requestId } = (await listSessionEvents(id)).find(
      (e) => e.type === "permission_request",
    )!.payload as { requestId: string };

    await session.resolvePermission(requestId, false, "asking the wrong layer");
    const result = JSON.parse(await call);
    expect(result.declined).toBe(true);
    expect(result.message).toBe("asking the wrong layer");
  });

  /* A permission's frozen call dies inside the CLI when the turn aborts; this
     one is parked in OUR process, so an interrupt has to resolve it by hand
     or the handler never returns. The CLI discards the result either way. */
  it("an interrupt unparks the call as declined and clears the slot", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    await running(cli, session);

    const call = session.askQuestions(QUESTIONS as never);
    await drain();
    expect(await until(() => session.pendingPermission !== null)).toBe(true);

    await session.interrupt();
    const result = JSON.parse(await call);
    expect(result.declined).toBe(true);
    expect(session.pendingPermission).toBeNull();
  });

  it("a hand-ended session unparks it the same way", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    await running(cli, session);

    const call = session.askQuestions(QUESTIONS as never);
    await drain();
    expect(await until(() => session.pendingPermission !== null)).toBe(true);

    await session.endByHand();
    const result = JSON.parse(await call);
    expect(result.declined).toBe(true);
  });
});

/**
 * The resolution chain (AFK-118).
 *
 * One function decides what every session start runs on — `launch`, `resume`
 * and Activity's drain all go through it — so the four outcomes and the
 * retirement rule are asserted here rather than inferred from a session that
 * happened to spawn.
 *
 * The catalogue is the in-process memo `listModels` fills, poked directly:
 * these tests are about the chain, and a real one costs a CLI spawn.
 */
describe("which model a session runs on", () => {
  const KEYS = [
    "default_model",
    ...SESSION_JOBS.map((job) => `default_model.${job}`),
  ];
  /** The default account's memo, which is the one the chain reads (AFK-428). */
  const memos = (globalThis as unknown as {
    __harnessModelsByAccount: Map<string, { models: { value: string; resolvedModel?: string }[]; fetchedAt: number }>;
  }).__harnessModelsByAccount;

  /** A catalogue offering exactly these ids, or none at all. */
  async function catalogue(...values: string[]) {
    if (values.length === 0) memos.delete((await defaultAccount()).id);
    else memos.set((await defaultAccount()).id, { models: values.map((value) => ({ value })), fetchedAt: Date.now() });
  }

  beforeEach(async () => {
    for (const key of KEYS) await deleteSetting(key);
    await catalogue("opus", "fable", "sonnet");
  });

  afterEach(async () => {
    for (const key of KEYS) await deleteSetting(key);
    await catalogue();
  });

  it("takes the job's own value where the job has one", async () => {
    await setStoredModel(null, "opus");
    await setStoredModel("explore", "fable");
    expect(await resolveModel("explore")).toBe("fable");
  });

  it("falls through to the base where the job has none", async () => {
    await setStoredModel(null, "opus");
    await setStoredModel("explore", "fable");
    expect(await resolveModel("do")).toBe("opus");
    // No job at all — a product or client session, and what the pre-session
    // catalogue endpoint asks for. Null and absent are the same question.
    expect(await resolveModel()).toBe("opus");
    expect(await resolveModel(null)).toBe("opus");
  });

  it("falls through to nothing when neither rung is set", async () => {
    expect(await resolveModel("do")).toBeNull();
    expect(await resolveModel()).toBeNull();
  });

  it("skips a job's retired nomination and runs the base, keeping the id", async () => {
    await setStoredModel(null, "opus");
    await setStoredModel("explore", "fable");
    await catalogue("opus", "sonnet");
    expect(await resolveModel("explore")).toBe("opus");
    // Kept, not cleared: put the model back and the nomination returns with
    // no further action, which is what the Settings row promises.
    expect(await storedModel("explore")).toBe("fable");
    await catalogue("opus", "fable", "sonnet");
    expect(await resolveModel("explore")).toBe("fable");
  });

  it("skips a retired base too, and a job inheriting it gets nothing", async () => {
    await setStoredModel(null, "fable");
    await catalogue("opus", "sonnet");
    expect(await resolveModel()).toBeNull();
    expect(await resolveModel("do")).toBeNull();
    expect(await storedModel()).toBe("fable");
  });

  it("trusts stored ids when there is no catalogue at all", async () => {
    // The load-bearing half of the rule: an empty catalogue means the CLI
    // could not be asked, not that every model is gone. Retiring on it would
    // put every session on the CLI's default the moment a spawn failed.
    await setStoredModel(null, "opus");
    await setStoredModel("explore", "a-model-nobody-has-heard-of");
    await catalogue();
    expect(await resolveModel("explore")).toBe("a-model-nobody-has-heard-of");
    expect(await resolveModel()).toBe("opus");
  });

  it("clears a rung by removing its row, not by emptying it", async () => {
    await setStoredModel("explore", "fable");
    await setStoredModel("explore", null);
    expect(await storedModel("explore")).toBeNull();
    expect(await getSetting("default_model.explore")).toBeNull();
  });

  it("gives the two jobs above a todo rungs of their own (AFK-149)", async () => {
    await setStoredModel(null, "opus");
    await setStoredModel("explore", "fable");
    expect(await resolveModel("explore")).toBe("fable");
    // A codebase pass is not an exploration: unset, it runs the base
    // rather than its neighbour's value.
    expect(await resolveModel("architecture")).toBe("opus");
    await setStoredModel("architecture", "sonnet");
    expect(await resolveModel("architecture")).toBe("sonnet");
    expect(await getSetting("default_model.architecture")).toBe("sonnet");
  });

  /* AFK-336: a standing role's rung falls one step further than every other
     job's — to Fable, not to whatever the CLI happens to default to — since
     nobody should have to pick a role's model by hand before it can start. */
  it("falls a standing role through to Fable when neither rung is set", async () => {
    expect(await resolveModel("product_manager")).toBe("fable");
    expect(await resolveModel("ux_manager")).toBe("fable");
    // Its own or the base still wins over the role default, exactly as any
    // other job's chain works.
    await setStoredModel(null, "opus");
    expect(await resolveModel("tech_lead")).toBe("opus");
    await setStoredModel("ops_manager", "sonnet");
    expect(await resolveModel("ops_manager")).toBe("sonnet");
    // A job that is not a role gets nothing extra: the chain still ends at
    // the base, as it always did.
    expect(await resolveModel("do")).toBe("opus");
  });

  /* The empty-catalogue exemption applies here too — `resolveModel` runs
     synchronously on every session start, before `listModels` has
     necessarily been asked, so a role's default cannot depend on having
     been fetched already. */
  it("still lands on Fable with no catalogue to look it up in", async () => {
    await catalogue();
    // No catalogue means no entry to match, so this is the hardcoded
    // fallback id rather than the alias the fixture above used — still
    // Fable, just spelled the way `resolveModel` has to when it cannot ask.
    expect(await resolveModel("product_manager")).toBe("claude-fable-5-1");
  });
});

/**
 * The chain by scope (AFK-982): the narrowest level wins — the product's job,
 * then its base, then its client's job and base, then All clients' job and
 * base, then a role's Fable — each dial on its own.
 */
describe("which model a session runs on, by scope", () => {
  let n = 0;
  /** The default account's memo, which is the one the chain reads (AFK-428). */
  const memos = (globalThis as unknown as {
    __harnessModelsByAccount: Map<string, { models: { value: string }[]; fetchedAt: number }>;
  }).__harnessModelsByAccount;
  const allKeys = () => [
    "default_model",
    "default_effort",
    ...SESSION_JOBS.flatMap((job) => [`default_model.${job}`, `default_effort.${job}`]),
  ];

  async function aProduct(account?: { modelMap: Record<string, string> }) {
    const client = await createClient(`Scoped ${++n} ${Math.random().toString(36).slice(2)}`);
    if (account) {
      const dir = mkdtempSync(path.join(tmpdir(), "afk-scoped-"));
      const tokenPath = path.join(dir, "secret");
      writeFileSync(tokenPath, JSON.stringify({ accessKeyId: "AKIA", secretAccessKey: "s" }));
      const paid = await createAccount(`Paid ${n}`, tokenPath, {
        provider: "bedrock",
        providerSettings: { region: "eu-west-2" },
        modelMap: account.modelMap,
      });
      await setPool({ kind: "client", id: client.id }, [{ accountId: paid.id }]);
    }
    const product = await createProduct(`scoped-${n}-${Math.random().toString(36).slice(2)}`, { clientId: client.id });
    return { client, product };
  }

  beforeEach(async () => {
    for (const key of allKeys()) await deleteSetting(key);
    memos.set((await defaultAccount()).id, {
      models: ["opus", "fable", "sonnet", "haiku"].map((value) => ({ value })),
      fetchedAt: Date.now(),
    });
  });

  afterEach(async () => {
    for (const key of allKeys()) await deleteSetting(key);
    memos.delete((await defaultAccount()).id);
  });

  it("lets a client's base beat All clients' job", async () => {
    const { client, product } = await aProduct();
    await setStoredModel("do", "opus");
    await setStoredModel(null, "sonnet", { kind: "client", id: client.id });
    expect(await resolveModel("do", { clientId: client.id })).toBe("sonnet");
    // A product inherits its client, so it is on the client's base too.
    expect(await resolveModel("do", { productId: product.id })).toBe("sonnet");
    // Another client's sessions stay on All clients'.
    const other = await aProduct();
    expect(await resolveModel("do", { productId: other.product.id })).toBe("opus");
    expect(await resolveModel("do")).toBe("opus");
  });

  it("lets a product's job beat its client's base, and its base beat its client's job", async () => {
    const { client, product } = await aProduct();
    await setStoredModel(null, "sonnet", { kind: "client", id: client.id });
    await setStoredModel("do", "haiku", { kind: "client", id: client.id });
    await setStoredModel("do", "fable", { kind: "product", id: product.id });
    expect(await resolveModel("do", { productId: product.id })).toBe("fable");
    await setStoredModel("do", null, { kind: "product", id: product.id });
    await setStoredModel(null, "opus", { kind: "product", id: product.id });
    expect(await resolveModel("do", { productId: product.id })).toBe("opus");
    // The client's own sessions are unmoved by its product.
    expect(await resolveModel("do", { clientId: client.id })).toBe("haiku");
  });

  it("keeps a role's Fable last, below every level", async () => {
    const { client, product } = await aProduct();
    expect(await resolveModel("product_manager", { productId: product.id })).toBe("fable");
    await setStoredModel(null, "sonnet", { kind: "client", id: client.id });
    expect(await resolveModel("product_manager", { productId: product.id })).toBe("sonnet");
  });

  it("resolves the effort on its own, through the same levels", async () => {
    const { client, product } = await aProduct();
    await setStoredModel("do", "opus", { kind: "product", id: product.id });
    await setStoredEffort("do", "max");
    await setStoredEffort(null, "low", { kind: "client", id: client.id });
    // The model comes from the product, the effort from the client's base,
    // which beats All clients' job.
    expect(await resolveModel("do", { productId: product.id })).toBe("opus");
    expect(await resolveEffort("do", { productId: product.id })).toBe("low");
    await setStoredEffort("do", "high", { kind: "product", id: product.id });
    expect(await resolveEffort("do", { productId: product.id })).toBe("high");
    expect(await resolveEffort("do")).toBe("max");
  });

  it("skips a client's or product's model its paid account can't run, and the next level answers", async () => {
    const { client, product } = await aProduct({ modelMap: { opus: "eu.anthropic.claude-opus" } });
    await setStoredModel(null, "sonnet");
    await setStoredModel("do", "fable", { kind: "product", id: product.id });
    await setStoredModel(null, "opus", { kind: "client", id: client.id });
    expect(await resolveModel("do", { productId: product.id })).toBe("opus");
    const rungs = await modelRungs({ productId: product.id });
    expect(rungs.jobs.do).toMatchObject({
      stored: "fable",
      resolved: "opus",
      unrunnable: true,
      from: { level: "client", name: client.name, base: true },
    });
    // Kept, not cleared: the row reports it until it is picked again or mapped.
    expect(await storedModel("do", { kind: "product", id: product.id })).toBe("fable");
  });

  it("says where each row's value and its clear come from", async () => {
    const { client, product } = await aProduct();
    await setStoredModel(null, "sonnet");
    await setStoredModel("explore", "fable", { kind: "client", id: client.id });
    const rungs = await modelRungs({ productId: product.id });
    expect(rungs.base).toMatchObject({ stored: null, resolved: "sonnet", from: { level: "all", name: "All clients", base: true } });
    expect(rungs.jobs.explore).toMatchObject({ resolved: "fable", from: { level: "client", name: client.name, base: false } });
    await setStoredModel("explore", "opus", { kind: "product", id: product.id });
    const after = await modelRungs({ productId: product.id });
    expect(after.jobs.explore).toMatchObject({
      stored: "opus",
      resolved: "opus",
      from: { level: "product", base: false },
      inherited: "fable",
      inheritedFrom: { level: "client", name: client.name },
    });
  });

  it("has Check resolve every scope a paid account serves", async () => {
    const { client, product } = await aProduct({ modelMap: { opus: "eu.opus", haiku: "eu.haiku" } });
    await setStoredModel(null, "opus", { kind: "client", id: client.id });
    await setStoredModel("do", "haiku", { kind: "product", id: product.id });
    const account = (await getAccount((await getClient(client.id))!.accountId!))!;
    const rows = await afkModels(account);
    expect(rows.find((r) => r.model === "haiku")?.usedBy).toContain(`Do on ${product.name}`);
    expect(rows.find((r) => r.model === "opus")?.usedBy).toContain(`Do on ${client.name}`);
    // A draft, which serves nobody yet, is checked against All clients' chain.
    expect((await afkModels()).find((r) => r.model === "opus")).toBeUndefined();
  });

  it("reads a session's scope off what it is on", async () => {
    const { client, product } = await aProduct();
    const todo = await createTodo(product.id, "Scoped", BY_HUMAN);
    expect(await modelScopeOf({ altitude: "todo", attachId: todo.id })).toEqual({ productId: product.id });
    expect(await modelScopeOf({ altitude: "product", attachId: product.id })).toEqual({ productId: product.id });
    expect(await modelScopeOf({ altitude: "client", attachId: client.id })).toEqual({ clientId: client.id });
  });
});

/**
 * The effort chain (AFK-116).
 *
 * The same shape as the model chain above and deliberately separate from it:
 * its own keys, its own resolution, and one place where the two meet —
 * `effortFor`, which is where a model that takes no effort is sent none. That
 * meeting point is the whole of the coupling, so it is the half asserted
 * hardest.
 */
describe("how hard a session tries", () => {
  const KEYS = [
    "default_effort",
    ...SESSION_JOBS.map((job) => `default_effort.${job}`),
  ];
  type Row = {
    value: string;
    supportsEffort?: boolean;
    supportedEffortLevels?: EffortLevel[];
  };
  /** The default account's memo, which is the one the chain reads (AFK-428). */
  const memos = (globalThis as unknown as {
    __harnessModelsByAccount: Map<string, { models: Row[]; fetchedAt: number }>;
  }).__harnessModelsByAccount;

  /** A catalogue of exactly these rows, or none at all. */
  async function catalogue(...models: Row[]) {
    if (models.length === 0) memos.delete((await defaultAccount()).id);
    else memos.set((await defaultAccount()).id, { models, fetchedAt: Date.now() });
  }

  const OPUS = {
    value: "opus",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] as EffortLevel[],
  };
  /** Haiku is the real case: the one model the catalogue offers no levels for. */
  const HAIKU = { value: "haiku" };

  beforeEach(async () => {
    for (const key of KEYS) await deleteSetting(key);
    await catalogue(OPUS, HAIKU);
  });

  afterEach(async () => {
    for (const key of KEYS) await deleteSetting(key);
    await catalogue();
  });

  it("takes the job's own level, else the base, else nothing", async () => {
    await setStoredEffort(null, "medium");
    await setStoredEffort("do", "max");
    expect(await resolveEffort("do")).toBe("max");
    expect(await resolveEffort("explore")).toBe("medium");
    // No job at all — a product or client session, and the pre-session
    // endpoint. Null and absent are the same question.
    expect(await resolveEffort()).toBe("medium");
    expect(await resolveEffort(null)).toBe("medium");
    await setStoredEffort(null, null);
    expect(await resolveEffort("explore")).toBeNull();
  });

  it("reads an unrecognised stored value as unset rather than passing it on", async () => {
    // Effort is checked against the vocabulary, not against the CLI: a row
    // this version cannot mean anything by must not reach `query()`.
    await setSetting("default_effort", "colossal");
    expect(await storedEffort()).toBeNull();
    expect(await resolveEffort("do")).toBeNull();
  });

  it("clears a rung by removing its row, not by emptying it", async () => {
    await setStoredEffort("do", "high");
    await setStoredEffort("do", null);
    expect(await storedEffort("do")).toBeNull();
    expect(await getSetting("default_effort.do")).toBeNull();
  });

  it("offers a model's own levels, and none at all for one without them", async () => {
    expect(await effortLevelsFor("opus")).toEqual(["low", "medium", "high", "xhigh", "max"]);
    // Empty is what hides the control rather than disabling it.
    expect(await effortLevelsFor("haiku")).toEqual([]);
    // A model the catalogue has never heard of is in the same position as one
    // that reports no support: nothing to offer.
    expect(await effortLevelsFor("nobody-has-heard-of-this")).toEqual([]);
  });

  it("orders the levels itself rather than trusting the catalogue's array", async () => {
    // The picker draws a track, and a track's order is not a detail to
    // inherit from whatever order a CLI happened to serialise.
    await catalogue({
      value: "opus",
      supportsEffort: true,
      supportedEffortLevels: ["max", "low", "high"],
    });
    expect(await effortLevelsFor("opus")).toEqual(["low", "high", "max"]);
  });

  it("sends nothing to a model that takes nothing, whatever is stored", async () => {
    expect(await effortFor("opus", "max")).toBe("max");
    expect(await effortFor("haiku", "max")).toBeUndefined();
    // A level the model does not offer is dropped rather than downgraded:
    // the CLI's own downgrade is the one that should happen, not ours.
    await catalogue({ value: "opus", supportsEffort: true, supportedEffortLevels: ["low", "high"] });
    expect(await effortFor("opus", "xhigh")).toBeUndefined();
    expect(await effortFor("opus", "high")).toBe("high");
    // And Auto is Auto whatever the model is.
    expect(await effortFor("opus", null)).toBeUndefined();
  });

  it("offers every level when there is no catalogue at all", async () => {
    // The same load-bearing exemption the model chain makes: an empty
    // catalogue means the CLI could not be asked, not that every model has
    // lost its levels. A stored level still runs, and the CLI downgrades one
    // its model cannot take — which costs nothing, where refusing to send it
    // costs the setting.
    await catalogue();
    expect(await effortLevelsFor("haiku")).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(await effortFor("haiku", "max")).toBe("max");
  });
});

/* ---------------------------------------------------------------------------
 * Who waits on a start (AFK-4344)
 *
 * Only a start a person typed may claim a warm pod in its cell: a new
 * exploration, or a person's message reviving a session. A platform wake, a
 * route's revive and a Do's opening line start cold. Each start's cell says
 * how its pod came up, recorded with no transcript line.
 * ------------------------------------------------------------------------- */

describe("who waits on a start (AFK-4344)", () => {
  const pat = { id: "person-pat", name: "Pat" };
  async function startWith(first: Parameters<LiveSession["start"]>[0]) {
    const cli = new ScriptedCli();
    let params: Parameters<QueryFn>[0] | null = null;
    const record = await createSession("product", "prod-1", "a test session");
    const session = new LiveSession(record.id, async () => testSpec(), {
      query: (p) => {
        params = p;
        return cli.fn(p);
      },
    });
    await session.start(first);
    expect(await until(() => params !== null)).toBe(true);
    return { id: record.id, params: params! as Parameters<QueryFn>[0] };
  }

  it("tells the cell a person waits only where a person typed what starts it", async () => {
    expect((await startWith({ text: "what's slow?", speaker: pat })).params.person).toBe(true);
    // A role's or a pass's wake, though a person's name were on it.
    expect((await startWith({ text: "your wake", wake: {} })).params.person).toBe(false);
    expect((await startWith({ text: "your wake", speaker: pat, wake: {} })).params.person).toBe(false);
    // A Do's opening line, and a route's revive, which takes no first input.
    expect((await startWith({ text: "Use the afk:do-todo skill to do AFK-1." })).params.person).toBe(false);
    expect((await startWith(undefined)).params.person).toBe(false);
  });

  it("tells the cell a person waits on a driver's start, standing for its journey's person, but never on a wake (AFK-7909)", async () => {
    expect((await startWith({ text: "A guest wants to split the bill.", driven: true })).params.person).toBe(true);
    expect((await startWith({ text: "your wake", driven: true, wake: {} })).params.person).toBe(false);
  });

  it("records how its pod came up as a cell_start event, with no transcript line", async () => {
    const { id, params } = await startWith({ text: "hello", speaker: pat });
    await params.started?.({ warm: true, pool: "warm-conversation", person: true, cell: "Dev Squad's cell" });
    const events = await listSessionEvents(id);
    expect(events.find((e) => e.type === CELL_START_EVENT)?.payload).toEqual({ warm: true, pool: "warm-conversation", person: true, cell: "Dev Squad's cell" });
    const t = new Transcript();
    for (const e of events) t.apply(e);
    expect(JSON.stringify(t.snapshot())).not.toContain("Dev Squad's cell");
  });
});
