import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { hubTree } from "./cluster-base-tree.fixture";
import { parse } from "yaml";

/**
 * OpenBao's memory is the installation's (AFK-8994): deploy/hub/install.sh
 * puts hub.env's AFK_OPENBAO_MEMORY on its request and limit alike, and
 * leaves openbao/values.yaml's where hub.env names none. Run in diff mode on
 * both clouds, under a helm that records each call and a kubectl that
 * answers nothing but that the internal CA is still to be issued.
 */
const ROOT = path.join(__dirname, "../../..");

const dir = mkdtempSync(path.join(tmpdir(), "hub-openbao-memory-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
// A tree of install.sh's own, whose sources list names a fixture OpenBao chart (AFK-14803).
const hub = hubTree(dir);
const bin = path.join(dir, "bin");
mkdirSync(bin);
const calls = path.join(dir, "calls");
writeFileSync(
  path.join(bin, "helm"),
  `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(calls)}
while [ "$1" = --kube-context ]; do shift 2; done
case "$1" in
  template) printf 'apiVersion: v1\\nkind: ConfigMap\\nmetadata:\\n  name: %s\\n' "$2" ;;
esac
# openbao-0's image, memory limit and data claim, which the weekly restore
# check takes too (AFK-5749).
case "$*" in
  *server-statefulset.yaml*)
    mem=256Mi; size=2Gi
    for a in "$@"; do case "$a" in server.resources.limits.memory=*) mem=\${a#*=} ;; server.dataStorage.size=*) size=\${a#*=} ;; esac; done
    printf 'kind: StatefulSet\\nspec:\\n  template:\\n    spec:\\n      containers:\\n        - name: openbao\\n          image: "quay.io/openbao/openbao:2.7.1"\\n          resources:\\n            limits:\\n              memory: %s\\n  volumeClaimTemplates:\\n    - metadata:\\n        name: data\\n      spec:\\n        resources:\\n          requests:\\n            storage: %s\\n' "$mem" "$size" ;;
esac
exit 0
`,
);
// The internal CA isn't there yet, which a diff reads as issued on apply.
writeFileSync(
  path.join(bin, "kubectl"),
  `#!/usr/bin/env bash
case "$*" in
  *"get secret afk-internal-ca"*) echo 'Error from server (NotFound): secrets "afk-internal-ca" not found' >&2; exit 1 ;;
esac
exit 0
`,
);
for (const f of ["helm", "kubectl"]) chmodSync(path.join(bin, f), 0o755);

const inst = path.join(dir, "hub");
mkdirSync(inst);
writeFileSync(path.join(inst, "values.yaml"), "name: fixture\n");

const CLOUDS: Record<string, Record<string, string>> = {
  azure: { AFK_TENANT_ID: "tenant", AFK_OPENBAO_CLIENT_ID: "client", AFK_KEY_VAULT: "vault", AFK_SNAPSHOT_ACCOUNT: "acct", AFK_SNAPSHOT_CONTAINER: "c", AFK_SNAPSHOT_PREFIX: "p" },
  aws: { AFK_CLOUD: "aws", AFK_OPENBAO_KMS_KEY_ID: "key-id", AFK_AWS_REGION: "eu-west-2", AFK_SNAPSHOT_BUCKET: "b", AFK_SNAPSHOT_PREFIX: "p" },
};

/** The arguments of helm's call that installs OpenBao, run in diff mode. */
function openbaoCall(env: Record<string, string>): string {
  writeFileSync(
    path.join(inst, "hub.env"),
    Object.entries({ AFK_KUBE_CONTEXT: "afk-fixture", AFK_HUB_VALUES: "values.yaml", ...env })
      .map(([k, v]) => `${k}=${v}`)
      .join("\n"),
  );
  writeFileSync(calls, "");
  const r = spawnSync("bash", [hub.install, inst], { encoding: "utf8", cwd: dir, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...hub.env, AFK_DELIVERY_MODE: "diff" } });
  expect(r.status, r.stderr).toBe(0);
  const call = readFileSync(calls, "utf8").split("\n").find((l) => / openbao openbao-\S+\.tgz /.test(l));
  expect(call).toBeDefined();
  return call!;
}

describe("OpenBao's memory (AFK-8994)", () => {
  for (const [cloud, env] of Object.entries(CLOUDS)) {
    it(`is hub.env's AFK_OPENBAO_MEMORY on its request and limit, on ${cloud}`, () => {
      const call = openbaoCall({ ...env, AFK_OPENBAO_MEMORY: "512Mi" });
      expect(call).toContain("--set-string server.resources.requests.memory=512Mi --set-string server.resources.limits.memory=512Mi");
    });

    it(`is its values file's, named nowhere else, where hub.env names none, on ${cloud}`, () => {
      expect(openbaoCall(env)).not.toContain("server.resources");
    });
  }

  it("is Guaranteed in both values files: its request is its limit", () => {
    for (const f of ["values.yaml", "values-aws.yaml"]) {
      const r = parse(readFileSync(path.join(ROOT, "deploy/hub/openbao", f), "utf8")).server.resources;
      expect(r.requests.memory).toBe(r.limits.memory);
    }
  });
});
