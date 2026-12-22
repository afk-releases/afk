import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

/**
 * The cell fence targets' deliverer (AFK-3584): deploy/cluster-base/install.sh
 * makes afk-deliver-cell only where hub.env asks for it, and
 * deploy/cell/deliverer-kubeconfig.sh prints its kubeconfig.
 */
const ROOT = path.join(__dirname, "../../..");
const INSTALL = path.join(ROOT, "deploy/cluster-base/install.sh");

const dir = mkdtempSync(path.join(tmpdir(), "cell-deliverer-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const stand = (at: string, name: string, body: string) => {
  writeFileSync(path.join(at, name), `#!/usr/bin/env bash\n${body}`);
  chmodSync(path.join(at, name), 0o755);
};
stand(dir, "kubectl", "exit 0\n");
stand(dir, "helm", "exit 0\n");
stand(dir, "curl", "for a; do :; done; v=${a#*/download/}; echo \"        image: registry.k8s.io/agent-sandbox/agent-sandbox-controller:${v%%/*}\"\n");
writeFileSync(path.join(dir, "issuers.yaml"), "# the installation's own issuers\n");

/** What the bundle's diff prints for a hub.env with `extra` added. */
function diff(extra: string): string {
  const hub = mkdtempSync(path.join(dir, "hub-"));
  writeFileSync(path.join(hub, "issuers.yaml"), "# the installation's own issuers\n");
  writeFileSync(path.join(hub, "hub.env"), `AFK_KUBE_CONTEXT=fixture\nAFK_CLUSTER_ISSUERS=issuers.yaml\n${extra}`);
  const r = spawnSync("bash", [INSTALL, hub], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, AFK_DELIVERY_MODE: "diff" },
  });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout;
}

describe("the cells' deliverer in the bundle (AFK-3584)", () => {
  it("is made where hub.env says AFK_CELL_DELIVERER=true", () => {
    const out = diff("AFK_CELL_DELIVERER=true\n");
    expect(out).toContain("name: afk-deliver-cell-token");
    expect(out).toMatch(/kind: ClusterRoleBinding\nmetadata:\n {2}name: afk-deliver-cell\nroleRef: \{ apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: cluster-admin \}/);
  });

  it("is not made where hub.env doesn't", () => {
    const out = diff("");
    expect(out).toContain("name: afk-deliver-bundle");
    expect(out).not.toContain("afk-deliver-cell");
  });
});

describe("deploy/cell/deliverer-kubeconfig.sh", () => {
  const KUBECONFIG_SH = path.join(ROOT, "deploy/cell/deliverer-kubeconfig.sh");
  const bin = path.join(dir, "bin-kubeconfig");
  mkdirSync(bin, { recursive: true });
  // A kubectl that knows one context, afk-cell-x, and the deliverer's token Secret.
  stand(
    bin,
    "kubectl",
    `case "$*" in
  "config view -o jsonpath={.contexts[?(@.name==\\"afk-cell-x\\")].context.cluster}") echo cluster-x ;;
  "config view -o jsonpath={.clusters[?(@.name==\\"cluster-x\\")].cluster.server}") echo https://api.cell-x.example:443 ;;
  "--context afk-cell-x -n afk-deliver-cell get secret afk-deliver-cell-token -o jsonpath={.data.ca\\\\.crt}") echo Q0EK ;;
  "--context afk-cell-x -n afk-deliver-cell get secret afk-deliver-cell-token -o jsonpath={.data.token}") printf 'dG9rZW4teA==' ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`,
  );
  const cell = path.join(dir, "cells", "x");
  mkdirSync(cell, { recursive: true });
  writeFileSync(path.join(cell, "cell.env"), "CELL_NAME=x\nCELL_KUBE_CONTEXT=afk-cell-x\nHUB_KUBE_CONTEXT=afk-hub\n");

  it("prints one context, the cell's, as the deliverer with its token", () => {
    const r = spawnSync("bash", [KUBECONFIG_SH, "x"], { cwd: dir, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("server: https://api.cell-x.example:443");
    expect(r.stdout).toContain("certificate-authority-data: Q0EK");
    expect(r.stdout).toContain("  - name: afk-deliver-cell\n    user:\n      token: token-x\n");
    expect(r.stdout).toContain("current-context: afk-cell-x");
    expect(r.stdout.match(/- name: /g)).toHaveLength(3);
  });

  it("refuses a context this kubeconfig doesn't hold", () => {
    writeFileSync(path.join(cell, "cell.env"), "CELL_NAME=x\nCELL_KUBE_CONTEXT=afk-cell-y\n");
    const r = spawnSync("bash", [KUBECONFIG_SH, path.join(dir, "cells/x")], { cwd: dir, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    expect(r.status).not.toBe(0);
    expect(r.stdout).toBe("");
  });
});
