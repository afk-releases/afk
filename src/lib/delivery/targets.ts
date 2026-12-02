import { z } from "zod";
import type { Product } from "../domain/products";
import type { DeliveryTarget, DeliveryTargetSpec, HelmTargetSpec, KubernetesTargetSpec, RegistryTargetSpec, TargetPlace } from "../domain/releases";
import { CLUSTER, REGION, ROLE_ARN } from "./eks-aws.mjs";
import { argocdStandInAllowed } from "./argocd";
import { targetRepo } from "./target-repo";
import { isMinted, parseMinted } from "./minted";
import { releaseJsonPath } from "./release-json";

/**
 * A delivery target's declaration (AFK-636, ADR 0064), as `set_target`
 * takes it and the user's card shows it. A credential is a reference to a
 * delivery secret, never the secret: `openbao:delivery/<scope>/clients/<client>/<name>`,
 * or a file path on an instance without OpenBao. A helm or terraform-job
 * target on the hub's own cluster may name its deliverer instead,
 * `minted:<namespace>/<service account>`, whose token afk's server mints at
 * each use (AFK-2443, `minted.ts`).
 */

const NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;
/** A BuildKit secret's id, as a Dockerfile's `RUN --mount=type=secret,id=…` names it. */
export const BUILD_SECRET_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const credential = z.string().min(1).max(500).describe("A delivery secret's reference: openbao:delivery/<scope>/clients/<client>/<name>, or a file path on an instance without OpenBao. A helm or terraform-job target on the hub's own cluster may name its deliverer instead, minted:<namespace>/<service account>, for which afk's server mints a one-hour token at each use");
const url = z.string().url().max(500);
/** Where a value is in a repo: a YAML (or JSON) file, then a dotted path into it. */
export const VALUE_AT = /^[A-Za-z0-9._/-]+\.(ya?ml|json)#[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;

/** A path in a repo, never out of it. */
const repoPath = z.string().min(1).max(500).regex(/^[A-Za-z0-9._/-]+$/).refine((p) => !p.split("/").includes("..") && !p.startsWith("/"), "a path inside the repo");

/** Another of the product's repos whose code a target runs, at the commit a file in the delivered repo names (AFK-1049). */
const helmSource = z.object({
  repo: z.string().min(1).max(64).describe("The repo whose code it runs: afk, for an installation repo"),
  pin: repoPath.describe("A file in the delivered repo holding that repo's commit, which must be on its main: afk.commit"),
});
const jobSource = helmSource.extend({
  paths: z.array(repoPath).min(1).max(20).describe("What of that repo the job's source carries beside the root: deploy/terraform/modules"),
});

/** A Kubernetes namespace's or service account's name. */
const k8sName = z.string().regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/).max(63);

/** Other products' targets a cluster target hosts (AFK-1141): their chains gate its deliveries. */
const hosts = z
  .array(z.object({ product: z.string().min(1).max(200).describe("A product of the same client, by name or slug"), target: z.string().regex(NAME).describe("Its delivery target on this cluster") }))
  .max(20)
  .nullable()
  .optional()
  .describe("Other products' targets this cluster hosts (AFK-1141): a delivery here waits while one's promotion is open, or a window its chain step names is shut. Absent or null for none");

/** Words Deployments heads a box or a group with: one line, no markup. */
const placeWords = z.string().trim().min(1).max(60).regex(/^[^\n\r<>`]+$/, "one line of plain words");

/** Where the target stands among the product's places (AFK-5506). */
export const placeSchema = z
  .object({
    installation: placeWords.describe("The installation it belongs to, as Deployments boxes it: Dev Squad's hub, Dev Squad's staging"),
    rung: z
      .enum(["staging", "production", "released"])
      .nullable()
      .describe("Its rung on the release ladder; null for a place outside the ladder, such as a rehearsal that takes a version only for a proof"),
    group: placeWords.describe("What it moves with: the places built from one commit, matched exactly, such as afk for every part afk's commit builds"),
    url: z
      .string()
      .url()
      .max(500)
      .regex(/^https?:\/\/[^\s]+$/, "an http(s) URL")
      .nullable()
      .optional()
      .describe("The address a person and a test reach the place at (AFK-5510): a staging place's rounds replay the product's journeys there, so a staging place without one holds journeys-replayed. Absent or null: none"),
  })
  .nullable()
  .optional()
  .describe("Where it stands among the product's places (AFK-5506): its installation, rung and group, and the URL it is reached at. Where a group has a staging place, a chain's first production step in it must follow a staging step of the same kind. Absent or null: not placed");

const configStore = z.discriminatedUnion("store", [
  z.object({ store: z.literal("kubernetes-secret"), name: z.string().min(1).max(253), source: credential }),
  z.object({ store: z.literal("key-vault"), vault: z.string().min(3).max(24), source: credential, credential }),
]);

/** Images built from another repo at the commits a version's files name (AFK-1080, AFK-1912). */
const imagesFrom = (where: string, example: string) =>
  z.object({
    repo: z.string().min(1).max(64).describe("The repo the images are built from: another of the product's repos"),
    from: z
      .record(z.string().regex(NAME), z.string().regex(VALUE_AT, `<file in ${where}>#<dotted.path>, e.g. ${example}`).max(500))
      .refine((m) => Object.keys(m).length > 0, "name at least one image")
      .describe(`Per image, where ${where} names the image repo's commit it is built at`),
  });

