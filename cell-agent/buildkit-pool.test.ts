import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { stampStandIn } from "./chart-image.fixture";
import { helmTemplate } from "../src/lib/delivery/helm-template.fixture";

// The cell's BuildKits on a pool of their own (AFK-4299): an afk build holds
// up to 10 GiB, more than a session node keeps free beside its sessions, so
// a cell may name a pool where the open and fenced BuildKits run, with
// binfmt beside them, and the autoscaler never drains one mid-build.

// The chart, where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!helm)("the cell chart's BuildKit pool (AFK-4299)", () => {
  const ROOT = path.join(__dirname, "..");
  const render = (extra: string) => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-chart-"));
    try {
      cpSync(path.join(ROOT, "deploy/cell/chart"), path.join(dir, "c"), { recursive: true });
      // The agent's image as a release stamps it: a chart naming none renders no agent (AFK-7337).
      stampStandIn(path.join(dir, "c"));
      writeFileSync(path.join(dir, "extra.yaml"), extra);
      const out = helmTemplate(["template", "f", path.join(dir, "c"), "-n", "afk-cell-local", "-f", path.join(ROOT, "deploy/local/cells/local/values.yaml"), "-f", path.join(dir, "extra.yaml"), "--set", "part=cell"]);
      const docs = parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
      // Each BuildKit's pod, and binfmt's: by kind and name, its pod template.
      return Object.fromEntries(
        docs
          .filter((d) => ["Deployment", "DaemonSet", "PodTemplate"].includes(d.kind) && /^(buildkit|binfmt)/.test(d.metadata.name))
          .map((d) => [`${d.kind}/${d.metadata.name}`, d.kind === "PodTemplate" ? d.template : d.spec.template]),
      ) as Record<string, any>;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("puts both BuildKits and binfmt on the pool a cell names, tolerating its taint and AKS's Spot taint", () => {
    const pods = render("buildkit:\n  emulate: [amd64]\n  pool: { key: afk.dev-squad.com/builds, value: local, spot: true }\n");
    expect(Object.keys(pods).sort()).toEqual(["DaemonSet/binfmt", "Deployment/buildkit", "PodTemplate/buildkit-fenced", "PodTemplate/buildkit-fenced-sandboxed"]);
    for (const [name, t] of Object.entries(pods)) {
      expect(t.spec.nodeSelector, name).toEqual({ "afk.dev-squad.com/builds": "local" });
      expect(t.spec.tolerations, name).toEqual([
        { key: "afk.dev-squad.com/builds", operator: "Equal", value: "local", effect: "NoSchedule" },
        { key: "kubernetes.azure.com/scalesetpriority", operator: "Equal", value: "spot", effect: "NoSchedule" },
      ]);
    }
  });

  it("marks each BuildKit's pod not safe to evict, so the autoscaler never drains its node mid-build", () => {
    const pods = render("buildkit:\n  pool: { key: afk.dev-squad.com/builds, value: local }\n");
    for (const name of ["Deployment/buildkit", "PodTemplate/buildkit-fenced", "PodTemplate/buildkit-fenced-sandboxed"]) {
      expect(pods[name].metadata.annotations["cluster-autoscaler.kubernetes.io/safe-to-evict"], name).toBe("false");
      expect(pods[name].spec.tolerations, name).toHaveLength(1);
    }
  });

  it("leaves them on the cell's pool where the cell names none", () => {
    const pods = render("buildkit:\n  emulate: [amd64]\n");
    const cell = render("")["Deployment/buildkit"].spec;
    for (const [name, t] of Object.entries(pods)) {
      expect(t.spec.nodeSelector, name).toEqual(cell.nodeSelector);
      expect(t.spec.tolerations, name).toEqual(cell.tolerations);
      expect(JSON.stringify(t.spec), name).not.toContain("builds");
    }
  });

  it("adds no Spot toleration on EKS, whose Spot nodes carry no taint", () => {
    const pods = render("cloud: aws\nbuildkit:\n  pool: { key: afk.dev-squad.com/builds, value: local, spot: true }\n");
    expect(pods["Deployment/buildkit"].spec.tolerations).toEqual([{ key: "afk.dev-squad.com/builds", operator: "Equal", value: "local", effect: "NoSchedule" }]);
  });
});
