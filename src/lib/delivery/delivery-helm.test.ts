import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { stringify as yamlStringify } from "yaml";
import { describe, expect, it } from "vitest";

/** An install script's diff mode read as blocks, AKS's admissions enforcer, Helm's merge and a webhook's own CA (AFK-906). */
const { changeText } = await import("./change-set");
const { parseKubectlDiff } = await import("./kubectl-diff");
const { blockItems, byNamespace, changeItems, diffObjects, droppingOf, helmPatch, kubectlDiff, parseInstallOutput, restartItem, reuseItem, storedObjects, withoutGeneratedCa } = await import("./helm");
const { destructiveItems, productionDangers, rollbackCardReasons } = await import("./gate");

describe("an install script's diff mode as blocks (AFK-906)", () => {
  it("reads releases, manifests and guards, and groups each block's resources by the namespace they land in, hooks aside", async () => {
    const out = [
      "### afk-guard afk",
      "### afk-release afk-hub afk /co/deploy/hub/chart -",
      "apiVersion: v1\nkind: Service\nmetadata:\n  name: web\n---\napiVersion: rbac.authorization.k8s.io/v1\nkind: Role\nmetadata:\n  name: plans\n  namespace: afk-terraform",
      "---\napiVersion: v1\nkind: Pod\nmetadata:\n  name: t\n  annotations:\n    helm.sh/hook: test",
      "### afk-manifest server-side",
      "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: snap\n  namespace: openbao",
      "### afk-release cert-manager cert-manager jetstack/cert-manager v1.21.2",
      "",
    ].join("\n");
    const { blocks, guards } = parseInstallOutput(out);
    expect(guards).toEqual(["afk"]);
    expect(blocks.map((b) => [b.release?.name ?? null, b.release?.version ?? null, b.serverSide])).toEqual([
      ["afk-hub", null, false],
      [null, null, true],
      ["cert-manager", "v1.21.2", false],
    ]);
    const hub = await byNamespace(blocks[0]);
    expect([...hub.keys()]).toEqual(["afk", "afk-terraform"]);
    expect(hub.get("afk")).toContain("name: web");
    expect([...hub.values()].join()).not.toContain("helm.sh/hook");
    expect([...(await byNamespace(blocks[1])).keys()]).toEqual(["openbao"]);
    expect(() => parseInstallOutput("✓ cert-manager\n### afk-manifest client\n")).toThrow(/before its first block/);
  });

  describe("what the script restarts (AFK-3657)", () => {
    const why = "Recreate: its forwarders are down and no Sandbox is made or deleted until it is back";
    const blocks = [
      "### afk-guard afk-cell-fixture",
      "### afk-release afk-cell-fence afk-cell-fixture /tmp/afk-cell-0.2.158.tgz 0.2.158",
      "apiVersion: rbac.authorization.k8s.io/v1\nkind: ClusterRole\nmetadata:\n  name: afk-cell-fixture",
      "",
      "### afk-release afk-cell afk-cell-fixture /tmp/afk-cell-0.2.158.tgz 0.2.158",
      "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: afk-cell-agent",
      "",
    ];
    const marker = `### afk-restart afk-cell-fixture Deployment/afk-cell-agent ${why}`;

    it("reads a restart after the blocks as a line of its own, out of every block", () => {
      const { blocks: read, restarts } = parseInstallOutput([...blocks, marker, ""].join("\n"));
      expect(restarts).toEqual([{ namespace: "afk-cell-fixture", what: "Deployment/afk-cell-agent", why }]);
      expect(read.map((b) => b.stream).join()).not.toContain("afk-restart");
      expect(changeText(restarts.map(restartItem))).toBe(`[workload] Deployment/afk-cell-agent in afk-cell-fixture: running → restarts (${why})`);
      expect(parseInstallOutput(`${marker}\n${blocks.join("\n")}`).restarts).toHaveLength(1);
    });

    it("is what delivery.sh's restart prints in diff mode, and a rollout restart in apply mode", () => {
      const sh = (mode: string) => {
        const r = spawnSync("bash", ["-c", `k() { echo "k $*" >&2; }; . "$0"; restart afk-cell-fixture Deployment/afk-cell-agent ${why}; echo done`, path.join(__dirname, "../../../deploy/delivery.sh")], {
          cwd: tmpdir(),
          env: { ...process.env, AFK_DELIVERY_MODE: mode },
          encoding: "utf8",
        });
        return { out: r.stdout, err: r.stderr };
      };
      // Diff mode keeps stdout for its blocks: the script's own lines go to stderr.
      expect(sh("diff")).toEqual({ out: `${marker}\n`, err: "done\n" });
      expect(sh("apply")).toEqual({ out: "done\n", err: "k -n afk-cell-fixture rollout restart Deployment/afk-cell-agent\n" });
    });

    it("reads a script without one as restarting nothing", () => {
      expect(parseInstallOutput(blocks.join("\n")).restarts).toEqual([]);
    });

    it("leaves a parser that doesn't know the marker the same resources", async () => {
      // A parser from before AFK-3657 matches no `### afk-restart`, so the line
      // stays in the block before it: renamed here, this parser does the same.
      const unknown = parseInstallOutput([...blocks, marker.replace("afk-restart", "afk-restarted"), ""].join("\n"));
      const without = parseInstallOutput([...blocks, ""].join("\n"));
      expect(unknown.blocks.at(-1)!.stream).toContain("afk-restarted");
      expect(await Promise.all(unknown.blocks.map(async (b) => [...(await byNamespace(b))].map(([ns, docs]) => [ns, docs.replace(/\n*### afk-restarted.*$/, "")])))).toEqual(
        await Promise.all(without.blocks.map(async (b) => [...(await byNamespace(b))])),
      );
    });
  });

  describe("the values a reused release's revision holds (AFK-7602)", () => {
    const blocks = [
      "### afk-guard afk-cell-fixture",
      "### afk-release afk-cell afk-cell-fixture /tmp/afk-cell-0.2.312.tgz 0.2.312",
      "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: afk-cell-agent",
      "",
    ];
    const marker = "### afk-values afk-cell-fixture afk-cell 98 zot.secret,zot.size";
    const restart = "### afk-restart afk-cell-fixture Deployment/afk-cell-agent Recreate: its forwarders are down";
    const reuse = { namespace: "afk-cell-fixture", release: "afk-cell", revision: 98, keys: "zot.secret,zot.size" };

    it("reads the line after the blocks as one of its own, out of every block", () => {
      const read = parseInstallOutput([...blocks, marker, restart, ""].join("\n"));
      expect(read.reuses).toEqual([reuse]);
      expect(read.blocks.map((b) => b.stream).join()).not.toContain("afk-values");
      expect(parseInstallOutput(blocks.join("\n")).reuses).toEqual([]);
    });

    it("is a line of the change set naming the release and the revision, which alone makes the run apply, its restart with it", async () => {
      const k = (() => {
        throw new Error("no block, so nothing reads the cluster");
      }) as never;
      const helm = (() => {
        throw new Error("no block, so nothing reads a release");
      }) as never;
      const items = await changeItems(parseInstallOutput([marker, restart, ""].join("\n")), k, helm);
      expect(changeText(items)).toBe(
        [
          "[workload] release afk-cell in afk-cell-fixture: revision 98's values → the values the script gives it, which differ at zot.secret,zot.size",
          "    the release's own upgrades reuse the values of revision 98, so the run installs it again to record the script's",
          "[workload] Deployment/afk-cell-agent in afk-cell-fixture: running → restarts (Recreate: its forwarders are down)",
        ].join("\n"),
      );
      // Without it the same output changes nothing, and nothing restarts.
      expect(await changeItems(parseInstallOutput([restart, ""].join("\n")), k, helm)).toEqual([]);
    });

    it("is neither destructive nor a Delivery danger, whatever its keys name, so an ask-destructive production fence takes no card for it", () => {
      const prd = { spec: { place: { installation: "Dev Squad's hub", rung: "production" as const, group: "afk" } } } as never;
      const items = [reuseItem(reuse), restartItem({ namespace: "afk-cell-fixture", what: "Deployment/afk-cell-agent", why: "Recreate" })];
      expect(destructiveItems(items)).toEqual([]);
      expect(productionDangers({ ask: false }, prd, items)).toEqual([]);
      expect(rollbackCardReasons(items)).toEqual([]);
    });
  });

  it("reads a script's check mode (AFK-2495) after its last block, leaving the block's documents as they were", async () => {
    const out = ["### afk-release afk-cell-fence afk-cell-fixture /co/afk-cell.tgz 0.2.143", "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: m", "### afk-check", ""].join("\n");
    const { blocks, check } = parseInstallOutput(out);
    expect(check).toBe(true);
    expect(blocks[0].stream).not.toContain("afk-check");
    expect(parseInstallOutput(out.replace("### afk-check\n", "")).check).toBe(false);
    // A board from before reads the line as a YAML comment in the block before it: no document of its own.
    expect((await byNamespace({ ...blocks[0], stream: `${blocks[0].stream}\n### afk-check` })).get("afk-cell-fixture")).toContain("name: m");
  });

  it("reads the images a release publishes to the hub's Zot (AFK-638), before or between blocks", () => {
    const d1 = `sha256:${"a".repeat(64)}`;
    const d0 = `sha256:${"b".repeat(64)}`;
    const out = [
      "### afk-release openbao openbao openbao/openbao 0.30.3",
      "apiVersion: v1\nkind: Service\nmetadata:\n  name: openbao",
      `### afk-publish afk/hub:abc123def456 ${d1} -`,
      `### afk-publish afk/runner:abc123def456 ${d1} ${d0}`,
      "### afk-release afk-hub afk /co/deploy/hub/chart -",
      "apiVersion: v1\nkind: Service\nmetadata:\n  name: web",
    ].join("\n");
    const { blocks, publishes } = parseInstallOutput(out);
    expect(publishes).toEqual([
      { image: "afk/hub:abc123def456", digest: d1, held: null },
      { image: "afk/runner:abc123def456", digest: d1, held: d0 },
    ]);
    expect(blocks.map((b) => b.release?.name)).toEqual(["openbao", "afk-hub"]);
    expect(blocks[0].stream).not.toContain("afk-publish");
  });

  it("reads a cluster-scoped resource with dots in its name", () => {
    const diff = [
      "diff -u -N /tmp/LIVE-1/apiextensions.k8s.io.v1.CustomResourceDefinition..acme.cert-manager.io /tmp/MERGED-1/apiextensions.k8s.io.v1.CustomResourceDefinition..acme.cert-manager.io",
      "@@ -1 +1 @@",
      "-  version: v1",
      "+  version: v2",
    ].join("\n");
    expect(parseKubectlDiff(diff, "cert-manager")).toEqual([
      { adapter: "workload", what: "CustomResourceDefinition/acme.cert-manager.io", where: "cert-manager", from: "running", to: "changed", detail: ["-  version: v1", "+  version: v2"] },
    ]);
  });
});

describe("AKS's admissions enforcer, taken out of a webhook's objects before diffing (AFK-3665)", () => {
  const CHART = { key: "cert-manager.io/disable-validation", operator: "NotIn", values: ["true"] };
  const PLANE = { key: "control-plane", operator: "NotIn", values: ["true"] };
  const MANAGED = { key: "kubernetes.azure.com/managedby", operator: "NotIn", values: ["aks"] };
  const FILE = "admissionregistration.k8s.io.v1.ValidatingWebhookConfiguration..cert-manager-webhook";
  const webhook = (exprs: unknown[]) =>
    yamlStringify({
      apiVersion: "admissionregistration.k8s.io/v1",
      kind: "ValidatingWebhookConfiguration",
      metadata: { name: "cert-manager-webhook" },
      webhooks: [{ name: "webhook.cert-manager.io", namespaceSelector: { matchExpressions: exprs }, sideEffects: "None" }],
    });
  const dirs = (live: Record<string, string>, merged: Record<string, string>) => {
    const root = mkdtempSync(path.join(tmpdir(), "afk-enforcer-"));
    for (const [side, files] of [["LIVE", live], ["MERGED", merged]] as const) {
      mkdirSync(path.join(root, side));
      for (const [name, text] of Object.entries(files)) writeFileSync(path.join(root, side, name), text);
    }
    return { live: path.join(root, "LIVE"), merged: path.join(root, "MERGED") };
  };
  const changes = async (live: string, merged: string) => {
    const d = dirs({ [FILE]: live }, { [FILE]: merged });
    return parseKubectlDiff(await diffObjects(d.live, d.merged), "cert-manager");
  };

  it("reads no change where the live selector holds the chart's expression and the enforcer's two, in any order", async () => {
    const orders = [
      [CHART, PLANE, MANAGED],
      [CHART, MANAGED, PLANE],
      [PLANE, CHART, MANAGED],
      [MANAGED, PLANE, CHART],
      [PLANE, MANAGED, CHART],
    ];
    for (const order of orders) expect(await changes(webhook(order), webhook([CHART]))).toEqual([]);
    // As the dry run reads it too, where the enforcer adds them there as well.
    expect(await changes(webhook([MANAGED, CHART, PLANE]), webhook([CHART, PLANE, MANAGED]))).toEqual([]);
  });

  it("still reads a real change to the chart's own expression", async () => {
    const moved = { ...CHART, values: ["false"] };
    const [item] = await changes(webhook([PLANE, CHART, MANAGED]), webhook([moved]));
    expect(item.what).toBe("ValidatingWebhookConfiguration/cert-manager-webhook");
    expect(item.detail!.filter((l) => l.startsWith("-")).join("\n")).toContain('"true"');
    expect(item.detail!.filter((l) => l.startsWith("+")).join("\n")).toContain("false");
    expect(item.detail!.join("\n")).not.toMatch(/control-plane|managedby/);
    // An expression dropped from the chart reads, and so does a chart's own on an enforcer key with other values.
    expect(await changes(webhook([CHART, PLANE, MANAGED]), webhook([]))).toHaveLength(1);
    const own = { key: "control-plane", operator: "In", values: ["true"] };
    expect(await changes(webhook([CHART, PLANE, MANAGED]), webhook([CHART, own]))).toHaveLength(1);
  });

  it("leaves every other object's file as kubectl wrote it", async () => {
    const service = "apiVersion: v1\nkind: Service\nmetadata:\n  name: web\nspec:\n  ports:\n    - port: 80\n";
    const d = dirs({ "v1.Service.cert-manager.web": service }, { "v1.Service.cert-manager.web": service.replace("80", "81") });
    const out = await diffObjects(d.live, d.merged);
    expect(out).toContain("-    - port: 80");
    expect(readFileSync(path.join(d.live, "v1.Service.cert-manager.web"), "utf8")).toBe(service);
  });

  it("reads only a file whose own kind is a webhook's, not one that names that kind inside (AFK-7269)", async () => {
    // A CRD's schema can name any kind; parsing every file to find the webhooks held the server's thread for seconds.
    const crd = "apiVersion: apiextensions.k8s.io/v1\nkind: CustomResourceDefinition\nmetadata:\n  name: checks.acme.example\nspec:\n  names:\n    kind:   ValidatingWebhookConfiguration\n";
    const name = "apiextensions.k8s.io.v1.CustomResourceDefinition..checks.acme.example";
    const d = dirs({ [name]: crd, [FILE]: webhook([PLANE, CHART, MANAGED]) }, { [name]: crd, [FILE]: webhook([CHART]) });
    expect(await diffObjects(d.live, d.merged)).toBe("");
    expect(readFileSync(path.join(d.live, name), "utf8")).toBe(crd);
  });

  it("reads a webhook only one side holds as new or gone", async () => {
    const d = dirs({}, { [FILE]: webhook([CHART]) });
    expect(parseKubectlDiff(await diffObjects(d.live, d.merged), "cert-manager")).toMatchObject([{ what: "ValidatingWebhookConfiguration/cert-manager-webhook", from: null, to: "new" }]);
    // kubectl writes the side an object isn't on as an empty file.
    const e = dirs({ [FILE]: "" }, { [FILE]: webhook([CHART]) });
    expect(parseKubectlDiff(await diffObjects(e.live, e.merged), "cert-manager")).toMatchObject([{ what: "ValidatingWebhookConfiguration/cert-manager-webhook", from: null, to: "new" }]);
  });

  /** kubectl diff as far as its external program goes: run it on two directories with the environment it was given. */
  const kubectl =
    (live: Record<string, string>, merged: Record<string, string>, exit?: number) =>
    async (_args: string[], _input?: string, _timeout?: number, env?: Record<string, string>) => {
      if (exit !== undefined) return { ok: false, code: exit, out: "error: the server refused", stdout: "" };
      const d = dirs(live, merged);
      try {
        const stdout = execFileSync(env!.KUBECTL_EXTERNAL_DIFF, [d.live, d.merged], { cwd: tmpdir(), env: { ...process.env, ...env }, encoding: "utf8" });
        return { ok: true, code: 0, out: stdout, stdout };
      } catch (e) {
        const code = (e as { status: number }).status;
        return { ok: false, code, out: `exit status ${code}`, stdout: "" };
      }
    };

  it("copies kubectl's objects out through its external diff and reads them as afk diffs them", async () => {
    const out = await kubectlDiff(kubectl({ [FILE]: webhook([CHART, PLANE, MANAGED]) }, { [FILE]: webhook([CHART]) }), ["-n", "cert-manager"], "stream");
    expect(out).toBe("");
    const moved = await kubectlDiff(kubectl({ [FILE]: webhook([CHART, PLANE, MANAGED]) }, { [FILE]: webhook([]) }), ["-n", "cert-manager"], "stream");
    expect(parseKubectlDiff(moved, "cert-manager")).toHaveLength(1);
  });

  it("lists a kind the cluster doesn't serve yet as new, and diffs the rest without it (AFK-2146)", async () => {
    const service = "apiVersion: v1\nkind: Service\nmetadata:\n  name: web\n  namespace: cert-manager\nspec:\n  ports:\n    - port: 80\n";
    const issuer = "apiVersion: cert-manager.io/v1\nkind: ClusterIssuer\nmetadata:\n  name: letsencrypt\nspec: {}\n";
    const diff = kubectl({}, { "v1.Service.cert-manager.web": service });
    const diffed: string[] = [];
    const k = async (args: string[], input?: string, timeout?: number, env?: Record<string, string>) => {
      if (args[0] === "api-resources") return { ok: true, code: 0, out: "", stdout: "services   svc   v1   true   Service\nnamespaces   ns   v1   false   Namespace\n" };
      if (args[0] === "diff") {
        diffed.push(input ?? "");
        return diff(args, input, timeout, env);
      }
      return { ok: true, code: 0, out: "", stdout: "namespace/x" };
    };
    const items = await blockItems(k, { release: null, serverSide: false, stream: `${service}---\n${issuer}` }, []);
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ what: "ClusterIssuer/letsencrypt", from: null, to: "new" }),
        expect.objectContaining({ what: "Service/web", from: null, to: "new" }),
      ]),
    );
    // kubectl diff saw the Service alone: the ClusterIssuer's CRD comes in the same install.
    expect(diffed).toHaveLength(1);
    expect(diffed[0]).not.toContain("ClusterIssuer");
  });

  it("diffs a kind the cluster serves at a version other than the one it prefers (AFK-2146)", async () => {
    const grant = "apiVersion: gateway.networking.k8s.io/v1beta1\nkind: ReferenceGrant\nmetadata:\n  name: afk-hub-door\n  namespace: openbao\nspec: {}\n";
    const diff = kubectl({}, { "gateway.networking.k8s.io.v1beta1.ReferenceGrant.openbao.afk-hub-door": grant });
    const diffed: string[] = [];
    const k = async (args: string[], input?: string, timeout?: number, env?: Record<string, string>) => {
      // Discovery lists ReferenceGrant once, at the v1 it prefers.
      if (args[0] === "api-resources") return { ok: true, code: 0, out: "", stdout: "referencegrants   refgrant   gateway.networking.k8s.io/v1   true   ReferenceGrant\n" };
      if (args[0] === "diff") {
        diffed.push(input ?? "");
        return diff(args, input, timeout, env);
      }
      return { ok: true, code: 0, out: "", stdout: "namespace/openbao" };
    };
    const items = await blockItems(k, { release: null, serverSide: false, stream: grant }, []);
    expect(diffed).toHaveLength(1);
    expect(diffed[0]).toContain("ReferenceGrant");
    // What kubectl diff read, not a blanket "new" from the served list.
    expect(items).toEqual([expect.objectContaining({ what: "ReferenceGrant/afk-hub-door", where: "openbao" })]);
  });

  it("throws, never reads no change, where kubectl fails or the copy isn't whole", async () => {
    await expect(kubectlDiff(kubectl({}, {}, 1), ["-n", "cert-manager"], "stream")).rejects.toThrow(/kubectl diff -n cert-manager failed/);
    // The program exits 2 where its copy fails, as where kubectl hands it a directory that isn't there.
    const gone = async (args: string[], input?: string, timeout?: number, env?: Record<string, string>) => {
      try {
        execFileSync(env!.KUBECTL_EXTERNAL_DIFF, ["/nonexistent/LIVE", "/nonexistent/MERGED"], { cwd: tmpdir(), env: { ...process.env, ...env }, stdio: "pipe" });
        return { ok: true, code: 0, out: "", stdout: "" };
      } catch (e) {
        const code = (e as { status: number }).status;
        expect(code).toBe(2);
        return { ok: false, code, out: `exit status ${code}`, stdout: "" };
      }
    };
    await expect(kubectlDiff(gone, ["-n", "cert-manager"], "stream")).rejects.toThrow(/failed/);
    // kubectl reporting success without the copy's mark is refused too.
    const unmarked = async () => ({ ok: true, code: 0, out: "", stdout: "" });
    await expect(kubectlDiff(unmarked, ["-n", "cert-manager"], "stream")).rejects.toThrow(/weren't copied whole/);
  });
});

describe("a release diffed as Helm merges it (AFK-1798)", () => {
  // The API server's schemas as far as a pod template's patch reads them.
  const schemas = {
    "io.k8s.api.apps.v1.Deployment": { properties: { spec: { allOf: [{ $ref: "#/components/schemas/io.k8s.api.apps.v1.DeploymentSpec" }] } } },
    "io.k8s.api.apps.v1.DeploymentSpec": { properties: { template: { allOf: [{ $ref: "#/components/schemas/io.k8s.api.core.v1.PodTemplateSpec" }] } } },
    "io.k8s.api.core.v1.PodTemplateSpec": { properties: { spec: { allOf: [{ $ref: "#/components/schemas/io.k8s.api.core.v1.PodSpec" }] } } },
    "io.k8s.api.core.v1.PodSpec": {
      properties: {
        containers: { type: "array", items: { allOf: [{ $ref: "#/components/schemas/io.k8s.api.core.v1.Container" }] }, "x-kubernetes-patch-merge-key": "name", "x-kubernetes-patch-strategy": "merge" },
        tolerations: { type: "array", items: { allOf: [{ $ref: "#/components/schemas/io.k8s.api.core.v1.Toleration" }] } },
      },
    },
    "io.k8s.api.core.v1.Container": {
      properties: { env: { type: "array", items: { allOf: [{ $ref: "#/components/schemas/io.k8s.api.core.v1.EnvVar" }] }, "x-kubernetes-patch-merge-key": "name", "x-kubernetes-patch-strategy": "merge" } },
    },
  };
  const deployment = (container: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: { name: "openbao", ...extra },
    spec: { template: { spec: { containers: [{ name: "openbao", image: "openbao:2", ...container }] } } },
  });
  const schema = schemas["io.k8s.api.apps.v1.Deployment"];

  it("removes the probe handler a chart swaps for another, as Helm's three-way merge does", () => {
    const stored = deployment({ readinessProbe: { exec: { command: ["bao", "status"] }, periodSeconds: 5 } });
    const rendered = deployment({ readinessProbe: { httpGet: { path: "/v1/sys/health", port: 8200 }, periodSeconds: 5 } });
    expect(helmPatch(stored, rendered, schemas, schema)).toEqual(
      deployment({ readinessProbe: { httpGet: { path: "/v1/sys/health", port: 8200 }, periodSeconds: 5, exec: null } }),
    );
  });

  it("deletes a list item the render drops by its merge key, and a map key, and leaves a list without one to replace whole", () => {
    const stored = { ...deployment({ env: [{ name: "KEEP", value: "1" }, { name: "GONE", value: "1" }] }, { annotations: { old: "x" } }) };
    (stored.spec.template.spec as Record<string, unknown>).tolerations = [{ key: "a", operator: "Exists" }];
    const rendered = deployment({ env: [{ name: "KEEP", value: "2" }] }, { annotations: {} });
    (rendered.spec.template.spec as Record<string, unknown>).tolerations = [{ key: "b", operator: "Exists" }];
    const patch = helmPatch(stored, rendered, schemas, schema) as ReturnType<typeof deployment>;
    expect(patch.metadata).toEqual({ name: "openbao", annotations: { old: null } });
    expect((patch.spec.template.spec.containers[0] as Record<string, unknown>).env).toEqual([{ name: "KEEP", value: "2" }, { name: "GONE", $patch: "delete" }]);
    expect((patch.spec.template.spec as Record<string, unknown>).tolerations).toEqual([{ key: "b", operator: "Exists" }]);
  });

  it("drops nothing where the render keeps every field, and replaces a list whole without the server's schemas", () => {
    const stored = deployment({ readinessProbe: { exec: { command: ["true"] } } });
    expect(helmPatch(stored, deployment({ readinessProbe: { exec: { command: ["false"] } }, ports: [] }), schemas, schema)).toBeNull();
    // A custom resource has no patch strategy: its lists are replaced, its maps still lose what was dropped.
    const cr = (spec: Record<string, unknown>) => ({ apiVersion: "acme.example/v1", kind: "Check", metadata: { name: "c" }, spec });
    expect(helmPatch(cr({ exec: {}, hosts: [{ name: "a" }] }), cr({ http: {}, hosts: [] }))).toEqual(cr({ http: {}, hosts: [], exec: null }));
  });

  it("keys a release's stored manifest by kind, namespace and name, the release's namespace where a document names none", async () => {
    const stored = await storedObjects("---\napiVersion: v1\nkind: Service\nmetadata:\n  name: web\n---\napiVersion: v1\nkind: Role\nmetadata:\n  name: plans\n  namespace: afk-terraform\n", "afk");
    expect([...stored.keys()]).toEqual(["Service/afk/web", "Role/afk-terraform/plans"]);
  });

  it("reads each document's kind and name from its head, and parses whole one whose head reads otherwise (AFK-7269)", async () => {
    const stream = [
      // A CRD's body names kinds and metadata of its own, indented: only the top level is the document's.
      "apiVersion: apiextensions.k8s.io/v1\nkind: CustomResourceDefinition\nmetadata:\n  name: checks.acme.example\n  annotations:\n    note: x\nspec:\n  names:\n    kind: Check\n  versions:\n  - name: v1\n    schema:\n      metadata:\n        name: inner\n",
      '{"apiVersion": "v1", "kind": "ConfigMap", "metadata": {"name": "flow", "namespace": "acme"}}',
      '"apiVersion": v1\n"kind": Secret\n"metadata":\n  name: quoted\n  namespace: acme',
      "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: hook\n  annotations:\n    helm.sh/hook: test",
    ].join("\n---\n");
    const groups = await byNamespace({ release: null, serverSide: false, stream });
    expect([...groups.keys()]).toEqual(["default", "acme"]);
    expect(groups.get("default")).toContain("name: checks.acme.example");
    expect(groups.get("acme")).toContain('"name": "flow"');
    expect(groups.get("acme")).toContain("name: quoted");
    expect([...groups.values()].join()).not.toContain("name: hook");
    expect([...(await storedObjects(stream, "afk")).keys()]).toEqual([
      "CustomResourceDefinition/afk/checks.acme.example",
      "ConfigMap/acme/flow",
      "Secret/acme/quoted",
      "ConfigMap/afk/hook",
    ]);
  });

  it("gives the thread back between a block's documents (AFK-7269)", async () => {
    const stream = Array.from({ length: 50 }, (_, i) => `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: m${i}\n  namespace: afk`).join("\n---\n");
    let turns = 0;
    const count = () => {
      turns++;
      if (!done) setImmediate(count);
    };
    let done = false;
    setImmediate(count);
    await byNamespace({ release: null, serverSide: false, stream });
    done = true;
    expect(turns).toBeGreaterThanOrEqual(40);
  });

  it("reads what a release's render drops only from an object that differs from the stored one (AFK-7269)", async () => {
    const svc = (extra: string) => `apiVersion: v1\nkind: Service\nmetadata:\n  name: web\nspec:\n  ports:\n  - port: 80${extra}`;
    const block = { release: { name: "web", namespace: "afk", chart: "web", version: "1" }, serverSide: false, stream: `---\n${svc("")}\n` };
    const schemaOf = async () => ({ schemas: {}, schema: undefined });
    expect(await droppingOf(block, await storedObjects(`---\n${svc("")}\n`, "afk"), schemaOf)).toEqual([]);
    const [dropped] = await droppingOf(block, await storedObjects(`---\n${svc("\n  sessionAffinity: ClientIP")}\n`, "afk"), schemaOf);
    expect(dropped).toMatchObject({ key: "Service/afk/web", patch: { spec: { sessionAffinity: null } } });
  });
});