export const kubernetesTargetSchema = z.object({
  kind: z.literal("kubernetes"),
  place: placeSchema,
  pointer: z.object({ repo: z.string().min(1).max(64), branch: z.string().min(1).max(200).refine((b) => b !== "main", "the pointer is never main: main is what integration follows") }),
  sync: z.discriminatedUnion("by", [
    z.object({ by: z.literal("argocd"), app: z.string().min(1).max(253), server: z.string().min(1).max(500), credential: credential.nullable() }),
    z.object({ by: z.literal("afk"), context: z.string().min(1).max(200), namespace: z.string().regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/).max(63), credential: credential.nullable() }),
  ]),
  registry: z.object({ host: z.string().min(1).max(253), prefix: z.string().min(1).max(200), credential: credential.nullable() }).nullable(),
  config: configStore.nullable(),
  migrations: z.object({
    command: z.string().min(1).max(1000),
    backup: z.string().max(64).nullable().describe("A declared tool on this step whose passing call a destructive migration needs first"),
    rehearsal: z.string().max(64).nullable().describe("A declared tool on this step: its restore rehearsal"),
    image: z
      .string()
      .regex(NAME)
      .nullable()
      .optional()
      .describe("Required with images, refused without: the image of images.from whose repo holds the migrations (AFK-11152). The command runs in images.repo at the commit the checks' version names for it, passed the commits the deployed version and the candidate name"),
  }).nullable(),
  health: url.nullable(),
  images: imagesFrom("the pointer repo", "charts/app/values-stg.yaml#backOffice.tag")
    .extend({ repo: z.string().min(1).max(64).describe("The repo whose .afk/environment.yaml declares the images: another of the product's repos") })
    .nullable()
    .optional()
    .describe("Images built from another repo at the commits the version's values name (AFK-1080); absent or null for the pointer repo's own"),
  // Required of every Kubernetes target (targetProblem refuses one without it); optional in the input only so a call shaped before AFK-1195 meets that refusal, not a schema error.
  platform: z
    .enum(["linux/arm64", "linux/amd64"])
    .optional()
    .describe("Required: the platform the target's nodes run. Every image a delivery builds for it is built for this, never the builder's (AFK-1195)"),
  buildSecrets: z
    .record(z.string().regex(NAME), z.record(z.string().regex(BUILD_SECRET_ID, "a BuildKit secret id: letters, digits, '.', '_' or '-'"), credential).refine((m) => Object.keys(m).length > 0, "name at least one secret"))
    .nullable()
    .optional()
    .describe("Per image, each BuildKit secret id its Dockerfile mounts (RUN --mount=type=secret,id=…) mapped to a delivery secret's reference. Mounted only in this target's delivery builds of that image, never an environment's, a Do's or a check's (AFK-1168). The value is the secret's field named as the id, else its `value`, else its only field"),
  hosts,
});

export const terraformTargetSchema = z.object({
  kind: z.literal("terraform"),
  place: placeSchema,
  api: z.string().min(1).max(500).default("https://app.terraform.io"),
  organization: z.string().min(1).max(200),
  workspace: z.string().min(1).max(200),
  repo: z.string().min(1).max(64),
  directory: z.string().max(500).nullable(),
  credential,
  config: z.object({ source: credential }).nullable(),
  health: url.nullable(),
  hosts,
});

/**
 * A pinned list's path in its root (AFK-7276): segments of letters, digits,
 * `.`, `_` and `-`, none starting with a dot, so it never leaves the root.
 */
export const PINNED_LIST = /^[A-Za-z0-9_][A-Za-z0-9._-]*(\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/;

export const terraformJobTargetSchema = z.object({
  kind: z.literal("terraform-job"),
  place: placeSchema,
  repo: z.string().min(1).max(64),
  directory: z.string().min(1).max(500).describe("The Terraform root, relative to the repo: deploy/terraform"),
  context: z.string().min(1).max(200).describe("The kubectl context the job runs in"),
  namespace: z.string().regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/).max(63).describe("The job's namespace, where its saved plans wait"),
  credential: credential.nullable().describe("A kubeconfig; null for afk's own"),
  cluster: z
    .string()
    .min(1)
    .max(200)
    .nullable()
    .optional()
    .describe("The cluster the root changes, by the kubectl context the helm and kubernetes targets into that cluster name (AFK-2419): afk-devsquad for a hub's own root. Its deliveries then take their turn with theirs, one at a time, and a card on any of them holds the others. Absent or null where the root changes no cluster afk delivers to, such as a cloud's IAM alone: it keeps a scope of its own. Never where its job merely runs, which is `context`"),
  health: url.nullable(),
  source: jobSource.nullable().optional().describe("An installation repo's root whose modules are another repo's (AFK-1049): packed beside the root under <repo>/ at the commit `pin` names; absent or null for the root's own repo alone"),
  hosts,
  expectedChanges: z
    .string()
    .max(200)
    .regex(PINNED_LIST, "a path inside the root: segments of letters, digits, '.', '_' or '-', none starting with a dot")
    .nullable()
    .optional()
    .describe("A file in the root pinning the changes a plan may make (AFK-7276), one `<actions> <address>` line each, as afk-deploy's terraform/apply.sh reads them: expected-changes. A saved plan that changes anything is kept and applied only where its changes match the file at the delivered commit; a mismatch fails the evaluation, naming the lines, and applies nothing. Absent or null for none"),
});

