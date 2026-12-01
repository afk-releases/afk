// A role's verdict in place of the user's card (AFK-9443, part 6 of
// AFK-9415's plan): which changes the gate puts to the Security lead or the
// ops manager on each line, the verdict bound to the change set's digest,
// what approve, decline and widen let go, the two-hour alert, and the real
// change set devsquad-cell-fence fb8e053c.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tell = vi.fn(async (_to: { roleOf: { productId: string; job: string } }, say: (live: unknown) => Promise<{ message: string; event: unknown; label?: string } | null>, opts: { wake?: object; settled?: (r: object) => Promise<void> }) => {
  const said = await say(null);
  const r = said ? { woke: "role-session" } : { dropped: "nothing to say" };
  await opts.settled?.(r);
  return r;
});
vi.mock("../role-wakes", () => ({ roleWakes: { tell: (...a: Parameters<typeof tell>) => tell(...a) } }));
const tellAsker = vi.fn(async (..._a: unknown[]) => "told" as const);
vi.mock("../session-tells", () => ({ sessionTells: { askerOfSession: async (id: string) => ({ todoId: null, sessionId: id }), tellAsker: (...a: unknown[]) => tellAsker(...a) } }));
const nudgeClock = vi.fn();
vi.mock("../clock", () => ({ nudgeClock: (...a: unknown[]) => nudgeClock(...a) }));

import type { ChangeItem } from "../domain/declared-tools";
import { VERDICT_RETELL_MS } from "../domain/delivery-chains";
import type { RoleJob } from "../domain/jobs";
import type { Product } from "../domain/products";
import type { DeliveryTarget } from "../domain/releases";
import { OPS_POLICY_TITLE, SECURITY_STANDARD_TITLE } from "../domain/sessions";
import { parseOpsSchedule } from "../ops-schedule";
import type { DeliveryRule, OpsSchedule } from "../ops-schedule-types";
import { listDecisions } from "../store/bound/audit";
import { createDoc, setDocAccepted } from "../store/bound/docs";
import { getDelivery, recordEvaluation } from "../store/bound/deliveries";
import { getDeliveryVerdict } from "../store/bound/delivery-verdicts";
import { createProduct, getTodo, setProductRole, setTodoHold } from "../store/bound/products";
import { createTodo } from "../store/bound/todo-writes";
import { draftOnTrust, settlePendingAmendment } from "../amendments";
import { log } from "../log";
import { platformPutBack, putBackLostTells, putBackStamp } from "../lost-tells";
import { LOST_TELLS, sweepLostTells } from "../lost-tells-sweep";
import * as sessionsStore from "../store/bound/sessions";
import { appendSessionEvent, createSession, reconcileDeadSessions, recordSessionStatus, setSessionCliId } from "../store/bound/sessions";
import { stampKey, type ToldStamp } from "../told-stamp";
import { judgeDelivery, personsReasons, provable, proveOnStaging, shownLine, type DeliveryFacts, type RollbackFacts, type StagingRead, type VerdictStanding } from "./gate";
import { parseDeliveryRule } from "./delivery-lines";
import { changeText } from "./change-set";
import { planItems } from "./terraform";
import { DEVSQUAD_FENCE_FB8E053C, STG_FENCE_C648B748, itemsOf } from "./staging-proof.fixture";
import { DELIVERY_VERDICT_ALERT_MS, askVerdicts, deliveryVerdictItems, deliveryVerdictSweep, giveDeliveryVerdict, judgeTask, settledMessage, settleVerdictWidenings, verdictDigest, verdictsOpen, verdictStandings } from "./verdict-holds";

function schedule(block: string): OpsSchedule {
  return parseOpsSchedule(`\`\`\`ops-schedule\n${block}\n\`\`\`\n`)!.schedule;
}
const rule = (line: string): DeliveryRule => schedule(line).deliveries[0];
const placed = (name: string, rung: "staging" | "production"): DeliveryTarget => ({ name, spec: { kind: "helm", place: { installation: "Acme's", rung, group: "acme" } } }) as unknown as DeliveryTarget;
const production = placed("prd", "production");
const staging = placed("stg", "staging");

const workload = (what: string, where: string, o: Partial<ChangeItem> = {}): ChangeItem => ({ adapter: "workload", what, where, from: "running", to: "changed", ...o });
const binding = (where: string) => workload("RoleBinding/sessions-state", where, { from: null, to: "new", detail: ["+kind: RoleBinding", "+- name: afk-session-do"] });
const configGone = workload("ConfigMap/web", "acme", { to: null, destructive: true });
const claimGone = workload("PersistentVolumeClaim/data-web-0", "acme", { to: null, destructive: true });
// A change that sets no image: an image swap on OpenBao is a Delivery danger of its own (AFK-9593, narrowing AFK-9722).
const restart = workload("StatefulSet/openbao", "openbao", { detail: ["+          value: debug"] });
const tf = (what: string, o: Partial<ChangeItem> = {}): ChangeItem => ({ adapter: "terraform", what, where: "hub", from: null, to: "create", ...o });

const AFK = { sessionId: null, job: "afk_promotion" };
const OPS = { sessionId: "s-ops", job: "ops_manager" };
const DO = { sessionId: "s-do", job: "do" };
const DATA = "deliver: prd by afk, ops_manager, do, ask-data";
const read = (deliveries: StagingRead["deliveries"]): StagingRead => ({ staging: "stg", deliveries, reads: true, passed: true });

type Turn = Extract<DeliveryFacts, { phase: "turn" }>;
const turn = (line: string, items: ChangeItem[], o: { who?: Turn["who"]; target?: DeliveryTarget; standings?: VerdictStanding["state"]; proof?: ReturnType<typeof proveOnStaging> | null; back?: RollbackFacts } = {}): Turn => ({
  phase: "turn",
  product: { name: "Acme" },
  who: o.who ?? AFK,
  rule: rule(line),
  target: o.target ?? production,
  schedule: schedule(line),
  items,
  cardSurface: true,
  version: "v2",
  earlier: async () => [],
  killSwitch: async () => null,
  moved: async () => false,
  toolCalls: async () => null,
  step: async () => ({ chain: null, evidence: [], proof: o.proof ?? null }),
  rollback: async () => o.back ?? null,
  verdicts: async (asks) => asks.map((a) => ({ judge: a.judge, state: o.standings ?? "waiting", rule: o.standings ? "Delivery › RoleBindings" : null, why: o.standings === "declined" ? "It widens what sessions read." : null })),
});

