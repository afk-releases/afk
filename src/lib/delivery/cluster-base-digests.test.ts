import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { CLUSTER_BASE_EKS_IMAGES, CLUSTER_BASE_IMAGES } from "../cluster-base-images";
import { bundleTree } from "./cluster-base-tree.fixture";

/**
 * The images OpenBao and the cluster-base bundle run, by digest beside their
 * version (AFK-14146). The bundle's list is what images.sh renders with
 * digests/, so it is held to digests/ here, and images.sh's refusals run
 * against stand-ins for helm and curl in a tree of the test's own, since it
 * writes src/lib/cluster-base-images.ts.
 */
const ROOT = path.join(__dirname, "../../..");
const BASE = path.join(ROOT, "deploy/cluster-base");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");
const DIGEST = /@sha256:[0-9a-f]{64}$/;

const OPENBAO_VALUES = ["deploy/hub/openbao/values.yaml", "deploy/hub/openbao/values-aws.yaml", "deploy/copy/hub/openbao-values.yaml", "deploy/local/hub/openbao-values.yaml"];
const DIGEST_FILES = readdirSync(path.join(BASE, "digests")).filter((f) => f.endsWith(".yaml"));

describe("images by digest (AFK-14146)", () => {
  it("names OpenBao's server by digest in every values file", () => {
    for (const file of OPENBAO_VALUES) {
      const tag = (parse(read(file)) as { server: { image: { tag: string } } }).server.image.tag;
      expect(tag, file).toMatch(/^\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
    }
  });

  it("lists every image the bundle runs by digest", () => {
    expect(CLUSTER_BASE_IMAGES.length).toBeGreaterThan(10);
    for (const ref of [...CLUSTER_BASE_IMAGES, ...CLUSTER_BASE_EKS_IMAGES]) expect(ref).toMatch(DIGEST);
  });

  it("holds the bundle's list to digests/, so a digest changed without rerunning images.sh fails", () => {
    const listed = [...CLUSTER_BASE_IMAGES, ...CLUSTER_BASE_EKS_IMAGES].join("\n");
    const pinned = [...DIGEST_FILES, "agent-sandbox.sh"].flatMap((f) => [...readFileSync(path.join(BASE, "digests", f), "utf8").matchAll(/sha256:[0-9a-f]{64}/g)].map((m) => [f, m[0]]));
    expect(pinned.length).toBeGreaterThanOrEqual(DIGEST_FILES.length + 1);
    for (const [file, digest] of pinned) expect(listed, `${file}'s ${digest}`).toContain(digest);
  });

  it("passes each digests/ file to its chart in install.sh and in images.sh alike", () => {
    const install = read("deploy/cluster-base/install.sh");
    const images = read("deploy/cluster-base/images.sh");
    expect(DIGEST_FILES.sort()).toEqual(["aws-load-balancer-controller.yaml", "cert-manager.yaml", "cloudnative-pg.yaml", "cluster-autoscaler.yaml", "external-secrets.yaml", "gateway-helm.yaml", "plugin-barman-cloud.yaml"]);
    for (const f of DIGEST_FILES) {
      expect(install.split(`-f "$DIR/digests/${f}"`).length - 1, `install.sh passes ${f}`).toBe(1);
      expect(images.split(`$(digest "$DIR/digests/${f}")`).length - 1, `images.sh passes ${f}`).toBe(1);
    }
    // agent-sandbox's manifest goes through the one pin, from the file install.sh fetched and checked (AFK-14793).
    expect(install.split("| sandbox_digest)").length - 1).toBe(1);
  });
});

describe("images the bundle's scripts name (AFK-15235)", () => {
  // An `image:` line whose value is an image reference, or a variable, in the
  // shape images.sh's images() reads: a map key with nothing after it, CEL's
  // `{… image: p[1]}` and awk's `"image:"` aren't one.
  const IMAGE_LINE = /^\s*(?:-\s*)?image:\s*"?(\$\{?[A-Z_]+\}?|[a-z0-9][a-z0-9./_-]*(?::[A-Za-z0-9._-]+)?(?:@sha256:[0-9a-f]{64})?)"?\s*$/;
  const CHECKS = "deploy/cluster-base/digests/check-images.sh";
  const pinned = Object.fromEntries([...(existsSync(path.join(ROOT, CHECKS)) ? read(CHECKS) : "").matchAll(/^([A-Z_]+)=(\S+)$/gm)].map((m) => [m[1], m[2]]));
  const files = readdirSync(BASE, { recursive: true, encoding: "utf8" }).filter((f) => /\.(sh|ya?ml)$/.test(f)).sort();

  it("names each image under deploy/cluster-base/ by digest, or by a variable digests/check-images.sh pins", () => {
    const named: string[] = [];
    const unpinned: string[] = [];
    for (const f of files) {
      const text = readFileSync(path.join(BASE, f), "utf8");
      text.split("\n").forEach((line, i) => {
        const m = IMAGE_LINE.exec(line);
        if (!m) return;
        const where = `deploy/cluster-base/${f}:${i + 1}`;
        named.push(where);
        if (!m[1].startsWith("$")) return void (DIGEST.test(m[1]) || unpinned.push(`${where} ${m[1]}`));
        const name = m[1].replace(/[${}]/g, "");
        if (!/^[a-z0-9./_-]+:\d+(\.\d+)+@sha256:[0-9a-f]{64}$/.test(pinned[name] ?? "")) unpinned.push(`${where} ${m[1]}, which ${CHECKS} doesn't pin by version and digest`);
        if (!/^\. "[^"\n]*\/digests\/check-images\.sh"$/m.test(text)) unpinned.push(`${where} ${m[1]}, from a file that doesn't source ${CHECKS}`);
      });
    }
    expect(unpinned).toEqual([]);
    expect(named).toEqual(expect.arrayContaining([expect.stringMatching(/^deploy\/cluster-base\/check\.sh:/), expect.stringMatching(/^deploy\/cluster-base\/terraform-deliverer-check\.sh:/), expect.stringMatching(/^deploy\/cluster-base\/sandbox-egress\.yaml:/)]));
  });
});

describe("images.sh's refusals (AFK-14146)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cluster-base-digests-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  const stand = (name: string, body: string) => {
    writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\n${body}`);
    chmodSync(path.join(bin, name), 0o755);
  };
  // Each release renders one image, by a digest of its own where its digests/
  // file is passed, but where FAKE_UNPINNED names it, or under another tag
  // where FAKE_RETAG names it.
  stand(
    "helm",
    `[ "$1" = template ] || exit 0
name=$2 pinned=
for a; do case "$a" in */digests/*) pinned=1 ;; esac; done
tag=v1
[ -n "$pinned" ] && [ "$name" = "\${FAKE_RETAG:-}" ] && tag=v2
ref="registry.example/$name:$tag"
[ -n "$pinned" ] && [ "$name" != "\${FAKE_UNPINNED:-}" ] && ref="$ref@sha256:$(printf '%s' "$name" | sha256sum | cut -c1-64)"
echo "        image: $ref"
`,
  );
  stand(
    "curl",
    `for a; do :; done
case "$a" in
  *shared_types.go) echo '	DefaultEnvoyProxyImage = "docker.io/envoyproxy/envoy:v1@sha256:${"e".repeat(64)}"' ;;
  *) v=\${a#*/download/}; echo "        image: registry.k8s.io/agent-sandbox/agent-sandbox-controller:\${FAKE_SANDBOX:-\${v%%/*}}" ;;
esac
`,
  );

  /** images.sh run from a tree of its own, and the list it leaves there. */
  function run(env: Record<string, string> = {}, name = String(Math.random()).slice(2)) {
    const tree = path.join(dir, name);
    cpSync(BASE, path.join(tree, "deploy/cluster-base"), { recursive: true });
    mkdirSync(path.join(tree, "src/lib"), { recursive: true });
    const out = path.join(tree, "src/lib/cluster-base-images.ts");
    writeFileSync(out, "// as it was\n");
    const r = spawnSync("bash", [path.join(tree, "deploy/cluster-base/images.sh")], { cwd: tree, encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...env } });
    return { status: r.status, stderr: r.stderr, list: readFileSync(out, "utf8") };
  }

  it("writes a list naming every image by digest where every rendering pins one", () => {
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    const refs = [...r.list.matchAll(/^ {2}"([^"]+)",$/gm)].map((m) => m[1]).filter((s) => s.includes("/"));
    expect(refs.filter((x) => x.startsWith("registry.example/cnpg:"))).toEqual([expect.stringMatching(/^registry\.example\/cnpg:v1@sha256:/)]);
    expect(refs.find((x) => x.startsWith("registry.k8s.io/agent-sandbox/"))).toMatch(new RegExp(`:${/AGENT_SANDBOX_VERSION=(\S+)/.exec(read("deploy/cluster-base/install.sh"))![1]}@sha256:`));
    for (const ref of refs) expect(ref).toMatch(DIGEST);
  });

  it("refuses, writing nothing, where a pinned rendering names an image with no digest", () => {
    const r = run({ FAKE_UNPINNED: "cnpg" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("these images have no digest");
    expect(r.stderr).toContain("registry.example/cnpg:v1\n");
    expect(r.list).toBe("// as it was\n");
  });

  it("refuses where digests/ makes a chart run another tag than its own, as after a version bump", () => {
    const r = run({ FAKE_RETAG: "cluster-autoscaler" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("digests/ names an image or a tag the charts at these versions don't run");
    expect(r.stderr).toContain("> registry.example/cluster-autoscaler:v2");
    expect(r.list).toBe("// as it was\n");
  });

  it("refuses where agent-sandbox's manifest names a controller its pin is not for", () => {
    const r = run({ FAKE_SANDBOX: "v0.0.1" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("agent-sandbox's manifest names 0 controller images");
    expect(r.list).toBe("// as it was\n");
  });
});

describe("install.sh's agent-sandbox pin (AFK-14146)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cluster-base-sandbox-pin-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const stand = (name: string, body: string) => {
    writeFileSync(path.join(dir, name), `#!/usr/bin/env bash\n${body}`);
    chmodSync(path.join(dir, name), 0o755);
  };
  stand("kubectl", `case "$*" in *" -f -"*) cat >/dev/null ;; esac\nexit 0\n`);
  stand("helm", "exit 0\n");
  writeFileSync(path.join(dir, "issuers.yaml"), "# the installation's own issuers\n");
  writeFileSync(path.join(dir, "hub.env"), "AFK_KUBE_CONTEXT=fixture\nAFK_CLUSTER_ISSUERS=issuers.yaml\n");
  /** A diff run from a tree whose manifest names the controller at `sandboxTag`, listed at its own sha256, as after a version bump digests/agent-sandbox.sh hasn't followed. */
  const diff = (sandboxTag?: string) => {
    const tree = bundleTree(mkdtempSync(path.join(dir, "tree-")), { sandboxTag });
    return spawnSync("bash", [tree.install, dir], { cwd: dir, encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, ...tree.env, AFK_DELIVERY_MODE: "diff" } });
  };

  it("renders the controller by its pinned digest", () => {
    const r = diff();
    expect(r.status, r.stderr).toBe(0);
    const pinned = /^AGENT_SANDBOX_IMAGE=(\S+)$/m.exec(readFileSync(path.join(BASE, "digests/agent-sandbox.sh"), "utf8"))![1];
    expect(r.stdout).toContain(`image: ${pinned}\n`);
  });

  it("stops, with nothing of agent-sandbox's manifest rendered, where the manifest names a controller its pin is not for", () => {
    const r = diff("v0.0.1");
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("agent-sandbox's manifest names 0 controller images");
    expect(r.stdout).not.toContain("agent-sandbox-controller");
  });
});
