import type { ChangeItem, Delivery, EvidenceItem, ToolCall } from "../domain/declared-tools";
import type { ChangePattern, DeliveryChain } from "../domain/delivery-chains";
import type { Product, ProductRepo } from "../domain/products";
import type { DeliveryTarget } from "../domain/releases";
import { bareRepoPath } from "../git-remote";
import { changeText } from "./change-set";
import { crossedFloors, rollbackRead, unmetEvidence, type ChainJudgement, type NewestDelivered } from "./chain";
import { targetRepo } from "./target-repo";
import { publishUngated } from "./publish-gated";
import { run, tool } from "./exec";
import { readReviewedMain } from "./reviewed-main";
import { pinAt, targetSource } from "./source";
import type { StoreSteps, UnmetStep } from "./store-steps";
import type { DeliveryRule, OpsSchedule } from "../ops-schedule-types";
import { windowOpenedAt } from "./window";
import type { OpsPolicyReading } from "../ops-wakes-types";
import type { Hold } from "../target-holds-types";
import { sameAsker } from "../asker";
import { AFK_PROMOTION_JOB, AFK_ROLLBACK_JOB, namesAfk } from "../afk-jobs";
import { AFK_DELIVERER_WORD } from "./delivery-lines";
import { utcWords } from "../moment-words";
export type { DeliveryRule } from "../ops-schedule-types";

/*
 * A `deliver:` line's rule (`DeliveryRule`, in ops-schedule-types.ts).
 * Parsed, with the `rollback:` line, in `delivery-lines.ts`, which
 * `.afk/guardrails.yaml` lists beside this file, so a change to what a line
 * allows is held as the gate that trusts it is (AFK-2036), and reading a
 * policy loads none of the gate (AFK-11079).
 */

/**
 * The delivery gate (ADR 0064), in a file of its own so a change to it is a
 * guardrail change (AFK-1004, ADR 0081): a delivery's whole verdict
 * (AFK-2038). `judgeDelivery` decides every refusal, card and go, phase by
 * phase; `deliver.ts` gathers the facts and carries the verdict out.
 */

/**
 * The job afk's own rollback is recorded under (AFK-5511, part 6 of
 * AFK-5244's plan): no session's, so no `deliver:` line names it. Only the
 * Ops policy's `rollback: <target>` line licenses it, beside that target's
 * `deliver:` line, whose `ask` and `ask-destructive` it still meets.
 */
export { AFK_ROLLBACK_JOB };

/**
 * The job afk's own promotion is recorded under (AFK-9440, part 4 of
 * AFK-9415's plan): a delivery afk evaluates and confirms by itself, with no
 * session, where the target's `deliver:` line names `afk`
 * (`AFK_DELIVERER_WORD`), which the parser reads as this job. Apart from
 * `AFK_ROLLBACK_JOB`, so a release before this one, which still reads job
 * `afk` as a rollback, never misreads a promotion, and afk's rollback may
 * roll a promotion back.
 */
export { AFK_PROMOTION_JOB };

/** Who asks for afk's own promotion: no session, recorded under `AFK_PROMOTION_JOB`. */
export const AFK_PROMOTION: DeliveryAsker = { sessionId: null, job: AFK_PROMOTION_JOB };

/** A rule's jobs as a line words them: afk's promotion as `afk`. */
export const lineJobs = (rule: Pick<DeliveryRule, "jobs">): string[] => rule.jobs.map((j) => (j === AFK_PROMOTION_JOB ? AFK_DELIVERER_WORD : j));

export { namesAfk };

/** Whether an asker is afk itself, its rollback or its promotion, rather than a session or a person: the kill switch stops both. */
const afkItself = (who: DeliveryAsker) => !who.person && (who.job === AFK_ROLLBACK_JOB || who.job === AFK_PROMOTION_JOB);

/**
 * Why this job may not deliver to this target under this policy, or the
 * policy's rule for it where it may. Read from the store on every call.
 *
 * A person (`person`, AFK-638: Install now promoting afk's release to its
 * hub) is no job. They may deliver only to a target whose line reserves it to
 * the user (`, ask`), or reserves its destructive deliveries to them
 * (`, ask-destructive`, AFK-9119), or what staging didn't prove (`, ask-data`,
 * AFK-9439), or its data deletes beside the Security lead's verdict
 * (`, ask-security`, AFK-9443): the policy already puts such a delivery on
 * their card, and their press, on the change set it shows, is that card.
 * The kill switch stops sessions, never a person, so this is how a fix
 * reaches such a target while it is thrown. Any other target stays the jobs'
 * its line names.
 */
export function deliveryGate(
  product: Pick<Product, "name">,
  target: string,
  job: string | null,
  policy: OpsPolicyReading,
  person = false,
): DeliveryRule | string {
  if (policy.status === "none") return `${product.name} has no Ops policy, so nothing is delivered`;
  if (policy.status === "unaccepted") return `${product.name}'s Ops policy is not accepted, so nothing is delivered until the user accepts it`;
  if (!policy.schedule) return `${product.name}'s accepted Ops policy has no \`\`\`ops-schedule block, so it names no delivery targets`;
  const rule = policy.schedule.deliveries.find((d) => d.target === target);
  if (!rule) {
    const named = policy.schedule.deliveries.map((d) => d.target).join(", ") || "none";
    return `${product.name}'s accepted Ops policy names no \`deliver: ${target} by …\` line (it names: ${named}), so nothing is delivered to ${target}. Naming it is an amendment, through the ops manager.`;
  }
  if (job === AFK_ROLLBACK_JOB && !person) {
    if (!policy.schedule.rollbacks.includes(target)) {
      return `${product.name}'s accepted Ops policy names no \`rollback: ${target}\` line, so afk doesn't roll ${target} back by itself. Naming it is an amendment, through the ops manager.`;
    }
    return rule;
  }
  if (person) {
    if (rule.ask || rule.askDestructive || rule.askData || rule.askSecurity) return rule;
    return `${product.name}'s Ops policy doesn't reserve ${target} to the user (\`deliver: ${rule.text}\`), so a person's press doesn't deliver it: ${lineJobs(rule).join(", ")} may`;
  }
  if (job === AFK_PROMOTION_JOB && !rule.jobs.includes(job)) {
    return `${product.name}'s accepted Ops policy doesn't name afk on \`deliver: ${rule.text}\`, so afk doesn't deliver ${target} by itself. Naming it is an amendment, through the ops manager.`;
  }
  if (!job || !rule.jobs.includes(job)) {
    return `${product.name}'s Ops policy lets ${lineJobs(rule).join(", ")} deliver to ${target}, and this session is ${job ?? "no job"}. Nothing was delivered: ask a session that may, through the ops manager with an ops-kind question.`;
  }
  return rule;
}

/**
 * Only what has reached the git of record's main is delivered, where a repo
 * releases into a protected main (AFK-1060, ADR 0093): there the line's
 * commits reach main only through a release a person approved, so a commit
 * afk's own main holds may not have been reviewed yet. Why this version may
 * not be delivered, or null where it may: the target's repo at the version,
 * and the repo whose code its pin names (AFK-1049), each where it sets
 * `releaseBranch`. A record that can't be read refuses, never waves through.
 * The read is `readReviewedMain`, held beside this file (AFK-1495).
 * `deliver.ts` calls it on both the evaluating and the confirming call.
 */
export async function reviewedMainRefusal(
  product: Product,
  target: DeliveryTarget,
  version: string,
  readMain: (repo: ProductRepo, gitDir: string, into: string) => Promise<string | null> = readReviewedMain,
): Promise<string | null> {
  const own = product.repos.find((r) => r.name === targetRepo(target));
  if (!own) return null;
  const commits: { repo: ProductRepo; sha: string }[] = [{ repo: own, sha: version }];
  const source = targetSource(target);
  if (source) {
    const from = product.repos.find((r) => r.name === source.repo);
    const pinned = from ? await pinAt(bareRepoPath(product.slug, own.name), source, version) : null;
    if (from && pinned) commits.push({ repo: from, sha: pinned });
  }
  for (const { repo, sha } of commits) {
    if (!repo.releaseBranch) continue;
    const git = bareRepoPath(product.slug, repo.name);
    let main: string | null;
    try {
      main = await readMain(repo, git, REVIEWED_REF);
    } catch (e) {
      return `${repo.name} releases into a protected main, and reading its git of record's main failed, so nothing from it is delivered: ${(e as Error).message}`;
    }
    if (!main) return `${repo.name} releases into a protected main, and its git of record has no main yet, so ${sha.slice(0, 7)} hasn't reached it: nothing from it is delivered until a release is approved`;
    if (main === sha) continue;
    const on = await run(tool("git"), ["merge-base", "--is-ancestor", sha, REVIEWED_REF], { cwd: git });
    if (!on.ok) {
      return `${sha.slice(0, 7)} hasn't reached ${repo.name}'s main on its git of record (at ${main.slice(0, 7)}): ${repo.name} releases into a protected main, so a delivery takes only a commit a person's approved release carried. Deliver a commit on the record's main, or wait for the open release.`;
    }
  }
  return null;
}

/** Where a repo's bare copy holds the git of record's main while the gate reads it. */
const REVIEWED_REF = "refs/afk/reviewed-main";

/** Whether a change set has anything the judge treats as destructive. */
export function destructiveItems(items: ChangeItem[]): ChangeItem[] {
  return items.filter((i) => i.destructive);
}

/**
 * Where a delivery rolls its target back (AFK-5511): `over`, the target's
 * newest delivered delivery, which ran a version after this one, and
 * `before`, the version the target ran just before `over`, by the target's
 * own delivery record (null where it ran none).
 */
