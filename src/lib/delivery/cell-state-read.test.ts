import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

/**
 * deploy/cell/install.sh's read of what the state role hands out (AFK-8750),
 * where the cell's values name sessionsKube.stateReads: in a fence delivery
 * and in check mode the cells' deliverer reads those namespaces' objects
 * before anything renders or installs the fence, and a literal credential
 * stops the run there. The real script and state-read.py run against
 * stand-ins for kubectl, helm, curl and shasum, as cell-install-recovery's
 * do. Its helm renders the throwaway values charts with the real helm where
 * there is one, and otherwise as Helm reads a values file.
 */
const ROOT = path.join(__dirname, "../../..");
const INSTALL = path.join(ROOT, "deploy/cell/install.sh");

const REAL_HELM = spawnSync("bash", ["-c", "command -v helm"], { cwd: tmpdir(), encoding: "utf8" }).stdout.trim();
/** `helm template <name> <chart> -f <file>…`, printing `.Values | toJson` as the throwaway charts do. */
const FAKE_VALUES = `
const { readFileSync } = require("node:fs");
const { parse } = require("yaml");
const args = process.argv.slice(1);
const values = {};
for (let i = 0; i < args.length; i++) if (args[i] === "-f") Object.assign(values, parse(readFileSync(args[++i], "utf8")));
console.log("---\\n# Source: values/templates/values.json\\n" + JSON.stringify(values));
`;
// Made at run time, so no scanner finds it in the source.
const TOKEN = ["gh", "p_", "Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2"].join("");
const ROLE = { kind: "ClusterRole", metadata: { name: "afk-sessions-kube-state" }, rules: [{ apiGroups: [""], resources: ["pods", "pods/status"], verbs: ["get", "list", "watch"] }] };
const GATEWAY_ROLE = {
  kind: "ClusterRole",
  metadata: { name: "afk-sessions-kube-gateway" },
  rules: [{ apiGroups: ["gateway.envoyproxy.io"], resources: ["backendtrafficpolicies"], verbs: ["get", "list", "watch"] }],
};

const dir = mkdtempSync(path.join(tmpdir(), "cell-state-read-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const bin = path.join(dir, "bin");
mkdirSync(bin);
const stand = (name: string, body: string) => {
  writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}`);
  chmodSync(path.join(bin, name), 0o755);
};
stand(
  "kubectl",
  `echo "kubectl $*" >> "$FAKE_LOG"
case "$*" in
  *"get deploy afk-hub"*AFK_CELL_CHART_VERSION*) printf '0.3.0' ;;
  *"get deploy afk-hub"*AFK_CELL_CHART_DIGEST*) printf 'sha256:feed' ;;
  *"get deploy afk-hub"*) ;;
  *"get deploy afk-cell-agent -o json"*) echo '{"status":{"conditions":[]}}' ;;
  *"get pod -l app=afk-cell-agent -o json"*) echo '{"items":[]}' ;;
  *"get configmap afk-cell-agent-orders -o json"*) exit 1 ;;
  *" create --dry-run=client "*) cat > /dev/null; cat "$FAKE_ROLE" ;;
  *"get clusterrole afk-sessions-kube-state -o json"*) cat "$FAKE_ROLE" ;;
  *"get clusterrole afk-sessions-kube-gateway --ignore-not-found -o json"*) cat "$FAKE_GATEWAY_ROLE" ;;
  *"get namespaces -o name"*) printf 'namespace/state-fixture\\nnamespace/door-fixture\\n' ;;
  *"get pods -n state-fixture -o json"*|*" -n door-fixture -o json"*) cat "$FAKE_OBJECTS" ;;
esac
exit 0
`,
);
stand(
  "helm",
  `echo "helm $*" >> "$FAKE_LOG"
case "$*" in
  *" pull "*) d=""; prev=""; for a in "$@"; do [ "$prev" = --destination ] && d=$a; prev=$a; done; : > "$d/afk-cell-0.3.0.tgz" ;;
  *" history afk-cell "*) printf '[{"revision":7,"chart":"afk-cell-0.3.0","status":"deployed","description":""}]' ;;
  *" get values afk-cell "*) printf '%s' '{"cell":"fixture","part":"cell","chart":{"version":"0.3.0"}}' ;;
  *" template values "*|*" template state-values "*) name=$4; shift 4; if [ -n "$REAL_HELM" ]; then exec "$REAL_HELM" template "$name" "$@"; fi
    NODE_PATH="$ROOT/node_modules" exec node -e "$FAKE_VALUES" -- "\${@:2}" ;;
