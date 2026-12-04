import { describe, expect, it } from "vitest";
import type { ChangeItem, EvidenceItem } from "../domain/declared-tools";
import type { DeliveryTarget } from "../domain/releases";
import { parseOpsSchedule } from "../ops-schedule";
import type { DeliveryRule, OpsSchedule } from "../ops-schedule-types";
import type { OpsPolicyReading } from "../ops-wakes-types";
import { unmetEvidence, type ChainJudgement } from "./chain";
import {
  dataDeletes,
  deletesData,
  judgeDelivery,
  provable,
  proveOnStaging,
  restartsDataStore,
  sameItem,
  shownLine,
  stagingSoaked,
  type DeliveryFacts,
  type StagingProof,
  type StagingRead,
} from "./gate";
import { parseDeliveryRule } from "./delivery-lines";
import { DEVSQUAD_FENCE_FB8E053C, HUB_DBD4DCA6, STG_FENCE_C648B748, STG_HUB_183AD651, itemsOf } from "./staging-proof.fixture";
import { withStagingProof } from "../releases-read";

/**
 * Proven on staging (AFK-9439; the Security standard's *Staging, promotion
 * and rollback*): which of a production change set's items staging ran
 * identically, the `ask-data` line that lets those ask nobody, the data
 * deletes it never lets through, and the restarts of a data store it adds.
 */

function schedule(block: string): OpsSchedule {
  return parseOpsSchedule(`\`\`\`ops-schedule\n${block}\n\`\`\`\n`)!.schedule;
}
const rule = (line: string): DeliveryRule => schedule(line).deliveries[0];
const accepted = (block: string): OpsPolicyReading => ({ status: "accepted", schedule: schedule(block) }) as unknown as OpsPolicyReading;

const production = { name: "prd", spec: { kind: "helm", place: { installation: "Acme's", rung: "production", group: "acme" } } } as unknown as DeliveryTarget;
const staging = { name: "stg", spec: { kind: "helm", place: { installation: "Acme's staging", rung: "staging", group: "acme" } } } as unknown as DeliveryTarget;

const workload = (what: string, where: string, o: Partial<ChangeItem> = {}): ChangeItem => ({ adapter: "workload", what, where, from: "running", to: "changed", ...o });
const binding = (where: string, subject = "afk-session-do") => workload("RoleBinding/sessions-state", where, { from: null, to: "new", detail: ["+kind: RoleBinding", `+- name: ${subject}`] });
const tf = (what: string, to: string | null, destructive = false): ChangeItem => ({ adapter: "terraform", what, where: "acme", from: "exists", to, ...(destructive ? { destructive: true } : {}) });

const SOAKED = { reads: true, passed: true };
const read = (deliveries: StagingRead["deliveries"], soaked = SOAKED): StagingRead => ({ staging: "stg", deliveries, ...soaked });

describe("parsing `ask-data` (criterion 3)", () => {
  it("reads the word on a deliver line, and leaves the other lines without it", () => {
    expect(rule("deliver: prd by ops_manager, ask-data")).toEqual({ target: "prd", jobs: ["ops_manager"], ask: false, askDestructive: false, askData: true, text: "prd by ops_manager, ask-data" });
    expect(rule("deliver: prd by ops_manager, ask-destructive").askData).toBeUndefined();
  });
  it("refuses it beside `ask` or `ask-destructive`, which already say more", () => {
    expect(parseDeliveryRule("prd by ops_manager, ask, ask-data")).toMatch(/`ask-data` reserves only .* without `ask` beside it/);
    expect(parseDeliveryRule("prd by ops_manager, ask-destructive, ask-data")).toMatch(/without `ask-destructive` beside it/);
  });
});

