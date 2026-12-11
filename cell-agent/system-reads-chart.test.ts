import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { CELL_READ_SYSTEM } from "../src/lib/cell-read.ts";
import { stampStandIn } from "./chart-image.fixture";
import { helmTemplate } from "../src/lib/delivery/helm-template.fixture";

/**
 * The fence's two Roles for `read_cell` (AFK-7221, the Security lead's
 * AFK-7189): get and list on pods, pods/log and events alone, in
 * kube-system and external-secrets alone, bound to the cell's agent, and
 * only where the namespace is there. No ClusterRole reads more for it.
 */

const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

type Doc = { kind: string; metadata: { name: string; namespace?: string }; rules?: { apiGroups: string[]; resources: string[]; verbs: string[] }[]; roleRef?: { kind: string; name: string }; subjects?: { kind: string; name: string; namespace: string }[] };

describe.skipIf(!helm)("the fence's system reads (AFK-7221)", () => {
  // `present`: render as though both namespaces were there, which `helm template`'s `lookup` never sees.
  const render = (present: boolean, part = "fence", more: string[] = []): Doc[] => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-system-reads-"));
    try {
      cpSync(path.join(__dirname, "../deploy/cell/chart"), path.join(dir, "c"), { recursive: true });
      const t = path.join(dir, "c/templates/rbac.yaml");
      if (present) writeFileSync(t, readFileSync(t, "utf8").replace(/lookup "v1" "Namespace" "" \$ns/g, "true"));
      // The agent's image as a release stamps it: a chart naming none renders no agent (AFK-7337).
      stampStandIn(path.join(dir, "c"));
      writeFileSync(path.join(dir, "v.yaml"), "name: fixture\nhub: { machines: https://m.example.test, join: https://j.example.test }\nzot: { hostname: zot.fixture.example.test }\n");
      const out = helmTemplate(["template", "f", path.join(dir, "c"), "-n", "afk-cell-fixture", "-f", path.join(dir, "v.yaml"), "--set", `part=${part}`, ...more, "--show-only", "templates/rbac.yaml"]);
      return parseAllDocuments(out)
        .map((d) => d.toJS() as Doc)
        .filter(Boolean);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("grants get and list on pods, pods/log and events alone, in kube-system and external-secrets, to the agent", () => {
    const docs = render(true);
    const roles = docs.filter((d) => d.kind === "Role");
    // The namespaces the hub's read_cell names, so the chart grants what the tool says it reads.
    expect(roles.map((r) => [r.metadata.namespace, r.metadata.name])).toEqual(CELL_READ_SYSTEM.map((ns) => [ns, "afk-cell-fixture-agent-system-reads"]));
    for (const r of roles) expect(r.rules).toEqual([{ apiGroups: [""], resources: ["pods", "pods/log", "events"], verbs: ["get", "list"] }]);
    const bindings = docs.filter((d) => d.kind === "RoleBinding");
    expect(bindings.map((b) => b.metadata.namespace)).toEqual([...CELL_READ_SYSTEM]);
    for (const b of bindings) {
      expect(b.roleRef).toMatchObject({ kind: "Role", name: "afk-cell-fixture-agent-system-reads" });
      expect(b.subjects).toEqual([{ kind: "ServiceAccount", name: "afk-cell-agent", namespace: "afk-cell-fixture" }]);
    }
  });

  it("never grants a secret, a configmap, exec, attach, port-forward, proxy or token, nor any write", () => {
    const rules = render(true)
      .filter((d) => d.kind === "Role")
      .flatMap((r) => r.rules ?? []);
    for (const r of rules) {
      for (const res of r.resources) expect(["secrets", "configmaps", "pods/exec", "pods/attach", "pods/portforward", "pods/proxy", "serviceaccounts/token"]).not.toContain(res);
      for (const v of r.verbs) expect(["get", "list"]).toContain(v);
    }
  });

  it("renders nothing where a namespace isn't there, and nothing in the cell's own part", () => {
    expect(render(false).filter((d) => d.kind === "Role" || d.kind === "RoleBinding")).toEqual([]);
    expect(render(true, "cell").filter((d) => d.metadata.namespace === "kube-system" || d.metadata.namespace === "external-secrets")).toEqual([]);
  });

  it("binds only the namespaces systemReads names, and refuses one outside the two (AFK-13694)", () => {
    const docs = render(true, "fence", ["--set-json", 'systemReads=["external-secrets"]']);
    expect(docs.filter((d) => d.kind === "Role" || d.kind === "RoleBinding").map((d) => [d.kind, d.metadata.namespace])).toEqual([
      ["Role", "external-secrets"],
      ["RoleBinding", "external-secrets"],
    ]);
    expect(render(true, "fence", ["--set-json", "systemReads=[]"]).filter((d) => d.kind === "Role" || d.kind === "RoleBinding")).toEqual([]);
    // A self-upgrade's old values, which name no systemReads, bind both as before.
    expect(render(true, "fence", ["--set", "systemReads=null"]).filter((d) => d.kind === "Role").map((d) => d.metadata.namespace)).toEqual([...CELL_READ_SYSTEM]);
    expect(() => render(true, "fence", ["--set-json", 'systemReads=["afk-fixture-sessions"]'])).toThrow(/systemReads names afk-fixture-sessions/);
  });

  it("adds no cluster-wide read of pods, logs or events", () => {
    for (const r of render(true).filter((d) => d.kind === "ClusterRole" && d.metadata.name === "afk-cell-fixture-agent").flatMap((d) => d.rules ?? [])) {
      for (const res of r.resources) expect(["pods", "pods/log", "events", "secrets", "configmaps"]).not.toContain(res);
    }
  });
});
