import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";
import type { HelmTargetSpec } from "../domain/releases";

/**
 * A deliverer's token minted at each use (AFK-2443): `minted:<namespace>/<service
 * account>` as a target's credential, a TokenRequest by afk's own server on
 * its own cluster alone, an hour's token re-minted once it runs low, and the
 * declaration rules around it. The cluster is a stand-in that records each
 * TokenRequest; kubectl is a script that logs which token each call carried.
 */
vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const { isMinted, MINTED_FRESH_S, MINTED_TTL_S, mintedStale, parseMinted, setMintDepsForTests, writeMinted } = await import("./minted");
const { kubeAs } = await import("./exec");
const { describeTarget, helmTargetSchema, targetProblem, terraformJobTargetSchema } = await import("./targets");

const dir = mkdtempSync(path.join(tmpdir(), "afk-minted-"));
const CA = Buffer.from("-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----\n");

/** A cluster that answers each TokenRequest with a numbered token lapsing `ttl` seconds on (the asked length where unset). */
function cluster(o: { own?: string | null; ttl?: number; fail?: string } = {}) {
  const asked: { namespace: string; serviceAccount: string; expirationSeconds: number }[] = [];
  setMintDepsForTests({
    ownContext: () => (o.own === undefined ? "fixture-hub" : o.own),
    cluster: () => ({ server: "https://10.0.0.1:443", ca: CA }),
    tokenRequest: async (d, expirationSeconds) => {
      if (o.fail) throw new Error(o.fail);
      asked.push({ ...d, expirationSeconds });
      return { status: { token: `token-${asked.length}`, expirationTimestamp: new Date(Date.now() + (o.ttl ?? expirationSeconds) * 1000).toISOString() } };
    },
  });
  return asked;
}