export const helmTargetSchema = z.object({
  kind: z.literal("helm"),
  place: placeSchema,
  repo: z.string().min(1).max(64),
  script: z.string().min(1).max(500).regex(/^[A-Za-z0-9._/-]+(\s+[A-Za-z0-9._=-]+)*$/, "a path in the repo and plain arguments").describe("The install script and its arguments: deploy/hub/install.sh hub. The script is in source.repo where there is a source, and runs in repo's checkout"),
  context: z.string().min(1).max(200).describe("The kubectl context it installs into"),
  credential: credential.nullable().describe("A kubeconfig; null for afk's own. With eks, an IAM key (aws_access_key_id, aws_secret_access_key); null for afk's web identity"),
  health: url.nullable(),
  source: helmSource.nullable().optional().describe("An installation repo's target runs another repo's script (AFK-1049): afk's, at the commit `pin` names; absent or null for the repo's own script"),
  images: imagesFrom("the delivered repo", "hub/release.json#commit")
    .nullable()
    .optional()
    .describe("The images it runs, built from another repo at the commits the version's files name (AFK-1912): a wait on that repo is met only once the pin and every image carry it. Absent or null where it runs the pin's code alone"),
  hosts,
  job: z
    .object({
      namespace: k8sName.describe("The namespace the Job runs in: the deliverer's own, e.g. afk-deliver-hub"),
      serviceAccount: k8sName.describe("The service account it runs as: the deliverer the target's credential is a kubeconfig of, e.g. afk-deliver-hub"),
      like: z.string().regex(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?\/[a-z0-9]([-a-z0-9.]*[a-z0-9])?\/[a-z0-9]([-a-z0-9]*[a-z0-9])?$/, "<namespace>/<deployment>/<container>").max(300).describe("The container whose image and placement it runs on, <namespace>/<deployment>/<container>: afk's own server, afk/afk-hub/afk"),
    })
    .nullable()
    .optional()
    .describe("Apply as a Job in the target's cluster (AFK-1932), so a delivery that rolls the afk running it carries on through the roll; absent or null to apply in afk's own process"),
  eks: z
    .object({
      cluster: z.string().regex(CLUSTER, "an EKS cluster's name").describe("The EKS cluster's name: afk-example"),
      region: z.string().regex(REGION, "an AWS region, such as eu-west-2").describe("Its AWS region: eu-west-2"),
      roleArn: z.string().regex(ROLE_ARN, "an IAM role's ARN, arn:aws:iam::<account>:role/<name>").max(2048).describe("The IAM role afk assumes to reach it, one the cluster's access entries admit: arn:aws:iam::111111111111:role/afk-deliver"),
    })
    .nullable()
    .optional()
    .describe("The cluster is on EKS (AFK-2146): at each run afk assumes roleArn, reads the cluster's endpoint and CA from EKS, and writes the kubeconfig, whose one context is `context`. The credential is then an IAM key, fields aws_access_key_id and aws_secret_access_key, or null where afk runs on a web identity AWS trusts. Not with job. Absent or null: the credential is a kubeconfig"),
  release: z
    .object({ from: z.string().regex(NAME).describe("Another of this product's helm targets running deploy/hub/install.sh, in whose cluster the cell hub/release.json names built the release: hub") })
    .nullable()
    .optional()
    .describe("A hub whose release no cell in its own cluster built (AFK-2146): before the script applies, afk copies each digest the version's hub/release.json names that this hub's Zot lacks from the Zot of the release's cell in `from`'s cluster, as publish-release.py would for `from`, each side reached through the context and credential of the target it belongs to. Only on deploy/hub/install.sh, never with job. Absent or null: publish-release.py copies from the release's cell"),
  alsoReach: z
    .array(z.string().regex(NAME))
    .min(1)
    .max(8)
    .nullable()
    .optional()
    .describe("Other helm targets of this product whose clusters the script's run also reaches (AFK-2146), as a cell's install reaches the cluster of its hub over HUB_KUBE_CONTEXT: hub. Each one's kubeconfig is written as that target is delivered, and the script's KUBECONFIG lists them after this target's own, for its --context to pick; afk's own calls reach this target's cluster alone. Each has a context apart from this target's and each other's. Never with job. Absent or null: the run reaches this target's cluster alone"),
});

export const appStoreTargetSchema = z.object({
  kind: z.literal("app-store"),
  place: placeSchema,
  api: z.string().min(1).max(500).default("https://api.appstoreconnect.apple.com"),
  bundleId: z.string().regex(/^[A-Za-z0-9.-]{3,155}$/).describe("The app's bundle id"),
  repo: z.string().min(1).max(64),
  project: z.string().min(1).max(500).nullable().describe("An .xcodeproj, relative to the repo"),
  workspace: z.string().min(1).max(500).nullable().describe("An .xcworkspace, relative to the repo"),
  scheme: z.string().min(1).max(200),
  configuration: z.string().min(1).max(100).default("Release"),
  steps: z.array(z.string().min(1).max(2000)).max(20).default([]).describe("Shell commands run in the checkout first, e.g. pnpm install --frozen-lockfile"),
  xcode: z.string().min(1).max(30).nullable().default(null),
  identity: credential.describe("The distribution identity: key, certificate and profiles, made with signing_identity"),
  apiKey: credential.describe("App Store Connect's key, copied in with store_delivery_secret"),
  files: z.record(z.string().regex(/^[A-Z_][A-Z0-9_]{0,63}$/), credential).nullable().default(null).describe("Delivery secrets the steps read as files, by variable"),
  upload: z.boolean().default(true).describe("false: validate with App Store Connect and upload nothing"),
});

/** A public GitHub repo, `owner/repo`; `stub://owner/repo` is the tier's stand-in (AFK-1652). */
export const PUBLISH_TO = /^(?:stub:\/\/)?[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;

export const publishTargetSchema = z.object({
  kind: z.literal("publish"),
  place: placeSchema,
  repo: z.string().min(1).max(64).describe("The product repo whose main is published: one marked public, so the landing guard reads every landing first"),
  to: z.string().regex(PUBLISH_TO, "owner/repo on GitHub").max(200).describe("The public GitHub repo, owner/repo, under an owner afk's App is installed on and acts on"),
  branch: z.string().min(1).max(200).regex(/^[A-Za-z0-9._/-]+$/).default("main").describe("Its branch the version is pushed to, fast-forward only"),
});

/** A Vercel team's slug, a project's name or a custom environment's slug, as Vercel's dashboard shows it. */
const VERCEL_NAME = /^[a-z0-9][a-z0-9._-]{0,99}$/;

export const vercelTargetSchema = z.object({
  kind: z.literal("vercel"),
  place: placeSchema,
  api: z.string().min(1).max(500).default("https://api.vercel.com").describe("Vercel's REST API: https://api.vercel.com, or stub://vercel on the integration tier"),
  repo: z.string().min(1).max(64).describe("The repo whose commit is uploaded and built"),
  directory: repoPath.nullable().describe("The app's directory in the repo, uploaded alone; null for the repo's root"),
  team: z.string().regex(VERCEL_NAME, "a Vercel team's slug").describe("The Vercel team's slug, as its dashboard shows it: acme"),
  project: z.string().regex(VERCEL_NAME, "a Vercel project's name").describe("The project's name, as its dashboard shows it: acme-web"),
  environment: z.string().regex(VERCEL_NAME, "production, or a custom environment's slug").describe("production, or a custom environment's slug: staging"),
  credential: credential
    .optional()
    .describe("Leave it out: the target delivers through the client's connection to the team, on its Settings › Connections. A delivery secret named here is read only while the client has no connection to the team"),
  health: url.nullable(),
});

/** A registry's host as an image reference names it: ghcr.io, or a loopback host and port in tests and on the tier. */
export const REGISTRY_HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:[0-9]{1,5})?$/;
/** A repository path in a registry, as OCI's distribution spec allows one. */
export const REGISTRY_PATH = /^[a-z0-9]+([._-][a-z0-9]+)*(\/[a-z0-9]+([._-][a-z0-9]+)*)*$/;
/** Whether a registry host is this machine's, which only the tier and the suite may name. */
export const loopbackRegistry = (host: string) => /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);

