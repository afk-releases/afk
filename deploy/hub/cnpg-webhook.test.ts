import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// cnpg_release (AFK-11039), sourced as deploy/hub/install.sh sources it,
// against a stand-in helm that refuses its first runs as the API server did
// while CloudNativePG's operator was down, and records every run.
const DELIVERY = path.join(__dirname, "..", "delivery.sh");
const HELPER = path.join(__dirname, "cnpg-webhook.sh");
const REFUSED =
  'Error: UPGRADE FAILED: failed to create resource: Internal error occurred: failed calling webhook "mcluster.cnpg.io": failed to call webhook: Post "https://cnpg-webhook-service.cnpg-system.svc:443/mutate-postgresql-cnpg-io-v1-cluster?timeout=10s": dial tcp 10.96.165.211:443: connect: connection refused';
const DENIED = 'Error: UPGRADE FAILED: admission webhook "vcluster.cnpg.io" denied the request: spec.instances: Invalid value';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function run(failures: number, error: string, mode = "apply", tries = 3) {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-cnpg-webhook-"));
  dirs.push(dir);
  const calls = path.join(dir, "calls");
  writeFileSync(calls, "");
  const helm = path.join(dir, "helm");
  writeFileSync(
    helm,
    `#!/bin/bash\necho "helm $*" >> "${calls}"\n[ "$(wc -l < "${calls}")" -le ${failures} ] && { echo '${error}' >&2; exit 1; }\necho "rendered $*"\n`,
  );
  chmodSync(helm, 0o755);
  const script = `set -euo pipefail\nh() { "${helm}" "$@"; }\n. "${DELIVERY}"\n. "${HELPER}"\ncnpg_release afk-hub afk ./chart --create-namespace -f values.yaml\necho "went on"`;
  const r = spawnSync("bash", ["-c", script], {
    cwd: dir,
    env: { ...process.env, AFK_DELIVERY_MODE: mode, AFK_CNPG_WEBHOOK_TRIES: String(tries), AFK_CNPG_WEBHOOK_PAUSE: "0" },
    encoding: "utf8",
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, calls: readFileSync(calls, "utf8").split("\n").filter(Boolean) };
}

describe("deploy/hub/cnpg-webhook.sh", () => {
  it("runs the release again once CloudNativePG's webhook refused a connection, and the script goes on", () => {
    const r = run(1, REFUSED);
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toEqual(Array(2).fill("helm upgrade --install afk-hub ./chart --namespace afk --create-namespace -f values.yaml"));
    expect(r.stderr).toContain("CloudNativePG's webhook took no connection (try 1 of 3)");
    expect(r.stderr).toContain(REFUSED);
    expect(r.stdout).toContain("went on");
  });

  it("stops at its bound with a line naming the CNPG webhook", () => {
    const r = run(99, REFUSED);
    expect(r.status).not.toBe(0);
    expect(r.calls).toHaveLength(3);
    expect(r.stderr).toContain("✗ CloudNativePG's webhook (cnpg-webhook-service in cnpg-system) still took no connections after 3 tries of afk-hub's release");
    expect(r.stdout).not.toContain("went on");
  });

  it("never runs again a release a webhook answered and denied", () => {
    const r = run(1, DENIED);
    expect(r.status).not.toBe(0);
    expect(r.calls).toHaveLength(1);
    expect(r.stderr).toContain(DENIED);
    expect(r.stderr).not.toContain("CloudNativePG's webhook");
  });

  it("never runs again a failure that names no CNPG webhook", () => {
    const r = run(1, 'Error: UPGRADE FAILED: failed calling webhook "webhook.cert-manager.io": connection refused');
    expect(r.status).not.toBe(0);
    expect(r.calls).toHaveLength(1);
  });

  it("renders once in diff mode, to fd 3", () => {
    const r = run(0, REFUSED, "diff");
    expect(r.status, r.stderr).toBe(0);
    expect(r.calls).toEqual(["helm template afk-hub ./chart --namespace afk -f values.yaml"]);
    expect(r.stdout).toContain("### afk-release afk-hub afk ./chart -");
  });
});
