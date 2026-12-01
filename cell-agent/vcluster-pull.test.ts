import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Agent, readConfig, upstreamFetchEnv, type Kube } from "./agent.mts";

/**
 * The vcluster chart's fetch, for an environment that declares `cluster:
 * virtual`, behind the installation's proxy and an inspecting proxy's CA
 * (AFK-11106). The agent's own process takes neither, so the chart is pulled
 * first with the proxy and the CA bundle buildctl trusts, and installed from
 * the archive with the deployer's kubeconfig alone; with neither set, the
 * upgrade fetches the chart by its repo, as before.
 */

const UPSTREAM_CA = "-----BEGIN CERTIFICATE-----\nUPSTREAM\n-----END CERTIFICATE-----";
const PROXY_URL = "http://proxy.corp.example:8080";
const base = {
  CELL_NAME: "fixture",
  CELL_NAMESPACE: "afk-cell-fixture",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.fixture.example.test",
  CELL_CLIENT_ROLE: "afk-cell-fixture-client",
  CELL_ENV_DOMAIN: "cell.afk.example.com",
  CELL_ENV_GATEWAY: JSON.stringify({ name: "environments", namespace: "afk-cell-fixture" }),
  CELL_ENV_INGRESS_PODS: JSON.stringify({ namespace: "envoy-gateway-system", labels: { app: "envoy" } }),
};
const proxy = { CELL_GATEWAY: "1", CELL_GATEWAY_UPSTREAM: "proxy.corp.example:8080", CELL_GATEWAY_UPSTREAM_TOKEN: "0", CELL_GATEWAY_UPSTREAM_NO_PROXY: ".svc,.cluster.local" };
const ca = { CELL_GATEWAY_UPSTREAM_CA: UPSTREAM_CA };
const NS = "fixture-shop-do-copy-52ff25b-66f2";
// What the agent's helm would otherwise inherit from the pod running this test.
const INHERITED = ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy", "NO_PROXY", "no_proxy", "SSL_CERT_FILE", "KUBECONFIG"];