export interface RollbackFacts {
  over: Pick<Delivery, "id" | "version" | "job" | "changes">;
  before: string | null;
}

/**
 * The version a target ran just before `over`, by its own record (AFK-5511):
 * the newest delivered delivery evaluated before `over` that ran another
 * version, a redelivery of the same version skipped. Null where it ran none.
 */
export async function ranJustBefore(newest: NewestDelivered, over: Pick<Delivery, "createdAt" | "version">): Promise<string | null> {
  return (await newest({ before: over.createdAt, notVersion: over.version }))?.version ?? null;
}

/**
 * Whether taking a target to `version` rolls it back (AFK-5511), read from
 * its delivery record alone (`newest`) by the chain's own decider
 * (`rollbackRead`): over what its newest delivered delivery ran, whether or
 * not it ran this one before (AFK-6590). Null where it isn't one. Only the
 * ancestor read is the caller's.
 */
export async function rollbackFactsOf(newest: NewestDelivered, version: string, isAncestor: (a: string, b: string) => Promise<boolean>): Promise<RollbackFacts | null> {
  const over = await newest();
  if (!over) return null;
  const ran = await newest({ version });
  if (!(await rollbackRead(over, ran ? [ran] : [], version, isAncestor))) return null;
  return { over, before: await ranJustBefore(newest, over) };
}

/**
 * The Security standard's *Delivery* dangers, read in a rollback's change set
 * (AFK-5511, AFK-5496's term): a rollback runs a diff backwards, so undoing a
 * tightening reads as a widening, and this can't tell the two apart. It reads
 * conservatively: any change to a resource that carries the fence, in either
 * direction, is a danger, and so is a detail line naming a privilege or a
 * weakened TLS setting. Each danger as one line, the item and why.
 */
const DANGER_KINDS = [
  "NetworkPolicy",
  "Gateway",
  "HTTPRoute",
  "GRPCRoute",
  "TLSRoute",
  "SecurityPolicy",
  "ClientTrafficPolicy",
  "Role",
  "ClusterRole",
  "RoleBinding",
  "ClusterRoleBinding",
  "ServiceAccount",
  "Secret",
  "ExternalSecret",
  "SecretStore",
  "ClusterSecretStore",
  "Namespace",
  "ValidatingAdmissionPolicy",
  "ValidatingAdmissionPolicyBinding",
  "MutatingAdmissionPolicy",
  "MutatingAdmissionPolicyBinding",
  "ValidatingWebhookConfiguration",
  "MutatingWebhookConfiguration",
  "Ingress",
  "Service",
];
/** Terraform resource types that grant a role, federate an identity, lock or hold keys, or are a cluster. */
const DANGER_TERRAFORM = /(role_assignment|role_definition|federated_identity_credential|federated_credential|management_lock|key_vault|kubernetes_cluster|_iam_|identity_provider|eks_cluster|security_group|firewall|network_security)/i;
/**
 * A detail line naming a privilege, a door to the node or out, a Secret's
 * reach, or weakened TLS, matched in any case. A diff's detail holds its
 * changed lines alone, with no context, so a line that is only a capability's
 * name (`- NET_ADMIN`, under a `capabilities:` the diff leaves out) counts too.
 */
const DANGER_DETAIL = /\b(privileged|hostNetwork|hostPID|hostIPC|hostPath|hostPort|capabilities|runAsNonRoot|runAsUser|allowPrivilegeEscalation|automountServiceAccountToken|serviceAccountName|sslmode|tls-skip-verify|insecure|LoadBalancer|NodePort|secretName|secretKeyRef|secretRef|secret)\b/i;
const CAPABILITY_LINE = /^[+-]\s*-\s*"?(CAP_)?[A-Z][A-Z0-9_]{2,}"?\s*$/;
/**
 * A `vercel-config` item's lines (AFK-6274), as `vercel.ts` writes
 * `vercel.json`'s diff: `- header <Name> at <source>: <value>` for a header
 * removed or changed, and `+ rewrite <source> to <destination>` for a
 * rewrite added or changed. Any other key is `- <key>: <json>` before and
 * `+ <key>: <json>` after, of which only `routes` is read (AFK-6354).
 */
const VERCEL_HEADER_GONE = /^- header ([A-Za-z0-9-]+) at /;
const VERCEL_REWRITE_SET = /^\+ rewrite \S* to (\S+)/;
const VERCEL_ROUTES = /^[+-] routes: /;
/** The headers whose loss or change weakens what a browser enforces for the product. */
const SECURITY_HEADERS = ["content-security-policy", "strict-transport-security", "x-frame-options", "x-content-type-options", "referrer-policy", "permissions-policy"];

/**
 * The workloads that hold a fence, whose new image is a Delivery danger on
 * any target (AFK-9593; the Security standard's *A fence workload's image
 * changed*, narrowings AFK-9594 and AFK-9722): whatever their image's code
 * does is the fence. By kind and name, a cell's egress gateway, resolver and
 * fenced BuildKit, which the cell chart renders in the `afk-cell` release;
 * the agent runs afk's own signed release, checked at install, and Zot and
 * the open BuildKit hold no fence.
 */
const FENCE_WORKLOADS = ["Deployment/afk-gateway", "Deployment/afk-dns", "PodTemplate/buildkit-fenced", "PodTemplate/buildkit-fenced-sandboxed"];
/**
 * By namespace, every workload of the hub-bundle's and the hub's own fence
 * holders, so a workload an upstream chart adds or renames there counts too:
 * Envoy Gateway's controller, which sets the door's proxy image by default
 * (`envoy-gateway-system`); cert-manager, with its webhook and CA injector,
 * which hold the internal CA; external-secrets, with its webhook, which
 * holds every Secret's reach; and OpenBao, which holds the secrets.
 */
const FENCE_NAMESPACES = ["envoy-gateway-system", "cert-manager", "external-secrets", "openbao"];
const POD_KINDS = ["Deployment", "StatefulSet", "DaemonSet", "ReplicaSet", "Job", "CronJob", "Pod", "PodTemplate"];
/** The door's proxy, whose image Envoy Gateway leaves to its default: a line setting or dropping one moves it. */
const DOOR_PROXY = "EnvoyProxy/afk-hub-door";
/** Whether an item is a workload that holds a fence, as `FENCE_WORKLOADS` and `FENCE_NAMESPACES` name them. */
const holdsFence = (i: ChangeItem) => FENCE_WORKLOADS.includes(i.what) || (FENCE_NAMESPACES.includes(i.where) && POD_KINDS.includes(kindOf(i) ?? ""));
/** A diff's line that sets a container's image, in a list or as a key. */
const IMAGE_SET = /^\+\s*(?:-\s+)?image:\s*\S/;
/** A diff's line that sets or drops an image, by any key naming one (`image:`, `repository:`, `tag:`). */
const IMAGE_LINE = /^[+-]\s*(?:-\s+)?(?:image|repository|tag):/;

export function deliveryDangers(items: ChangeItem[]): string[] {
  return items.flatMap(dangersOf);
}

