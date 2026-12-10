import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { placementReview, pullPolicyPatch, pullsAlways, readConfig } from "./agent.mts";
import { stampStandIn } from "./chart-image.fixture";
import { helmTemplate } from "../src/lib/delivery/helm-template.fixture";

// A client's pod pulls every image that isn't open to all (AFK-6331): a node
// shares its cache across the cell's clients, so an image it already holds
// starts for any pod naming it unless the pod pulls `Always`, when Zot checks
// the pod's own pull secret for the manifest at each start.

const env = {
  CELL_NAME: "sp",
  CELL_NAMESPACE: "afk-cell-sp",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.sp.example.test",
  CELL_CLIENT_ROLE: "afk-cell-sp-client",
  CELL_SESSIONS: JSON.stringify({ memory: "12Gi", reserve: "4Gi" }),
};
const cfg = readConfig(env);
const DIGEST = `sha256:${"a".repeat(64)}`;
const client = { "afk.dev-squad.com/cell": "sp", "afk.dev-squad.com/client": "c1", "afk.dev-squad.com/purpose": "checks" };

// The same cases the fence's policy was driven through on a real 1.36 API server.
const CASES: [string, boolean][] = [
  [`zot.sp.example.test/products/other/env-integration@${DIGEST}`, true],
  [`ZOT.sp.example.test:443/products/other/env@${DIGEST}`, true],
  [`10.0.0.9:5000/products/other/env@${DIGEST}`, true],
  [DIGEST, true],
  ["a".repeat(64), true],
  [`elsewhere.example.com/products/other@${DIGEST}`, true],
  ["zot.sp.example.test/products/shop/keep:main", true],
  ["zot.sp.example.test/mirror/docker.io/library/alpine:3", false],
  [`zot.sp.example.test/afk/runner@${DIGEST}`, false],
  ["zot.sp.example.test/release/afk:1", false],
  ["ghcr.io/owner/tool:1", false],
  ["docker.io/library/postgres:17", false],
  ["postgres:17", false],
  [`postgres@${DIGEST}`, false],
  ["bitnami/redis:7", false],
];

describe("which images a client's pod pulls Always (AFK-6331)", () => {
  it.each(CASES)("%s → %s", (image, always) => {
    expect(pullsAlways(cfg, image)).toBe(always);
  });

  it("treats a registry as open only while the cell mirrors it", () => {
    const narrow = { ...cfg, mirrors: ["ghcr.io"] };
    expect(pullsAlways(narrow, "postgres:17")).toBe(true);
    expect(pullsAlways(narrow, "quay.io/x/y:1")).toBe(true);
    expect(pullsAlways(narrow, "ghcr.io/x/y:1")).toBe(false);
  });

  it("overrides what a made pod says on its containers, init containers and image volumes, and leaves open ones alone", () => {
    const products = `zot.sp.example.test/products/other/env@${DIGEST}`;
    const pod = {
      spec: {
        initContainers: [{ name: "i", image: products, imagePullPolicy: "IfNotPresent" }],
        containers: [
          { name: "open", image: "postgres:17", imagePullPolicy: "Never" },
          { name: "shut", image: products, imagePullPolicy: "Never" },
        ],
        volumes: [{ name: "keep", image: { reference: products, pullPolicy: "IfNotPresent" } }, { name: "tmp", emptyDir: {} }],
      },
    };
    expect(pullPolicyPatch(cfg, pod)).toEqual([
      { op: "add", path: "/spec/containers/1/imagePullPolicy", value: "Always" },
      { op: "add", path: "/spec/initContainers/0/imagePullPolicy", value: "Always" },
      { op: "add", path: "/spec/volumes/0/image/pullPolicy", value: "Always" },
    ]);
  });

  it("patches only the ephemeral containers being added, never those a pod already had", () => {
    const products = "zot.sp.example.test/products/other/x:1";
    const old = { spec: { containers: [{ name: "c", image: products }], ephemeralContainers: [{ name: "e1", image: products }] } };
    const pod = { spec: { ...old.spec, ephemeralContainers: [...old.spec.ephemeralContainers, { name: "e2", image: products }] } };
    expect(pullPolicyPatch(cfg, pod, old)).toEqual([{ op: "add", path: "/spec/ephemeralContainers/1/imagePullPolicy", value: "Always" }]);
  });

  const review = (operation: string, object: Record<string, any>, extra: Record<string, unknown> = {}) => ({
    request: { uid: "u-1", kind: { group: "", version: "v1", kind: "Pod" }, operation, namespace: "sp-acme-checks", object, ...extra },
  });
  const patchOf = (r: any) => (r.response.patch ? JSON.parse(Buffer.from(r.response.patch, "base64").toString()) : []);

  it("has the placing webhook do it in a client's namespaces, as a pod is made or an ephemeral container added", () => {
    const pod = { spec: { containers: [{ name: "c", image: `zot.sp.example.test/products/other/env@${DIGEST}` }] } };
    expect(patchOf(placementReview(cfg, review("CREATE", pod), client))).toContainEqual({ op: "add", path: "/spec/containers/0/imagePullPolicy", value: "Always" });
    const old = { spec: { containers: pod.spec.containers } };
    const added = { spec: { ...old.spec, ephemeralContainers: [{ name: "e", image: DIGEST }] } };
    expect(patchOf(placementReview(cfg, review("UPDATE", added, { subResource: "ephemeralcontainers", oldObject: old }), client))).toEqual([
      { op: "add", path: "/spec/ephemeralContainers/0/imagePullPolicy", value: "Always" },
    ]);
    // Any other update, and a namespace that isn't one of the cell's clients', are left alone.
    expect((placementReview(cfg, review("UPDATE", added, { oldObject: old }), client) as any).response).toEqual({ uid: "u-1", allowed: true });
    expect((placementReview(cfg, review("CREATE", pod), { "afk.dev-squad.com/cell": "sp" }) as any).response).toEqual({ uid: "u-1", allowed: true });
  });
});

