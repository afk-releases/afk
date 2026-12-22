import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { byNamespace, parseInstallOutput } from "./helm";
import { hubTree } from "./cluster-base-tree.fixture";

/**
 * The hub's take-down (AFK-2146) declares itself to afk's delivery
 * (AFK-5452): deploy/hub/install.sh in diff mode at AFK_HUB_DOWN 1 and 2, on
 * AWS, under a helm that renders a document per release and a kubectl that
 * answers nothing, prints `### afk-down` on the stream afk reads, after its
 * last release.
 */

const dir = mkdtempSync(path.join(tmpdir(), "hub-take-down-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
// A tree of install.sh's own, whose sources list names a fixture OpenBao chart (AFK-14803).
const hub = hubTree(dir);
const bin = path.join(dir, "bin");
mkdirSync(bin);
writeFileSync(
  path.join(bin, "helm"),
  `#!/usr/bin/env bash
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
  writeFileSync(
    path.join(inst, "hub.env"),
    Object.entries({ AFK_KUBE_CONTEXT: "afk-rehearsal", AFK_HUB_VALUES: "values.yaml", AFK_OPENBAO_KMS_KEY_ID: "key-id", AFK_AWS_REGION: "eu-west-2", ...env })
      .map(([k, v]) => `${k}=${v}`)
      .join("\n"),
  );
  return spawnSync("bash", [hub.install, inst], { encoding: "utf8", cwd: dir, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...hub.env, AFK_DELIVERY_MODE: "diff" } });
}

describe("the hub's take-down in diff mode (AFK-5452)", () => {
  for (const step of ["1", "2"]) {
    it(`declares step ${step} a take-down after its last release, where a board without the parser reads a comment`, async () => {
      const r = diff({ AFK_CLOUD: "aws", AFK_HUB_DOWN: step });
      expect(r.stderr).toContain(`the hub's take-down, step ${step}`);
      expect(r.status).toBe(0);
      const parsed = parseInstallOutput(r.stdout);
      expect(parsed.down).toBe(true);
      expect(parsed.blocks.map((b) => b.release?.name)).toEqual(["openbao", "afk-hub"]);
      const lines = r.stdout.split("\n");
      expect(lines.indexOf("### afk-down")).toBeGreaterThan(lines.findLastIndex((l) => l.startsWith("### afk-release ")));
      // An older board keeps the line in afk-hub's block, as a YAML comment beside its one document.
      const last = parsed.blocks[1];
      expect((await byNamespace({ ...last, stream: `${last.stream}\n### afk-down` })).get("afk")).toContain("name: afk-hub");
    });
  }
});