/** The Delivery dangers one item carries, a line each; empty where it carries none. */
export function dangersOf(i: ChangeItem): string[] {
  const at = `${i.what} in ${i.where}`;
  if (i.adapter === "project" || i.adapter === "secrets") return [`${at}: ${i.adapter === "project" ? "the AppProject an app runs under" : "the secret stores it reads"}`];
  if (i.adapter === "terraform") return DANGER_TERRAFORM.test(i.what) ? [`${at}: a role, identity, lock, key or cluster`] : [];
  // A Vercel build's commits each passed their own landing: nothing a subject says is read.
  if (i.adapter === "vercel") return [];
  if (i.adapter === "vercel-config") {
    const out: string[] = [];
    for (const line of i.detail ?? []) {
      const header = VERCEL_HEADER_GONE.exec(line)?.[1];
      if (header && SECURITY_HEADERS.includes(header.toLowerCase())) out.push(`${at}: removes or changes the security header ${header}`);
      // A destination with a scheme is on another origin, so the product's domain would proxy to someone else.
      const to = VERCEL_REWRITE_SET.exec(line)?.[1];
      if (to && /^https?:\/\//i.test(to)) out.push(`${at}: rewrites to another origin, ${to}`);
    }
    // The legacy `routes` can carry any header, proxy or redirect, so a change to it counts whole, once.
    if ((i.detail ?? []).some((l) => VERCEL_ROUTES.test(l))) out.push(`${at}: changes vercel.json's routes, which can set headers and proxy to another origin`);
    return out;
  }
  if (i.adapter === "vercel-env") return [`${at}: variables changed in Vercel outside any landing, which the build takes`];
  // A raised request names containers, never a privilege; the room it needs is the ops manager's (AFK-9593).
  if (i.adapter === "requests") return [];
  if (i.adapter === "workload") {
    const kind = kindOf(i);
    if (kind && DANGER_KINDS.includes(kind)) return [`${at}: a ${kind}, which carries the fence`];
    if (holdsFence(i) && (i.detail ?? []).some((l) => IMAGE_SET.test(l))) return [`${at}: a new image on a workload that holds the fence`];
    if (i.what === DOOR_PROXY && (i.detail ?? []).some((l) => IMAGE_LINE.test(l))) return [`${at}: sets the door's proxy image, which holds the fence`];
  }
  const said = (i.detail ?? []).find((l) => DANGER_DETAIL.test(l));
  if (said) return [`${at}: names ${DANGER_DETAIL.exec(said)![1]}`];
  const cap = (i.detail ?? []).find((l) => CAPABILITY_LINE.test(l.trim()));
  return cap ? [`${at}: names ${cap.trim().replace(/^[+-]\s*-\s*/, "").replace(/"/g, "")}, a capability`] : [];
}

/** A workload item's kind, `StatefulSet` of `StatefulSet/openbao`; null where it names none. */
const kindOf = (i: ChangeItem): string | null => /^([A-Za-z]+)\//.exec(i.what)?.[1] ?? null;

/**
 * The Delivery dangers that put a production delivery on the user's card
 * (AFK-5516; the Security standard's *Staging, promotion and rollback*): read
 * on every delivery to a target whose place stands on the production rung
 * under a `deliver:` line without `ask`, whoever delivers it, since a line
 * with `ask` puts every one on the card already. A staging target and one
 * with no rung read none: a widening there shows again in production's change
 * set for the same commit. Empty where nothing is read or none shows.
 */
export function productionDangers(rule: Pick<DeliveryRule, "ask">, target: Pick<DeliveryTarget, "spec">, items: ChangeItem[]): string[] {
  if (rule.ask || target.spec.place?.rung !== "production") return [];
  return deliveryDangers(items);
}

/** What a change set destroys, a line each, as a card words it (AFK-5511, AFK-8360). */
export function destroys(items: ChangeItem[]): string[] {
  return destructiveItems(items).map((i) => `${i.what} in ${i.where} is destructive`);
}

/**
 * What holds data (AFK-9439; the Security standard's *Staging, promotion and
 * rollback*, decision 5 of AFK-9415's plan): a volume or its claim, the
 * resources a database operator runs (CloudNativePG's `Cluster`, its
 * `Database`, its backups) and a volume's snapshot; in Terraform a storage
 * account, bucket, container or share, a key vault or key, a disk, a
 * database or its server, and a backup or its vault. Matched loosely, so a
 * near kind reads as holding data rather than slipping past.
 */
const DATA_KINDS = ["PersistentVolumeClaim", "PersistentVolume", "Cluster", "Database", "Backup", "ScheduledBackup", "VolumeSnapshot"];
const DATA_TERRAFORM =
  /(storage_account|storage_container|storage_bucket|storage_share|s3_bucket|_bucket\b|key_vault|kms_key|_disk\b|managed_disk|ebs_volume|efs_file_system|_database|db_instance|rds_cluster|_sql_|postgresql|mysql|cosmosdb|dynamodb_table|redis|backup|recovery_services_vault|_snapshot)/i;
/** A dropped object's detail naming a claim it deletes with it (`droppedClaims` in `helm.ts`, AFK-5430). */
const DELETES_CLAIM = /^deletes claim /;

/**
 * Whether an item deletes something that holds data: never proven by
 * staging, which holds none of production's data, so always the user's
 * under `ask-data` but on a staging step, which holds fixtures alone
 * (AFK-9875). A migration marked destructive drops or rewrites the
 * product's own data (AFK-9415's answer, 23 Nov 2026); a Terraform replace
 * deletes the resource before making another.
 */
export function deletesData(i: ChangeItem): boolean {
  if (i.adapter === "migration") return !!i.destructive;
  if (i.adapter === "terraform") return !!i.destructive && DATA_TERRAFORM.test(i.what);
  if (i.adapter !== "workload" || i.to !== null) return false;
  const kind = kindOf(i);
  return (!!kind && DATA_KINDS.includes(kind)) || (i.detail ?? []).some((l) => DELETES_CLAIM.test(l));
}

/** What a change set deletes that holds data, a line each, worded as row W7 of AFK-9415's plan (AFK-9443). */
export function dataDeletes(target: string, items: ChangeItem[]): string[] {
  return items.filter(deletesData).map((i) => `${target} would delete ${i.what} in ${i.where}, which holds data`);
}

/**
 * The namespace the cluster-base bundle runs CloudNativePG's operator and its
 * Barman Cloud plugin in (AFK-9878): the instance manager updates nowhere in
 * place, so an upgrade of either, or a change to its Deployment, can roll
 * every Cluster's instances.
 */
const DATA_OPERATOR_NAMESPACE = "cnpg-system";
/**
 * An ObjectStore's changed line the Barman Cloud plugin reads only at each
 * backup, never in the pod hook that builds the sidecar (AFK-9878): each key
 * whole with its colon, so `retentionPolicyIntervalSeconds:` still counts.
 */
const BACKUP_TIME_LINE = /^[-+]\s*(?:-\s+)?(?:retentionPolicy|compression|maxParallel|jobs):/;

/**
 * Whether an item restarts a data store (AFK-9439): a change to a running
 * StatefulSet, whose pods a change to its template replaces, or to the
 * spec a database operator reads (CloudNativePG's `Cluster`). The ops
 * manager read these by hand before (AFK-9108); a diff's detail holds no
 * context to tell the template from the rest, so any change counts.
 * So does any change in the operator's namespace, its releases' upgrades
 * included, and a change to an ObjectStore, whose sidecar settings the
 * plugin builds into each instance's pod, unless every line it changes is
 * one the plugin reads only at a backup (AFK-9878).
 */
export function restartsDataStore(i: ChangeItem): boolean {
  if (i.adapter !== "workload" || i.from === null || i.to === null) return false;
  const kind = kindOf(i);
  return kind === "StatefulSet" || kind === "Cluster" || i.where === DATA_OPERATOR_NAMESPACE || changesSidecar(i);
}

/** Whether an ObjectStore's change can reach the sidecar: any but one whose every line the plugin reads only at a backup, an item with no lines failing closed. */
const changesSidecar = (i: ChangeItem) => kindOf(i) === "ObjectStore" && !((i.detail ?? []).length > 0 && i.detail!.every((l) => BACKUP_TIME_LINE.test(l)));

/** What a change set restarts of a data store, a line each. */
export function dataStoreRestarts(items: ChangeItem[]): string[] {
  return items.filter(restartsDataStore).map((i) => `${i.what} in ${i.where} restarts a data store`);
}

/** What a raised request names, a line each (AFK-9593): staging's room never proves production's. */
export function requestRaises(items: ChangeItem[]): string[] {
  return items.filter((i) => i.adapter === "requests").map((i) => `${i.what} in ${i.where} raises its requests: ${(i.detail ?? []).join("; ")}`);
}

/** A glob over a whole string, `*` any run of characters. */
const globOf = (glob: string, anywhere = false) => new RegExp(`${anywhere ? "" : "^"}${glob.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}${anywhere ? "" : "$"}`);

/**
 * An item's kind and name as a `changes` pattern reads them (AFK-9593): a
 * workload's or a raised request's `Kind/name`, a Terraform address's
 * resource type and name (`module.cell.azurerm_lb.main[0]` reads
 * `azurerm_lb` and `main`), and anything else as no kind and its `what`.
 */
function partsOf(i: ChangeItem): { kind: string | null; name: string } {
  if (i.adapter === "workload" || i.adapter === "requests") {
    const m = /^([A-Za-z]+)\/(.+)$/.exec(i.what);
    if (m) return { kind: m[1], name: m[2] };
  }
  if (i.adapter === "terraform") {
    const parts = i.what.replace(/\[[^\]]*\]/g, "").split(".");
    if (parts.length >= 2) return { kind: parts[parts.length - 2], name: parts[parts.length - 1] };
  }
  return { kind: null, name: i.what };
}

/** The values keys a release's line names where its stored values differ (`reuseItem`), or null where it names none. */
function keysOf(i: ChangeItem): string[] | null {
  const m = i.adapter === "workload" && i.to ? /which differ at (.+)$/.exec(i.to) : null;
  return m ? m[1].split(",").map((k) => k.trim()).filter(Boolean) : null;
}

/** Whether a `changes` pattern names an item: every field it gives holds. A key list cut at `and N more` holds for any key, failing closed. */
export function patternMatches(p: ChangePattern, i: ChangeItem): boolean {
  if (p.kind === undefined && p.name === undefined && p.key === undefined && p.line === undefined) return false;
  const { kind, name } = partsOf(i);
  if (p.kind !== undefined && (kind === null || !globOf(p.kind).test(kind))) return false;
  if (p.name !== undefined && !globOf(p.name).test(name)) return false;
  if (p.key !== undefined) {
    const keys = keysOf(i);
    const key = globOf(p.key);
    if (!keys || !keys.some((k) => /^and \d+ more$/.test(k) || key.test(k))) return false;
  }
  if (p.line !== undefined && !(i.detail ?? []).some((l) => globOf(p.line!, true).test(l))) return false;
  return true;
}

/** A pattern as a reason names it: `kind Service, line LoadBalancer`. */
export const patternWords = (p: ChangePattern) =>
  (["kind", "name", "key", "line"] as const)
    .filter((f) => p[f] !== undefined)
    .map((f) => `${f} ${p[f]}`)
    .join(", ");

/** The items a step's `changes` patterns name, each with the first pattern that names it. */
export function keptItems(patterns: ChangePattern[], items: ChangeItem[]): { item: ChangeItem; pattern: ChangePattern }[] {
  return items.flatMap((item) => {
    const pattern = patterns.find((p) => patternMatches(p, item));
    return pattern ? [{ item, pattern }] : [];
  });
}

/**
 * Whose approval a kept change's stored words name: no reader (AFK-14591),
 * since each reader's cut words it, as `approvalWorded` in
 * `approval-words.ts` reads these words. Held here rather than imported, so
 * this guardrail file imports no unlisted module.
 */
const STORED_WHOSE = "a Production approver's";

/**
 * What a step's `changes` patterns keep for the user, a line each, worded as
 * row W7 of AFK-9415's plan words a data delete (AFK-9593): no staging proof
 * and no role's verdict lifts one. Stored once on the Delivery for every
 * reader, so it names none (`STORED_WHOSE`, AFK-14591).
 */
