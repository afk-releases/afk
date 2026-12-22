import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

/**
 * deploy/cell/install.sh's fence delivery where the cell's release reads
 * another chart than the hub names (AFK-2015, AFK-4679): it refuses while a
 * healthy agent upgrades itself, and puts back the hub's chart where the
 * agent can't start. The real script runs against stand-ins for kubectl,
 * helm, curl and shasum, a kubectl that answers the agent's Deployment and
 * pods as the cluster would print them. Its helm renders the throwaway
 * values chart (AFK-7602) with the real helm where there is one, and
 * otherwise as Helm merges values: each -f file, then --set and --set-file.
 */
const ROOT = path.join(__dirname, "../../..");
const INSTALL = path.join(ROOT, "deploy/cell/install.sh");

const REAL_HELM = spawnSync("bash", ["-c", "command -v helm"], { cwd: tmpdir(), encoding: "utf8" }).stdout.trim();
/** `helm template values <chart> [values args…]`, printing `.Values | toJson` as the throwaway chart does. */
const FAKE_VALUES = `
const { readFileSync } = require("node:fs");
const { parse } = require("yaml");
const args = process.argv.slice(1);
const merge = (a, b) => {
  for (const [k, v] of Object.entries(b ?? {})) a[k] = v && typeof v === "object" && !Array.isArray(v) && a[k] && typeof a[k] === "object" && !Array.isArray(a[k]) ? merge(a[k], v) : v;
  return a;
};
const at = (o, key, v) => { const p = key.split("."); p.slice(0, -1).reduce((x, k) => (x[k] ??= {}), o)[p.at(-1)] = v; };
const values = {}, sets = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "-f") merge(values, parse(readFileSync(args[++i], "utf8")));
  else if (args[i] === "--set") { const [k, v] = args[++i].split(/=(.*)/s); sets.push([k, /^-?\\d+$/.test(v) ? Number(v) : v === "true" ? true : v === "false" ? false : v === "null" ? null : v]); }
  else if (args[i] === "--set-file") { const [k, f] = args[++i].split(/=(.*)/s); sets.push([k, readFileSync(f, "utf8")]); }
}
for (const [k, v] of sets) at(values, k, v);
console.log("---\\n# Source: values/templates/values.json\\n" + JSON.stringify(values));
`;

const dir = mkdtempSync(path.join(tmpdir(), "cell-install-recovery-"));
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
  *"get deploy afk-cell-agent -o json"*) cat "$FAKE_DEPLOY" ;;
  *"get pod -l app=afk-cell-agent -o json"*) cat "$FAKE_PODS" ;;
  *"get configmap afk-cell-agent-orders -o json"*) [ -s "$FAKE_MARK" ] || exit 1; cat "$FAKE_MARK" ;;
  *"get pvc zot-data -o json"*) [ -n "\${FAKE_ZOT_CLAIM:-}" ] || exit 1; printf '%s' "$FAKE_ZOT_CLAIM" ;;
esac
exit 0
`,
);
stand(
  "helm",
  `echo "helm $*" >> "$FAKE_LOG"
case "$*" in
  *" pull "*) d=""; prev=""; for a in "$@"; do [ "$prev" = --destination ] && d=$a; prev=$a; done; : > "$d/afk-cell-0.3.0.tgz" ;;
  *" history afk-cell "*) [ -n "\${FAKE_HISTORY:-}" ] && { printf '%s' "$FAKE_HISTORY"; exit 0; }
    printf '[{"revision":7,"chart":"%s","status":"%s","description":"%s"}]' "$FAKE_CHART" "$FAKE_STATUS" "$FAKE_SAID" ;;
  *" get values afk-cell "*) printf '%s' "$FAKE_STORED" ;;
  *" template afk-cell "*) [ -z "\${FAKE_ZOT:-}" ] || printf -- '---\napiVersion: v1\nkind: PersistentVolumeClaim\nmetadata:\n  name: zot-data\nspec:\n  resources:\n    requests:\n      storage: %s\n' "$FAKE_ZOT" ;;
  *" template values "*) shift 4; for a in "$@"; do [ ! -f "$a" ] || echo "mode $(stat -c %a "$a") $a" >> "$FAKE_LOG"; done; if [ -n "$REAL_HELM" ]; then exec "$REAL_HELM" template values "$@"; fi
    NODE_PATH="$ROOT/node_modules" exec node -e "$FAKE_VALUES" -- "\${@:2}" ;;