describe("what holds data (criterion 8)", () => {
  const cases: [string, ChangeItem, boolean][] = [
    ["a claim's delete", workload("PersistentVolumeClaim/data-afk-pg-1", "afk", { to: null, destructive: true }), true],
    ["a volume's delete", workload("PersistentVolume/pv-1", "the cluster", { to: null, destructive: true }), true],
    ["the cluster a database operator runs", workload("Cluster/afk-pg", "afk", { to: null, destructive: true }), true],
    ["a dropped object that takes its claims with it", workload("StatefulSet/openbao", "release openbao", { to: null, destructive: true, detail: ["deletes claim data-openbao-0, and volume pv-9 with it (reclaim policy Delete)"] }), true],
    ["a storage account's delete", tf("azurerm_storage_account.hub", null, true), true],
    ["a bucket's replace", tf("module.logs.aws_s3_bucket.this", "replace", true), true],
    ["a key vault's delete", tf("azurerm_key_vault.hub", null, true), true],
    ["a disk's delete", tf("azurerm_managed_disk.zot", null, true), true],
    ["a backup vault's delete", tf("azurerm_data_protection_backup_vault.hub", null, true), true],
    ["a database's delete", tf("aws_db_instance.main", null, true), true],
    ["a destructive migration", { adapter: "migration", what: "0042_drop_orders", where: "acme", from: null, to: "applied", destructive: true }, true],
    ["a migration that destroys nothing", { adapter: "migration", what: "0043_add_index", where: "acme", from: null, to: "applied" }, false],
    ["a ConfigMap's delete", workload("ConfigMap/afk-hub", "afk", { to: null, destructive: true }), false],
    ["a StatefulSet dropped with no claim", workload("StatefulSet/cache", "release cache", { to: null, destructive: true }), false],
    ["a virtual machine's delete", tf("azurerm_linux_virtual_machine.jump", null, true), false],
    ["an update to a storage account", tf("azurerm_storage_account.hub", "update"), false],
    ["a claim made", workload("PersistentVolumeClaim/data-afk-pg-1", "afk", { from: null, to: "new" }), false],
  ];
  for (const [name, item, holds] of cases) it(`${holds ? "classes" : "doesn't class"} ${name} as a data delete`, () => expect(deletesData(item)).toBe(holds));
  it("words each as the card lists it", () => {
    expect(dataDeletes("prd", [tf("azurerm_storage_account.hub", null, true)])).toEqual(["prd would delete azurerm_storage_account.hub in acme, which holds data"]);
  });
});

describe("what restarts a data store (criterion 9)", () => {
  it("reads a change to a running StatefulSet or to an operator's Cluster as one", () => {
    expect(restartsDataStore(workload("StatefulSet/openbao", "openbao", { detail: ["-        image: openbao:2.4.1", "+        image: openbao:2.4.3"] }))).toBe(true);
    expect(restartsDataStore(workload("Cluster/afk-pg", "afk"))).toBe(true);
  });
  it("reads a new or deleted one, or a Deployment, as none", () => {
    expect(restartsDataStore(workload("StatefulSet/openbao", "openbao", { from: null, to: "new" }))).toBe(false);
    expect(restartsDataStore(workload("StatefulSet/openbao", "openbao", { to: null, destructive: true }))).toBe(false);
    expect(restartsDataStore(workload("Deployment/afk-hub", "afk"))).toBe(false);
  });
  it("makes it provable on a production step, beside dangers and destroys, but never a data delete", () => {
    const items = [workload("StatefulSet/openbao", "openbao"), binding("openbao"), tf("aws_instance.jump", null, true), tf("aws_s3_bucket.logs", null, true), workload("Deployment/afk-hub", "afk")];
    expect(provable(rule("deliver: prd by ops_manager, ask-data"), production, items).map((i) => i.what)).toEqual(["StatefulSet/openbao", "RoleBinding/sessions-state", "aws_instance.jump"]);
    expect(provable(rule("deliver: prd by ops_manager, ask-data"), staging, items)).toEqual([]);
  });
});