export const registryTargetSchema = z.object({
  kind: z.literal("registry"),
  place: placeSchema,
  repo: z.string().min(1).max(64).describe("The installation repo whose commit is the version: the repo the `from` target delivers, afk-deploy"),
  from: z.string().regex(NAME).describe("A helm target of this product installing a hub (deploy/hub/install.sh), whose release file at the version names the release copied and whose hub Zot it is read from: hub"),
  images: imagesFrom("the delivered repo", "hub/release.json#commit").describe(
    "Where the version names the afk commit of the release it copies, as the `from` target's own images do: { repo: afk, from: { release: hub/release.json#commit } }. A wait on afk reads it",
  ),
  host: z.string().max(253).regex(REGISTRY_HOST, "a registry's host: ghcr.io").describe("The registry's host: ghcr.io"),
  prefix: z.string().max(200).regex(REGISTRY_PATH, "a registry path: afk-releases/afk").describe("The path every artefact goes under: afk-releases/afk"),
  user: z
    .string()
    .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/)
    .nullable()
    .describe("The login of the account the registry signs in, a plain name and no secret; null where the token alone signs in"),
  token: credential.describe("The registry token, a delivery secret's reference: it reaches the copy's process alone, on its stdin"),
});

export const targetSpecSchema = z.discriminatedUnion("kind", [kubernetesTargetSchema, terraformTargetSchema, terraformJobTargetSchema, helmTargetSchema, appStoreTargetSchema, publishTargetSchema, vercelTargetSchema, registryTargetSchema]);

/** Where a target is, in a few words, as a briefing and Releases name it. */
export function targetWhere(spec: DeliveryTargetSpec): string {
  if (spec.kind === "terraform") return `Terraform Cloud ${spec.organization}/${spec.workspace}`;
  if (spec.kind === "terraform-job") return `${spec.repo}/${spec.directory} by job in ${spec.context}`;
  if (spec.kind === "helm") {
    const into = spec.eks ? `EKS ${spec.eks.cluster} in ${spec.eks.region}` : spec.context;
    return spec.source ? `${spec.source.repo}/${spec.script} in ${spec.repo} into ${into}` : `${spec.repo}/${spec.script} into ${into}`;
  }
  if (spec.kind === "app-store") return `App Store Connect ${spec.bundleId}${spec.upload ? "" : ", validated only"}`;
  if (spec.kind === "publish") return `publishes ${spec.repo} to ${spec.to} ${spec.branch}`;
  if (spec.kind === "vercel") return `Vercel ${spec.team}/${spec.project} ${spec.environment}`;
  if (spec.kind === "registry") return `copies ${spec.images.repo}'s releases to ${spec.host}/${spec.prefix}`;
  return `follows ${spec.pointer.repo} ${spec.pointer.branch}${spec.sync.by === "argocd" ? ` · ArgoCD ${spec.sync.app}` : ""}`;
}

/** Why a Kubernetes target's `migrations.image` can't stand (AFK-11152): required with `images`, one of its keys, and refused without them. */
function migrationsProblem(name: string, spec: KubernetesTargetSpec): string | null {
  const image = spec.migrations?.image;
  if (!spec.images) return image ? `migrations.image: ${name} takes no images from another repo, so its migrations command runs in ${spec.pointer.repo}: drop image` : null;
  const names = Object.keys(spec.images.from).join(", ");
  if (!image) return `migrations: ${name} takes its images from ${spec.images.repo}, so its migrations command runs there, and migrations.image names the image whose commit it runs at: one of ${names}`;
  return image in spec.images.from ? null : `migrations.image: ${name} takes no image ${image} from ${spec.images.repo}; name one of ${names}`;
}

