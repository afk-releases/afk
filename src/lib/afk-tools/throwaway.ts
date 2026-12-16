import { createHash, type KeyObject } from "node:crypto";
import { writeFileSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { ClockSpec } from "../clock";
import { getDeliveryTarget } from "../store/bound/deliveries";
import { getTodo, listProducts } from "../store/bound/products";
import { getSession } from "../store/bound/sessions";
import { finishToolCall, getToolCall, listDeclaredTools, listToolCalls, recordToolCall } from "../store/bound/tools";
import type { AfkToolSpec } from "../domain/declared-tools";
import type { Product } from "../domain/products";
import type { DeliveryTarget, TerraformJobTargetSpec } from "../domain/releases";
import { archive, jobEnded, type Kube, pack } from "../delivery/delivery-job";
import { kubeAs, run, tool } from "../delivery/exec";
import { PINNED_LIST } from "../delivery/targets";
import { type ListedProvider, mirrorFor, throwawayRefusals, type TreeFile } from "../delivery/throwaway-checks";
import {
  kubeconfigFor,
  listedProviders,
  logLines,
  type SandboxGroup,
  sealKey,
  sweepVerdicts,
  THROWAWAY_DEADLINE_S,
  throwawayEntrypoint,
  throwawayJob,
  type ThrowawayMode,
  type ThrowawayRun,
  TREE_MODES,
  unseal,
} from "../delivery/throwaway-job";
import { egressListLineIn, judgeEgressList } from "../egress-list-reading";
import { bareRepoPath } from "../git-remote";
import { sessionsInCells } from "../guardrails/approval";
import { sessionPushScope } from "../push-scope";
import { POD_CA } from "../cells/pod-boot";
import { closeThrowawayRoutes, closeUnlistedThrowawayRoutes, openThrowawayRoutes, type ThrowawayHost } from "../gateway/throwaway-routes";
import { putSessionFile, sessionFilesDir, withdrawSessionFile } from "../session-files";
import { sessionScratchDir } from "../session-scratch";
import { ensureThrowawaySweepSource } from "../throwaway-sweep-alert";
import { isOkSweepOn, sweepAt, SWEPT_WITHIN_MS } from "./throwaway-swept";
import { arg, type AfkPlace, type AfkResult, type AfkRun, type AfkTool } from "./types";
import { log } from "../log";
import { MAIN_UNREAD, MAIN_WORD, mainRefOf } from "../main-ref";
export { SWEPT_WITHIN_MS } from "./throwaway-swept";

/**
 * terraform-throwaway (AFK-3162): plans, applies and destroys a throwaway in
 * an installation's sandbox subscription, as its sandbox runner, from a Do's
 * branch. The Ops policy's *Where afk works* and the Security standard's
 * *Throwaway clouds* are what it holds:
 *
 * - **A throwaway** is one resource group, `<prefix><ref>-<name>`, made by
 *   the executor and tagged with its todo and the time it must be gone by:
 *   `lifeHours` from its first apply, never extended. A root's Terraform
 *   fills it, with its state at `<group>.tfstate` in the sandbox's container.
 * - **The roots** are afk-deploy's: `roots` names a directory for a name
 *   (hub-infra is `terraform`, the real root, which takes `var.throwaway`),
 *   and any other name is `throwaway/<name>`. The commit is on main or the
 *   calling Do's own `s/<ref>/` branches, and so is afk's where the root's
 *   modules come from it.
 * - **Before its Job starts** afk refuses what `throwaway-checks.ts` refuses,
 *   and an apply until the sweep has run within the last two hours.
 * - **In its Job** (`throwaway-job.ts`, deploy/terraform/job/throwaway.sh):
 *   the spend stop before an apply, Terraform and providers from the mirror
 *   alone, a plan refused where it touches Microsoft.Consumption or makes a
 *   resource group, and a kubeconfig per cluster for the Do.
 * - **The Do's kubeconfig** is a mode-600 file, in its scratch directory on
 *   afk's own machine, and in a cell its session's file in its pod
 *   (`session-files.ts`, AFK-3581). The record and the reply carry only its
 *   path, and a destroy removes it.
 * - **Destroy** deletes the group through ARM, any node group AKS left, and
 *   its state, and is never refused. So does the sweep (below).
 */

const NAME = /^[a-z0-9]{1,8}$/;
const ROOT = /^[a-z0-9][-a-z0-9]{0,40}$/;

export const throwawayConfig = z
  .object({
    /** The runner's namespace and service account on the step's cluster (the bootstrap federates the runner to them). */
    namespace: z.string().regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/),
    serviceAccount: z.string().regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/),
    subscription: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "is not a subscription id"),
    location: z.string().regex(/^[a-z0-9]+$/),
    stateAccount: z.string().regex(/^[a-z0-9]{3,24}$/),
    stateContainer: z.string().regex(/^[a-z0-9-]{3,63}$/),
    /** Groups the sweep never deletes: the bootstrap's. */
    keep: z.array(z.string().min(1)).min(1),
    prefix: z.string().regex(/^[a-z0-9-]+-$/).default("afk-tw-"),
    lifeHours: z.number().positive().max(24).default(24),
    /** The month's spend at which an apply is refused, in `currency`. */
    ceiling: z.number().positive(),
    currency: z.string().regex(/^[A-Z]{3}$/),
    /** The sandbox's proxy as host:port, and its mirror's base URL, each by IP (the pod has no cluster DNS). */
    proxy: z.string().regex(/^\d{1,3}(\.\d{1,3}){3}:\d+$/),
    mirror: z.string().regex(/^http:\/\/\d{1,3}(\.\d{1,3}){3}:\d+$/),
    /** A root's directory in the step's repo, by name; any other name is throwaway/<name>. */
    roots: z.record(z.string().regex(ROOT), z.string().regex(/^[a-z0-9][-a-z0-9/]*$/)).default({}),
    /** What every root gets in var.throwaway beside its group: the sandbox's own ids (the clusters' identity, the disk encryption set). */
    vars: z.record(z.string().regex(/^[a-z_]+$/), z.string()).default({}),
    /**
     * The slots of the sandbox's network (AFK-4510), by name: each a node
     * subnet and an API server subnet a bootstrap made, whose only way out is
     * its egress appliance. A new throwaway gets a free one in var.throwaway
     * (`slot`, `node_subnet_id`, `api_subnet_id`), held by its group's tag.
     */
    slots: z
      .record(z.string().regex(/^[a-z0-9]{1,8}$/), z.object({ nodes: z.string().startsWith("/subscriptions/"), api: z.string().startsWith("/subscriptions/") }).strict())
      .default({}),
  })
  .strict();