export function keptChanges(target: string, patterns: ChangePattern[], items: ChangeItem[]): string[] {
  const verb = (i: ChangeItem) => (i.from === null ? "add" : i.to === null ? "delete" : "change");
  return keptItems(patterns, items).map(({ item, pattern }) => `${target} would ${verb(item)} ${item.what} in ${item.where}, which the chain keeps for ${STORED_WHOSE} approval (${patternWords(pattern)})`);
}

/**
 * The step's `changes` gate as row W1 of AFK-9415's plan words a gate
 * (AFK-9593): a line it informs with, never one that refuses, since the card
 * the judge puts up is what a kept change waits on. Stored once in the
 * judgement, so it names no reader (AFK-14591): Releases words it for each.
 * Null where the step names no patterns.
 */
export function keptLine(patterns: ChangePattern[], items: ChangeItem[]): EvidenceItem | null {
  if (patterns.length === 0) return null;
  const kept = keptItems(patterns, items);
  const label =
    kept.length === 0
      ? `no change needs ${STORED_WHOSE} approval`
      : kept.length === 1
        ? `${STORED_WHOSE} approval: ${kept[0].item.what} in ${kept[0].item.where}`
        : `${kept.length} of ${items.length} changes need ${STORED_WHOSE} approval`;
  const detail = kept.map(({ item, pattern }) => `${item.what} in ${item.where}: needs ${STORED_WHOSE} approval (${patternWords(pattern)})`);
  return { key: "changes", label, met: kept.length === 0, overridable: false, informs: true, ...(detail.length ? { detail } : {}) };
}

/** A step's `changes` patterns, read from its chain's step for the target; none where it names none. */
export function stepPatterns(chain: Pick<ChainJudgement, "chain"> | null | undefined, target: string): ChangePattern[] {
  const step = chain?.chain.spec.steps.find((s) => s.target === target);
  return (step?.gates ?? []).flatMap((g) => (g.gate === "changes" ? g.match : []));
}

/**
 * The items of a production change set staging could prove (AFK-9439):
 * each that would ask someone under the target's line (AFK-9443), but a
 * delete of something that holds data, which nothing proves. A Delivery
 * danger asks under every line; a destroy only under `ask`,
 * `ask-destructive`, `ask-data` and `ask-security`; a restart of a data store
 * only under `ask`, `ask-data` and `ask-security`. So a restart under a bare
 * line asks nobody, and adds nothing to the `shown on` gate. Empty off the
 * production rung, whose own change set no step before reads.
 */
export function provable(rule: Pick<DeliveryRule, "ask" | "askDestructive" | "askData" | "askSecurity">, target: Pick<DeliveryTarget, "spec">, items: ChangeItem[]): ChangeItem[] {
  if (target.spec.place?.rung !== "production") return [];
  const everything = rule.ask || rule.askData || rule.askSecurity;
  const destroys = everything || rule.askDestructive;
  return items.filter((i) => !deletesData(i) && ((destroys && i.destructive) || (everything && restartsDataStore(i)) || dangersOf(i).length > 0));
}

/** A delivered delivery of the staging step, as the proof reads it. */
export interface StagingShowing {
  id: string;
  version: string;
  changes: ChangeItem[];
}

/**
 * What the proof reads of the staging step before a production step: the
 * staging target, its delivered deliveries after the version production
 * runs up to the one promoted, newest first (AFK-9415's answer, 23 Nov
 * 2026: staging still runs what it took at an earlier commit of the range),
 * and whether a soak or watch the production step reads after it passed.
 */
export interface StagingRead {
  staging: string;
  deliveries: StagingShowing[];
  /** A soak, a `targets` soak or a `watched` gate on the production step reads the staging step. */
  reads: boolean;
  /** Each of those lines is met, and none by an override. */
  passed: boolean;
}

/**
 * One provable item's reading: the staging delivery that showed it
 * identically, or why none did. `terraform` (AFK-9443): a Terraform item
 * keeps no values (`resourceItem`), so no two can be read as identical, and
 * staging proves none of them.
 */
export interface ItemProof {
  item: ChangeItem;
  shownBy: string | null;
  why: "absent" | "differs" | "terraform" | null;
}

/** The proof of a production change set (AFK-9439); `read` null where the target has no staging step just before it. */
export interface StagingProof {
  read: StagingRead | null;
  items: ItemProof[];
}

/** An item's object: the same adapter and address, `where` aside. */
const objectOf = (i: ChangeItem) => JSON.stringify([i.adapter, i.what]);
/** An item's direction: made, gone, or changed, and for Terraform which verb. */
const directionOf = (i: ChangeItem) => `${i.from === null ? "+" : i.to === null ? "-" : "~"}${i.adapter === "terraform" ? (i.to ?? "") : ""}${i.destructive ? "!" : ""}`;

/**
 * Whether two items are identical as staging's proof reads them (the
 * Security standard's *Proven on staging*): the same adapter, object or
 * resource address, direction and detail lines; only `where`, the
 * namespace or cluster, may differ. Strict (AFK-9415's answer): a cell's
 * name inside an address or a registry host inside a line differs.
 */
export function sameItem(a: ChangeItem, b: ChangeItem): boolean {
  return objectOf(a) === objectOf(b) && directionOf(a) === directionOf(b) && JSON.stringify(a.detail ?? []) === JSON.stringify(b.detail ?? []);
}

/**
 * Read each provable item of a production change set against the staging
 * step's deliveries (AFK-9439): the newest delivery that touched its object
 * says whether staging ran it identically, so a later change to the same
 * object on staging leaves an earlier identical one unshown. A Terraform
 * item is never shown (AFK-9443): it carries no values to compare.
 */
export function proveOnStaging(items: ChangeItem[], read: StagingRead | null): StagingProof {
  return {
    read,
    items: items.map((item) => {
      if (item.adapter === "terraform") return { item, shownBy: null, why: "terraform" as const };
      const last = read?.deliveries.find((d) => d.changes.some((c) => objectOf(c) === objectOf(item)));
      if (!last) return { item, shownBy: null, why: "absent" as const };
      const there = last.changes.filter((c) => objectOf(c) === objectOf(item));
      return there.some((c) => sameItem(c, item)) ? { item, shownBy: last.id, why: null } : { item, shownBy: null, why: "differs" as const };
    }),
  };
}

/** Whether staging proved an item: shown identically, and the soak or watch read after the step passed. */
export function proven(proof: StagingProof | null | undefined, item: ChangeItem): boolean {
  if (!proof?.read?.reads || !proof.read.passed) return false;
  return proof.items.some((p) => p.item === item && p.shownBy !== null);
}

/** The production step's lines that read the staging step after it (AFK-9439): its soak, own or the policy's, a `targets` soak, and `watched`. */
const READS_STAGING = (key: string) => key === "soak" || key.startsWith("soak:") || key === "targets" || key === "watched";

/** Whether a soak or watch the production step reads after its staging step is there, and passed with no override. */
export function stagingSoaked(evidence: EvidenceItem[]): { reads: boolean; passed: boolean } {
  const lines = evidence.filter((e) => READS_STAGING(e.key));
  return { reads: lines.length > 0, passed: lines.length > 0 && lines.every((e) => e.met && !e.override) };
}

/**
 * The step's `shown on ⟨staging⟩` gate, worded as row W1 of AFK-9415's plan:
 * one per staging step, its lines one per provable change. Met where every
 * change was shown and the soak or watch after staging passed. It informs:
 * it never refuses a confirming call, since the card the judge puts up is
 * what an unproven change waits on. Null where the step has no staging step
 * just before it, or nothing provable.
 */
export function shownLine(proof: StagingProof): EvidenceItem | null {
  const read = proof.read;
  if (!read || proof.items.length === 0) return null;
  const m = proof.items.length;
  const n = proof.items.filter((p) => p.shownBy !== null).length;
  // A Terraform change is never compared (AFK-9443): staging may have run it, so it is counted apart from what is only here.
  const k = proof.items.filter((p) => p.why === "terraform").length;
  const j = m - n - k;
  const at = (i: ChangeItem) => `${i.what} in ${i.where}`;
  const rest = [j ? `${j} only here` : "", k ? `${k} not compared` : ""].filter(Boolean).join(", ");
  const label = n === m && read.deliveries[0] ? `every change shown on ${read.staging} at ${read.deliveries[0].id.slice(0, 8)}` : `${n} of ${m} changes shown on ${read.staging}; ${rest}`;
  const detail = proof.items.map((p) =>
    p.shownBy !== null
      ? `${at(p.item)}: shown on ${read.staging}`
      : p.why === "terraform"
        ? `${at(p.item)}: not compared (a Terraform change keeps no values to compare)`
        : `${at(p.item)}: only here (${p.why === "differs" ? "differs from staging's" : "not in staging's change set"})`,
  );
  return { key: `shown:${read.staging}`, label, met: n === m && read.reads && read.passed, overridable: false, informs: true, detail };
}

/** Who gives a verdict on what staging didn't prove, in place of the user's card (AFK-9443). */
export type VerdictJudge = "security_lead" | "ops_manager";

/** A verdict a change set needs: whose, and the lines it reads, a line each as the gate words them. */
export interface VerdictAsk {
  judge: VerdictJudge;
  lines: string[];
}

/**
 * Where a verdict on exactly this change set stands (AFK-9443): `approved`
 * and `declined` name the rule it rests on; `waiting`, asked or not yet,
 * covers a widen whose amendment the user hasn't answered.
 */
export interface VerdictStanding {
  judge: VerdictJudge;
  state: "approved" | "declined" | "waiting";
  rule: string | null;
  why: string | null;
}

/** A judge as a gate and a refusal name it. */
export const JUDGE_WORD: Record<VerdictJudge, string> = { security_lead: "the Security lead", ops_manager: "the ops manager" };

