/**
 * AFK-11406. A click op's driver whose turn ends with its run still live, as
 * one whose engine failed without a word would, takes no messages, so
 * nothing would move it: its browser stayed signed in as the approver and
 * its run read as under way until a person pressed Stop. afk signs it out
 * and ends it `DRIVER_IDLE_MS` after that turn, its run lost with why, and
 * the finish hold leaves a live run to that end. A driver mid-turn, or whose
 * run has ended, is never ended so.
 *
 * One of the session manager's test files: the scripted CLI and the rest of
 * their shared world live in session-manager-testing.ts, which also says why
 * each mock below is there.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { LiveSession } from "@/lib/live-session";
import { isLiveStatus } from "@/lib/domain/sessions";
import { BY_HUMAN } from "@/lib/domain/todos";
import type { StoredClickOp } from "@/lib/domain/click-ops";
import { setClickOps } from "@/lib/click-ops-switch";
import { STAND_IN_ACCOUNT_SELECTOR } from "@/lib/click-op-platforms";
import type { PageCdp } from "@/lib/screens";
import { approvalPlatform } from "@/lib/click-op-approval.fixture";
import { approveClickOp, createProduct, getTodo } from "@/lib/store/bound/products";
import { appendSessionEvent, createSession, getSession } from "@/lib/store/bound/sessions";
import { createTodo, fileHold } from "@/lib/store/bound/todo-writes";
import { getClickOpRun, setClickOpRunSession, startClickOpRun, updateClickOpRun } from "@/lib/store/bound/click-op-runs";
import { classifyRest, SETTLE_MS as REST_SETTLE_MS } from "./rest-verdict";
import { FINISH_HOLD_MS } from "./rest-holds";
import { DRIVER_IDLE_END, DRIVER_IDLE_MS, DRIVER_IDLE_WHY } from "./driver-idle";
import { initMessage, payloads, resultMessage, ScriptedCli, testSpec, until } from "./session-manager-testing";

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

/** The driver's browser, as afk's code meets it over CDP: where it is, and who is signed in. */
const browser = { url: "about:blank", account: null as string | null, held: false };
vi.mock("./screens", async (real) => ({
  ...(await real<typeof import("./screens")>()),
  pageCdp: async (): Promise<PageCdp> => ({
    page: { id: "page-1", url: browser.url, title: "" },
    on: () => () => {},
    call: async <T,>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
      if (method === "Page.navigate") browser.url = String(params.url);
      const e = String(params.expression ?? "");
      if (e === "document.readyState") return { result: { value: "complete" } } as T;
      if (e.includes(STAND_IN_ACCOUNT_SELECTOR)) return { result: { value: browser.url.endsWith("/stand-in/account") ? browser.account : null } } as T;
      if (e.includes("/stand-in/sign-out")) {
        const there = browser.url.endsWith("/stand-in/sign-out");
        if (there) browser.account = null;
        return { result: { value: there } } as T;
      }
      return {} as T;
    },
    close: () => {},
  }),
  hasControl: () => browser.held,
}));

const ORIGIN = "https://do-copy-fixture.example.test";
beforeAll(async () => {
  vi.stubEnv("AFK_TIER", "1");
  vi.stubEnv("AFK_URL", ORIGIN);
  await setClickOps(true);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await setClickOps(false);
});
afterEach(() => {
  vi.useRealTimers();
  vi.mocked(classifyRest).mockReset();
  vi.mocked(classifyRest).mockResolvedValue(null);
  browser.held = false;
});

/** A turn that said nothing, its engine's call failed. */
const ENGINE_ERROR = { type: "result", subtype: "error_during_execution", is_error: true, session_id: "cli-1" } as unknown as SDKMessage;

const STAND_IN: StoredClickOp = {
  effect: "Nightly builds are on for fixture-admin.",
  reach: "fixture-admin's settings",
  undo: "Turn nightly builds off again",
  platform: "Stand-in",
  account: "fixture-admin",
  hosts: [],
  signIn: { kind: "screen" },
  keeps: [],
  uses: [],
  approvers: "production",
  approved: null,
};

let n = 0;
const jo = { id: "p-jo", name: "Jo Park" };

/** An approved click op's driver session, its run signed in as the approved account and doing. */
async function aDriver() {
  const product = await createProduct(`Driver idle ${++n}`);
  const work = await createTodo(product.id, "Use nightly builds", BY_HUMAN);
  const { hold } = await fileHold({
    productId: product.id,
    hold: "ask",
    title: "Turn nightly builds on",
    body: "",
    action: null,
    check: null,
    working: { wall: "not_invited", platform: "Stand-in", why: "only its settings page does it", tried: "https://docs.example.test/api" },
    steps: [{ text: "Open **Settings** and tick **Nightly builds**." }],
    clickOp: STAND_IN,
    filedBy: BY_HUMAN,
    forTodos: [work.id],
  });
  await approveClickOp(hold.id, hold.clickOp!.hash, { at: "2026-11-26T09:20:00.000Z", by: jo, ...(await approvalPlatform(hold)) });
  const todo = (await getTodo(hold.id))!;
  const run = (await startClickOpRun(todo.id, jo))!;
  const row = await createSession("product", product.id, `Click op driver · ${todo.ref}`, "click_op");
  await setClickOpRunSession(run.id, row.id);
  await updateClickOpRun(run.id, { state: "doing", accountFound: "fixture-admin" }, ["starting"]);
  browser.url = `${ORIGIN}/stand-in/account`;
  browser.account = "fixture-admin";
  return { run, id: row.id };
}

/** Step the fake clock a little at a time until `check` holds: the sign-out waits on timers of its own. */
async function stepUntil(check: () => boolean | Promise<boolean>): Promise<boolean> {
  for (let i = 0; i < 200; i++) {
    if (await check()) return true;
    await vi.advanceTimersByTimeAsync(100);
  }
  return await check();
}

