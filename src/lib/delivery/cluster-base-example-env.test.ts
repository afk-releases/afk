import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { DELIVERER, exactly, KUBECTL } from "./cluster-base-kubectl.fixture";
import { parseInstallOutput } from "./helm";

/**
 * The Azure install example's hub.env gives its Terraform jobs their place
 * (AFK-10813): deploy/cluster-base/install.sh, run with a copy of
 * examples/azure/hub/hub.env against stand-ins for kubectl, helm and curl,
 * renders the terraform deliverer's Role in each root's job namespace, and
 * its check mode's check reads the bootstrap's state namespace (AFK-10839).
 */
const ROOT = path.join(__dirname, "../../..");
const INSTALL = path.join(ROOT, "deploy/cluster-base/install.sh");
const EXAMPLE = path.join(ROOT, "examples/azure/hub/hub.env");

const dir = mkdtempSync(path.join(tmpdir(), "cluster-base-example-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const stand = (name: string, body: string) => {
  writeFileSync(path.join(dir, name), `#!/usr/bin/env bash\n${body}`);
  chmodSync(path.join(dir, name), 0o755);
};
stand("kubectl", KUBECTL);
stand("helm", "exit 0\n");
stand("curl", "for a; do :; done; v=${a#*/download/}; echo \"        image: registry.k8s.io/agent-sandbox/agent-sandbox-controller:${v%%/*}\"\n");
copyFileSync(EXAMPLE, path.join(dir, "hub.env"));
writeFileSync(path.join(dir, "yes"), exactly(["afk-terraform", "afk-bootstrap"]));

let runs = 0;
function install(mode: "diff" | "check") {
  const log = path.join(dir, `calls-${++runs}`);
  writeFileSync(log, "");
  const r = spawnSync("bash", [INSTALL, dir], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FAKE_LOG: log, FAKE_YES: path.join(dir, "yes"), FAKE_LIVE: "", FAKE_FAIL: "", AFK_DELIVERY_MODE: mode, AFK_DELIVERY_ID: "hub-bundle@test" },
  });
  return { ...r, calls: readFileSync(log, "utf8").split("\n").filter(Boolean) };
}

describe("the Azure example's hub.env and the cluster base (AFK-10813)", () => {
  it("renders the terraform deliverer's Role and its binding in afk-terraform and afk-bootstrap, and nowhere else", () => {
    const r = install("diff");
    expect(r.status, r.stderr).toBe(0);
    const docs = parseInstallOutput(r.stdout).blocks
      .filter((b) => b.release === null)
      .flatMap((b) => parseAllDocuments(b.stream).map((d) => d.toJS() as { kind?: string; metadata?: { name?: string; namespace?: string } } | null))
      .filter((d) => d?.metadata?.name === "afk-deliver-terraform");
    const where = (kind: string) => docs.filter((d) => d!.kind === kind).map((d) => d!.metadata!.namespace);
    expect(where("Role")).toEqual(["afk-terraform", "afk-bootstrap"]);
    expect(where("RoleBinding")).toEqual(["afk-terraform", "afk-bootstrap"]);
    expect(r.stdout + r.stderr).toMatch(/✓ the terraform deliverer, afk-deliver-terraform, in afk-terraform afk-bootstrap/);
  });

  it("reads in check mode what the deliverer and the hub's server reach in afk-bootstrap-state, and finds nothing wrong", () => {
    const r = install("check");
    expect(r.status, r.stderr).toBe(0);
    const state = r.calls.filter((c) => c.includes(" auth can-i ") && c.endsWith(" -n afk-bootstrap-state"));
    expect(state.some((c) => c.includes(`--as ${DELIVERER} get secrets`))).toBe(true);
    expect(state.some((c) => c.includes("--as system:serviceaccount:afk:afk-hub get secrets"))).toBe(true);
    expect(r.calls.some((c) => c.includes(" auth can-i ") && c.endsWith(" -n afk-terraform"))).toBe(true);
  });
});