/**
 * Why a change set is a person's at its turn, beyond an `ask` that reserves
 * every delivery (the turn phase's card, AFK-5511, AFK-5516, AFK-8360,
 * AFK-9439): `rollback`, a rollback's destroys and dangers; `dangers`, a
 * production delivery's Delivery dangers; `destructive`, what a line with
 * `ask-destructive` reserves; and on an `ask-data` line, only what staging
 * didn't prove, with `provedWhy` saying what staging proved. afk's promotion
 * reads the same before it confirms (AFK-9440), so it never confirms what
 * the turn would card.
 *
 * From AFK-9443, on an `ask-data` line what staging didn't prove goes to a
 * role's verdict (`verdicts`) rather than to the user: a Delivery danger to
 * the Security lead, on a production step and on a staging step, where
 * nothing before it proves one; a destroy or a restart of a data store to
 * the ops manager where afk asks, so no role judges its own act, and to the
 * user as before where a session asks. On an `ask-security` line every
 * change goes to the Security lead's, a rollback's included (AFK-11116),
 * whose destroys and dangers then still wait for the user. A delete of something that holds data
 * (`deletes`) stays the user's on both, and a person's own press is the
 * user's yes, so it asks no role. On an `ask-data` line's staging step,
 * which holds fixtures alone, a destroy and a data delete ask nobody
 * (AFK-9875), and only a Delivery danger asks.
 */
export function personsReasons(
  rule: Pick<DeliveryRule, "ask" | "askDestructive" | "askData" | "askSecurity">,
  target: Pick<DeliveryTarget, "name" | "spec">,
  items: ChangeItem[],
  rollsBack: boolean,
  proof: StagingProof | null | undefined,
  asker: Pick<DeliveryAsker, "job" | "person"> | null = null,
  patterns: ChangePattern[] = [],
): PersonsReasons {
  const rollback = rollsBack ? rollbackCardReasons(items) : [];
  // A production delivery that no `ask` reserves goes with no card only where its change set shows none of the Security standard's Delivery dangers (AFK-5516).
  let dangers = rollsBack ? [] : productionDangers(rule, target, items);
  // What an `ask-destructive` line reserves to the user; a rollback's own reasons already name it (AFK-8360).
  let destructive = rule.askDestructive && !rollsBack ? destroys(items) : [];
  let restarts: string[] = [];
  let deletes: string[] = [];
  let requests: string[] = [];
  // What the step's `changes` patterns keep for the user (AFK-9593), on every line, a rollback's included: nothing staging ran and no verdict lifts it.
  const kept = keptChanges(target.name, patterns, items);
  const verdicts: VerdictAsk[] = [];
  let provedWhy = "";
  const rung = target.spec.place?.rung ?? null;
  const byPerson = !!asker?.person;
  // A delete of something that holds production data is the user's on every line (AFK-9443, decision 5 of AFK-9415's plan): a bare line asks it too.
  if (!rule.ask && !rule.askDestructive && !rule.askData && !rule.askSecurity && !rollsBack && rung === "production") deletes = dataDeletes(target.name, items);
  if (rule.askSecurity) {
    const asked = securityAsks(target.name, items, { back: rollsBack ? rollback : null, byPerson });
    deletes = asked.deletes;
    dangers = asked.dangers;
    verdicts.push(...asked.verdicts);
  }
  // An `ask-data` line (AFK-9439): what staging proved asks nobody, a data delete always asks the user, and the rest goes to a verdict (AFK-9443).
  if (rule.askData && !rollsBack) {
    // A staging step holds fixtures alone (AFK-9875): its destroys and data deletes ask nobody, so a data delete's dangers are read with the rest.
    const staged = rung === "staging";
    const unproven = items.filter((i) => (staged || !deletesData(i)) && !proven(proof, i));
    deletes = staged ? [] : dataDeletes(target.name, items);
    const danger = rung === "production" || staged ? deliveryDangers(unproven) : [];
    // A raised request is never proven (AFK-9593): staging's room says nothing of production's.
    const raises = rung === "production" ? requestRaises(items) : [];
    const destroyed = staged ? [] : destroys(unproven);
    const operational = [...destroyed, ...(rung === "production" ? dataStoreRestarts(unproven) : []), ...raises];
    if (byPerson) {
      dangers = danger;
      destructive = destroyed;
      restarts = rung === "production" ? dataStoreRestarts(unproven) : [];
      requests = raises;
    } else {
      dangers = [];
      if (danger.length) verdicts.push({ judge: "security_lead", lines: danger });
      // The ops manager judges an operational change only where afk asks, so it never judges its own act; a session's waits for the user, as before.
      if (rung === "production" && asker?.job === AFK_PROMOTION_JOB && operational.length) verdicts.push({ judge: "ops_manager", lines: operational });
      else {
        destructive = destroyed;
        restarts = rung === "production" ? dataStoreRestarts(unproven) : [];
        requests = raises;
      }
    }
    const asking = provable(rule, target, items);
    const shown = asking.filter((i) => proven(proof, i));
    if (shown.length && proof?.read) provedWhy = `; proven on ${proof.read.staging}, so it asked nobody: ${shown.map((i) => `${i.what} in ${i.where}`).join("; ")}`;
    else if (asking.length && !proof?.read) provedWhy = `; ${target.name} has no staging step just before it, so staging proved none of its changes`;
  }
  return { rollback, dangers, destructive, restarts, deletes, requests, kept, verdicts, provedWhy };
}

/**
 * What an `ask-security` line asks of a change set (AFK-9443): every change
 * to the Security lead, but a data delete, which stays the user's; a
 * person's press is their own yes, so it shows the lines on their Delivery
 * instead. A rollback's too (AFK-11116), on top of its own reasons
 * (`back`, null on a forward change), which name a data delete among its
 * destroys, so it isn't named twice.
 */
function securityAsks(target: string, items: ChangeItem[], { back, byPerson }: { back: string[] | null; byPerson: boolean }): { deletes: string[]; dangers: string[]; verdicts: VerdictAsk[] } {
  const deletes = back ? [] : dataDeletes(target, items);
  const lines = items.filter((i) => !deletesData(i)).flatMap((i) => (dangersOf(i).length ? dangersOf(i) : [`${i.what} in ${i.where}`]));
  if (byPerson) return { deletes, dangers: lines.filter((l) => !back?.includes(l)), verdicts: [] };
  return { deletes, dangers: [], verdicts: lines.length ? [{ judge: "security_lead", lines }] : [] };
}

/** Why a change set is a person's at its turn, as `personsReasons` reads it. */
export interface PersonsReasons {
  rollback: string[];
  dangers: string[];
  destructive: string[];
  restarts: string[];
  deletes: string[];
  /** Raised CPU or memory requests an `ask-data` line's production step keeps for the user where no role judges them (AFK-9593). */
  requests: string[];
  /** What the step's `changes` patterns keep for the user, on every line (AFK-9593), worded as row W7. */
  kept: string[];
  verdicts: VerdictAsk[];
  provedWhy: string;
}

/** Why a rollback's change set is a person's (AFK-5511): what it destroys and the dangers it carries; empty where neither. */
export function rollbackCardReasons(items: ChangeItem[]): string[] {
  return [...destroys(items), ...deliveryDangers(items)];
}

/**
 * Why afk's own rollback may not go, or null where it may (AFK-5511, the ops
 * manager's terms): afk delivers only a rollback, only to the version the
 * target ran just before the one it rolls back over, never over a rollback
 * of its own, and never across a destructive migration that delivery ran.
 */
export function afkRollbackRefusal(target: string, version: string, back: RollbackFacts | null, evidence: EvidenceItem[] = []): string | null {
  const v = version.slice(0, 7);
  if (!back) return `afk delivers ${target} only a rollback, and ${v} isn't one: it isn't a version ${target} ran before what it runs now`;
  const over = back.over.version.slice(0, 7);
  if (back.over.job === AFK_ROLLBACK_JOB) return `${over} on ${target} is afk's own rollback, and afk never rolls back a rollback of its own: that is the ops manager's`;
  if (back.before !== version) {
    return `afk rolls ${target} back only to the version it ran just before ${over}${back.before ? `, which is ${back.before.slice(0, 7)}` : ", and it ran none"}, not ${v}`;
  }
  const migrations = destructiveItems(back.over.changes).filter((i) => i.adapter === "migration");
  if (migrations.length) {
    return `the delivery of ${over} ran ${migrations.map((m) => m.what).join(", ")}, destructive, so rolling ${target} back to ${v} could lose what it changed: afk doesn't roll back across a destructive migration`;
  }
  return pastMarkOrFloor(target, evidence);
}

/**
 * Why afk's own rollback may not go past what its evidence read, or null:
 * past a store step's `oldest` (AFK-2607, the ops manager's answer), or past
 * a floor the chain step declares (AFK-11123). No person reads afk's own
 * rollback, so it never goes past either.
 */
function pastMarkOrFloor(target: string, evidence: EvidenceItem[]): string | null {
  const store = tooOldLine(evidence);
  const floors = crossedFloors(evidence);
  const forward = `so the ops manager rolls ${target} forward, or puts a rollback to the user`;
  if (store) return `${store.label}${store.detail?.length ? ` (${store.detail.join("; ")})` : ""}: afk doesn't roll back past a store step's oldest, ${forward}`;
  return floors.length ? `${floors.map((f) => f.label).join("; ")}: afk doesn't roll back past a declared floor, ${forward}` : null;
}

/** A hub's `store` line, unmet (AFK-2607): the release is too old for the store it would run on. Null where there is none, or it is met. */
const tooOldLine = (evidence: EvidenceItem[]): EvidenceItem | null => evidence.find((e) => e.key === "store" && !e.met) ?? null;

