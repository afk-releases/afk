import { afterEach, describe, expect, it, vi } from "vitest";
import type { CellToolchain } from "./toolchains";

/**
 * What `dispatchToCell` hands a pod's runner for its boot ticket (AFK-4626):
 * no repos to clone and no lifecycle to run, for any job, so nothing slow
 * runs between the runner's hello and its CLI's start. `repos` is sent
 * empty: a runner from before makes its cwd only where the boot has one. The cell is asked
 * for the pod, the ticket read from what it was asked, and the start
 * stopped there.
 */

vi.mock("./ask", () => ({ askCell: vi.fn() }));
// A toolchain of the product's own, built, with every lifecycle command.
const built: CellToolchain = {
  image: "zot.cell.example/products/shop/toolchain@sha256:aa",
  uid: 1000,
  gid: 1000,
  path: "/usr/local/bin:/usr/bin:/bin",
  musl: false,
  spec: {
    services: [],
    lifecycle: { onCreateCommand: "make deps", postCreateCommand: "sleep 120", postStartCommand: "make serve" },
    env: { SHOP_LAYER: "remote" },
    containerEnv: { SHOP_LAYER: "container" },
    remoteEnv: { SHOP_LAYER: "remote" },
  } as never,
  serviceImages: {},
  files: null,
  sha: "abc1234",
};
vi.mock("./toolchains", async (orig) => ({
  ...(await orig<typeof import("./toolchains")>()),
  cellToolchain: vi.fn(async () => built),
  cellBuilderImage: () => null,
}));
vi.stubEnv("AFK_CELL_RUNNER_IMAGE", "zot.cell.example/afk/runner@sha256:bb");
vi.stubEnv("AFK_CELL_TOOLCHAIN", JSON.stringify({ image: "zot.cell.example/afk/toolchain@sha256:cc", uid: 1000, gid: 1000, path: "/usr/bin:/bin" }));

const { askCell } = await import("./ask");
const { dispatchToCell, released, reportSessions, SESSION_SIZES } = await import("./sessions");
const db = { ...(await import("../store/bound/cells")), ...(await import("../store/bound/clients")), ...(await import("../store/bound/products")), ...(await import("../store/bound/sessions")), ...(await import("../store/bound/todo-writes")) };
const token = await import("../account-token");
const { kiroEngineOf } = await import("./pod-boot");

const GiB = 1024 ** 3;
const account = { id: "a", name: "A", provider: "subscription", tokenPath: "/nope", providerSettings: {}, modelMap: {} } as never;

/** A product of a client its own cell serves, whose repo `app` is its toolchain's. */
async function shop() {
  const cell = await db.addCell(`boot-${Math.random().toString(36).slice(2, 8)}`, "Boot cell");
  const client = await db.createClient(`Boot client ${Math.random()}`);
  await db.updateClient(client.id, { cellId: cell.id });
  const product = await db.createProduct(`Boot shop ${Math.random()}`, { clientId: client.id });
  await db.createProductRepo(product.id, "app");
  await db.updateProductRepo(product.id, "app", { toolchain: true });
  await db.createProductRepo(product.id, "api");
  reportSessions(cell.id, { budget: { memoryBytes: 256 * GiB, reserveBytes: GiB }, server: "", sandboxes: [] });
  return { cell, product };
}

/** What its cell was asked for its pod; the start ends there. */
async function podAsked(sessionId: string, person = false, on: unknown = account): Promise<Record<string, unknown>> {
  let args: Record<string, unknown> | null = null;
  vi.mocked(askCell).mockImplementationOnce(async (_cell, task) => {
    args = (task as { args: Record<string, unknown> }).args;
    throw new Error("stopped once asked");
  });
  await expect(
    dispatchToCell({
      sessionId,
      ...(person ? { person: true } : {}),
      prompt: (async function* () {})(),
      options: { cwd: "/data/products/shop" },
      account: on as never,
      credentials: {},
      cwd: "/data/products/shop",
      memoryDir: null,
      plugin: "/opt/afk/plugin/afk",
      repoRoot: "/opt/afk",
    }),
  ).rejects.toThrow("stopped once asked");
  expect(args).not.toBeNull();
  return args!;
}