export type ThrowawayConfig = z.infer<typeof throwawayConfig>;

type Spec = TerraformJobTargetSpec;

/** The step's target, as the tool reaches it: its cluster as the step's credential, in the runner's namespace. */
function reachOf(target: DeliveryTarget | null, place: AfkPlace): { spec: Spec; context: string; credential: string | null } {
  if (!target || target.spec.kind !== "terraform-job") throw new Error("terraform-throwaway runs on a terraform-job step");
  return { spec: target.spec, context: place.context ?? target.spec.context, credential: place.credential };
}

const stamp = () => new Date().toISOString().replace(/\D/g, "").slice(0, 14);

/** The commit a version names, where it is on main or one of the caller's own branches; else why not. */
export async function ownCommit(bare: string, version: string, ref: string | null): Promise<{ commit: string } | { refused: string }> {
  const main = await mainRefOf(bare);
  if (!main) return { refused: MAIN_UNREAD };
  const named = version === MAIN_WORD ? main : /^[0-9a-f]{7,40}$/.test(version) ? version : `refs/heads/${version}`;
  const r = await run(tool("git"), ["rev-parse", "--verify", `${named}^{commit}`], { cwd: bare });
  if (!r.ok) return { refused: `${version} names no commit there` };
  const commit = r.stdout.trim();
  const holders = await run(tool("git"), ["for-each-ref", "--contains", commit, "--format=%(refname)", main, ...(ref ? [`refs/heads/s/${ref}/`] : [])], { cwd: bare });
  if (!holders.ok || !holders.stdout.trim()) return { refused: `${commit.slice(0, 12)} is on neither main nor ${ref ? `one of ${ref}'s own branches (s/${ref}/…)` : "a branch of the caller's"}` };
  return { commit };
}

/** The .tf, .tf.json and lock files of `paths` at a commit, under `prefix`: what the refusals read. */
async function treeFiles(bare: string, commit: string, paths: string[], prefix = ""): Promise<TreeFile[]> {
  // With modes: a symlink (120000) or a submodule (160000) is listed whatever its name, for the refusals to see.
  const ls = await run(tool("git"), ["ls-tree", "-r", commit, "--", ...paths], { cwd: bare });
  if (!ls.ok) throw new Error(`listing ${paths.join(", ")} at ${commit.slice(0, 12)} failed: ${ls.out.slice(-300)}`);
  const files: TreeFile[] = [];
  for (const line of ls.stdout.split("\n").filter(Boolean)) {
    const tab = line.indexOf("\t");
    const [mode] = line.slice(0, tab).split(" ");
    const p = line.slice(tab + 1);
    if (mode !== "100644" && mode !== "100755") {
      files.push({ path: `${prefix}${p}`, text: "", mode });
      continue;
    }
    if (!/\.tf$|\.tf\.json$|\.terraform\.lock\.hcl$/.test(p)) continue;
    const show = await run(tool("git"), ["show", `${commit}:${p}`], { cwd: bare });
    if (!show.ok) throw new Error(`reading ${p} at ${commit.slice(0, 12)} failed`);
    files.push({ path: `${prefix}${p}`, text: show.stdout });
  }
  return files;
}

/** Who called, by the call's record: the Do's session and its todo's ref. */
async function callerOf(callId: string | undefined): Promise<{ sessionId: string; ref: string } | null> {
  if (!callId) return null;
  const call = await getToolCall(callId);
  if (!call?.sessionId) return null;
  const session = await getSession(call.sessionId);
  if (!session) return null;
  const scope = await sessionPushScope(session, (id) => getTodo(id));
  return scope && session.altitude === "todo" ? { sessionId: session.id, ref: scope.ref } : null;
}

/** The group a todo's throwaway of this name is. */
export const groupOf = (config: ThrowawayConfig, ref: string, name: string) => `${config.prefix}${ref.toLowerCase()}-${name}`;

/** Start one Job of the executor and hand back its log; throws with the log's tail where it failed. */
export async function runJob(k: Kube, config: ThrowawayConfig, run: Omit<ThrowawayRun, "job" | "namespace" | "serviceAccount" | "src" | "subscription" | "stateAccount" | "stateContainer" | "proxy" | "mirror">, packed?: { name: string; tgz: Buffer[] }): Promise<string> {
  // The tree decides the pool (throwawayJob), so a run carries one exactly where its mode takes the Terraform pool.
  if (!!packed !== TREE_MODES.includes(run.mode)) throw new Error(`a ${run.mode} run ${packed ? "carries no tree" : "needs its tree"}`);
  const exe = throwawayEntrypoint();
  // Named for what it holds, so a root at the same commits is packed once.
  const src = packed ? `tw-src-${packed.name}-${exe.hash}` : `tw-exe-${exe.hash}`;
  await pack(k, config.namespace, src, `packing ${run.mode}'s executor`, async () => ({
    labels: { "afk.dev/executor": exe.hash },
    data: { "throwaway.sh": exe.script, "token-server.py": exe.tokenServer, "expected-changes.sh": exe.check },
    binaryData: Object.fromEntries((packed?.tgz ?? []).map((b, i) => [`tree${i}.tgz`, b.toString("base64")])),
  }));
  const job = `tw-${run.mode}-${(run.group ?? "sandbox").slice(0, 32).replace(/-+$/, "")}-${stamp()}`;
  const manifest = throwawayJob({
    ...run,
    job,
    namespace: config.namespace,
    serviceAccount: config.serviceAccount,
    src,
    subscription: config.subscription,
    stateAccount: config.stateAccount,
    stateContainer: config.stateContainer,
    proxy: config.proxy,
    mirror: config.mirror,
  });
  const started = await k(["create", "-f", "-"], JSON.stringify(manifest));
  if (!started.ok) throw new Error(`starting ${job} failed: ${started.out.slice(-600)}`);
  // The Job's peak, as its record keeps it (AFK-8998).
  let peak = "";
  return jobEnded(k, config.namespace, job, THROWAWAY_DEADLINE_S[run.mode], undefined, (line) => (peak = line)).then(
    (log) => `${log}\n${peak}`,
    async (e: unknown) => {
      throw Object.assign(new Error((e as Error).message), { output: [(e as Error).message, ...(await podStates(k, config.namespace, job)), (e as { output?: string }).output, peak].filter(Boolean).join("\n") });
    },
  );
}

/** Each container's state in a Job's pods, sidecar first: why a run whose log is empty never ran. Names and reasons, never its env. */
async function podStates(k: Kube, namespace: string, job: string): Promise<string[]> {
  const got = await k(["-n", namespace, "get", "pods", "-l", `job-name=${job}`, "-o", "json"]);
  if (!got.ok) return [];
  const pods = (JSON.parse(got.stdout) as { items?: { metadata: { name: string }; status?: { phase?: string; initContainerStatuses?: ContainerStatus[]; containerStatuses?: ContainerStatus[] } }[] }).items ?? [];
  return pods.flatMap((p) => [
    `pod ${p.metadata.name}: ${p.status?.phase ?? "unknown"}`,
    ...[...(p.status?.initContainerStatuses ?? []), ...(p.status?.containerStatuses ?? [])].map((c) => {
      const [state, detail] = Object.entries(c.state ?? {})[0] ?? ["unknown", {}];
      const why = [detail.reason, detail.exitCode === undefined ? undefined : `exit ${detail.exitCode}`].filter(Boolean).join(", ");
      return `  ${c.name}: ${state}${why ? ` (${why})` : ""}, ${c.restartCount ?? 0} restart${c.restartCount === 1 ? "" : "s"}`;
    }),
  ]);
}

type ContainerStatus = { name: string; restartCount?: number; state?: Record<string, { reason?: string; exitCode?: number }> };

/** The lines of a run's log the record keeps: what it did, never a value it read. */
export function summary(log: string): string[] {
  return log
    .split("\n")
    .filter((l) => /^(afk-throwaway:|\[afk\] job |AFK-(TOKEN|SPEND|GROUP|CHANGES|EXPECTED|DELETED|STATE|EGRESS-LIST|EGRESS-READ|EGRESS-PRE|PROBE): |REFUSED|Apply complete|Plan:|No changes|terraform \d)/.test(l));
}

/** Where a Do's kubeconfig for a throwaway cluster goes: its own scratch directory, by its group and cluster. */
export function kubeconfigPath(sessionId: string, group: string, cluster: string): string {
  return path.join(/*turbopackIgnore: true*/ sessionScratchDir(sessionId), `${group}-${cluster}.kubeconfig`);
}

/** A failure's tail, as `jobEnded` throws it. */
export const tailOf = (e: unknown) => (e as { output?: string }).output || (e instanceof Error ? e.message : String(e));

export const terraformThrowaway: AfkTool<ThrowawayConfig> = {
  name: "terraform-throwaway",
  summary:
    "Plans, applies or destroys a throwaway of a root in the step's repo, in the sandbox subscription, as the sandbox runner, from a commit on main or the calling Do's own branch: one tagged resource group per todo and name, gone within its life, by its Do or the sweep.",
  config: throwawayConfig as unknown as z.ZodType<ThrowawayConfig>,
  needs: "terraform",
  credential: "scoped",
  args: () => ({
    action: arg("enum", "plan, apply or destroy", { required: true, values: ["plan", "apply", "destroy"] }),
    root: arg("string", "The root, by name (hub-infra, or a directory under throwaway/); plan and apply", { pattern: ROOT.source.slice(1, -1) }),
    version: arg("string", "The step's repo at a commit on main or your own branch (s/<ref>/<branch>, or a sha); main unless named", { pattern: "[0-9a-f]{7,40}|main|s/[A-Za-z0-9-]+/[A-Za-z0-9._/-]+" }),
    afk: arg("string", "afk at a commit on its main or your own branch, for the root's modules; the root's pin unless named", { pattern: "[0-9a-f]{7,40}|main|s/[A-Za-z0-9-]+/[A-Za-z0-9._/-]+" }),
    name: arg("string", "Which of your throwaways, a to 8 lowercase letters and digits; a unless named", { pattern: NAME.source.slice(1, -1) }),
    expected_changes: arg("string", "A file in the root pinning the changes a plan may make, one `<actions> <address>` line each, as afk-deploy's terraform/apply.sh reads them: a plan that changes anything is applied only where its changes match it, and a mismatch applies nothing; plan and apply, none unless named", { pattern: PINNED_LIST.source.slice(1, -1) }),
  }),
  check: (config) => (config.keep.length ? null : "keep names the bootstrap's groups the sweep must leave"),
  describe: (config) => [
    `in subscription ${config.subscription} (${config.location}), as ${config.namespace}/${config.serviceAccount}; each throwaway a group ${config.prefix}<ref>-<name>, gone ${config.lifeHours} h after its first apply`,
    `an apply is refused at or past ${config.ceiling} ${config.currency} spent this month, and until the sweep has run`,
    `egress through ${config.proxy}, providers from ${config.mirror}; the sweep keeps ${config.keep.join(", ")}`,
    ...(Object.keys(config.slots).length ? [`each throwaway in a slot of the sandbox's network (${Object.keys(config.slots).join(", ")}), held by its group's afk-slot tag`] : []),
  ],

  async run(r: AfkRun<ThrowawayConfig>): Promise<AfkResult> {
    const config = r.config;
    const caller = await callerOf(r.callId);
    if (!caller) return { code: 1, out: "terraform-throwaway makes throwaways for a Do's todo, and this call has none: call it from a Do" };
    const action = String(r.args.action) as "plan" | "apply" | "destroy";
    const name = typeof r.args.name === "string" ? r.args.name : "a";
    if (!NAME.test(name)) return { code: 1, out: `name ${name} isn't 1 to 8 lowercase letters and digits` };
    const group = groupOf(config, caller.ref, name);
    const { spec, context, credential } = reachOf(r.target, r.place);
    return kubeAs({ context, credential }, async (k) => {
      // One run of a throwaway at a time.
      const running = await k(["-n", config.namespace, "get", "jobs", "-l", `afk.dev/group=${group}`, "-o", "jsonpath={range .items[?(@.status.active)]}{.metadata.name} {end}"]);
      if (running.ok && running.stdout.trim()) return { code: 1, out: `${group} has a run under way (${running.stdout.trim()}): call again once it ends` };

      if (action === "destroy") {
        try {
          const log = await runJob(k, config, { mode: "destroy", group, ref: caller.ref });
          const gone = await removeKubeconfigs(caller.sessionId, group);
          const closed = await closeThrowawayRoutes([group]);
          return {
            code: 0,
            out: [
              `destroyed ${group}:`,
              ...summary(log),
              ...(gone ? [`removed ${gone} kubeconfig file${gone === 1 ? "" : "s"}`] : []),
              ...(closed ? [`closed ${closed} route${closed === 1 ? "" : "s"} through the gateway`] : []),
            ].join("\n"),
          };
        } catch (e) {
          return { code: 1, out: `destroying ${group} failed:\n${tailOf(e)}` };
        }
      }

      const rootName = typeof r.args.root === "string" ? r.args.root : "";
      if (!ROOT.test(rootName)) return { code: 1, out: "name the root to plan or apply: root=hub-infra, or a directory under throwaway/" };
      const dir = config.roots[rootName] ?? `throwaway/${rootName}`;
      const deployBare = bareRepoPath(r.product.slug, spec.repo);
      const at = await ownCommit(deployBare, typeof r.args.version === "string" ? r.args.version : MAIN_WORD, caller.ref);
      if ("refused" in at) return { code: 1, out: `${spec.repo}: ${at.refused}` };
      const commit = at.commit;

      if (action === "apply") {
        const swept = await sweptLately(r.product.id, r.callId);
        if (!swept) return { code: 3, out: "REFUSED: the sandbox's sweep hasn't run in the last two hours, and no throwaway is applied before it has: call again once it has" };
      }

      // The root, and afk's modules beside it where it takes them, at the commits named.
      let afkFiles: TreeFile[] = [];
      let afkTgz: Buffer | null = null;
      let afkCommit: string | null = null;
      const source = spec.source;
      if (source) {
        const afkBare = bareRepoPath(r.product.slug, source.repo);
        let afkAt: { commit: string } | { refused: string };
        if (typeof r.args.afk === "string") afkAt = await ownCommit(afkBare, r.args.afk, caller.ref);
        else {
          const pin = await run(tool("git"), ["show", `${commit}:${source.pin}`], { cwd: deployBare });
          afkAt = pin.ok ? await ownCommit(afkBare, pin.stdout.trim(), caller.ref) : { refused: `${source.pin} can't be read at ${commit.slice(0, 12)}` };
        }
        if ("refused" in afkAt) return { code: 1, out: `${source.repo}: ${afkAt.refused}` };
        afkCommit = afkAt.commit;
        afkFiles = await treeFiles(afkBare, afkCommit, source.paths ?? [], `${source.repo}/`);
        afkTgz = await archive(afkBare, afkCommit, source.paths ?? [], `${source.repo}/`);
      }
      const rootFiles = await treeFiles(deployBare, commit, [dir]);
      if (!rootFiles.length) return { code: 1, out: `${spec.repo} has no root at ${dir} at ${commit.slice(0, 12)}` };
      // The pinned list, where the call names one (AFK-7276): a file in the root at the commit, which the executor holds the plan to.
      const expected = typeof r.args.expected_changes === "string" ? r.args.expected_changes : undefined;
      if (expected !== undefined && !PINNED_LIST.test(expected)) return { code: 1, out: `expected_changes ${expected} isn't a path inside the root` };
      if (expected && !(await run(tool("git"), ["cat-file", "-e", `${commit}:${dir}/${expected}`], { cwd: deployBare })).ok) return { code: 1, out: `${dir}/${expected} isn't in ${spec.repo} at ${commit.slice(0, 12)}: pin it with the commit` };
      const listed = listedProviders();
      const refusals = throwawayRefusals([...rootFiles, ...afkFiles], dir, listed);
      if (refusals.length) return { code: 3, out: [`REFUSED before init: ${dir} at ${commit.slice(0, 12)} can't run as the sandbox runner:`, ...refusals.map((w) => `- ${w}`)].join("\n") };
      const lock = rootFiles.find((f) => f.path === `${dir}/.terraform.lock.hcl`)!.text;
      const providers: ListedProvider[] = mirrorFor(lock, listed);

      const tgz = [await archive(deployBare, commit, [dir]), ...(afkTgz ? [afkTgz] : [])];
      const seal = action === "apply" ? sealKey() : null;
      const expires = new Date(Date.now() + config.lifeHours * 3600_000).toISOString().replace(/\.\d+Z$/, "Z");
      const head = `${action} of ${rootName} (${dir} at ${commit.slice(0, 12)}${afkCommit ? `, afk at ${afkCommit.slice(0, 12)}` : ""}) in ${group}:`;
      let log: string;
      try {
        log = await runJob(
          k,
          config,
          {
            mode: action as ThrowawayMode,
            group,
            ref: caller.ref,
            expires,
            location: config.location,
            root: dir,
            commit,
            ceiling: config.ceiling,
            currency: config.currency,
            providers,
            vars: { ...config.vars, group, ref: caller.ref, location: config.location, subscription_id: config.subscription },
            slots: config.slots,
            ...(seal ? { pubkey: seal.publicPem } : {}),
            ...(expected ? { expected } : {}),
          },
          { name: createHash("sha256").update(`${dir}\0${commit}\0${afkCommit ?? ""}`).digest("hex").slice(0, 16), tgz },
        );
      } catch (e) {
        const out = tailOf(e);
        const refused = /REFUSED/.test(out);
        return { code: refused ? 3 : 1, out: [head, out].join("\n") };
      }

      // What the sandbox's egress appliance said of its allow-list, in words (AFK-9162).
      const egress = egressListLineIn(log);
      const lines = [head, ...summary(log), ...(egress ? [judgeEgressList(egress).words] : []), ...(await handOver({ log, seal: seal!, group, product: r.product, sessionId: caller.sessionId })).lines];
      return { code: 0, out: lines.join("\n") };
    });
  },
};

/** A cluster's kubeconfig line from an apply's log, its token sealed to the call's key. */
export type SealedCluster = { cluster: string; server: string; ca: string; sealed: string; life: number };

/** A cell's kubeconfig its holder's session was refused, kept to be put again (AFK-11364): no secret, since the gateway holds the bearer. */
export type OwedKubeconfig = { cluster: string; server: string; expires: string };

/** How a refused kubeconfig's line begins, so the line that mends it can take its place. */
export const refusedKubeconfig = (cluster: string) => `no kubeconfig for ${cluster}:`;

/**
 * What an apply's log hands the session that holds the throwaway: in a cell,
 * routes for that session alone through its gateway, the bearer held there,
 * and a kubeconfig with the gateway's CA and no token (AFK-3162); on afk's
 * own machine, the token in a file only it reads. The lines saying so, and
 * each cell kubeconfig the session was refused, to put again (AFK-11364).
 */
export async function handOver(o: { log: string; seal: { privateKey: KeyObject }; group: string; product: Product; sessionId: string }): Promise<{ lines: string[]; owed: OwedKubeconfig[] }> {
  const { log, seal, group, sessionId } = o;
  const lines: string[] = [];
  const owed: OwedKubeconfig[] = [];
  const clusters = logLines(log, "KUBECONFIG").map((raw) => JSON.parse(raw) as SealedCluster);
  const addresses = logLines(log, "ROUTE").map((raw) => (JSON.parse(raw) as { host: string }).host);
  if (sessionsInCells()) {
    // A Do in a cell reaches its throwaway through its gateway alone (AFK-3162): routes for its session, the bearer held there.
    const hosts: ThrowawayHost[] = [
      ...clusters.map((kc) => ({ host: new URL(kc.server).hostname, ca: Buffer.from(kc.ca, "base64").toString("utf8"), token: unseal(seal.privateKey, kc.sealed) })),
      ...addresses.map((host) => ({ host })),
    ];
    if (hosts.length) {
      try {
        await openThrowawayRoutes({ group, client: o.product.clientId, product: o.product.id, session: sessionId, hosts });
        lines.push(`routes for this session alone, through its gateway, from its next orders (a minute or so): ${hosts.map((h) => h.host).join(", ")}`);
      } catch (e) {
        lines.push(`no route to ${group}'s hosts: ${(e as Error).message}`);
      }
    }
    for (const kc of clusters) {
      const k = { cluster: kc.cluster, server: kc.server, expires: new Date(Date.now() + kc.life * 1000).toISOString() };
      const handed = await handCellKubeconfig(sessionId, group, k);
      lines.push(handed.line);
      if (!handed.put) owed.push(k);
    }
    return { lines, owed };
  }
  // On afk's own machine the Do talks to the cluster itself, with the token in a file only it reads.
  for (const kc of clusters) {
    const context = `${group}-${kc.cluster}`;
    const file = kubeconfigPath(sessionId, group, kc.cluster);
    writeFileSync(file, kubeconfigFor({ context, server: kc.server, ca: kc.ca, token: unseal(seal.privateKey, kc.sealed) }), { mode: 0o600 });
    lines.push(kubeconfigLine(kc.cluster, file, context, kc.life));
  }
  if (addresses.length) lines.push(`public addresses: ${addresses.join(", ")}`);
  return { lines, owed };
}

/**
 * Put a cell's kubeconfig for a throwaway's cluster in its holder's session:
 * the gateway's CA and no token, since the gateway puts the token in, so the
 * Do never holds it. The line saying so, naming the minutes left by its
 * expiry, and whether it was put.
 */
export async function handCellKubeconfig(sessionId: string, group: string, k: OwedKubeconfig, now = Date.now()): Promise<{ line: string; put: boolean }> {
  const context = `${group}-${k.cluster}`;
  const put = await putSessionFile(sessionId, `${context}.kubeconfig`, kubeconfigFor({ context, server: k.server, caFile: POD_CA.gateway }));
  if ("refused" in put) return { line: `${refusedKubeconfig(k.cluster)} ${put.refused}`, put: false };
  return { line: kubeconfigLine(k.cluster, put.path, context, Math.max(0, (Date.parse(k.expires) - now) / 1000)), put: true };
}

/** What a call says of a kubeconfig it wrote: where, and how to name it. */
function kubeconfigLine(cluster: string, file: string, context: string, life: number): string {
  return `kubeconfig for ${cluster}: ${file} (mode 600, context ${context}, namespace proof; proof-vm takes a pod under RuntimeClass kata-vm-isolation alone, privileged if it needs; it lasts ${Math.round(life / 60)} min). Name both on every command: kubectl --kubeconfig ${file} --context ${context} …`;
}

/**
 * Remove a Do's kubeconfig files for a group, from its scratch or its
 * session's files, answering how many. Listed and removed through
 * `node:fs/promises`: both are on a hub's shared volume (AFK-14253).
 */
export async function removeKubeconfigs(sessionId: string, group: string): Promise<number> {
  const mine = (f: string) => f.startsWith(`${group}-`) && f.endsWith(".kubeconfig");
  const listed = (dir: string) =>
    readdir(/*turbopackIgnore: true*/ dir).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return [] as string[];
      throw e;
    });
  let n = 0;
  const scratch = sessionScratchDir(sessionId);
  for (const f of (await listed(scratch)).filter(mine)) {
    await rm(path.join(/*turbopackIgnore: true*/ scratch, f), { force: true });
    n++;
  }
  for (const f of (await listed(sessionFilesDir(sessionId))).filter(mine)) {
    await withdrawSessionFile(sessionId, f);
    n++;
  }
  return n;
}