/** One unmet step as a `store` line's detail says it. */
function unmetWords(s: UnmetStep, lacking: string): string {
  if (s.oldest === "unread") return `${s.step}: git couldn't read its mark, so it counts as unmet`;
  return `${s.step} contracts what releases before ${s.oldest} read or write${s.why ? ` (${s.why})` : ""}, and afk ${lacking} lacks ${s.oldest}`;
}

/**
 * A hub delivery's store lines (AFK-2607), from the marks of the store's
 * steps (AFK-2024) as `storeSteps` reads them: each informs, so neither
 * refuses a confirming call. `store`, whether the delivered release runs on
 * every step the store has run, from every release the hub delivered;
 * unmet, the hub breaks until it moves forward again. `store:roll`, only
 * where the release adds a step whose `oldest` the running release lacks:
 * the running pods break for the length of the roll, and once the step
 * has run that release is no rollback. `unread` says why the commits
 * couldn't be read, and then `store` reads as unmet.
 */
export function storeLines(target: string, read: StoreSteps | { unread: string }): EvidenceItem[] {
  if ("unread" in read) return [{ key: "store", label: `${target}'s store steps couldn't be read, so this release counts as too old for its store`, met: false, overridable: false, informs: true, detail: [read.unread] }];
  const to = read.to.slice(0, 7);
  const lines: EvidenceItem[] = [];
  if (read.after === null) {
    lines.push({ key: "store", label: `git couldn't read the steps ${target}'s store has run, so afk ${to} counts as too old for it`, met: false, overridable: false, informs: true });
  } else if (read.after.length) {
    lines.push({
      key: "store",
      label: `afk ${to} is too old for ${target}'s store: ${read.after.length} step${read.after.length === 1 ? "" : "s"} it has run contract${read.after.length === 1 ? "s" : ""} what afk ${to} still reads or writes, so ${target} breaks until it moves forward again`,
      met: false,
      overridable: false,
      informs: true,
      detail: read.after.map((s) => unmetWords(s, to)),
    });
  } else {
    lines.push({ key: "store", label: `afk ${to} runs on every step ${target}'s store has run, by the marks of the ${read.ran} afk release${read.ran === 1 ? "" : "s"} it delivered`, met: true, overridable: false, informs: true });
  }
  if (read.from && read.roll.length) {
    const from = read.from.slice(0, 7);
    lines.push({
      key: "store:roll",
      label: `afk ${from}, which ${target} runs, is too old for ${read.roll.length} step${read.roll.length === 1 ? "" : "s"} afk ${to} adds, so its pods break for the length of the roll, and once ${read.roll.length === 1 ? "it has" : "they have"} run, ${from} is no rollback for ${target}`,
      met: false,
      overridable: false,
      informs: true,
      detail: read.roll.map((s) => unmetWords(s, from)),
    });
  }
  return lines;
}

/**
 * The `store` line as a reason the delivery is the user's (AFK-2607, the
 * ops manager's answer): on the production rung alone, where it joins a
 * rollback's reasons, so a session's delivery of a release too old for the
 * store goes on the user's card and afk's promotion holds for a person.
 * On staging and a rehearsal it only warns. Empty where nothing is too old.
 */
export function storeCardReasons(target: Pick<DeliveryTarget, "spec">, evidence: EvidenceItem[]): string[] {
  const line = target.spec.place?.rung === "production" ? tooOldLine(evidence) : null;
  return line ? [`${line.label}${line.detail?.length ? `: ${line.detail.join("; ")}` : ""}`] : [];
}

/** The newest call of `tool` on `step` that passed and ended at or after `since`, or null (AFK-8983): asked for that call alone, however many calls came after it. */
export type PassedCall = (tool: string, step: string, since: Date) => Promise<ToolCall | null>;

/**
 * Why a change set with destructive migrations may not go yet, or null where
 * its evidence is on record (AFK-636). Its backup and rehearsal are declared
 * tools (AFK-991), and their calls on this step the evidence; `passedCall` is
 * read only where a migration is destructive.
 */
export async function migrationRefusal(target: DeliveryTarget, items: ChangeItem[], schedule: OpsSchedule, passedCall: PassedCall, at = new Date()): Promise<string | null> {
  const destructive = destructiveItems(items).filter((i) => i.adapter === "migration");
  if (destructive.length === 0) return null;
  const names = destructive.map((d) => d.what).join(", ");
  const m = target.spec.kind === "kubernetes" ? target.spec.migrations : null;
  if (!m?.backup || !m.rehearsal) {
    return `${names} ${destructive.length === 1 ? "is" : "are"} destructive, and ${target.name} names no backup and rehearsal tools to require first; set_target names them`;
  }
  if (!schedule.rehearsalMs) return `${names} ${destructive.length === 1 ? "is" : "are"} destructive, and the Ops policy's ops-schedule names no \`rehearsal:\` period to judge a rehearsal by`;
  const passed = (name: string, since: Date) => passedCall(name, target.name, since);
  const windowStart = windowOpenedAt(schedule, at) ?? new Date(at.getTime() - 24 * 3_600_000);
  if (!(await passed(m.backup, windowStart))) {
    return `${names} ${destructive.length === 1 ? "is" : "are"} destructive, and no \`${m.backup}\` has passed since ${utcWords(windowStart)} (the open promotion window, or the last 24 hours): call the backup tool first, then deliver again`;
  }
  const rehearsedSince = new Date(at.getTime() - schedule.rehearsalMs);
  if (!(await passed(m.rehearsal, rehearsedSince))) {
    return `${names} ${destructive.length === 1 ? "is" : "are"} destructive, and no \`${m.rehearsal}\` has passed since ${utcWords(rehearsedSince)} (the policy's rehearsal period): call the rehearsal tool first`;
  }
  return null;
}

/**
 * Whether a target that moved while a delivery executed moved only toward
 * what was judged (AFK-1273): every change it still reads is one the judged
 * set makes, to the same end. A change it never judged, or one now headed
 * somewhere else, means something other than this delivery moved it.
 */
export function onJudgedPath(now: ChangeItem[], judged: ChangeItem[]): boolean {
  const key = (i: ChangeItem) => JSON.stringify([i.adapter, i.what, i.where, i.to]);
  const judgedKeys = new Set(judged.map(key));
  return now.every((i) => judgedKeys.has(key(i)));
}

/** How long a person's Accept of a delivery card covers a retry of exactly it (AFK-3125). */
export const ACCEPT_REUSE_MS = 7 * 24 * 3_600_000;

/**
 * The earlier delivery whose card Accept covers this one (AFK-3125), or null.
 * A retry asks the user nothing new where all of these hold, read from the
 * store's records alone: an earlier delivery to the target, at the same
 * version and with the same change set text, records when a person accepted
 * its card (`acceptedAt`, which only the carded path writes: a stored card's
 * answer time, or a live card's yes) under the same `deliver:` line, and
 * ended failed or interrupted; nothing was delivered to the target since;
 * and the Accept is under `ACCEPT_REUSE_MS` old. `earlier` is the target's
 * deliveries newest first, this one left out. A retry that reused an Accept
 * records no `acceptedAt` of its own, so the window runs from the person's
 * yes however often it is retried.
 */
export function acceptedEarlier(earlier: Delivery[], now: { version: string; changeText: string; rule: DeliveryRule }, at = new Date()): Delivery | null {
  for (const d of earlier) {
    if (d.state === "delivered") return null;
    if (d.state !== "failed" && d.state !== "interrupted") continue;
    if (d.version !== now.version || d.changeText !== now.changeText) continue;
    if (!d.acceptedAt || !d.judgement?.includes(`\`deliver: ${now.rule.text}\``)) continue;
    if (at.getTime() - new Date(d.acceptedAt).getTime() >= ACCEPT_REUSE_MS) continue;
    return d;
  }
  return null;
}

/** Who asks for a delivery: a session (`sessionId`, its `job`), or a person's own press (`person`, AFK-638, their name, and `personId`). */
export interface DeliveryAsker {
  sessionId: string | null;
  job: string | null;
  person?: string | null;
  /** The pressing person's id beside their name (AFK-9669), which the delivery records as who accepted it. */
  personId?: string | null;
}

/**
 * The facts each phase is judged on (AFK-2038). A fact is a getter the phase
 * supplies: `judgeDelivery` reads each at most once, in its own order, and
 * stops at the first refusal, so a refusal never pays for a read after it and
 * which refusal wins is decided here. The judge itself does no I/O.
 *
 * - **evaluate**: before the change set is computed, refused where the
 *   confirming call would be anyway, and where the target is held against
 *   it (AFK-2554): beside a delivery or a tool's call on it, or over another
 *   asker's evaluation whose card waits on the user, which this evaluation
 *   would supersede and void.
 * - **confirm**: the confirming call, before it joins its target's queue.
 * - **turn**: the confirmed delivery's turn on its target's queue, which may
 *   come after a long run of another's: the switch, drift, the evidence and
 *   whether the user's card is needed.
 * - **carded**: after the user accepted that card, which can wait for hours.
 * - **resume**: a delivery a previous lifetime was executing (AFK-1273),
 *   deliberately narrower: the switch and who may deliver are read again, and
 *   the target must have moved only toward what was judged. The judgement it
 *   already had stands, so a card the user accepted isn't put again; its
 *   evidence and migrations were judged when it was confirmed.
 */