esac
exit 0
`,
);
stand("curl", "printf 200\n");
stand("shasum", `echo "feed  $3"\n`);

const cell = path.join(dir, "cells", "fixture");
mkdirSync(cell, { recursive: true });
const STATE_VALUES = "cell: fixture\nsessionsKube:\n  enabled: true\n  stateReads: [state-fixture]\n";
writeFileSync(path.join(cell, "cell.env"), "CELL_NAME=fixture\nCELL_KUBE_CONTEXT=fixture-cell\nHUB_KUBE_CONTEXT=fixture-hub\nCELL_VALUES=values.yaml\n");
writeFileSync(path.join(dir, "role.json"), JSON.stringify(ROLE));
writeFileSync(path.join(dir, "gateway-role.json"), JSON.stringify(GATEWAY_ROLE));

const pod = (env: object[]) => ({ items: [{ kind: "Pod", metadata: { name: "openbao-0" }, spec: { containers: [{ name: "openbao", env }] } }] });
const LEAKY = pod([{ name: "BAO_TOKEN", value: TOKEN }]);
const CLEAN = pod([{ name: "BAO_CACERT", value: "/openbao/userconfig/openbao-tls/ca.crt" }]);

let runs = 0;
function run(mode: "diff" | "check", objects: object, values = STATE_VALUES) {
  const n = ++runs;
  writeFileSync(path.join(cell, "values.yaml"), values);
  const log = path.join(dir, `calls-${n}`);
  writeFileSync(log, "");
  writeFileSync(path.join(dir, `objects-${n}.json`), JSON.stringify(objects));
  const r = spawnSync("bash", [INSTALL, cell], {
    encoding: "utf8",
    cwd: dir,
    timeout: 60_000,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      FAKE_LOG: log,
      FAKE_ROLE: path.join(dir, "role.json"),
      FAKE_GATEWAY_ROLE: path.join(dir, "gateway-role.json"),
      FAKE_OBJECTS: path.join(dir, `objects-${n}.json`),
      FAKE_VALUES,
      REAL_HELM,
      ROOT,
      AFK_DELIVERY_MODE: mode,
      AFK_DELIVERY_ID: "fixture-cell-fence@test",
    },
  });
  const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
  const read = calls.findIndex((c) => c.includes("get pods -n state-fixture -o json"));
  // Every render or install of the fence but the read's own render of its role.
  const fence = calls.map((c, i) => [c, i] as const).filter(([c]) => c.startsWith("helm ") && c.includes("afk-cell-fence") && !c.includes("--show-only templates/sessions-kube.yaml"));
  return { status: r.status, out: `${r.stdout}${r.stderr}`, calls, read, fence: fence.map(([, i]) => i) };
}

describe("a fence delivery where the cell's values name stateReads (AFK-8750) or gatewayReads (AFK-10911)", () => {
  it("stops a delivery on a literal credential there, before the fence renders, naming where and never the value", () => {
    const r = run("diff", LEAKY);
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(`the state reads' read: state-fixture Pod/openbao-0 spec.containers[0].env[BAO_TOKEN]: holds a GitHub token, ${TOKEN.length} characters`);
    expect(r.out).not.toContain(TOKEN.slice(4, 16));
    expect(r.read).toBeGreaterThanOrEqual(0);
    expect(r.fence).toEqual([]);
    expect(r.calls.some((c) => c.includes(" upgrade --install "))).toBe(false);
  });

  it("renders the role it reads from the chart it is to install", () => {
    const r = run("diff", LEAKY);
    const render = r.calls.findIndex((c) => c.includes("template afk-cell-fence") && c.includes("--show-only templates/sessions-kube.yaml"));
    expect(r.calls[render]).toContain("afk-cell-0.3.0.tgz");
    expect(render).toBeLessThan(r.read);
  });

  it("goes on to the fence where nothing there carries one, reading first", () => {
    const r = run("diff", CLEAN);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("✓ the state reads' read: 1 objects of 1 kinds, 1 literal fields, in state-fixture: no credential");
    expect(r.fence.length).toBeGreaterThan(0);
    expect(Math.min(...r.fence)).toBeGreaterThan(r.read);
  });

  it("stops check mode on one too, reading the role as bound, before any check runs", () => {
    const r = run("check", LEAKY);
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain("state-fixture Pod/openbao-0 spec.containers[0].env[BAO_TOKEN]: holds a GitHub token");
    expect(r.out).not.toContain(TOKEN.slice(4, 16));
    expect(r.calls).toContainEqual(expect.stringContaining("get clusterrole afk-sessions-kube-state -o json"));
    expect(r.calls.some((c) => c.includes("fence-probe"))).toBe(false);
  });

  const POLICY = { items: [{ kind: "BackendTrafficPolicy", metadata: { name: "afk-hub-join", annotations: { "afk.dev/authorization": `Bearer ${TOKEN}` } } }] };

  const GATEWAY_ONLY = "cell: fixture\nsessionsKube:\n  enabled: true\n  gatewayReads: [door-fixture]\n";

  it("stops check mode where the values name only gatewayReads, on a literal credential the gateway role hands out", () => {
    const r = run("check", POLICY, GATEWAY_ONLY);
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain("door-fixture BackendTrafficPolicy/afk-hub-join metadata.annotations[afk.dev/authorization]: holds a GitHub token");
    expect(r.out).not.toContain(TOKEN.slice(4, 16));
  });

  it("reads the gateway role as bound there, before any check runs", () => {
    const r = run("check", POLICY, GATEWAY_ONLY);
    expect(r.calls).toContainEqual(expect.stringContaining("get clusterrole afk-sessions-kube-gateway --ignore-not-found -o json"));
    expect(r.calls.some((c) => c.includes("fence-probe"))).toBe(false);
  });
});