/** The driver's session on `id`, its first turn begun and running. */
async function running(id: string) {
  const cli = new ScriptedCli();
  const session = new LiveSession(id, async () => testSpec(), { query: cli.fn });
  await session.start({ text: "Do the click op." });
  cli.push(initMessage("cli-1"));
  expect(await until(() => session.status === "running")).toBe(true);
  return { cli, session };
}

describe("a click op driver idle with its run live (AFK-11406)", () => {
  it("is signed out and ended after its grace once a turn ends with no words, its run lost saying why", async () => {
    const { run, id } = await aDriver();
    const { cli, session } = await running(id);
    vi.useFakeTimers();
    cli.push(ENGINE_ERROR);
    await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
    expect(session.status).toBe("idle");

    await vi.advanceTimersByTimeAsync(DRIVER_IDLE_MS - 1_000);
    expect(cli.promptStreamEnded).toBe(false);
    expect(await payloads(id, "session_ended")).toEqual([]);
    expect((await getClickOpRun(run.id))!.state).toBe("doing");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await stepUntil(() => cli.promptStreamEnded)).toBe(true);
    expect(await payloads(id, "session_ended")).toEqual([DRIVER_IDLE_END]);
    expect(await getClickOpRun(run.id)).toMatchObject({ state: "lost", why: DRIVER_IDLE_WHY, signedOut: true });
    expect(browser.account).toBeNull();
    cli.close();
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    expect(await until(async () => !isLiveStatus((await getSession(id))!.status))).toBe(true);
  });

  it("is signed out before the finish hold would end a finished one, which leaves a live run to it", async () => {
    const { run, id } = await aDriver();
    vi.mocked(classifyRest).mockResolvedValue({ state: "finished", line: "pressed Save" });
    const { cli } = await running(id);
    cli.push({ type: "assistant", session_id: "cli-1", message: { role: "assistant", content: [{ type: "text", text: "Saved the setting." }] } } as unknown as SDKMessage);
    vi.useFakeTimers();
    cli.push(resultMessage());
    await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
    await vi.advanceTimersByTimeAsync(DRIVER_IDLE_MS);
    expect(await stepUntil(async () => (await payloads(id, "session_ended")).length > 0)).toBe(true);
    expect(await payloads(id, "session_ended")).toEqual([DRIVER_IDLE_END]);
    expect((await getClickOpRun(run.id))!).toMatchObject({ state: "lost", signedOut: true });
    await vi.advanceTimersByTimeAsync(FINISH_HOLD_MS);
    expect(await payloads(id, "session_ended")).toEqual([DRIVER_IDLE_END]);
  });

  it("is kept while a person holds its screen, and ended once they let go", async () => {
    const { run, id } = await aDriver();
    const { cli } = await running(id);
    browser.held = true;
    vi.useFakeTimers();
    cli.push(ENGINE_ERROR);
    await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
    await vi.advanceTimersByTimeAsync(2 * DRIVER_IDLE_MS + 1_000);
    expect(await payloads(id, "session_ended")).toEqual([]);
    expect((await getClickOpRun(run.id))!.state).toBe("doing");
    browser.held = false;
    await vi.advanceTimersByTimeAsync(DRIVER_IDLE_MS);
    expect(await stepUntil(async () => (await payloads(id, "session_ended")).length > 0)).toBe(true);
    expect(await payloads(id, "session_ended")).toEqual([DRIVER_IDLE_END]);
  });

  it("never ends one mid-turn, nor one whose run has ended", async () => {
    const { run, id } = await aDriver();
    const { cli, session } = await running(id);
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(3 * DRIVER_IDLE_MS);
    expect(session.status).toBe("running");
    expect(await payloads(id, "session_ended")).toEqual([]);
    await updateClickOpRun(run.id, { state: "done", ended: true }, ["doing"]);
    cli.push(ENGINE_ERROR);
    await vi.advanceTimersByTimeAsync(REST_SETTLE_MS + 5);
    await vi.advanceTimersByTimeAsync(2 * DRIVER_IDLE_MS);
    expect(await payloads(id, "session_ended")).toEqual([]);
    expect(browser.account).toBe("fixture-admin");
  });

  it("is ended a grace after a server adopts it idle with its run live", async () => {
    const { run, id } = await aDriver();
    await appendSessionEvent(id, "status", { status: "running" });
    await appendSessionEvent(id, "sdk", ENGINE_ERROR);
    await appendSessionEvent(id, "status", { status: "idle" });
    const next = new ScriptedCli();
    let q: Record<string, unknown> | null = null;
    const link = new Proxy({} as Record<string, unknown>, {
      get(_, key) {
        if (key === "bind" || key === "close") return () => {};
        if (key === "forward") return (prompt: unknown) => void (q = next.fn({ prompt, options: {} } as never) as unknown as Record<string, unknown>);
        const value = q?.[key as string];
        return typeof value === "function" ? value.bind(q) : value;
      },
    });
    vi.useFakeTimers();
    const adopted = new LiveSession(id, async () => testSpec(), { query: next.fn });
    await adopted.adopt(link as never, false);
    expect(adopted.status).toBe("idle");
    await vi.advanceTimersByTimeAsync(DRIVER_IDLE_MS - 1_000);
    expect(await payloads(id, "session_ended")).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await stepUntil(async () => (await payloads(id, "session_ended")).length > 0)).toBe(true);
    expect(await payloads(id, "session_ended")).toEqual([DRIVER_IDLE_END]);
    expect((await getClickOpRun(run.id))!).toMatchObject({ state: "lost", signedOut: true });
  });
});