export type DeliveryFacts =
  | {
      phase: "evaluate";
      product: Pick<Product, "name">;
      who: DeliveryAsker;
      /** The kill switch's refusal of `what`, or null where it is released. */
      killSwitch: (what: string) => Promise<string | null>;
      target: () => Promise<DeliveryTarget>;
      policy: () => Promise<OpsPolicyReading>;
      /** `reviewedMainRefusal` at the version asked for. */
      reviewedMain: () => Promise<string | null>;
      /** The product's delivery chains, read only for a `publish` target (`publishUngated`). */
      chains: () => Promise<DeliveryChain[]>;
      /** Every hold standing on the target (`target-holds.ts`). */
      holds: () => Promise<Hold[]>;
    }
  | {
      phase: "confirm";
      product: Pick<Product, "name">;
      who: DeliveryAsker;
      /** Whether the change set carried back is the one evaluated. */
      carriedMatches: boolean;
      killSwitch: (what: string) => Promise<string | null>;
      target: () => Promise<DeliveryTarget>;
      policy: () => Promise<OpsPolicyReading>;
      reviewedMain: () => Promise<string | null>;
      chains: () => Promise<DeliveryChain[]>;
    }
  | {
      phase: "turn";
      product: Pick<Product, "name">;
      who: DeliveryAsker;
      /** The rule the confirm phase went on. */
      rule: DeliveryRule;
      target: DeliveryTarget;
      schedule: OpsSchedule;
      /** The judged change set. */
      items: ChangeItem[];
      /** Whether a card can be put to the user from this surface. */
      cardSurface: boolean;
      /** The commit it delivers. */
      version: string;
      /** The target's earlier deliveries, newest first, this one left out: read only where a card would be needed (AFK-3125). */
      earlier: () => Promise<Delivery[]>;
      killSwitch: (what: string) => Promise<string | null>;
      /** Whether the target, read again now, reads a different change set. */
      moved: () => Promise<boolean>;
      toolCalls: PassedCall;
      /**
       * The chain step and hosted targets, judged afresh: a soak may have run out, an override or a verdict arrived (AFK-1002);
       * and staging's proof of the change set (AFK-9439), absent where nothing was provable.
       */
      step: () => Promise<{ chain: ChainJudgement | null; evidence: EvidenceItem[]; proof?: StagingProof | null }>;
      /** Where this version rolls the target back, read from its delivery record (AFK-5511); null where it doesn't. */
      rollback: () => Promise<RollbackFacts | null>;
      /**
       * Where each verdict this change set needs stands (AFK-9443), bound to its digest: read only where the line
       * puts something to a role. Absent where nothing records one, when every verdict reads as waiting.
       */
      verdicts?: (asks: VerdictAsk[]) => Promise<VerdictStanding[]>;
      /**
       * Whose delivery it is, where that isn't `who` (AFK-9443): afk's promotion, evaluated by afk and held for the
       * ops manager's confirming call (AFK-9440), is still afk's act, so the ops manager judges its operational changes.
       */
      asker?: Pick<DeliveryAsker, "job" | "person">;
      at?: Date;
    }
  | {
      phase: "carded";
      rule: DeliveryRule;
      items: ChangeItem[];
      /** The judgement the turn phase put the card on. */
      judgement: string;
      moved: () => Promise<boolean>;
    }
  | {
      phase: "resume";
      product: Pick<Product, "name">;
      target: DeliveryTarget;
      /** The delivery's own job: a session's, or null for a person's press. */
      job: string | null;
      judged: ChangeItem[];
      judgement: string | null;
      killSwitch: (what: string) => Promise<string | null>;
      policy: () => Promise<OpsPolicyReading>;
      /** What the target still reads, once what the previous lifetime left running has settled. */
      now: () => Promise<ChangeItem[]>;
    };

/** Refused, saying why; `killSwitch` where the switch refused it, so a route can say 409. */
export type DeliveryRefusal = { verdict: "refuse"; why: string; killSwitch?: true };
/** The target moved since it was judged: it is evaluated again, and this `judgement` recorded on the superseded one. */
export type DeliveryMoved = { verdict: "moved"; judgement: string };
/**
 * The user's card is needed, on `judgement`. Where no card can be put, the turn phase refuses instead.
 * `dangers` are the Delivery dangers that put a production delivery on it, and `rollback` why a
 * rollback's change set is the user's (AFK-6372); `destructive`, what a delivery an `ask-destructive`
 * line reserves destroys (AFK-8360), or an `ask-data` line's data deletes and unproven destroys;
 * `restarts`, the restarts of a data store an `ask-data` line's staging didn't prove (AFK-9439).
 * `deletes`, the deletes of something that holds data an `ask-data` or `ask-security` line keeps for the
 * user (AFK-9443), worded as row W7 of AFK-9415's plan; `requests`, the raised requests an `ask-data` line's
 * production step keeps for the user where no role judges them (AFK-9593). All empty where an `ask`
 * reserves the target, but `kept`, what the step's `changes` patterns keep for the user on every line (AFK-9593).
 */
export type DeliveryCard = {
  verdict: "card";
  rule: DeliveryRule;
  judgement: string;
  dangers: string[];
  rollback: string[];
  destructive: string[];
  restarts: string[];
  deletes: string[];
  requests: string[];
  kept: string[];
};
/**
 * A role's verdict is needed first (AFK-9443): nothing runs, the delivery stays evaluated, each verdict in
 * `asks` is asked for, and its asker confirms again once each approves. `judgement` is as far as the turn got.
 */
export type DeliveryVerdictWait = { verdict: "verdict"; rule: DeliveryRule; judgement: string; asks: VerdictAsk[] };
/** Nothing changes, so it is recorded as delivered with nothing executed (AFK-3125): the card it would need asks nothing. */
export type DeliveryRecord = { verdict: "record"; rule: DeliveryRule; judgement: string };
/** It goes, under `rule`: before the queue with nothing yet to record, after it with the `judgement` the delivery records. */
export type DeliveryGo<J extends string | null = string> = { verdict: "go"; rule: DeliveryRule; judgement: J };

export type DeliveryVerdict = DeliveryRefusal | DeliveryMoved | DeliveryCard | DeliveryVerdictWait | DeliveryRecord | DeliveryGo<string | null>;

/** The verdicts each phase can reach. */
export type VerdictOf<P extends DeliveryFacts["phase"]> = P extends "evaluate" | "confirm"
  ? DeliveryRefusal | DeliveryGo<null>
  : P extends "turn"
    ? DeliveryRefusal | DeliveryMoved | DeliveryCard | DeliveryVerdictWait | DeliveryRecord | DeliveryGo
    : P extends "carded"
      ? DeliveryMoved | DeliveryGo
      : DeliveryRefusal | DeliveryGo;

const refuse = (why: string, killSwitch = false): DeliveryRefusal => (killSwitch ? { verdict: "refuse", why, killSwitch: true } : { verdict: "refuse", why });

/**
 * The hold an evaluation may not start beside (AFK-2554): a delivery or a
 * tool's call on the target, whoever asked, or a delivery to a mate in its
 * cluster (AFK-2419), or a card standing on another asker's evaluation,
 * which recordEvaluation would supersede and so void. The same asker is
 * `sameAsker`'s: the same session, or a role such as the ops manager again
 * in a later wake (AFK-2784), and that rule is the target's own card's
 * alone: a card on a mate holds every asker, since what the evaluation
 * starts would move the cluster under it. `holds` lists none for a
 * terraform-job mate that waits on a person's answer where the target is
 * helm or kubernetes (`personsWaitHolds`, AFK-15276). A person's own press, Install
 * now's, is the user's and goes over a card. A landing, the lander's grace
 * and an evaluation with no card hold only the ops manager's wakes, never
 * an evaluation.
 */
export function heldAgainst(holds: Hold[], who: DeliveryAsker, target: string): Hold | null {
  return everyHeldAgainst(holds, who, target)[0] ?? null;
}

/** Every hold `heldAgainst` reads as refusing `who`, in order: the first is the one it names (AFK-14846). */
export function everyHeldAgainst(holds: Hold[], who: DeliveryAsker, target: string): Hold[] {
  return holds.filter((h) => h.why === "delivery" || h.why === "tool" || (h.why === "card" && !who.person && (h.target !== target || !sameAsker(h.by, who))));
}

/**
 * The card on a mate in the target's cluster that holds a confirming call
 * on `deliveryId` (AFK-2419), at the call and again at its turn in the
 * cluster's queue, or null: applying beside it would move the cluster
 * under the card, and the person's Accept would meet a moved target. Only
 * a person's yes goes over it: their own press, Install now's, or the
 * identical call that spends an Accept on the delivery's own card, so two
 * cards left standing from before a hold can't hold each other for good.
 */
export function heldByMateCard(holds: Hold[], who: DeliveryAsker, target: string, deliveryId: string): Hold | null {
  if (who.person || holds.some((h) => h.why === "card" && h.id === deliveryId && h.accepted)) return null;
  return holds.find((h) => h.why === "card" && h.target !== target) ?? null;
}

/** A delivery's verdict in one phase (AFK-2038): every refusal, card and go is decided here. */
export async function judgeDelivery<F extends DeliveryFacts>(facts: F): Promise<VerdictOf<F["phase"]>> {
  return (await judge(facts)) as VerdictOf<F["phase"]>;
}

