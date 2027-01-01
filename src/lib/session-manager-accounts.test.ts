/**
 * Waiting, API outages, and the Claude account a session runs on.
 *
 * One of the session manager's test files, split from one by what each tests
 * (AFK-3334). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 */
import { BY_PLATFORM } from "./domain/todos";
import { recordLimitReading } from "@/lib/store/bound/limit-readings";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { LiveSession } from "@/lib/live-session";
import { liveSessions } from "@/lib/live-sessions";
import { sessionAccounts } from "@/lib/session-accounts";
import { sessionManager } from "@/lib/session-manager";
import { scriptedOnlyOffHub } from "@/lib/session-runner";
import { NEEDS_A_CELL } from "@/lib/domain/sessions";
import { roleWakes } from "@/lib/role-wakes";
import { devServerAccountHold } from "@/lib/account-holds";
import { platformText } from "./platform-text";
import { sessionRevives } from "@/lib/session-revives";
import { CredentialUnreadable } from "@/lib/account-token";
import { readPools } from "@/lib/pool-read";
import { untoldDoMessagesFor } from "@/lib/store/bound/do-messages";
import { setTodoOnActivity, setTodoRest, getTodo } from "@/lib/store/bound/products";
import { setSessionCliId } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { createAccount, clearTokenRefused, markTokenRefused, clearCredentialUnreadable, markCredentialUnreadable, defaultAccount, getAccount, markProviderStop } from "@/lib/store/bound/accounts";
import { createClient } from "@/lib/store/bound/clients";
import { setPool } from "@/lib/store/bound/pools";
import { createProduct, setProductRole } from "@/lib/store/bound/products";
import { createSession, getSession, setSessionSpawnAccount, sessionSpawnAccount } from "@/lib/store/bound/sessions";
import { deleteSetting, setSetting } from "@/lib/store/bound/settings";
import { listSpend } from "@/lib/store/bound/spend";
import { notifySessionBlocked } from "@/lib/push";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { classifyRest, classifyPeerTurn } from "./rest-verdict";
import { notifySessionWaiting, notifyProviderStop } from "@/lib/push";
import {
  restCalls,
  waitingCalls,
  initMessage,
  resultMessage,
  apiErrorTurn,
  ScriptedCli,
  testSpec,
  makeSession,
  until,
  eventTypes,
  payloads,
  bashDenials,
} from "./session-manager-testing";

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
// Whether a session's account holds its start (AFK-4513), set by the test that drives one.
const accountHold = vi.hoisted(() => ({ why: null as string | null }));
vi.mock("./account-holds", async (real) => {
  const holder = await real<typeof import("./account-holds")>();
  return {
    ...holder,
    sessionAccountHold: async (...args: Parameters<typeof holder.sessionAccountHold>) =>
      accountHold.why ?? (await holder.sessionAccountHold(...args)),
  };
});
vi.mock("./rest-verdict", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./rest-verdict")>()),
  SETTLE_MS: 20,
  classifyRest: vi.fn(async () => null),
  classifyPeerTurn: vi.fn(async () => null),
}));


/**
 * The other way a session comes to rest on a human (TODO-146). A permission
 * prompt was the only thing that ever buzzed, but the turn that simply ends
 * stops just as hard — and that is where a session lands when it asks its
 * question in prose instead of through `AskUserQuestion`, which roughly one
 * grilling in ten still does.
 */
describe("waiting on a human", () => {
  beforeEach(() => vi.mocked(notifySessionWaiting).mockClear());

  it("buzzes when a turn ends", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli);

    await session.start({ text: "do the thing" });
    cli.push(initMessage("cli-1"));
    cli.push(resultMessage());
    expect(await until(() => session.status === "idle")).toBe(true);

    expect(waitingCalls().map((c) => c[0])).toEqual([id]);
  });

  it("stays quiet for a session that is finishing, which is ending not waiting", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);

    await session.start({ text: "do the thing" });
    cli.push(initMessage("cli-1"));
    expect(await until(() => session.status === "running")).toBe(true);

    session.endAfterTurn();
    cli.push(resultMessage());
    expect(await until(() => cli.promptStreamEnded)).toBe(true);

    expect(waitingCalls()).toHaveLength(0);
  });

  /* The grace period exists so that answering at your desk costs you nothing,
     and the predicate is what makes it work: it is re-asked when the timer
     fires, not when the buzz was scheduled. */
  it("withdraws the buzz once you reply, and while you are watching", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);

    await session.start({ text: "do the thing" });
    cli.push(initMessage("cli-1"));
    cli.push(resultMessage());
    expect(await until(() => session.status === "idle")).toBe(true);

    // A turn the user did not start never buzzes: what it needs of them is
    // an Inbox item, which pushes as one (AFK-686).
    // Each withholding names why, which the push record keeps (AFK-456).
    expect(await waitingCalls()[0][1]()).toBe("not_your_turn");

    await session.sendUserMessage("and then?");
    session.markUserPresent();
    cli.push(resultMessage());
    expect(await until(() => session.status === "idle" && waitingCalls().length > 1)).toBe(true);
    const stillWarranted = waitingCalls().at(-1)![1];
    expect(await stillWarranted()).toBeNull();

    const drop = session.addViewer();
    expect(await stillWarranted()).toBe("viewer");
    drop();
    expect(await stillWarranted()).toBeNull();

    await session.sendUserMessage("carry on");
    expect(session.status).toBe("running");
    expect(await stillWarranted()).toBe("moved_on");
  });
});

/**
 * Waiting out an outage rather than handing the session back (AFK-96).
 *
 * The defect these are written against: a turn that died to a 500 or a 529
 * reached `result` like any other, so the session parked on `idle`, buzzed a
 * phone, and sat there — having asked nothing and having nothing to say. The
 * only thing that moved it was a human typing "Please continue".
 *
 * Fake timers, because the wait is a real minute and the suite's whole budget
 * is five seconds. `shouldAdvanceTime` keeps the clock running underneath, so
 * `until`'s polling still works and only the retry has to be jumped by hand.
 */
