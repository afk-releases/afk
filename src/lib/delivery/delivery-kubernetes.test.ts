import { describe, expect, it } from "vitest";

/** What the Kubernetes adapter's parsers read from kubectl, ArgoCD and a migrations command, and Terraform's plan as a change set (AFK-636). */
const { crdDetail, parseKubectlDiff } = await import("./kubectl-diff");
const { parseArgocdDiff, parseMigrations, resourcesOf } = await import("./kubernetes");
const { planItems } = await import("./terraform");
const { resourcesIn } = await import("./tfc-stub");
// The same Terraform as delivery-testing.ts writes, kept here so this file loads no store.
const TF = (bucket: string) => `resource "aws_s3_bucket" "logs" {\n  bucket = "${bucket}"\n}\n`;

describe("what the Kubernetes adapter reads", () => {
  it("reads kubectl diff as one item per resource, without the fields every apply changes", () => {
    const out = [
      "diff -u -N /tmp/LIVE-1/apps.v1.Deployment.ns.web /tmp/MERGED-1/apps.v1.Deployment.ns.web",
      "--- /tmp/LIVE-1/apps.v1.Deployment.ns.web",
      "+++ /tmp/MERGED-1/apps.v1.Deployment.ns.web",
      "@@ -6,7 +6,7 @@",
      "-  generation: 3",
      "+  generation: 4",
      "-        image: zot/web@sha256:aa",
      "+        image: zot/web@sha256:bb",
      "diff -u -N /tmp/LIVE-1/v1.Service.ns.web /tmp/MERGED-1/v1.Service.ns.web",
      "-  generation: 1",
      "+  generation: 2",
    ].join("\n");
    expect(parseKubectlDiff(out, "ns")).toEqual([
      { adapter: "workload", what: "Deployment/web", where: "ns", from: "running", to: "changed", detail: ["-        image: zot/web@sha256:aa", "+        image: zot/web@sha256:bb"] },
    ]);
  });

  it("reads a CustomResourceDefinition by its group, scope and versions, and binds its schema by digest", () => {
    const schema = (n: number) => Array.from({ length: n }, (_, i) => `+                  field${i}: { type: string }`);
    const crd = (extra: string[]) =>
      [
        "diff -u -N /tmp/LIVE-1/apiextensions.k8s.io.v1.CustomResourceDefinition..widgets.example.io /tmp/MERGED-1/apiextensions.k8s.io.v1.CustomResourceDefinition..widgets.example.io",
        "--- /tmp/LIVE-1/apiextensions.k8s.io.v1.CustomResourceDefinition..widgets.example.io",
        "+++ /tmp/MERGED-1/apiextensions.k8s.io.v1.CustomResourceDefinition..widgets.example.io",
        "@@ -0,0 +1,9000 @@",
        "+apiVersion: apiextensions.k8s.io/v1",
        "+kind: CustomResourceDefinition",
        "+spec:",
        "+  group: example.io",
        "+  scope: Namespaced",
        "+  versions:",
        "+  - name: v1",
        "+    served: true",
        "+    storage: true",
        ...schema(9000),
        ...extra,
      ].join("\n");
    const [item] = parseKubectlDiff(crd([]), "default");
    expect(item).toMatchObject({ what: "CustomResourceDefinition/widgets.example.io", from: null, to: "new" });
    expect(item.detail!.slice(0, 5)).toEqual(["+  group: example.io", "+  scope: Namespaced", "+  - name: v1", "+    served: true", "+    storage: true"]);
    expect(item.detail).toHaveLength(6);
    expect(item.detail![5]).toMatch(/^  … 9004 more changed lines of its schema, sha256 [0-9a-f]{64}$/);
    // Another schema reads as another change set.
    expect(parseKubectlDiff(crd(["+                  extra: { type: integer }"]), "default")[0].detail![5]).not.toBe(item.detail![5]);
    // A short schema change is listed whole.
    expect(crdDetail(["+  group: example.io", "+          type: string"])).toEqual(["+  group: example.io", "+          type: string"]);
  });

  it("reads ArgoCD's diff, a migrations command's JSON, and a rendered stream's resources", () => {
    const argo = "===== apps/Deployment shop-prd/back-office ======\n12c12\n<         image: a\n---\n>         image: b\n";
    expect(parseArgocdDiff(argo, "shop-prd")).toEqual([
      { adapter: "workload", what: "Deployment/back-office", where: "argocd shop-prd", from: "running", to: "changed", detail: ["<         image: a", ">         image: b"] },
    ]);
    expect(parseMigrations('[{"id":"0042","destructive":true,"statements":["DROP COLUMN slug"]},{"id":"0043"}]')).toEqual([
      { id: "0042", destructive: true, statements: ["DROP COLUMN slug"] },
      { id: "0043", destructive: false, statements: [] },
    ]);
    expect(() => parseMigrations("nope")).toThrow(/other than JSON/);
    expect(resourcesOf("kind: Deployment\nmetadata: { name: web }\n---\nkind: Service\nmetadata: { name: web }\n")).toEqual(["Deployment/web", "Service/web"]);
  });
});

describe("Terraform's plan as a change set", () => {
  it("marks a delete and a replace destructive, and drops what changes nothing", () => {
    expect(
      planItems(
        {
          resource_changes: [
            { address: "a.keep", change: { actions: ["no-op"] } },
            { address: "a.gone", change: { actions: ["delete"], before: { x: 1 }, after: null } },
            { address: "a.swap", change: { actions: ["delete", "create"], before: { x: 1 }, after: { x: 2 } } },
          ],
        },
        "acme/aws",
      ),
    ).toEqual([
      { adapter: "terraform", what: "a.gone", where: "acme/aws", from: "exists", to: null, destructive: true },
      { adapter: "terraform", what: "a.swap", where: "acme/aws", from: "exists", to: "replace", destructive: true, detail: ["changes x"] },
    ]);
    expect(resourcesIn(TF("b"))).toEqual([{ address: "aws_s3_bucket.logs", attributes: { bucket: "b" } }]);
  });
});

describe("an import in Terraform's plan (AFK-9216)", () => {
  it("is a line of its own when it changes nothing, and says import beside an update", () => {
    expect(
      planItems(
        {
          resource_changes: [
            { address: "vercel_project.web", change: { actions: ["no-op"], before: { name: "web" }, after: { name: "web" }, importing: { id: "prj_1" } } },
            { address: "vercel_project.book", change: { actions: ["update"], before: { name: "book", framework: null }, after: { name: "book", framework: "nextjs" }, importing: { id: "prj_2" } } },
            { address: "vercel_project.kept", change: { actions: ["no-op"], before: { name: "kept" }, after: { name: "kept" }, importing: null } },
          ],
        },
        "acme/vercel",
      ),
    ).toEqual([
      { adapter: "terraform", what: "vercel_project.web", where: "acme/vercel", from: "exists", to: "import", detail: ["imports prj_1; a later destroy of it deletes the real resource"] },
      {
        adapter: "terraform",
        what: "vercel_project.book",
        where: "acme/vercel",
        from: "exists",
        to: "import,update",
        detail: ["imports prj_2; a later destroy of it deletes the real resource", "changes framework"],
      },
    ]);
  });
});
