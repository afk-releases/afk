import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";

// deploy/copy/kind.sh (AFK-6948), a kind copy's install, run from a scratch
// copy of deploy/copy beside a stand-in for kubectl that records each call
// and what it was handed, against packed sources made here.
const COPY = __dirname;
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

const SHA = "6948".repeat(10);
const IMAGES = JSON.stringify(["hub", "runner", "default", "shell"].map((name) => ({ name, from: `release/${name}`, digest: `sha256:${name}`, to: `afk/${name}`, tag: SHA.slice(0, 12) })));

function sandbox() {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-kind-"));
  dirs.push(dir);
  const copy = path.join(dir, "deploy", "copy");
  mkdirSync(copy, { recursive: true });
  for (const f of ["kind.sh", "sources.sh", "kind"]) cpSync(path.join(COPY, f), path.join(copy, f), { recursive: true });
  // Sources made here, as packInstall packs them: a chart whole, and kind in two parts across two maps.
  const chart = Buffer.from("a chart");
  const kind = Buffer.from("#!/bin/sh\necho kind v0.33.0\n");
  const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");
  writeFileSync(path.join(copy, "sources.json"), JSON.stringify([{ name: "chart-1.tgz", url: "https://github.com/x/chart-1.tgz", sha256: hash(chart) }]));
  writeFileSync(path.join(copy, "kind", "sources.json"), JSON.stringify([{ name: "kind-v0.33.0-linux-arm64", url: "https://github.com/x/kind", sha256: hash(kind) }]));
  const src = path.join(dir, "src");
  for (const [map, name, body] of [["a", "tree.tgz", Buffer.from("tree")], ["a", "chart-1.tgz", chart], ["a", "kind-v0.33.0-linux-arm64.part0", kind.subarray(0, 10)], ["b", "kind-v0.33.0-linux-arm64.part1", kind.subarray(10)]] as const) {
    mkdirSync(path.join(src, map), { recursive: true });
    writeFileSync(path.join(src, map, name), body);
  }
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  const calls = path.join(dir, "calls");
  writeFileSync(
    path.join(bin, "kubectl"),
    `#!/bin/bash
echo "kubectl $*" >> "${calls}"
case "$*" in
  *"apply -f -"*) cat >> "${dir}/applied" ;;
  *"apply -f "*) a="$*"; f=\${a##*-f }; cat "\${f%% *}" >> "${dir}/applied" ;;
  *"exec -i kind-0 -c docker -- tar -xf - -C /work"*) mkdir -p "${dir}/work" && tar -xf - -C "${dir}/work" ;;
  *"docker version"*) echo 29.0.0 ;;
  *"create configmap"*) echo "kind: ConfigMap" ;;
esac
exit 0
`,
  );
  chmodSync(path.join(bin, "kubectl"), 0o755);
  return { dir, copy, src, calls };
}

function run(sb: ReturnType<typeof sandbox>, phase: "base" | "rest", env: Record<string, string> = {}) {
  const r = spawnSync("bash", [path.join(sb.copy, "kind.sh")], {
    cwd: sb.dir,
    encoding: "utf8",
    timeout: 60_000,
    env: { PATH: `${path.join(sb.dir, "bin")}:${process.env.PATH}`, HOME: sb.dir, NODE_ENV: "test", AFK_COPY_PHASE: phase, AFK_COPY_IMAGES: IMAGES, AFK_COPY_SHA: SHA, AFK_COPY_SOURCES: sb.src, ...env },
  });
  return { status: r.status, out: r.stdout + r.stderr, calls: readFileSync(sb.calls, "utf8").trim().split("\n") };
}

const docs = (f: string) => parseAllDocuments(readFileSync(path.join(COPY, "kind", f), "utf8").replace(/__MEMORY__/g, "16Gi").replace(/__MEMORY_GIB__/g, "16").replace(/__CPUS__/g, "6")).map((d) => d.toJSON());

