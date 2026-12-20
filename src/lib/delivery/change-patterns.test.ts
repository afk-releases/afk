import { describe, expect, it } from "vitest";
import type { ChangeItem, EvidenceItem } from "../domain/declared-tools";
import type { ChangePattern } from "../domain/delivery-chains";
import type { DeliveryTarget } from "../domain/releases";
import { parseOpsSchedule } from "../ops-schedule";
import type { DeliveryRule } from "../ops-schedule-types";
import { chainSpecSchema, type ChainJudgement } from "./chain";
import { dangersOf, judgeDelivery, keptLine, patternMatches, personsReasons, provable, type DeliveryFacts } from "./gate";
import { requestsItem, reuseItem } from "./helm";
import { approvalWorded } from "../approval-words";

/**
 * A chain step's `changes` patterns, a raised request and a fence
 * workload's new image, as the judge reads them (AFK-9593): what a change
 * set keeps for the user on every line, what only the ops manager or the
 * user judges, and what the Security lead does.
 */

const rule = (line: string): DeliveryRule => parseOpsSchedule(`\`\`\`ops-schedule\ndeliver: ${line}\n\`\`\`\n`)!.schedule.deliveries[0];
const placed = (rung: "staging" | "production"): DeliveryTarget => ({ name: "prd", spec: { kind: "helm", repo: "afk", script: "deploy/cell/install.sh fixture", place: { installation: "Acme's", rung, group: "acme" } } }) as unknown as DeliveryTarget;
const PRD = placed("production");
const NS = "afk-cell-fixture";

/** A new LoadBalancer Service, as `parseKubectlDiff` reads one from kubectl diff. */
const LB: ChangeItem = { adapter: "workload", what: "Service/afk-ingress", where: NS, from: null, to: "new", detail: ["+apiVersion: v1", "+kind: Service", "+  type: LoadBalancer"] };
const POOL = reuseItem({ namespace: NS, release: "afk-cell", revision: 98, keys: "chart.version,pool.node.memory" });
const CUT = reuseItem({ namespace: NS, release: "afk-cell", revision: 98, keys: "a.b,c.d,and 23 more" });
const RAISED = requestsItem({ what: "Deployment/afk-cell-agent", lines: ["container agent: memory 512Mi → 1Gi"] }, NS);
const GATEWAY: ChangeItem = { adapter: "workload", what: "Deployment/afk-gateway", where: NS, from: "running", to: "changed", detail: ["-        image: zot.fixture/envoy@sha256:aa", "+        image: zot.fixture/envoy@sha256:bb"] };
const BASE: ChangePattern[] = [{ kind: "Service", line: "LoadBalancer" }, { key: "pool.*" }];

