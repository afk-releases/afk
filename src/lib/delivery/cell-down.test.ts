import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

/**
 * What an AWS cell's take-down removes of its agent's (AFK-6717):
 * deploy/cell/retire.py's `down`, which install.sh runs at CELL_DOWN 1 and 2
 * over what it read of the cluster, and names each line to delivery.sh's
 * `remove`. It names the Sandboxes, warm pools and claims in the cell's
 * sessions namespaces and the fenced BuildKit in the cell's own, and never
 * an object a Helm release holds, another cell's, or anything else. And
 * install.sh's take-down itself, against a stand-in kubectl and helm that
 * record what reaches the cluster: the fenced BuildKit goes before the
 * afk-cell release drops the policy that fences its egress (AFK-6763).
 */
const RETIRE = path.join(__dirname, "../../../deploy/cell/retire.py");
const dir = mkdtempSync(path.join(tmpdir(), "cell-down-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const AGENT = "afk-cell-agent";
const cell = (name: string) => ({ "afk.dev-squad.com/cell": name });
const ns = (name: string, labels: Record<string, string>) => ({ kind: "Namespace", metadata: { name, labels } });
const sessions = (name: string, of = "fixture") =>
  ns(name, { ...cell(of), "afk.dev-squad.com/purpose": "sessions", "app.kubernetes.io/managed-by": AGENT });
const o = (kind: string, namespace: string, name: string, labels: Record<string, string> = {}, extra: Record<string, unknown> = {}) => ({
  kind,
  metadata: { name, namespace, labels, ...extra },
});
const claim = (namespace: string, name: string, size: string, labels: Record<string, string> = {}, extra: Record<string, unknown> = {}) => ({
  ...o("PersistentVolumeClaim", namespace, name, labels, extra),
  spec: { resources: { requests: { storage: size } } },
});
const buildkit = { app: "buildkit-fenced", "afk.dev-squad.com/client": "c1", ...cell("fixture"), "app.kubernetes.io/managed-by": AGENT };
const helm = { ...cell("fixture"), "app.kubernetes.io/managed-by": "Helm" };

const namespaces = [
  ns("afk-cell-fixture", cell("fixture")),
  sessions("fixture-c1-sessions"),
  // A client's workloads namespace: the agent's, but no take-down of its claims here.
  ns("fixture-c1-workloads", { ...cell("fixture"), "afk.dev-squad.com/purpose": "workloads", "app.kubernetes.io/managed-by": AGENT }),
  sessions("devsquad-c1-sessions", "devsquad"),
];
const objects = [
  o("Sandbox", "fixture-c1-sessions", "s-two", cell("fixture")),
  o("Sandbox", "fixture-c1-sessions", "s-one", cell("fixture")),
  o("SandboxWarmPool", "fixture-c1-sessions", "warm", cell("fixture")),
  o("SandboxTemplate", "fixture-c1-sessions", "warm", cell("fixture")),
  o("SandboxClaim", "fixture-c1-sessions", "s-two", cell("fixture")),
  claim("fixture-c1-sessions", "disk-s-one", "16Gi"),
  // A session's Deployment kind in a sessions namespace isn't one the take-down names.
  o("Deployment", "fixture-c1-sessions", "stray", cell("fixture")),
  o("Deployment", "afk-cell-fixture", "buildkit-fenced-c1", buildkit),
  o("Service", "afk-cell-fixture", "buildkit-fenced-c1", buildkit),
  o("NetworkPolicy", "afk-cell-fixture", "buildkit-fenced-c1", buildkit),
  claim("afk-cell-fixture", "buildkit-fenced-c1-state", "32Gi", buildkit),
  // The releases' own: labelled for the cell, and for the chart's fenced BuildKit too, but Helm's.
  o("Deployment", "afk-cell-fixture", "afk-cell-agent", helm),
  o("NetworkPolicy", "afk-cell-fixture", "buildkit-fenced", { ...helm, app: "buildkit-fenced" }),
  claim("afk-cell-fixture", "zot-data", "30Gi", helm),
  claim("afk-cell-fixture", "faked", "1Gi", { ...buildkit, "app.kubernetes.io/managed-by": AGENT }, { annotations: { "meta.helm.sh/release-name": "afk-cell" } }),
  o("Sandbox", "fixture-c1-sessions", "s-helm", helm),
  // The agent's, but not its fenced BuildKit.
  o("Service", "afk-cell-fixture", "afk-gateway", { ...cell("fixture"), "app.kubernetes.io/managed-by": AGENT }),
  // Another cell's.
  o("Sandbox", "devsquad-c1-sessions", "s-other", cell("devsquad")),
  claim("devsquad-c1-sessions", "disk-s-other", "16Gi"),
  o("Deployment", "afk-cell-devsquad", "buildkit-fenced-c1", { ...buildkit, ...cell("devsquad") }),
  claim("fixture-c1-workloads", "data", "8Gi"),
];

function down(items = objects) {
  const work = mkdtempSync(path.join(dir, "work-"));
  writeFileSync(path.join(work, "namespaces.json"), JSON.stringify({ items: namespaces }));
  writeFileSync(path.join(work, "down-objects.json"), JSON.stringify({ kind: "List", items }));
  const r = spawnSync("python3", ["-I", RETIRE, "down", "fixture", "afk-cell-fixture", work], { cwd: work, encoding: "utf8" });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.split("\n").filter(Boolean);
}

describe("an AWS cell's take-down of what its agent made (AFK-6717)", () => {
  it("names the sessions namespaces' Sandboxes and claims, then the fenced BuildKit, in the order they go", () => {
    expect(down()).toEqual([
      "fixture-c1-sessions SandboxWarmPool/warm the cell's agent made it, and no release holds it",
      "fixture-c1-sessions SandboxClaim/s-two the cell's agent made it, and no release holds it",
      "fixture-c1-sessions Sandbox/s-one the cell's agent made it, and no release holds it",
      "fixture-c1-sessions Sandbox/s-two the cell's agent made it, and no release holds it",
      "fixture-c1-sessions SandboxTemplate/warm the cell's agent made it, and no release holds it",
      "fixture-c1-sessions PersistentVolumeClaim/disk-s-one 16Gi claim, its volume deleted with it",
      "afk-cell-fixture Deployment/buildkit-fenced-c1 the fenced BuildKit the cell's agent made",
      "afk-cell-fixture Service/buildkit-fenced-c1 the fenced BuildKit the cell's agent made",
      "afk-cell-fixture NetworkPolicy/buildkit-fenced-c1 the fenced BuildKit the cell's agent made",
      "afk-cell-fixture PersistentVolumeClaim/buildkit-fenced-c1-state 32Gi claim, its volume deleted with it",
    ]);
  });

  it("never names an object with Helm's marks, another cell's, or the agent's others", () => {
    const named = down().map((l) => l.split(" ").slice(0, 2).join(" "));
    for (const left of [
      "afk-cell-fixture Deployment/afk-cell-agent",
      "afk-cell-fixture NetworkPolicy/buildkit-fenced",
      "afk-cell-fixture PersistentVolumeClaim/zot-data",
      "afk-cell-fixture PersistentVolumeClaim/faked",
      "fixture-c1-sessions Sandbox/s-helm",
      "fixture-c1-sessions Deployment/stray",
      "afk-cell-fixture Service/afk-gateway",
      "devsquad-c1-sessions Sandbox/s-other",
      "devsquad-c1-sessions PersistentVolumeClaim/disk-s-other",
      "afk-cell-devsquad Deployment/buildkit-fenced-c1",
      "fixture-c1-workloads PersistentVolumeClaim/data",
    ]) {
      expect(named).not.toContain(left);
    }
  });

  it("names nothing once the agent's objects are gone, as step 2 finds them after step 1", () => {
    expect(down(objects.filter((x) => (x.metadata.labels as Record<string, string>)["app.kubernetes.io/managed-by"] === "Helm"))).toEqual([]);
  });
});

/**
 * install.sh's take-down, run as a delivery runs it, from a copy of the cell's
 * scripts whose package.sh only names a version, against a stand-in kubectl
 * and helm. They answer the reads from the fixture above and record, in order,
 * every call that changes the cluster or waits on it.
 */
const FAKE = String.raw`import json, os, sys
tool, args = sys.argv[1], sys.argv[2:]
while args and args[0] in ("--context", "--kube-context"):
    args = args[2:]
with open(os.environ["FAKE_LOG"], "a") as f:
    f.write(" ".join([tool] + args) + "\n")
work = os.environ["FAKE_WORK"]
if tool == "helm":
    sys.exit(0)
if args[:1] == ["-n"]:
    args = args[2:]
if args[:1] == ["api-resources"]:
    print("sandboxes.agents.x-k8s.io\nsandboxclaims.extensions.agents.x-k8s.io\nsandboxtemplates.extensions.agents.x-k8s.io\nsandboxwarmpools.extensions.agents.x-k8s.io\ndeployments.apps")
elif args[:2] == ["get", "namespaces"]:
    print(open(os.path.join(work, "namespaces.json")).read())
elif args[:1] == ["get"] and "--all-namespaces" in args:
    print(open(os.path.join(work, "down-objects.json")).read())
elif args[:2] == ["get", "pod"]:
    print("pod/" + args[args.index("-l") + 1].split("=")[1] + "-0")
elif args[:2] == ["get", "pv"] and "json" in args:
    print('{"items": []}')
`;

function takeDown(mode: "diff" | "apply", step: 1 | 2, removes: string[] = []) {
  const root = mkdtempSync(path.join(dir, "install-"));
  const deploy = path.join(root, "deploy");
  mkdirSync(path.join(deploy, "cell"), { recursive: true });
  for (const f of ["cell/install.sh", "cell/retire.py", "delivery.sh"]) copyFileSync(path.join(RETIRE, "../..", f), path.join(deploy, f));
  writeFileSync(path.join(deploy, "cell/package.sh"), '#!/usr/bin/env bash\necho "9.9.9 sha256:fixture"\n');
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(root, "fake.py"), FAKE);
  for (const tool of ["kubectl", "helm"]) writeFileSync(path.join(bin, tool), `#!/usr/bin/env bash\nexec python3 -I "${root}/fake.py" ${tool} "$@"\n`);
  for (const f of ["cell/package.sh", "../bin/kubectl", "../bin/helm"]) chmodSync(path.join(deploy, f), 0o755);
  const cellDir = path.join(root, "cells/fixture");
  mkdirSync(cellDir, { recursive: true });
  writeFileSync(path.join(cellDir, "values.yaml"), "name: fixture\ncloud: aws\n");
  writeFileSync(path.join(cellDir, "cell.env"), `CELL_NAME=fixture\nCELL_KUBE_CONTEXT=fixture\nHUB_KUBE_CONTEXT=hub\nCELL_VALUES=values.yaml\nCELL_DOWN=${step}\n`);
  writeFileSync(path.join(root, "namespaces.json"), JSON.stringify({ items: namespaces }));
  writeFileSync(path.join(root, "down-objects.json"), JSON.stringify({ kind: "List", items: objects }));
  const log = path.join(root, "calls");
  writeFileSync(log, "");
  const r = spawnSync("bash", [path.join(deploy, "cell/install.sh"), cellDir], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      FAKE_LOG: log,
      FAKE_WORK: root,
      AFK_DELIVERY_MODE: mode,
      AFK_DELIVERY_ID: "fixture-cell-fence@test",
      AFK_DELIVERY_REMOVES: removes.join("\n"),
    },
  });
  expect(r.status, r.stderr).toBe(0);
  const changes = readFileSync(log, "utf8")
    .split("\n")
    .filter((c) => / (delete|wait) |^helm upgrade /.test(c))
    .map((c) => (c.startsWith("helm upgrade") ? c.split(" ").slice(0, 4).join(" ") : c.replace(/ --(ignore-not-found|wait=false|timeout=\S+)/g, "")));
  return { out: r.stdout, changes };
}