esac
exit 0
`,
);
stand("curl", "printf 200\n");
stand("shasum", `echo "feed  $3"\n`);

const cell = path.join(dir, "cells", "fixture");
mkdirSync(cell, { recursive: true });
writeFileSync(path.join(cell, "values.yaml"), "cell: fixture\n");
writeFileSync(path.join(cell, "cell.env"), "CELL_NAME=fixture\nCELL_KUBE_CONTEXT=fixture-cell\nHUB_KUBE_CONTEXT=fixture-hub\nCELL_VALUES=values.yaml\n");

/** The clock install.sh's python reads, the real one: a moved `Date` would put every age days in the future. */
const scriptNow = () => performance.timeOrigin + performance.now();
const ago = (minutes: number) => new Date(scriptNow() - minutes * 60_000).toISOString();
type Pod = { ready?: boolean; restarts?: number; initRestarts?: number; madeAgo?: number; endedAgo?: number };
const pod = ({ ready = false, restarts = 0, initRestarts, madeAgo = 1, endedAgo }: Pod) => ({
  metadata: { name: "afk-cell-agent-6d9f-x2k4p", creationTimestamp: ago(madeAgo) },
  status: {
    conditions: [{ type: "Ready", status: ready ? "True" : "False" }],
    ...(initRestarts === undefined ? {} : { initContainerStatuses: [{ name: "unpack", restartCount: initRestarts }] }),
    containerStatuses: [
      { name: "agent", restartCount: restarts, ...(endedAgo === undefined ? {} : { lastState: { terminated: { exitCode: 1, finishedAt: ago(endedAgo) } } }) },
    ],
  },
});
const replicaFailure = (sinceAgo: number) => ({
  status: { conditions: [{ type: "ReplicaFailure", status: "True", reason: "FailedCreate", message: "pods is forbidden", lastTransitionTime: ago(sinceAgo) }] },
});

/** The agent's ConfigMap afk-cell-agent-orders (AFK-6062): its last round that took its hub's orders, `minutes` ago, at `chart`. */
const mark = (minutes: number, refused?: string, chart = "0.2.0") => ({
  data: { chart, at: ago(minutes), ...(refused ? { refusedUnsigned: refused, refusedWhy: `afk/charts/afk-cell:${refused} carries no signature` } : {}) },
});

let runs = 0;
/** The values a revision holds where the delivery gives the cell's values file as it is by default: the same. */
const SAME = { cell: "fixture", part: "cell", chart: { version: "0.3.0" } };
/**
 * A fence delivery against a cell whose release reads `chart` at `status`, with the agent's Deployment and pods as given,
 * the cell's values file `values`, and `history`'s revisions (oldest first), each holding `stored`.
 */
function deliver(o: {
  chart?: string;
  status?: string;
  said?: string;
  pods?: object[];
  deploy?: object;
  mark?: object;
  mode?: "apply" | "diff";
  values?: string;
  history?: object[];
  stored?: object | null;
  /** The size the cell's release renders for zot-data, and the live claim's request and capacity (AFK-10765). */
  zot?: { renders: string; request: string; capacity?: string };
}) {
  const n = ++runs;
  writeFileSync(path.join(cell, "values.yaml"), o.values ?? "cell: fixture\n");
  const log = path.join(dir, `calls-${n}`);
  writeFileSync(log, "");
  writeFileSync(path.join(dir, `pods-${n}.json`), JSON.stringify({ items: o.pods ?? [] }));
  writeFileSync(path.join(dir, `deploy-${n}.json`), JSON.stringify(o.deploy ?? { status: { conditions: [] } }));
  writeFileSync(path.join(dir, `mark-${n}.json`), o.mark ? JSON.stringify(o.mark) : "");
  const r = spawnSync("bash", [INSTALL, cell], {
    encoding: "utf8",
    cwd: dir,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      FAKE_LOG: log,
      FAKE_CHART: o.chart ?? "afk-cell-0.2.0",
      FAKE_STATUS: o.status ?? "deployed",
      FAKE_SAID: o.said ?? "",
      FAKE_PODS: path.join(dir, `pods-${n}.json`),
      FAKE_DEPLOY: path.join(dir, `deploy-${n}.json`),
      FAKE_MARK: path.join(dir, `mark-${n}.json`),
      FAKE_HISTORY: o.history ? JSON.stringify(o.history) : "",
      FAKE_STORED: JSON.stringify(o.stored === undefined ? SAME : o.stored),
      FAKE_VALUES,
      REAL_HELM,
      ROOT,
      AFK_DELIVERY_MODE: o.mode ?? "apply",
      AFK_DELIVERY_ID: "fixture-cell-fence@test",
      FAKE_ZOT: o.zot?.renders ?? "",
      FAKE_ZOT_CLAIM: o.zot
        ? JSON.stringify({ spec: { volumeName: "pv-zot", resources: { requests: { storage: o.zot.request } } }, status: { capacity: { storage: o.zot.capacity ?? o.zot.request } } })
        : "",
    },
  });
  const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
  return { status: r.status, out: r.stdout, err: r.stderr, calls, upgrades: calls.filter((c) => c.startsWith("helm ") && c.includes(" upgrade --install ")) };
}
const refused = (r: ReturnType<typeof deliver>) => {
  expect(r.status, r.err).toBe(2);
  expect(r.err).toContain("deliver once its agent has upgraded to the chart the hub names");
  expect(r.upgrades).toEqual([]);
};
const putBack = (r: ReturnType<typeof deliver>, why: string) => {
  expect(r.status, r.err).toBe(0);
  expect(r.out + r.err).toContain("its agent can't start or takes no orders");
  expect(r.out + r.err).toContain(why);
  expect(r.upgrades.map((c) => c.split(" upgrade --install ")[1].split(" ")[0])).toEqual(["afk-cell-fence", "afk-cell"]);
  expect(r.upgrades.every((c) => c.includes("afk-cell-0.3.0.tgz") && c.includes("--version 0.3.0"))).toBe(true);
};

describe("a fence delivery while the cell's release reads another chart (AFK-2015)", () => {
  it("is refused while a healthy agent upgrades itself", () => {
    refused(deliver({ pods: [pod({ ready: true, madeAgo: 600 })] }));
  });

  it("is refused while a new agent's pod is still coming up", () => {
    refused(deliver({ pods: [pod({ restarts: 1, madeAgo: 2 })] }));
  });

  it("is refused while Helm is still writing the release, whatever the agent", () => {
    refused(deliver({ status: "pending-upgrade", pods: [pod({ restarts: 9, madeAgo: 30 })] }));
  });

  it("is refused while the ReplicaSet has only just failed to make a pod", () => {
    refused(deliver({ deploy: replicaFailure(2) }));
  });

  it("installs as before where the release already reads the hub's chart", () => {
    const r = deliver({ chart: "afk-cell-0.3.0", pods: [pod({ ready: true })] });
    expect(r.status, r.err).toBe(0);
    expect(r.out + r.err).not.toContain("can't start");
    expect(r.upgrades).toHaveLength(2);
  });
});

describe("a cell whose agent can't start after its self-upgrade (AFK-4679)", () => {
  it("is put back where the agent crash-loops", () => {
    putBack(deliver({ pods: [pod({ restarts: 4 })] }), "has restarted 4 times");
  });

  it("is put back where the agent's init container keeps failing", () => {
    putBack(deliver({ pods: [pod({ initRestarts: 5 })] }), "has restarted 5 times");
  });

  it("is put back where the agent's pod has not been Ready for 10 minutes", () => {
    putBack(deliver({ pods: [pod({ madeAgo: 12 })] }), "was made 12 minutes ago");
  });

  it("is put back where no pod can be made, from a release whose upgrade failed", () => {
    putBack(deliver({ status: "failed", deploy: replicaFailure(15) }), "no pod: FailedCreate for 15 minutes");
  });

  it("says so in the change set, on the agent's restart", () => {
    const r = deliver({ pods: [pod({ restarts: 4 })], mode: "diff" });
    expect(r.status, r.err).toBe(0);
    expect(r.out).toMatch(/### afk-restart afk-cell-fixture Deployment\/afk-cell-agent it puts back an agent that can't start or takes no orders \(pod \S+ has restarted 4 times/);
  });
});

describe("a cell whose agent runs Ready but takes no orders from its hub (AFK-6062)", () => {
  const ready = pod({ ready: true, madeAgo: 120 });

  it("is put back where it can't reach its hub, Ready all the while, once its mark is 30 minutes old", () => {
    putBack(deliver({ pods: [ready], mark: mark(45) }), "its last round that took its hub's orders was 45 minutes ago, at chart 0.2.0");
  });

  it("is put back where its pod is caught Ready between a crash loop's backoffs", () => {
    putBack(deliver({ pods: [pod({ ready: true, restarts: 4, endedAgo: 1 })], mark: mark(2) }), "is Ready but has restarted 4 times, last ending 1 minutes ago");
  });

  it("is put back the same where it has written no mark yet, between a crash loop's backoffs", () => {
    putBack(deliver({ pods: [pod({ ready: true, restarts: 3, endedAgo: 0 })] }), "is Ready but has restarted 3 times");
  });

  it("says why in the change set, on the agent's restart", () => {
    const r = deliver({ pods: [ready], mark: mark(45), mode: "diff" });
    expect(r.status, r.err).toBe(0);
    expect(r.out).toMatch(/### afk-restart afk-cell-fixture Deployment\/afk-cell-agent it puts back an agent that can't start or takes no orders \(its last round that took its hub's orders was 45 minutes ago, at chart 0\.2\.0\)/);
  });

  it("is refused while a healthy agent that took orders a minute ago upgrades itself", () => {
    refused(deliver({ pods: [ready], mark: mark(1) }));
  });

  it("is refused for a healthy agent through a hub outage just short of the bound", () => {
    refused(deliver({ pods: [ready], mark: mark(29) }));
  });

  it("is refused for a Ready agent that restarted often, but not lately", () => {
    refused(deliver({ pods: [pod({ ready: true, restarts: 6, endedAgo: 90, madeAgo: 300 })], mark: mark(1) }));
  });

  it("is refused while Helm is still writing the release, however old the mark", () => {
    refused(deliver({ status: "pending-upgrade", pods: [ready], mark: mark(90) }));
  });

  it("never puts back a chart its agent refused as unsigned", () => {
    const r = deliver({ pods: [ready], mark: mark(45, "0.3.0") });
    expect(r.status, r.err).toBe(2);
    expect(r.err).toContain("refused afk-cell 0.3.0 as unsigned (afk/charts/afk-cell:0.3.0 carries no signature): not put back");
    expect(r.upgrades).toEqual([]);
  });

  it("puts back the hub's chart where the one the agent refused as unsigned is another", () => {
    putBack(deliver({ pods: [ready], mark: mark(45, "0.2.9") }), "45 minutes ago");
  });

  it("stays Ready while it can't reach its hub: the agent's pod has no probe, so the Service the fence's webhooks and the forwarders sit behind keeps its endpoint", () => {
    const agent = readFileSync(path.join(ROOT, "deploy/cell/chart/templates/agent.yaml"), "utf8");
    expect(agent).not.toMatch(/readinessProbe|livenessProbe|startupProbe/);
  });
});

describe("a cell whose agent's own upgrade wrote its pod but left the release failed (AFK-7565)", () => {
  const ready = pod({ ready: true, madeAgo: 120 });
  const shrink = "Upgrade afk-cell failed: cannot patch zot-data with kind PersistentVolumeClaim: field can not be less than previous value";

  it("is installed where the release reads failed at the hub's chart and its agent runs that chart and takes orders", () => {
    const r = deliver({ chart: "afk-cell-0.3.0", status: "failed", said: shrink, pods: [ready], mark: mark(1, undefined, "0.3.0") });
    expect(r.status, r.err).toBe(0);
    expect(r.out).toContain(`the cell's release afk-cell reads 'afk-cell-0.3.0 failed' (${shrink}), and its agent runs afk-cell 0.3.0 and takes its hub's orders: installing it so the release reads deployed`);
    expect(r.out + r.err).not.toContain("can't start");
    expect(r.upgrades.map((c) => c.split(" upgrade --install ")[1].split(" ")[0])).toEqual(["afk-cell-fence", "afk-cell"]);
  });

  it("is refused, naming why the upgrade failed, where the agent still runs the chart before", () => {
    const r = deliver({ chart: "afk-cell-0.3.0", status: "failed", said: shrink, pods: [ready], mark: mark(1) });
    refused(r);
    expect(r.err).toContain(`reads 'afk-cell-0.3.0 failed' (${shrink}), not afk-cell-0.3.0 deployed`);
  });

  it("is refused where an agent from before writes no mark", () => {
    refused(deliver({ chart: "afk-cell-0.3.0", status: "failed", pods: [ready] }));
  });

  it("is refused where the release reads failed at another chart, whatever the agent's mark", () => {
    refused(deliver({ chart: "afk-cell-0.2.0", status: "failed", pods: [ready], mark: mark(1, undefined, "0.3.0") }));
  });

  it("is refused while Helm is still writing the hub's chart", () => {
    refused(deliver({ chart: "afk-cell-0.3.0", status: "pending-upgrade", pods: [ready], mark: mark(1, undefined, "0.3.0") }));
  });

  it("says it has no description where the revision has none", () => {
    expect(deliver({ status: "failed", pods: [ready], mark: mark(1) }).err).toContain("reads 'afk-cell-0.2.0 failed' (no description), not");
  });
});

describe("a fence delivery whose values differ from those the agent's upgrades reuse (AFK-7602)", () => {
  const ready = pod({ ready: true, madeAgo: 120 });
  const diff = (o: Parameters<typeof deliver>[0]) => deliver({ chart: "afk-cell-0.3.0", pods: [ready], mode: "diff", ...o });
  const line = (r: ReturnType<typeof deliver>) => r.out.split("\n").filter((l) => l.startsWith("### afk-values "));

  it("names no line where the revision holds the values the delivery gives, as after a delivery at the same commit or the agent's own upgrade", () => {
    const r = diff({});
    expect(r.status, r.err).toBe(0);
    expect(line(r)).toEqual([]);
    expect(r.out).toContain("### afk-restart afk-cell-fixture Deployment/afk-cell-agent");
  });

  it("reads a null and an empty list alike on both sides, and a number as a number", () => {
    const r = diff({ values: "cell: fixture\ndoorPods: null\nemulate: []\nreplicas: 2\n", stored: { ...SAME, doorPods: null, emulate: [], replicas: 2 } });
    expect(r.status, r.err).toBe(0);
    expect(line(r)).toEqual([]);
  });

  it("names the release, the revision and the keys that differ, sorted, after the afk-cell block and before its restart", () => {
    const r = diff({ values: "cell: other\nzot:\n  size: 128Gi\n", stored: { ...SAME, zot: { size: "64Gi" } }, history: [{ revision: 98, chart: "afk-cell-0.3.0", status: "deployed" }] });
    expect(r.status, r.err).toBe(0);
    expect(line(r)).toEqual(["### afk-values afk-cell-fixture afk-cell 98 cell,zot.size"]);
    const at = (s: string) => r.out.indexOf(s);
    expect(at("### afk-release afk-cell afk-cell-fixture ")).toBeLessThan(at("### afk-values "));
    expect(at("### afk-values ")).toBeLessThan(at("### afk-restart "));
  });

  it("compares with the newest deployed revision, the one --reset-then-reuse-values reuses, past a failed one after it", () => {
    const history = [
      { revision: 97, chart: "afk-cell-0.2.0", status: "superseded" },
      { revision: 98, chart: "afk-cell-0.2.0", status: "deployed" },
      { revision: 99, chart: "afk-cell-0.3.0", status: "failed", description: "field can not be less than previous value" },
    ];
    const r = diff({ history, stored: { ...SAME, zot: { size: "64Gi" } }, mark: mark(1, undefined, "0.3.0") });
    expect(r.status, r.err).toBe(0);
    expect(r.calls.filter((c) => c.includes(" get values afk-cell "))).toEqual([expect.stringContaining("--revision 98 ")]);
    expect(line(r)).toEqual(["### afk-values afk-cell-fixture afk-cell 98 zot"]);
  });

  it("compares with the newest revision where none is deployed", () => {
    const r = diff({ history: [{ revision: 3, status: "failed" }, { revision: 4, chart: "afk-cell-0.3.0", status: "failed" }], stored: { ...SAME, cell: "other" }, mark: mark(1, undefined, "0.3.0") });
    expect(line(r)).toEqual(["### afk-values afk-cell-fixture afk-cell 4 cell"]);
  });

  it("names a list by its key, and never prints a value, on stdout or stderr", () => {
    const r = diff({ values: "cell: fixture\nemulate: [one-fixture-value]\nzot:\n  secret: fixture-secret-given\n", stored: { ...SAME, emulate: ["two-fixture-value"], zot: { secret: "fixture-secret-held" }, joinToken: "fixture-join-token" } });
    expect(r.status, r.err).toBe(0);
    expect(line(r)).toEqual(["### afk-values afk-cell-fixture afk-cell 7 emulate,joinToken,zot.secret"]);
    for (const v of ["one-fixture-value", "two-fixture-value", "fixture-secret-given", "fixture-secret-held", "fixture-join-token"]) expect(r.out + r.err).not.toContain(v);
  });

  it("reads a revision with no values at all as holding none", () => {
    expect(line(diff({ stored: null }))).toEqual(["### afk-values afk-cell-fixture afk-cell 7 cell,chart,part"]);
  });

  it("keeps the values it reads in the script's own directory, at mode 600, gone once it ends", () => {
    const r = diff({ stored: { ...SAME, joinToken: "fixture-join-token" } });
    const stored = r.calls.find((c) => c.startsWith("mode ") && c.endsWith("/reused-afk-cell/stored.json"))!;
    expect(stored).toMatch(/^mode 600 /);
    expect(existsSync(stored.split(" ")[2])).toBe(false);
  });

  it("reads nothing of the revision's values when it applies", () => {
    const r = deliver({ chart: "afk-cell-0.3.0", pods: [ready], stored: { ...SAME, cell: "other" } });
    expect(r.status, r.err).toBe(0);
    expect(r.calls.filter((c) => c.includes(" get values ") || c.includes(" template values "))).toEqual([]);
    expect(r.upgrades).toHaveLength(2);
  });
});

describe("the cell Zot's disk in a fence delivery (AFK-10765)", () => {
  const ready = pod({ ready: true, madeAgo: 120 });
  const at = (r: ReturnType<typeof deliver>, s: string) => r.calls.findIndex((c) => c.includes(s));

  it("prints the grow after the afk-cell block in diff mode, as a claim's line of its own", () => {
    const r = deliver({ chart: "afk-cell-0.3.0", pods: [ready], mode: "diff", zot: { renders: "128Gi", request: "64Gi" } });
    expect(r.status, r.err).toBe(0);
    const grow = r.out.split("\n").filter((l) => l.startsWith("### afk-grow "));
    expect(grow).toEqual(["### afk-grow afk-cell-fixture PersistentVolumeClaim/zot-data zot-data grows from 64.0 GB to 128.0 GB; the cell Zot's disk grows before the cell's release, which then finds it at the size"]);
    expect(r.out.indexOf("### afk-release afk-cell afk-cell-fixture ")).toBeLessThan(r.out.indexOf("### afk-grow "));
    expect(r.out).toContain("### afk-restart afk-cell-fixture Deployment/zot the cell's Zot");
    expect(r.calls.some((c) => c.includes(" patch ") || c.includes(" scale "))).toBe(false);
  });

  it("grows the claim after the fence and before the cell's release in apply mode", () => {
    const r = deliver({ chart: "afk-cell-0.3.0", pods: [ready], zot: { renders: "128Gi", request: "128Gi" } });
    expect(r.status, r.err).toBe(0);
    const read = r.calls.map((c, i) => (c.includes("get pvc zot-data -o json") ? i : -1)).filter((i) => i >= 0);
    expect(read.length).toBeGreaterThan(0);
    const fence = at(r, " upgrade --install afk-cell-fence ");
    const cell = at(r, " upgrade --install afk-cell ");
    expect(read.at(-1)!).toBeGreaterThan(fence);
    expect(read.at(-1)!).toBeLessThan(cell);
  });

  it("refuses a size below the claim's before anything is installed, in either mode", () => {
    for (const mode of ["apply", "diff"] as const) {
      const r = deliver({ chart: "afk-cell-0.3.0", pods: [ready], mode, zot: { renders: "64Gi", request: "128Gi" } });
      expect(r.status).not.toBe(0);
      expect(r.err).toContain("a claim never shrinks, so nothing was changed");
      expect(r.upgrades).toEqual([]);
      expect(r.out).not.toContain("### afk-release");
    }
  });

  it("reads nothing of the claim where the release renders none", () => {
    const r = deliver({ chart: "afk-cell-0.3.0", pods: [ready] });
    expect(r.status, r.err).toBe(0);
    expect(r.calls.some((c) => c.includes("zot-data"))).toBe(false);
  });
});
