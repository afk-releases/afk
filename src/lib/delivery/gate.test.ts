import { describe, expect, it } from "vitest";
import type { ChangeItem, Delivery, EvidenceItem, ToolCall } from "../domain/declared-tools";
import type { ChainGate, DeliveryChain } from "../domain/delivery-chains";
import type { DeliveryTarget } from "../domain/releases";
import { changeText } from "./change-set";
import { parseOpsSchedule } from "../ops-schedule";
import type { DeliveryRule, OpsSchedule } from "../ops-schedule-types";
import type { OpsPolicyReading } from "../ops-wakes-types";
import type { ChainJudgement } from "./chain";
import type { Hold, HoldWhy } from "../target-holds-types";
import { heldByMateCard, judgeDelivery, lineJobs, namesAfk, personsReasons, storeCardReasons, storeLines, type DeliveryFacts, type PassedCall, type RollbackFacts } from "./gate";
import { parseDeliveryRule } from "./delivery-lines";
import { restartItem, reuseItem } from "./helm";

/**
 * A delivery's verdict, phase by phase (AFK-2038): every refusal, card and
 * go `judgeDelivery` reaches, and the facts each one read, in order, from
 * getters that stand in for the store, git and the adapters. A verdict that
 * read a fact after its refusal would be paying for a read it never needed,
 * and a refusal that came from a later fact would be the wrong one.
 */

const product = { name: "Acme" };

function schedule(block: string): OpsSchedule {
  return parseOpsSchedule(`\`\`\`ops-schedule\n${block}\n\`\`\`\n`)!.schedule;
}

const accepted = (block: string): OpsPolicyReading => ({ status: "accepted", schedule: schedule(block) }) as unknown as OpsPolicyReading;
const unaccepted = { status: "unaccepted" } as unknown as OpsPolicyReading;

function rule(block: string): DeliveryRule {
  return schedule(block).deliveries[0];
}

const target = (spec: Partial<DeliveryTarget["spec"]> = {}): DeliveryTarget =>
  ({ name: "prd", spec: { kind: "terraform", repo: "infra", ...spec } }) as unknown as DeliveryTarget;

const PUBLISH = target({ kind: "publish", repo: "app", to: "acme/app", branch: "main" } as never);
const publishChain = (gates: ChainGate[]): DeliveryChain => ({ name: "public", spec: { artefact: "app", steps: [{ target: "prd", gates }] } }) as unknown as DeliveryChain;

const item = (what: string, destructive = false, adapter = "terraform"): ChangeItem => ({ adapter, what, where: "acme/prd", from: "exists", to: destructive ? "delete" : "update", ...(destructive ? { destructive: true } : {}) }) as ChangeItem;

const DO = { sessionId: "sess-do", job: "do" };
const PROMOTION = { sessionId: null, job: "afk_promotion" };
const PERSON = { sessionId: null, job: null, person: "Ada Okafor" };
const EVALUATED = ["killSwitch(A delivery)", "target", "policy", "reviewedMain", "holds"];
const DO_BY = { sessionId: "sess-do", job: "do", ref: null };
const OTHER = { sessionId: "sess-other", job: "do", ref: null };
const OPS_BY = { sessionId: "sess-ops-1", job: "ops_manager", ref: null };
const hold = (why: HoldWhy, by: Hold["by"], on = "prd"): Hold => ({ why, target: on, by, until: null, id: `${why}-1`, version: null, says: `a ${why} hold` });
const ENGAGED = "A delivery is refused while the kill switch is engaged (Ada Okafor at 14:02 on 19 Oct: a leaked key). An Admin releases it on Settings.";

/** A recorder: each getter notes its name when read, and a getter read twice fails the test. */
/** `calls` as the store answers a `PassedCall`, its read recorded once as `toolCalls`, however many tools it is asked about. */
function passedIn(r: ReturnType<typeof reads>, calls: ToolCall[]): PassedCall {
  return async (tool, step, since) => {
    if (!r.order.includes("toolCalls")) r.order.push("toolCalls");
    return calls.find((c) => c.tool === tool && c.step === step && c.state === "ok" && !!c.endedAt && new Date(c.endedAt) >= since) ?? null;
  };
}

function reads() {
  const order: string[] = [];
  const fact =
    <A extends unknown[], T>(name: string, value: T) =>
    async (...args: A): Promise<T> => {
      if (order.includes(name)) throw new Error(`${name} was read twice`);
      order.push(args.length ? `${name}(${args.join(", ")})` : name);
      return value;
    };
  return { order, fact };
}

