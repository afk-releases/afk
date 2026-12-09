/**
 * A filer's forward naming whose call a question is (AFK-13476). Four of a
 * week's Inbox items were a filer's forward of a plan marked `product`, on a
 * product with no product manager on, so the forward leg had no role to
 * give them and each reached the user. A forward's `kind` names the role
 * whose call it is, and that role gets the one look.
 *
 * One of the session manager's test files, split by what each tests
 * (AFK-3334). The scripted CLI and the rest of their shared world live in
 * session-manager-testing.ts, which also says why each mock below is there.
 */
import { describe, expect, it, vi } from "vitest";
import { reached } from "@/lib/route-policy";
import { ScriptedCli, testSpec, doSeat, stub, makeSession, drain, payloads, running } from "./session-manager-testing";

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

const ORIGIN = { sessionId: "origin-1", ref: "AFK-182", label: "AFK-182" };
const LEAD = { sessionId: "lead-1", ref: "AFK-9", label: "AFK-9" };
const PLAN = {
  question: "Replay the roll on a real scheduler instead of a throwaway cluster?",
  header: "Proof venue",
  kind: "product",
  options: [{ label: "Replay it", recommended: true }, { label: "Throwaway" }],
};

/** A Do on a todo a session filed, on a product whose roles are `rolesOn`: the filer holds the batch, and each role reached answers as `LEAD`. */
async function filedDo(cli: ScriptedCli, rolesOn: Parameters<typeof doSeat>[0], forwardedKinds?: Map<string, string>) {
  const origin = vi.fn(async (_qs: unknown) => (forwardedKinds ? null : ORIGIN));
  const role = vi.fn(async (_job: unknown, _qs: unknown) => LEAD);
  const made = await makeSession(cli, {
    specFactory: async () =>
      ({
        ...testSpec(),
        route: doSeat(rolesOn),
        reach: {
          origin: stub(origin),
          role: async (job: never, qs: never) => reached((await role(job, qs))!),
          ...(forwardedKinds ? { forwardedKinds: async () => forwardedKinds } : {}),
        },
      }) as ReturnType<typeof testSpec>,
  });
  return { ...made, origin, role };
}

describe("a filer's forward that names whose call it is", () => {
  it("gives the role its kind names the one look, over the Do's own mark, and records the kind", async () => {
    const cli = new ScriptedCli();
    const { id, session, role } = await filedDo(cli, ["tech_lead", "ops_manager"]);
    await running(cli, session);
    void session.askQuestions({ questions: [PLAN], remaining_estimate: 0 } as never);
    await drain();
    expect(session.routedTo).toBe("origin-1");

    const outcome = await session.answerFromOrigin(ORIGIN, [{ question: "Proof venue", forward: true, kind: "verification", why: "a proof's venue is the tech lead's" }]);
    await drain();

    expect(role).toHaveBeenCalledWith("tech_lead", [{ ...PLAN, kind: "verification" }]);
    expect(session.routedTo).toBe("lead-1");
    expect(outcome.kindUnheard).toBeUndefined();
    expect((await payloads(id, "origin_forwarded"))[0]).toMatchObject({ questions: [PLAN.question], kinds: { [PLAN.question]: "verification" } });
    expect(await payloads(id, "questions_sent_back")).toEqual([]);
  });

  it("goes back to the Do as before, and says so, where the role it names is off", async () => {
    const cli = new ScriptedCli();
    const { id, session, role } = await filedDo(cli, ["ops_manager"]);
    await running(cli, session);
    const call = session.askQuestions({ questions: [PLAN], remaining_estimate: 0 } as never);
    await drain();

    const outcome = await session.answerFromOrigin(ORIGIN, [{ question: "Proof venue", forward: true, kind: "verification", why: "the tech lead's" }]);
    await drain();

    expect(role).not.toHaveBeenCalled();
    expect(outcome.kindUnheard).toMatchObject({ questions: [PLAN.question], why: expect.stringContaining("went on to the user") });
    expect(JSON.parse(await call).sentOn).toMatchObject([{ question: PLAN.question, by: "AFK-182" }]);
    expect(await payloads(id, "questions_sent_back")).toHaveLength(1);
  });

  it("refuses a kind on a loose end, with nothing applied", async () => {
    const cli = new ScriptedCli();
    const { session } = await filedDo(cli, ["tech_lead"]);
    await running(cli, session);
    const FINDING = { question: "Truncation?", loose_end: true, options: [{ label: "File it", recommended: true }, { label: "Leave it" }] };
    void session.askQuestions({ questions: [FINDING], remaining_estimate: 0 } as never);
    await drain();

    await expect(session.answerFromOrigin(ORIGIN, [{ question: "Truncation?", forward: true, kind: "verification", why: "x" }])).rejects.toThrow(/loose end, which names no role/);
    expect(session.routedTo).toBe("origin-1");
  });

  /* Held for the filer, or forwarded before an adoption cleared the grill:
     the Do asks again, the filer is passed by, and the role rung reads the
     kind the filer gave over the Do's own mark. */
  it("reads the kind a held forward gave when the Do asks again", async () => {
    const cli = new ScriptedCli();
    const { session, role } = await filedDo(cli, ["tech_lead"], new Map([[PLAN.question, "verification"]]));
    await running(cli, session);
    void session.askQuestions({ questions: [PLAN], remaining_estimate: 0 } as never);
    await drain();

    expect(role).toHaveBeenCalledWith("tech_lead", [{ ...PLAN, kind: "verification" }]);
    expect(session.routedTo).toBe("lead-1");
  });
});
