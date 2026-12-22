import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { hubTree } from "./cluster-base-tree.fixture";

/**
 * A hub rebuilt against a bucket that outlives it names a new afk-pg archive
 * folder at each rebuild (AFK-2148): deploy/hub/install.sh, under a helm that
 * logs what it is handed and a kubectl that answers nothing, sets
 * backup.serverName to hub.env's AFK_BACKUP_SERVER_PREFIX and its VPC id.
 */

const dir = mkdtempSync(path.join(tmpdir(), "hub-backup-folder-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
// A tree of install.sh's own, whose sources list names a fixture OpenBao chart (AFK-14803).
const hub = hubTree(dir);
const bin = path.join(dir, "bin");
const log = path.join(dir, "helm.log");
mkdirSync(bin);
writeFileSync(
  path.join(bin, "helm"),
  `#!/usr/bin/env bash
echo "$*" >> "${log}"
while [ "$1" = --kube-context ]; do shift 2; done
case "$1" in
  template) printf 'apiVersion: v1\\nkind: ConfigMap\\nmetadata:\\n  name: %s\\n' "$2" ;;
esac
exit 0
`,
);
writeFileSync(path.join(bin, "kubectl"), "#!/usr/bin/env bash\nexit 0\n");
for (const f of ["helm", "kubectl"]) chmodSync(path.join(bin, f), 0o755);

const inst = path.join(dir, "rehearsal-hub");
mkdirSync(inst);
writeFileSync(path.join(inst, "values.yaml"), "name: rehearsal\n");

function diff(env: Record<string, string>) {
  writeFileSync(log, "");
  writeFileSync(
    path.join(inst, "hub.env"),
    Object.entries({ AFK_KUBE_CONTEXT: "afk-rehearsal", AFK_HUB_VALUES: "values.yaml", AFK_OPENBAO_KMS_KEY_ID: "key-id", AFK_AWS_REGION: "eu-west-2", AFK_HUB_DOWN: "1", ...env })
      .map(([k, v]) => `${k}=${v}`)
      .join("\n"),
  );
  const r = spawnSync("bash", [hub.install, inst], { encoding: "utf8", cwd: dir, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...hub.env, AFK_DELIVERY_MODE: "diff" } });
  return { ...r, helm: readFileSync(log, "utf8").split("\n").filter((l) => /\bafk-hub\b/.test(l)) };
}

describe("afk-pg's archive folder on a rebuilt hub (AFK-2148)", () => {
  it("is the prefix and the VPC id, on every call that renders afk-hub", () => {
    const r = diff({ AFK_CLOUD: "aws", AFK_BACKUP_SERVER_PREFIX: "rehearsal", AFK_VPC_ID: "vpc-0abc" });
    expect(r.status).toBe(0);
    expect(r.helm.length).toBeGreaterThan(0);
    for (const call of r.helm) expect(call).toContain("--set backup.serverName=rehearsal-vpc-0abc");
  });

  it("is the values file's own where hub.env names no prefix", () => {
    const r = diff({ AFK_CLOUD: "aws", AFK_VPC_ID: "vpc-0abc" });
    expect(r.status).toBe(0);
    for (const call of r.helm) expect(call).not.toContain("backup.serverName");
  });

  it("is refused with a prefix and no VPC id", () => {
    const r = diff({ AFK_CLOUD: "aws", AFK_BACKUP_SERVER_PREFIX: "rehearsal" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("names AFK_BACKUP_SERVER_PREFIX and no AFK_VPC_ID");
  });

  it("is refused off AWS", () => {
    const r = diff({ AFK_CLOUD: "azure", AFK_BACKUP_SERVER_PREFIX: "rehearsal", AFK_VPC_ID: "vpc-0abc", AFK_HUB_DOWN: "" });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("AFK_BACKUP_SERVER_PREFIX is for a hub on AWS");
  });
});
