import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { INSTALL_WAIT_MINUTES } from "../cells/types";
import { fill, parseEnvironmentSpec, type ClusterSpec } from "./spec";
import { helmTemplate } from "../delivery/helm-template.fixture";

/**
 * Every Deployment in afk's chart takes the install's own wait as its
 * progress deadline (AFK-10057), so none turns Failed before helm's
 * `--timeout` ends while the hub's seed runs: the value is the one the hub
 * fills as `${install_wait}` from `.afk/environment.yaml`.
 */

// The chart, where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const ROOT = path.join(__dirname, "../../..");
const SET = ["env=do-copy-081d33c-3fa9", "image=hub", "host=integration-afk.cell.afk.example.com", "gateway.name=cell", "gateway.namespace=cell", "cell.runner=runner", "cell.toolchain.image=toolchain"];

function render(set: string[]): string {
  return helmTemplate(["template", "afk-integration", path.join(ROOT, "deploy/integration/chart"), "-n", "devsquad-afk-integration", ...set.flatMap((s) => ["--set", s])]);
}

/** Each Deployment's name and progress deadline, as rendered with afk's own `installWait` set filled at `wait` minutes. */
function deadlines(wait: number): Record<string, unknown> {
  const spec = parseEnvironmentSpec(readFileSync(path.join(ROOT, ".afk/environment.yaml"), "utf8")) as ClusterSpec;
  if (spec.deploy.kind !== "chart") throw new Error("afk's environment is a chart");
  const installWait = `installWait=${fill(spec.deploy.set.installWait, { installWait: wait })}`;
  return Object.fromEntries(
    parseAllDocuments(render([...SET, installWait]))
      .map((d) => d.toJS())
      .filter((d) => d?.kind === "Deployment")
      .map((d) => [d.metadata.name, d.spec.progressDeadlineSeconds]),
  );
}

describe.skipIf(!helm)("each Deployment's progress deadline in afk's chart (AFK-10057)", () => {
  it("is afk's declared wait, for every Deployment the chart makes", () => {
    const declared = (parseEnvironmentSpec(readFileSync(path.join(ROOT, ".afk/environment.yaml"), "utf8")) as ClusterSpec).installWait;
    const got = deadlines(declared);
    expect(Object.keys(got).sort()).toEqual(["afk-cell-agent", "afk-dns", "afk-gateway", "afk-hub", "afk-machines"]);
    for (const [name, s] of Object.entries(got)) expect(s, name).toBe(declared * 60);
  });

  it("is the 10 minutes an environment declaring none waits", () => {
    for (const s of Object.values(deadlines(INSTALL_WAIT_MINUTES))) expect(s).toBe(INSTALL_WAIT_MINUTES * 60);
  });

  it("refuses a deploy that gives no wait, rather than taking Kubernetes' 600 s", () => {
    expect(() => render(SET)).toThrow(/installWait is the install's wait in minutes/);
  });
});