afterEach(() => {
  setMintDepsForTests(null);
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("a minted deliverer's credential (AFK-2443)", () => {
  it("names one namespace and one ServiceAccount, and nothing else reads as one", () => {
    expect(isMinted("minted:afk-deliver-hub/afk-deliver-hub")).toBe(true);
    expect(isMinted("openbao:delivery/board/clients/c/hub-deliverer")).toBe(false);
    expect(isMinted(null)).toBe(false);
    expect(parseMinted("minted:afk-deliver-hub/afk-deliver-hub")).toEqual({ namespace: "afk-deliver-hub", serviceAccount: "afk-deliver-hub" });
    for (const bad of ["minted:", "minted:ns", "minted:ns/", "minted:ns/sa/x", "minted:NS/sa", "minted:../sa", "minted:ns/sa?x=1"]) {
      expect(parseMinted(bad), bad).toMatch(/isn't minted:<namespace>\/<service account>/);
    }
  });
});

describe("minting a deliverer's token (AFK-2443)", () => {
  it("asks its own cluster for an hour's token for that deliverer, and writes a mode-600 kubeconfig whose one context is the target's", async () => {
    const asked = cluster();
    const file = path.join(dir, "one");
    const m = await writeMinted("minted:afk-deliver-bundle/afk-deliver-bundle", "fixture-hub", file);
    expect(asked).toEqual([{ namespace: "afk-deliver-bundle", serviceAccount: "afk-deliver-bundle", expirationSeconds: 3600 }]);
    expect(MINTED_TTL_S).toBe(3600);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const kc = parseYaml(readFileSync(file, "utf8"));
    expect(kc["current-context"]).toBe("fixture-hub");
    expect(kc.contexts).toEqual([{ name: "fixture-hub", context: { cluster: "fixture-hub", user: "afk-deliver-bundle" } }]);
    expect(kc.clusters).toEqual([{ name: "fixture-hub", cluster: { server: "https://10.0.0.1:443", "certificate-authority-data": CA.toString("base64") } }]);
    expect(kc.users).toEqual([{ name: "afk-deliver-bundle", user: { token: "token-1" } }]);
    expect(m.expiresAt - Date.now()).toBeGreaterThan(59 * 60_000);
  });

  it("refuses a target on any cluster but the hub's own, and a hub whose chart names none, asking nothing", async () => {
    const asked = cluster();
    await expect(writeMinted("minted:afk-deliver-cell/afk-deliver-cell", "fixture-cell", path.join(dir, "elsewhere"))).rejects.toThrow(
      /hub's own cluster, fixture-hub, and the target is on fixture-cell: a deliverer elsewhere keeps its pasted kubeconfig/,
    );
    cluster({ own: null });
    await expect(writeMinted("minted:afk-deliver-cell/afk-deliver-cell", "fixture-hub", path.join(dir, "unnamed"))).rejects.toThrow(/names no kubeContext/);
    expect(asked).toEqual([]);
    expect(existsSync(path.join(dir, "elsewhere"))).toBe(false);
  });

  it("refuses a token the cluster stretched past the hour, and says what the cluster said when it refuses", async () => {
    cluster({ ttl: 365 * 24 * 3600 });
    await expect(writeMinted("minted:afk-deliver-hub/afk-deliver-hub", "fixture-hub", path.join(dir, "stretched"))).rejects.toThrow(/past the hour asked for, so it is not used/);
    expect(existsSync(path.join(dir, "stretched"))).toBe(false);
    cluster({ fail: "POST /api/v1/namespaces/afk-deliver-hub/serviceaccounts/afk-deliver-hub/token: the cluster's API answered 403 forbidden" });
    await expect(writeMinted("minted:afk-deliver-hub/afk-deliver-hub", "fixture-hub", path.join(dir, "refused"))).rejects.toThrow(
      /minting a token for afk-deliver-hub\/afk-deliver-hub failed: .*403 forbidden/,
    );
  });

  it("reads a token as stale once less than 45 minutes are left", () => {
    expect(MINTED_FRESH_S).toBe(45 * 60);
    const now = Date.now();
    expect(mintedStale({ file: "", expiresAt: now + 46 * 60_000 }, now)).toBe(false);
    expect(mintedStale({ file: "", expiresAt: now + 44 * 60_000 }, now)).toBe(true);
  });
});

describe("kubectl as a minted deliverer (AFK-2443)", () => {
  /** kubectl that logs the token its kubeconfig carries, one call a line. */
  function fakeKubectl(at: string): () => string[] {
    mkdirSync(at, { recursive: true });
    const bin = path.join(at, "kubectl");
    writeFileSync(bin, `#!/bin/sh\nwhile [ "$1" != --kubeconfig ]; do shift; done\ngrep -o 'token-[0-9]*' "$2" >> "${at}/calls"\n`, { mode: 0o755 });
    vi.stubEnv("AFK_KUBECTL", bin);
    return () => (existsSync(path.join(at, "calls")) ? readFileSync(path.join(at, "calls"), "utf8").trim().split("\n") : []);
  }

  it("mints once for a call made in the hour's first quarter, mints again for one made after, and leaves no kubeconfig behind", async () => {
    const asked = cluster();
    const calls = fakeKubectl(path.join(dir, "kubectl-a"));
    let held = "";
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    await kubeAs({ context: "fixture-hub", credential: "minted:afk-deliver-terraform/afk-deliver-terraform" }, async (k, env) => {
      held = env.KUBECONFIG;
      await k(["get", "jobs"]);
      vi.setSystemTime(start + 10 * 60_000);
      await k(["get", "jobs"]);
      vi.setSystemTime(start + 20 * 60_000);
      await k(["get", "jobs"]);
      await k(["get", "jobs"]);
    });
    expect(calls()).toEqual(["token-1", "token-1", "token-2", "token-2"]);
    expect(asked).toHaveLength(2);
    expect(existsSync(held)).toBe(false);
  });

  it("refuses before kubectl runs where the target is on another cluster", async () => {
    cluster();
    const calls = fakeKubectl(path.join(dir, "kubectl-b"));
    await expect(kubeAs({ context: "afk-stg", credential: "minted:afk-deliver-hub/afk-deliver-hub" }, (k) => k(["get", "pods"]))).rejects.toThrow(/keeps its pasted kubeconfig/);
    expect(calls()).toEqual([]);
  });
});

describe("a target that names a minted deliverer (AFK-2443)", () => {
  const product = { name: "afk", repos: [{ name: "fixture-deploy" }] } as never;
  const hub = helmTargetSchema.parse({
    kind: "helm",
    repo: "fixture-deploy",
    script: "deploy/hub/install.sh hub",
    context: "fixture-hub",
    credential: "minted:afk-deliver-hub/afk-deliver-hub",
    job: { namespace: "afk-deliver-hub", serviceAccount: "afk-deliver-hub", like: "afk/afk-hub/afk" },
    health: null,
  }) as HelmTargetSpec;

  it("is declared, and its card says the token is minted, never a pasted kubeconfig", () => {
    expect(targetProblem(product, "hub", hub)).toBeNull();
    expect(describeTarget("hub", hub).join("\n")).toMatch(/as afk-deliver-hub\/afk-deliver-hub, on a one-hour token afk's server mints for it at each use/);
    const tf = terraformJobTargetSchema.parse({ kind: "terraform-job", repo: "fixture-deploy", directory: "terraform", context: "fixture-hub", namespace: "afk-terraform", credential: "minted:afk-deliver-terraform/afk-deliver-terraform", health: null });
    expect(targetProblem(product, "hub-infra", tf)).toBeNull();
    expect(describeTarget("hub-infra", tf).join("\n")).toMatch(/as afk-deliver-terraform\/afk-deliver-terraform, on a one-hour token/);
  });

  it("refuses a malformed one, one on EKS, and a Job that runs as another account than the one minted", () => {
    expect(targetProblem(product, "hub", { ...hub, credential: "minted:afk-deliver-hub" })).toMatch(/isn't minted:<namespace>\/<service account>/);
    expect(targetProblem(product, "hub", { ...hub, job: null, eks: { cluster: "afk-rehearsal", region: "eu-west-2", roleArn: "arn:aws:iam::123456789012:role/afk/deliverer" } })).toMatch(/mints tokens only on its own cluster/);
    expect(targetProblem(product, "hub", { ...hub, credential: "minted:afk-deliver-bundle/afk-deliver-bundle" })).toMatch(
      /the Job runs as afk-deliver-hub\/afk-deliver-hub, so its credential mints that deliverer, not afk-deliver-bundle\/afk-deliver-bundle/,
    );
  });
});