describe("a chain step's changes gate", () => {
  const spec = (match: unknown) => ({ artefact: "the fence", steps: [{ target: "stg", gates: [{ gate: "changes", match }] }, { target: "prd", gates: [{ gate: "changes", match }] }] });
  it("parses on any step, staging included, and refuses a pattern that names nothing", () => {
    expect(chainSpecSchema.safeParse(spec(BASE)).success).toBe(true);
    expect(chainSpecSchema.safeParse(spec([{}])).success).toBe(false);
    expect(chainSpecSchema.safeParse(spec([])).success).toBe(false);
    expect(chainSpecSchema.safeParse(spec([{ kind: "Service", typo: "x" }])).success).toBe(false);
  });

  it("names an item by kind, name, values key and detail line, every given field holding", () => {
    expect(patternMatches({ kind: "Service", line: "LoadBalancer" }, LB)).toBe(true);
    expect(patternMatches({ kind: "Service", line: "NodePort" }, LB)).toBe(false);
    expect(patternMatches({ kind: "Serv*", name: "afk-*" }, LB)).toBe(true);
    expect(patternMatches({ kind: "Deployment" }, LB)).toBe(false);
    expect(patternMatches({ key: "pool.*" }, POOL)).toBe(true);
    expect(patternMatches({ key: "pool.*" }, reuseItem({ namespace: NS, release: "afk-cell", revision: 98, keys: "chart.version" }))).toBe(false);
    // A key list cut short may hide the key, so it matches (failing closed).
    expect(patternMatches({ key: "pool.*" }, CUT)).toBe(true);
    expect(patternMatches({ key: "pool.*" }, LB)).toBe(false);
    // A Terraform address reads its resource type and name.
    const lb: ChangeItem = { adapter: "terraform", what: "module.cell.azurerm_lb.main[0]", where: "acme/prd", from: "exists", to: "update" };
    expect(patternMatches({ kind: "azurerm_lb", name: "main" }, lb)).toBe(true);
    expect(patternMatches({}, LB)).toBe(false);
  });

  // Each line is stored on the Delivery for every reader, so it names none (AFK-14591).
  it("keeps a matched item for the user on every line, whatever staging proved and whatever a role says", () => {
    const proof = { read: { staging: "stg", deliveries: [{ id: "d-stg", version: "v1", changes: [LB] }], reads: true, passed: true }, items: [{ item: LB, shownBy: "d-stg", why: null }] };
    for (const line of ["prd by afk, ask-data", "prd by ops_manager", "prd by ops_manager, ask-destructive", "prd by do, ask", "prd by ops_manager, ask-security"]) {
      const r = personsReasons(rule(line), PRD, [LB, POOL], false, proof, { job: "afk_promotion" }, BASE);
      expect(r.kept).toEqual([
        "prd would add Service/afk-ingress in afk-cell-fixture, which the chain keeps for a Production approver's approval (kind Service, line LoadBalancer)",
        "prd would change release afk-cell in afk-cell-fixture, which the chain keeps for a Production approver's approval (key pool.*)",
      ]);
    }
    // A rollback reads the same.
    expect(personsReasons(rule("prd by ops_manager"), PRD, [LB], true, null, null, BASE).kept).toHaveLength(1);
    // A step with no patterns keeps nothing.
    expect(personsReasons(rule("prd by afk, ask-data"), PRD, [LB], false, proof, { job: "afk_promotion" }).kept).toEqual([]);
  });

  // Stored once in the judgement for every reader, so it names none: *your approval* was wrong to a reader who isn't a Production approver (AFK-14591).
  it("words the step's gate as row W1 words a gate, naming no reader, and informs rather than holds", () => {
    expect(keptLine([], [LB])).toBeNull();
    expect(keptLine(BASE, [GATEWAY])).toMatchObject({ key: "changes", label: "no change needs a Production approver's approval", met: true, informs: true });
    expect(keptLine(BASE, [LB, GATEWAY])).toMatchObject({ label: "a Production approver's approval: Service/afk-ingress in afk-cell-fixture", met: false, informs: true, detail: ["Service/afk-ingress in afk-cell-fixture: needs a Production approver's approval (kind Service, line LoadBalancer)"] });
    expect(keptLine(BASE, [LB, POOL, GATEWAY])).toMatchObject({ label: "2 of 3 changes need a Production approver's approval" });
  });

  // gate.ts holds the stored phrase apart from approval-words.ts, so each reader's wording is read against keptLine's own output (AFK-14591).
  it("stores words each reader's cut rewords, in the label, the detail and each kept line", () => {
    const gate = keptLine(BASE, [LB, GATEWAY])!;
    const lines = [gate.label, ...(gate.detail ?? []), keptLine(BASE, [GATEWAY])!.label, ...personsReasons(rule("prd by ops_manager"), PRD, [LB], false, null, null, BASE).kept];
    expect(lines.map((l) => approvalWorded(l, "your"))).toEqual([
      "your approval: Service/afk-ingress in afk-cell-fixture",
      "Service/afk-ingress in afk-cell-fixture: needs your approval (kind Service, line LoadBalancer)",
      "no change needs your approval",
      "prd would add Service/afk-ingress in afk-cell-fixture, which the chain keeps for your approval (kind Service, line LoadBalancer)",
    ]);
  });
});

describe("a raised request", () => {
  it("is never provable, and carries no danger", () => {
    expect(dangersOf(RAISED)).toEqual([]);
    expect(provable(rule("prd by afk, ask-data"), PRD, [RAISED])).toEqual([]);
  });

  it("goes to the ops manager's verdict on an ask-data production step where afk asks, and to the user where a session asks", () => {
    const line = "Deployment/afk-cell-agent in afk-cell-fixture raises its requests: container agent: memory 512Mi → 1Gi";
    expect(personsReasons(rule("prd by afk, ask-data"), PRD, [RAISED], false, null, { job: "afk_promotion" })).toMatchObject({ requests: [], verdicts: [{ judge: "ops_manager", lines: [line] }] });
    expect(personsReasons(rule("prd by ops_manager, ask-data"), PRD, [RAISED], false, null, { job: "ops_manager" })).toMatchObject({ requests: [line], verdicts: [] });
    // Staging's own room is its own, and no other line asks anything new.
    expect(personsReasons(rule("prd by afk, ask-data"), placed("staging"), [RAISED], false, null, { job: "afk_promotion" })).toMatchObject({ requests: [], verdicts: [] });
    expect(personsReasons(rule("prd by ops_manager"), PRD, [RAISED], false, null, { job: "ops_manager" })).toMatchObject({ requests: [], verdicts: [], dangers: [] });
  });
});