describe("a kind copy's install (AFK-6948)", () => {
  it("makes the namespace, the holder's reach and the pod at the holder's size, then hands kind, a shasum and the charts into its /work", () => {
    const sb = sandbox();
    const r = run(sb, "base", { AFK_KIND_MEMORY_GIB: "22", AFK_KIND_CPUS: "8" });
    expect(r.status, r.out).toBe(0);
    const applied = readFileSync(path.join(sb.dir, "applied"), "utf8");
    expect(applied).toContain("pod-security.kubernetes.io/enforce: privileged");
    expect(applied).toContain("limits: { cpu: \"8\", memory: 22Gi }");
    expect(applied).not.toContain("__");
    // The pod's Docker reports the node's size, so the sample is told the pod's own (AFK-3833).
    expect(applied).toContain('{ name: AFK_LOCAL_MEMORY_GIB, value: "22" }');
    expect(applied).toContain('{ name: AFK_LOCAL_CPUS, value: "8" }');
    expect(r.calls).toContain("kubectl --context copy -n kind wait --for=condition=Ready pod/kind-0 --timeout=15m");
    expect(readFileSync(path.join(sb.dir, "work", "bin", "kind"), "utf8")).toBe("#!/bin/sh\necho kind v0.33.0\n");
    expect(readFileSync(path.join(sb.dir, "work", "charts", "chart-1.tgz"), "utf8")).toBe("a chart");
    const shasum = spawnSync(path.join(sb.dir, "work", "bin", "shasum"), ["-a", "256", path.join(sb.dir, "work", "charts", "chart-1.tgz")], { cwd: sb.dir, encoding: "utf8" });
    expect(shasum.stdout).toMatch(new RegExp(`^${createHash("sha256").update("a chart").digest("hex")} `));
    expect(r.out).toContain("✓ kind/kind-0, its Docker at 22 GiB and 8 CPUs: 29.0.0");
  });

  it("sizes the pod at 16 GiB and 6 CPUs where afk names none", () => {
    const sb = sandbox();
    expect(run(sb, "base").status).toBe(0);
    expect(readFileSync(path.join(sb.dir, "applied"), "utf8")).toContain("limits: { cpu: \"6\", memory: 16Gi }");
  });

  it("refuses a source that doesn't hash as its list names, and starts nothing in the pod", () => {
    const sb = sandbox();
    writeFileSync(path.join(sb.src, "a", "chart-1.tgz"), "another chart");
    const r = run(sb, "base");
    expect(r.status).not.toBe(0);
    expect(r.out).toMatch(/chart-1\.tgz hashes \w+, not the \w+ sources\.json names/);
    expect(r.calls.some((c) => c.includes("tar -xf"))).toBe(false);
  });

  it("starts the sample's container from the hub image afk copied into the pod's registry, by digest, at the commit", () => {
    const sb = sandbox();
    const r = run(sb, "rest");
    expect(r.status, r.out).toBe(0);
    expect(r.calls).toContain(`kubectl --context copy -n kind exec -i kind-0 -c docker -- /kind/start 127.0.0.1:443/afk/hub@sha256:hub ${SHA}`);
  });

  it("starts it from the copy's own commit's hub image where a second commit's images are handed in beside it (AFK-11586)", () => {
    const sb = sandbox();
    const other = "11586".repeat(8);
    const both = JSON.stringify([...JSON.parse(IMAGES), ...["hub", "runner", "default", "shell"].map((name) => ({ name, from: `release/${name}`, digest: `sha256:other-${name}`, to: `afk/${name}`, tag: other.slice(0, 12) }))]);
    const r = run(sb, "rest", { AFK_COPY_IMAGES: both });
    expect(r.status, r.out).toBe(0);
    expect(r.calls).toContain(`kubectl --context copy -n kind exec -i kind-0 -c docker -- /kind/start 127.0.0.1:443/afk/hub@sha256:hub ${SHA}`);
  });

  it("hands the sample's container the sandbox's egress appliance, where afk names one", () => {
    const sb = sandbox();
    const r = run(sb, "rest", { AFK_COPY_EGRESS: "10.100.0.9" });
    expect(r.status, r.out).toBe(0);
    expect(r.calls).toContain(`kubectl --context copy -n kind exec -i kind-0 -c docker -- /kind/start 127.0.0.1:443/afk/hub@sha256:hub ${SHA} 10.100.0.9`);
  });

  it("starts the sample's container with that appliance as the sample's AFK_LOCAL_EGRESS", () => {
    const start = readFileSync(path.join(COPY, "kind", "start.sh"), "utf8");
    const run = start.slice(start.indexOf("docker run -d --name sample"), start.indexOf('"$IMAGE" infinity'));
    expect(start).toContain("EGRESS=${3:-}");
    expect(run).toContain('${EGRESS:+-e AFK_LOCAL_EGRESS="$EGRESS"}');
  });

  it("starts the sample's container at the pod's own size, as AFK_LOCAL_MEMORY_GIB and AFK_LOCAL_CPUS (AFK-3833)", () => {
    const start = readFileSync(path.join(COPY, "kind", "start.sh"), "utf8");
    const run = start.slice(start.indexOf("docker run -d --name sample"), start.indexOf('"$IMAGE" infinity'));
    expect(run).toContain('${AFK_LOCAL_MEMORY_GIB:+-e AFK_LOCAL_MEMORY_GIB="$AFK_LOCAL_MEMORY_GIB"}');
    expect(run).toContain('${AFK_LOCAL_CPUS:+-e AFK_LOCAL_CPUS="$AFK_LOCAL_CPUS"}');
    const [, sts] = docs("pod.yaml");
    const docker = sts.spec.template.spec.containers.find((c: { name: string }) => c.name === "docker");
    expect(docker.env).toEqual(expect.arrayContaining([{ name: "AFK_LOCAL_MEMORY_GIB", value: "16" }, { name: "AFK_LOCAL_CPUS", value: "6" }]));
  });
});