/** Why a declaration can't stand on this product, or null where it can. */
export function targetProblem(product: Pick<Product, "name" | "repos">, name: string, spec: DeliveryTargetSpec): string | null {
  if (!NAME.test(name)) return `a target's name is lower-case letters, digits, '.', '_' or '-'`;
  const repo = targetRepo({ spec });
  if (!product.repos.some((r) => r.name === repo)) return `${product.name} has no repo ${repo}`;
  if (spec.kind === "kubernetes" && !spec.platform) return "a Kubernetes target names the platform its nodes run (platform: linux/amd64 or linux/arm64), which every image a delivery builds for it is built for";
  if (spec.kind === "kubernetes" && spec.images) {
    if (spec.images.repo === spec.pointer.repo) return `${spec.images.repo} is the pointer's repo already: drop images to deliver its own`;
    if (!product.repos.some((r) => r.name === spec.images!.repo)) return `${product.name} has no repo ${spec.images.repo}`;
    if (!spec.registry) return "a target taking its images from another repo names the registry they are copied into";
    for (const [image, at] of Object.entries(spec.images.from)) {
      if (!VALUE_AT.test(at) || at.split("#")[0].split("/").includes("..")) return `images.from.${image}: ${at} isn't <file in ${spec.pointer.repo}>#<dotted.path>`;
    }
  }
  if (spec.kind === "kubernetes" && spec.migrations) {
    const problem = migrationsProblem(name, spec);
    if (problem) return problem;
  }
  if (spec.kind === "kubernetes" && spec.buildSecrets) {
    for (const [image, secrets] of Object.entries(spec.buildSecrets)) {
      if (spec.images && !(image in spec.images.from)) return `buildSecrets.${image}: ${name} takes no image ${image} from ${spec.images.repo}`;
      for (const id of Object.keys(secrets)) if (!BUILD_SECRET_ID.test(id)) return `buildSecrets.${image}.${id} isn't a BuildKit secret id`;
    }
  }
  if ((spec.kind === "helm" || spec.kind === "terraform-job") && spec.source) {
    if (spec.source.repo === spec.repo) return `${spec.repo} is the delivered repo already: drop source to run its own code`;
    if (!product.repos.some((r) => r.name === spec.source!.repo)) return `${product.name} has no repo ${spec.source.repo}`;
    if (spec.kind === "terraform-job" && !spec.source.paths?.length) return "a terraform-job's source names the paths of it the job carries";
  }
  if (spec.kind === "helm" && spec.images) {
    if (spec.images.repo === spec.repo) return `${spec.repo} is the delivered repo already: images name another repo's commits`;
    if (!product.repos.some((r) => r.name === spec.images!.repo)) return `${product.name} has no repo ${spec.images.repo}`;
    for (const [image, at] of Object.entries(spec.images.from)) {
      if (!VALUE_AT.test(at) || at.split("#")[0].split("/").includes("..")) return `images.from.${image}: ${at} isn't <file in ${spec.repo}>#<dotted.path>`;
    }
  }
  if (spec.kind === "helm" && spec.job && spec.eks) return "a helm target on EKS applies in afk's own process: a Job runs inside the target's cluster as its service account, and needs no AWS. Drop job, or eks and name the deliverer's kubeconfig";
  if (spec.kind === "helm" && spec.eks) {
    if (!CLUSTER.test(spec.eks.cluster)) return `eks.cluster: ${spec.eks.cluster} isn't an EKS cluster's name`;
    if (!REGION.test(spec.eks.region)) return `eks.region: ${spec.eks.region} isn't an AWS region`;
    if (!ROLE_ARN.test(spec.eks.roleArn)) return `eks.roleArn: ${spec.eks.roleArn} isn't an IAM role's ARN`;
  }
  if (spec.kind === "helm" && spec.release) {
    if (spec.release.from === name) return `release.from names ${name} itself: a hub's release is copied from another hub's Zot`;
    if (!isHubInstall(spec.script)) return `release.from is for a hub's install (${HUB_INSTALL}), whose hub/release.json names the release; ${name} runs ${spec.script}`;
    if (spec.job) return "release.from copies in afk's own process before the script applies, and a Job applies inside the cluster: drop job, or release";
  }
  if (spec.kind === "helm" && spec.alsoReach?.length && spec.job) return "alsoReach hands a script run in afk's own process more than one kubeconfig, and a Job applies inside the cluster as its service account: drop job, or alsoReach";
  if (spec.kind === "helm" && spec.alsoReach?.includes(name)) return `alsoReach names ${name} itself: its run reaches its own cluster already`;
  if ((spec.kind === "helm" || spec.kind === "terraform-job") && isMinted(spec.credential)) {
    const d = parseMinted(spec.credential);
    if (typeof d === "string") return d;
    if (spec.kind === "helm" && spec.eks) return "a target on EKS reaches its cluster by its IAM role, and afk's server mints tokens only on its own cluster: drop eks, or name the IAM key";
    if (spec.kind === "helm" && spec.job && (spec.job.namespace !== d.namespace || spec.job.serviceAccount !== d.serviceAccount)) {
      return `the Job runs as ${spec.job.namespace}/${spec.job.serviceAccount}, so its credential mints that deliverer, not ${d.namespace}/${d.serviceAccount}`;
    }
  }
  if (spec.kind === "helm" && spec.job && !spec.credential) return "a helm target applied by a Job names the deliverer's kubeconfig as its credential: afk's own login isn't the Job's service account";
  if (spec.kind === "terraform" && spec.api.startsWith("stub://") && process.env.AFK_TIER !== "1" && !process.env.VITEST) {
    return `${spec.api} is the integration tier's stand-in for Terraform Cloud, and this afk is not the tier`;
  }
  if (spec.kind === "kubernetes" && spec.sync.by === "argocd" && spec.sync.server.startsWith("stub://") && !argocdStandInAllowed()) {
    return `${spec.sync.server} is the integration tier's stand-in for ArgoCD, and this afk is not the tier`;
  }
  if (spec.kind === "vercel" && spec.api.startsWith("stub://") && process.env.AFK_TIER !== "1" && !process.env.VITEST) {
    return `${spec.api} is the integration tier's stand-in for Vercel, and this afk is not the tier`;
  }
  if (spec.kind === "app-store" && (spec.project === null) === (spec.workspace === null)) return "an app-store target names its project or its workspace, one of them";
  if (spec.kind === "publish") {
    if (!PUBLISH_TO.test(spec.to)) return `${spec.to} isn't owner/repo on GitHub`;
    if (spec.to.startsWith("stub://") && process.env.AFK_TIER !== "1" && !process.env.VITEST) return `${spec.to} is the integration tier's stand-in for a public repo, and this afk is not the tier`;
    // A publication is a fast-forward, so a commit can't be skipped: the landing guard has to have read each one first.
    if (!product.repos.find((r) => r.name === spec.repo)?.public) return `${spec.repo} isn't marked public, so its landings aren't guarded: mark it public (update_repo) before publishing it`;
  }
  if (spec.kind === "registry") return registryProblem(product, name, spec);
  return null;
}

