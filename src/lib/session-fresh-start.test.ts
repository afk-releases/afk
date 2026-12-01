/**
 * A revive whose picked account runs another engine than its conversation
 * came from (AFK-11535): it spawns with no resume handle, hears first why it
 * starts afresh, and its transcript says so; one picked onto its own engine
 * resumes as before.
 *
 * One of the session manager's test files, split from one by what each tests
 * (AFK-3334). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { LiveSession } from "@/lib/live-session";
import { BY_PLATFORM } from "@/lib/domain/todos";
import { STARTED_AFRESH_EVENT } from "@/lib/fresh-start-words";
import { createAccount, setAccountHolder, setAccountShare } from "@/lib/store/bound/accounts";
import { createClient } from "@/lib/store/bound/clients";
import { createProduct, setTodoAccount, setTodoOwner } from "@/lib/store/bound/products";
import { createSession, getSession, listSessionEvents } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { Transcript } from "@/lib/transcript";
import { initMessage, ScriptedCli, testSpec, until } from "./session-manager-testing";

vi.mock("@/lib/push", async (real) => ({
  sessionWarrant: (await real<typeof import("@/lib/push")>()).sessionWarrant,
  notifySessionBlocked: vi.fn(),
  notifySessionWaiting: vi.fn(),
  notifyProviderStop: vi.fn(),
  notifyBudgetSpent: vi.fn(),
}));
vi.mock("./shell-env", () => ({ recentShellEnv: async () => ({ PATH: "/stub/bin" }) }));
vi.mock("./rest-verdict", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./rest-verdict")>()),
  SETTLE_MS: 20,
  classifyRest: vi.fn(async () => null),
  classifyPeerTurn: vi.fn(async () => null),
}));

/** A client's product with a Kiro seat and a Claude Code subscription, a todo pinned to one of them, and the todo's Do. */
async function doOn(engine: "kiro" | "claude") {
  const n = randomBytes(5).toString("hex");
  const client = await createClient(`Fresh starts ${n}`);
  const kiro = await createAccount(`Seat ${n}`, `/tokens/seat-${n}`, {
    provider: "kiro",
    providerSettings: { region: "eu-central-1" },
    modelMap: { opus: "claude-opus-5.5", default: "claude-sonnet-5.5" },
  });
  const claude = await createAccount(`Subscription ${n}`, `/tokens/sub-${n}`);
  const product = await createProduct(`fresh-starts-${n}`, { clientId: client.id });
  const todo = await createTodo(product.id, "Carry on", { creator: "human" });
  // A seat serves its holder's work (AFK-1053), so the holder owns the todo.
  const ada = { id: `person-${n}`, name: "Ada" };
  for (const account of [kiro, claude]) {
    await setAccountShare(account.id, client.id, 1);
    await setAccountHolder(account.id, ada);
  }
  await setTodoOwner(BY_PLATFORM, todo.id, ada);
  await setTodoAccount(BY_PLATFORM, todo.id, engine === "kiro" ? kiro.id : claude.id);
  const row = await createSession("todo", todo.id, "Do", "do");
  return { todo, row };
}

/** Revive the Do on `handle` with a person's message, and hand back what the CLI was spawned with and heard. */
async function revived(id: string, handle: string, nextHandle: string) {
  const cli = new ScriptedCli();
  const session = new LiveSession(id, async () => testSpec(), { query: cli.fn });
  await session.start({ text: "carry on" }, "opus", "high", handle);
  cli.push(initMessage(nextHandle));
  expect(await until(() => session.status === "running" && cli.prompts.length > 0)).toBe(true);
  await session.end();
  return { cli, events: await listSessionEvents(id) };
}

describe("a revive onto another engine (AFK-11535)", () => {
  it("never hands a Kiro conversation to Claude Code: it starts afresh and says why", async () => {
    const b = await doOn("claude");
    const kiroHandle = `sess_${randomUUID()}`;
    const fresh = randomUUID();
    const { cli, events } = await revived(b.row.id, kiroHandle, fresh);
    expect(cli.options.resume).toBeUndefined();
    // Its opening word comes first, ahead of the person's, and opens as a Do does.
    expect(cli.prompts[0]).toMatch(new RegExp(`^Use the afk:do-todo skill to do ${b.todo.ref}\\. This session's conversation ran on Kiro, and the account afk gave this revive runs Claude Code`));
    expect(cli.prompts.at(-1)).toBe("carry on");
    const afresh = events.find((e) => e.type === STARTED_AFRESH_EVENT);
    expect(afresh?.payload).toMatchObject({ handle: kiroHandle, kind: "engine", from: "kiro", to: "claude" });
    const t = new Transcript();
    for (const e of events) t.apply(e);
    const lines = t.items.flatMap((i) => (i.kind === "info" ? [i.text] : []));
    expect(lines).toContain("This conversation ran on Kiro, and the account afk gave this revive runs Claude Code · it couldn't carry over, so the session starts afresh");
    // The fresh process's init is the handle from now on.
    expect((await getSession(b.row.id))?.cliSessionId).toBe(fresh);
  });

  it("never hands a Claude Code conversation to Kiro", async () => {
    const b = await doOn("kiro");
    const claudeHandle = randomUUID();
    const { cli, events } = await revived(b.row.id, claudeHandle, `sess_${randomUUID()}`);
    expect(cli.options.resume).toBeUndefined();
    expect(cli.prompts[0]).toContain("This session's conversation ran on Claude Code, and the account afk gave this revive runs Kiro");
    expect(events.find((e) => e.type === STARTED_AFRESH_EVENT)?.payload).toMatchObject({ handle: claudeHandle, from: "claude", to: "kiro" });
  });

  it("tells a session that is no Do why, without a Do's opening", async () => {
    const n = randomBytes(5).toString("hex");
    const client = await createClient(`Fresh explorations ${n}`);
    const claude = await createAccount(`Subscription ${n}`, `/tokens/sub-${n}`);
    await setAccountShare(claude.id, client.id, 1);
    const product = await createProduct(`fresh-explorations-${n}`, { clientId: client.id });
    const row = await createSession("product", product.id, "an exploration");
    const kiroHandle = `sess_${randomUUID()}`;
    const { cli, events } = await revived(row.id, kiroHandle, randomUUID());
    expect(cli.options.resume).toBeUndefined();
    expect(cli.prompts[0]).toBe(
      "This session's conversation ran on Kiro, and the account afk gave this revive runs Claude Code, which can't load it, so you start afresh: nothing of that conversation is before you. Read again what you were working on before you carry on.",
    );
    expect(events.find((e) => e.type === STARTED_AFRESH_EVENT)?.payload).toMatchObject({ handle: kiroHandle, from: "kiro", to: "claude" });
  });

  it("resumes a conversation on an account of its own engine, as before", async () => {
    for (const engine of ["kiro", "claude"] as const) {
      const b = await doOn(engine);
      const handle = engine === "kiro" ? `sess_${randomUUID()}` : randomUUID();
      const { cli, events } = await revived(b.row.id, handle, handle);
      expect(cli.options.resume).toBe(handle);
      expect(cli.prompts).toEqual(["carry on"]);
      expect(events.some((e) => e.type === STARTED_AFRESH_EVENT)).toBe(false);
    }
  });
});