describe("a kind copy's manifests (AFK-6948)", () => {

  it("binds the holder to the pod, its logs, exec and deleting it in kind alone, and to no Secret", () => {
    const [ns, role, binding] = docs("namespace.yaml");
    expect(ns.metadata.labels["pod-security.kubernetes.io/enforce"]).toBe("privileged");
    expect(role.metadata.namespace).toBe("kind");
    expect(role.rules.flatMap((r: { resources: string[] }) => r.resources).filter((x: string, i: number, a: string[]) => a.indexOf(x) === i).sort()).toEqual(["pods", "pods/exec", "pods/log"]);
    // Delete on pods alone: the StatefulSet makes the pod again; the holder makes none, and changes neither the StatefulSet nor its claim (AFK-3833).
    const deletes = role.rules.filter((r: { verbs: string[] }) => r.verbs.includes("delete"));
    expect(deletes).toEqual([{ apiGroups: [""], resources: ["pods"], verbs: ["delete"] }]);
    for (const r of role.rules) for (const v of ["create", "patch", "update", "deletecollection"]) if (r.resources.includes("pods")) expect(r.verbs).not.toContain(v);
    expect(binding.subjects).toEqual([{ kind: "ServiceAccount", name: "afk-do", namespace: "proof" }]);
  });

  it("runs Docker privileged at the holder's limits, a registry behind svc/zot, and every image from Docker Hub by digest", () => {
    const [svc, sts] = docs("pod.yaml");
    const pod = sts.spec.template;
    expect(svc.metadata.name).toBe("zot");
    expect(svc.spec.ports[0].port).toBe(443);
    const all = [...pod.spec.initContainers, ...pod.spec.containers];
    for (const c of all) expect(c.image).toMatch(/^docker\.io\/library\/[a-z]+:[\w.-]+@sha256:[0-9a-f]{64}$/);
    const docker = pod.spec.containers.find((c: { name: string }) => c.name === "docker");
    expect(docker.securityContext.privileged).toBe(true);
    expect(docker.resources.limits).toEqual({ cpu: "6", memory: "16Gi" });
    // Short of the node's 8 CPUs, so the pod fits beside AKS's own.
    expect(Number(docker.resources.requests.cpu)).toBeLessThan(8);
    expect(pod.spec.containers.filter((c: { securityContext?: { privileged?: boolean } }) => c.securityContext?.privileged)).toHaveLength(1);
    expect(pod.spec.automountServiceAccountToken).toBe(false);
  });

  it("keeps the pod as StatefulSet kind's kind-0, with Docker's storage, /work and the registry on its disk (AFK-3833)", () => {
    const [svc, sts] = docs("pod.yaml");
    expect(sts.kind).toBe("StatefulSet");
    expect(sts.metadata.name).toBe("kind");
    expect(sts.spec.replicas).toBe(1);
    expect(sts.spec.template.metadata.labels).toEqual({ app: "kind" });
    expect(svc.spec.selector).toEqual({ app: "kind" });
    const [claim] = sts.spec.volumeClaimTemplates;
    // AKS's own Premium SSD class, whose disks sit in the cluster's node resource group and go with it.
    expect(claim.spec.storageClassName).toBe("managed-csi-premium");
    expect(claim.spec.resources.requests.storage).toBe("256Gi");
    const mounts = sts.spec.template.spec.containers.flatMap((c: { volumeMounts: { name: string; mountPath: string; subPath?: string }[] }) => c.volumeMounts.filter((m) => m.name === claim.metadata.name));
    expect(mounts.map((m: { mountPath: string }) => m.mountPath).sort()).toEqual(["/var/lib/docker", "/var/lib/registry", "/work"]);
    expect(sts.spec.template.spec.volumes.map((v: { name: string }) => v.name)).not.toContain("docker");
  });
});