describe("what restarts a data store through its operator (AFK-9878)", () => {
  const store = (detail: string[], what = "ObjectStore/afk-backups", where = "afk") => workload(what, where, { detail });
  const cases: [string, ChangeItem, boolean][] = [
    ["the operator's Deployment changed", workload("Deployment/cnpg-cloudnative-pg", "cnpg-system", { detail: ["-        image: ghcr.io/cloudnative-pg/cloudnative-pg:1.30.1", "+        image: ghcr.io/cloudnative-pg/cloudnative-pg:1.30.2"] }), true],
    ["the plugin's Deployment changed", workload("Deployment/barman-cloud", "cnpg-system", { detail: ["-        - --log-level=info", "+        - --log-level=debug"] }), true],
    ["a version move of release cnpg", workload("release cnpg", "cnpg-system", { from: "cloudnative-pg-0.27.0", to: "0.27.1" }), true],
    ["a version move of release barman-cloud", workload("release barman-cloud", "cnpg-system", { from: "plugin-barman-cloud-0.4.0", to: "0.5.0" }), true],
    ["a values reuse of release cnpg", workload("release cnpg", "cnpg-system", { from: "revision 3's values", to: "the values the script gives it" }), true],
    ["another Deployment of the bundle changed", workload("Deployment/cert-manager", "cert-manager", { detail: ["-        image: quay.io/jetstack/cert-manager-controller:v1.19.1", "+        image: quay.io/jetstack/cert-manager-controller:v1.19.2"] }), false],
    ["the operator's first install", workload("release cnpg", "cnpg-system", { from: null, to: "0.27.1" }), false],
    ["a dropped Deployment of the plugin", workload("Deployment/barman-cloud", "release barman-cloud", { to: null, destructive: true }), false],
    ["an ObjectStore's sidecar resources", store(["-          memory: 256Mi", "+          memory: 512Mi"]), true],
    ["an ObjectStore's sidecar env", store(["+    env:", "+    - name: AWS_REGION", "+      value: eu-west-2"]), true],
    ["an ObjectStore's sidecar log level", store(["+    logLevel: debug"]), true],
    ["an ObjectStore's endpoint CA", store(["+      key: ca.crt", "+      name: afk-backups-ca"]), true],
    ["an ObjectStore's retention interval, a key the plugin's sidecar reads", store(["-    retentionPolicyIntervalSeconds: 1800", "+    retentionPolicyIntervalSeconds: 3600"]), true],
    ["an ObjectStore's retention beside its sidecar", store(["-  retentionPolicy: 30d", "+  retentionPolicy: 14d", "-          memory: 256Mi", "+          memory: 512Mi"]), true],
    ["an ObjectStore change with no lines", store([]), true],
    ["the recovery ObjectStore's sidecar, in another namespace", store(["-          cpu: 100m", "+          cpu: 200m"], "ObjectStore/afk-origin", "afk-restore"), true],
    ["an ObjectStore's retention alone", store(["-  retentionPolicy: 30d", "+  retentionPolicy: 14d"]), false],
    ["an ObjectStore's compression, parallelism and jobs", store(["-      compression: gzip", "+      compression: bzip2", "-      maxParallel: 4", "+      maxParallel: 8", "-      jobs: 2", "+      jobs: 4"]), false],
    ["a new ObjectStore", workload("ObjectStore/afk-backups", "afk", { from: null, to: "new" }), false],
  ];
  for (const [name, item, restarts] of cases) it(`reads ${name} as ${restarts ? "a" : "no"} restart`, () => expect(restartsDataStore(item)).toBe(restarts));
  it("makes a release cnpg upgrade provable on a production step under ask-data", () => {
    const items = [workload("release cnpg", "cnpg-system", { from: "cloudnative-pg-0.27.0", to: "0.27.1" }), workload("Deployment/cert-manager", "cert-manager")];
    expect(provable(rule("deliver: prd by ops_manager, ask-data"), production, items).map((i) => i.what)).toEqual(["release cnpg"]);
  });
});

