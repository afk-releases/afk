import { describe, expect, it } from "vitest";
import { NO_CLICK_OPS } from "./walls";
import { HAND_ROUTER_RULE, OPS_HAND_MOVES, askedRoleMessage, clickOpFilingRule, handRouterRule, opsHandMoves, roleRoutedQuestionsMessage, routedQuestionsMessage } from "./preambles";
import { CLICK_OP_SIGN_INS, CLICK_OP_SIGN_INS_TAKEN } from "./domain/click-ops";
import { CLICK_OPS_ON_FACTS, DEVICE_CODE_PLATFORMS } from "./click-op-platforms";

/*
 * AFK-11239: with Click ops on, the ops manager's brief offers only the
 * sign-ins Approve takes, and the words a routed `hand` question brings the
 * ops manager and the routers read the switch as handRule does.
 */
describe("the click-op words that follow the switch (AFK-11239)", () => {
  const ON = CLICK_OPS_ON_FACTS;
  const EMPTY = { on: true, platforms: [], deviceCode: DEVICE_CODE_PLATFORMS };

  it("offers the ops manager only the sign-ins Approve takes, from the list Approve and file_ask read (AFK-11239)", () => {
    const offered = (rule: string) => CLICK_OP_SIGN_INS.filter((kind) => rule.includes(`\`${kind}\``));
    expect(offered(clickOpFilingRule(ON))).toEqual([...CLICK_OP_SIGN_INS_TAKEN]);
    expect(clickOpFilingRule(ON)).toContain("Then `sign_in`: `device_code` for a run, or `screen` for a sign-in on the driver's screen, since Approve takes no other.");
    for (const rule of [clickOpFilingRule(ON), clickOpFilingRule(EMPTY)]) {
      for (const kind of offered(rule)) expect(CLICK_OP_SIGN_INS_TAKEN).toContain(kind);
      expect(rule).not.toMatch(/need no sign-in/);
    }
  });

  it("has a `hand` question's routers and the ops manager read the switch as handRule does (AFK-11239)", () => {
    const router = handRouterRule(ON);
    expect(router).toMatch(/at No machine access and Kept for a named person their approval and sign-in on a click op, at An identity check and Physical a check or a physical act as steps in their own hand\.$/);
    expect(router).not.toMatch(/a dashboard act/);
    const ops = opsHandMoves(ON);
    expect(ops).toContain("the click op is yours to file (file_ask with `click_op`): a device-code run where the platform's command line does the act, else a click op in afk's browser, the person's part only their approval and sign-in.");
    expect(ops).toContain("File an ask as steps they follow in their own hand only at An identity check or Physical, or where the platform isn't on afk's list or refused afk's browser, naming the platform and what refused. Either way answer in `other` with its ref");
    expect(opsHandMoves({ ...ON, deviceCode: [] })).not.toMatch(/device-code run/);
    expect(ops).not.toMatch(/file the ask \(file_ask\) with the steps/);
    // Off, and on with no platform on afk's list, both read as before click ops.
    expect(HAND_ROUTER_RULE).toBe(handRouterRule());
    expect(OPS_HAND_MOVES).toBe(opsHandMoves());
    for (const facts of [NO_CLICK_OPS, EMPTY]) {
      expect(handRouterRule(facts)).toMatch(/a credential to make or grant, a dashboard act, a check, a physical act — as steps they follow in their own browser, terminal or hand\.$/);
      expect(opsHandMoves(facts)).toMatch(/file the ask \(file_ask\) with the steps they follow in their own browser, terminal or hand, and answer in `other`/);
      expect(handRouterRule(facts)).not.toMatch(/click op/);
      expect(opsHandMoves(facts)).not.toMatch(/click op/);
    }
    // Each routed message carries the switch it was routed under.
    const facts = { todo: { ref: "AFK-1", title: "t" }, questions: [{ question: "q", hand: { wall: "not_invited", why: "w", tried: "https://docs.example.test" } }] as never };
    expect(String(routedQuestionsMessage({ ...facts, clickOps: ON }))).toContain(router);
    expect(String(routedQuestionsMessage(facts))).toContain(handRouterRule(NO_CLICK_OPS));
    expect(String(roleRoutedQuestionsMessage({ ...facts, role: "ops manager", ops: true, clickOps: ON }))).toContain(ops);
    expect(String(roleRoutedQuestionsMessage({ ...facts, role: "UX manager", clickOps: ON }))).toContain(router);
    expect(String(askedRoleMessage({ ref: "AFK-1", who: "The tech lead", questions: facts.questions, role: "ops manager", ops: true, clickOps: ON }))).toContain(ops);
    expect(String(askedRoleMessage({ ref: "AFK-1", who: "The tech lead", questions: facts.questions, role: "ops manager", ops: true }))).toContain(opsHandMoves(NO_CLICK_OPS));
  });

});