describe("an AWS cell's take-down by install.sh (AFK-6763)", () => {
  const made = down();
  const pinned = made.map((l) => l.split(" ").slice(0, 2).join(" "));

  it("names the fenced BuildKit's removals before the afk-cell release, and the sessions namespaces' after the fence's", () => {
    const blocks = takeDown("diff", 1)
      .out.split("\n")
      .filter((l) => l.startsWith("### afk-release") || l.startsWith("### afk-remove"))
      .map((l) => l.split(" ").slice(1, 4).join(" "));
    expect(blocks).toEqual([
      "afk-remove afk-cell-fixture Deployment/buildkit-fenced-c1",
      "afk-remove afk-cell-fixture Service/buildkit-fenced-c1",
      "afk-remove afk-cell-fixture NetworkPolicy/buildkit-fenced-c1",
      "afk-remove afk-cell-fixture PersistentVolumeClaim/buildkit-fenced-c1-state",
      "afk-release afk-cell afk-cell-fixture",
      "afk-release afk-cell-fence afk-cell-fixture",
      ...made.filter((l) => !l.startsWith("afk-cell-fixture ")).map((l) => `afk-remove ${l.split(" ").slice(0, 2).join(" ")}`),
    ]);
  });

  for (const step of [1, 2] as const) {
    it(`at step ${step}, deletes the fenced BuildKit and waits for its pods before the afk-cell release drops its policy`, () => {
      expect(takeDown("apply", step, pinned).changes).toEqual([
        "kubectl -n afk-cell-fixture delete Deployment/buildkit-fenced-c1",
        "kubectl -n afk-cell-fixture delete Service/buildkit-fenced-c1",
        "kubectl -n afk-cell-fixture delete NetworkPolicy/buildkit-fenced-c1",
        "kubectl -n afk-cell-fixture delete PersistentVolumeClaim/buildkit-fenced-c1-state",
        "kubectl -n afk-cell-fixture wait --for=delete pod -l app=buildkit-fenced",
        "helm upgrade --install afk-cell",
        "kubectl -n afk-cell-fixture wait --for=delete pod -l app=afk-cell-agent",
        "kubectl -n afk-cell-fixture wait --for=delete pod -l app=buildkit",
        "helm upgrade --install afk-cell-fence",
        "kubectl -n fixture-c1-sessions delete SandboxWarmPool/warm",
        "kubectl -n fixture-c1-sessions delete SandboxClaim/s-two",
        "kubectl -n fixture-c1-sessions delete Sandbox/s-one",
        "kubectl -n fixture-c1-sessions delete Sandbox/s-two",
        "kubectl -n fixture-c1-sessions delete SandboxTemplate/warm",
        "kubectl -n fixture-c1-sessions delete PersistentVolumeClaim/disk-s-one",
      ]);
    });
  }
});