describe("retrying through an API outage", () => {
  beforeEach(() => {
    vi.mocked(notifySessionWaiting).mockClear();
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });
  afterEach(() => vi.useRealTimers());

  /** A session mid-turn, with its init already in. */
  async function working(cli: ScriptedCli) {
    const made = await makeSession(cli);
    await made.session.start({ text: "do the thing" });
    cli.push(initMessage("cli-1"));
    expect(await until(() => made.session.status === "running")).toBe(true);
    return made;
  }

  it("parks on retrying instead of idling, and does not buzz", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await working(cli);

    for (const m of apiErrorTurn("overloaded", 529)) cli.push(m);
    expect(await until(() => session.status === "retrying")).toBe(true);

    // Persisted, so a browser that joins mid-outage sees it too.
    expect((await getSession(id))!.status).toBe("retrying");
    // The line the transcript will render, with the HTTP status the result
    // carried and the attempt out of the whole budget.
    expect(await payloads(id, "retry_scheduled")).toEqual([
      { kind: "overloaded", status: 529, attempt: 1, maxAttempts: 240, delayMs: 60_000 },
    ]);
    // Nothing needs you, so nothing reaches your pocket.
    expect(waitingCalls()).toHaveLength(0);
  });

  /* The whole point: the platform types what you would have typed. And it
     types it *itself* — no `user_input` event, because that event means the
     human spoke and every consumer downstream reads it that way. */
  it("sends Please continue when the wait is up, without claiming you did", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await working(cli);

    for (const m of apiErrorTurn("server_error", 500)) cli.push(m);
    expect(await until(() => session.status === "retrying")).toBe(true);
    expect(cli.prompts).toEqual(["do the thing"]);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(await until(() => cli.prompts.length === 2)).toBe(true);
    expect(cli.prompts[1]).toBe("Please continue");
    expect(session.status).toBe("running");

    // One user_input for the human's opening line, and no second one.
    expect((await eventTypes(id)).filter((t) => t === "user_input")).toHaveLength(1);
  });

  /* Recovery. The budget is a *consecutive* count, so a session that comes
     back gets the whole four hours again next time Claude.ai falls over —
     otherwise a long-lived session would exhaust it across unrelated blips. */
  it("starts the count again once a turn succeeds", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await working(cli);

    for (const m of apiErrorTurn("overloaded", 529)) cli.push(m);
    expect(await until(() => session.status === "retrying")).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);

    // It comes back.
    cli.push(resultMessage());
    expect(await until(() => session.status === "idle")).toBe(true);

    // And falls over again: attempt 1, not attempt 2.
    await session.sendUserMessage("next thing");
    for (const m of apiErrorTurn("overloaded", 529)) cli.push(m);
    expect(await until(() => session.status === "retrying")).toBe(true);
    expect((await payloads(id, "retry_scheduled")).map((p) => p.attempt)).toEqual([1, 1]);
  });

  /** An ordinary assistant message, on the main thread or from a subagent. */
  function said(text: string, parentToolUseId: string | null = null): SDKMessage {
    return {
      type: "assistant",
      session_id: "cli-1",
      parent_tool_use_id: parentToolUseId,
      message: { role: "assistant", content: [{ type: "text", text }] },
    } as unknown as SDKMessage;
  }

  /* AFK-483. A Mac that sleeps mid-response gets the synthetic error message,
     and the CLI can then carry on and end the turn on an ordinary success, an
     hour later. That turn is a rest like any other: judged, and never
     nudged with a "Please continue" it does not need. */
  it("treats a turn the CLI recovered from as an ordinary rest", async () => {
    vi.mocked(classifyRest).mockClear();
    const cli = new ScriptedCli();
    const { id, session } = await working(cli);

    const [sleep] = apiErrorTurn("server_error", null);
    cli.push(sleep);
    cli.push(said("Back. The deploy is running; I'll wait on it."));
    cli.push(resultMessage());
    expect(await until(() => session.status === "idle")).toBe(true);

    expect(await payloads(id, "retry_scheduled")).toEqual([]);
    expect((await payloads(id, "status")).map((p) => p.status)).not.toContain("retrying");
    expect(await until(() => restCalls().length === 1)).toBe(true);
  });

  /* A subagent streams its own assistant messages through the same loop, and
     its words are not the turn's: one landing after the main thread's
     synthetic error must not hide the outage. */
  it("still retries when a subagent speaks after the main thread failed", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await working(cli);

    const [failed, result] = apiErrorTurn("overloaded", 529);
    cli.push(failed);
    cli.push(said("subagent chatter", "toolu_1"));
    cli.push(result);
    expect(await until(() => session.status === "retrying")).toBe(true);
    expect((await payloads(id, "retry_scheduled")).map((p) => p.kind)).toEqual(["overloaded"]);
  });

  /* The absences in `RETRYABLE_API_ERRORS` are load-bearing: a card that has
     been declined is still declined in four hours, so the stall has to reach
     you now rather than after the platform has hidden it all afternoon. */
  it("idles and buzzes for a failure that will not fix itself", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await working(cli);

    for (const m of apiErrorTurn("billing_error", 400)) cli.push(m);
    expect(await until(() => session.status === "idle")).toBe(true);

    expect(await payloads(id, "retry_scheduled")).toEqual([]);
    expect(waitingCalls().map((c) => c[0])).toEqual([id]);
  });

  /* AFK-12823: a 400 the CLI labels `unknown`, the kind a dropped connection
     gets, was retried every minute for four hours against the same refusal. */
  it("rests at once on a request the provider refused, saying so in its words", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await working(cli);

    for (const m of apiErrorTurn("unknown", 400, "API Error: 400 invalid base64 image data")) cli.push(m);
    expect(await until(() => session.status === "idle")).toBe(true);

    expect(await payloads(id, "retry_scheduled")).toEqual([]);
    expect((await payloads(id, "error")).map((p) => p.message)).toEqual([
      expect.stringMatching(/refused this conversation with a 400: invalid base64 image data\. Sending it again meets the same refusal unless what it refused has changed/),
    ]);
  });

  /* You are doing by hand exactly what the timer was going to do, so it has
     nothing to add — and a nudge arriving forty seconds into your instruction
     is noise. Typing also re-opens the session: `retrying` is not `busy`, so
     the composer never needed a stop pressed first. */
  it("lets your own message take over, dropping the pending nudge", async () => {
    const cli = new ScriptedCli();
    const { session } = await working(cli);

    for (const m of apiErrorTurn("overloaded", 529)) cli.push(m);
    expect(await until(() => session.status === "retrying")).toBe(true);

    await session.sendUserMessage("do something else instead");
    expect(session.status).toBe("running");
    expect(await until(() => cli.prompts.length === 2)).toBe(true);

    // Well past when the nudge would have fired.
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(cli.prompts).toEqual(["do the thing", "do something else instead"]);
  });

  it("drops the pending nudge when a human ends the session", async () => {
    const cli = new ScriptedCli();
    const { session } = await working(cli);

    for (const m of apiErrorTurn("overloaded", 529)) cli.push(m);
    expect(await until(() => session.status === "retrying")).toBe(true);

    await session.endByHand();
    expect(session.status).toBe("ended");

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(cli.prompts).toEqual(["do the thing"]);
  });

  /* A session that asked to finish is not kept alive for four hours chasing a
     sign-off nobody is waiting for: its todo is already closed, and it would
     read as in flight for the whole outage. `retrying` needs the same
     immediate close `idle` has, or `endAfterTurn` waits for a result that is
     never coming. */
  it("finishes a session that asked to, rather than retrying for it", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await working(cli);

    session.endAfterTurn();
    for (const m of apiErrorTurn("overloaded", 529)) cli.push(m);

    expect(await until(() => cli.promptStreamEnded)).toBe(true);
    expect(await payloads(id, "retry_scheduled")).toEqual([]);
    expect(waitingCalls()).toHaveLength(0);
  });

  /* Asked while already parked on a retry — the other door into the same
     failure, and the one where the timer has to be cancelled as well. */
  it("finishes immediately when it is asked mid-retry", async () => {
    const cli = new ScriptedCli();
    const { session } = await working(cli);

    for (const m of apiErrorTurn("overloaded", 529)) cli.push(m);
    expect(await until(() => session.status === "retrying")).toBe(true);

    session.endAfterTurn();
    expect(await until(() => cli.promptStreamEnded)).toBe(true);

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(cli.prompts).toEqual(["do the thing"]);
  });

  /**
   * The budget running out. Four hours of failures, then the session does
   * exactly what it did before AFK-96 existed — idle, and buzz.
   *
   * Driven by 241 results rather than by 241 minutes: the cap counts failed
   * turns, and the minute between them is asserted once above. The give-up
   * message is an `error` row rather than another italic line, because this
   * is the one part of the mechanism a human has to see.
   */
  it("gives up after four hours and hands the session back", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await working(cli);

    for (let i = 0; i <= 240; i++) {
      for (const m of apiErrorTurn("overloaded", 529)) cli.push(m);
    }
    expect(await until(() => session.status === "idle", 5000)).toBe(true);

    const scheduled = await payloads(id, "retry_scheduled");
    expect(scheduled).toHaveLength(240);
    expect(scheduled.at(-1)!.attempt).toBe(240);

    const errors = (await payloads(id, "error")).map((p) => String(p.message));
    expect(errors).toEqual([
      "Claude.ai has been failing for 4h (240 attempts). Retrying stopped — send a message to pick it up.",
    ]);
    expect(waitingCalls().map((c) => c[0])).toEqual([id]);
  });
});