async function judge(facts: DeliveryFacts): Promise<DeliveryVerdict> {
  switch (facts.phase) {
    case "evaluate":
    case "confirm": {
      if (facts.phase === "confirm" && !facts.carriedMatches) {
        return refuse("the change set carried back is not the one evaluated, so nothing judged would be what executes");
      }
      // The kill switch (AFK-1062) refuses a session's delivery; a person's own,
      // Install now's, still goes, so the fix can be installed.
      const stopped = facts.who.sessionId || afkItself(facts.who) ? await facts.killSwitch("A delivery") : null;
      if (stopped) return refuse(stopped, true);
      const target = await facts.target();
      const rule = deliveryGate(facts.product, target.name, facts.who.job, await facts.policy(), !!facts.who.person);
      if (typeof rule === "string") return refuse(rule);
      // A publish target publishes only what a chain step's verified and range hold (AFK-12702).
      const ungated = target.spec.kind === "publish" ? publishUngated(target, await facts.chains()) : null;
      if (ungated) return refuse(ungated);
      // A repo releasing into a protected main delivers only what reached it (AFK-1060).
      const unreviewed = await facts.reviewedMain();
      if (unreviewed) return refuse(unreviewed);
      if (facts.phase === "evaluate") {
        const held = heldAgainst(await facts.holds(), facts.who, target.name);
        if (held) return refuse(`${target.name} is held, so nothing is evaluated: ${held.says}. Evaluate again once it ends`);
      }
      return { verdict: "go", rule, judgement: null };
    }
    case "turn": {
      // Its turn may come long after it was confirmed: the switch is read again (AFK-2037).
      const stopped = facts.who.sessionId || afkItself(facts.who) ? await facts.killSwitch("A delivery") : null;
      if (stopped) return refuse(stopped, true);
      if (await facts.moved()) return { verdict: "moved", judgement: "the target moved after it was evaluated, so it was evaluated again" };
      // afk's own rollback is refused first where it may not go at all (AFK-5511); anyone's is read for its card below.
      const afk = facts.who.job === AFK_ROLLBACK_JOB && !facts.who.person;
      let back: RollbackFacts | null | undefined;
      if (afk) {
        back = await facts.rollback();
        const why = afkRollbackRefusal(facts.target.name, facts.version, back);
        if (why) return refuse(why);
      }
      const missing = await migrationRefusal(facts.target, facts.items, facts.schedule, facts.toolCalls, facts.at);
      if (missing) return refuse(missing);
      const { chain, evidence, proof } = await facts.step();
      // Read again at the act (AFK-12702): a chain removed or a step edited since the confirming call publishes nothing.
      const ungated = publishUngated(facts.target, chain ? [chain.chain] : []);
      if (ungated) return refuse(ungated);
      // A release too old for the store (AFK-2607): afk's own rollback never goes past it.
      if (afk) {
        const why = afkRollbackRefusal(facts.target.name, facts.version, back ?? null, evidence);
        if (why) return refuse(why);
      }
      if (evidence.length) {
        const unmet = unmetEvidence(facts.target.name, evidence, !!chain);
        if (unmet) return refuse(unmet);
      }
      const { product, who, rule, target } = facts;
      const by = who.person
        ? `on ${who.person}'s Install now`
        : afk
          ? `for afk's own rollback under \`rollback: ${target.name}\``
          : who.job === AFK_PROMOTION_JOB
            ? "for afk's own promotion"
            : `for a ${who.job} session`;
      let judgement = `${product.name}'s accepted Ops policy: \`deliver: ${rule.text}\`, ${by}${evidence.length ? `; ${chain ? `${chain.chain.name}'s step ${target.name}` : `${target.name}'s hosted targets`} met: ${evidence.map((e) => e.label + (e.override ? ` (overridden by ${e.override.by}: ${e.override.reason})` : "")).join("; ")}` : ""}`;
      // A rollback's change set read as the Security standard reads one (AFK-5511): what it destroys, or a fence it moves, is the user's.
      if (back === undefined) back = await facts.rollback();
      const { rollback: changeReasons, dangers, destructive, restarts, deletes, requests, kept, verdicts, provedWhy } = personsReasons(rule, target, facts.items, !!back, proof, facts.asker ?? who, stepPatterns(chain, target.name));
      // On production a release too old for the store is the user's as a rollback's destroys are (AFK-2607).
      // A rollback past a declared floor is the user's on every step that declares one (AFK-11123).
      const backReasons = [...changeReasons, ...storeCardReasons(target, evidence), ...crossedFloors(evidence).map((f) => f.label)];
      // A role's verdict first (AFK-9443): a decline refuses it, naming the rule; one still to come leaves it evaluated; approvals go on the record, and the user's card, where one is still needed, follows.
      if (verdicts.length > 0 && facts.items.length > 0) {
        const standings = facts.verdicts ? await facts.verdicts(verdicts) : verdicts.map((v): VerdictStanding => ({ judge: v.judge, state: "waiting", rule: null, why: null }));
        const declined = standings.find((v) => v.state === "declined");
        if (declined) return refuse(`declined by ${JUDGE_WORD[declined.judge]}: ${declined.rule ?? "no rule named"}${declined.why ? ` (${declined.why})` : ""}`);
        if (standings.length < verdicts.length || standings.some((v) => v.state !== "approved")) return { verdict: "verdict", rule, judgement: judgement + provedWhy, asks: verdicts };
        judgement += standings.map((v) => `; approved by ${JUDGE_WORD[v.judge]}: ${v.rule ?? "no rule named"}`).join("");
      }
      // The user's card: every delivery to a target reserved to them, a destructive change set to one reserved for those, a rollback that destroys or carries a danger, a production delivery that carries one, on an `ask-data` line what staging didn't prove and no role judges, a data delete, and what the step's `changes` keep for them.
      if (rule.ask || destructive.length > 0 || backReasons.length > 0 || dangers.length > 0 || restarts.length > 0 || deletes.length > 0 || requests.length > 0 || kept.length > 0) {
        // Nothing changes, so there is nothing to ask (AFK-3125): it is recorded, and its deliverer never runs,
        // so nothing the change set doesn't show reaches the target without the user's yes.
        if (facts.items.length === 0) return { verdict: "record", rule, judgement: `${judgement}; nothing changes, so it was recorded with nothing executed and needed no card` };
        // A retry of exactly what a person accepted on an earlier card, which then failed or was interrupted (AFK-3125).
        const covered = acceptedEarlier(await facts.earlier(), { version: facts.version, changeText: changeText(facts.items), rule }, facts.at);
        if (covered) {
          return { verdict: "go", rule, judgement: `${judgement}; a retry of exactly the change set the user accepted on delivery ${covered.id}'s card, which ended ${covered.state}, so it needed no card again` };
        }
        const backWhy =
          (kept.length
            ? `; changes its chain step keeps for the user: ${kept.join("; ")}`
            : "") +
          (backReasons.length
            ? `; a rollback whose change set the user reads: ${backReasons.join("; ")}`
            : dangers.length
              ? `; a production delivery whose change set the user reads: ${dangers.join("; ")}`
              : restarts.length && !destructive.length
                ? `; restarts of a data store staging didn't show, which the user reads: ${restarts.join("; ")}`
                : deletes.length && !destructive.length
                  ? `; deletes of something that holds data, which the user reads: ${deletes.join("; ")}`
                  : requests.length && !destructive.length
                    ? `; raised requests staging's room doesn't show, which the user reads: ${requests.join("; ")}`
                    : "") + provedWhy;
        if (!facts.cardSurface) {
          const whose = kept.length
            ? `'s chain step keeps these changes for the user (${kept.join("; ")})`
            : rule.ask
              ? " is reserved to the user"
              : backReasons.length
                ? `'s rollback is the user's (${backReasons.join("; ")})`
                : dangers.length && !destructive.length
                  ? `'s change set carries a Delivery danger, so it is the user's (${dangers.join("; ")})`
                  : restarts.length && !destructive.length
                    ? `'s change set restarts a data store staging didn't show, so it is the user's (${restarts.join("; ")})`
                    : deletes.length && !destructive.length
                      ? `'s change set deletes something that holds data, so it is the user's (${deletes.join("; ")})`
                      : requests.length && !destructive.length
                        ? `'s change set raises requests staging's room doesn't show, so it is the user's (${requests.join("; ")})`
                        : "'s change set is destructive, so it is the user's";
          return refuse(`${target.name}${whose}, and this surface has no card to put it on`);
        }
        return {
          verdict: "card",
          rule,
          judgement: judgement + backWhy,
          dangers: rule.ask ? [] : dangers,
          rollback: rule.ask ? [] : backReasons,
          destructive: rule.ask ? [] : destructive,
          restarts: rule.ask ? [] : restarts,
          deletes: rule.ask ? [] : deletes,
          requests: rule.ask ? [] : requests,
          // On every line, `ask` too: the step names them as the reason.
          kept,
        };
      }
      return { verdict: "go", rule, judgement: judgement + provedWhy };
    }
    case "carded": {
      const destructive = destructiveItems(facts.items);
      const judgement =
        facts.judgement +
        (facts.rule.ask
          ? "; reserved to the user, who accepted this change set on its card"
          : facts.rule.askDestructive && destructive.length
            ? `; ${destructive.map((i) => i.what).join(", ")} ${destructive.length === 1 ? "is" : "are"} destructive, so it was the user's, who accepted this change set on its card`
            : "; the user accepted this change set on its card");
      // The card can wait for hours: the target is read again before anything runs.
      if (await facts.moved()) return { verdict: "moved", judgement: `${judgement}; the target moved while the card waited, so it was evaluated again` };
      return { verdict: "go", rule: facts.rule, judgement };
    }
    case "resume": {
      // A session's delivery has a job; a person's press, Install now's, has none and still goes.
      const stopped = facts.job ? await facts.killSwitch("Resuming a session's delivery") : null;
      if (stopped) return refuse(stopped, true);
      const rule = deliveryGate(facts.product, facts.target.name, facts.job, await facts.policy(), !facts.job);
      if (typeof rule === "string") return refuse(rule);
      const now = await facts.now();
      if (!onJudgedPath(now, facts.judged)) {
        return refuse(`${facts.target.name} now reads changes this delivery never judged:\n${changeText(now.filter((i) => !onJudgedPath([i], facts.judged))).slice(0, 2000)}`);
      }
      return { verdict: "go", rule, judgement: `${facts.judgement ?? ""}; resumed after afk restarted during it` };
    }
  }
}
