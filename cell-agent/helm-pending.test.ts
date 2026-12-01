import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Agent, pendingRevision, readConfig, type Kube } from "./agent.mts";

/**
 * An environment's helm lock (AFK-6145): an agent replaced while its helm
 * ran, or helm killed at its timeout, leaves the release's newest revision
 * pending, and helm then refuses every upgrade after it. The next deploy
 * clears that revision and deploys, unless a run of this agent's is still
 * under way on it. helm and kubectl are stand-ins over a directory holding
 * one file per revision, `<release>.<revision>`, whose text is its status,
 * as helm's storage Secrets carry it in their labels.
 */

const cfg = readConfig({
  CELL_NAME: "fixture",
  CELL_NAMESPACE: "afk-cell-fixture",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.fixture.example.test",
  CELL_CLIENT_ROLE: "afk-cell-fixture-client",
  CELL_ENV_DOMAIN: "cell.afk.example.com",
  CELL_ENV_GATEWAY: JSON.stringify({ name: "environments", namespace: "afk-cell-fixture" }),
  CELL_ENV_INGRESS_PODS: JSON.stringify({ namespace: "envoy-gateway-system", labels: { app: "envoy" } }),
});
const NS = "fixture-shop-integration";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** An agent whose helm and kubectl are the stand-ins, over a fresh state directory. */
function stood(kube: Partial<Kube> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-helm-pending-"));
  dirs.push(dir);
  const state = path.join(dir, "state");
  mkdirSync(state);
  const kubectl = path.join(dir, "kubectl");
  writeFileSync(
    kubectl,
    `#!/bin/sh
S='${state}'
echo "kubectl $*" >> '${dir}/calls'
if [ "$1" = apply ]; then cat > /dev/null; echo applied; exit 0; fi
if [ "$3" = get ] && [ "$4" = secrets ]; then
  # The first list waits on the test's latch where it sets one.
  if [ -f '${dir}/latch' ] && [ ! -f '${dir}/listed' ]; then touch '${dir}/listed'; while [ -f '${dir}/latch' ]; do sleep 0.05; done; fi
  touch '${dir}/listed'
  rel=\${6#owner=helm,name=}; printf '{"items":['; sep=
  for f in "$S/$rel".*; do
    [ -e "$f" ] || continue; v=\${f##*.}
    printf '%s{"metadata":{"name":"sh.helm.release.v1.%s.v%s","labels":{"owner":"helm","name":"%s","version":"%s","status":"%s"}}}' "$sep" "$rel" "$v" "$rel" "$v" "$(cat "$f")"; sep=,
  done
  printf ']}'; exit 0
fi
if [ "$3" = delete ]; then
  n=\${5#sh.helm.release.v1.}; rm -f "$S/\${n%.v*}.\${n##*.v}"; echo "secret \\"$5\\" deleted"; exit 0
fi
echo ok
`,
  );
  const helm = path.join(dir, "helm");
  writeFileSync(
    helm,
    `#!/bin/sh
S='${state}'
echo "helm $*" >> '${dir}/calls'
rel=$3
busy() { echo 'Error: UPGRADE FAILED: another operation (install/upgrade/rollback) is in progress' >&2; exit 1; }
# One run at a time, as helm's own lock: the directory is made atomically, or this run is refused.
mkdir '${dir}'/run-"$rel" 2>/dev/null || busy
last=$(ls "$S" | grep "^$rel\\." | sed "s/^$rel\\.//" | sort -n | tail -1)
if [ -n "$last" ] && grep -q '^pending' "$S/$rel.$last"; then rmdir '${dir}'/run-"$rel"; busy; fi
n=$(( \${last:-0} + 1 ))
if [ -z "$last" ]; then echo pending-install > "$S/$rel.$n"; else echo pending-upgrade > "$S/$rel.$n"; fi
while [ -f '${dir}/hold' ]; do sleep 0.05; done
echo deployed > "$S/$rel.$n"
rmdir '${dir}'/run-"$rel"
echo "Release \\"$rel\\" has been upgraded. REVISION: $n"
`,
  );
  chmodSync(kubectl, 0o755);
  chmodSync(helm, 0o755);
  const agent = new Agent(cfg, {
    get: async () => null,
    apply: async (_p: string, body: Record<string, any>) => body,
    create: async () => ({ status: { token: "t" } }),
    list: async () => [],
    remove: async () => {},
    patch: async () => ({}),
    text: async () => "",
    ...kube,
  } as Kube);
  agent.helm = helm;
  agent.kubectl = kubectl;
  const revisions = (release: string) =>
    Object.fromEntries(
      readdirSync(state)
        .filter((f) => f.startsWith(`${release}.`))
        .map((f) => [Number(f.slice(release.length + 1)), readFileSync(path.join(state, f), "utf8").trim()]),
    );
  const left = (release: string, revs: Record<number, string>) => {
    for (const [v, status] of Object.entries(revs)) writeFileSync(path.join(state, `${release}.${v}`), status);
  };
  const latch = (on: boolean) => (on ? writeFileSync(path.join(dir, "latch"), "") : rmSync(path.join(dir, "latch"), { force: true }));
  const hold = (on: boolean) => (on ? writeFileSync(path.join(dir, "hold"), "") : rmSync(path.join(dir, "hold"), { force: true }));
  const calls = () => (existsSync(path.join(dir, "calls")) ? readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n") : []);
  return { agent, dir, revisions, left, hold, calls, latch };
}

const opts = { env: { KUBECONFIG: "/dev/null" }, timeoutMs: 30_000 };

describe("an environment's release left pending by a helm run that ended (AFK-6145)", () => {
  it("clears the pending revision and deploys on the next try", async () => {
    const s = stood();
    s.left("integration", { 1: "superseded", 2: "deployed", 3: "pending-upgrade" });
    const log: string[] = [];
    const out = await s.agent.helmUpgrade("virtual", NS, "integration", ["./chart", "--namespace", NS], opts, log);
    expect(out).toContain("REVISION: 3");
    expect(s.revisions("integration")).toEqual({ 1: "superseded", 2: "deployed", 3: "deployed" });
    expect(log).toEqual(["cleared integration's revision 3, left pending-upgrade by a helm run that ended unfinished"]);
    expect(s.calls()).toContain(`kubectl -n ${NS} delete secret sh.helm.release.v1.integration.v3 --ignore-not-found`);
  });

  it("clears an install that never finished, with no deployed revision before it", async () => {
    const s = stood();
    s.left("do", { 1: "pending-install" });
    const log: string[] = [];
    await s.agent.helmUpgrade("virtual", NS, "do", ["./chart"], opts, log);
    expect(s.revisions("do")).toEqual({ 1: "deployed" });
    expect(log[0]).toMatch(/revision 1, left pending-install/);
  });

  it("leaves a settled release as it is", async () => {
    const s = stood();
    s.left("integration", { 4: "failed", 5: "deployed" });
    const log: string[] = [];
    await s.agent.helmUpgrade("host", NS, "integration", ["./chart"], opts, log);
    expect(s.revisions("integration")).toEqual({ 4: "failed", 5: "deployed", 6: "deployed" });
    expect(log).toEqual([]);
    expect(s.calls().some((c) => c.includes(" delete "))).toBe(false);
  });

  it("leaves a release alone while a run of its own is under way on it", async () => {
    const s = stood();
    s.left("integration", { 1: "deployed" });
    s.hold(true);
    const first = s.agent.helmUpgrade("host", NS, "integration", ["./chart"], opts, []);
    while (s.revisions("integration")[2] !== "pending-upgrade") await new Promise((r) => setTimeout(r, 20));
    const log: string[] = [];
    await expect(s.agent.helmUpgrade("host", NS, "integration", ["./chart"], opts, log)).rejects.toThrow(/another operation \(install\/upgrade\/rollback\) is in progress/);
    expect(log).toEqual([]);
    expect(s.revisions("integration")[2]).toBe("pending-upgrade");
    s.hold(false);
    await first;
    expect(s.revisions("integration")).toEqual({ 1: "deployed", 2: "deployed" });
    expect(s.agent.helmRuns.size).toBe(0);
  });

  it("never clears a run of its own that a second call starts while the first still reads the release", async () => {
    const s = stood();
    s.left("integration", { 1: "deployed" });
    s.hold(true);
    s.latch(true);
    const logs: string[][] = [[], []];
    const first = s.agent.helmUpgrade("host", NS, "integration", ["./chart"], opts, logs[0]);
    first.catch(() => {});
    while (!s.calls().some((c) => c.includes(" get secrets "))) await new Promise((r) => setTimeout(r, 20));
    const second = s.agent.helmUpgrade("host", NS, "integration", ["./chart"], opts, logs[1]);
    second.catch(() => {});
    // The first's list is held: give the second every chance to reach helm and write its revision.
    for (const until = Date.now() + 1_500; Date.now() < until && s.revisions("integration")[2] === undefined; ) await new Promise((r) => setTimeout(r, 20));
    expect(s.calls().filter((c) => c.startsWith("helm "))).toEqual([]);
    s.latch(false);
    // Both then run helm; whichever starts second is refused by the other, as helm's lock does.
    let refused = false;
    await Promise.race([first, second]).catch(() => (refused = true));
    expect(refused).toBe(true);
    s.hold(false);
    const out = await Promise.allSettled([first, second]);
    expect(s.calls().some((c) => c.includes(" delete "))).toBe(false);
    expect(logs.flat()).toEqual([]);
    const errors = out.flatMap((o) => (o.status === "rejected" ? [String(o.reason)] : []));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/another operation \(install\/upgrade\/rollback\) is in progress/);
    expect(s.revisions("integration")).toEqual({ 1: "deployed", 2: "deployed" });
    expect(s.agent.helmRuns.size).toBe(0);
  });

  it("clears the virtual cluster's own release before its step", async () => {
    const config = Buffer.from("apiVersion: v1\nclusters:\n- cluster:\n    server: https://localhost:8443\n").toString("base64");
    const s = stood({ get: async (p: string) => (p.endsWith("/secrets/vc-vcluster") ? { data: { config } } : null) });
    s.left("vcluster", { 7: "deployed", 8: "pending-upgrade" });
    const log: string[] = [];
    const kc = await s.agent.environmentTarget(NS, true, s.dir, log);
    expect(readFileSync(kc, "utf8")).toContain(`server: https://vcluster.${NS}:443`);
    expect(s.revisions("vcluster")).toEqual({ 7: "deployed", 8: "deployed" });
    expect(log.slice(0, 2)).toEqual(["▶ its virtual cluster", "cleared vcluster's revision 8, left pending-upgrade by a helm run that ended unfinished"]);
  });
});

describe("pendingRevision", () => {
  const secret = (version: number, status: string) => ({ metadata: { name: `sh.helm.release.v1.r.v${version}`, labels: { owner: "helm", name: "r", version: String(version), status } } });

  it("names the newest revision only where it reads pending", () => {
    expect(pendingRevision([secret(2, "deployed"), secret(10, "pending-rollback"), secret(9, "superseded")])).toEqual({ name: "sh.helm.release.v1.r.v10", version: 10, status: "pending-rollback" });
    expect(pendingRevision([secret(3, "pending-upgrade"), secret(4, "deployed")])).toBeNull();
    expect(pendingRevision([])).toBeNull();
  });
});