describe("who judges what staging didn't prove, on an `ask-data` line", () => {
  it("asks the Security lead about an unproven Delivery danger in a production change set, never the user (criterion 1)", async () => {
    expect(await judgeDelivery(turn(DATA, [binding("prd")]))).toMatchObject({ verdict: "verdict", asks: [{ judge: "security_lead", lines: ["RoleBinding/sessions-state in prd: a RoleBinding, which carries the fence"] }] });
  });
  it("asks the ops manager about an unproven destroy or restart only where afk asks; a session's waits for the user (criterion 2)", async () => {
    expect(await judgeDelivery(turn(DATA, [configGone, restart]))).toMatchObject({ verdict: "verdict", asks: [{ judge: "ops_manager", lines: ["ConfigMap/web in acme is destructive", "StatefulSet/openbao in openbao restarts a data store"] }] });
    for (const who of [OPS, DO]) {
      expect(await judgeDelivery(turn(DATA, [configGone, restart], { who }))).toMatchObject({ verdict: "card", destructive: ["ConfigMap/web in acme is destructive"], restarts: ["StatefulSet/openbao in openbao restarts a data store"] });
    }
  });
  it("never asks the ops manager about an act it asked for itself (criterion 2)", () => {
    const r = personsReasons(rule(DATA), production, [configGone, restart, binding("prd")], false, null, OPS);
    expect(r.verdicts.map((v) => v.judge)).toEqual(["security_lead"]);
  });
  it("judges afk's held promotion as afk's when the ops manager confirms it (AFK-9440)", async () => {
    expect(await judgeDelivery({ ...turn(DATA, [configGone], { who: OPS }), asker: { job: "afk_promotion" } })).toMatchObject({ verdict: "verdict", asks: [{ judge: "ops_manager" }] });
  });
  it("asks the Security lead about a danger on a staging step, whoever asks (criterion 3)", async () => {
    for (const who of [AFK, OPS, DO]) expect(await judgeDelivery(turn(DATA.replace("prd", "stg"), [binding("stg")], { who, target: staging }))).toMatchObject({ verdict: "verdict", asks: [{ judge: "security_lead" }] });
  });
  it("lets a person's own press stand for the user, asking no role", async () => {
    expect(await judgeDelivery(turn(DATA, [binding("prd")], { who: { sessionId: null, job: null, person: "Ada Okafor" } }))).toMatchObject({ verdict: "card", dangers: [expect.stringMatching(/^RoleBinding/)] });
  });
  it("goes once each verdict approves, naming the rule, and is refused on a decline (criterion 7)", async () => {
    const go = await judgeDelivery(turn(DATA, [binding("prd")], { standings: "approved" }));
    expect(go).toMatchObject({ verdict: "go" });
    expect((go as { judgement: string }).judgement).toMatch(/; approved by the Security lead: Delivery › RoleBindings/);
    expect(await judgeDelivery(turn(DATA, [binding("prd")], { standings: "declined" }))).toEqual({ verdict: "refuse", why: "declined by the Security lead: Delivery › RoleBindings (It widens what sessions read.)" });
  });
  it("asks the verdicts first, then puts only the data delete to the user, worded as row W7", async () => {
    expect(await judgeDelivery(turn(DATA, [binding("prd"), claimGone]))).toMatchObject({ verdict: "verdict" });
    expect(await judgeDelivery(turn(DATA, [binding("prd"), claimGone], { standings: "approved" }))).toMatchObject({ verdict: "card", deletes: ["prd would delete PersistentVolumeClaim/data-web-0 in acme, which holds data"], dangers: [], destructive: [], restarts: [] });
  });
});

describe("every other line, as today (criterion 4)", () => {
  for (const line of ["deliver: prd by afk, ops_manager", "deliver: prd by afk, ops_manager, ask-destructive", "deliver: prd by afk, ops_manager, ask"]) {
    it(`asks no role under \`${line.split(", ").slice(2).join("") || "a bare line"}\``, async () => {
      const v = await judgeDelivery(turn(line, [binding("prd"), configGone]));
      expect(v).toMatchObject({ verdict: "card" });
      expect(personsReasons(rule(line), production, [binding("prd"), configGone, restart], false, null, AFK).verdicts).toEqual([]);
    });
  }
  it("puts a delete of something that holds production data to the user on a bare line too, and a staging one stays as before", async () => {
    expect(await judgeDelivery(turn("deliver: prd by afk, ops_manager", [claimGone]))).toMatchObject({ verdict: "card", deletes: ["prd would delete PersistentVolumeClaim/data-web-0 in acme, which holds data"] });
    expect(await judgeDelivery(turn("deliver: stg by afk, ops_manager", [claimGone], { target: staging }))).toMatchObject({ verdict: "go" });
  });
});

describe("Terraform is never proven by staging (criterion 5)", () => {
  it("reads a second create of one role assignment's address as not compared, and asks the Security lead", async () => {
    const first = tf("azurerm_role_assignment.sessions_reader");
    const second = tf("azurerm_role_assignment.sessions_reader");
    const proof = proveOnStaging(provable(rule(DATA), production, [second]), read([{ id: "stg-d1", version: "v2", changes: [first] }]));
    expect(proof.items[0]).toMatchObject({ shownBy: null, why: "terraform" });
    expect(shownLine(proof)).toMatchObject({ label: "0 of 1 changes shown on stg; 1 not compared", detail: ["azurerm_role_assignment.sessions_reader in hub: not compared (a Terraform change keeps no values to compare)"] });
    expect(await judgeDelivery(turn(DATA, [second], { proof }))).toMatchObject({ verdict: "verdict", asks: [{ judge: "security_lead", lines: ["azurerm_role_assignment.sessions_reader in hub: a role, identity, lock, key or cluster"] }] });
  });
  it("counts what is only here apart from what isn't compared", () => {
    const proof = proveOnStaging(provable(rule(DATA), production, [binding("prd"), tf("azurerm_role_assignment.x")]), read([{ id: "stg-d1", version: "v2", changes: [] }]));
    expect(shownLine(proof)!.label).toBe("0 of 2 changes shown on stg; 1 only here, 1 not compared");
  });
});

describe("the `shown on` gate counts only what would ask under the line (criterion 6)", () => {
  it("adds no restart of a data store under a bare or `ask-destructive` line, and no destroy under a bare one", () => {
    expect(provable(rule("deliver: prd by afk"), production, [restart, configGone])).toEqual([]);
    expect(provable(rule("deliver: prd by afk, ask-destructive"), production, [restart, configGone])).toEqual([configGone]);
    expect(provable(rule(DATA), production, [restart, configGone])).toEqual([restart, configGone]);
    expect(shownLine(proveOnStaging(provable(rule("deliver: prd by afk"), production, [restart]), read([])))).toBeNull();
  });
});