describe("the evaluate and confirm phases", () => {
  type Before = Extract<DeliveryFacts, { phase: "evaluate" | "confirm" }>;
  const facts = (r: ReturnType<typeof reads>, o: { phase?: "evaluate" | "confirm"; who?: Before["who"]; carriedMatches?: boolean; killSwitch?: string | null; target?: DeliveryTarget; policy?: OpsPolicyReading; reviewedMain?: string | null; chains?: DeliveryChain[]; holds?: Hold[] } = {}): Before => {
    const base = {
      product,
      who: o.who ?? DO,
      killSwitch: r.fact<[string], string | null>("killSwitch", o.killSwitch ?? null),
      target: r.fact("target", o.target ?? target()),
      policy: r.fact("policy", o.policy ?? accepted("deliver: prd by do")),
      reviewedMain: r.fact("reviewedMain", o.reviewedMain ?? null),
      chains: r.fact("chains", o.chains ?? []),
    };
    return o.phase === "confirm" ? { phase: "confirm", carriedMatches: o.carriedMatches ?? true, ...base } : { phase: "evaluate", ...base, holds: r.fact("holds", o.holds ?? []) };
  };

  const rows: { name: string; phase: "evaluate" | "confirm"; o: Parameters<typeof facts>[1]; verdict: object; read: string[] }[] = [
    { name: "goes under the rule naming its job", phase: "evaluate", o: {}, verdict: { verdict: "go", rule: rule("deliver: prd by do"), judgement: null }, read: EVALUATED },
    { name: "refuses a session's delivery on the kill switch, reading nothing more", phase: "evaluate", o: { killSwitch: ENGAGED }, verdict: { verdict: "refuse", why: ENGAGED, killSwitch: true }, read: ["killSwitch(A delivery)"] },
    { name: "lets a person's own press past the switch, unread", phase: "evaluate", o: { who: PERSON, killSwitch: ENGAGED, policy: accepted("deliver: prd by ops_manager, ask") }, verdict: { verdict: "go" }, read: ["target", "policy", "reviewedMain", "holds"] },
    { name: "refuses where the policy isn't accepted, before any git read", phase: "evaluate", o: { policy: unaccepted }, verdict: { verdict: "refuse", why: "Acme's Ops policy is not accepted, so nothing is delivered until the user accepts it" }, read: ["killSwitch(A delivery)", "target", "policy"] },
    { name: "refuses a job the line doesn't name", phase: "evaluate", o: { policy: accepted("deliver: prd by ops_manager") }, verdict: { verdict: "refuse", why: expect.stringMatching(/^Acme's Ops policy lets ops_manager deliver to prd, and this session is do\./) }, read: ["killSwitch(A delivery)", "target", "policy"] },
    { name: "lets a person's press past the switch on a target reserved for destructive deliveries (AFK-9119)", phase: "evaluate", o: { who: PERSON, killSwitch: ENGAGED, policy: accepted("deliver: prd by ops_manager, ask-destructive") }, verdict: { verdict: "go", rule: rule("deliver: prd by ops_manager, ask-destructive") }, read: ["target", "policy", "reviewedMain", "holds"] },
    { name: "confirms a person's press on a target reserved for destructive deliveries", phase: "confirm", o: { who: PERSON, policy: accepted("deliver: prd by ops_manager, ask-destructive") }, verdict: { verdict: "go" }, read: ["target", "policy", "reviewedMain"] },
    { name: "refuses a person's press on a target not reserved to the user", phase: "evaluate", o: { who: PERSON }, verdict: { verdict: "refuse", why: expect.stringMatching(/doesn't reserve prd to the user/) }, read: ["target", "policy"] },
    { name: "refuses what hasn't reached a protected main", phase: "evaluate", o: { reviewedMain: "abc1234 hasn't reached infra's main" }, verdict: { verdict: "refuse", why: "abc1234 hasn't reached infra's main" }, read: ["killSwitch(A delivery)", "target", "policy", "reviewedMain"] },
    // Who holds the target (AFK-2554): read last, so a refusal the policy makes says so first.
    { name: "refuses beside a delivery running to the target", phase: "evaluate", o: { holds: [hold("delivery", OTHER)] }, verdict: { verdict: "refuse", why: "prd is held, so nothing is evaluated: a delivery hold. Evaluate again once it ends" }, read: EVALUATED },
    { name: "refuses beside a tool's call on the target, a person's press too", phase: "evaluate", o: { who: PERSON, policy: accepted("deliver: prd by ops_manager, ask"), holds: [hold("tool", DO_BY)] }, verdict: { verdict: "refuse", why: expect.stringMatching(/a tool hold/) }, read: ["target", "policy", "reviewedMain", "holds"] },
    { name: "refuses over another asker's evaluation whose card waits on the user", phase: "evaluate", o: { holds: [hold("card", OTHER)] }, verdict: { verdict: "refuse", why: expect.stringMatching(/a card hold/) }, read: EVALUATED },
    { name: "refuses a Do over the ops manager's card", phase: "evaluate", o: { holds: [hold("card", OPS_BY)] }, verdict: { verdict: "refuse" }, read: EVALUATED },
    { name: "lets an asker evaluate again over its own card", phase: "evaluate", o: { holds: [hold("card", DO_BY)] }, verdict: { verdict: "go" }, read: EVALUATED },
    { name: "lets the ops manager evaluate again over its own card from an earlier wake", phase: "evaluate", o: { who: { sessionId: "sess-ops-2", job: "ops_manager" }, policy: accepted("deliver: prd by ops_manager"), holds: [hold("card", OPS_BY)] }, verdict: { verdict: "go" }, read: EVALUATED },
    { name: "lets a person's own press go over a card", phase: "evaluate", o: { who: PERSON, policy: accepted("deliver: prd by ops_manager, ask"), holds: [hold("card", OPS_BY)] }, verdict: { verdict: "go" }, read: ["target", "policy", "reviewedMain", "holds"] },
    { name: "refuses beside a delivery running to a mate in its cluster (AFK-2419)", phase: "evaluate", o: { holds: [hold("delivery", OTHER, "prd-bundle")] }, verdict: { verdict: "refuse", why: expect.stringMatching(/a delivery hold/) }, read: EVALUATED },
    { name: "refuses even its own asker over a card on a mate in its cluster (AFK-2419)", phase: "evaluate", o: { holds: [hold("card", DO_BY, "prd-bundle")] }, verdict: { verdict: "refuse", why: expect.stringMatching(/a card hold/) }, read: EVALUATED },
    { name: "lets a person's own press go over a card on a mate in its cluster", phase: "evaluate", o: { who: PERSON, policy: accepted("deliver: prd by ops_manager, ask"), holds: [hold("card", OPS_BY, "prd-bundle")] }, verdict: { verdict: "go" }, read: ["target", "policy", "reviewedMain", "holds"] },
    { name: "lets an evaluation, a landing and the lander's grace hold only wakes, never an evaluation", phase: "evaluate", o: { holds: [hold("evaluation", OTHER), hold("landing", OTHER), hold("lander", OTHER)] }, verdict: { verdict: "go" }, read: EVALUATED },
    { name: "finds a card behind a hold that doesn't refuse", phase: "evaluate", o: { holds: [hold("landing", OTHER), hold("card", OTHER)] }, verdict: { verdict: "refuse", why: expect.stringMatching(/a card hold/) }, read: EVALUATED },
    { name: "confirms the change set evaluated", phase: "confirm", o: {}, verdict: { verdict: "go", judgement: null }, read: ["killSwitch(A delivery)", "target", "policy", "reviewedMain"] },
    { name: "refuses a change set that isn't the one evaluated, before anything is read", phase: "confirm", o: { carriedMatches: false, killSwitch: ENGAGED }, verdict: { verdict: "refuse", why: "the change set carried back is not the one evaluated, so nothing judged would be what executes" }, read: [] },
    { name: "refuses a confirming call on the kill switch", phase: "confirm", o: { killSwitch: ENGAGED }, verdict: { verdict: "refuse", why: ENGAGED, killSwitch: true }, read: ["killSwitch(A delivery)"] },
    { name: "refuses a confirming call the gate refuses", phase: "confirm", o: { policy: accepted("deliver: stg by do") }, verdict: { verdict: "refuse", why: expect.stringMatching(/names no `deliver: prd by …` line \(it names: stg\)/) }, read: ["killSwitch(A delivery)", "target", "policy"] },
    { name: "refuses a confirming call on the reviewed main", phase: "confirm", o: { reviewedMain: "not on the record's main" }, verdict: { verdict: "refuse", why: "not on the record's main" }, read: ["killSwitch(A delivery)", "target", "policy", "reviewedMain"] },

    // afk's own rollback (AFK-5511): licensed by a `rollback:` line beside the target's `deliver:` line, never by a job.
    { name: "lets afk's own rollback evaluate under the target's rollback line", phase: "evaluate", o: { who: { sessionId: null, job: "afk" }, policy: accepted("deliver: prd by ops_manager, ask-destructive\nrollback: prd") }, verdict: { verdict: "go", rule: rule("deliver: prd by ops_manager, ask-destructive") }, read: EVALUATED },
    { name: "refuses afk's own rollback where no rollback line names the target", phase: "evaluate", o: { who: { sessionId: null, job: "afk" }, policy: accepted("deliver: prd by ops_manager") }, verdict: { verdict: "refuse", why: expect.stringMatching(/^Acme's accepted Ops policy names no `rollback: prd` line, so afk doesn't roll prd back by itself/) }, read: ["killSwitch(A delivery)", "target", "policy"] },
    { name: "refuses afk's own rollback on the kill switch", phase: "confirm", o: { who: { sessionId: null, job: "afk" }, killSwitch: ENGAGED, policy: accepted("deliver: prd by ops_manager\nrollback: prd") }, verdict: { verdict: "refuse", why: ENGAGED, killSwitch: true }, read: ["killSwitch(A delivery)"] },
    // afk's own promotion (AFK-9440): licensed by `afk` on the target's `deliver:` line, and stopped by the switch as a session is.
    { name: "lets afk's promotion evaluate where the line names afk", phase: "evaluate", o: { who: PROMOTION, policy: accepted("deliver: prd by afk, ops_manager") }, verdict: { verdict: "go", rule: rule("deliver: prd by afk, ops_manager") }, read: EVALUATED },
    { name: "refuses afk's promotion where the line doesn't name afk", phase: "evaluate", o: { who: PROMOTION, policy: accepted("deliver: prd by ops_manager\nrollback: prd") }, verdict: { verdict: "refuse", why: "Acme's accepted Ops policy doesn't name afk on `deliver: prd by ops_manager`, so afk doesn't deliver prd by itself. Naming it is an amendment, through the ops manager." }, read: ["killSwitch(A delivery)", "target", "policy"] },
    { name: "refuses afk's promotion on the kill switch at evaluate", phase: "evaluate", o: { who: PROMOTION, killSwitch: ENGAGED, policy: accepted("deliver: prd by afk, ops_manager") }, verdict: { verdict: "refuse", why: ENGAGED, killSwitch: true }, read: ["killSwitch(A delivery)"] },
    { name: "refuses afk's promotion on the kill switch at its confirming call", phase: "confirm", o: { who: PROMOTION, killSwitch: ENGAGED, policy: accepted("deliver: prd by afk, ops_manager") }, verdict: { verdict: "refuse", why: ENGAGED, killSwitch: true }, read: ["killSwitch(A delivery)"] },
    { name: "never takes afk's rollback for afk's promotion: a line naming afk licenses no rollback", phase: "evaluate", o: { who: { sessionId: null, job: "afk" }, policy: accepted("deliver: prd by afk, ops_manager") }, verdict: { verdict: "refuse", why: expect.stringMatching(/names no `rollback: prd` line/) }, read: ["killSwitch(A delivery)", "target", "policy"] },
    // A publish target publishes only what a chain step's verified and range hold (AFK-12702); the chains are read for no other kind.
    { name: "refuses a publish target in no chain, naming the chain it needs", phase: "evaluate", o: { target: PUBLISH, policy: accepted("deliver: prd by do") }, verdict: { verdict: "refuse", why: "prd publishes app to acme/app, and no delivery chain has it as a step, so no verified or range gate holds what it publishes: set_chain a chain whose step prd names verified and range first" }, read: ["killSwitch(A delivery)", "target", "policy", "chains"] },
    { name: "refuses a publish target whose step names no range", phase: "evaluate", o: { target: PUBLISH, chains: [publishChain([{ gate: "verified" }])] }, verdict: { verdict: "refuse", why: expect.stringMatching(/its step in chain public names no range, so nothing holds/) }, read: ["killSwitch(A delivery)", "target", "policy", "chains"] },
    { name: "refuses a publish target whose step names neither", phase: "confirm", o: { target: PUBLISH, chains: [publishChain([{ gate: "window" }])] }, verdict: { verdict: "refuse", why: expect.stringMatching(/names no verified or range,/) }, read: ["killSwitch(A delivery)", "target", "policy", "chains"] },
    { name: "lets a publish target go where its step names verified and range", phase: "evaluate", o: { target: PUBLISH, chains: [publishChain([{ gate: "verified" }, { gate: "range" }])] }, verdict: { verdict: "go", judgement: null }, read: ["killSwitch(A delivery)", "target", "policy", "chains", "reviewedMain", "holds"] },
    { name: "reads a stored verdicts gate as verified and range", phase: "confirm", o: { target: PUBLISH, chains: [publishChain([{ gate: "verdicts" }])] }, verdict: { verdict: "go" }, read: ["killSwitch(A delivery)", "target", "policy", "chains", "reviewedMain"] },
    { name: "names afk as the line words it where a job it doesn't name asks", phase: "evaluate", o: { policy: accepted("deliver: prd by afk, ops_manager") }, verdict: { verdict: "refuse", why: expect.stringMatching(/^Acme's Ops policy lets afk, ops_manager deliver to prd, and this session is do\./) }, read: ["killSwitch(A delivery)", "target", "policy"] },
  ];
  for (const row of rows) {
    it(`${row.phase}: ${row.name}`, async () => {
      const r = reads();
      expect(await judgeDelivery(facts(r, { phase: row.phase, ...row.o }))).toMatchObject(row.verdict);
      expect(r.order).toEqual(row.read);
    });
  }
});

describe("a confirming call beside a card on a mate in its cluster (AFK-2419)", () => {
  const mate = { ...hold("card", OPS_BY, "prd-bundle"), id: "d-bundle" };
  const own = (accepted: boolean): Hold => ({ ...hold("card", DO_BY), id: "d-prd", ...(accepted ? { accepted } : {}) });

  it("is held by the mate's card, whoever asks bar a person", () => {
    expect(heldByMateCard([mate], DO, "prd", "d-prd")).toBe(mate);
    expect(heldByMateCard([mate], { sessionId: "sess-ops-1", job: "ops_manager" }, "prd", "d-prd")).toBe(mate);
    expect(heldByMateCard([mate], PERSON, "prd", "d-prd")).toBeNull();
  });

  it("goes as the identical call spending an Accept on its own card, and only then", () => {
    expect(heldByMateCard([own(true), mate], DO, "prd", "d-prd")).toBeNull();
    expect(heldByMateCard([own(false), mate], DO, "prd", "d-prd")).toBe(mate);
  });

  it("is not held by its own card, nor by a delivery, a tool or an evaluation on a mate, which the queue and the evaluate phase keep apart", () => {
    expect(heldByMateCard([own(false)], DO, "prd", "d-prd")).toBeNull();
    expect(heldByMateCard([hold("delivery", OTHER, "prd-bundle"), hold("tool", OTHER), hold("evaluation", OTHER)], DO, "prd", "d-prd")).toBeNull();
  });
});

describe("the turn phase", function turnPhase() {
  type Turn = Extract<DeliveryFacts, { phase: "turn" }>;
  const ok = (key: string, label: string): EvidenceItem => ({ key, label, met: true }) as EvidenceItem;
  const unmet = (key: string, label: string, overridable = false): EvidenceItem => ({ key, label, met: false, overridable }) as EvidenceItem;
  const chained = (evidence: EvidenceItem[]) => ({ chain: { chain: { name: "main-to-prd", spec: { artefact: "backend", steps: [] } } } as unknown as ChainJudgement, evidence });
  const call = (tool: string, endedAt: Date): ToolCall => ({ tool, step: "prd", state: "ok", endedAt: endedAt.toISOString() }) as ToolCall;
  const AT = new Date("2026-10-23T12:00:00.000Z");
  const migrating = target({ kind: "kubernetes", migrations: { backup: "backup", rehearsal: "rehearse-restore" } } as never);

  const facts = (
    r: ReturnType<typeof reads>,
    o: { who?: Turn["who"]; rule?: string; block?: string; target?: DeliveryTarget; items?: ChangeItem[]; cardSurface?: boolean; killSwitch?: string | null; moved?: boolean; calls?: ToolCall[]; step?: { chain: ChainJudgement | null; evidence: EvidenceItem[] }; earlier?: Delivery[]; rollback?: RollbackFacts | null; version?: string } = {},
  ): Turn => ({
    phase: "turn",
    product,
    who: o.who ?? DO,
    rule: rule(o.rule ?? "deliver: prd by do"),
    target: o.target ?? target(),
    schedule: schedule(o.block ?? "deliver: prd by do\nrehearsal: 7d\nrollback: prd"),
    items: o.items ?? [item("aws_s3_bucket.logs")],
    cardSurface: o.cardSurface ?? true,
    version: o.version ?? "abc1234",
    earlier: r.fact("earlier", o.earlier ?? []),
    killSwitch: r.fact<[string], string | null>("killSwitch", o.killSwitch ?? null),
    moved: r.fact("moved", o.moved ?? false),
    toolCalls: passedIn(r, o.calls ?? []),
    step: r.fact("step", o.step ?? { chain: null, evidence: [] }),
    rollback: r.fact("rollback", o.rollback ?? null),
    at: AT,
  });
  const STEP = ["killSwitch(A delivery)", "moved", "step"];
  // The target runs v1, and ran v0 just before it.
  const BACK: RollbackFacts = { over: { id: "d-v1", version: "v1", job: "ops_manager", changes: [] }, before: "v0" };
  const AFK = { sessionId: null, job: "afk" };
  const PROMOTION_T = { sessionId: null, job: "afk_promotion" };
  const OPS = { sessionId: "sess-ops-1", job: "ops_manager" };
  const placed = (rung: "staging" | "production") => target({ place: { installation: "Acme's", rung, group: "acme" } } as never);
  const ALL = [...STEP, "rollback"];
  const CARDED = [...ALL, "earlier"];
  const ASK = "Acme's accepted Ops policy: `deliver: prd by do, ask`, for a do session";
  // An earlier delivery of the same change set (AFK-3125), as the store records it.
  const earlier = (o: Partial<Delivery> = {}): Delivery =>
    ({
      id: "d-earlier",
      target: "prd",
      version: "abc1234",
      state: "failed",
      changeText: changeText([item("aws_s3_bucket.logs")]),
      judgement: `${ASK}; reserved to the user, who accepted this change set on its card`,
      acceptedAt: new Date(AT.getTime() - 3_600_000).toISOString(),
      confirmedAt: new Date(AT.getTime() - 3_600_000).toISOString(),
      ...o,
    }) as Delivery;
  const JUDGED = "Acme's accepted Ops policy: `deliver: prd by do`, for a do session";
  // A hub's store lines (AFK-2607): v0 lacks the step a store step it has run names, and a roll line alone.
  const DROP = { file: "x", step: "20261030000356_todos-rank-drop", oldest: "20261028073757", why: "" };
  const TOO_OLD = { chain: null, evidence: storeLines("prd", { to: "0".repeat(40), from: "1".repeat(40), ran: 2, roll: [], after: [DROP] }) };
  const ROLLS = { chain: null, evidence: storeLines("prd", { to: "0".repeat(40), from: "1".repeat(40), ran: 2, roll: [DROP], after: [] }) };
  // A floor its chain step declares (AFK-11123), as `floorLines` words one a rollback crosses.
  const FLOOR = "a rollback of prd to v0 goes past its floor 23889c7 of afk: a hub before it packs deploy/ whole";
  const PAST_FLOOR = { chain: null, evidence: [{ key: "rollback-floor:23889c7c", label: FLOOR, met: false, overridable: false, informs: true } as EvidenceItem] };

  const rows: { name: string; o: Parameters<typeof facts>[1]; verdict: object; read: string[] }[] = [
    { name: "goes under the policy's line, saying so", o: {}, verdict: { verdict: "go", judgement: JUDGED }, read: ALL },
    { name: "says a person's Install now", o: { who: PERSON, rule: "deliver: prd by ops_manager, ask", cardSurface: true }, verdict: { verdict: "card", judgement: "Acme's accepted Ops policy: `deliver: prd by ops_manager, ask`, on Ada Okafor's Install now" }, read: ["moved", "step", "rollback", "earlier"] },
    { name: "lets a person's press on a target reserved for destructive deliveries go with no card where nothing is destroyed (AFK-9119)", o: { who: PERSON, rule: "deliver: prd by ops_manager, ask-destructive" }, verdict: { verdict: "go", judgement: "Acme's accepted Ops policy: `deliver: prd by ops_manager, ask-destructive`, on Ada Okafor's Install now" }, read: ["moved", "step", "rollback"] },
    { name: "puts a person's destructive press on that target to the card the press answers", o: { who: PERSON, rule: "deliver: prd by ops_manager, ask-destructive", items: [item("aws_db_instance.main", true)], cardSurface: true }, verdict: { verdict: "card", destructive: ["aws_db_instance.main in acme/prd is destructive"] }, read: ["moved", "step", "rollback", "earlier"] },
    // The switch thrown while it waited in its target's queue (AFK-2037).
    { name: "refuses on the kill switch thrown while it waited its turn, before the target is read", o: { killSwitch: ENGAGED }, verdict: { verdict: "refuse", why: ENGAGED, killSwitch: true }, read: ["killSwitch(A delivery)"] },
    { name: "is evaluated again where the target moved", o: { moved: true }, verdict: { verdict: "moved", judgement: "the target moved after it was evaluated, so it was evaluated again" }, read: ["killSwitch(A delivery)", "moved"] },
    { name: "refuses a destructive migration whose target names no backup", o: { items: [item("0042_drop_orders", true, "migration")] }, verdict: { verdict: "refuse", why: "0042_drop_orders is destructive, and prd names no backup and rehearsal tools to require first; set_target names them" }, read: ["killSwitch(A delivery)", "moved"] },
    { name: "refuses a destructive migration with no backup since the window opened", o: { target: migrating, items: [item("0042_drop_orders", true, "migration")], calls: [call("rehearse-restore", AT)] }, verdict: { verdict: "refuse", why: expect.stringMatching(/^0042_drop_orders is destructive, and no `backup` has passed since/) }, read: ["killSwitch(A delivery)", "moved", "toolCalls"] },
    { name: "refuses a destructive migration with no rehearsal in the policy's period", o: { target: migrating, items: [item("0042_drop_orders", true, "migration")], calls: [call("backup", new Date(AT.getTime() - 3_600_000))] }, verdict: { verdict: "refuse", why: expect.stringMatching(/no `rehearse-restore` has passed since .* \(the policy's rehearsal period\)/) }, read: ["killSwitch(A delivery)", "moved", "toolCalls"] },
    { name: "lets a destructive migration with its evidence on record through to its card", o: { target: migrating, rule: "deliver: prd by do, ask-destructive", items: [item("0042_drop_orders", true, "migration")], calls: [call("backup", new Date(AT.getTime() - 3_600_000)), call("rehearse-restore", new Date(AT.getTime() - 3_600_000))] }, verdict: { verdict: "card" }, read: ["killSwitch(A delivery)", "moved", "toolCalls", "step", "rollback", "earlier"] },
    { name: "refuses a chain step whose evidence is unmet", o: { step: chained([ok("soak", "soaked 24h on stg"), unmet("verified", "no Verify passed abc1234", true)]) }, verdict: { verdict: "refuse", why: "prd's chain step isn't met: no Verify passed abc1234. A Production approver may override a gate on its line on Releases, with a reason." }, read: STEP },
    // A publish target's gates read again at its turn (AFK-12702): a chain removed or its step edited since the confirming call.
    { name: "refuses a publish target whose chain was removed since its confirming call", o: { target: PUBLISH }, verdict: { verdict: "refuse", why: expect.stringMatching(/^prd publishes app to acme\/app, and no delivery chain has it as a step/) }, read: STEP },
    { name: "refuses a publish target whose step no longer names verified", o: { target: PUBLISH, step: { chain: { chain: publishChain([{ gate: "range" }]) } as unknown as ChainJudgement, evidence: [ok("range", "a release Verify passed the range")] } }, verdict: { verdict: "refuse", why: expect.stringMatching(/names no verified,/) }, read: STEP },
    { name: "lets a publish target whose step names verified and range go", o: { target: PUBLISH, step: { chain: { chain: publishChain([{ gate: "verified" }, { gate: "range" }]) } as unknown as ChainJudgement, evidence: [ok("verified", "verified"), ok("range", "a release Verify passed the range")] } }, verdict: { verdict: "go" }, read: ALL },
    { name: "refuses hosted targets whose evidence is unmet", o: { step: { chain: null, evidence: [unmet("hosted", "fixture's chain isn't met")] } }, verdict: { verdict: "refuse", why: "prd's hosted targets aren't met: fixture's chain isn't met." }, read: STEP },
    { name: "names the chain step and its evidence, overrides included, in its judgement", o: { step: chained([ok("soak", "soaked 24h on stg"), { ...ok("verified", "verified"), override: { by: "Ada Okafor", reason: "hotfix" } } as EvidenceItem]) }, verdict: { verdict: "go", judgement: `${JUDGED}; main-to-prd's step prd met: soaked 24h on stg; verified (overridden by Ada Okafor: hotfix)` }, read: ALL },
    { name: "puts every delivery to a target reserved to the user on their card", o: { rule: "deliver: prd by do, ask" }, verdict: { verdict: "card", judgement: ASK, dangers: [], rollback: [], destructive: [] }, read: CARDED },
    // A card the policy reserves carries no dangers, even where its production change set shows one (AFK-6372).
    { name: "carries no dangers on a production place's card that an ask reserves", o: { rule: "deliver: prd by do, ask", target: placed("production"), items: [item("NetworkPolicy/default-deny-ingress", false, "workload")] }, verdict: { verdict: "card", dangers: [], rollback: [] }, read: CARDED },
    { name: "carries no rollback reasons on a rollback's card that an ask reserves", o: { rule: "deliver: prd by do, ask", rollback: BACK, items: [item("aws_db_instance.main", true)] }, verdict: { verdict: "card", dangers: [], rollback: [] }, read: CARDED },
    // No card where it asks nothing new (AFK-3125).
    { name: "records a change set with nothing in it with nothing executed, and no card", o: { rule: "deliver: prd by do, ask", items: [] }, verdict: { verdict: "record", judgement: `${ASK}; nothing changes, so it was recorded with nothing executed and needed no card` }, read: ALL },
    { name: "lets a retry of exactly the change set a person accepted, which failed, go without a card", o: { rule: "deliver: prd by do, ask", earlier: [earlier()] }, verdict: { verdict: "go", judgement: `${ASK}; a retry of exactly the change set the user accepted on delivery d-earlier's card, which ended failed, so it needed no card again` }, read: CARDED },
    { name: "reuses an Accept past superseded and refused deliveries since", o: { rule: "deliver: prd by do, ask", earlier: [earlier({ id: "s", state: "superseded", judgement: null }), earlier({ id: "r", state: "refused", judgement: "no" }), earlier({ state: "interrupted" })] }, verdict: { verdict: "go", judgement: expect.stringMatching(/accepted on delivery d-earlier's card, which ended interrupted/) }, read: CARDED },
    { name: "keeps the window from the person's Accept, not from a retry that reused it", o: { rule: "deliver: prd by do, ask", earlier: [earlier({ id: "retry", acceptedAt: null, judgement: `${ASK}; a retry of exactly the change set the user accepted on delivery d-earlier's card, which ended failed, so it needed no card again` }), earlier({ acceptedAt: new Date(AT.getTime() - 8 * 86_400_000).toISOString() })] }, verdict: { verdict: "card" }, read: CARDED },
    { name: "cards a retry where something was delivered to the target since", o: { rule: "deliver: prd by do, ask", earlier: [earlier({ id: "x", state: "delivered", version: "fff0000" }), earlier()] }, verdict: { verdict: "card" }, read: CARDED },
    { name: "cards a retry whose change set reads differently", o: { rule: "deliver: prd by do, ask", earlier: [earlier({ changeText: changeText([item("aws_s3_bucket.other")]) })] }, verdict: { verdict: "card" }, read: CARDED },
    { name: "cards a retry at another version", o: { rule: "deliver: prd by do, ask", earlier: [earlier({ version: "def5678" })] }, verdict: { verdict: "card" }, read: CARDED },
    { name: "cards a retry whose earlier delivery went without a person's Accept, whatever its judgement says", o: { rule: "deliver: prd by do, ask", earlier: [earlier({ acceptedAt: null })] }, verdict: { verdict: "card" }, read: CARDED },
    { name: "cards a retry under a deliver: line other than the one accepted", o: { rule: "deliver: prd by do, ops_manager, ask", earlier: [earlier()] }, verdict: { verdict: "card" }, read: CARDED },
    { name: "cards a retry of an Accept 7 days old or more", o: { rule: "deliver: prd by do, ask", earlier: [earlier({ acceptedAt: new Date(AT.getTime() - 7 * 86_400_000).toISOString() })] }, verdict: { verdict: "card" }, read: CARDED },
    { name: "measures the Accept's age from the person's yes, not from when its run began", o: { rule: "deliver: prd by do, ask", earlier: [earlier({ acceptedAt: new Date(AT.getTime() - 8 * 86_400_000).toISOString(), confirmedAt: new Date(AT.getTime() - 3_600_000).toISOString() })] }, verdict: { verdict: "card" }, read: CARDED },
    { name: "cards the same change set again where the earlier one was declined", o: { rule: "deliver: prd by do, ask", earlier: [earlier({ state: "declined" })] }, verdict: { verdict: "card" }, read: CARDED },
    // The destructive-card rule (AFK-2038's second done-when).
    { name: "puts a destructive change set to a target reserved for those on the user's card, naming what it destroys", o: { rule: "deliver: prd by do, ask-destructive", items: [item("aws_s3_bucket.logs"), item("aws_db_instance.main", true)] }, verdict: { verdict: "card", judgement: "Acme's accepted Ops policy: `deliver: prd by do, ask-destructive`, for a do session", destructive: ["aws_db_instance.main in acme/prd is destructive"], dangers: [] }, read: CARDED },
    { name: "names both what a production change set destroys and the danger it carries, on a target reserved for destructive ones (AFK-8360)", o: { rule: "deliver: prd by ops_manager, ask-destructive", who: OPS, target: placed("production"), items: [item("aws_db_instance.main", true), item("NetworkPolicy/default-deny-ingress", false, "workload")] }, verdict: { verdict: "card", destructive: ["aws_db_instance.main in acme/prd is destructive"], dangers: ["NetworkPolicy/default-deny-ingress in acme/prd: a NetworkPolicy, which carries the fence"], rollback: [] }, read: CARDED },
    { name: "lets a change set with nothing destructive to that target go without a card", o: { rule: "deliver: prd by do, ask-destructive" }, verdict: { verdict: "go" }, read: ALL },
    { name: "refuses a destructive change set where no card can be put", o: { rule: "deliver: prd by do, ask-destructive", items: [item("aws_db_instance.main", true)], cardSurface: false }, verdict: { verdict: "refuse", why: "prd's change set is destructive, so it is the user's, and this surface has no card to put it on" }, read: CARDED },
    { name: "refuses a reserved target where no card can be put", o: { rule: "deliver: prd by do, ask", cardSurface: false }, verdict: { verdict: "refuse", why: "prd is reserved to the user, and this surface has no card to put it on" }, read: CARDED },
    // A rollback read as the Security standard reads one (AFK-5511, AFK-5496's term), whoever asks.
    { name: "puts a rollback whose change set moves a fence on the user's card, with no ask on its line", o: { rollback: BACK, items: [item("NetworkPolicy/afk-hub-from-the-door", false, "workload")] }, verdict: { verdict: "card", judgement: expect.stringMatching(/a rollback whose change set the user reads: NetworkPolicy\/afk-hub-from-the-door in acme\/prd: a NetworkPolicy, which carries the fence$/), dangers: [], rollback: ["NetworkPolicy/afk-hub-from-the-door in acme/prd: a NetworkPolicy, which carries the fence"] }, read: CARDED },
    { name: "puts a rollback that destroys something on the user's card, with no ask on its line", o: { rollback: BACK, items: [item("aws_db_instance.main", true)] }, verdict: { verdict: "card", judgement: expect.stringMatching(/aws_db_instance.main in acme\/prd is destructive$/), dangers: [], rollback: ["aws_db_instance.main in acme/prd is destructive"], destructive: [] }, read: CARDED },
    { name: "lets a rollback that destroys nothing and moves no fence go", o: { rollback: BACK }, verdict: { verdict: "go", judgement: JUDGED }, read: ALL },
    // Promotion with no card (AFK-5516, the Security standard's *Staging, promotion and rollback*): a production place's change set is read for the Delivery dangers.
    { name: "puts a widening change set to a production place on the user's card, with no ask on its line", o: { rule: "deliver: prd by ops_manager, ask-destructive", who: OPS, target: placed("production"), items: [item("aws_s3_bucket.logs"), item("NetworkPolicy/default-deny-ingress", false, "workload")] }, verdict: { verdict: "card", judgement: expect.stringMatching(/a production delivery whose change set the user reads: NetworkPolicy\/default-deny-ingress in acme\/prd: a NetworkPolicy, which carries the fence$/), dangers: ["NetworkPolicy/default-deny-ingress in acme/prd: a NetworkPolicy, which carries the fence"], rollback: [], destructive: [] }, read: CARDED },
    { name: "lets a production place's change set that destroys nothing and widens nothing go with no card", o: { rule: "deliver: prd by ops_manager, ask-destructive", who: OPS, target: placed("production") }, verdict: { verdict: "go", judgement: "Acme's accepted Ops policy: `deliver: prd by ops_manager, ask-destructive`, for a ops_manager session" }, read: ALL },
    // A cell fence whose release's revision holds other values (AFK-7602): keys such as `secret` are no danger, since they never reach `detail`.
    { name: "lets a production fence whose change set only records its values go with no card, whatever keys they differ at", o: { rule: "deliver: prd by ops_manager, ask-destructive", who: OPS, target: placed("production"), items: [reuseItem({ namespace: "afk-cell-fixture", release: "afk-cell", revision: 98, keys: "egress.secret,zot.size" }), restartItem({ namespace: "afk-cell-fixture", what: "Deployment/afk-cell-agent", why: "Recreate" })] }, verdict: { verdict: "go" }, read: ALL },
    { name: "leaves a staging place's widening change set as it was, with no card", o: { rule: "deliver: prd by ops_manager", who: OPS, target: placed("staging"), items: [item("NetworkPolicy/default-deny-ingress", false, "workload")] }, verdict: { verdict: "go" }, read: ALL },
    { name: "leaves an unplaced target's widening change set as it was, with no card", o: { items: [item("NetworkPolicy/default-deny-ingress", false, "workload")] }, verdict: { verdict: "go" }, read: ALL },
    { name: "refuses a production place's widening change set where no card can be put", o: { rule: "deliver: prd by ops_manager", who: OPS, target: placed("production"), cardSurface: false, items: [item("ClusterRoleBinding/afk-hub", false, "workload")] }, verdict: { verdict: "refuse", why: "prd's change set carries a Delivery danger, so it is the user's (ClusterRoleBinding/afk-hub in acme/prd: a ClusterRoleBinding, which carries the fence), and this surface has no card to put it on" }, read: CARDED },
    // afk's own rollback (AFK-5511, the ops manager's terms).
    { name: "lets afk's own rollback go under its rollback line", o: { who: AFK, rollback: BACK, version: "v0" }, verdict: { verdict: "go", judgement: "Acme's accepted Ops policy: `deliver: prd by do`, for afk's own rollback under `rollback: prd`" }, read: ["killSwitch(A delivery)", "moved", "rollback", "step"] },
    { name: "refuses afk's delivery of anything but a rollback", o: { who: AFK, rollback: null, version: "v0" }, verdict: { verdict: "refuse", why: "afk delivers prd only a rollback, and v0 isn't one: it isn't a version prd ran before what it runs now" }, read: ["killSwitch(A delivery)", "moved", "rollback"] },
    { name: "refuses afk's rollback past the version the target ran just before", o: { who: AFK, rollback: BACK, version: "older00" }, verdict: { verdict: "refuse", why: "afk rolls prd back only to the version it ran just before v1, which is v0, not older00" }, read: ["killSwitch(A delivery)", "moved", "rollback"] },
    { name: "refuses afk's rollback of its own rollback", o: { who: AFK, rollback: { ...BACK, over: { ...BACK.over, job: "afk" } }, version: "v0" }, verdict: { verdict: "refuse", why: expect.stringMatching(/^v1 on prd is afk's own rollback, and afk never rolls back a rollback of its own/) }, read: ["killSwitch(A delivery)", "moved", "rollback"] },
    { name: "refuses afk's rollback across a destructive migration", o: { who: AFK, rollback: { ...BACK, over: { ...BACK.over, changes: [item("0042_drop_orders", true, "migration")] } }, version: "v0" }, verdict: { verdict: "refuse", why: expect.stringMatching(/ran 0042_drop_orders, destructive, so rolling prd back to v0 could lose what it changed/) }, read: ["killSwitch(A delivery)", "moved", "rollback"] },
    { name: "refuses afk's rollback that needs a card, which afk has no surface for", o: { who: AFK, rollback: BACK, version: "v0", cardSurface: false, items: [item("ClusterRoleBinding/afk-hub", false, "workload")] }, verdict: { verdict: "refuse", why: expect.stringMatching(/^prd's rollback is the user's \(ClusterRoleBinding\/afk-hub in acme\/prd: a ClusterRoleBinding, which carries the fence\), and this surface has no card to put it on$/) }, read: ["killSwitch(A delivery)", "moved", "rollback", "step", "earlier"] },
    { name: "refuses afk's rollback on the kill switch", o: { who: AFK, rollback: BACK, version: "v0", killSwitch: ENGAGED }, verdict: { verdict: "refuse", why: ENGAGED, killSwitch: true }, read: ["killSwitch(A delivery)"] },
    // A release too old for a hub's store (AFK-2607, the ops manager's answer): afk's own rollback refuses, production cards, staging warns.
    { name: "refuses afk's rollback to a release too old for the store, once the step reads it", o: { who: AFK, rollback: BACK, version: "v0", step: TOO_OLD }, verdict: { verdict: "refuse", why: expect.stringMatching(/^afk 0000000 is too old for prd's store: .*20261030000356_todos-rank-drop contracts what releases before 20261028073757 read or write, and afk 0000000 lacks 20261028073757\): afk doesn't roll back past a store step's oldest/) }, read: ["killSwitch(A delivery)", "moved", "rollback", "step"] },
    { name: "puts a session's delivery of a release too old for a production place's store on the user's card", o: { who: OPS, rule: "deliver: prd by ops_manager", target: placed("production"), rollback: BACK, step: TOO_OLD }, verdict: { verdict: "card", judgement: expect.stringMatching(/a rollback whose change set the user reads: afk 0000000 is too old for prd's store/), rollback: [expect.stringMatching(/^afk 0000000 is too old for prd's store: .*: 20261030000356_todos-rank-drop contracts/)] }, read: CARDED },
    { name: "refuses it where no card can be put", o: { who: OPS, rule: "deliver: prd by ops_manager", target: placed("production"), rollback: BACK, step: TOO_OLD, cardSurface: false }, verdict: { verdict: "refuse", why: expect.stringMatching(/^prd's rollback is the user's \(afk 0000000 is too old for prd's store/) }, read: CARDED },
    { name: "only warns of it on a staging place, in the evidence it records", o: { who: OPS, rule: "deliver: prd by ops_manager", target: placed("staging"), rollback: BACK, step: TOO_OLD }, verdict: { verdict: "go" }, read: ALL },
    { name: "only warns of a roll the running release breaks through, even on production", o: { who: OPS, rule: "deliver: prd by ops_manager", target: placed("production"), step: ROLLS }, verdict: { verdict: "go" }, read: ALL },
    // A declared floor (AFK-11123): afk's own rollback refuses, and anyone's puts the line on the user's card, on any rung.
    { name: "refuses afk's rollback past a floor its chain step declares, with the floor's line", o: { who: AFK, rollback: BACK, version: "v0", step: PAST_FLOOR }, verdict: { verdict: "refuse", why: `${FLOOR}: afk doesn't roll back past a declared floor, so the ops manager rolls prd forward, or puts a rollback to the user` }, read: ["killSwitch(A delivery)", "moved", "rollback", "step"] },
    { name: "puts a person's rollback past a declared floor on their card, the floor's line its reason", o: { who: PERSON, rule: "deliver: prd by ops_manager, ask-destructive", rollback: BACK, step: PAST_FLOOR }, verdict: { verdict: "card", judgement: expect.stringMatching(/a rollback whose change set the user reads: a rollback of prd to v0 goes past its floor 23889c7 of afk/), rollback: [FLOOR] }, read: ["moved", "step", "rollback", "earlier"] },
    { name: "puts a session's rollback past a declared floor on the user's card on a staging place too", o: { who: OPS, rule: "deliver: prd by ops_manager", target: placed("staging"), rollback: BACK, step: PAST_FLOOR }, verdict: { verdict: "card", rollback: [FLOOR] }, read: CARDED },
    // afk's rollback may roll back afk's own promotion (AFK-9440): a promotion is recorded apart, as `afk_promotion`.
    { name: "lets afk's rollback roll back afk's promotion", o: { who: AFK, rollback: { ...BACK, over: { ...BACK.over, job: "afk_promotion" } }, version: "v0" }, verdict: { verdict: "go", judgement: "Acme's accepted Ops policy: `deliver: prd by do`, for afk's own rollback under `rollback: prd`" }, read: ["killSwitch(A delivery)", "moved", "rollback", "step"] },
    // afk's own promotion (AFK-9440).
    { name: "lets afk's promotion go under a line naming afk, saying so", o: { who: PROMOTION_T, rule: "deliver: prd by afk, ops_manager" }, verdict: { verdict: "go", judgement: "Acme's accepted Ops policy: `deliver: prd by afk, ops_manager`, for afk's own promotion" }, read: ALL },
    { name: "refuses afk's promotion on the kill switch thrown while it waited its turn", o: { who: PROMOTION_T, rule: "deliver: prd by afk, ops_manager", killSwitch: ENGAGED }, verdict: { verdict: "refuse", why: ENGAGED, killSwitch: true }, read: ["killSwitch(A delivery)"] },
    { name: "refuses afk's promotion that needs a card, which afk has no surface for", o: { who: PROMOTION_T, rule: "deliver: prd by afk, ops_manager", target: placed("production"), cardSurface: false, items: [item("ClusterRoleBinding/afk-hub", false, "workload")] }, verdict: { verdict: "refuse", why: expect.stringMatching(/carries a Delivery danger, so it is the user's/) }, read: CARDED },
  ];
  for (const row of rows) {
    it(row.name, async () => {
      const r = reads();
      expect(await judgeDelivery(facts(r, row.o))).toMatchObject(row.verdict);
      expect(r.order).toEqual(row.read);
    });
  }
});

describe("the carded phase", () => {
  const facts = (r: ReturnType<typeof reads>, line: string, items: ChangeItem[], moved = false): Extract<DeliveryFacts, { phase: "carded" }> => ({
    phase: "carded",
    rule: rule(line),
    items,
    judgement: "judged",
    moved: r.fact("moved", moved),
  });

  const rows: { name: string; line: string; items: ChangeItem[]; moved?: boolean; verdict: object }[] = [
    { name: "goes on a reserved target's accepted card", line: "deliver: prd by do, ask", items: [item("a")], verdict: { verdict: "go", judgement: "judged; reserved to the user, who accepted this change set on its card" } },
    { name: "names the destructive items the user accepted", line: "deliver: prd by do, ask-destructive", items: [item("a"), item("b", true), item("c", true)], verdict: { verdict: "go", judgement: "judged; b, c are destructive, so it was the user's, who accepted this change set on its card" } },
    { name: "is evaluated again where the target moved while the card waited", line: "deliver: prd by do, ask-destructive", items: [item("b", true)], moved: true, verdict: { verdict: "moved", judgement: "judged; b is destructive, so it was the user's, who accepted this change set on its card; the target moved while the card waited, so it was evaluated again" } },
  ];
  for (const row of rows) {
    it(row.name, async () => {
      const r = reads();
      expect(await judgeDelivery(facts(r, row.line, row.items, row.moved))).toMatchObject(row.verdict);
      expect(r.order).toEqual(["moved"]);
    });
  }
});

describe("the resume phase", () => {
  const judged = [item("web"), item("worker")];
  const facts = (r: ReturnType<typeof reads>, o: { job?: string | null; killSwitch?: string | null; policy?: OpsPolicyReading; now?: ChangeItem[]; judgement?: string | null } = {}): Extract<DeliveryFacts, { phase: "resume" }> => ({
    phase: "resume",
    product,
    target: target(),
    job: o.job === undefined ? "do" : o.job,
    judged,
    judgement: o.judgement === undefined ? "judged" : o.judgement,
    killSwitch: r.fact<[string], string | null>("killSwitch", o.killSwitch ?? null),
    policy: r.fact("policy", o.policy ?? accepted("deliver: prd by do")),
    now: r.fact("now", o.now ?? [judged[1]]),
  });
  const SWITCHED = ENGAGED.replace("A delivery", "Resuming a session's delivery");

  const rows: { name: string; o: Parameters<typeof facts>[1]; verdict: object; read: string[] }[] = [
    { name: "resumes under the judgement it had, where the target moved only toward it", o: {}, verdict: { verdict: "go", judgement: "judged; resumed after afk restarted during it" }, read: ["killSwitch(Resuming a session's delivery)", "policy", "now"] },
    { name: "refuses a session's resume on the kill switch, before the target settles", o: { killSwitch: SWITCHED }, verdict: { verdict: "refuse", why: SWITCHED, killSwitch: true }, read: ["killSwitch(Resuming a session's delivery)"] },
    { name: "resumes a person's press past the switch, unread", o: { job: null, killSwitch: SWITCHED, policy: accepted("deliver: prd by ops_manager, ask"), judgement: null }, verdict: { verdict: "go", judgement: "; resumed after afk restarted during it" }, read: ["policy", "now"] },
    { name: "resumes a person's press on a target reserved for destructive deliveries", o: { job: null, killSwitch: SWITCHED, policy: accepted("deliver: prd by ops_manager, ask-destructive"), judgement: null }, verdict: { verdict: "go" }, read: ["policy", "now"] },
    { name: "refuses to resume a person's press on a target its line reserves to nobody", o: { job: null, killSwitch: SWITCHED, policy: accepted("deliver: prd by ops_manager"), judgement: null }, verdict: { verdict: "refuse", why: expect.stringMatching(/doesn't reserve prd to the user/) }, read: ["policy"] },
    { name: "refuses where the policy no longer lets its job deliver", o: { policy: accepted("deliver: prd by ops_manager") }, verdict: { verdict: "refuse", why: expect.stringMatching(/lets ops_manager deliver to prd, and this session is do/) }, read: ["killSwitch(Resuming a session's delivery)", "policy"] },
    { name: "refuses where the target reads a change it never judged", o: { now: [judged[0], item("cron")] }, verdict: { verdict: "refuse", why: "prd now reads changes this delivery never judged:\n[terraform] cron in acme/prd: exists → update" }, read: ["killSwitch(Resuming a session's delivery)", "policy", "now"] },
  ];
  for (const row of rows) {
    it(row.name, async () => {
      const r = reads();
      expect(await judgeDelivery(facts(r, row.o))).toMatchObject(row.verdict);
      expect(r.order).toEqual(row.read);
    });
  }
});

describe("a deliver: line naming afk (AFK-9440)", () => {
  it("reads `afk` as afk's promotion, and keeps the line's words", () => {
    expect(parseDeliveryRule("hub by afk, ops_manager, ask-destructive")).toEqual({ target: "hub", jobs: ["afk_promotion", "ops_manager"], ask: false, askDestructive: true, text: "hub by afk, ops_manager, ask-destructive" });
    expect(lineJobs(parseDeliveryRule("hub by afk, ops_manager") as DeliveryRule)).toEqual(["afk", "ops_manager"]);
  });
  it("refuses the job afk's promotion is recorded under, typed as a word", () => {
    expect(parseDeliveryRule("hub by afk_promotion")).toBe('hub: "afk_promotion" is how afk\'s promotion is recorded; the line names it as `afk`');
  });
  it("names afk only on a line that says it", () => {
    expect(namesAfk(parseDeliveryRule("hub by afk, ops_manager") as DeliveryRule)).toBe(true);
    expect(namesAfk(parseDeliveryRule("hub by ops_manager") as DeliveryRule)).toBe(false);
    expect(namesAfk(null)).toBe(false);
  });
  it("reads what the turn would put to a person, as afk's promotion reads it before confirming", () => {
    const prd = target({ place: { installation: "Acme's", rung: "production", group: "acme" } } as never);
    const danger = item("NetworkPolicy/default-deny-ingress", false, "workload");
    expect(personsReasons(rule("deliver: prd by afk"), prd, [danger], false, null)).toEqual({ rollback: [], dangers: ["NetworkPolicy/default-deny-ingress in acme/prd: a NetworkPolicy, which carries the fence"], destructive: [], restarts: [], deletes: [], requests: [], kept: [], verdicts: [], provedWhy: "" });
    expect(personsReasons(rule("deliver: prd by afk, ask-destructive"), prd, [item("aws_db_instance.main", true)], false, null)).toMatchObject({ destructive: ["aws_db_instance.main in acme/prd is destructive"] });
    expect(personsReasons(rule("deliver: prd by afk"), prd, [item("aws_s3_bucket.logs")], false, null)).toEqual({ rollback: [], dangers: [], destructive: [], restarts: [], deletes: [], requests: [], kept: [], verdicts: [], provedWhy: "" });
    // On an `ask-data` line, a danger staging proved asks nobody, as the turn reads it (AFK-9439).
    const proof = { read: { staging: "stg", deliveries: [{ id: "d-stg", version: "v1", changes: [danger] }], reads: true, passed: true }, items: [{ item: danger, shownBy: "d-stg", why: null }] };
    expect(personsReasons(rule("deliver: prd by afk, ask-data"), prd, [danger], false, proof)).toMatchObject({ dangers: [], destructive: [], restarts: [], provedWhy: expect.stringContaining("proven on stg") });
    // Unproven, it goes to the Security lead's verdict rather than the user's card (AFK-9443).
    expect(personsReasons(rule("deliver: prd by afk, ask-data"), prd, [danger], false, null)).toMatchObject({ dangers: [], verdicts: [{ judge: "security_lead", lines: [expect.stringMatching(/^NetworkPolicy/)] }] });
  });
});

describe("a hub's store lines (AFK-2607)", () => {
  const to = "a".repeat(40);
  const from = "b".repeat(40);
  const step = { file: "x", step: "20261123000000_drop", oldest: "20261120000000", why: "nothing reads x" };

  it("says the release runs on every step the store has run, met and informing", () => {
    expect(storeLines("hub", { to, from, ran: 3, roll: [], after: [] })).toEqual([
      { key: "store", label: "afk aaaaaaa runs on every step hub's store has run, by the marks of the 3 afk releases it delivered", met: true, overridable: false, informs: true },
    ]);
  });

  it("says a release too old for the store breaks the hub until it moves forward, a step a line", () => {
    const [line] = storeLines("hub", { to, from, ran: 2, roll: [], after: [step, { ...step, step: "20261124000000_unread", oldest: "unread" }] });
    expect(line).toMatchObject({ key: "store", met: false, informs: true, label: "afk aaaaaaa is too old for hub's store: 2 steps it has run contract what afk aaaaaaa still reads or writes, so hub breaks until it moves forward again" });
    expect(line.detail).toEqual(["20261123000000_drop contracts what releases before 20261120000000 read or write (nothing reads x), and afk aaaaaaa lacks 20261120000000", "20261124000000_unread: git couldn't read its mark, so it counts as unmet"]);
  });

  it("says the running release breaks for the roll where the release adds a step it can't run beside", () => {
    const lines = storeLines("hub", { to, from, ran: 1, roll: [step], after: [] });
    expect(lines[1]).toMatchObject({ key: "store:roll", met: false, informs: true, label: "afk bbbbbbb, which hub runs, is too old for 1 step afk aaaaaaa adds, so its pods break for the length of the roll, and once it has run, bbbbbbb is no rollback for hub" });
    expect(lines[1].detail).toEqual(["20261123000000_drop contracts what releases before 20261120000000 read or write (nothing reads x), and afk bbbbbbb lacks 20261120000000"]);
  });

  it("reads an unread store as too old, failing closed", () => {
    expect(storeLines("hub", { unread: "hub/release.json at abc1234 names no afk commit" })).toEqual([expect.objectContaining({ key: "store", met: false, informs: true, detail: ["hub/release.json at abc1234 names no afk commit"] })]);
    expect(storeLines("hub", { to, from, ran: 1, roll: [], after: null })[0]).toMatchObject({ met: false, label: "git couldn't read the steps hub's store has run, so afk aaaaaaa counts as too old for it" });
  });

  it("is a reason for the user's card on the production rung alone", () => {
    const evidence = storeLines("hub", { to, from, ran: 2, roll: [], after: [step] });
    const at = (rung?: "staging" | "production") => ({ spec: rung ? { place: { installation: "Acme's", rung, group: "acme" } } : {} }) as never;
    expect(storeCardReasons(at("production"), evidence)).toEqual([expect.stringMatching(/^afk aaaaaaa is too old for hub's store: .*: 20261123000000_drop contracts/)]);
    expect(storeCardReasons(at("staging"), evidence)).toEqual([]);
    expect(storeCardReasons(at(), evidence)).toEqual([]);
    expect(storeCardReasons(at("production"), storeLines("hub", { to, from, ran: 2, roll: [step], after: [] }))).toEqual([]);
  });
});

describe("an `ask-data` line's staging step (AFK-9875)", () => {
  const at = (rung: "staging" | "production") => target({ place: { installation: "Acme's", rung, group: "acme" } } as never);
  const destroyed = item("azurerm_dns_zone.main", true);
  const claim = { adapter: "workload", what: "PersistentVolumeClaim/data-pg-0", where: "acme/prd", from: "exists", to: null, destructive: true } as ChangeItem;
  const vault = item("azurerm_key_vault.main", true);
  const danger = item("NetworkPolicy/default-deny-ingress", false, "workload");

  it("asks nobody about a destroy or a delete of something that holds data, whoever asks", () => {
    for (const asker of [PROMOTION, DO, PERSON])
      expect(personsReasons(rule("deliver: prd by afk, ask-data"), at("staging"), [destroyed, claim], false, null, asker)).toEqual({ rollback: [], dangers: [], destructive: [], restarts: [], deletes: [], requests: [], kept: [], verdicts: [], provedWhy: "" });
  });
  it("still puts a Delivery danger to the Security lead's verdict, a data delete's included", () => {
    expect(personsReasons(rule("deliver: prd by afk, ask-data"), at("staging"), [danger, vault, claim], false, null, PROMOTION)).toMatchObject({
      dangers: [],
      destructive: [],
      deletes: [],
      verdicts: [{ judge: "security_lead", lines: [expect.stringMatching(/^NetworkPolicy/), expect.stringMatching(/^azurerm_key_vault\.main/)] }],
    });
    // A person's own press is their yes, so the danger shows on their own Delivery rather than asking a role.
    expect(personsReasons(rule("deliver: prd by afk, ask-data"), at("staging"), [vault], false, null, PERSON)).toMatchObject({ dangers: [expect.stringMatching(/^azurerm_key_vault\.main/)], deletes: [], verdicts: [] });
  });
  it("leaves a production step's data delete waiting for the user, and its destroy for the ops manager where afk asks", () => {
    expect(personsReasons(rule("deliver: prd by afk, ask-data"), at("production"), [destroyed, claim], false, null, PROMOTION)).toMatchObject({
      deletes: ["prd would delete PersistentVolumeClaim/data-pg-0 in acme/prd, which holds data"],
      verdicts: [{ judge: "ops_manager", lines: ["azurerm_dns_zone.main in acme/prd is destructive"] }],
    });
    expect(personsReasons(rule("deliver: prd by ops_manager, ask-data"), at("production"), [destroyed, claim], false, null, DO)).toMatchObject({
      deletes: ["prd would delete PersistentVolumeClaim/data-pg-0 in acme/prd, which holds data"],
      destructive: ["azurerm_dns_zone.main in acme/prd is destructive"],
    });
  });
});
