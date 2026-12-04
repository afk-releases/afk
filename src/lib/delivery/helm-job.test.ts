import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { HelmTargetSpec } from "../domain/releases";

/**
 * A helm target that applies as a Job in its cluster (AFK-1932): the hub's
 * own `hub` delivery, which rolls the server running it. The Job is named
 * after its delivery, started once, waited for, and found again by the afk
 * that comes up after the roll. kubectl is a script playing the cluster.
 */
const sandbox = vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  const home = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-helm-job-"));
  process.env.AFK_HOME = home;
  // The stand-in kubectl answers at once, so a running Job is read every 20 ms rather than production's 5 s (AFK-3620).
  process.env.AFK_DELIVERY_JOB_POLL_MS = "20";
  return { home };
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/kill-switch")), ...(await import("../store/bound/products")) };
const { bareRepoPath, prepareBare } = await import("../git-remote");
const { contextFor, resumeInterruptedDeliveries } = await import("./deliver");
const { helmJob, helmTarget, jobCommand, jobName } = await import("./helm");
const { HELM_JOB_RESOURCES, PACK_BYTES } = await import("./delivery-job");
const { describeTarget, helmTargetSchema, targetProblem } = await import("./targets");
const { environmentKey } = await import("../gateway/environment-token");

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const JOB = { namespace: "afk-deliver-hub", serviceAccount: "afk-deliver-hub", like: "afk/afk-hub/afk" };

/**
 * kubectl as a cluster holding one Job's state in `state/job` (absent,
 * `running:<polls left>`, succeeded or failed) and the delivery its label
 * names, afk's Deployment, the ConfigMap packed for it, and a log of every
 * call.
 */
function fakeKubectl(state: string, job: string, delivery = "deadbeef-0000"): string {
  mkdirSync(state, { recursive: true });
  writeFileSync(path.join(state, "job"), job);
  writeFileSync(path.join(state, "delivery"), delivery);
  const bin = path.join(state, "kubectl");
  writeFileSync(
    bin,
    `#!/bin/sh
S="${state}"
echo "$*" >> "$S/calls"
while [ "$1" = --context ] || [ "$1" = --kubeconfig ]; do shift 2; done
if [ "$1" = -n ]; then shift 2; fi
case "$1 $2" in
  "create -f") in=$(cat)
    case "$in" in *'"kind":"ConfigMap"'*) printf '%s' "$in" >> "$S/configmaps"; exit 0 ;; esac
    printf '%s' "$in" > "$S/created"; echo "running:0" > "$S/job"; printf 'uid-1'; exit 0 ;;
  "get configmap") [ -f "$S/configmaps" ]; exit ;;
  "patch configmap") echo "$*" >> "$S/patched"; exit 0 ;;
  "get deployment") echo '{"spec":{"template":{"spec":{"nodeSelector":{"kubernetes.azure.com/agentpool":"system"},"containers":[{"name":"afk","image":"zot.example/afk/hub@sha256:abc"}]}}}}'; exit 0 ;;
  "get job") j=$(cat "$S/job"); d=$(cat "$S/delivery")
    case "$j" in
      absent) echo 'Error from server (NotFound): jobs.batch "x" not found' >&2; exit 1 ;;
      succeeded) echo "1///$d" ;;
      failed) echo "/1//$d" ;;
      running:0) echo "///$d"; echo succeeded > "$S/job" ;;
      running:*) echo "///$d"; echo "running:$(( \${j#running:} - 1 ))" > "$S/job" ;;
    esac; exit 0 ;;
  "logs job/"*) echo "✓ afk-hub"; exit 0 ;;
esac
exit 0
`,
    { mode: 0o755 },
  );
  return bin;
}