/** Why a registry target can't stand on this product, or null where it can (AFK-12419): the first of its problems. */
function registryProblem(product: Pick<Product, "name" | "repos">, name: string, spec: RegistryTargetSpec): string | null {
  const [at] = Object.values(spec.images.from);
  const named = Object.keys(spec.images.from).length;
  const offTier = loopbackRegistry(spec.host) && process.env.AFK_TIER !== "1" && !process.env.VITEST;
  const problems: [boolean, string][] = [
    [spec.from === name, `from names ${name} itself: it copies the release a hub's target installs`],
    [spec.images.repo === spec.repo, `${spec.repo} is the delivered repo already: images name the repo the release is built from`],
    [!product.repos.some((r) => r.name === spec.images.repo), `${product.name} has no repo ${spec.images.repo}`],
    [named !== 1, "images.from names one place, the release file's commit: { release: hub/release.json#commit }"],
    [named === 1 && (!VALUE_AT.test(at) || at.split("#")[0].split("/").includes("..")), `images.from: ${at} isn't <file in ${spec.repo}>#<dotted.path>`],
    [offTier, `${spec.host} is this machine, which only the integration tier's stand-in registry may be`],
  ];
  return problems.find(([wrong]) => wrong)?.[1] ?? null;
}

/**
 * Why a registry target's `from` can't stand among the product's other
 * targets, or null where it can (AFK-12419): it names a helm target of the
 * same product installing a hub, delivering the registry target's repo,
 * whose release file names the release, and the images it declares read
 * that file's commit.
 */
export function registryFromProblem(spec: DeliveryTargetSpec, targets: Pick<DeliveryTarget, "name" | "spec">[]): string | null {
  if (spec.kind !== "registry") return null;
  const source = targets.find((t) => t.name === spec.from)?.spec;
  if (!source) return `from: this product has no delivery target ${spec.from}`;
  if (source.kind !== "helm") return `from: ${spec.from} is a ${source.kind} target, not a helm target installing a hub`;
  return hubFromProblem(spec, source);
}

/** Why a registry target can't copy what a helm target `from` names installs, or null where it can. */
function hubFromProblem(spec: RegistryTargetSpec, hub: HelmTargetSpec): string | null {
  const named = Object.values(spec.images.from)[0];
  const file = releaseJsonPath(hub.script);
  const problems: [boolean, string][] = [
    [!isHubInstall(hub.script), `from: ${spec.from} runs ${hub.script}, not ${HUB_INSTALL}, so it has no release file or hub Zot to copy from`],
    [hub.repo !== spec.repo, `from: ${spec.from} delivers ${hub.repo}, so its release file is read at a commit of ${hub.repo}, not ${spec.repo}`],
    [named !== `${file}#commit`, `images.from names ${named}, where ${spec.from}'s release file names the commit at ${file}#commit`],
  ];
  return problems.find(([wrong]) => wrong)?.[1] ?? null;
}

/** The script a hub's release is published by (publish-release.py, AFK-638), and the only one `release.from` serves. */
const HUB_INSTALL = "deploy/hub/install.sh";
/** Whether a helm target's script installs a hub (AFK-2146), which `release.from` and a delivery's store lines (AFK-2607) read. */
export const isHubInstall = (script: string) => script.trim().split(/\s+/)[0] === HUB_INSTALL;

/**
 * Why a helm target's `release.from` can't stand among the product's other
 * targets, or null where it can (AFK-2146): it names another helm target of
 * the same product, one installing a hub with deploy/hub/install.sh.
 */
export function releaseFromProblem(name: string, spec: DeliveryTargetSpec, targets: Pick<DeliveryTarget, "name" | "spec">[]): string | null {
  if (spec.kind !== "helm" || !spec.release) return null;
  const from = spec.release.from;
  if (from === name) return `release.from names ${name} itself: a hub's release is copied from another hub's Zot`;
  const source = targets.find((t) => t.name === from);
  if (!source) return `release.from: this product has no delivery target ${from}`;
  if (source.spec.kind !== "helm") return `release.from: ${from} is a ${source.spec.kind} target, not a helm target installing a hub`;
  if (!isHubInstall(source.spec.script)) return `release.from: ${from} runs ${source.spec.script}, not ${HUB_INSTALL}, so it has no hub Zot to copy from`;
  return null;
}

/** Why a target's `from` can't stand among the product's other targets: a helm target's `release.from`, or a registry target's `from` (AFK-12419). */
export function fromProblem(name: string, spec: DeliveryTargetSpec, targets: Pick<DeliveryTarget, "name" | "spec">[]): string | null {
  return spec.kind === "registry" ? registryFromProblem(spec, targets) : releaseFromProblem(name, spec, targets);
}

/**
 * Why a helm target's `alsoReach` can't stand among the product's other
 * targets, or null where it can (AFK-2146): each name is another helm target
 * of the product, named once, whose context is apart from the target's own
 * and from each other's, since the script's merged kubeconfig holds one
 * cluster per context. A delivery asks again as it runs.
 */
export function alsoReachProblem(name: string, spec: DeliveryTargetSpec, targets: Pick<DeliveryTarget, "name" | "spec">[]): string | null {
  if (spec.kind !== "helm" || !spec.alsoReach?.length) return null;
  const contexts = new Map<string, string>([[spec.context, name]]);
  for (const [i, other] of spec.alsoReach.entries()) {
    if (other === name) return `alsoReach names ${name} itself: its run reaches its own cluster already`;
    if (spec.alsoReach.indexOf(other) !== i) return `alsoReach names ${other} twice`;
    const t = targets.find((x) => x.name === other);
    if (!t) return `alsoReach: this product has no delivery target ${other}`;
    if (t.spec.kind !== "helm") return `alsoReach: ${other} is a ${t.spec.kind} target, and only a helm target's cluster is reached`;
    const holder = contexts.get(t.spec.context);
    if (holder === name) return `alsoReach: ${other}'s context ${t.spec.context} is ${name}'s own, so the merged kubeconfig would hold two clusters under one name`;
    if (holder) return `alsoReach: ${other} and ${holder} share the context ${t.spec.context}, so the merged kubeconfig would hold two clusters under one name`;
    contexts.set(t.spec.context, other);
  }
  return null;
}