describe("a fence workload's new image (narrowing AFK-9594)", () => {
  it("is a Delivery danger on each workload the standard's line names (narrowings AFK-9594 and AFK-9722), and nowhere else", () => {
    expect(dangersOf(GATEWAY)).toEqual(["Deployment/afk-gateway in afk-cell-fixture: a new image on a workload that holds the fence"]);
    // A cell's resolver and fenced BuildKit, by kind and name.
    for (const what of ["Deployment/afk-dns", "PodTemplate/buildkit-fenced", "PodTemplate/buildkit-fenced-sandboxed"]) expect(dangersOf({ ...GATEWAY, what }), what).toHaveLength(1);
    // The door's controller, the CA's holder and its webhook and injector, the Secrets' reach and its webhook, and OpenBao, by namespace.
    const held: [string, string][] = [
      ["Deployment/envoy-gateway", "envoy-gateway-system"],
      ["Deployment/cert-manager", "cert-manager"],
      ["Deployment/cert-manager-webhook", "cert-manager"],
      ["Deployment/cert-manager-cainjector", "cert-manager"],
      ["Deployment/external-secrets", "external-secrets"],
      ["Deployment/external-secrets-webhook", "external-secrets"],
      ["Deployment/external-secrets-cert-controller", "external-secrets"],
      ["StatefulSet/openbao", "openbao"],
    ];
    for (const [what, where] of held) expect(dangersOf({ ...GATEWAY, what, where }), what).toEqual([`${what} in ${where}: a new image on a workload that holds the fence`]);
    // The door's proxy image, set or dropped on its EnvoyProxy.
    const door: ChangeItem = { adapter: "workload", what: "EnvoyProxy/afk-hub-door", where: "afk", from: "running", to: "changed", detail: ["+          image: docker.io/envoyproxy/envoy:distroless-v1.36.2"] };
    expect(dangersOf(door)).toEqual(["EnvoyProxy/afk-hub-door in afk: sets the door's proxy image, which holds the fence"]);
    expect(dangersOf({ ...door, detail: ["-          image: docker.io/envoyproxy/envoy:distroless-v1.36.2"] })).toHaveLength(1);
    expect(dangersOf({ ...door, detail: ["+        replicas: 2"] })).toEqual([]);
    // The agent, Zot and the open BuildKit hold no fence; a change that sets no image is none either.
    for (const what of ["Deployment/afk-cell-agent", "Deployment/zot", "Deployment/buildkit"]) expect(dangersOf({ ...GATEWAY, what }), what).toEqual([]);
    expect(dangersOf({ ...GATEWAY, what: "ConfigMap/cert-manager", where: "cert-manager" })).toEqual([]);
    expect(dangersOf({ ...GATEWAY, detail: ["+        replicas: 3"] })).toEqual([]);
  });

  it("takes the Security lead's verdict unproven on an ask-data line, and the user's card under a bare one", () => {
    expect(personsReasons(rule("prd by afk, ask-data"), PRD, [GATEWAY], false, null, { job: "afk_promotion" }).verdicts).toEqual([{ judge: "security_lead", lines: [expect.stringContaining("a new image on a workload that holds the fence")] }]);
    expect(personsReasons(rule("prd by ops_manager"), PRD, [GATEWAY], false, null, { job: "ops_manager" }).dangers).toHaveLength(1);
    // Proven on staging, it goes.
    const proof = { read: { staging: "stg", deliveries: [{ id: "d-stg", version: "v1", changes: [GATEWAY] }], reads: true, passed: true }, items: [{ item: GATEWAY, shownBy: "d-stg", why: null }] };
    expect(personsReasons(rule("prd by afk, ask-data"), PRD, [GATEWAY], false, proof, { job: "afk_promotion" })).toMatchObject({ dangers: [], verdicts: [] });
  });
});