describe("reading staging's change sets (criteria 1, 2 and 7)", () => {
  it("shows an identical item, whatever namespace or cluster it landed in", () => {
    const proof = proveOnStaging([binding("afk-cell-prd")], read([{ id: "stg-d1", version: "v2", changes: [binding("afk-cell-stg")] }]));
    expect(proof.items[0]).toMatchObject({ shownBy: "stg-d1", why: null });
  });
  it("reads an item staging's change set doesn't hold as not in it", () => {
    expect(proveOnStaging([binding("a")], read([{ id: "stg-d1", version: "v2", changes: [] }])).items[0]).toMatchObject({ shownBy: null, why: "absent" });
  });
  it("reads an item that differs in any detail line as differing", () => {
    expect(proveOnStaging([binding("a", "afk-session-chat")], read([{ id: "stg-d1", version: "v2", changes: [binding("a")] }])).items[0]).toMatchObject({ shownBy: null, why: "differs" });
    expect(sameItem(binding("a"), { ...binding("a"), from: "running", to: "changed" })).toBe(false);
  });
  it("reads an item staging took at an earlier commit of the range, where nothing later on staging changed that object", () => {
    const proof = proveOnStaging([binding("a")], read([{ id: "stg-d2", version: "v2", changes: [] }, { id: "stg-d1", version: "v1", changes: [binding("a")] }]));
    expect(proof.items[0]).toMatchObject({ shownBy: "stg-d1" });
  });
  it("reads an earlier identical item as unshown once a later staging delivery changed that object again", () => {
    const proof = proveOnStaging([binding("a")], read([{ id: "stg-d2", version: "v2", changes: [binding("a", "afk-session-chat")] }, { id: "stg-d1", version: "v1", changes: [binding("a")] }]));
    expect(proof.items[0]).toMatchObject({ shownBy: null, why: "differs" });
  });
  it("reads only the lines that read the staging step, and an override passes none of them", () => {
    const line = (key: string, met = true, override = false): EvidenceItem => ({ key, label: key, met, overridable: true, ...(override ? { override: { by: "Ada", reason: "r", at: "t" } } : {}) });
    expect(stagingSoaked([line("step"), line("range")])).toEqual({ reads: false, passed: false });
    expect(stagingSoaked([line("step"), line("soak:rounds"), line("soak:load"), line("watched")])).toEqual({ reads: true, passed: true });
    expect(stagingSoaked([line("soak:rounds"), line("soak:load", false)])).toEqual({ reads: true, passed: false });
    expect(stagingSoaked([line("targets", true, true)])).toEqual({ reads: true, passed: false });
  });
});

describe("the `shown on` gate, as row W1 words it (criterion 10)", () => {
  it("reads every change shown, at staging's delivery of the version", () => {
    const line = shownLine(proveOnStaging([binding("a")], read([{ id: "0097a023-830b", version: "v2", changes: [binding("a")] }])))!;
    expect(line).toEqual({ key: "shown:stg", label: "every change shown on stg at 0097a023", met: true, overridable: false, informs: true, detail: ["RoleBinding/sessions-state in a: shown on stg"] });
  });
  it("counts the changes only here, a line each saying why, and holds nobody's confirming call", () => {
    const line = shownLine(proveOnStaging([binding("a"), binding("b", "x"), workload("StatefulSet/openbao", "openbao")], read([{ id: "stg-d1", version: "v2", changes: [binding("a"), binding("b")] }])))!;
    expect(line.label).toBe("1 of 3 changes shown on stg; 2 only here");
    expect(line.met).toBe(false);
    expect(line.detail).toEqual([
      "RoleBinding/sessions-state in a: shown on stg",
      "RoleBinding/sessions-state in b: only here (differs from staging's)",
      "StatefulSet/openbao in openbao: only here (not in staging's change set)",
    ]);
    expect(unmetEvidence("prd", [line])).toBeNull();
  });
  it("stays unmet where every change was shown but staging's soak hasn't passed", () => {
    expect(shownLine(proveOnStaging([binding("a")], read([{ id: "stg-d1", version: "v2", changes: [binding("a")] }], { reads: true, passed: false })))!.met).toBe(false);
  });
  it("is no gate where the step has no staging step just before it, or nothing is provable", () => {
    expect(shownLine(proveOnStaging([binding("a")], null))).toBeNull();
    expect(shownLine(proveOnStaging([], read([])))).toBeNull();
  });
  it("joins a kept judgement from the delivery's own record, replacing an older one", () => {
    const shown: EvidenceItem = { key: "shown:stg", label: "every change shown on stg at abcd1234", met: true, overridable: false, informs: true };
    const kept: EvidenceItem[] = [{ key: "step", label: "passed stg", met: true, overridable: false }, { ...shown, label: "old" }];
    expect(withStagingProof(kept, { evidence: [shown] })).toEqual([kept[0], shown]);
    expect(withStagingProof(kept.slice(0, 1), null)).toEqual(kept.slice(0, 1));
  });
});

