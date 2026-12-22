import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseInstallOutput, removalItem, removesPin, type Removal } from "./helm";

/**
 * deploy/cell/install.sh against a cell its installation marks retired
 * (AFK-4994): diff names every removal, apply deletes what the judged
 * delivery pinned in the order that keeps the agent fenced, and check
 * proves nothing of the cell is left. The real script runs against a
 * stand-in cluster (cell-retire-cluster.py), one JSON world that kubectl
 * and helm both read and change, beside another cell and the hub's own.
 */
const ROOT = path.join(__dirname, "../../..");
const INSTALL = path.join(ROOT, "deploy/cell/install.sh");
const FAKE = path.join(__dirname, "cell-retire-cluster.py");

const dir = mkdtempSync(path.join(tmpdir(), "cell-retire-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const bin = path.join(dir, "bin");
mkdirSync(bin);
for (const tool of ["kubectl", "helm"]) {
  writeFileSync(path.join(bin, tool), `#!/usr/bin/env bash\nexec python3 -I "${FAKE}" ${tool} "$@"\n`);
  chmodSync(path.join(bin, tool), 0o755);
}
const cell = path.join(dir, "cells", "fixture");
mkdirSync(cell, { recursive: true });
writeFileSync(path.join(cell, "values.yaml"), "name: fixture\n");
writeFileSync(path.join(cell, "cell.env"), "CELL_NAME=fixture\nCELL_KUBE_CONTEXT=shared\nHUB_KUBE_CONTEXT=shared\nCELL_VALUES=values.yaml\nCELL_RETIRED=true\n");

const fixture = { "afk.dev-squad.com/cell": "fixture" };
const devsquad = { "afk.dev-squad.com/cell": "devsquad" };
type Obj = { kind: string; name: string; namespace?: string; labels?: Record<string, string> };
const agentRole: Obj = { kind: "ClusterRole", name: "afk-cell-fixture-agent", labels: fixture };
const fencePolicy: Obj = { kind: "ValidatingAdmissionPolicy", name: "afk-cell-fixture-fence", labels: fixture };
const agent: Obj = { kind: "Deployment", name: "afk-cell-agent", namespace: "afk-cell-fixture", labels: fixture };
// Made by the agent, not a release: still the cell's.
const doClass: Obj = { kind: "PriorityClass", name: "afk-cell-fixture-do", labels: fixture };
const sessionsRole: Obj = { kind: "ClusterRole", name: "afk-sessions-kube", labels: { "afk.dev-squad.com/sessions-kube": "true" } };
const otherAgent: Obj = { kind: "Deployment", name: "afk-cell-agent", namespace: "afk-cell-devsquad", labels: devsquad };
const otherRole: Obj = { kind: "ClusterRole", name: "afk-cell-devsquad-agent", labels: devsquad };

/** The shared cluster: the fixture cell to retire, Dev Squad's cell, and the hub's own. */
const world = () => ({
  namespaces: {
    afk: {},
    "afk-deliver-cell": {},
    "afk-sessions-kube": { "afk.dev-squad.com/sessions-kube": "true" },
    "afk-cell-fixture": fixture,
    "fixture-target": fixture,
    "fixture-other-client": fixture,
    "fixture-other-client-sessions": fixture,
    "afk-cell-devsquad": devsquad,
  } as Record<string, Record<string, string>>,
  delivered: ["afk-cell-fixture", "afk-cell-devsquad"],
  objects: [agentRole, fencePolicy, agent, doClass, sessionsRole, otherAgent, otherRole] as Obj[],
  claims: [
    { namespace: "afk-cell-fixture", name: "afk-cell-keeps", size: "32Gi" },
    { namespace: "afk-cell-fixture", name: "zot-data", size: "30Gi" },
    { namespace: "fixture-other-client-sessions", name: "warm", size: "1Gi" },
    { namespace: "afk-cell-devsquad", name: "zot-data", size: "30Gi" },
  ],
  volumes: [
    { name: "pv-keeps", claim: { namespace: "afk-cell-fixture", name: "afk-cell-keeps" } },
    { name: "pv-zot", claim: { namespace: "afk-cell-fixture", name: "zot-data" } },
    { name: "pv-warm", claim: { namespace: "fixture-other-client-sessions", name: "warm" } },
    { name: "pv-devsquad-zot", claim: { namespace: "afk-cell-devsquad", name: "zot-data" } },
  ] as { name: string; claim: { namespace: string; name: string }; retain?: boolean; phase?: string }[],
  releases: [
    { name: "afk-cell", namespace: "afk-cell-fixture", holds: [agent] },
    { name: "afk-cell-fence", namespace: "afk-cell-fixture", holds: [agentRole, fencePolicy] },
    { name: "afk-cell", namespace: "afk-cell-devsquad", holds: [otherAgent] },
    { name: "afk-cell-fence", namespace: "afk-cell-devsquad", holds: [otherRole] },
  ] as { name: string; namespace: string; holds: Obj[]; status?: string }[],
});
type World = ReturnType<typeof world>;

let runs = 0;
/** One run of install.sh against the world in `file`, as a delivery of the fence target runs it unless `env` says otherwise. */
function run(file: string, mode: "diff" | "apply" | "check", env: Record<string, string> = {}) {
  const log = path.join(dir, `calls-${++runs}`);
  writeFileSync(log, "");
  const r = spawnSync("bash", [INSTALL, cell], {
    encoding: "utf8",
    cwd: dir,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_WORLD: file, FAKE_LOG: log, AFK_DELIVERY_MODE: mode, AFK_DELIVERY_ID: "fixture-cell-fence@test", ...env },
  });
  return { status: r.status, out: r.stdout, err: r.stderr, calls: readFileSync(log, "utf8").split("\n").filter(Boolean) };
}
function seed(w: World = world()) {
  const file = path.join(dir, `world-${++runs}.json`);
  writeFileSync(file, JSON.stringify(w));
  return file;
}
const read = (file: string) => JSON.parse(readFileSync(file, "utf8")) as World;
const changes = (calls: string[]) => calls.filter((c) => /^(kubectl .* delete \S+\/|helm .* uninstall )/.test(c));

/** What the retirement of the fixture cell removes, in apply's order. */
const removals: Removal[] = [
  { namespace: "afk-cell-fixture", what: "Release/afk-cell", why: "the cell's agent, gateway, DNS, BuildKit and Zot, first, so no agent runs unfenced" },
  { namespace: "-", what: "Namespace/fixture-other-client", why: "a namespace of the cell's, and everything in it" },
  { namespace: "fixture-other-client-sessions", what: "PersistentVolumeClaim/warm", why: "1Gi claim, its volume deleted with it" },
  { namespace: "-", what: "Namespace/fixture-other-client-sessions", why: "a namespace of the cell's, and everything in it" },
  { namespace: "-", what: "Namespace/fixture-target", why: "a namespace of the cell's, and everything in it" },
  { namespace: "afk-cell-fixture", what: "Release/afk-cell-fence", why: "the cell's fence: its RBAC and admission policies" },
  { namespace: "-", what: "ClusterRole/afk-cell-fixture-agent", why: "afk-cell-fence's, gone with its uninstall" },
  { namespace: "-", what: "ValidatingAdmissionPolicy/afk-cell-fixture-fence", why: "afk-cell-fence's, gone with its uninstall" },
  { namespace: "afk-cell-fixture", what: "PersistentVolumeClaim/afk-cell-keeps", why: "32Gi claim, its volume deleted with it" },
  { namespace: "afk-cell-fixture", what: "PersistentVolumeClaim/zot-data", why: "30Gi claim, its volume deleted with it" },
  { namespace: "-", what: "Namespace/afk-cell-fixture", why: "the cell's own namespace, and everything in it" },
  { namespace: "-", what: "PriorityClass/afk-cell-fixture-do", why: "carries the cell's label and name" },
];

describe("a retired cell's change set (AFK-4994)", () => {
  it("names every release, namespace, claim and cluster-scoped object of the cell's, destructive, and changes nothing", () => {
    const file = seed();
    const r = run(file, "diff");
    expect(r.status, r.err).toBe(0);
    const parsed = parseInstallOutput(r.out);
    expect(parsed.removals).toEqual(removals);
    expect(parsed.check).toBe(true);
    expect(parsed.guards).toEqual(["afk-cell-fixture"]);
    expect(parsed.blocks).toEqual([]);
    expect(changes(r.calls)).toEqual([]);
    expect(read(file)).toEqual(world());
  });

  it("reads each removal as a destructive line, a release and a cluster-scoped object by name", () => {
    expect(removalItem(removals[0])).toEqual({
      adapter: "workload",
      what: "release afk-cell",
      where: "afk-cell-fixture",
      from: "running",
      to: null,
      destructive: true,
      detail: [removals[0].why],
    });
    expect(removalItem(removals[6])).toMatchObject({ what: "ClusterRole/afk-cell-fixture-agent", where: "the cluster", destructive: true });
    expect(parseInstallOutput("### afk-remove - Namespace/fixture-target a namespace of the cell's\n### afk-remove afk-cell-fixture Release/afk-cell-fence the fence\n").removals).toEqual([
      { namespace: "-", what: "Namespace/fixture-target", why: "a namespace of the cell's" },
      { namespace: "afk-cell-fixture", what: "Release/afk-cell-fence", why: "the fence" },
    ]);
  });
});

describe("a retired cell's delivery, in the order verify() runs it (AFK-4994)", () => {
  it("diffs, applies what was judged in order, diffs empty after, and passes its check", () => {
    const file = seed();
    const judged = parseInstallOutput(run(file, "diff").out);
    const pins = removesPin(judged.removals);

    const apply = run(file, "apply", { AFK_DELIVERY_REMOVES: pins });
    expect(apply.status, apply.err).toBe(0);
    expect(apply.out).toContain("✓ cell fixture retired");
    // The agent goes first, its fence after the client namespaces, and the cell's own namespace and leftovers last.
    expect(changes(apply.calls).map((c) => c.replace(/^(kubectl|helm) (--context|--kube-context) shared /, "$1 "))).toEqual([
      "helm uninstall afk-cell --namespace afk-cell-fixture --ignore-not-found --wait --timeout 10m",
      "kubectl delete Namespace/fixture-other-client --ignore-not-found --timeout=15m",
      "kubectl -n fixture-other-client-sessions delete PersistentVolumeClaim/warm --ignore-not-found --wait=false",
      "kubectl delete Namespace/fixture-other-client-sessions --ignore-not-found --timeout=15m",
      "kubectl delete Namespace/fixture-target --ignore-not-found --timeout=15m",
      "helm uninstall afk-cell-fence --namespace afk-cell-fixture --ignore-not-found --wait --timeout 10m",
      "kubectl delete ClusterRole/afk-cell-fixture-agent --ignore-not-found --timeout=15m",
      "kubectl delete ValidatingAdmissionPolicy/afk-cell-fixture-fence --ignore-not-found --timeout=15m",
      "kubectl -n afk-cell-fixture delete PersistentVolumeClaim/afk-cell-keeps --ignore-not-found --wait=false",
      "kubectl -n afk-cell-fixture delete PersistentVolumeClaim/zot-data --ignore-not-found --wait=false",
      "kubectl delete Namespace/afk-cell-fixture --ignore-not-found --timeout=15m",
      "kubectl delete PriorityClass/afk-cell-fixture-do --ignore-not-found --timeout=15m",
    ]);
    // Never the hub's, nor Dev Squad's cell.
    expect(apply.calls.filter((c) => /afk-deliver-cell|afk-sessions-kube|devsquad/.test(c))).toEqual([]);
    const left = read(file);
    expect(Object.keys(left.namespaces)).toEqual(["afk", "afk-deliver-cell", "afk-sessions-kube", "afk-cell-devsquad"]);
    expect(left.objects).toEqual([sessionsRole, otherAgent, otherRole]);
    expect(left.claims.map((c) => `${c.namespace}/${c.name}`)).toEqual(["afk-cell-devsquad/zot-data"]);
    expect(left.volumes.map((v) => v.name)).toEqual(["pv-devsquad-zot"]);
    expect(left.releases.map((r) => `${r.namespace}/${r.name}`)).toEqual(["afk-cell-devsquad/afk-cell", "afk-cell-devsquad/afk-cell-fence"]);

    const after = run(file, "diff");
    expect(after.status, after.err).toBe(0);
    const empty = parseInstallOutput(after.out);
    expect(empty.removals).toEqual([]);
    expect(empty.blocks).toEqual([]);
    expect(empty.check).toBe(true);

    const check = run(file, "check", { AFK_DELIVERY_REMOVES: pins });
    expect(check.status, check.out + check.err).toBe(0);
    expect(check.out).toContain("✓ nothing carries the cell fixture's label");
    expect(check.calls.some((c) => c.includes("check.sh") || c.includes("routes"))).toBe(false);
    expect(changes(check.calls)).toEqual([]);
  });

  it("removes nothing the judged delivery didn't pin", () => {
    const file = seed();
    const r = run(file, "apply", { AFK_DELIVERY_REMOVES: "afk-cell-fixture Release/afk-cell" });
    expect(r.status, r.err).toBe(0);
    expect(changes(r.calls).map((c) => c.split(" ").slice(3, 5).join(" "))).toEqual(["uninstall afk-cell"]);
    expect(r.err).toContain("left, since the delivery's judged change set doesn't remove it");
  });
});

describe("the retirement check (AFK-4994)", () => {
  const retired = (): World => ({ ...world(), namespaces: { afk: {}, "afk-cell-devsquad": devsquad }, objects: [otherAgent, otherRole], claims: [], volumes: [], releases: [] });
  const pins = removesPin(removals);

  it("fails while a removed claim's volume is Released, as Retain leaves it", () => {
    const w = retired();
    w.volumes.push({ name: "pv-keeps", claim: { namespace: "afk-cell-fixture", name: "afk-cell-keeps" }, retain: true, phase: "Released" });
    w.volumes.push({ name: "pv-warm", claim: { namespace: "fixture-other-client-sessions", name: "warm" }, phase: "Bound" });
    const r = run(seed(w), "check", { AFK_DELIVERY_REMOVES: pins });
    expect(r.status).toBe(1);
    expect(r.out).toContain("volume pv-keeps (Released, claim afk-cell-fixture/afk-cell-keeps) still names one of the cell's claims");
    expect(r.out).toContain("volume pv-warm (Bound, claim fixture-other-client-sessions/warm)");
  });

  it("fails while anything carries the cell's label, or either release exists", () => {
    const w = retired();
    w.objects.push(doClass);
    w.releases.push({ name: "afk-cell-fence", namespace: "afk-cell-fixture", holds: [] });
    const r = run(seed(w), "check", { AFK_DELIVERY_REMOVES: pins });
    expect(r.status).toBe(1);
    expect(r.out).toContain("PriorityClass/afk-cell-fixture-do still carries the cell's label");
    expect(r.out).toContain("release afk-cell-fence in afk-cell-fixture still exists");
  });

  it("passes once nothing is left, reading the cell's releases with flags helm 4 takes (AFK-6596)", () => {
    const r = run(seed(retired()), "check", { AFK_DELIVERY_REMOVES: pins });
    expect(r.status, r.out + r.err).toBe(0);
    expect(r.calls.filter((c) => c.startsWith("helm "))).toEqual([
      "helm --kube-context shared list --namespace afk-cell-fixture --deployed --failed --pending --superseded --uninstalled --uninstalling --output json",
    ]);
  });

  it.each(["failed", "pending-install", "superseded", "uninstalled", "uninstalling"])("fails while a release of the cell's is %s (AFK-6596)", (status) => {
    const w = retired();
    w.releases.push({ name: "afk-cell", namespace: "afk-cell-fixture", holds: [], status });
    const r = run(seed(w), "check", { AFK_DELIVERY_REMOVES: pins });
    expect(r.status).toBe(1);
    expect(r.out).toContain(`release afk-cell in afk-cell-fixture still exists (${status})`);
  });
});

describe("the stand-in helm (AFK-6596)", () => {
  const helm = (...args: string[]) =>
    spawnSync(path.join(bin, "helm"), args, { cwd: dir, encoding: "utf8", env: { ...process.env, FAKE_WORLD: seed(), FAKE_LOG: path.join(dir, "helm-calls") } });

  it("refuses a flag the deliverer's helm doesn't take, as helm 4 refuses list's --all", () => {
    const r = helm("--kube-context", "shared", "list", "--all-namespaces", "--all", "--output", "json");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Error: unknown flag: --all");
    expect(helm("--kube-context", "shared", "list", "--all-namespaces", "--output", "json").status).toBe(0);
  });

  it("knows the flags of the helm the hub image carries, which the deliverer runs", () => {
    const pinned = /^ARG HELM_VERSION=(\S+)$/m.exec(readFileSync(path.join(ROOT, "images/hub/Dockerfile"), "utf8"))?.[1];
    const known = /^HELM_VERSION = "(\S+)"$/m.exec(readFileSync(FAKE, "utf8"))?.[1];
    // A helm bump in the image: read each subcommand's --help into FLAGS in cell-retire-cluster.py, then move its HELM_VERSION.
    expect(known).toBe(pinned);
  });
});

describe("a retirement never reaches past the cell (AFK-4994)", () => {
  const refused = (w: World, why: string) => {
    const r = run(seed(w), "diff");
    expect(r.status).toBe(2);
    expect(r.err).toContain(why);
    expect(parseInstallOutput(r.out).removals).toEqual([]);
    expect(changes(r.calls)).toEqual([]);
  };

  it("refuses a namespace the fence keeps from cells, even one carrying the cell's label", () => {
    const w = world();
    w.namespaces.afk = fixture;
    refused(w, "namespace afk carries the cell's label, but the fence's admission policy keeps it from cells");
    const v = world();
    v.namespaces["afk-sessions-kube"] = fixture;
    refused(v, "namespace afk-sessions-kube carries the cell's label");
  });

  it("refuses an object of the cell's in a namespace that doesn't carry its label", () => {
    const w = world();
    w.objects.push({ kind: "ConfigMap", name: "afk-cell-fixture-x", namespace: "afk", labels: fixture });
    refused(w, "ConfigMap/afk-cell-fixture-x in afk carries the cell's label, but its namespace doesn't");
  });

  it("refuses a cluster-scoped object carrying the cell's label but not its name", () => {
    const w = world();
    w.objects.push({ kind: "ClusterRole", name: "afk-deliver-cell", labels: fixture });
    refused(w, "ClusterRole/afk-deliver-cell carries the cell's label, but isn't named afk-cell-fixture-…");
  });

  it("refuses where the fence's release holds something past the cell, which its uninstall would take", () => {
    const w = world();
    w.releases[1].holds.push(sessionsRole);
    refused(w, "release afk-cell-fence holds ClusterRole/afk-sessions-kube, which isn't labelled and named for the cell");
  });

  it("refuses an apply no delivery started", () => {
    const file = seed();
    const r = run(file, "apply", { AFK_DELIVERY_ID: "", AFK_DELIVERY_REMOVES: removesPin(removals) });
    expect(r.status).toBe(4);
    expect(r.err).toContain("a cell retires only by a delivery of its fence target");
    expect(changes(r.calls)).toEqual([]);
    expect(read(file)).toEqual(world());
  });
});