/** A product whose afk-deploy repo is on afk's remote, with a `hub` target applied by Job. */
async function world(job: HelmTargetSpec["job"] = JOB, install = "#!/bin/sh\n# Its diff renders nothing: the cluster already runs it.\n[ \"$AFK_DELIVERY_MODE\" = diff ] || echo installed\n", files: Record<string, string | Buffer> = {}) {
  const p = await db.createProduct(`hub ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "afk-deploy");
  mkdirSync(path.join(repo.localPath, "hub"), { recursive: true });
  git(repo.localPath, "init", "-q", "-b", "main");
  writeFileSync(path.join(repo.localPath, "hub/hub.env"), "AFK_KUBE_CONTEXT=afk-devsquad\n");
  for (const [file, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(repo.localPath, file)), { recursive: true });
    writeFileSync(path.join(repo.localPath, file), body);
  }
  writeFileSync(path.join(repo.localPath, "install.sh"), install, { mode: 0o755 });
  git(repo.localPath, "add", ".");
  git(repo.localPath, "-c", "user.email=s@afk.invalid", "-c", "user.name=session", "commit", "-qm", "hub");
  const sha = git(repo.localPath, "rev-parse", "HEAD");
  const product = (await db.getProduct(p.id))!;
  await prepareBare(bareRepoPath(product.slug, "afk-deploy"), repo.localPath);
  const credential = path.join(sandbox.home, `kubeconfig-${product.slug}.json`);
  writeFileSync(credential, JSON.stringify({ kubeconfig: "apiVersion: v1\nkind: Config\n" }));
  const spec: HelmTargetSpec = { kind: "helm", repo: "afk-deploy", script: "install.sh hub", context: "afk-devsquad", credential, health: null, job };
  const target = await db.putDeliveryTarget(product.id, "hub", spec);
  return { product, target, sha };
}

/** A product whose afk-deploy runs afk's deploy/hub/install.sh by Job at the commit afk.commit pins, afk's list naming what that Job carries where `list` is given (AFK-11016). */
async function sourcedWorld(list?: Record<string, string[]>) {
  const p = await db.createProduct(`hub ${Math.random().toString(36).slice(2)}`);
  const commitIn = (dir: string, files: Record<string, string>) => {
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q", "-b", "main");
    for (const [file, body] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), body, { mode: 0o755 });
    }
    git(dir, "add", ".");
    git(dir, "-c", "user.email=s@afk.invalid", "-c", "user.name=session", "commit", "-qm", "c");
    return git(dir, "rev-parse", "HEAD");
  };
  const afk = await db.createProductRepo(p.id, "afk");
  const pinned = commitIn(afk.localPath, {
    "deploy/hub/install.sh": "#!/bin/sh\n[ \"$AFK_DELIVERY_MODE\" = diff ] || echo installed\n",
    "deploy/delivery.sh": "\n",
    "deploy/local/up.sh": "# what no Job reads\n",
    ...(list ? { "src/lib/delivery/job-sources.json": JSON.stringify(list) } : {}),
  });
  const deploy = await db.createProductRepo(p.id, "afk-deploy");
  const sha = commitIn(deploy.localPath, { "afk.commit": `${pinned}\n`, "hub/hub.env": "AFK_KUBE_CONTEXT=afk-devsquad\n" });
  const product = (await db.getProduct(p.id))!;
  await prepareBare(bareRepoPath(product.slug, "afk"), afk.localPath);
  await prepareBare(bareRepoPath(product.slug, "afk-deploy"), deploy.localPath);
  const credential = path.join(sandbox.home, `kubeconfig-${product.slug}.json`);
  writeFileSync(credential, JSON.stringify({ kubeconfig: "apiVersion: v1\nkind: Config\n" }));
  const spec: HelmTargetSpec = { kind: "helm", repo: "afk-deploy", script: "deploy/hub/install.sh hub", context: "afk-devsquad", credential, health: null, job: JOB, source: { repo: "afk", pin: "afk.commit" } };
  const target = await db.putDeliveryTarget(product.id, "hub", spec);
  return { product, target, sha, pinned };
}

const item = { adapter: "workload" as const, what: "Deployment/afk-hub", where: "afk", from: "running", to: "changed" };

describe("a helm target applied by a Job (AFK-1932)", () => {
  it("is declared with its deliverer's kubeconfig, and the card says where it runs", () => {
    const spec = helmTargetSchema.parse({ kind: "helm", repo: "afk-deploy", script: "deploy/hub/install.sh hub", context: "afk-devsquad", credential: "openbao:delivery/x/clients/c/hub", health: null, job: JOB });
    expect(spec.job).toEqual(JOB);
    expect(helmTargetSchema.safeParse({ ...spec, job: { ...JOB, like: "afk/afk-hub" } }).success).toBe(false);
    expect(targetProblem({ name: "afk", repos: [{ name: "afk-deploy" }] } as never, "hub", { ...spec, credential: null })).toMatch(/names the deliverer's kubeconfig/);
    expect(targetProblem({ name: "afk", repos: [{ name: "afk-deploy" }] } as never, "hub", spec)).toBeNull();
    expect(describeTarget("hub", spec).join("\n")).toContain("installs as a Job in afk-devsquad/afk-deliver-hub, as afk-deliver-hub, on the image afk/afk-hub/afk runs");
  });

  it("runs the script in the delivered repo, the source's copy where there is one, with a kubeconfig on the cluster's own API", () => {
    const sourced = jobCommand("deploy/hub/install.sh hub", "afk-devsquad", true);
    expect(sourced).toContain("tar -xzf /pack/source.tgz -C /work/source");
    expect(sourced).toContain("server: https://kubernetes.default.svc");
    expect(sourced).toContain("tokenFile: /var/run/secrets/kubernetes.io/serviceaccount/token");
    expect(sourced).toContain("- name: 'afk-devsquad'");
    expect(sourced.split("\n").at(-1)).toBe("exec '/work/source/deploy/hub/install.sh' 'hub'");
    const own = jobCommand("install.sh hub", "it's", false);
    expect(own).not.toContain("source.tgz");
    expect(own).toContain("current-context: 'it'\\''s'");
    expect(own.split("\n").at(-1)).toBe("exec '/work/repo/install.sh' 'hub'");
  });

  it("is a Job of the deliverer's, on afk's image and node, held to the restricted profile", () => {
    const job = helmJob({ name: jobName("0123456789ab"), job: JOB, like: { image: "zot/afk/hub@sha256:abc", nodeSelector: { pool: "system" } }, command: "true", target: "hub", version: "f".repeat(40), deliveryId: "0123456789ab" }) as {
      metadata: { name: string; namespace: string };
      spec: { backoffLimit: number; ttlSecondsAfterFinished: number; template: { spec: Record<string, unknown> & { containers: { image: string; env: { name: string; value: string }[]; securityContext: unknown }[] } } };
    };
    expect(job.metadata).toMatchObject({ name: "afk-deliver-01234567", namespace: "afk-deliver-hub" });
    expect(job.spec.backoffLimit).toBe(0);
    // Kept an hour once it ends, not a day: it sits on the hub's system node (AFK-8325).
    expect(job.spec.ttlSecondsAfterFinished).toBe(3600);
    const pod = job.spec.template.spec;
    expect(pod).toMatchObject({ serviceAccountName: "afk-deliver-hub", nodeSelector: { pool: "system" }, securityContext: { runAsNonRoot: true, seccompProfile: { type: "RuntimeDefault" } } });
    expect(pod.containers[0].image).toBe("zot/afk/hub@sha256:abc");
    // Sized from the helm Jobs' own peaks, not a Terraform executor's (AFK-9922).
    expect((pod.containers[0] as unknown as { resources: unknown }).resources).toEqual(HELM_JOB_RESOURCES);
    // Beside Zot where it can be (AFK-8329, kept beside AFK-8361's gate), in the namespace `like` names,
    // and never held off a node by it, since Zot may run on a pool `like`'s placement doesn't reach (AFK-13018).
    expect(pod.affinity).toEqual({
      podAffinity: {
        preferredDuringSchedulingIgnoredDuringExecution: [
          { weight: 100, podAffinityTerm: { labelSelector: { matchLabels: { app: "zot" } }, namespaces: ["afk"], topologyKey: "kubernetes.io/hostname" } },
        ],
      },
    });
    const elsewhere = helmJob({ name: "j", job: { ...JOB, like: "hub-ns/afk-hub/afk" }, like: { image: "x" }, command: "true", target: "hub", version: "f".repeat(40), deliveryId: "d" }) as { spec: { template: { spec: { affinity: { podAffinity: { preferredDuringSchedulingIgnoredDuringExecution: { podAffinityTerm: { namespaces: string[] } }[] } } } } } };
    expect(elsewhere.spec.template.spec.affinity.podAffinity.preferredDuringSchedulingIgnoredDuringExecution[0].podAffinityTerm.namespaces).toEqual(["hub-ns"]);
    expect(pod.containers[0].securityContext).toEqual({ allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ["ALL"] } });
    expect(Object.fromEntries(pod.containers[0].env.map((e) => [e.name, e.value]))).toMatchObject({ AFK_DELIVERY_MODE: "apply", AFK_DELIVERY_ID: `hub@${"f".repeat(12)}` });
  });

  it("starts the delivery's Job once, packed with the version, and waits for it", async () => {
    const w = await world();
    const state = path.join(sandbox.home, `kube-${w.product.slug}`);
    vi.stubEnv("AFK_KUBECTL", fakeKubectl(state, "absent"));
    try {
      const log: string[] = [];
      const ctx = await contextFor(w.product, w.target, w.sha, log, "deadbeef-0000");
      await helmTarget.execute(ctx, { items: [item], pins: {} });
      const created = JSON.parse(readFileSync(path.join(state, "created"), "utf8"));
      expect(created.metadata).toMatchObject({ name: "afk-deliver-deadbeef", namespace: "afk-deliver-hub" });
      expect(created.spec.template.spec.containers[0].image).toBe("zot.example/afk/hub@sha256:abc");
      // This hub's public key, which a staging hub's install reads for its driver (AFK-6584).
      expect(created.spec.template.spec.containers[0].env).toContainEqual({ name: "AFK_HUB_ENVIRONMENT_KEY", value: environmentKey() });
      const cm = JSON.parse(readFileSync(path.join(state, "configmaps"), "utf8"));
      const files = execFileSync("tar", ["-tzf", "-"], { cwd: tmpdir(), input: Buffer.from(cm.binaryData["repo.tgz"], "base64") }).toString();
      expect(files).toContain("hub/hub.env");
      expect(readFileSync(path.join(state, "patched"), "utf8")).toContain('"uid":"uid-1"');
      expect(log.join("\n")).toContain("job afk-deliver-hub/afk-deliver-deadbeef: install.sh hub at");
      expect(log.join("\n")).toContain("✓ afk-hub");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("packs the delivered repo without its docs/store export, however large, and with no export-ignore of its own (AFK-4601)", async () => {
    const w = await world(JOB, undefined, { "docs/store/big.md": randomBytes(PACK_BYTES + 200 * 1024), "docs/notes.md": "kept\n" });
    const state = path.join(sandbox.home, `kube-${w.product.slug}`);
    vi.stubEnv("AFK_KUBECTL", fakeKubectl(state, "absent"));
    try {
      const ctx = await contextFor(w.product, w.target, w.sha, [], "deadbeef-0000");
      await helmTarget.execute(ctx, { items: [item], pins: {} });
      const cm = JSON.parse(readFileSync(path.join(state, "configmaps"), "utf8"));
      const files = execFileSync("tar", ["-tzf", "-"], { cwd: tmpdir(), input: Buffer.from(cm.binaryData["repo.tgz"], "base64") }).toString();
      expect(files).toContain("hub/hub.env");
      expect(files).toContain("docs/notes.md");
      expect(files).not.toContain("docs/store");
      expect(Buffer.byteLength(cm.binaryData["repo.tgz"], "base64")).toBeLessThan(PACK_BYTES);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("packs as source.tgz only what afk's list at the pin names for the script, and logs its paths and bytes (AFK-11016)", async () => {
    const w = await sourcedWorld({ "deploy/hub/install.sh": ["deploy/delivery.sh", "deploy/hub"] });
    const state = path.join(sandbox.home, `kube-${w.product.slug}`);
    vi.stubEnv("AFK_KUBECTL", fakeKubectl(state, "absent"));
    try {
      const log: string[] = [];
      await helmTarget.execute(await contextFor(w.product, w.target, w.sha, log, "deadbeef-0000"), { items: [item], pins: {} });
      const cm = JSON.parse(readFileSync(path.join(state, "configmaps"), "utf8"));
      const files = execFileSync("tar", ["-tzf", "-"], { cwd: tmpdir(), input: Buffer.from(cm.binaryData["source.tgz"], "base64") }).toString().split("\n").filter(Boolean);
      expect(files).toEqual(["deploy/", "deploy/delivery.sh", "deploy/hub/", "deploy/hub/install.sh"]);
      const bytes = Buffer.byteLength(cm.binaryData["source.tgz"], "base64");
      expect(log).toContain(`source.tgz: deploy/delivery.sh, deploy/hub of afk at ${w.pinned.slice(0, 12)}, ${bytes} bytes`);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("packs the script's top directory at a pin with no list, as before it, and says so (AFK-11016)", async () => {
    const w = await sourcedWorld();
    const state = path.join(sandbox.home, `kube-${w.product.slug}`);
    vi.stubEnv("AFK_KUBECTL", fakeKubectl(state, "absent"));
    try {
      const log: string[] = [];
      await helmTarget.execute(await contextFor(w.product, w.target, w.sha, log, "deadbeef-0000"), { items: [item], pins: {} });
      const cm = JSON.parse(readFileSync(path.join(state, "configmaps"), "utf8"));
      const files = execFileSync("tar", ["-tzf", "-"], { cwd: tmpdir(), input: Buffer.from(cm.binaryData["source.tgz"], "base64") }).toString();
      expect(files).toContain("deploy/local/up.sh");
      expect(log.join("\n")).toContain(`source.tgz: deploy of afk at ${w.pinned.slice(0, 12)}, its top directory, since that commit lists no paths for its Jobs`);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("refuses the press, packing nothing and starting no Job, where the list at the pin names nothing for the script (AFK-11016)", async () => {
    const w = await sourcedWorld({ "deploy/cluster-base/install.sh": ["deploy/delivery.sh"] });
    const state = path.join(sandbox.home, `kube-${w.product.slug}`);
    vi.stubEnv("AFK_KUBECTL", fakeKubectl(state, "absent"));
    try {
      await expect(helmTarget.execute(await contextFor(w.product, w.target, w.sha, [], "deadbeef-0000"), { items: [item], pins: {} })).rejects.toThrow(
        `src/lib/delivery/job-sources.json at ${w.pinned.slice(0, 12)} names nothing for deploy/hub/install.sh`,
      );
      expect(existsSync(path.join(state, "configmaps"))).toBe(false);
      expect(existsSync(path.join(state, "created"))).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("finds the Job a previous lifetime started, waits for it and never starts another", async () => {
    const w = await world();
    const state = path.join(sandbox.home, `kube-${w.product.slug}`);
    vi.stubEnv("AFK_KUBECTL", fakeKubectl(state, "running:1"));
    try {
      const log: string[] = [];
      const ctx = await contextFor(w.product, w.target, w.sha, log, "deadbeef-0000");
      await helmTarget.settle!(ctx);
      expect(log.join("\n")).toMatch(/still applying: waiting for it/);
      expect(readFileSync(path.join(state, "job"), "utf8").trim()).toBe("succeeded");
      await helmTarget.execute(ctx, { items: [item], pins: {} });
      expect(log.join("\n")).toMatch(/was started before afk restarted: waiting for it/);
      expect(readFileSync(path.join(state, "calls"), "utf8")).not.toMatch(/create -f/);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 20_000);

  it("fails the delivery where its Job failed, with the Job's log, rather than running it again", async () => {
    const w = await world();
    const state = path.join(sandbox.home, `kube-${w.product.slug}`);
    vi.stubEnv("AFK_KUBECTL", fakeKubectl(state, "failed"));
    try {
      const ctx = await contextFor(w.product, w.target, w.sha, [], "deadbeef-0000");
      await expect(helmTarget.execute(ctx, { items: [item], pins: {} })).rejects.toMatchObject({ message: "job afk-deliver-hub/afk-deliver-deadbeef failed", output: expect.stringContaining("✓ afk-hub") });
      expect(readFileSync(path.join(state, "calls"), "utf8")).not.toMatch(/create -f/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("resumes a delivery afk restarted during its Job on the resume phase, with the kill switch read first (AFK-2553)", async () => {
    const w = await world();
    const d = await db.recordEvaluation({ productId: w.product.id, target: "hub", version: w.sha, changes: [item], changeText: "", pins: {}, sessionId: "sess-do", job: "do" });
    await db.updateDelivery(d.id, { state: "running", what: "the hub", judgement: "accepted", confirmedAt: new Date().toISOString() });
    const state = path.join(sandbox.home, `kube-${w.product.slug}`);
    vi.stubEnv("AFK_KUBECTL", fakeKubectl(state, "running:1", d.id));
    const policy = {
      opsPolicyFor: async () => ({ id: "policy", acceptedAt: "2026-10-12T00:00:00.000Z" }) as never,
      getDoc: async () => ({ content: "# Ops policy\n\n```ops-schedule\ndeliver: hub by do\n```\n" }) as never,
    };
    try {
      // The switch is engaged as afk comes up: the session's delivery is interrupted, and its Job left alone.
      await db.recordKillSwitchAct({ act: "engage", person: null, personName: "Ada Okafor", why: "a leaked key" });
      try {
        await (await resumeInterruptedDeliveries(policy)).settled;
      } finally {
        await db.recordKillSwitchAct({ act: "release", person: null, personName: "Ada Okafor", why: "test over" });
      }
      expect(await db.getDelivery(d.id)).toMatchObject({ state: "interrupted", output: expect.stringMatching(/Resuming a session's delivery is refused while the kill switch is engaged/) });
      expect(() => readFileSync(path.join(state, "calls"))).toThrow();

      // Released, the next afk waits for the Job, reads the target, and finds the Job rather than starting another.
      await db.updateDelivery(d.id, { state: "running", output: "" });
      await (await resumeInterruptedDeliveries(policy)).settled;
      const done = (await db.getDelivery(d.id))!;
      expect(done).toMatchObject({ state: "delivered", judgement: "accepted; resumed after afk restarted during it" });
      expect(done.output).toMatch(/job afk-deliver-hub\/afk-deliver-[0-9a-f]{8} is still applying: waiting for it/);
      expect(done.output).toMatch(/was started before afk restarted: waiting for it/);
      expect(done.output).toContain("✓ afk-hub");
      expect(readFileSync(path.join(state, "calls"), "utf8")).not.toMatch(/create -f/);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 20_000);

  it("settles nothing for a target applied in afk's own process", async () => {
    const w = await world(null);
    const state = path.join(sandbox.home, `kube-${w.product.slug}`);
    vi.stubEnv("AFK_KUBECTL", fakeKubectl(state, "running:1"));
    try {
      await helmTarget.settle!(await contextFor(w.product, w.target, w.sha, [], "deadbeef-0000"));
      expect(() => readFileSync(path.join(state, "calls"))).toThrow();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

/**
 * A script with a check mode (AFK-2495), as a cell's fence has: its diff
 * renders nothing but says `### afk-check`, so verify runs it again in check
 * mode, which here holds or lets a route through.
 */
const checked = (held: boolean) => `#!/bin/sh
case "$AFK_DELIVERY_MODE" in
  diff) echo '### afk-check' ;;
  check) echo "✓ the agent's port 8083: connected"
         ${held ? "exit 0" : 'echo "✗ instance metadata (169.254.169.254:80): connected [connected]"; exit 1'} ;;
esac
`;

describe("a helm target whose script has a check (AFK-2495)", () => {
  it("runs the check at verify once nothing is left to change, and logs what it proved", async () => {
    const w = await world(undefined, checked(true));
    const state = path.join(sandbox.home, `kube-${w.product.slug}`);
    vi.stubEnv("AFK_KUBECTL", fakeKubectl(state, "absent"));
    try {
      const log: string[] = [];
      await helmTarget.verify(await contextFor(w.product, w.target, w.sha, log, "deadbeef-0000"), { items: [], pins: {} });
      expect(log.join("\n")).toContain("nothing left to change");
      expect(log.join("\n")).toContain("install.sh hub (check):\n✓ the agent's port 8083: connected");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("fails verify where the check fails, with the route it names", async () => {
    const w = await world(undefined, checked(false));
    const state = path.join(sandbox.home, `kube-${w.product.slug}`);
    vi.stubEnv("AFK_KUBECTL", fakeKubectl(state, "absent"));
    try {
      const err = await helmTarget.verify(await contextFor(w.product, w.target, w.sha, [], "deadbeef-0000"), { items: [], pins: {} }).then(
        () => null,
        (e: Error & { output?: string }) => e,
      );
      expect(err?.message).toBe("install.sh hub (check) exited 1");
      expect(err?.output).toContain("✗ instance metadata (169.254.169.254:80): connected");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("never runs a check mode where the diff doesn't say it has one", async () => {
    const w = await world(undefined, "#!/bin/sh\n[ \"$AFK_DELIVERY_MODE\" = check ] && { echo ran; exit 1; }\nexit 0\n");
    const state = path.join(sandbox.home, `kube-${w.product.slug}`);
    vi.stubEnv("AFK_KUBECTL", fakeKubectl(state, "absent"));
    try {
      const log: string[] = [];
      await helmTarget.verify(await contextFor(w.product, w.target, w.sha, log, "deadbeef-0000"), { items: [], pins: {} });
      expect(log.join("\n")).not.toContain("(check)");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
