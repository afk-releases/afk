import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { stampStandIn } from "./chart-image.fixture";
import { helmTemplate } from "../src/lib/delivery/helm-template.fixture";

// The cell chart, where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!helm)("the cell chart lets a click op's run reach the gateway and the resolver alone (AFK-10223)", () => {
  const ROOT = path.join(__dirname, "..");
  const docs = (() => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-chart-"));
    try {
      cpSync(path.join(ROOT, "deploy/cell/chart"), path.join(dir, "c"), { recursive: true });
      stampStandIn(path.join(dir, "c"));
      const out = helmTemplate(["template", "f", path.join(dir, "c"), "-n", "afk-cell-local", "-f", path.join(ROOT, "deploy/local/cells/local/values.yaml"), "--set", "part=cell"]);
      return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
  const fromRun = { namespaceSelector: { matchLabels: { "afk.dev-squad.com/cell": "local", "afk.dev-squad.com/purpose": "checks" } }, podSelector: { matchLabels: { "afk.dev-squad.com/task": "click-op-run" } } };
  const ingressFroms = (name: string) => docs.find((d) => d.kind === "NetworkPolicy" && d.metadata.name === name)!.spec.ingress.flatMap((r: any) => (r.from ?? []).map((f: any) => ({ f, ports: r.ports })));
  const mine = (name: string) => ingressFroms(name).filter((x: any) => JSON.stringify(x.f) === JSON.stringify(fromRun)).map((x: any) => x.ports);

  it("admits a run's pod to the gateway's proxy, never its model listener, and to the resolver", () => {
    expect(mine("afk-gateway")).toEqual([[{ port: 3128 }]]);
    expect(mine("afk-dns").length).toBe(1);
  });

  it("admits it to no other listener of the cell's", () => {
    for (const p of docs.filter((d) => d.kind === "NetworkPolicy" && !["afk-gateway", "afk-dns"].includes(d.metadata.name))) {
      expect(JSON.stringify(p.spec.ingress ?? []), p.metadata.name).not.toContain("click-op-run");
    }
  });
});
