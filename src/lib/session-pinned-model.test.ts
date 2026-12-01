/**
 * A todo pinned to a Kiro account that names a Kiro model (AFK-8575): its
 * Do starts, and resumes, on that ID as it is, past the dials and the map;
 * with none named, or pinned to another engine, it runs as it did.
 *
 * One of the session manager's test files, split from one by what each tests
 * (AFK-3334). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 */
import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { LiveSession } from "@/lib/live-session";
import { BY_PLATFORM } from "@/lib/domain/todos";
import { createAccount, setAccountHolder, setAccountShare } from "@/lib/store/bound/accounts";
import { createClient } from "@/lib/store/bound/clients";
import { createProduct, setTodoAccount, setTodoAccountModel, setTodoOwner } from "@/lib/store/bound/products";
import { createSession, listSessionEvents } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { DIALS_EVENT } from "@/lib/model-dials";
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

/** A client's product, a todo on it pinned to a Kiro seat whose map runs Opus and Sonnet, and the todo's Do. */
async function pinnedDo(model: string | null) {
  const n = randomBytes(5).toString("hex");
  const client = await createClient(`Kiro pins ${n}`);
  const seat = await createAccount(`Seat ${n}`, `/tokens/seat-${n}`, {
    provider: "kiro",
    providerSettings: { region: "eu-central-1" },
    modelMap: { opus: "claude-opus-5.5", default: "claude-sonnet-5.5" },
  });
  await setAccountShare(seat.id, client.id, 1);
  const product = await createProduct(`kiro-pins-${n}`, { clientId: client.id });
  const todo = await createTodo(product.id, "Run on Auto", { creator: "human" });
  await setTodoAccount(BY_PLATFORM, todo.id, seat.id);
  if (model) expect(await setTodoAccountModel(BY_PLATFORM, todo.id, seat.id, model)).toBe(true);
  // A seat serves its holder's work (AFK-1053), so the holder owns the todo.
  const ada = { id: `person-${n}`, name: "Ada" };
  await setAccountHolder(seat.id, ada);
  await setTodoOwner(BY_PLATFORM, todo.id, ada);
  const row = await createSession("todo", todo.id, "Do", "do");
  return { seat, todo, row };
}

/** Start a Do with the dials' Opus, as Start does, and hand back what the CLI was spawned with. */
async function started(id: string, resumeFrom?: string) {
  const cli = new ScriptedCli();
  const session = new LiveSession(id, async () => testSpec(), { query: cli.fn });
  await session.start({ text: "do it" }, "opus", "high", resumeFrom);
  cli.push(initMessage("cli-pinned"));
  expect(await until(() => session.status === "running")).toBe(true);
  return { cli, session };
}

describe("a Kiro model named on a todo's pin (AFK-8575)", () => {
  it("starts the Do on that ID as it is, and resumes it there", async () => {
    const b = await pinnedDo("auto");
    const first = await started(b.row.id);
    expect(first.cli.options.model).toBe("auto");
    expect(await first.session.accountId()).toBe(b.seat.id);
    // The transcript's dials name what ran.
    expect((await listSessionEvents(b.row.id)).filter((e) => e.type === DIALS_EVENT).at(-1)?.payload).toMatchObject({ model: "auto" });
    await first.session.end();
    const revived = await started(b.row.id, "cli-pinned");
    expect(revived.cli.options.model).toBe("auto");
    expect(revived.cli.options.resume).toBe("cli-pinned");
    await revived.session.end();
  });

  it("runs the dials' model through the map where the pin names none", async () => {
    const b = await pinnedDo(null);
    const { cli, session } = await started(b.row.id);
    expect(cli.options.model).toBe("claude-opus-5.5");
    await session.end();
  });
});