describe("a webhook whose chart makes its own CA (AFK-1275)", () => {
  const firstInstall = (ca: string) =>
    [
      "diff -u -N /tmp/LIVE-1/admissionregistration.k8s.io.v1.MutatingWebhookConfiguration..afk-cell-acme-place /tmp/MERGED-1/admissionregistration.k8s.io.v1.MutatingWebhookConfiguration..afk-cell-acme-place",
      "@@ -0,0 +1,6 @@",
      "+webhooks:",
      "+- admissionReviewVersions:",
      "+  - v1",
      "+  clientConfig:",
      `+    caBundle: ${ca}`,
      "+  failurePolicy: Fail",
    ].join("\n");

  it("reads the same at every evaluation, though each render makes a new CA", () => {
    const a = parseKubectlDiff(withoutGeneratedCa(firstInstall("LS0tLS1CRUdJTiBDRVJUSUZJQ0FURS0tLS0tCk1JSURPVENDQWlHZ0F3SUJBZ0lRWDR2VVF2YmNK")), "afk-cell-acme");
    const b = parseKubectlDiff(withoutGeneratedCa(firstInstall("LS0tLS1CRUdJTiBDRVJUSUZJQ0FURS0tLS0tCk1JSURPakNDQWlLZ0F3SUJBZ0lSQUlqVHFTZWc2")), "afk-cell-acme");
    expect(a).toEqual(b);
    expect(a[0].detail).toContain("+    caBundle: '***'");
  });

  it("still shows a changed CA as a line removed and a line added", () => {
    const diff = ["@@ -1 +1 @@", "-    caBundle: AAAA", "+    caBundle: BBBB", "   failurePolicy: Fail"].join("\n");
    expect(withoutGeneratedCa(diff).split("\n")).toEqual(["@@ -1 +1 @@", "-    caBundle: '***'", "+    caBundle: '***'", "   failurePolicy: Fail"]);
  });
});
