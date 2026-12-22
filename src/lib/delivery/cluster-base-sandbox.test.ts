import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

/**
 * deploy/cluster-base/install.sh's apply path for agent-sandbox (AFK-2836):
 * the controller restarts only when the ConfigMap's label domains change.
 * The real script runs against stand-ins for kubectl, helm and curl, a
 * kubectl that answers the live ConfigMap as `-o jsonpath` prints it, with
 * the block scalar's trailing newline.
 */
const ROOT = path.join(__dirname, "../../..");
const INSTALL = path.join(ROOT, "deploy/cluster-base/install.sh");

const dir = mkdtempSync(path.join(tmpdir(), "cluster-base-sandbox-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const stand = (name: string, body: string) => {
  writeFileSync(path.join(dir, name), `#!/usr/bin/env bash\n${body}`);
  chmodSync(path.join(dir, name), 0o755);
};
stand(
  "kubectl",
  `echo "$*" >> "$FAKE_LOG"
case "$*" in
  *" -f -"*) cat >/dev/null ;;
  *"get configmap agent-sandbox-config"*) [ -n "$FAKE_DOMAINS" ] && printf '%s\\n' "$FAKE_DOMAINS" ;;
esac
exit 0
`,
);
stand("helm", "exit 0\n");
stand("curl", "for a; do :; done; v=${a#*/download/}; echo \"        image: registry.k8s.io/agent-sandbox/agent-sandbox-controller:${v%%/*}\"\n");
writeFileSync(path.join(dir, "issuers.yaml"), "# the installation's own issuers\n");
writeFileSync(path.join(dir, "hub.env"), "AFK_KUBE_CONTEXT=fixture\nAFK_CLUSTER_ISSUERS=issuers.yaml\n");

const DOMAINS = "afk.dev-squad.com\nsandbox.users.io";

let runs = 0;
/** The kubectl calls an apply makes where the live ConfigMap holds `live` ("" for none). */
function apply(live: string): string[] {
  const log = path.join(dir, `calls-${++runs}`);
  writeFileSync(log, "");
  const r = spawnSync("bash", [INSTALL, dir], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_LOG: log, FAKE_DOMAINS: live, AFK_DELIVERY_MODE: "apply", AFK_DELIVERY_ID: "hub-bundle@test" },
  });
  expect(r.status, r.stderr).toBe(0);
  return readFileSync(log, "utf8").split("\n").filter(Boolean);
}
const restarts = (calls: string[]) => calls.filter((c) => c.includes("rollout restart deployment/agent-sandbox-controller"));

describe("hub-bundle's agent-sandbox restart (AFK-2836)", () => {
  it("restarts nothing where the ConfigMap already holds the same domains", () => {
    const calls = apply(DOMAINS);
    expect(calls.some((c) => c.includes("get configmap agent-sandbox-config"))).toBe(true);
    expect(restarts(calls)).toEqual([]);
    expect(calls.some((c) => c.includes("rollout status deployment/agent-sandbox-controller"))).toBe(true);
  });

  it("restarts the controller where the domains differ", () => {
    expect(restarts(apply("sandbox.users.io"))).toHaveLength(1);
  });

  it("restarts the controller where there is no ConfigMap yet", () => {
    expect(restarts(apply(""))).toHaveLength(1);
  });
});