/**
 * The target as the card says it, one line per thing it decides. `targets`,
 * the product's, give the contexts a helm target's alsoReach reaches.
 */
export function describeTarget(name: string, spec: DeliveryTargetSpec, targets: Pick<DeliveryTarget, "name" | "spec">[] = []): string[] {
  const hosted = "hosts" in spec ? spec.hosts : null;
  return [
    ...describeKind(name, spec, targets),
    ...(spec.place ? [placeLine(spec.place)] : []),
    ...(hosted?.length
      ? [`hosts ${hosted.map((h) => `${h.product}'s ${h.target}`).join(", ")}: a delivery here waits while one's promotion is open (a delivery to it running, or evaluated in the last hour), or a window or watch its chain step names is shut`]
      : []),
  ];
}

/** A place as a card or a briefing says it: "Dev Squad's hub, production, in group afk". */
export function placeLine(place: TargetPlace): string {
  return `${place.installation}, ${place.rung ?? "outside the ladder"}, in group ${place.group}${place.url ? `, at ${place.url}` : ""}`;
}

/**
 * Whether moving a target from one place to another is the user's to accept
 * (AFK-7228, the Security lead's ruling in AFK-7189): a place's rung decides
 * which gates a delivery meets, so a move that could loosen one keeps its
 * card. Those are a move off the production rung, where alone the Delivery
 * dangers are read (`productionDangers`); a rung taken off the ladder; and a
 * changed installation or group, a place set where none stood or cleared
 * counting as both. A new url, or a move onto production, loosens nothing.
 */
export function placeKeepsApproval(current: TargetPlace | null | undefined, proposed: TargetPlace | null | undefined): boolean {
  if (!current && !proposed) return false;
  if (!current || !proposed) return true;
  if (current.rung === "production" && proposed.rung !== "production") return true;
  if (current.rung !== null && proposed.rung === null) return true;
  return current.installation !== proposed.installation || current.group !== proposed.group;
}

/** How a helm or terraform-job target's credential reads on its card: a pasted kubeconfig, or a deliverer whose token afk mints. */
function kubeconfigLine(credential: string): string {
  const d = isMinted(credential) ? parseMinted(credential) : null;
  return d && typeof d !== "string"
    ? `as ${d.namespace}/${d.serviceAccount}, on a one-hour token afk's server mints for it at each use (TokenRequest), never a pasted kubeconfig`
    : `kubeconfig: ${credential}`;
}

/** The declaration's line for a Kubernetes target's migrations, naming the images repo where the command runs there (AFK-11152). */
function migrationsLine(spec: KubernetesTargetSpec, m: NonNullable<KubernetesTargetSpec["migrations"]>): string {
  const where = spec.images && m.image ? `, run in ${spec.images.repo} at the commit the version names for ${m.image}` : "";
  return `migrations: \`${m.command}\`${where}${m.backup ? `; destructive ones need a passing call of the tools ${m.backup} and ${m.rehearsal} on this step` : ""}`;
}

/** A registry target as its card says it (AFK-12419), as the plan's table words it. */
function describeRegistry(name: string, spec: RegistryTargetSpec): string[] {
  const user = spec.user ? `, signing in as ${spec.user}` : "";
  return [
    `${name}: copies each released version of ${spec.images.repo} to ${spec.host}/${spec.prefix} by digest, which nothing else writes`,
    `from: ${spec.from}`,
    `copies every image the release names, on each platform its index names, and the afk-cell chart the version runs, each with its cosign signature beside it and none of them changed`,
    `tags each with the ${spec.images.repo} commit, and with the public commit where the product's publish target has published it, the chart with its version too, beside a version index at ${spec.prefix}/release; it never moves a tag`,
    "refuses a version whose images the release-image scan finds anything in, one whose tag the registry holds at another digest, and a rollback, since a registry takes nothing back",
    "reads each digest and signature back with no sign-in, where the registry answers one",
    `token: ${spec.token}${user}`,
  ];
}

function describeKind(name: string, spec: DeliveryTargetSpec, targets: Pick<DeliveryTarget, "name" | "spec">[]): string[] {
  if (spec.kind === "vercel") {
    const production = spec.environment === "production";
    return [
      `${name}: Vercel project ${spec.team}/${spec.project}, environment ${spec.environment} (${spec.api})`,
      `uploads ${spec.repo}${spec.directory ? `/${spec.directory}` : ""} at the version from afk's remote, and Vercel builds it with the environment's own variables`,
      production
        ? "the new build is staged, and promoted to production's domains once it is ready; a rollback serves afk's earlier build of that commit again with no rebuild, where no variable changed since it was made, and production's domains stay on it until the next promote"
        : "the environment's domain follows the new build once it is ready",
      `refuses while a push could still deploy the project${production ? ", or while production's domains don't follow new builds, unless afk's own rollback pinned them" : ""}`,
      "reads no other setting of the project in Vercel's dashboard",
      spec.credential ? `token: the client's connection to Vercel team ${spec.team}, or ${spec.credential} while it has none` : `token: the client's connection to Vercel team ${spec.team}`,
      ...(spec.health ? [`health: ${spec.health}`] : []),
    ];
  }
  if (spec.kind === "registry") return describeRegistry(name, spec);
  if (spec.kind === "publish") {
    return [
      `${name}: publishes ${spec.repo}'s main to ${spec.to} ${spec.branch}, which nothing else writes`,
      "pushes the version as afk's App, fast-forward only: never a force push, a deletion or a tag, so nothing published is taken back",
      "refuses a version not on main, one the branch's head isn't an ancestor of, and any finding of the public guard in its tree or in the messages of the commits it carries",
    ];
  }
  if (spec.kind === "app-store") {
    return [
      `${name}: TestFlight for ${spec.bundleId} in App Store Connect (${spec.api})`,
      `archives ${spec.repo} at the version on afk's Mac service, scheme ${spec.scheme} (${spec.configuration}) from ${spec.workspace ?? spec.project}, at the next build number`,
      ...(spec.steps.length ? [`runs first: ${spec.steps.join(" && ")}`] : []),
      `signs with ${spec.identity}, fetched for that job alone and deleted after`,
      `${spec.upload ? "uploads" : "validates, and uploads nothing,"} with ${spec.apiKey}`,
      ...(spec.files ? [`files for the steps: ${Object.entries(spec.files).map(([k, v]) => `${k} from ${v}`).join(", ")}`] : []),
    ];
  }
  if (spec.kind === "terraform-job") {
    return [
      `${name}: Terraform root ${spec.repo}/${spec.directory}, run by its job in ${spec.context}/${spec.namespace}`,
      ...(spec.cluster ? [`it changes the cluster ${spec.cluster}, so its deliveries take their turn with the other targets there`] : []),
      "the job plans the version and saves the plan in its namespace; applies exactly that saved plan; a fresh plan must then find nothing to change",
      ...(spec.source ? [`with ${spec.source.paths?.join(", ")} of ${spec.source.repo} beside it, at the commit ${spec.repo}'s ${spec.source.pin} names, on ${spec.source.repo}'s main`] : []),
      ...(spec.expectedChanges ? [`a plan that changes anything is saved and applied only where its changes match ${spec.directory}/${spec.expectedChanges} at the version; a mismatch applies nothing`] : []),
      ...(spec.credential ? [kubeconfigLine(spec.credential)] : []),
      ...(spec.health ? [`health: ${spec.health}`] : []),
    ];
  }
  if (spec.kind === "helm") {
    return [
      spec.source
        ? `${name}: Helm releases installed by ${spec.source.repo}/${spec.script}, run in ${spec.repo}, into ${spec.context}`
        : `${name}: Helm releases installed by ${spec.repo}/${spec.script} into ${spec.context}`,
      ...(spec.source ? [`the script is ${spec.source.repo}'s at the commit ${spec.repo}'s ${spec.source.pin} names, on ${spec.source.repo}'s main`] : []),
      ...(spec.images
        ? [`runs images built from ${spec.images.repo} at the commits the version names: ${Object.entries(spec.images.from).map(([i, at]) => `${i} at ${at}`).join(", ")}; it carries a ${spec.images.repo} commit only once every one does`]
        : []),
      "the script at the version prints what it would install, diffed against the cluster; it installs only that, re-diffed first",
      ...(spec.job
        ? [`installs as a Job in ${spec.context}/${spec.job.namespace}, as ${spec.job.serviceAccount}, on the image ${spec.job.like} runs; it carries on if afk restarts, and afk verifies it when back`]
        : []),
      ...(spec.eks
        ? [
            `reaches EKS cluster ${spec.eks.cluster} in ${spec.eks.region} as ${spec.eks.roleArn}, ${spec.credential ? `signing with the delivery secret's key: ${spec.credential}` : "on afk's own web identity"}; the kubeconfig, context ${spec.context}, is written from EKS at each run and its tokens minted per call`,
          ]
        : spec.credential
          ? [kubeconfigLine(spec.credential)]
          : []),
      ...(spec.release
        ? [`its release copied from ${spec.release.from}'s cluster, from the Zot of the cell hub/release.json names, by the digests it names, into this hub's Zot before the script applies; each side reached as its own target`]
        : []),
      ...(spec.alsoReach ?? []).map((other) => {
        const t = targets.find((x) => x.name === other);
        const context = t?.spec.kind === "helm" ? ` (${t.spec.context})` : "";
        return `its run also reaches ${other}'s cluster${context}, as that target is delivered`;
      }),
      ...(spec.health ? [`health: ${spec.health}`] : []),
    ];
  }
  if (spec.kind === "terraform") {
    return [
      `${name}: Terraform Cloud workspace ${spec.organization}/${spec.workspace} at ${spec.api}`,
      `plans ${spec.repo}${spec.directory ? `/${spec.directory}` : ""} at the version, auto-apply off; applies exactly the judged run`,
      `token: ${spec.credential}`,
      ...(spec.config ? [`variables from ${spec.config.source}, by name and hash`] : []),
      ...(spec.health ? [`health: ${spec.health}`] : []),
    ];
  }
  return [
    `${name}: follows ${spec.pointer.repo} ${spec.pointer.branch}, which only deliveries move`,
    spec.platform ? `runs on ${spec.platform}: every image it takes is built for that` : "declares no platform, so a delivery that builds images refuses it",
    spec.sync.by === "argocd"
      ? `ArgoCD app ${spec.sync.app} at ${spec.sync.server}${spec.sync.credential ? `, token ${spec.sync.credential}` : ""}`
      : `afk rolls it out into ${spec.sync.context}/${spec.sync.namespace}${spec.sync.credential ? `, kubeconfig ${spec.sync.credential}` : ""}`,
    ...(spec.registry ? [`images by digest into ${spec.registry.host}/${spec.registry.prefix}${spec.registry.credential ? `, sign-in ${spec.registry.credential}` : ""}`] : []),
    ...(spec.images
      ? [`images built from ${spec.images.repo} at the commits the version names: ${Object.entries(spec.images.from).map(([i, at]) => `${i} at ${at}`).join(", ")}`]
      : []),
    ...Object.entries(spec.buildSecrets ?? {}).flatMap(([image, secrets]) =>
      Object.entries(secrets).map(([id, ref]) => `${image}'s delivery build mounts the build secret ${id} from ${ref}; no other build of ${image} does`),
    ),
    ...(spec.config
      ? [spec.config.store === "kubernetes-secret" ? `config into Secret ${spec.config.name} from ${spec.config.source}` : `config into Key Vault ${spec.config.vault} from ${spec.config.source}, as ${spec.config.credential}`]
      : []),
    ...(spec.migrations ? [migrationsLine(spec, spec.migrations)] : []),
    ...(spec.health ? [`health: ${spec.health}`] : []),
  ];
}
