import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Agent, readConfig, type Kube } from "./agent.mts";

/**
 * Where a Do's throwaway environment's syncer keeps its store (AFK-8179),
 * decided under the roles the agent holds in a client's namespace
 * (AFK-8268): the client role reads claims and nothing in `apps`, so the
 * agent reads the claim a StatefulSet's syncer holds, never the StatefulSet.
 * The kube stand-in refuses every `apps` read with a 403, as that role does.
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
const NS = "fixture-shop-do-copy-52ff25b-66f2";
const CLAIM = `/api/v1/namespaces/${NS}/persistentvolumeclaims/data-vcluster-0`;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** An agent under the client role, with helm and kubectl stand-ins; `claim` is what reading the syncer's claim answers. */
function stood(claim: () => Promise<Record<string, any> | null>) {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-throwaway-store-"));
  dirs.push(dir);
  for (const [name, script] of [
    ["helm", `#!/bin/sh\necho "Release \\"$3\\" has been upgraded."\n`],
    ["kubectl", `#!/bin/sh\nif [ "$1" = apply ]; then cat > /dev/null; echo applied; exit 0; fi\nif [ "$3" = get ]; then printf '{"items":[]}'; exit 0; fi\necho ok\n`],
  ]) {
    writeFileSync(path.join(dir, name), script);
    chmodSync(path.join(dir, name), 0o755);
  }
  const config = Buffer.from("apiVersion: v1\nclusters:\n- cluster:\n    server: https://localhost:8443\n").toString("base64");
  const reads: string[] = [];
  const refuse = (p: string) => {
    throw new Error(`GET ${p}: 403 forbidden: User "system:serviceaccount:afk-cell-fixture:afk-cell-agent" cannot get resource in API group "apps"`);
  };
  const agent = new Agent(cfg, {
    get: async (p: string) => {
      reads.push(p);
      if (p.startsWith("/apis/apps/")) refuse(p);
      if (p === CLAIM) return claim();
      return p.endsWith("/secrets/vc-vcluster") ? { data: { config } } : null;
    },
    apply: async (_p: string, body: Record<string, any>) => body,
    create: async () => ({ status: { token: "t" } }),
    list: async (p: string) => (p.startsWith("/apis/apps/") ? refuse(p) : []),
    remove: async () => {},
    patch: async () => ({}),
    text: async () => "",
  } as Kube);
  agent.helm = path.join(dir, "helm");
  agent.kubectl = path.join(dir, "kubectl");
  const store = () => JSON.parse(readFileSync(path.join(dir, "vcluster-values.json"), "utf8")).controlPlane.statefulSet.persistence;
  return { agent, dir, reads, store };
}

describe("a throwaway environment's syncer store, under the client role (AFK-8268)", () => {
  it("goes on the node in a fresh namespace, read without touching apps", async () => {
    const s = stood(async () => null);
    const kc = await s.agent.environmentTarget(NS, true, s.dir, [], false, true);
    expect(readFileSync(kc, "utf8")).toContain(`server: https://vcluster.${NS}:443`);
    expect(s.store()).toEqual({ volumeClaim: { enabled: false }, dataVolume: [{ name: "data", emptyDir: { sizeLimit: "1Gi" } }] });
    expect(s.reads).toContain(CLAIM);
    expect(s.reads.some((p) => p.startsWith("/apis/apps/"))).toBe(false);
  });

  it("stays on the claim where the syncer's StatefulSet already holds one", async () => {
    const s = stood(async () => ({ metadata: { name: "data-vcluster-0" }, status: { phase: "Bound" } }));
    await s.agent.environmentTarget(NS, true, s.dir, [], false, true);
    expect(s.store()).toBeUndefined();
  });

  it("stops, rather than reading a refused claim as none, which would lose the cluster", async () => {
    const s = stood(async () => {
      throw new Error(`GET ${CLAIM}: 403 forbidden`);
    });
    await expect(s.agent.environmentTarget(NS, true, s.dir, [], false, true)).rejects.toThrow(/403/);
  });

  it("reads nothing of the store outside a throwaway environment", async () => {
    const s = stood(async () => null);
    await s.agent.environmentTarget(NS, true, s.dir, [], false, false);
    expect(s.store()).toBeUndefined();
    expect(s.reads).not.toContain(CLAIM);
  });
});