/** The boot its start's ticket carries. */
async function bootOf(sessionId: string, on: unknown = account): Promise<Record<string, unknown>> {
  const ticket = (await podAsked(sessionId, false, on)).ticket as string;
  const tickets = (globalThis as unknown as { __afkBootTickets: Map<string, { boot: Record<string, unknown> }> }).__afkBootTickets;
  return tickets.get(ticket!)!.boot;
}

afterEach(() => vi.mocked(askCell).mockReset());

describe("a cell session's boot (AFK-4626)", () => {
  it("carries no repos to clone and no lifecycle, for a conversation and for a Do, on a product with a toolchain", async () => {
    const spy = vi.spyOn(token, "accountLaunch").mockResolvedValue({ env: { CLAUDE_CODE_OAUTH_TOKEN: "t" }, settings: {} });
    try {
      const { product } = await shop();
      const exploration = await db.createSession("product", product.id, "an exploration");
      expect(exploration.job).toBe("explore");
      const todo = await db.createTodo(product.id, "a change", { creator: "human" });
      const doing = await db.createSession("todo", todo.id, "its Do", "do");
      for (const session of [exploration, doing]) {
        const boot = await bootOf(session.id);
        expect(boot.sessionId).toBe(session.id);
        // Empty, so a runner from before AFK-4626 makes its workspace and clones nothing.
        expect(boot.repos).toEqual([]);
        expect(boot).not.toHaveProperty("lifecycle");
        expect(JSON.stringify(boot)).not.toContain("sleep 120");
        // Its toolchain's devcontainer.json layers, for its runner to put beneath afk's env (AFK-5869).
        expect(boot.toolchainEnv).toEqual({ container: { SHOP_LAYER: "container" }, remote: { SHOP_LAYER: "remote" } });
        released(session.id);
      }
    } finally {
      spy.mockRestore();
    }
  });
});