describe("the turn, with a step's changes gate", () => {
  type Turn = Extract<DeliveryFacts, { phase: "turn" }>;
  // Staging ran the same items, and its soak passed.
  const shown = (items: ChangeItem[]) => ({ read: { staging: "stg", deliveries: [{ id: "d-stg", version: "v1", changes: items }], reads: true, passed: true }, items: items.map((item) => ({ item, shownBy: "d-stg", why: null })) });
  const stepWith = (match: ChangePattern[], proven: ChangeItem[] = [], evidence: EvidenceItem[] = []) => ({
    chain: { chain: { name: "cell-fences", spec: { artefact: "the fence", steps: [{ target: "stg", gates: [] }, { target: "prd", gates: [{ gate: "changes", match }] }] } } } as unknown as ChainJudgement,
    evidence,
    proof: proven.length ? shown(proven) : null,
  });
  const turn = (o: { rule: string; who?: Turn["who"]; items: ChangeItem[]; step?: ReturnType<typeof stepWith>; verdicts?: Turn["verdicts"] }): Turn => ({
    phase: "turn",
    product: { name: "Acme" },
    who: o.who ?? { sessionId: null, job: "afk_promotion" },
    rule: rule(o.rule),
    target: PRD,
    schedule: parseOpsSchedule(`\`\`\`ops-schedule\ndeliver: ${o.rule}\n\`\`\`\n`)!.schedule,
    items: o.items,
    cardSurface: true,
    version: "abc1234",
    earlier: async () => [],
    killSwitch: async () => null,
    moved: async () => false,
    toolCalls: async () => null,
    step: async () => o.step ?? stepWith(BASE),
    rollback: async () => null,
    ...(o.verdicts ? { verdicts: o.verdicts } : {}),
    at: new Date("2026-11-23T12:00:00.000Z"),
  });

  it("puts a kept change on the user's card as its reason, on an ask-data line afk names, though staging ran it", async () => {
    expect(await judgeDelivery(turn({ rule: "prd by afk, ask-data", items: [LB], step: stepWith(BASE, [LB]) }))).toMatchObject({
      verdict: "card",
      kept: ["prd would add Service/afk-ingress in afk-cell-fixture, which the chain keeps for a Production approver's approval (kind Service, line LoadBalancer)"],
      judgement: expect.stringContaining("changes its chain step keeps for the user: prd would add Service/afk-ingress"),
    });
  });

  it("names it on a line that reserves every delivery too, and asks nothing where no pattern matches", async () => {
    expect(await judgeDelivery(turn({ rule: "prd by do, ask", who: { sessionId: "s", job: "do" }, items: [POOL] }))).toMatchObject({ verdict: "card", kept: [expect.stringContaining("(key pool.*)")] });
    const config: ChangeItem = { adapter: "workload", what: "ConfigMap/afk-dns", where: NS, from: "running", to: "changed", detail: ["+  Corefile: x"] };
    expect(await judgeDelivery(turn({ rule: "prd by afk, ask-data", items: [config] }))).toMatchObject({ verdict: "go" });
  });

  it("waits on a role's verdict first, and still keeps the change for the user once it approves", async () => {
    expect(await judgeDelivery(turn({ rule: "prd by afk, ask-data", items: [LB, GATEWAY], step: stepWith(BASE, [LB]) }))).toMatchObject({ verdict: "verdict", asks: [{ judge: "security_lead" }] });
    const approved: Turn["verdicts"] = async (asks) => asks.map((a) => ({ judge: a.judge, state: "approved", rule: "the fence's images are afk's own", why: null }));
    expect(await judgeDelivery(turn({ rule: "prd by afk, ask-data", items: [LB, GATEWAY], step: stepWith(BASE, [LB]), verdicts: approved }))).toMatchObject({ verdict: "card", kept: [expect.stringContaining("Service/afk-ingress")] });
  });

  it("puts a session's raised request on the user's card under ask-data", async () => {
    expect(await judgeDelivery(turn({ rule: "prd by ops_manager, ask-data", who: { sessionId: "s", job: "ops_manager" }, items: [RAISED], step: stepWith([]) }))).toMatchObject({
      verdict: "card",
      requests: ["Deployment/afk-cell-agent in afk-cell-fixture raises its requests: container agent: memory 512Mi → 1Gi"],
      kept: [],
    });
  });
});