/** Whether the sandbox's sweep has run, and ended ok, within {@link SWEPT_WITHIN_MS}: a record of the same tool's. */
async function sweptLately(productId: string, callId: string | undefined): Promise<boolean> {
  const self = callId ? await getToolCall(callId) : null;
  if (!self) return false;
  const since = Date.now() - SWEPT_WITHIN_MS;
  return (await listToolCalls(productId, { tool: self.tool, limit: 500 })).some((c) => isOkSweepOn(c, self.step) && sweepAt(c) >= since);
}

/**
 * The sandbox's sweep (AFK-3162): for each product's terraform-throwaway, on
 * each step, the sandbox's groups listed as the runner, and each that
 * `sweepVerdicts` says goes deleted as destroy deletes. No Do or person acts;
 * each sweep is a call of the tool in its record, by job `clock`, which is
 * what an apply reads to know it has run. Once every sandbox of a product has
 * listed, its routes to a group none still holds close too (AFK-5134).
 */
export async function sweepThrowaways(): Promise<void> {
  for (const product of await listProducts()) {
    const listedFrom = Date.now();
    const held = new Set<string>();
    let swept = false;
    let whole = true;
    for (const declared of await listDeclaredTools(product.id)) {
      const spec = declared.spec as AfkToolSpec;
      if ((spec as { afk?: string }).afk !== "terraform-throwaway") continue;
      const parsed = throwawayConfig.safeParse(spec.config ?? {});
      if (!parsed.success) {
        whole = false;
        log.warn("throwaway-sweep", `${product.slug} ${declared.name}'s config doesn't fit, so its sandbox isn't swept: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
        continue;
      }
      for (const step of spec.steps) {
        const names = await sweepOne(product, declared.name, step.step, parsed.data, step.credential).catch((e) => {
          log.warn("throwaway-sweep", `${product.slug} ${step.step}: ${(e as Error).message}`);
          return null;
        });
        swept = true;
        if (names) for (const x of names) held.add(x);
        else whole = false;
      }
    }
    // A sandbox that didn't list may hold any group, so nothing closes on a partial listing.
    if (swept && whole) await closeUnlisted(product, held, listedFrom);
  }
}

/**
 * Close a product's routes to groups no sandbox holds (AFK-5134): an apply
 * still running when the sweep deleted its group opens them once its Job
 * ends, after the sweep closed them, and no group is left to close them with.
 */
async function closeUnlisted(product: Product, held: Set<string>, listedFrom: number): Promise<void> {
  try {
    const closed = await closeUnlistedThrowawayRoutes(product.id, held, listedFrom);
    if (closed.length) log.info("throwaway-sweep", `${product.slug}: closed the routes of ${closed.join(", ")}, whose groups the sandbox no longer holds`);
  } catch (e) {
    log.warn("throwaway-sweep", `${product.slug}: closing routes to groups the sandbox no longer holds failed: ${(e as Error).message}`);
  }
}

/** One step's sweep, answering the groups its sandbox still holds (none being deleted), or null where it listed none. */
async function sweepOne(product: Product, toolName: string, step: string, config: ThrowawayConfig, credential: string | null): Promise<string[] | null> {
  const target = await getDeliveryTarget(product.id, step);
  if (!target || target.spec.kind !== "terraform-job") return null;
  const context = target.spec.context;
  const call = await recordToolCall({ productId: product.id, tool: toolName, step, args: { action: "sweep" }, command: ["afk:terraform-throwaway", "action=sweep"], sessionId: null, job: "clock", state: "running" });
  // A sweep that hangs records no failure, so the source is there from the first sweep (AFK-4830).
  await ensureThrowawaySweepSource(product.id).catch((e) => log.warn("throwaway-sweep", `${product.slug}: the sweep's alert source isn't made: ${(e as Error).message}`));
  try {
    const { lines: out, held } = await kubeAs({ context, credential }, async (k) => {
      const listed = await runJob(k, config, { mode: "list" });
      const groups = JSON.parse(logLines(listed, "GROUPS")[0] ?? "[]") as SandboxGroup[];
      const states = new Map<string, "open" | "closed" | "missing" | "unknown">();
      for (const g of groups) {
        const ref = g.tags?.["afk-todo"];
        if (!ref || states.has(ref)) continue;
        states.set(
          ref,
          await getTodo(ref).then(
            (t) => (!t ? "missing" : t.state === "open" ? "open" : "closed"),
            () => "unknown" as const,
          ),
        );
      }
      const verdicts = sweepVerdicts(groups.map((g) => ({ ...g, tags: g.tags ?? {} })), { now: Date.now(), prefix: config.prefix, keep: config.keep, todo: (ref) => states.get(ref) ?? "unknown" });
      const going = verdicts.filter((v) => v.delete);
      // The list Job's peak line kept too, so its size has readings (AFK-9922).
      const lines = [`the sandbox's ${groups.length} group${groups.length === 1 ? "" : "s"}:`, ...verdicts.map((v) => `${v.delete ? "delete" : "keep"} ${v.name}: ${v.why}`), ...summary(listed).filter((l) => l.startsWith("[afk] job "))];
      const deleted: string[] = [];
      if (going.length) {
        const log = await runJob(k, config, { mode: "delete", deletes: going.map((v) => v.name) });
        lines.push(...summary(log));
        deleted.push(...logLines(log, "DELETED"));
        // A deleted group's routes close with it (AFK-3162).
        const closed = await closeThrowawayRoutes(deleted);
        if (closed) lines.push(`closed ${closed} route${closed === 1 ? "" : "s"} through the gateway`);
      }
      return { lines, held: groups.filter((g) => g.state !== "Deleting" && !deleted.includes(g.name)).map((g) => g.name) };
    });
    await finishToolCall(call.id, { state: "ok", exitCode: 0, output: out.join("\n") });
    return held;
  } catch (e) {
    await finishToolCall(call.id, { state: "failed", exitCode: 1, output: tailOf(e).split("\n").slice(-40).join("\n") });
    return null;
  }
}

/** The sweep's clock: every ten minutes, first two minutes after boot. */
export const throwawaySweepClock: ClockSpec = {
  name: "throwaway sandbox sweep",
  everyMs: 10 * 60_000,
  first: 2 * 60_000,
  tick: () => sweepThrowaways(),
};