describe("the turn phase on each line (criteria 3 to 9)", () => {
  type Turn = Extract<DeliveryFacts, { phase: "turn" }>;
  const DO = { sessionId: "sess-ops", job: "ops_manager" };
  const PERSON = { sessionId: null, job: null, person: "Ada Okafor" };
  const step = (proof: StagingProof | null) => ({ chain: { chain: { name: "acme", spec: { artefact: "backend", steps: [] } } } as unknown as ChainJudgement, evidence: [], proof });
  const turn = (line: string, items: ChangeItem[], proof: StagingProof | null, o: { who?: Turn["who"]; target?: DeliveryTarget } = {}): Turn => ({
    phase: "turn",
    product: { name: "Acme" },
    who: o.who ?? DO,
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
    step: async () => step(proof),
    rollback: async () => null,
  });
  const proofOf = (items: ChangeItem[], stagingItems: ChangeItem[], soaked = SOAKED) => proveOnStaging(provable(rule(DATA), production, items), read([{ id: "stg-d1", version: "v2", changes: stagingItems }], soaked));
  const DATA = "deliver: prd by ops_manager, ask-data";
  // A change that sets no image: an image swap on OpenBao is a Delivery danger of its own (AFK-9593, narrowing AFK-9722).
  const restart = workload("StatefulSet/openbao", "openbao", { detail: ["+          value: debug"] });

  it("lets a change set whose every danger, destroy and restart staging proved go with no card", async () => {
    const jump = workload("ConfigMap/jump", "acme", { to: null, destructive: true });
    const items = [binding("prd"), restart, jump];
    const v = await judgeDelivery(turn(DATA, items, proofOf(items, [binding("stg"), restart, jump])));
    expect(v).toMatchObject({ verdict: "go" });
    expect((v as { judgement: string }).judgement).toMatch(/; proven on stg, so it asked nobody: RoleBinding\/sessions-state in prd; StatefulSet\/openbao in openbao; ConfigMap\/jump in acme$/);
  });
  it("asks the Security lead's verdict on a danger staging's change set doesn't hold, not the user's card (AFK-9443)", async () => {
    const items = [binding("prd")];
    expect(await judgeDelivery(turn(DATA, items, proofOf(items, [])))).toMatchObject({ verdict: "verdict", asks: [{ judge: "security_lead", lines: ["RoleBinding/sessions-state in prd: a RoleBinding, which carries the fence"] }] });
  });
  it("asks the Security lead's verdict on a danger that differs in a detail line", async () => {
    const items = [binding("prd", "afk-session-chat")];
    expect(await judgeDelivery(turn(DATA, items, proofOf(items, [binding("stg")])))).toMatchObject({ verdict: "verdict", asks: [{ judge: "security_lead" }] });
  });
  it("puts an unproven restart of a data store a session asks for on the card, and words it", async () => {
    expect(await judgeDelivery(turn(DATA, [restart], proofOf([restart], [])))).toMatchObject({ verdict: "card", restarts: ["StatefulSet/openbao in openbao restarts a data store"], dangers: [], destructive: [] });
  });
  it("puts a data delete on the card whatever staging showed", async () => {
    const gone = tf("azurerm_storage_account.hub", null, true);
    expect(await judgeDelivery(turn(DATA, [gone], proofOf([gone], [gone])))).toMatchObject({ verdict: "card", deletes: ["prd would delete azurerm_storage_account.hub in acme, which holds data"], destructive: [] });
  });
  it("proves nothing where staging's soak hasn't passed, or no soak or watch reads it", async () => {
    const items = [binding("prd")];
    expect(await judgeDelivery(turn(DATA, items, proofOf(items, [binding("stg")], { reads: true, passed: false })))).toMatchObject({ verdict: "verdict" });
    expect(await judgeDelivery(turn(DATA, items, proofOf(items, [binding("stg")], { reads: false, passed: false })))).toMatchObject({ verdict: "verdict" });
  });
  it("proves nothing where the target has no staging step just before it, and says so", async () => {
    const items = [binding("prd")];
    const v = await judgeDelivery(turn(DATA, items, proveOnStaging(provable(rule(DATA), production, items), null)));
    expect(v).toMatchObject({ verdict: "verdict" });
    expect((v as { judgement: string }).judgement).toMatch(/prd has no staging step just before it, so staging proved none of its changes$/);
  });
  it("lets a destroy on a staging step go with no card, and reads no restart there (AFK-9875)", async () => {
    const items = [tf("aws_instance.jump", null, true), restart];
    expect(await judgeDelivery(turn(DATA, items, null, { target: staging }))).toMatchObject({ verdict: "go" });
  });
  it("still puts a proven destroy on the card under `ask-destructive` (criterion 5)", async () => {
    const gone = tf("aws_instance.jump", null, true);
    expect(await judgeDelivery(turn("deliver: prd by ops_manager, ask-destructive", [gone], proofOf([gone], [gone])))).toMatchObject({ verdict: "card", destructive: ["aws_instance.jump in acme is destructive"] });
  });
  it("still puts a proven danger on the card on a bare line, and never asks of a restart there", async () => {
    const items = [binding("prd")];
    expect(await judgeDelivery(turn("deliver: prd by ops_manager", items, proofOf(items, [binding("stg")])))).toMatchObject({ verdict: "card", dangers: [expect.stringMatching(/^RoleBinding/)] });
    expect(await judgeDelivery(turn("deliver: prd by ops_manager", [restart], proofOf([restart], [])))).toMatchObject({ verdict: "go" });
  });
  it("lets a person's press deliver a target whose line carries `ask-data` (criterion 6)", async () => {
    expect(
      await judgeDelivery({
        phase: "confirm",
        product: { name: "Acme" },
        who: PERSON,
        carriedMatches: true,
        killSwitch: async () => "the kill switch is engaged",
        target: async () => production,
        policy: async () => accepted(DATA),
        reviewedMain: async () => null,
        chains: async () => [],
      }),
    ).toMatchObject({ verdict: "go" });
    const items = [binding("prd")];
    expect(await judgeDelivery(turn(DATA, items, proofOf(items, []), { who: PERSON }))).toMatchObject({ verdict: "card" });
  });
});

