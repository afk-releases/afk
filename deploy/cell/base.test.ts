import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// A cell cluster's base (AFK-2147), run against stand-ins for helm, kubectl
// and curl that record every call, so nothing reaches a cluster or the net.
// It runs from a tree of the test's own, whose sources lists name fixture
// files the stand-ins serve (AFK-14781).
const DEPLOY = path.join(__dirname, "..");
const CLUSTER_BASE = readFileSync(path.join(DEPLOY, "cluster-base", "install.sh"), "utf8");
const pin = (name: string) => CLUSTER_BASE.match(new RegExp(`^${name}=(\\S+)`, "m"))![1];
const SANDBOX_IMAGE = /^AGENT_SANDBOX_IMAGE=(\S+)$/m.exec(readFileSync(path.join(DEPLOY, "cluster-base", "digests", "agent-sandbox.sh"), "utf8"))![1];
const SANDBOX_TAGGED = SANDBOX_IMAGE.replace(/@sha256:[0-9a-f]{64}$/, "");
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** The files base.sh fetches, by the names its pins give them, each with the URL the real lists name. */
const FETCHED = {
  certManager: [`cert-manager-${pin("CERT_MANAGER_VERSION")}.tgz`, `oci://quay.io/jetstack/charts/cert-manager:${pin("CERT_MANAGER_VERSION")}`],
  externalSecrets: [`external-secrets-${pin("EXTERNAL_SECRETS_CHART_VERSION")}.tgz`, "https://github.com/x/external-secrets.tgz"],
  sandbox: [`sandbox-with-extensions-${pin("AGENT_SANDBOX_VERSION")}.yaml`, "https://github.com/x/sandbox-with-extensions.yaml"],
  autoscaler: [`cluster-autoscaler-${pin("CLUSTER_AUTOSCALER_CHART")}.tgz`, "https://github.com/x/cluster-autoscaler.tgz"],
} as const;
const body = (name: string) => (name.startsWith("sandbox-") ? `kind: Deployment\n        image: ${SANDBOX_TAGGED}\n` : `a chart: ${name}\n`);

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/**
 * base.sh run on `cellEnv`. `served` changes what the stand-ins serve for a
 * name, listed at its own sha256 where `relist` says so, and `unlisted`
 * leaves a name out of the sources lists. Each apply's input is kept in
 * `applied`.
 */