describe("a codebase pass's pod (AFK-4571)", () => {
  it("is a Do's, cold on its product's toolchain, though a person waits on it; the tech lead's other wakes keep a conversation's", async () => {
    const spy = vi.spyOn(token, "accountLaunch").mockResolvedValue({ env: { CLAUDE_CODE_OAUTH_TOKEN: "t" }, settings: {} });
    try {
      const { product } = await shop();
      // As `wakeRoleNow` titles each wake, Run now's included, and before AFK-2424's rename.
      for (const title of ["Codebase pass · 11 Nov 2026", "Architecture pass · 1 Oct 2026"]) {
        const pass = await db.createSession("product", product.id, title, "tech_lead");
        const asked = await podAsked(pass.id, true);
        expect(asked).toMatchObject({ job: "tech_lead", memoryBytes: SESSION_SIZES.do.memoryBytes, warm: null });
        expect((asked.toolchain as { image: string }).image).toBe(built.image);
        released(pass.id);
      }
      for (const title of ["Tech lead · 11 Nov 2026", "Codebase pass notes"]) {
        const wake = await db.createSession("product", product.id, title, "tech_lead");
        const asked = await podAsked(wake.id);
        expect(asked).toMatchObject({ job: "tech_lead", memoryBytes: SESSION_SIZES.conversation.memoryBytes });
        released(wake.id);
      }
      // Another role's session titled as a pass is no pass of the tech lead's.
      const ops = await db.createSession("product", product.id, "Codebase pass · 11 Nov 2026", "ops_manager");
      expect(await podAsked(ops.id)).toMatchObject({ memoryBytes: SESSION_SIZES.conversation.memoryBytes });
      released(ops.id);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("a Kiro account's pod (AFK-6741)", () => {
  it("names its engine, at the account's region and price, and its CLI as kiro-cli's place, with no key, and afk-tool's file as a Claude account's boot does", async () => {
    const { product } = await shop();
    const session = await db.createSession("product", product.id, "Explore");
    const kiro = { id: "k", name: "K", provider: "kiro", tokenPath: "/nope", providerSettings: { region: "eu-central-1", creditPrice: 0.05 }, modelMap: {} };
    const boot = await bootOf(session.id, kiro);
    // Kiro is the stand-in in the suite, as on a tier: the scripted ACP agent runs in kiro-cli's place.
    expect(boot.engine).toEqual({ kind: "kiro", command: "/opt/afk/bin/kiro-scripted", region: "eu-central-1", creditPrice: 0.05 });
    expect((boot.options as Record<string, unknown>).pathToClaudeCodeExecutable).toBe("/opt/afk/bin/kiro-scripted");
    expect((boot.env as Record<string, string>).KIRO_API_KEY).toBe("afk-kiro-standin-placeholder");
    // afk-tool's file, which the runner writes and the environment names, on either engine (AFK-7502).
    const toolFile = (b: Record<string, unknown>) => {
      expect(b.afkToolFile).toMatch(/^\/afk-secrets\/runner-[0-9a-f]{8}\.afk-tool\.json$/);
      expect((b.env as Record<string, string>).AFK_TOOL_CONFIG).toBe(b.afkToolFile);
      expect(JSON.stringify(b.env)).not.toContain(String(b.token));
    };
    toolFile(boot);
    released(session.id);
    // A Claude account's boot names none.
    const spy = vi.spyOn(token, "accountLaunch").mockResolvedValue({ env: { CLAUDE_CODE_OAUTH_TOKEN: "t" }, settings: {} });
    try {
      const claude = await db.createSession("product", product.id, "Explore");
      const claudeBoot = await bootOf(claude.id);
      expect(claudeBoot.engine).toBeUndefined();
      toolFile(claudeBoot);
      released(claude.id);
    } finally {
      spy.mockRestore();
    }
  });

  it("refuses a Kiro account that names no region, which its kiro-cli is pinned to", () => {
    expect(() => kiroEngineOf({ id: "k", name: "K", provider: "kiro", tokenPath: "/nope", providerSettings: {}, modelMap: {} } as never, false)).toThrow(
      "K names no Region, which its kiro-cli is pinned to",
    );
  });
});

describe("each repo's own instructions at a pod's launch (AFK-9193)", () => {
  /** The boot a start of this session carries, given this briefing, and what its record was told it carried. */
  async function launched(sessionId: string, on: unknown) {
    const carried: unknown[] = [];
    vi.mocked(askCell).mockImplementationOnce(async () => {
      throw new Error("stopped once asked");
    });
    const before = new Set(((globalThis as unknown as { __afkBootTickets?: Map<string, unknown> }).__afkBootTickets ?? new Map()).keys());
    await expect(
      dispatchToCell({
        sessionId,
        prompt: (async function* () {})(),
        options: { cwd: "/data/products/shop", systemPrompt: { type: "preset", preset: "claude_code", append: "The briefing.", snapshot: true } },
        account: on as never,
        credentials: {},
        cwd: "/data/products/shop",
        memoryDir: null,
        plugin: "/opt/afk/plugin/afk",
        repoRoot: "/opt/afk",
        carried: (files) => void carried.push(files),
      }),
    ).rejects.toThrow("stopped once asked");
    const tickets = (globalThis as unknown as { __afkBootTickets: Map<string, { boot: Record<string, unknown> }> }).__afkBootTickets;
    const ticket = [...tickets.keys()].find((k) => !before.has(k) && tickets.get(k)!.boot.sessionId === sessionId)!;
    return { boot: tickets.get(ticket)!.boot, carried };
  }

  it("puts a repo's AGENTS.md, as its main has it, after a Claude Code session's briefing, and records the file it carried", async () => {
    const { execFileSync } = await import("node:child_process");
    const { mkdirSync, rmSync, writeFileSync } = await import("node:fs");
    const { productRepoPath } = await import("../repo-path");
    const spy = vi.spyOn(token, "accountLaunch").mockResolvedValue({ env: { CLAUDE_CODE_OAUTH_TOKEN: "t" }, settings: {} });
    const { product } = await shop();
    const app = productRepoPath(product.slug, "app");
    try {
      mkdirSync(app, { recursive: true });
      writeFileSync(`${app}/AGENTS.md`, "SHOP-RULE: run make check before you land.\n");
      const git = (...args: string[]) => execFileSync("git", ["-C", app, "-c", "user.name=t", "-c", "user.email=t@app.localhost", "-c", "commit.gpgsign=false", ...args], { cwd: app, encoding: "utf8" }).trim();
      git("init", "-q");
      git("add", "-A");
      git("commit", "-qm", "rules");
      const commit = git("rev-parse", "HEAD");
      const todo = await db.createTodo(product.id, "a change", { creator: "human" });
      const doing = await db.createSession("todo", todo.id, "its Do", "do");
      const { boot, carried } = await launched(doing.id, account);
      const append = ((boot.options as { systemPrompt: { append: string } }).systemPrompt).append;
      expect(append.startsWith("The briefing.\n\n# Each repo's own instructions\n\n")).toBe(true);
      expect(append).toContain(`The repo app gives these instructions to agents working in it, in the AGENTS.md at its root, as the repo's main has it at ${commit.slice(0, 12)}.`);
      expect(append).toContain("SHOP-RULE: run make check before you land.");
      expect((boot.options as { systemPrompt: Record<string, unknown> }).systemPrompt).toMatchObject({ type: "preset", preset: "claude_code", snapshot: true });
      expect(boot.engine).toBeUndefined();
      expect(carried).toEqual([[{ repo: "app", file: "AGENTS.md", commit, chars: 43, cut: false }]]);
      released(doing.id);
      // A Kiro session carries them as steering instead, its briefing as given.
      const kiro = { id: "k", name: "K", provider: "kiro", tokenPath: "/nope", providerSettings: { region: "eu-central-1", creditPrice: 0.05 }, modelMap: {} };
      const explore = await db.createSession("product", product.id, "Explore");
      const onKiro = await launched(explore.id, kiro);
      expect((onKiro.boot.options as { systemPrompt: { append: string } }).systemPrompt.append).toBe("The briefing.");
      expect((onKiro.boot.engine as { instructions: unknown[] }).instructions).toEqual([{ repo: "app", file: "AGENTS.md", commit, content: "SHOP-RULE: run make check before you land.\n", cut: false }]);
      released(explore.id);
    } finally {
      spy.mockRestore();
      rmSync(app, { recursive: true, force: true });
    }
  });

  it("leaves the briefing as it is where no repo of the product has any", async () => {
    const spy = vi.spyOn(token, "accountLaunch").mockResolvedValue({ env: { CLAUDE_CODE_OAUTH_TOKEN: "t" }, settings: {} });
    try {
      const { product } = await shop();
      const session = await db.createSession("product", product.id, "Explore");
      const { boot, carried } = await launched(session.id, account);
      expect((boot.options as { systemPrompt: { append: string } }).systemPrompt.append).toBe("The briefing.");
      expect(carried).toEqual([]);
      released(session.id);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("a re-asked start's silence (AFK-13385)", () => {
  afterEach(() => void vi.useRealTimers());

  it("says how far its last ask got, never its first pod's trade", async () => {
    const { LostTaskError } = await import("../dial-out/mailbox");
    const { NoWaitStood } = await import("../first-turn");
    const spy = vi.spyOn(token, "accountLaunch").mockResolvedValue({ env: { CLAUDE_CODE_OAUTH_TOKEN: "t" }, settings: {} });
    try {
      const { cell, product } = await shop();
      const session = await db.createSession("product", product.id, "Explore");
      let asked = 0;
      let answered!: () => void;
      const second = new Promise<void>((r) => (answered = r));
      // Its first pod's runner takes its boot, then the agent's restart loses the task; the second ask is answered and its runner stays silent.
      vi.mocked(askCell).mockImplementation(async (_cell, task) => {
        asked++;
        const ticket = (task as { args: { ticket: string } }).args.ticket;
        if (asked === 1) {
          const tickets = (globalThis as unknown as { __afkBootTickets: Map<string, { hold?: { handed?: () => void } }> }).__afkBootTickets;
          tickets.get(ticket)!.hold?.handed?.();
          throw new LostTaskError("lost as the agent restarted");
        }
        answered();
        return { applied: "applied" };
      });
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const failed = dispatchToCell({
        sessionId: session.id,
        prompt: (async function* () {})(),
        options: { cwd: "/data/products/shop" },
        account,
        credentials: {},
        cwd: "/data/products/shop",
        memoryDir: null,
        plugin: "/opt/afk/plugin/afk",
        repoRoot: "/opt/afk",
      }).then(
        () => new Error("it said hello"),
        (e: Error) => e,
      );
      await second;
      reportSessions(cell.id, { budget: { memoryBytes: 256 * GiB, reserveBytes: GiB }, server: "", sandboxes: [] });
      await vi.advanceTimersByTimeAsync(21 * 60_000);
      const e = await failed;
      expect(asked).toBe(2);
      expect(e).toBeInstanceOf(NoWaitStood);
      expect(e.message).toBe("its runner in Boot cell did not say hello within 20 min; no report from Boot cell listed its Sandbox");
    } finally {
      spy.mockRestore();
    }
  });
});
