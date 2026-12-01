import { z } from "zod";
import { kubeAs } from "../delivery/exec";
import { arg, type AfkPlace, type AfkResult, type AfkRun, type AfkTool } from "./types";

/**
 * afk's tools on a `kubernetes` step (AFK-1001), reached as AFK-991's tools
 * are: the step's context and namespace, as the step's scoped kubeconfig.
 *
 * - **rollout-restart**: `kubectl rollout restart` of one of the workloads the
 *   declaration names, then its rollout status (one client's stg: api, web,
 *   CouchDB). Where it names one, a call may name none: the soak's restarts
 *   call it so (AFK-5517).
 * - **restore-drill**: a delivered environment's backup restored into a
 *   scratch namespace of the same cluster, by the product's own image and
 *   argv, so prd's data never leaves its cluster. afk empties the scratch
 *   namespace, copies in the Secrets the declaration names from the step's
 *   namespace (how the restore reaches the backup, never through a session),
 *   runs the argv as a Job, keeps its last lines (which print counts, not
 *   rows), and empties the namespace again whatever happened.
 * - **prune-buildkit**: BuildKit's cache pruned to a keep window, on a step
 *   afk reaches on its own access only (afk's hub, a fixture), since the
 *   cache is shared by every product it builds for.
 */

const WORKLOAD = /^(deployment|statefulset|daemonset)\/[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;
const NAMESPACE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const SECRET = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;

type Kube = Parameters<Parameters<typeof kubeAs>[1]>[0];

const reach = (place: AfkPlace) => ({ context: place.context!, credential: place.credential });

interface RestartConfig {
  workloads: string[];
  timeoutSeconds: number;
}

export const rolloutRestart: AfkTool<RestartConfig> = {
  name: "rollout-restart",
  summary: "Restarts one of the named workloads at the step (kubectl rollout restart) and waits for its rollout.",
  config: z.object({
    workloads: z.array(z.string().regex(WORKLOAD, "deployment/<name>, statefulset/<name> or daemonset/<name>")).min(1).max(20).describe("The workloads a call may restart"),
    timeoutSeconds: z.number().int().min(10).max(1800).default(300).describe("How long the rollout may take"),
  }),
  needs: "kubernetes",
  credential: "scoped",
  helm: true,
  // One workload is the call's own when it names none (AFK-5517): how the soak calls it, with no arguments.
  args: (c) => {
    const one = c.workloads?.length === 1 ? c.workloads[0] : null;
    return { workload: arg("enum", one ? `The workload to restart; ${one} unless named` : "The workload to restart", { required: !one, values: c.workloads }) };
  },
  describe: (c) => [`restarts one of ${c.workloads.join(", ")}, waiting up to ${c.timeoutSeconds}s for its rollout`],
  async run(r: AfkRun<RestartConfig>): Promise<AfkResult> {
    const w = String(r.args.workload ?? r.config.workloads[0]);
    const ns = r.place.namespace!;
    return kubeAs(reach(r.place), async (k) => {
      const restart = await k(["-n", ns, "rollout", "restart", w]);
      if (!restart.ok) return { code: restart.code ?? 1, out: restart.out };
      const status = await k(["-n", ns, "rollout", "status", w, `--timeout=${r.config.timeoutSeconds}s`], undefined, (r.config.timeoutSeconds + 30) * 1000);
      return { code: status.ok ? 0 : (status.code ?? 1), out: `${restart.out}\n${status.out}`.trim() };
    });
  },
};

interface DrillConfig {
  namespace: string;
  image: string;
  command: string[];
  secrets: string[];
  timeoutMinutes: number;
}

const LABEL = "afk.dev/drill";

/** Everything afk put in the scratch namespace, gone. */
async function emptyScratch(k: Kube, ns: string): Promise<void> {
  await k(["-n", ns, "delete", "jobs,pods,secrets", "-l", `${LABEL}=true`, "--ignore-not-found", "--wait=true", "--timeout=120s"], undefined, 150_000);
}

export const restoreDrill: AfkTool<DrillConfig> = {
  name: "restore-drill",
  summary:
    "Restores the step's backup into a scratch namespace of the same cluster with the product's own image and argv, copying in the named Secrets from the step's namespace, and keeps the run's last lines (counts, never rows). The scratch namespace is emptied before and after.",
  config: z.object({
    namespace: z.string().regex(NAMESPACE).max(63).describe("The scratch namespace, made beforehand, in the step's cluster: never the step's own"),
    image: z.string().min(1).max(300).describe("The image that restores and reads back: the product's own, by digest where it can be"),
    command: z.array(z.string().min(1).max(1000)).min(1).max(50).describe("Its argv, no shell unless it names one: restore the backup, then print counts read back (never rows)"),
    secrets: z.array(z.string().regex(SECRET).max(253)).max(10).default([]).describe("Secrets in the step's namespace copied into the scratch namespace, mounted at /secrets/<name>: how the restore reaches the backup"),
    timeoutMinutes: z.number().int().min(1).max(60).default(30),
  }),
  needs: "kubernetes",
  credential: "scoped",
  args: () => ({}),
  check: (c, place) => (c.namespace === place.namespace ? "a restore drill's scratch namespace is never the step's own namespace" : null),
  describe: (c) => [
    `restores into ${c.namespace}, emptied before and after, by ${c.image} running \`${c.command.join(" ")}\``,
    c.secrets.length ? `copies ${c.secrets.join(", ")} in from the step's namespace, mounted at /secrets/<name>` : "copies no Secrets in",
    `stops after ${c.timeoutMinutes} minutes; keeps the last lines of its output`,
  ],
  async run(r: AfkRun<DrillConfig>): Promise<AfkResult> {
    const c = r.config;
    const src = r.place.namespace!;
    if (c.namespace === src) return { code: 1, out: "a restore drill's scratch namespace is never the step's own namespace" };
    return kubeAs(reach(r.place), async (k) => {
      const lines: string[] = [];
      try {
        await emptyScratch(k, c.namespace);
        for (const name of c.secrets) {
          const got = await k(["-n", src, "get", "secret", name, "-o", "json"]);
          if (!got.ok) return { code: 1, out: `the step's namespace ${src} has no Secret ${name} to copy: ${got.out.slice(-300)}` };
          const s = JSON.parse(got.stdout) as { type?: string; data?: Record<string, string> };
          const copy = { apiVersion: "v1", kind: "Secret", metadata: { name, namespace: c.namespace, labels: { [LABEL]: "true" } }, type: s.type ?? "Opaque", data: s.data ?? {} };
          const made = await k(["create", "-f", "-"], JSON.stringify(copy));
          if (!made.ok) return { code: 1, out: `copying ${name} into ${c.namespace} failed: ${made.out.slice(-300)}` };
        }
        const job = `drill-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}`;
        const manifest = {
          apiVersion: "batch/v1",
          kind: "Job",
          metadata: { name: job, namespace: c.namespace, labels: { [LABEL]: "true" } },
          spec: {
            backoffLimit: 0,
            activeDeadlineSeconds: c.timeoutMinutes * 60,
            template: {
              metadata: { labels: { [LABEL]: "true" } },
              spec: {
                restartPolicy: "Never",
                automountServiceAccountToken: false,
                containers: [
                  {
                    name: "drill",
                    image: c.image,
                    command: c.command,
                    env: [{ name: "DRILL_SOURCE_NAMESPACE", value: src }],
                    volumeMounts: c.secrets.map((s) => ({ name: `s-${s.replace(/\./g, "-")}`.slice(0, 63), mountPath: `/secrets/${s}`, readOnly: true })),
                  },
                ],
                volumes: c.secrets.map((s) => ({ name: `s-${s.replace(/\./g, "-")}`.slice(0, 63), secret: { secretName: s } })),
              },
            },
          },
        };
        const started = await k(["create", "-f", "-"], JSON.stringify(manifest));
        if (!started.ok) return { code: 1, out: `starting the drill's Job failed: ${started.out.slice(-500)}` };
        lines.push(`${job} in ${r.place.context}/${c.namespace}, restoring ${src}'s backup`);
        const until = Date.now() + (c.timeoutMinutes * 60 + 60) * 1000;
        let state = "";
        while (Date.now() < until) {
          state = (await k(["-n", c.namespace, "get", "job", job, "-o", "jsonpath={.status.succeeded}/{.status.failed}"])).stdout.trim();
          if (state.startsWith("1/") || state.endsWith("/1")) break;
          await new Promise((res) => setTimeout(res, 3000));
        }
        let logs = (await k(["-n", c.namespace, "logs", `job/${job}`, "--tail=50"])).stdout.trim();
        if (!logs) {
          // A container that never ran prints nothing: say why it didn't.
          const why = await k(["-n", c.namespace, "get", "pods", "-l", `job-name=${job}`, "-o", "jsonpath={range .items[*].status.containerStatuses[*]}{.state}{end}"]);
          logs = why.stdout.trim() ? `its container: ${why.stdout.trim().slice(0, 1000)}` : "";
        }
        const ok = state.startsWith("1/");
        lines.push(ok ? "restored and read back:" : state.endsWith("/1") ? "the drill failed:" : `the drill didn't finish within ${c.timeoutMinutes} minutes:`, logs || "(it printed nothing)");
        return { code: ok ? 0 : 1, out: lines.join("\n") };
      } finally {
        await emptyScratch(k, c.namespace);
      }
    });
  },
};

interface BuildkitConfig {
  workload: string;
  container: string | null;
  keepDuration: string;
}

export const pruneBuildkit: AfkTool<BuildkitConfig> = {
  name: "prune-buildkit",
  summary: "BuildKit's cache: what it holds (buildctl du), or with apply pruned to records used within the keep window. Only where afk reaches BuildKit on its own access, since the cache is every product's.",
  config: z.object({
    workload: z.string().regex(WORKLOAD).describe("BuildKit's workload: deployment/buildkitd"),
    container: z.string().min(1).max(63).nullable().default(null),
    keepDuration: z.string().regex(/^\d{1,4}h$/, "hours: 168h").default("168h").describe("Records used within this window are kept"),
  }),
  needs: "kubernetes",
  credential: "own",
  args: () => ({ apply: arg("boolean", "Prune, rather than say what the cache holds", { ask: true }) }),
  describe: (c) => [`in ${c.workload}${c.container ? `, container ${c.container}` : ""}: buildctl du, or with apply buildctl prune --keep-duration ${c.keepDuration}`],
  async run(r: AfkRun<BuildkitConfig>): Promise<AfkResult> {
    const c = r.config;
    const argv = r.args.apply === true ? ["buildctl", "prune", "--keep-duration", c.keepDuration] : ["buildctl", "du"];
    return kubeAs(reach(r.place), async (k) => {
      const x = await k(["exec", "-n", r.place.namespace!, c.workload, ...(c.container ? ["-c", c.container] : []), "--", ...argv], undefined, 30 * 60_000);
      // du lists every record; its totals are what matter.
      const out = r.args.apply === true ? x.out : x.out.split("\n").filter((l) => /^(Reclaimable|Shared|Private|Total)/.test(l)).join("\n") || x.out.split("\n").slice(-5).join("\n");
      return { code: x.ok ? 0 : (x.code ?? 1), out: `${argv.join(" ")}\n${out}` };
    });
  },
};