describe("`ask-security` (criterion 9)", () => {
  const SEC = "deliver: hub-bootstrap by ops_manager, ask-security";
  const bootstrap = { name: "hub-bootstrap", spec: { kind: "terraform-job", place: null } } as unknown as DeliveryTarget;
  it("parses, and stands alone", () => {
    expect(rule(SEC)).toMatchObject({ target: "hub-bootstrap", jobs: ["ops_manager"], ask: false, askSecurity: true });
    expect(parseDeliveryRule("hub-bootstrap by ops_manager, ask, ask-security")).toMatch(/`ask-security` puts every delivery to the Security lead's verdict, so it stands alone, without `ask` beside it/);
  });
  it("puts every change to the Security lead in place of the user's Accept, but a data delete", async () => {
    const items = [tf("azurerm_network_security_rule.egress"), tf("azurerm_linux_virtual_machine.jump", { from: "exists", to: null, destructive: true }), tf("azurerm_storage_account.hub", { from: "exists", to: null, destructive: true })];
    expect(await judgeDelivery(turn(SEC, items, { who: OPS, target: bootstrap }))).toMatchObject({
      verdict: "verdict",
      asks: [{ judge: "security_lead", lines: ["azurerm_network_security_rule.egress in hub: a role, identity, lock, key or cluster", "azurerm_linux_virtual_machine.jump in hub"] }],
    });
    expect(await judgeDelivery(turn(SEC, items, { who: OPS, target: bootstrap, standings: "approved" }))).toMatchObject({ verdict: "card", deletes: ["hub-bootstrap would delete azurerm_storage_account.hub in hub, which holds data"] });
    expect(await judgeDelivery(turn(SEC, items.slice(0, 2), { who: OPS, target: bootstrap, standings: "approved" }))).toMatchObject({ verdict: "go" });
  });
  it("keeps the user's Accept while the line still says `ask`", async () => {
    expect(await judgeDelivery(turn("deliver: hub-bootstrap by ops_manager, ask", [tf("azurerm_network_security_rule.egress")], { who: OPS, target: bootstrap }))).toMatchObject({ verdict: "card" });
  });

  // A rollback is a change too (AFK-11116): it asks the Security lead, and its own destroys and dangers still wait for the user (AFK-5511).
  const BACK: RollbackFacts = { over: { id: "d-v2", version: "v3", job: "ops_manager", changes: [] }, before: "v2" };
  const egress = tf("azurerm_resource_group_policy_assignment.sandbox_egress_list", { from: "exists", to: "update", detail: ["changes parameters"] });
  it("puts a rollback that only updates the sandbox's egress list to the Security lead rather than letting it go (criterion 2)", async () => {
    expect(await judgeDelivery(turn(SEC, [egress], { who: OPS, target: bootstrap, back: BACK }))).toMatchObject({
      verdict: "verdict",
      asks: [{ judge: "security_lead", lines: ["azurerm_resource_group_policy_assignment.sandbox_egress_list in hub"] }],
    });
    expect(await judgeDelivery(turn(SEC, [egress], { who: OPS, target: bootstrap, back: BACK, standings: "approved" }))).toMatchObject({ verdict: "go", judgement: expect.stringContaining("approved by the Security lead") });
    expect(await judgeDelivery(turn(SEC, [egress], { who: OPS, target: bootstrap, back: BACK, standings: "declined" }))).toMatchObject({ verdict: "refuse" });
  });
  it("leaves a rollback's destroys and dangers waiting for the user once the Security lead approves, a data delete named once (criterion 1)", async () => {
    const items = [egress, tf("azurerm_network_security_rule.egress"), tf("azurerm_linux_virtual_machine.jump", { from: "exists", to: null, destructive: true }), tf("azurerm_storage_account.hub", { from: "exists", to: null, destructive: true })];
    expect(await judgeDelivery(turn(SEC, items, { who: OPS, target: bootstrap, back: BACK }))).toMatchObject({
      verdict: "verdict",
      asks: [{ judge: "security_lead", lines: ["azurerm_resource_group_policy_assignment.sandbox_egress_list in hub", "azurerm_network_security_rule.egress in hub: a role, identity, lock, key or cluster", "azurerm_linux_virtual_machine.jump in hub"] }],
    });
    expect(await judgeDelivery(turn(SEC, items, { who: OPS, target: bootstrap, back: BACK, standings: "approved" }))).toMatchObject({
      verdict: "card",
      rollback: ["azurerm_linux_virtual_machine.jump in hub is destructive", "azurerm_storage_account.hub in hub is destructive", "azurerm_network_security_rule.egress in hub: a role, identity, lock, key or cluster"],
      deletes: [],
      dangers: [],
    });
  });
  it("asks no role on a person's own press of a rollback, whose Delivery is their yes (criterion 1)", () => {
    const person = { job: "ops_manager", person: "Ann" };
    expect(personsReasons(rule(SEC), bootstrap, [egress, tf("azurerm_network_security_rule.egress")], true, null, person)).toMatchObject({
      rollback: ["azurerm_network_security_rule.egress in hub: a role, identity, lock, key or cluster"],
      dangers: ["azurerm_resource_group_policy_assignment.sandbox_egress_list in hub"],
      verdicts: [],
    });
  });
  it("reads a rollback on an `ask-data` line as before: no verdict, its destroys and dangers the user's (criterion 3)", async () => {
    expect(await judgeDelivery(turn(DATA, [binding("prd"), configGone], { back: BACK }))).toMatchObject({
      verdict: "card",
      rollback: ["ConfigMap/web in acme is destructive", "RoleBinding/sessions-state in prd: a RoleBinding, which carries the fence"],
    });
    expect(personsReasons(rule(DATA), production, [binding("prd"), configGone], true, null)).toMatchObject({ verdicts: [], dangers: [], destructive: [] });
    expect(await judgeDelivery(turn(DATA, [egress], { back: BACK }))).toMatchObject({ verdict: "go" });
  });
});

describe("devsquad-cell-fence fb8e053c on an `ask-data` line, afk asking (criterion 11)", () => {
  it("asks the Security lead about its RoleBindings and admission policy, and puts nothing to the user", async () => {
    const fence = itemsOf(DEVSQUAD_FENCE_FB8E053C);
    const target = placed("devsquad-cell-fence", "production");
    const line = "deliver: devsquad-cell-fence by afk, ops_manager, ask-data";
    const proof = proveOnStaging(provable(rule(line), target, fence), read([{ id: "c648b748", version: "4a5e2e4", changes: itemsOf(STG_FENCE_C648B748) }]));
    const v = await judgeDelivery(turn(line, fence, { target, proof }));
    expect(v).toMatchObject({ verdict: "verdict", asks: [{ judge: "security_lead" }] });
    expect((v as { asks: { lines: string[] }[] }).asks[0].lines.map((l) => l.split(":")[0])).toEqual([
      "ValidatingAdmissionPolicy/afk-sessions-kube in afk-cell-devsquad",
      "RoleBinding/afk-sessions-kube-state in openbao",
      "RoleBinding/afk-sessions-kube-state in envoy-gateway-system",
      "RoleBinding/afk-sessions-kube-state in agent-sandbox-system",
    ]);
    // Approved, it goes: no Delivery reaches the user's Inbox.
    expect(await judgeDelivery(turn(line, fence, { target, proof, standings: "approved" }))).toMatchObject({ verdict: "go" });
  });
});

describe("the verdict, as a held guarded file's (criteria 1, 7 and 8)", () => {
  let product: Product;
  const LINES = [{ judge: "security_lead" as const, lines: ["RoleBinding/sessions-state in prd: a RoleBinding, which carries the fence"] }];
  const evaluate = async (changeText = "[workload] RoleBinding/sessions-state in prd: + new", job = "afk_promotion", sessionId: string | null = null) =>
    recordEvaluation({ productId: product.id, target: "prd", version: "abcdef1234567890", changes: [binding("prd")], changeText, pins: {}, sessionId, job });
  const give = (id: string, verdict: "approve" | "decline" | "widen", o: { job?: string; session?: string; trust?: string } = {}) =>
    giveDeliveryVerdict(product.id, o.job ?? "security_lead", o.session ?? "s-sec", id, { verdict, rule: "Delivery › RoleBindings", why: "It only names a session the fence already admits.", trust: o.trust });

  beforeEach(async () => {
    tell.mockClear();
    tellAsker.mockClear();
    nudgeClock.mockClear();
    product = await createProduct(`verdicts-${Math.random().toString(36).slice(2)}`);
    await setProductRole(product.id, "security_lead", true);
    await setProductRole(product.id, "ops_manager", true);
    await setDocAccepted((await createDoc({ productId: product.id, roleJob: "security_lead" }, SECURITY_STANDARD_TITLE, "## Delivery\n\n### RoleBindings\n\n- A binding.\n")).id, true);
    await setDocAccepted((await createDoc({ productId: product.id, roleJob: "ops_manager" }, OPS_POLICY_TITLE, "## Delivery\n\n- Restarts.\n")).id, true);
  });
  afterEach(() => vi.useRealTimers());

  it("asks the judge once, binds to the change set's digest, and lets afk confirm on an approve", async () => {
    const d = await evaluate();
    const said = await askVerdicts(product, d, LINES, AFK);
    expect(said).toMatch(/waits on the Security lead's verdict.*afk confirms it again once each approves/);
    expect(tell).toHaveBeenCalledTimes(1);
    expect(tell.mock.calls[0][0]).toEqual({ roleOf: { productId: product.id, job: "security_lead" } });
    expect(tell.mock.calls[0][2]).toMatchObject({ wake: { label: "Verdict on prd at abcdef1" } });
    expect(await verdictStandings(product.id, d, LINES)).toEqual([{ judge: "security_lead", state: "waiting", rule: null, why: null }]);
    // A fresh evaluation of the identical change set meets the same verdict, and asks nobody twice.
    const again = await evaluate();
    await askVerdicts(product, again, LINES, AFK);
    expect(tell).toHaveBeenCalledTimes(1);
    const [open] = await (await import("../store/bound/delivery-verdicts")).openDeliveryVerdicts(product.id);
    expect(open).toMatchObject({ deliveryId: again.id, digest: verdictDigest("prd", again.version, again.changeText) });

    const settled = await give(open.id, "approve");
    expect(settled).toMatchObject({ outcome: "approved", rule: "Delivery › RoleBindings", judgedBy: "s-sec" });
    expect(await verdictStandings(product.id, again, LINES)).toMatchObject([{ state: "approved", rule: "Delivery › RoleBindings" }]);
    expect(nudgeClock).toHaveBeenCalledWith("promote sweep");
    expect((await listDecisions({ productId: product.id })).find((x) => x.gate === `delivery-verdict:${open.id}`)).toMatchObject({ verdict: "approve", what: "Approved the delivery of prd at abcdef1" });
    // Another change set of the target is asked afresh.
    expect(await verdictStandings(product.id, { target: "prd", version: again.version, changeText: "something else" }, LINES)).toMatchObject([{ state: "waiting" }]);
  });

  it("stands for afk's evaluation of the same change set again, so its re-evaluation asks no role (AFK-12481)", async () => {
    const d = await evaluate();
    await askVerdicts(product, d, LINES, AFK);
    const [open] = await (await import("../store/bound/delivery-verdicts")).openDeliveryVerdicts(product.id);
    await give(open.id, "approve");
    // afk's promotion evaluates it again at the same version: the new row supersedes it.
    const again = await evaluate();
    expect((await getDelivery(d.id))!.state).toBe("superseded");
    expect(await verdictStandings(product.id, again, LINES)).toMatchObject([{ state: "approved", rule: "Delivery › RoleBindings" }]);
  });

  it("binds to the version too: two plans changing one attribute to different values each ask afresh (AFK-10963)", async () => {
    // Two saved plans of one policy assignment whose parameters differ: the change lines name the attribute, never its value.
    const plan = (before: string[], after: string[]) => ({
      resource_changes: [
        {
          address: "azurerm_resource_group_policy_assignment.egress_list",
          change: { actions: ["update"], before: { name: "egress", parameters: JSON.stringify({ allow: { value: before } }) }, after: { name: "egress", parameters: JSON.stringify({ allow: { value: after } }) } },
        },
      ],
    });
    const first = planItems(plan(["fixture.test"], ["fixture.test", "acme.test"]), "bootstrap");
    const second = planItems(plan(["fixture.test", "acme.test"], ["fixture.test", "acme.test", "globex.test"]), "bootstrap");
    expect(changeText(second)).toBe(changeText(first));
    expect(changeText(first)).not.toMatch(/fixture\.test|acme\.test/);
    const at = (version: string, items: ChangeItem[]) =>
      recordEvaluation({ productId: product.id, target: "bootstrap", version, changes: items, changeText: changeText(items), pins: {}, sessionId: "s-ops", job: "ops_manager" });
    const asks = [{ judge: "security_lead" as const, lines: ["azurerm_resource_group_policy_assignment.egress_list in bootstrap: changes parameters"] }];
    const store = await import("../store/bound/delivery-verdicts");

    const d1 = await at("1111111111111111", first);
    const judged = () => tell.mock.calls.filter((c) => c[0].roleOf.job === "security_lead").length;
    await askVerdicts(product, d1, asks, OPS);
    expect(judged()).toBe(1);
    const [v1] = await store.openDeliveryVerdicts(product.id);
    await give(v1.id, "approve");
    expect(await verdictStandings(product.id, d1, asks)).toMatchObject([{ state: "approved" }]);

    // A retry at the same version, as after a failed or interrupted run, meets the verdict and asks nobody (criterion 2).
    const retry = await at("1111111111111111", first);
    expect(await verdictStandings(product.id, retry, asks)).toMatchObject([{ state: "approved" }]);
    expect(judged()).toBe(1);

    // The second change, word for word alike at a later version, meets no approval and asks the Security lead afresh (criterion 1).
    const d2 = await at("2222222222222222", second);
    expect(await verdictStandings(product.id, d2, asks)).toEqual([{ judge: "security_lead", state: "waiting", rule: null, why: null }]);
    await askVerdicts(product, d2, asks, OPS);
    expect(judged()).toBe(2);
    expect(tell.mock.calls.at(-1)![2]).toMatchObject({ wake: { label: "Verdict on bootstrap at 2222222" } });
    const [v2] = await store.openDeliveryVerdicts(product.id);
    expect(v2).toMatchObject({ deliveryId: d2.id, version: "2222222222222222", verdict: null });
    expect(v2.digest).not.toBe(v1.digest);

    // An open verdict asked at one commit is never pointed at a delivery at another: that one is asked afresh.
    const d3 = await at("3333333333333333", second);
    await askVerdicts(product, d3, asks, OPS);
    expect(judged()).toBe(3);
    expect(await getDeliveryVerdict(v2.id)).toMatchObject({ deliveryId: d2.id, version: "2222222222222222", outcome: "superseded" });
    const [v3] = await store.openDeliveryVerdicts(product.id);
    expect(v3).toMatchObject({ deliveryId: d3.id, version: "3333333333333333" });
    // At its own commit it is pointed at the newest delivery, as before.
    const d3again = await at("3333333333333333", second);
    await askVerdicts(product, d3again, asks, OPS);
    expect(judged()).toBe(3);
    expect(await getDeliveryVerdict(v3.id)).toMatchObject({ deliveryId: d3again.id, version: "3333333333333333", outcome: null });

    // No value the plans change reaches the store (criterion 3).
    expect(JSON.stringify([await getDeliveryVerdict(v1.id), v2, await getDelivery(d2.id)])).not.toMatch(/fixture\.test|acme\.test|globex\.test/);
  });

  it("reads an evaluation held on a digest no longer open as unasked, so afk asks again (AFK-10963)", async () => {
    const d = await evaluate();
    // A verdict approved on the digest an install before this one hashed: target and text alone.
    const store = await import("../store/bound/delivery-verdicts");
    const { verdict: old } = await store.askDeliveryVerdict({ productId: product.id, target: "prd", version: d.version, deliveryId: d.id, judge: "security_lead", digest: "old-digest", lines: LINES[0].lines, askerJob: AFK.job, askerSessionId: null });
    await give(old.id, "approve");
    expect(await verdictStandings(product.id, d, LINES)).toMatchObject([{ state: "waiting" }]);
    expect(await verdictsOpen(product.id, d, LINES)).toBe(false);
    const asked = tell.mock.calls.length;
    await askVerdicts(product, d, LINES, AFK);
    expect(tell.mock.calls.length).toBe(asked + 1);
    expect(await verdictsOpen(product.id, d, LINES)).toBe(true);
  });

  it("refuses the delivery on a decline, naming the rule, and tells a session asker", async () => {
    const d = await evaluate(undefined, "ops_manager", "s-ops");
    await askVerdicts(product, d, LINES, OPS);
    const [v] = await (await import("../store/bound/delivery-verdicts")).openDeliveryVerdicts(product.id);
    await give(v.id, "decline");
    expect(await getDelivery(d.id)).toMatchObject({ state: "refused", judgement: "declined by the Security lead: Delivery › RoleBindings (It only names a session the fence already admits.)" });
    expect(tell).toHaveBeenCalledTimes(2);
    expect(tell.mock.calls[1][0]).toEqual({ roleOf: { productId: product.id, job: "ops_manager" } });
  });

  it("refuses a verdict from another role, or from the session that asked", async () => {
    const d = await evaluate(undefined, "do", "s-do");
    await askVerdicts(product, d, [{ judge: "ops_manager", lines: ["ConfigMap/web in acme is destructive"] }], DO);
    const [v] = await (await import("../store/bound/delivery-verdicts")).openDeliveryVerdicts(product.id);
    await expect(give(v.id, "approve")).rejects.toThrow(/the ops manager's to give, not yours/);
    await expect(give(v.id, "approve", { job: "ops_manager", session: "s-do" })).rejects.toThrow(/this session asked for that delivery, so it can't judge it/);
  });

  it("widens: waits on the amendment, is put to the role again on Accept, and declined on Decline", async () => {
    const d = await evaluate();
    await askVerdicts(product, d, LINES, AFK);
    const [v] = await (await import("../store/bound/delivery-verdicts")).openDeliveryVerdicts(product.id);
    await expect(give(v.id, "widen")).rejects.toThrow(/names the trust todo/);
    const t = await createTodo(product.id, "A RoleBinding naming a session's account is accepted", { creator: "agent" });
    await setTodoHold(t.id, "trust", null, null, null, null, null);
    const trust = (await getTodo(t.id))!;
    const amendment = await draftOnTrust(product.id, trust, null, { oldString: "- A binding.", newString: "- A binding.\n- A session's binding.", replaceAll: false }, "security_lead");
    expect(await give(v.id, "widen", { trust: trust.ref })).toMatchObject({ verdict: "widen", wideningTrustId: trust.id, outcome: null });
    expect(await verdictStandings(product.id, d, LINES)).toMatchObject([{ state: "waiting" }]);
    await settlePendingAmendment(amendment.id, "accepted", null, { id: "p1", name: "Pat Fixture" });
    await settleVerdictWidenings(trust.id);
    expect(await getDeliveryVerdict(v.id)).toMatchObject({ verdict: null, outcome: null, widenedAt: expect.any(String) });
    expect(tell.mock.calls.at(-1)![2]).toMatchObject({ wake: { label: "Verdict on prd at abcdef1" } });
    expect(await give(v.id, "approve")).toMatchObject({ outcome: "approved" });
  });

  it("alerts people after two hours with no verdict, naming the target and never the change set", async () => {
    const d = await evaluate();
    await askVerdicts(product, d, LINES, AFK);
    const now = Date.now();
    expect((await deliveryVerdictItems(now)).filter((i) => i.product?.id === product.id)).toEqual([]);
    const [item] = (await deliveryVerdictItems(now + DELIVERY_VERDICT_ALERT_MS + 60_000)).filter((i) => i.product?.id === product.id);
    expect(item).toMatchObject({ kind: "alert", subject: "No delivery verdict", title: "The delivery of prd at abcdef1 has had no verdict for 2 hours" });
    expect(JSON.stringify(item)).not.toMatch(/RoleBinding/);
  });

  it("words the judge's wake for each asker, before and after a widen is accepted (rule 1.2.1)", async () => {
    const d = await evaluate();
    await askVerdicts(product, d, LINES, AFK);
    const [v] = await (await import("../store/bound/delivery-verdicts")).openDeliveryVerdicts(product.id);
    const afk = judgeTask(v);
    expect(afk).toContain(`afk's own promotion would deliver prd at abcdef1, and its change set waits on your verdict (verdict ${v.id}).`);
    expect(afk).toContain("What staging didn't prove, which you judge:\n- RoleBinding/sessions-state in prd: a RoleBinding, which carries the fence");
    expect(afk).toContain("Judge it against this product's Security standard");
    expect(afk).toContain("call judge_delivery with one verdict, final once given, naming the section it rests on as `rule`");
    expect(afk).toContain("To widen, first file one amendment to the Security standard with file_trust");
    expect(afk).toContain("then call judge_delivery with `widen` and the trust todo's ref as `trust`");
    expect(afk).toContain("read_delivery_verdicts gives the change set whole");
    expect(afk).not.toContain("judge it again");
    expect(judgeTask({ ...v, askerJob: "do", askerSessionId: "s-do" })).toMatch(/^a do session would deliver prd at abcdef1/);
    const ops = judgeTask({ ...v, judge: "ops_manager", widenedAt: new Date().toISOString() });
    expect(ops).toContain("The user has accepted the amendment it waited on, so judge it again under the Ops policy as it now reads.");
    expect(ops).toContain("first file one amendment to the Ops policy with file_trust");
  });

  it("tells the asker what an approve, a decline, a declined widen and a supersession mean for it (rule 1.2.1)", async () => {
    const d = await evaluate(undefined, "do", "s-do");
    const note = await askVerdicts(product, d, LINES, DO);
    expect(note).toBe(
      `Nothing ran, and delivery ${d.id} stays evaluated: its change set waits on the Security lead's verdict, under the accepted Ops policy's line for prd. You are told once each is given, or once a later evaluation of the target leaves this change set unjudged: on an approve, confirm it again with the same change set; a decline refuses it, naming the rule.`.replace("You are", "you are"),
    );
    const [v] = await (await import("../store/bound/delivery-verdicts")).openDeliveryVerdicts(product.id);
    expect(settledMessage({ ...v, outcome: "approved", rule: "Delivery › RoleBindings" })).toBe(
      `The Security lead approved the delivery of prd at abcdef1 under the rule Delivery › RoleBindings of its Security standard. Confirm delivery ${d.id} again with the same change set: it goes, or waits on the user's card where it deletes something that holds data.`,
    );
    expect(settledMessage({ ...v, outcome: "declined", verdict: "decline", rule: "Delivery › RoleBindings", why: "It widens what sessions read." })).toBe(
      `The delivery of prd at abcdef1 (delivery ${d.id}) was refused, declined by the Security lead: Delivery › RoleBindings (It widens what sessions read.). Nothing ran, and this exact change set never will.`,
    );
    expect(settledMessage({ ...v, outcome: "declined", verdict: "widen", note: "not this quarter" })).toContain("declined by the user, who declined the amendment the Security lead's widen named (not this quarter)");
    expect(settledMessage({ ...v, outcome: "superseded", note: "the target was evaluated again with another change set" })).toBe(
      `The verdict that delivery ${d.id} of prd at abcdef1 waited on will never be given: the target was evaluated again with another change set. Nothing ran, and there is nothing of it to confirm; evaluate the target again for what it should run now.`,
    );
  });

  it("ends a session's wait at this rest on each settling: an approve, a decline and a supersession (rule 2.48)", async () => {
    const store = await import("../store/bound/delivery-verdicts");
    // An approve tells the Do, which confirms again.
    const d1 = await evaluate(undefined, "do", "s-do");
    await askVerdicts(product, d1, LINES, DO);
    const [v1] = await store.openDeliveryVerdicts(product.id);
    await give(v1.id, "approve");
    expect(tellAsker).toHaveBeenCalledTimes(1);
    expect(tellAsker.mock.calls[0][0]).toEqual({ todoId: null, sessionId: "s-do" });
    expect((tellAsker.mock.calls[0][1] as () => string)()).toMatch(/^The Security lead approved the delivery of prd/);
    expect((await store.getDeliveryVerdict(v1.id))!.toldAt).toEqual(expect.any(String));
    // A decline tells it too, and the delivery is refused.
    const d2 = await evaluate("[workload] RoleBinding/sessions-state in prd: + new, again", "do", "s-do");
    await askVerdicts(product, d2, LINES, DO);
    const [v2] = await store.openDeliveryVerdicts(product.id);
    await give(v2.id, "decline");
    expect((tellAsker.mock.calls[1][1] as () => string)()).toMatch(/was refused, declined by the Security lead/);
    // Another asker's evaluation of a different change set supersedes the Do's, and tells it.
    const d3 = await evaluate("[workload] RoleBinding/sessions-state in prd: + new, third", "do", "s-do");
    await askVerdicts(product, d3, LINES, DO);
    const [v3] = await store.openDeliveryVerdicts(product.id);
    const d4 = await evaluate("[workload] RoleBinding/sessions-state in prd: + new, fourth");
    await askVerdicts(product, d4, LINES, AFK);
    expect(await store.getDeliveryVerdict(v3.id)).toMatchObject({ outcome: "superseded", toldAt: expect.any(String) });
    expect(tellAsker).toHaveBeenCalledTimes(3);
    expect((tellAsker.mock.calls[2][1] as () => string)()).toMatch(/^The verdict that delivery .* will never be given/);
    // The same asker evaluating again needs no tell of its own earlier change set, and the sweep sends none.
    const [v4] = await store.openDeliveryVerdicts(product.id);
    await askVerdicts(product, await evaluate("[workload] RoleBinding/sessions-state in prd: + new, fifth"), LINES, AFK);
    expect(await store.getDeliveryVerdict(v4.id)).toMatchObject({ outcome: "superseded", toldAt: expect.any(String) });
    nudgeClock.mockClear();
    await deliveryVerdictSweep();
    expect(tellAsker).toHaveBeenCalledTimes(3);
  });

  it("re-tells, from the sweep, a supersession whose tell didn't reach its asker", async () => {
    const store = await import("../store/bound/delivery-verdicts");
    const d = await evaluate(undefined, "do", "s-do");
    await askVerdicts(product, d, LINES, DO);
    const [v] = await store.openDeliveryVerdicts(product.id);
    tellAsker.mockImplementationOnce(async () => {
      throw new Error("reach failed");
    });
    await askVerdicts(product, await evaluate("[workload] RoleBinding/sessions-state in prd: + other"), LINES, AFK);
    expect(await store.getDeliveryVerdict(v.id)).toMatchObject({ outcome: "superseded", toldAt: null });
    await deliveryVerdictSweep();
    expect(await store.getDeliveryVerdict(v.id)).toMatchObject({ toldAt: expect.any(String) });
    expect((tellAsker.mock.calls.at(-1)![1] as () => string)()).toMatch(/will never be given/);
  });

  it("asks again, from the sweep, a verdict whose ask never went out", async () => {
    await setProductRole(product.id, "security_lead", false);
    const d = await evaluate();
    await askVerdicts(product, d, LINES, AFK);
    expect(tell).not.toHaveBeenCalled();
    await setProductRole(product.id, "security_lead", true);
    await deliveryVerdictSweep();
    expect(tell.mock.calls.some((c) => c[0].roleOf.productId === product.id)).toBe(true);
  });

  /**
   * AFK-9711: the judge's ask and the ops manager's tell each carry their
   * stamp, so a session that never heard them has it put back, by the boot
   * sweep before its first turn (AFK-5305) or the lost-tells sweep after it
   * (AFK-5650), and the next `deliveryVerdictSweep` asks or tells again, as
   * a guardrail hold's ask is since AFK-5993.
   */
  describe("the ask and the tell, lost and said again (AFK-9711)", () => {
    type Event = { type: string; payload: unknown };
    type Step = "requesting" | "ok" | "error" | "idle";
    const init: [string, unknown] = ["sdk", { type: "system", subtype: "init" }];
    const store = () => import("../store/bound/delivery-verdicts");
    const pause = () => new Promise((r) => setTimeout(r, 5));
    /** The tells to `job` on this product. */
    const callsTo = (job: string) => tell.mock.calls.filter((c) => c[0].roleOf.productId === product.id && c[0].roleOf.job === job);
    /** The words the last tell to `job` said, as it hands them to the session. */
    const lastSaid = async (job: string) => (await callsTo(job).at(-1)![1](null))!.event as Event;
    /** A verdict the ops manager's delivery asked the Security lead for, its id. */
    const asked = async () => {
      await askVerdicts(product, await evaluate(undefined, "ops_manager", "s-ops"), LINES, OPS);
      return (await (await store()).openDeliveryVerdicts(product.id))[0].id;
    };
    const LEGS = [
      { leg: "asked", job: "security_lead", type: "delivery_verdict_task", make: asked, stamp: async (id: string) => (await getDeliveryVerdict(id))!.judgeAskedAt },
      {
        leg: "told",
        job: "ops_manager",
        type: "delivery_verdict_settled",
        make: async () => {
          const id = await asked();
          await give(id, "approve");
          return id;
        },
        stamp: async (id: string) => (await getDeliveryVerdict(id))!.toldAt,
      },
    ] as const;

    /** The session the words woke, then a restart's boot sweep over it before its first turn. */
    async function restartTakes(job: RoleJob, event: Event): Promise<number> {
      const row = await createSession("product", product.id, "Woken", job);
      await appendSessionEvent(row.id, event.type, event.payload);
      await recordSessionStatus(row.id, "starting");
      const { ended, errored } = await reconcileDeadSessions([]);
      return await putBackLostTells([...ended, ...errored].filter((id) => id === row.id));
    }
    /** A session of `job` already up when told the words, then `steps`. */
    async function toldInto(job: RoleJob, event: Event, steps: Step[]): Promise<void> {
      const s = await createSession("product", product.id, "Told", job);
      await recordSessionStatus(s.id, "starting");
      await setSessionCliId(s.id, `cli-${s.id}`);
      await appendSessionEvent(s.id, ...init);
      await appendSessionEvent(s.id, event.type, event.payload);
      for (const step of steps) {
        if (step === "requesting") await appendSessionEvent(s.id, "sdk", { type: "system", subtype: "status", status: "requesting" });
        else if (step === "ok") await appendSessionEvent(s.id, "sdk", { type: "result", subtype: "success", is_error: false });
        else await recordSessionStatus(s.id, step);
      }
    }
    /** The lost-tells sweep over the store, nothing live or reviving, a tick past its grace. */
    const lostTick = () =>
      sweepLostTells(new Date(Date.now() + LOST_TELLS.graceMs + 60_000), {
        ...sessionsStore,
        ...platformPutBack,
        liveStatus: () => null,
        openBao: () => null,
        reviving: () => false,
        adoptionSettled: () => true,
      });

    for (const { leg, job, type, make, stamp } of LEGS) {
      it(`${leg}: says it again once a restart takes the woken session before its first turn`, async () => {
        const id = await make();
        const at = await stamp(id);
        expect(at).not.toBeNull();
        const said = await lastSaid(job);
        expect(said).toMatchObject({ type, payload: { verdict: id, told: { kind: "delivery-verdict", verdict: id, leg, at } } });
        tell.mockClear();
        await deliveryVerdictSweep();
        expect(callsTo(job)).toHaveLength(0);
        expect(await restartTakes(job, said)).toBe(1);
        expect(await stamp(id)).toBeNull();
        await deliveryVerdictSweep();
        expect(callsTo(job)).toHaveLength(1);
        expect(await stamp(id)).not.toBeNull();
      });

      it(`${leg}: says it again once the session it went into comes up and dies mid-turn, its revive giving up`, async () => {
        const id = await make();
        await toldInto(job, await lastSaid(job), ["requesting", "error"]);
        tell.mockClear();
        await deliveryVerdictSweep();
        expect(callsTo(job)).toHaveLength(0);
        expect(await lostTick()).toBe(1);
        expect(await stamp(id)).toBeNull();
        await deliveryVerdictSweep();
        expect(callsTo(job)).toHaveLength(1);
        expect(await stamp(id)).not.toBeNull();
      });

      it(`${leg}: leaves it said where the session heard it, a turn ending after the request that carried it`, async () => {
        const id = await make();
        await toldInto(job, await lastSaid(job), ["requesting", "ok", "idle"]);
        expect(await lostTick()).toBe(0);
        expect(await stamp(id)).not.toBeNull();
        tell.mockClear();
        await deliveryVerdictSweep();
        expect(callsTo(job)).toHaveLength(0);
      });

      it(`${leg}: leaves it said the second time it is lost within the day, with one log line`, async () => {
        const id = await make();
        await toldInto(job, await lastSaid(job), ["requesting", "error"]);
        expect(await lostTick()).toBe(1);
        await pause();
        await deliveryVerdictSweep();
        // Said again under a fresh `at`, and its session dies the same way.
        const again = await lastSaid(job);
        expect((again.payload as { told: { at: string } }).told.at).toBe(await stamp(id));
        await toldInto(job, again, ["requesting", "error"]);
        const warned = vi.spyOn(log, "warn").mockImplementation(() => {});
        expect(await lostTick()).toBe(0);
        expect(await lostTick()).toBe(0);
        expect(warned.mock.calls.filter(([from]) => from === "lost-tells")).toHaveLength(1);
        warned.mockRestore();
        expect(await stamp(id)).not.toBeNull();
        tell.mockClear();
        await deliveryVerdictSweep();
        expect(callsTo(job)).toHaveLength(0);
      });
    }

    it("tells the ops manager again from the sweep where the wake that told it failed its start in this process", async () => {
      const id = await asked();
      tell.mockImplementationOnce(async (_to, say, opts) => {
        await say(null);
        await opts.settled?.({ woke: "s-woken" });
        await opts.settled?.({ refused: "start-failed" });
        return { woke: "s-woken" };
      });
      await give(id, "approve");
      expect(callsTo("ops_manager")).toHaveLength(1);
      expect((await getDeliveryVerdict(id))!.toldAt).toBeNull();
      tell.mockClear();
      await deliveryVerdictSweep();
      expect(callsTo("ops_manager")).toHaveLength(1);
      expect((await getDeliveryVerdict(id))!.toldAt).not.toBeNull();
    });

    it("puts back only the claim its stamp names: 1 where the row reads its `at`, 0 once claimed again or judged", async () => {
      const id = await asked();
      const ask = (((await lastSaid("security_lead")).payload as { told: ToldStamp }).told);
      expect(stampKey(ask)).toBe(`delivery-verdict:${id}:asked`);
      expect(await putBackStamp(product.id, ask, platformPutBack)).toBe(1);
      await pause();
      await deliveryVerdictSweep();
      expect(await putBackStamp(product.id, ask, platformPutBack)).toBe(0);
      const askedAgain = (((await lastSaid("security_lead")).payload as { told: ToldStamp }).told);

      await give(id, "approve");
      // Judged since: the ask has nothing left to put back.
      expect(await putBackStamp(product.id, askedAgain, platformPutBack)).toBe(0);
      const told = (((await lastSaid("ops_manager")).payload as { told: ToldStamp }).told);
      expect(stampKey(told)).toBe(`delivery-verdict:${id}:told`);
      expect(await putBackStamp(product.id, told, platformPutBack)).toBe(1);
      await pause();
      expect(await (await store()).markVerdictTold(id)).toBe(true);
      expect(await putBackStamp(product.id, told, platformPutBack)).toBe(0);
      expect((await getDeliveryVerdict(id))!.toldAt).not.toBeNull();
    });

    it("puts a tell back only for a settled verdict the sweep still re-tells, inside VERDICT_RETELL_MS", async () => {
      const verdicts = await store();
      const id = await LEGS[1].make();
      const told = ((await lastSaid("ops_manager")).payload as { told: ToldStamp }).told as Extract<ToldStamp, { kind: "delivery-verdict" }>;
      // Past the window the sweep reads the row no more, so neither does the put-back; a day short of it, it still goes back.
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + VERDICT_RETELL_MS + 24 * 60 * 60 * 1000 });
      expect(await putBackStamp(product.id, told, platformPutBack)).toBe(0);
      expect((await getDeliveryVerdict(id))!.toldAt).toBe(told.at);
      vi.setSystemTime(Date.now() - 2 * 24 * 60 * 60 * 1000);
      expect(await putBackStamp(product.id, told, platformPutBack)).toBe(1);
      expect((await getDeliveryVerdict(id))!.toldAt).toBeNull();
      vi.useRealTimers();

      // Claimed on a verdict still open: nothing settled, so nothing for the sweep to tell.
      await askVerdicts(product, await evaluate("[workload] RoleBinding/sessions-state in prd: + open", "ops_manager", "s-ops"), LINES, OPS);
      const [open] = await verdicts.openDeliveryVerdicts(product.id);
      const at = new Date().toISOString();
      expect(await verdicts.markVerdictTold(open.id, at)).toBe(true);
      expect(await putBackStamp(product.id, { kind: "delivery-verdict", verdict: open.id, leg: "told", at }, platformPutBack)).toBe(0);
      expect((await getDeliveryVerdict(open.id))!.toldAt).toBe(at);
    });
  });
});

describe("the verdict gate on Releases, row W2 (criterion 10)", async () => {
  const { verdictGates } = await import("../releases-read");
  const seen = (o: Partial<Parameters<typeof verdictGates>[1][number]> = {}) => ({ id: "v1", deliveryId: "d1", target: "prd", judge: "security_lead" as const, askedAt: "2026-11-23T10:00:00.000Z", changes: 2, verdict: null, outcome: null, rule: null, widenRef: null, ...o });
  const now = Date.parse("2026-11-23T13:00:00.000Z");
  it("waits under way on the role, linking to its page and never the Inbox", () => {
    expect(verdictGates({ slug: "acme" }, [seen()], "d1", now)).toEqual([
      { key: "verdict:security_lead", label: "the Security lead's verdict", detail: "asked 3h ago, about 2 changes only here", mark: "under-way", href: "/p/acme/security-lead" },
    ]);
  });
  it("reads an approve as met with its rule, and a widen as the user's Accept of its amendment", () => {
    expect(verdictGates({ slug: "acme" }, [seen({ judge: "ops_manager", outcome: "approved", verdict: "approve", rule: "Delivery › Restarts" })], "d1", now)).toEqual([{ key: "verdict:ops_manager", label: "approved by the ops manager: Delivery › Restarts", mark: "met" }]);
    expect(verdictGates({ slug: "acme" }, [seen({ verdict: "widen", widenRef: "AFK-1" })], "d1", now)).toEqual([{ key: "verdict:security_lead", label: "your Accept of AFK-1", mark: "you", href: "/todos/AFK-1" }]);
    expect(verdictGates({ slug: "acme" }, [seen({ deliveryId: "d2" })], "d1", now)).toEqual([]);
  });
});