// The chart, rendered: where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!helm)("the cell fence's products-pull (AFK-6331)", () => {
  const render = (values: string) => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-chart-"));
    try {
      cpSync(path.join(__dirname, "../deploy/cell/chart"), path.join(dir, "c"), { recursive: true });
      // The agent's image as a release stamps it: a chart naming none renders no agent (AFK-7337).
      stampStandIn(path.join(dir, "c"));
      writeFileSync(path.join(dir, "v.yaml"), values);
      return helmTemplate(["template", "f", path.join(dir, "c"), "-n", "afk-cell-sp", "-f", path.join(dir, "v.yaml"), "--set", "part=fence"]).split("\n---\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const base = `name: sp
hub: { machines: https://m.example.test, join: https://j.example.test }
zot: { hostname: Zot.SP.example.test }
sessions: { memory: 12Gi }
`;
  const doc = (docs: string[], kind: string, name: string) => docs.find((d) => d.includes(`kind: ${kind}\n`) && d.includes(`name: ${name}\n`)) ?? "";

  it("renders a policy that fails closed, for pods made and ephemeral containers added in the cell's clients' namespaces", () => {
    const docs = render(`${base}pool: { placeByPolicy: true }\n`);
    const policy = doc(docs, "MutatingAdmissionPolicy", "afk-cell-sp-products-pull");
    expect(policy).toContain("failurePolicy: Fail");
    expect(policy).toContain('- { key: afk.dev-squad.com/cell, operator: In, values: ["sp"] }');
    expect(policy).toContain("- { key: afk.dev-squad.com/client, operator: Exists }");
    expect(policy).toMatch(/resources: \[pods\]\n\s+operations: \[CREATE\]/);
    expect(policy).toMatch(/resources: \[pods\/ephemeralcontainers\]\n\s+operations: \[UPDATE\]/);
    // Open exactly where `pullsAlways` says, the Zot's name in lower case.
    expect(policy).toContain('["zot.sp.example.test/afk/", "zot.sp.example.test/mirror/", "zot.sp.example.test/release/"]');
    expect(policy).toContain('["docker.io","ghcr.io","mcr.microsoft.com","public.ecr.aws","quay.io","registry.k8s.io"] + ["index.docker.io", "registry-1.docker.io"]');
    for (const path of ["/spec/containers/", "/spec/initContainers/", "/spec/ephemeralContainers/"]) expect(policy).toContain(`path: "${path}" + string(`);
    expect(policy).toContain('"/image/pullPolicy", value: "Always"');
    expect(doc(docs, "MutatingAdmissionPolicyBinding", "afk-cell-sp-products-pull")).toContain("policyName: afk-cell-sp-products-pull");
    expect(docs.some((d) => d.includes("kind: MutatingWebhookConfiguration"))).toBe(false);
  });

  it("has the placing webhook do it, failing closed, where the cluster serves no policy, even where the cell names no pool", () => {
    const docs = render(`${base}pool: { placeByPolicy: false }\n`);
    expect(docs.some((d) => d.includes("name: afk-cell-sp-products-pull\n"))).toBe(false);
    const hook = doc(docs, "MutatingWebhookConfiguration", "afk-cell-sp-place");
    expect(hook).toContain("failurePolicy: Fail");
    expect(hook).toContain("path: /place");
    expect(hook).toMatch(/resources: \[pods\/ephemeralcontainers\]\n\s+operations: \[UPDATE\]/);
    expect(doc(docs, "Secret", "afk-cell-placement-tls")).not.toBe("");
  });
});