const dirs: string[] = [];
let kept: Record<string, string | undefined> = {};
beforeEach(() => {
  kept = Object.fromEntries(INHERITED.map((k) => [k, process.env[k]]));
  for (const k of INHERITED) delete process.env[k];
});
afterEach(() => {
  for (const [k, v] of Object.entries(kept)) if (v === undefined) delete process.env[k];
  else process.env[k] = v;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

type Call = { argv: string[]; proxy: string; cert: string; kubeconfig: string };

/** An agent with a stand-in helm that records each call's argv, proxy, SSL_CERT_FILE and KUBECONFIG, and whose `pull` leaves an archive. */
function stood(env: Record<string, string>) {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-vcluster-pull-"));
  dirs.push(dir);
  const calls = path.join(dir, "calls");
  for (const [name, script] of [
    [
      "helm",
      `#!/bin/sh\n{ printf '%s\\t' "\${HTTPS_PROXY:-}" "\${SSL_CERT_FILE:-}" "\${KUBECONFIG:-}"; printf '%s ' "$@"; echo; } >> "${calls}"\n` +
        // As helm: its pull writes <chart>-<version>.tgz under --destination, and its upgrade fails on a chart path that isn't there.
        `if [ "$1" = pull ]; then for a; do [ "$prev" = --version ] && v="$a"; [ "$prev" = --destination ] && d="$a"; prev="$a"; done; touch "$d/$2-$v.tgz"; fi\n` +
          `case "$4" in /*) [ -f "$4" ] || { echo "Error: path \"$4\" not found" >&2; exit 1; } ;; esac\necho done\n`,
    ],
    ["kubectl", `#!/bin/sh\nif [ "$1" = apply ]; then cat > /dev/null; echo applied; exit 0; fi\nif [ "$3" = get ]; then printf '{"items":[]}'; exit 0; fi\necho ok\n`],
  ]) {
    writeFileSync(path.join(dir, name), script);
    chmodSync(path.join(dir, name), 0o755);
  }
  const config = Buffer.from("apiVersion: v1\nclusters:\n- cluster:\n    server: https://localhost:8443\n").toString("base64");
  const agent = new Agent(readConfig({ ...base, ...env }), {
    get: async (p: string) => (p.endsWith("/secrets/vc-vcluster") ? { data: { config } } : null),
    apply: async (_p: string, body: Record<string, any>) => body,
    create: async () => ({ status: { token: "t" } }),
    list: async () => [],
    remove: async () => {},
    patch: async () => ({}),
    text: async () => "",
  } as Kube);
  agent.helm = path.join(dir, "helm");
  agent.kubectl = path.join(dir, "kubectl");
  const read = (): Call[] =>
    readFileSync(calls, "utf8").replace(/\n$/, "").split("\n").map((l) => {
      const [p, cert, kubeconfig, argv] = l.split("\t");
      return { proxy: p, cert, kubeconfig, argv: argv.trim().split(" ") };
    });
  return { agent, dir, read };
}

async function install(env: Record<string, string>) {
  const s = stood(env);
  await s.agent.environmentTarget(NS, true, s.dir, []);
  if (s.agent.buildctlCa) dirs.push(s.agent.buildctlCa);
  return { ...s, calls: s.read() };
}

describe("the vcluster chart's fetch behind the installation's proxy and CA (AFK-11106)", () => {
  it("is the proxy and the CA bundle, as buildctl's, each where it is set", () => {
    const up = readConfig({ ...base, ...proxy }).gatewayUpstream;
    expect([upstreamFetchEnv(up, "/tmp/ca.crt"), upstreamFetchEnv(null, "/tmp/ca.crt"), upstreamFetchEnv(up, null), upstreamFetchEnv(null, null)]).toEqual([
      expect.objectContaining({ HTTPS_PROXY: PROXY_URL, SSL_CERT_FILE: "/tmp/ca.crt" }),
      { SSL_CERT_FILE: "/tmp/ca.crt" },
      expect.not.objectContaining({ SSL_CERT_FILE: expect.anything() }),
      {},
    ]);
  });

  it("pulls through the proxy trusting the CA, then installs the archive with the kubeconfig alone", async () => {
    const { agent, dir, calls } = await install({ ...proxy, ...ca });
    const archive = path.join(dir, "vcluster-chart", "vcluster-0.37.3.tgz");
    expect(calls.map((c) => ({ ...c, argv: c.argv.slice(0, 6) }))).toEqual([
      { argv: ["pull", "vcluster", "--repo", "https://charts.loft.sh", "--version", "0.37.3"], proxy: PROXY_URL, cert: agent.buildctlCa, kubeconfig: "" },
      { argv: ["upgrade", "--install", "vcluster", archive, "--namespace", NS], proxy: "", cert: "", kubeconfig: path.join(dir, "kubeconfig-host") },
    ]);
    expect(readFileSync(agent.buildctlCa!, "utf8").endsWith(`${UPSTREAM_CA}\n`)).toBe(true);
  });

  it("pulls trusting the CA where an inspecting network names no proxy", async () => {
    const { agent, calls } = await install(ca);
    expect(calls).toMatchObject([
      { argv: expect.arrayContaining(["pull"]), proxy: "", cert: agent.buildctlCa },
      { argv: expect.arrayContaining([expect.stringMatching(/vcluster-chart\/vcluster-0\.37\.3\.tgz$/)]), proxy: "", cert: "" },
    ]);
  });

  it("pulls through the proxy with the system's roots alone where no CA is set", async () => {
    const { agent, calls } = await install(proxy);
    expect(calls).toMatchObject([
      { argv: expect.arrayContaining(["pull"]), proxy: PROXY_URL, cert: "" },
      { argv: expect.arrayContaining(["upgrade"]), proxy: "", cert: "" },
    ]);
    expect(agent.buildctlCa).toBeNull();
  });

  it("fetches the chart in the upgrade itself, as before, where the cell sets neither", async () => {
    const { calls } = await install({});
    expect(calls).toMatchObject([
      { argv: ["upgrade", "--install", "vcluster", "vcluster", "--repo", "https://charts.loft.sh", "--version", "0.37.3", "--namespace", NS, "-f", expect.any(String), "--wait", "--timeout", "10m"], proxy: "", cert: "" },
    ]);
  });
});