function run(cellEnv: string, opts: { served?: Record<string, string>; relist?: boolean; unlisted?: string } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-cell-base-"));
  dirs.push(dir);
  const calls = path.join(dir, "calls");
  const applied = path.join(dir, "applied");
  const served = path.join(dir, "served");
  mkdirSync(served);
  const tree = path.join(dir, "afk", "deploy");
  mkdirSync(path.join(tree, "cell"), { recursive: true });
  mkdirSync(path.join(tree, "copy"), { recursive: true });
  cpSync(path.join(DEPLOY, "cell", "base.sh"), path.join(tree, "cell", "base.sh"));
  cpSync(path.join(DEPLOY, "copy", "sources.sh"), path.join(tree, "copy", "sources.sh"));
  cpSync(path.join(DEPLOY, "cluster-base"), path.join(tree, "cluster-base"), { recursive: true });
  const serve = (name: string) => opts.served?.[name] ?? body(name);
  const list = (keys: (keyof typeof FETCHED)[]) =>
    JSON.stringify(keys.map((k) => FETCHED[k]).filter(([name]) => name !== opts.unlisted).map(([name, url]) => ({ name, url, sha256: sha256(opts.relist ? serve(name) : body(name)) })));
  writeFileSync(path.join(tree, "copy", "sources.json"), list(["certManager", "externalSecrets", "sandbox"]));
  writeFileSync(path.join(tree, "cluster-base", "sources.json"), list(["autoscaler"]));
  for (const [name] of Object.values(FETCHED)) writeFileSync(path.join(served, name), serve(name));
  const stand = (tool: string, script: string) => {
    const file = path.join(dir, "bin", tool);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `#!/bin/bash\necho "${tool} $*" >> "${calls}"\n${script}exit 0\n`);
    chmodSync(file, 0o755);
  };
  // No live agent-sandbox-config: the first run restarts the controller.
  // An apply of -f - reads the manifest to its end, as kubectl does, so a
  // slow writer piping into it never meets a closed pipe (AFK-7906).
  stand("kubectl", `case " $* " in *" -f - "*) cat >> "${applied}" ;; esac\n[ "$4" = get ] && exit 1\n`);
  // helm pull serves <chart>-<version>.tgz into -d's directory.
  stand("helm", `if [ "$1" = pull ]; then n=\${2##*/}-$4.tgz; cp "${served}/$n" "$6/$n"; fi\n`);
  stand("curl", `while [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; shift; done\n[ -z "\${out:-}" ] || cp "${served}/$(basename "$out")" "$out"\n`);
  const cell = path.join(dir, "cells", "example");
  mkdirSync(cell, { recursive: true });
  writeFileSync(path.join(cell, "cell.env"), cellEnv);
  const r = spawnSync("bash", [path.join(tree, "cell", "base.sh"), cell], { cwd: dir, env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}` }, encoding: "utf8" });
  const read = (f: string) => (existsSync(f) ? readFileSync(f, "utf8") : "");
  return { status: r.status, stderr: r.stderr, calls: read(calls).split("\n").filter(Boolean), applied: read(applied) };
}

const EKS = "CELL_KUBE_CONTEXT=afk-example-cell\nAFK_CLOUD=aws\nAFK_EKS_CLUSTER=afk-example-cell\nAFK_AWS_REGION=eu-west-2\n";
/** The calls that change the cluster: an install, an apply, a restart. */
const changes = (calls: string[]) => calls.filter((c) => / upgrade --install | apply | rollout restart /.test(c));

describe("deploy/cell/base.sh", () => {
  it("installs an EKS cell's base at cluster-base's pins, on the system pool, with the Cluster Autoscaler", () => {
    const r = run(EKS);
    expect(r.status, r.stderr).toBe(0);
    const helm = r.calls.filter((c) => c.startsWith("helm ") && c.includes(" upgrade --install "));
    expect(helm).toHaveLength(3);
    expect(helm.every((c) => c.startsWith("helm --kube-context afk-example-cell "))).toBe(true);
    expect(r.calls.some((c) => c.startsWith(`helm pull oci://quay.io/jetstack/charts/cert-manager --version ${pin("CERT_MANAGER_VERSION")} -d `))).toBe(true);
    const autoscaler = helm.find((c) => c.includes(" cluster-autoscaler "));
    expect(autoscaler).toContain("--set autoDiscovery.clusterName=afk-example-cell --set awsRegion=eu-west-2");
    for (const c of helm) expect(c).toContain("nodeSelector.afk\\.dev-squad\\.com/pool=system");
    expect(r.calls).toContain("kubectl --context afk-example-cell -n agent-sandbox-system rollout restart deployment/agent-sandbox-controller");
  });

  it("installs each chart from the file it fetched and checked, with its values in cluster-base's digests/ (AFK-14781)", () => {
    const r = run(EKS);
    expect(r.status, r.stderr).toBe(0);
    const helm = r.calls.filter((c) => c.includes(" upgrade --install "));
    for (const [release, name, digests] of [
      ["cert-manager", FETCHED.certManager[0], "cert-manager.yaml"],
      ["external-secrets", FETCHED.externalSecrets[0], "external-secrets.yaml"],
      ["cluster-autoscaler", FETCHED.autoscaler[0], "cluster-autoscaler.yaml"],
    ]) {
      const c = helm.find((h) => h.includes(` upgrade --install ${release} `));
      expect(c, release).toMatch(new RegExp(` upgrade --install ${release} /\\S+/${name.replace(/\./g, "\\.")} `));
      expect(c, release).toContain(`/deploy/cell/../cluster-base/digests/${digests} `);
    }
    expect(r.calls.filter((c) => c.startsWith("curl ")).map((c) => c.split(" ").pop())).toEqual([FETCHED.externalSecrets[1], FETCHED.sandbox[1], FETCHED.autoscaler[1]]);
  });

  it("applies agent-sandbox's controller by its pinned digest (AFK-14781)", () => {
    const r = run(EKS);
    expect(r.status, r.stderr).toBe(0);
    expect(r.applied).toContain(`        image: ${SANDBOX_IMAGE}\n`);
    expect(r.applied).not.toMatch(new RegExp(`image: ${SANDBOX_TAGGED.replace(/\./g, "\\.")}\\n`));
  });

  it.each(Object.values(FETCHED).map(([name]) => name))("refuses %s where it hashes to another sha256, before anything is applied (AFK-14781)", (name) => {
    const r = run(`${EKS}AFK_IMAGE_MIRROR=444455556666.dkr.ecr.eu-west-2.amazonaws.com\n`, { served: { [name]: `${body(name)}moved upstream\n` } });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(`✗ ${name} hashes `);
    expect(changes(r.calls)).toEqual([]);
  });

  it("refuses a version no sources list names, before anything is applied (AFK-14781)", () => {
    const r = run(EKS, { unlisted: FETCHED.autoscaler[0] });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(`✗ no sources list names ${FETCHED.autoscaler[0]}`);
    expect(changes(r.calls)).toEqual([]);
  });

  it("refuses a manifest naming a controller its pin is not for, before anything is applied (AFK-14781)", () => {
    const name = FETCHED.sandbox[0];
    // Listed at this body's own sha256, as after a version bump digests/agent-sandbox.sh hasn't followed.
    const r = run(EKS, { served: { [name]: "        image: registry.k8s.io/agent-sandbox/agent-sandbox-controller:v0.0.1\n" }, relist: true });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("agent-sandbox's manifest names 0 controller images");
    expect(changes(r.calls)).toEqual([]);
  });

  it("names each file it fetches in a sources list at cluster-base's pins (AFK-14781)", () => {
    const listed = ["copy/sources.json", "cluster-base/sources.json"].flatMap((f) => (JSON.parse(readFileSync(path.join(DEPLOY, f), "utf8")) as { name: string; url: string; sha256: string }[]).map((s) => [s.name, s]));
    const lists = Object.fromEntries(listed);
    for (const [name] of Object.values(FETCHED)) expect(lists[name]?.sha256, name).toMatch(/^[0-9a-f]{64}$/);
    expect((JSON.parse(readFileSync(path.join(DEPLOY, "cluster-base/sources.json"), "utf8")) as { name: string }[]).map((s) => s.name)).toContain(FETCHED.autoscaler[0]);
  });

  it("applies the image mirror for AFK_IMAGE_MIRROR before anything else, and refuses a value that isn't a host (AFK-2149)", () => {
    const r = run(`${EKS}AFK_IMAGE_MIRROR=444455556666.dkr.ecr.eu-west-2.amazonaws.com\n`);
    expect(r.status, r.stderr).toBe(0);
    expect(changes(r.calls)[0]).toBe("kubectl --context afk-example-cell apply --server-side -f -");
    expect(changes(run(EKS).calls)[0]).toContain("helm ");
    const bad = run(`${EKS}AFK_IMAGE_MIRROR='x/y;rm'\n`);
    expect(bad.status).toBe(2);
    expect(bad.calls).toEqual([]);
  });

  it("installs no Cluster Autoscaler and names no pool off EKS", () => {
    const r = run("CELL_KUBE_CONTEXT=afk-other-cell\n");
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls.some((c) => c.includes("cluster-autoscaler"))).toBe(false);
    expect(r.calls.some((c) => c.includes("nodeSelector"))).toBe(false);
    expect(r.calls.filter((c) => c.includes(" upgrade --install ")).length).toBe(2);
  });

  it("refuses an EKS cell that names no cluster", () => {
    const r = run("CELL_KUBE_CONTEXT=afk-example-cell\nAFK_CLOUD=aws\nAFK_AWS_REGION=eu-west-2\n");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("cell.env names no AFK_EKS_CLUSTER");
    expect(r.calls).toEqual([]);
  });
});
