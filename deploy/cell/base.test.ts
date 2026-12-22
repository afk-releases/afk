import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// A cell cluster's base (AFK-2147), run against stand-ins for helm, kubectl
// and curl that record every call, so nothing reaches a cluster or the net.
const BASE = path.join(__dirname, "base.sh");
const CLUSTER_BASE = readFileSync(path.join(__dirname, "..", "cluster-base", "install.sh"), "utf8");
const pin = (name: string) => CLUSTER_BASE.match(new RegExp(`^${name}=(\\S+)`, "m"))?.[1];

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function run(cellEnv: string) {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-cell-base-"));
  dirs.push(dir);
  const calls = path.join(dir, "calls");
  for (const tool of ["helm", "kubectl", "curl"]) {
    const file = path.join(dir, "bin", tool);
    mkdirSync(path.dirname(file), { recursive: true });
    // No live agent-sandbox-config: the first run restarts the controller.
    // An apply of -f - reads the manifest to its end, as kubectl does, so a
    // slow writer piping into it never meets a closed pipe (AFK-7906).
    writeFileSync(file, `#!/bin/bash\necho "${tool} $*" >> "${calls}"\ncase " $* " in *" -f - "*) cat >/dev/null ;; esac\n[ "${tool} $4" = "kubectl get" ] && exit 1\nexit 0\n`);
    chmodSync(file, 0o755);
  }
  const cell = path.join(dir, "cells", "example");
  mkdirSync(cell, { recursive: true });
  writeFileSync(path.join(cell, "cell.env"), cellEnv);
  const r = spawnSync("bash", [BASE, cell], { cwd: dir, env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}` }, encoding: "utf8" });
  let log = "";
  try {
    log = readFileSync(calls, "utf8");
  } catch {}
  return { status: r.status, stderr: r.stderr, calls: log.split("\n").filter(Boolean) };
}

describe("deploy/cell/base.sh", () => {
  it("installs an EKS cell's base at cluster-base's pins, on the system pool, with the Cluster Autoscaler", () => {
    const r = run("CELL_KUBE_CONTEXT=afk-example-cell\nAFK_CLOUD=aws\nAFK_EKS_CLUSTER=afk-example-cell\nAFK_AWS_REGION=eu-west-2\n");
    expect(r.status, r.stderr).toBe(0);
    const helm = r.calls.filter((c) => c.startsWith("helm "));
    expect(helm.every((c) => c.startsWith("helm --kube-context afk-example-cell "))).toBe(true);
    expect(helm.find((c) => c.includes(" cert-manager oci://"))).toContain(`--version ${pin("CERT_MANAGER_VERSION")}`);
    expect(helm.find((c) => c.includes(" external-secrets oci://"))).toContain(`--version ${pin("EXTERNAL_SECRETS_CHART_VERSION")}`);
    expect(r.calls).toContain(`curl -fsSL https://github.com/kubernetes-sigs/agent-sandbox/releases/download/${pin("AGENT_SANDBOX_VERSION")}/sandbox-with-extensions.yaml`);
    const autoscaler = helm.find((c) => c.includes(" cluster-autoscaler "));
    expect(autoscaler).toContain(`cluster-autoscaler-${pin("CLUSTER_AUTOSCALER_CHART")}.tgz`);
    expect(autoscaler).toContain("--set autoDiscovery.clusterName=afk-example-cell --set awsRegion=eu-west-2");
    for (const c of helm) expect(c).toContain("nodeSelector.afk\\.dev-squad\\.com/pool=system");
    expect(r.calls).toContain("kubectl --context afk-example-cell -n agent-sandbox-system rollout restart deployment/agent-sandbox-controller");
  });

  it("applies the image mirror for AFK_IMAGE_MIRROR before anything else, and refuses a value that isn't a host (AFK-2149)", () => {
    const env = "CELL_KUBE_CONTEXT=afk-example-cell\nAFK_CLOUD=aws\nAFK_EKS_CLUSTER=afk-example-cell\nAFK_AWS_REGION=eu-west-2\n";
    const r = run(`${env}AFK_IMAGE_MIRROR=444455556666.dkr.ecr.eu-west-2.amazonaws.com\n`);
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls[0]).toBe("kubectl --context afk-example-cell apply --server-side -f -");
    expect(run(env).calls[0]).toContain("helm ");
    const bad = run(`${env}AFK_IMAGE_MIRROR='x/y;rm'\n`);
    expect(bad.status).toBe(2);
    expect(bad.calls).toEqual([]);
  });

  it("installs no Cluster Autoscaler and names no pool off EKS", () => {
    const r = run("CELL_KUBE_CONTEXT=afk-other-cell\n");
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls.some((c) => c.includes("cluster-autoscaler"))).toBe(false);
    expect(r.calls.some((c) => c.includes("nodeSelector"))).toBe(false);
    expect(r.calls.filter((c) => c.startsWith("helm ")).length).toBe(2);
  });

  it("refuses an EKS cell that names no cluster", () => {
    const r = run("CELL_KUBE_CONTEXT=afk-example-cell\nAFK_CLOUD=aws\nAFK_AWS_REGION=eu-west-2\n");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("cell.env names no AFK_EKS_CLUSTER");
    expect(r.calls).toEqual([]);
  });
});