/* AFK-428. A refused token is a fact about an account, not about one
   session: every client on the account stops together. So the account is
   stamped once, and the Inbox lists it with its push (AFK-1983), and the
   next turn that succeeds clears it. */
describe("a model account whose token is refused", () => {
  beforeEach(async () => {
    await clearTokenRefused((await defaultAccount()).id);
  });

  async function working(cli: ScriptedCli) {
    const made = await makeSession(cli);
    await made.session.start({ text: "do the thing" });
    cli.push(initMessage("cli-1"));
    expect(await until(() => made.session.status === "running")).toBe(true);
    return made;
  }

  it("stamps the account once, and says so in each session", async () => {
    const first = new ScriptedCli();
    const a = await working(first);
    for (const m of apiErrorTurn("authentication_failed", 401)) first.push(m);
    expect(await until(() => a.session.status === "idle")).toBe(true);

    expect((await getAccount((await defaultAccount()).id))!.tokenRefusedAt).not.toBeNull();
    expect((await payloads(a.id, "error")).map((p) => p.message)).toEqual([
      expect.stringMatching(/^Claude refused Default's token/),
    ]);
    const stampedAt = (await getAccount((await defaultAccount()).id))!.tokenRefusedAt;

    // A second session on the same one-account pool is held rather than
    // spawned onto the refused token (AFK-2754), saying why once, and the
    // stamp keeps its time, so the Inbox line keeps its place.
    const second = new ScriptedCli();
    const b = await makeSession(second);
    await b.session.start({ text: "do the thing" });
    expect(await until(() => b.session.status === "error")).toBe(true);
    expect(second.options).toBeUndefined();
    expect((await payloads(b.id, "error")).map((p) => p.message)).toEqual([expect.stringMatching(/Claude refused Default's token/)]);
    expect((await getAccount((await defaultAccount()).id))!.tokenRefusedAt).toBe(stampedAt);
  });

  it("clears the stamp when a later turn on the account succeeds", async () => {
    const cli = new ScriptedCli();
    const { session } = await working(cli);
    for (const m of apiErrorTurn("authentication_failed", 401)) cli.push(m);
    expect(await until(() => session.status === "idle")).toBe(true);
    expect((await getAccount((await defaultAccount()).id))!.tokenRefusedAt).not.toBeNull();

    await session.sendUserMessage("try again");
    cli.push(resultMessage());
    expect(await until(async () => (await getAccount((await defaultAccount()).id))!.tokenRefusedAt === null)).toBe(true);
  });

  /* AFK-1983: a turn that ran read the credential, so an unreadable stamp lifts too. */
  it("clears an unreadable stamp when a turn on the account runs", async () => {
    const id = (await defaultAccount()).id;
    const cli = new ScriptedCli();
    const { session } = await working(cli);
    await markCredentialUnreadable(id, "Default's Claude token file /x is empty.");
    await session.sendUserMessage("go on");
    cli.push(resultMessage());
    expect(await until(async () => (await getAccount(id))!.credentialUnreadable === null)).toBe(true);
  });

  /* AFK-1888: a cell's gateway answering the model call itself never sent
     the key, so the account isn't stamped and nobody is told to replace it. */
  it("stamps nothing when the cell's gateway refused the call itself, naming the cell", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await working(cli);
    const said = "Failed to authenticate. API Error: 403 afk: this client has no Claude account through the gateway";
    for (const m of apiErrorTurn("authentication_failed", 403, said)) cli.push(m);
    expect(await until(() => session.status === "idle")).toBe(true);

    expect((await getAccount((await defaultAccount()).id))!.tokenRefusedAt).toBeNull();
    expect(await payloads(id, "error")).toEqual([
      { message: expect.stringMatching(/^The gateway in \S.* refused this model call itself: it holds no Claude route for this client, so Default's token was never sent to Claude\./) },
    ]);
    expect(session.status).toBe("idle");
  });

  /* AFK-4197: the gateway refusing the session's own token refuses every
     call its pod makes, so the session parks as the turn ends, saying so,
     rather than wait on a message the same token would fail. */
  // `makeSession`'s is a product's session, not a Do's: a role's or a conversation's (AFK-4552 on 3 Nov), so this holds for any job.
  it("ends the session and takes its process at once when its cell gateway refuses its own token", async () => {
    const cli = new ScriptedCli();
    const { id } = await working(cli);
    const said = "Failed to authenticate. API Error: 401 afk: this session has no valid gateway token";
    for (const m of apiErrorTurn("authentication_failed", 401, said)) cli.push(m);
    expect(await until(() => cli.promptStreamEnded)).toBe(true);

    expect((await getAccount((await defaultAccount()).id))!.tokenRefusedAt).toBeNull();
    expect(await payloads(id, "error")).toEqual([
      { message: expect.stringMatching(/refused this model call itself \("this session has no valid gateway token"\).*afk parks the session now/) },
    ]);
    expect(await payloads(id, "session_ended")).toEqual([{ by: "afk", parked: "refused" }]);
    // Its CLI's input is closed, which ends the process, and nothing is retried in it.
    expect(cli.promptStreamEnded).toBe(true);
    expect(await payloads(id, "retry_scheduled")).toEqual([]);
  });

  it("leaves the session idle on any other answer the gateway gives itself", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await working(cli);
    const said = "Failed to authenticate. API Error: 403 afk: this client has no Claude account through the gateway";
    for (const m of apiErrorTurn("authentication_failed", 403, said)) cli.push(m);
    expect(await until(() => session.status === "idle")).toBe(true);
    expect(await payloads(id, "session_ended")).toEqual([]);
    expect(cli.promptStreamEnded).toBe(false);
  });

  /* AFK-483: a refusal the CLI got past inside the turn is not a refused
     token, and a turn that ended well clears any stamp as any success does. */
  it("stamps nothing for a refusal the turn recovered from", async () => {
    const cli = new ScriptedCli();
    const { id, session } = await working(cli);
    await markTokenRefused((await defaultAccount()).id);

    const [refused] = apiErrorTurn("authentication_failed", 401);
    cli.push(refused);
    cli.push({
      type: "assistant",
      session_id: "cli-1",
      parent_tool_use_id: null,
      message: { role: "assistant", content: [{ type: "text", text: "Done." }] },
    } as unknown as SDKMessage);
    cli.push(resultMessage());
    expect(await until(() => session.status === "idle")).toBe(true);

    expect(await payloads(id, "error")).toEqual([]);
    expect((await getAccount((await defaultAccount()).id))!.tokenRefusedAt).toBeNull();
  });

  /* The spawn itself failing — an account whose token file is gone — must
     not leave the session reading `starting` with nothing said. `start` is
     never awaited, so this is the only place the reason can land. */
  it("fails the session, saying why, when the spawn cannot be made", async () => {
    const record = await createSession("product", "prod-1", "a test session");
    const session = new LiveSession(record.id, async () => testSpec(), {
      query: () => {
        throw new Error("Acme's Claude token could not be read from /x (ENOENT).");
      },
    });
    await session.start({ text: "do the thing" });
    expect(session.status).toBe("error");
    expect((await payloads(record.id, "error")).map((p) => p.message)).toEqual([
      expect.stringContaining("Acme's Claude token could not be read"),
    ]);
  });

  /* AFK-1983. An account's own credential that can't be read fails every
     start on it, so the start stamps the account, once, and the sweep holds
     its work. Any other spawn failure stamps nothing. */
  it("stamps the account when the spawn fails on its unreadable credential, and only then", async () => {
    const account = await defaultAccount();
    await clearCredentialUnreadable(account.id);
    const failing = async (error: Error) => {
      const record = await createSession("product", "prod-1", "a test session");
      const session = new LiveSession(record.id, async () => testSpec(), {
        query: () => {
          throw error;
        },
      });
      await session.start({ text: "do the thing" });
      expect(session.status).toBe("error");
    };
    await failing(new Error("the login shell timed out"));
    expect((await getAccount(account.id))!.credentialUnreadable).toBeNull();

    await failing(new CredentialUnreadable(account.id, "Default's Claude token file /x is empty. Paste one into Settings › Model accounts."));
    const stamp = (await getAccount(account.id))!.credentialUnreadable;
    expect(stamp).toEqual({ at: expect.any(String), why: expect.stringContaining("is empty") });

    // A second start meeting it keeps the first stamp.
    await failing(new CredentialUnreadable(account.id, "Default's Claude token could not be read from /x (ENOENT)."));
    expect((await getAccount(account.id))!.credentialUnreadable).toEqual(stamp);
    await clearCredentialUnreadable(account.id);
  });
});

describe("a session on an account that names its provider", () => {
  async function onAccount(
    provider: "anthropic" | "bedrock" | "foundry",
    shape: { modelMap?: Record<string, string> } = {},
  ) {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-provider-"));
    const tokenPath = path.join(dir, "secret");
    writeFileSync(
      tokenPath,
      JSON.stringify(provider === "bedrock" ? { accessKeyId: "AKIA", secretAccessKey: "s" } : { apiKey: "sk-ant-api03-test" }),
    );
    const name = `Northwind ${provider} ${Math.random().toString(36).slice(2)}`;
    const account = await createAccount(name, tokenPath, {
      provider,
      providerSettings:
        provider === "bedrock" ? { region: "eu-west-2" } : provider === "foundry" ? { resource: "northwind-claude" } : {},
      modelMap: shape.modelMap ?? {},
    });
    const client = await createClient(`Northwind ${Math.random().toString(36).slice(2)}`);
    await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    const product = await createProduct(`northwind-shop ${Math.random().toString(36).slice(2)}`, { clientId: client.id });
    return { account, client, product };
  }

  it("fails at init, naming the account, when an API key's session reports another apiKeySource", async () => {
    const { account, product } = await onAccount("anthropic");
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli, { attachId: product.id });
    await session.start({ text: "do the thing" });
    cli.push({ ...initMessage("cli-1"), apiKeySource: "none", permissionMode: "bypassPermissions" } as SDKMessage);
    expect(await until(() => session.status === "error")).toBe(true);
    expect((await payloads(id, "error")).map((p) => p.message)).toEqual([
      expect.stringContaining(`${account.name}'s session didn't sign in with its API key`),
    ]);
    expect(await session.startOutcome).toMatchObject({ up: false });
  });

  it("fails the start, spawning nothing, where the session's scope can't be read (AFK-13269)", async () => {
    const { product } = await onAccount("anthropic");
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli, { attachId: product.id });
    const scopeOf = await import("./scope-of");
    const real = scopeOf.scopeOfSession;
    const failing = vi.spyOn(scopeOf, "scopeOfSession").mockImplementation(async (sid: string) => {
      if (sid === id) throw new Error("the store went away");
      return await real(sid);
    });
    try {
      await session.start({ text: "do the thing" });
      expect(await session.startOutcome).toMatchObject({ up: false, why: expect.stringMatching(/scope couldn't be read.*the store went away/) });
      expect(session.status).toBe("error");
      expect(await sessionSpawnAccount(id)).toBeNull();
    } finally {
      failing.mockRestore();
    }
  });

  it("runs on an API key that signed in through its helper", async () => {
    const { product } = await onAccount("anthropic");
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli, { attachId: product.id });
    await session.start({ text: "do the thing" });
    cli.push({ ...initMessage("cli-1"), apiKeySource: "apiKeyHelper", permissionMode: "bypassPermissions" } as SDKMessage);
    expect(await until(() => session.status === "running")).toBe(true);
    expect(await payloads(id, "error")).toEqual([]);
  });

  /* AFK-1010: every session spawns in full bypass, which any model runs in. */
  it("off a hub, spawns in full bypass with no deny list", async () => {
    const cli = new ScriptedCli();
    const { session } = await makeSession(cli);
    await session.start({ text: "go" });
    expect(cli.options).toMatchObject({ permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true });
    expect(await bashDenials(cli, "rm -rf .")).toEqual([]);
  });

  it("fails at init, naming the account, when the CLI started in another mode than full bypass, and raises no card", async () => {
    const { account, product } = await onAccount("bedrock", {
      modelMap: { "claude-sonnet-4-6": "eu.anthropic.claude-sonnet-4-6" },
    });
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli, { attachId: product.id });
    await session.start({ text: "do the thing" });
    cli.push({ ...initMessage("cli-1"), apiKeySource: "none", permissionMode: "default", model: "eu.anthropic.claude-sonnet-4-6" } as SDKMessage);
    expect(await until(() => session.status === "error")).toBe(true);
    const [said] = (await payloads(id, "error")).map((p) => p.message);
    expect(said).toContain(`${account.name}'s session started in default, not the full bypass`);
    expect(await payloads(id, "permission_request")).toEqual([]);
  });

  /* AFK-1008: on a hub every session runs in a cell, behind afk's deny list. */
  it("on a hub, spawns in full bypass with afk's deny list, and starts on a model without auto mode", async () => {
    const { product } = await onAccount("bedrock", {
      modelMap: { "claude-sonnet-4-6": "eu.anthropic.claude-sonnet-4-6" },
    });
    vi.stubEnv("AFK_HUB", "1");
    try {
      const cli = new ScriptedCli();
      const { id, session } = await makeSession(cli, { attachId: product.id });
      await session.start({ text: "do the thing" });
      expect(cli.options).toMatchObject({ permissionMode: "bypassPermissions", allowDangerouslySkipPermissions: true });
      expect(await bashDenials(cli, "rm -rf .")).toEqual([expect.stringMatching(/^afk's deny list refused this/)]);
      // Its own name is on its CLI's command line, so a pkill of it is refused too (AFK-15351).
      const name = String(cli.options.extraArgs?.name);
      expect(name).toMatch(/\w/);
      expect(await bashDenials(cli, `pkill -f '${name}'`)).toEqual([expect.stringMatching(/also matches its CLI/)]);
      cli.push({ ...initMessage("cli-1"), apiKeySource: "none", permissionMode: "bypassPermissions", model: "eu.anthropic.claude-sonnet-4-6" } as SDKMessage);
      expect(await until(() => session.status === "running")).toBe(true);
      expect(await payloads(id, "error")).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("on a hub, fails at init when the CLI started in another mode than full bypass", async () => {
    const { account, product } = await onAccount("bedrock", {
      modelMap: { "claude-sonnet-4-6": "eu.anthropic.claude-sonnet-4-6" },
    });
    vi.stubEnv("AFK_HUB", "1");
    try {
      const cli = new ScriptedCli();
      const { id, session } = await makeSession(cli, { attachId: product.id });
      await session.start({ text: "do the thing" });
      cli.push({ ...initMessage("cli-1"), apiKeySource: "none", permissionMode: "auto", model: "eu.anthropic.claude-sonnet-4-6" } as SDKMessage);
      expect(await until(() => session.status === "error")).toBe(true);
      const [said] = (await payloads(id, "error")).map((p) => p.message);
      expect(said).toContain(`${account.name}'s session started in auto, not the full bypass`);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("fails at spawn, naming the account and the model, when the account doesn't map the session's model", async () => {
    const { account, product } = await onAccount("bedrock", { modelMap: {} });
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli, { attachId: product.id });
    await session.start({ text: "do the thing" }, "claude-opus-5-5");
    expect(await until(() => session.status === "error")).toBe(true);
    expect((await payloads(id, "error")).map((p) => p.message)).toEqual([
      expect.stringContaining(`${account.name} (Amazon Bedrock) doesn't map claude-opus-5-5`),
    ]);
  });

  it("stamps a Bedrock account refused on cloud_credential_error, and says Bedrock refused its key", async () => {
    const { account, product } = await onAccount("bedrock", {
      modelMap: { "claude-opus-5-5": "eu.anthropic.claude-opus-5-5" },
    });
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli, { attachId: product.id });
    await session.start({ text: "do the thing" });
    cli.push({ ...initMessage("cli-1"), permissionMode: "bypassPermissions" } as SDKMessage);
    expect(await until(() => session.status === "running")).toBe(true);
    for (const m of apiErrorTurn("cloud_credential_error", 403)) cli.push(m);
    expect(await until(() => session.status === "idle")).toBe(true);
    expect((await getAccount(account.id))!.tokenRefusedAt).not.toBeNull();
    expect((await payloads(id, "error")).map((p) => p.message)).toEqual([
      expect.stringMatching(new RegExp(`^Bedrock refused ${account.name}'s key`)),
    ]);
  });

  /* AFK-841: `apiKeySource` reads `none` on a cloud provider, so a turn's own
     report of where it ran is what's checked. */
  const ranOn = (provider: string): SDKMessage =>
    ({
      ...resultMessage(),
      modelUsage: { "claude-haiku-5-5": { costUSD: 0.001, provider, costBasis: "list" } },
    }) as unknown as SDKMessage;

  it("stops a Foundry session whose first turn ran somewhere else, naming the account", async () => {
    const { account, product } = await onAccount("foundry", { modelMap: { "claude-haiku-5-5": "claude-haiku-5-5" } });
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli, { attachId: product.id });
    await session.start({ text: "do the thing" });
    cli.push({ ...initMessage("cli-1"), apiKeySource: "none", permissionMode: "bypassPermissions" } as SDKMessage);
    expect(await until(() => session.status === "running")).toBe(true);
    cli.push(ranOn("firstParty"));
    expect(await until(() => session.status === "error")).toBe(true);
    expect((await payloads(id, "error")).map((p) => p.message)).toEqual([
      expect.stringContaining(`${account.name}'s session ran on firstParty rather than Microsoft Foundry`),
    ]);
  });

  /* AFK-840: a paid provider has no usage window, so its 429 is throttling
     and is retried as overloaded is; one that names a quota is the
     account's signal, stamped once and never retried (AFK-841's probe). */
  describe("a 429 on a paid account", () => {
    async function apiKeySession() {
      const made = await onAccount("anthropic");
      const cli = new ScriptedCli();
      const { id, session } = await makeSession(cli, { attachId: made.product.id });
      await session.start({ text: "do the thing" });
      cli.push({ ...initMessage("cli-1"), apiKeySource: "apiKeyHelper", permissionMode: "bypassPermissions" } as SDKMessage);
      expect(await until(() => session.status === "running")).toBe(true);
      return { ...made, cli, id, session };
    }
    const quotaTurn = (): SDKMessage[] => {
      const [assistant, result] = apiErrorTurn("rate_limit", 429);
      const text =
        'API Error: 429 {"error":{"code":429,"message":"Quota exceeded for aiplatform.googleapis.com/global_online_prediction_requests_per_base_model with base model: anthropic-claude-opus-5-5.","status":"RESOURCE_EXHAUSTED"}}';
      return [
        { ...(assistant as object), message: { role: "assistant", content: [{ type: "text", text }] } } as unknown as SDKMessage,
        result,
      ];
    };

    it("retries a throttled 429 rather than parking", async () => {
      const { cli, id, session } = await apiKeySession();
      for (const m of apiErrorTurn("rate_limit", 429)) cli.push(m);
      expect(await until(() => session.status === "retrying")).toBe(true);
      expect((await payloads(id, "retry_scheduled")).map((p) => p.kind)).toEqual(["rate_limit"]);
      await session.end();
    });

    it("stamps the account once on a 429 that names a quota, pushes once, and doesn't retry", async () => {
      vi.mocked(notifyProviderStop).mockClear();
      const a = await apiKeySession();
      for (const m of quotaTurn()) a.cli.push(m);
      expect(await until(() => a.session.status === "idle")).toBe(true);
      expect(await payloads(a.id, "retry_scheduled")).toEqual([]);
      const stamped = (await getAccount(a.account.id))!.providerStop;
      expect(stamped?.reason).toMatch(/^Quota exceeded for aiplatform/);
      expect((await payloads(a.id, "error")).map((p) => p.message)).toEqual([
        expect.stringContaining(`Anthropic refused ${a.account.name} on money: Quota exceeded`),
      ]);

      // A second session on its one-account pool is held while the stop
      // stands (AFK-2754): nothing spawns on it, so nothing pushes again.
      const cli = new ScriptedCli();
      const b = await makeSession(cli, { attachId: a.product.id });
      await b.session.start({ text: "again" });
      expect(await until(() => b.session.status === "error")).toBe(true);
      expect((await payloads(b.id, "account_held")).map((p) => p.why)).toEqual([expect.stringContaining("every model account in its pool is held")]);
      expect(cli.options).toBeUndefined();
      expect(vi.mocked(notifyProviderStop).mock.calls.map((c) => [c[0].id, c[1].kind])).toEqual([[a.account.id, "quota"]]);

      // A turn that succeeds on the live session lifts it.
      await a.session.sendUserMessage("try again");
      a.cli.push(resultMessage());
      expect(await until(async () => (await getAccount(a.account.id))!.providerStop === null)).toBe(true);
    });

    // AFK-11829: a stop whose named time has passed lets work start again, and the next refusal stamps it over and pushes once.
    it("starts on an account whose money stop lapsed at its named time, and stamps the next month's refusal once", async () => {
      vi.mocked(notifyProviderStop).mockClear();
      const made = await onAccount("anthropic");
      await markProviderStop(made.account.id, "You have reached your specified workspace API usage limits. You will regain access on 2026-01-01 at 00:00 UTC.");
      const cli = new ScriptedCli();
      const { session } = await makeSession(cli, { attachId: made.product.id });
      await session.start({ text: "do the thing" });
      cli.push({ ...initMessage("cli-1"), apiKeySource: "apiKeyHelper", permissionMode: "bypassPermissions" } as SDKMessage);
      expect(await until(() => session.status === "running")).toBe(true);
      const text = "API Error: 400 You have reached your specified workspace API usage limits. You will regain access on 2099-02-01 at 00:00 UTC.";
      for (const m of apiErrorTurn("unknown", 400, text)) cli.push(m);
      expect(await until(async () => (await getAccount(made.account.id))!.providerStop?.reason.includes("2099-02-01") === true)).toBe(true);
      expect(vi.mocked(notifyProviderStop).mock.calls.map((c) => [c[0].id, c[1].kind])).toEqual([[made.account.id, "spend_limit"]]);
      await session.end();
    });
  });

  /* AFK-937's note on AFK-840: a Bedrock regional profile of a 4.5-or-later
     model costs 10% over the CLI's list price; `global.` and other providers
     are at list. */
  it("books a Bedrock account's eu. 5.x turns at 1.10× the CLI's dollars", async () => {
    const { product } = await onAccount("bedrock", {
      modelMap: { "claude-opus-5-5": "eu.anthropic.claude-opus-5-5", "claude-fable-5-1": "global.anthropic.claude-fable-5-1" },
    });
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli, { attachId: product.id });
    await session.start({ text: "do the thing" });
    cli.push({ ...initMessage("cli-1"), permissionMode: "bypassPermissions" } as SDKMessage);
    expect(await until(() => session.status === "running")).toBe(true);
    cli.push({
      ...resultMessage(),
      total_cost_usd: 3,
      modelUsage: {
        "eu.anthropic.claude-opus-5-5": { costUSD: 2, provider: "bedrock", costBasis: "list" },
        "global.anthropic.claude-fable-5-1": { costUSD: 1, provider: "bedrock", costBasis: "list" },
      },
    } as unknown as SDKMessage);
    expect(await until(async () => (await listSpend({ sessionId: id })).length === 1)).toBe(true);
    const [row] = await listSpend({ sessionId: id });
    expect(row.costUsd).toBeCloseTo(3.2, 10);
    expect(row.guessedUsd).toBe(0);
  });

  /* AFK-1133: a client moved to another account keeps its live session on
     the old one (AFK-427), and a restart's adoption must not move it. */
  describe("through an adoption, after its client moved to another account", () => {
    /** A restarted server's link to the runner, whose CLI is `next`. */
    function runnerOf(next: ScriptedCli) {
      let q: Record<string, unknown> | null = null;
      return new Proxy({} as Record<string, unknown>, {
        get(_, key) {
          if (key === "bind") return () => {};
          if (key === "close") return () => {};
          if (key === "forward") {
            return (prompt: unknown) => {
              q = next.fn({ prompt, options: {} } as never) as unknown as Record<string, unknown>;
            };
          }
          const value = q?.[key as string];
          return typeof value === "function" ? value.bind(q) : value;
        },
      });
    }
    const paidTurn = (provider: string, cum: number): SDKMessage =>
      ({ ...ranOn(provider), total_cost_usd: cum }) as unknown as SDKMessage;

    async function movedMidSession() {
      const spawned = await onAccount("foundry", { modelMap: { "claude-haiku-5-5": "claude-haiku-5-5" } });
      const cli = new ScriptedCli();
      const { id, session } = await makeSession(cli, { attachId: spawned.product.id });
      await session.start({ text: "do the thing" });
      cli.push({ ...initMessage("cli-1"), apiKeySource: "none", permissionMode: "bypassPermissions" } as SDKMessage);
      expect(await until(() => session.status === "running")).toBe(true);
      // Switched back to the default, the subscription, while it ran.
      await setPool({ kind: "client", id: spawned.client.id }, null);
      return { ...spawned, id, session };
    }

    it("keeps the spawn's account: the guard passes and its turns are charged to it", async () => {
      const { account, id, session } = await movedMidSession();
      const next = new ScriptedCli();
      const adopted = new LiveSession(id, async () => testSpec(), { query: next.fn });
      await adopted.adopt(runnerOf(next) as never, true);
      expect(await until(() => next.options !== undefined)).toBe(true);
      next.push(paidTurn("foundry", 0.02));
      expect(await until(() => adopted.status === "idle")).toBe(true);
      expect(await payloads(id, "error")).toEqual([]);
      expect(await until(async () => (await listSpend({ sessionId: id })).length === 1)).toBe(true);
      expect((await listSpend({ sessionId: id })).map((r) => r.accountId)).toEqual([account.id]);
    });

    /* AFK-2754: a live session's account is its spawn's, and no pick moves it while it lives. */
    it("never takes a healthy live session when its pool's order changes, on a Mac or under a hub's kept slot", async () => {
      const { client, account, id, session } = await movedMidSession();
      const sooner = await createAccount(`Sooner ${Math.random()}`, `/tokens/sooner-${Math.random()}`);
      await recordLimitReading({ accountId: sooner.id, window: "seven_day", resetsAt: new Date(Date.now() + 3_600_000).toISOString(), utilization: 0.1 });
      await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }, { accountId: sooner.id }]);
      expect(await sessionAccounts.moveOffOldPicks(await readPools())).toEqual([]);
      const was = process.env.AFK_HUB;
      process.env.AFK_HUB = "1";
      const key = `${client.id.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 12)}-claude`;
      await setSetting("gateway_credentials", JSON.stringify({ [key]: { client: client.id, remoteKey: "k", property: "value", account: account.id, provider: "foundry" } }));
      try {
        expect(await sessionAccounts.moveOffOldPicks(await readPools())).toEqual([]);
      } finally {
        if (was === undefined) delete process.env.AFK_HUB;
        else process.env.AFK_HUB = was;
        await deleteSetting("gateway_credentials");
      }
      expect(session.runningAccountId).toBe(account.id);
      expect(await sessionSpawnAccount(id)).toBe(account.id);
      expect(session.status).not.toBe("ended");
    });

    it("resolves afresh where no account answers the stored id", async () => {
      const { id } = await movedMidSession();
      await setSessionSpawnAccount(id, "no-such-account");
      const next = new ScriptedCli();
      const adopted = new LiveSession(id, async () => testSpec(), { query: next.fn });
      await adopted.adopt(runnerOf(next) as never, true);
      expect(await until(() => next.options !== undefined)).toBe(true);
    });

    it("revives on its pool's pick now", async () => {
      const { id, session } = await movedMidSession();
      session.end();
      const cli = new ScriptedCli();
      const revived = new LiveSession(id, async () => testSpec(), { query: cli.fn });
      await revived.start({ text: "again" });
      expect(await sessionSpawnAccount(id)).toBe((await defaultAccount()).id);
    });
  });

  it("keeps a Foundry session whose turn ran on Foundry", async () => {
    const { product } = await onAccount("foundry", { modelMap: { "claude-haiku-5-5": "claude-haiku-5-5" } });
    const cli = new ScriptedCli();
    const { id, session } = await makeSession(cli, { attachId: product.id });
    await session.start({ text: "do the thing" });
    cli.push({ ...initMessage("cli-1"), apiKeySource: "none", permissionMode: "bypassPermissions" } as SDKMessage);
    expect(await until(() => session.status === "running")).toBe(true);
    cli.push(ranOn("foundry"));
    expect(await until(() => session.status === "idle")).toBe(true);
    expect(await payloads(id, "error")).toEqual([]);
  });
});

/**
 * AFK-4513. A person's message to a Do whose account doesn't serve its owner
 * revives it into a start that rests it on its todo and never spawns: the
 * transcript showed the words said while the input queue holding them was
 * dropped, and the rest's revive said only its own message.
 */
describe("a person's words to a Do its account holds", () => {
  const realFactory = sessionManager.liveSession;
  let spawned: ScriptedCli[] = [];
  beforeEach(() => {
    spawned = [];
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      spawned.push(cli);
      return new LiveSession(id, async () => testSpec(), {
        query: (params) => {
          const q = cli.fn(params);
          cli.push(initMessage(`cli-${id}`));
          return q;
        },
      });
    };
  });
  afterEach(() => {
    sessionManager.liveSession = realFactory;
    accountHold.why = null;
  });

  const HELD = "Laurence Hartgill's subscription serves only Laurence Hartgill";
  const ADA = { id: "person-ada", name: "Ada Lovelace" };

  /** A Do resting on Activity, its conversation recorded, its CLI gone. */
  async function aRestingDo() {
    const product = await createProduct(`Held words ${Math.random().toString(36).slice(2)}`);
    const todo = await createTodo(product.id, "Mend the gate", BY_HUMAN);
    await setTodoOnActivity(BY_PLATFORM, todo.id, true);
    const row = await createSession("todo", todo.id, "Do", "do");
    await setSessionCliId(row.id, `cli-${row.id}`);
    await setTodoRest(BY_PLATFORM, todo.id, { at: "2026-11-03T09:00:00.000Z", why: "the release proof", for: "proving" });
    return { todo, row };
  }

  it("saves them at the held start, and the rest's revive tells them once", async () => {
    const { todo, row } = await aRestingDo();
    accountHold.why = HELD;
    const held = await sessionRevives.resume(row.id, { text: "Is the gate mended yet?", speaker: ADA });
    expect(await until(() => held.status === "ended")).toBe(true);
    expect(spawned[0]?.prompts ?? []).toEqual([]);
    // Said on the transcript, held on the todo, and saved for the revive.
    expect((await payloads(row.id, "user_input")).map((p) => p.text)).toEqual(["Is the gate mended yet?"]);
    expect((await payloads(row.id, "account_held")).map((p) => p.why)).toEqual([HELD]);
    expect((await getTodo(todo.id))!.restWhy).toBe(HELD);
    expect((await untoldDoMessagesFor(todo.id)).map((m) => m.sender)).toEqual(["Ada Lovelace"]);

    accountHold.why = null;
    expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
    expect(await until(() => spawned.length === 2 && spawned[1].prompts.length > 0)).toBe(true);
    const prompts = spawned[1].prompts;
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('"Ada Lovelace" sent this session a message');
    expect(prompts[0]).toContain(JSON.stringify("Is the gate mended yet?"));
    expect(prompts[0]).toContain(JSON.stringify(HELD));
    expect(await untoldDoMessagesFor(todo.id)).toEqual([]);
    expect((await payloads(row.id, "held_words_told")).map((p) => p.from)).toEqual(["Ada Lovelace"]);
    await liveSessions.get(row.id)?.endByHand();
  });

  it("keeps what an earlier held start saved where a second message is held too, and tells both in order", async () => {
    const { todo, row } = await aRestingDo();
    accountHold.why = HELD;
    const first = await sessionRevives.resume(row.id, { text: "First words", speaker: ADA });
    expect(await until(() => first.status === "ended")).toBe(true);
    // The second message hears the first's saved words before its own, and is held as well.
    const second = await sessionRevives.resume(row.id, { text: "Second words", speaker: ADA });
    expect(await until(() => second.status === "ended")).toBe(true);
    expect(await until(async () => (await untoldDoMessagesFor(todo.id)).length === 2)).toBe(true);

    accountHold.why = null;
    expect(await sessionRevives.reviveRest(todo.id)).toBeNull();
    const cli = await (async () => {
      expect(await until(() => spawned.length === 3 && spawned[2].prompts.length >= 2)).toBe(true);
      return spawned[2];
    })();
    expect(cli.prompts).toHaveLength(2);
    expect(cli.prompts[0]).toContain(JSON.stringify("First words"));
    expect(cli.prompts[1]).toContain(JSON.stringify("Second words"));
    await liveSessions.get(row.id)?.endByHand();
  });
});

/**
 * AFK-2282. Off a hub only the dev server's scripted runner starts a
 * session: a Start, a revive or a role wake on an account that calls a
 * model fails at its spawn, saying a session needs a cell, and nothing
 * spawns. A scripted account still starts.
 */
describe("a session off a hub, on the dev server's scripted runner", () => {
  const realFactory = sessionManager.liveSession;
  let spawned: { cli: ScriptedCli; session: LiveSession }[];

  beforeEach(() => {
    spawned = [];
    sessionManager.liveSession = (id) => {
      const cli = new ScriptedCli();
      const session = new LiveSession(id, async () => testSpec(), { query: scriptedOnlyOffHub(cli.fn) });
      spawned.push({ cli, session });
      return session;
    };
  });

  afterEach(() => {
    sessionManager.liveSession = realFactory;
  });

  async function productOn(provider: "anthropic" | "scripted") {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-offhub-"));
    const tokenPath = path.join(dir, "secret");
    writeFileSync(tokenPath, JSON.stringify({ apiKey: "sk-ant-api03-test" }));
    const tag = Math.random().toString(36).slice(2);
    const account = await createAccount(`Off-hub ${provider} ${tag}`, tokenPath, { provider });
    const client = await createClient(`Off-hub client ${tag}`);
    await setPool({ kind: "client", id: client.id }, [{ accountId: account.id }]);
    return await createProduct(`off-hub-shop ${tag}`, { clientId: client.id });
  }

  it("fails a Start on an account that calls a model, saying a session needs a cell", async () => {
    const product = await productOn("anthropic");
    const cli = new ScriptedCli();
    const record = await createSession("product", product.id, "a test session");
    const session = new LiveSession(record.id, async () => testSpec(), { query: scriptedOnlyOffHub(cli.fn) });
    await session.start({ text: "do the thing" });
    expect(session.status).toBe("error");
    expect((await payloads(record.id, "error")).map((p) => p.message)).toEqual([expect.stringContaining(NEEDS_A_CELL)]);
    expect(cli.options).toBeUndefined();
  });

  it("fails a revive the same way", async () => {
    const product = await productOn("anthropic");
    const record = await createSession("product", product.id, "a session from before");
    await setSessionCliId(record.id, "cli-before");
    const revived = await sessionRevives.resume(record.id, { text: "carry on" });
    expect(await until(() => revived.status === "error")).toBe(true);
    expect((await payloads(record.id, "error")).map((p) => p.message)).toEqual([expect.stringContaining(NEEDS_A_CELL)]);
    expect(spawned.map((s) => s.cli.options)).toEqual([undefined]);
  });

  it("fails a role wake the same way", async () => {
    const product = await productOn("anthropic");
    await setProductRole(product.id, "tech_lead", true);
    const woken = await roleWakes.wakeRole({ altitude: "product", id: product.id }, "tech_lead", {
      label: "Codebase pass",
      task: platformText("Run a codebase pass."),
      attended: false,
    });
    expect(woken.ok).toBe(true);
    expect(await until(() => spawned.length === 1 && spawned[0].session.status === "error")).toBe(true);
    expect((await payloads(spawned[0].session.id, "error")).map((p) => p.message)).toEqual([expect.stringContaining(NEEDS_A_CELL)]);
    expect(spawned[0].cli.options).toBeUndefined();
  });

  it("still starts a session on a scripted account", async () => {
    const product = await productOn("scripted");
    const cli = new ScriptedCli();
    const record = await createSession("product", product.id, "a scripted session");
    const session = new LiveSession(record.id, async () => testSpec(), { query: scriptedOnlyOffHub(cli.fn) });
    await session.start({ text: "do the thing" });
    expect(cli.options).toBeDefined();
    cli.push({ ...initMessage("cli-1"), apiKeySource: "none", permissionMode: "bypassPermissions" } as SDKMessage);
    expect(await until(() => session.status === "running")).toBe(true);
    expect(await payloads(record.id, "error")).toEqual([]);
  });

  it("holds the ready sweep's Do where its pool picks an account that calls a model, and never on a hub", async () => {
    const real = await productOn("anthropic");
    expect(await devServerAccountHold({ productId: real.id })).toMatch(/^a session needs a cell, and Off-hub anthropic .* calls a model$/);
    expect(await devServerAccountHold({ productId: (await productOn("scripted")).id })).toBeNull();
    vi.stubEnv("AFK_HUB", "1");
    try {
      expect(await devServerAccountHold({ productId: real.id })).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("leaves a hub to its cells: the refusal is the dev server's alone", async () => {
    const product = await productOn("anthropic");
    vi.stubEnv("AFK_HUB", "1");
    try {
      const cli = new ScriptedCli();
      const record = await createSession("product", product.id, "a hub session");
      const session = new LiveSession(record.id, async () => testSpec(), { query: scriptedOnlyOffHub(cli.fn) });
      await session.start({ text: "do the thing" });
      expect(cli.options).toBeDefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