describe("real change sets (criterion 11)", () => {
  it("reads nothing provable in hub dbd4dca6 or stg-hub 183ad651, so `ask-data` lets it go and shows no gate", async () => {
    const hub = itemsOf(HUB_DBD4DCA6);
    expect(hub.filter((i) => i.adapter === "workload").map((i) => i.what)).toEqual(["DaemonSet/afk-hub-prepull", "Deployment/afk-hub"]);
    expect(provable(rule("deliver: prd by ops_manager, ask-data"), production, hub)).toEqual([]);
    expect(provable(rule("deliver: prd by ops_manager, ask-data"), production, itemsOf(STG_HUB_183AD651))).toEqual([]);
    const proof = proveOnStaging(provable(rule("deliver: prd by ops_manager, ask-data"), production, hub), read([{ id: "183ad651", version: "d79021c", changes: itemsOf(STG_HUB_183AD651) }]));
    expect(shownLine(proof)).toBeNull();
  });
  it("reads devsquad-cell-fence fb8e053c's RoleBindings and admission policy as only here against stg-cell-fence's range", () => {
    const fence = itemsOf(DEVSQUAD_FENCE_FB8E053C);
    const asking = provable(rule("deliver: prd by ops_manager, ask-data"), production, fence);
    expect(asking.map((i) => `${i.what} in ${i.where}`)).toEqual([
      "ValidatingAdmissionPolicy/afk-sessions-kube in afk-cell-devsquad",
      "RoleBinding/afk-sessions-kube-state in openbao",
      "RoleBinding/afk-sessions-kube-state in envoy-gateway-system",
      "RoleBinding/afk-sessions-kube-state in agent-sandbox-system",
    ]);
    const proof = proveOnStaging(
      asking,
      read([
        { id: "0097a023", version: "58b7c80", changes: [] },
        { id: "f5f1f3a5", version: "2e7aae4", changes: [] },
        { id: "c648b748", version: "4a5e2e4", changes: itemsOf(STG_FENCE_C648B748) },
      ]),
    );
    expect(proof.items.every((p) => p.shownBy === null && p.why === "absent")).toBe(true);
    expect(shownLine(proof)!.label).toBe("0 of 4 changes shown on stg; 4 only here");
  });
});
