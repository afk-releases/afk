import { createHash, createPrivateKey, createPublicKey, type KeyObject, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { spawn } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ClockSpec } from "../clock";
import { getDeliveryTarget, listDeliveryTargets } from "../store/bound/deliveries";
import { listProducts } from "../store/bound/products";
import { getSetting, setSettingQuietly } from "../store/bound/settings";
import { finishToolCall, listDeclaredTools, recordToolCall } from "../store/bound/tools";
import type { AfkToolSpec } from "../domain/declared-tools";
import type { Product } from "../domain/products";
import type { HelmTargetSpec, TerraformJobTargetSpec } from "../domain/releases";
import { archive, failedTail, jobEnds, jobKilledWords, jobLog, jobPeakWords, jobPollMs, type Kube, pack, PACK_BYTES, readJob } from "../delivery/delivery-job";
import { egressListLineIn } from "../egress-list-reading";
import { peakOf } from "../memory-peak";
import { OUTPUT_TAIL } from "../output-tail";
import { commandEnv, kubeAs, must, run, tool } from "../delivery/exec";
import { copyRelease, sideOf } from "../delivery/release-copy";
import { mirrorFor } from "../delivery/throwaway-checks";
import {
  COPY_INSTALL_DEADLINE_S,
  COPY_INSTALL_LABEL,
  COPY_TOOLS_IMAGE,
  copyCredentialSecret,
  copyInstallEgress,
  copyGuardJob,
  copyInstallJob,
  copyKubeconfig,
  listedProviders,
  logLines,
  sealKey,
  unseal,
} from "../delivery/throwaway-job";
import { groupOf, handCellKubeconfig, handOver, ownCommit, refusedKubeconfig, removeKubeconfigs, runJob, summary, tailOf, throwawayConfig, type SealedCluster, type ThrowawayConfig } from "../afk-tools/throwaway";
import { closeThrowawayRoutes } from "../gateway/throwaway-routes";
import { bareRepoPath } from "../git-remote";
import { isPlatformProduct } from "../history/reach";
import { kvDelete, kvRead, kvWrite, openBaoConfig, serverLogin } from "../openbao";
import { removeTree } from "../remove-tree";
import { putSessionFile, withdrawSessionFile } from "../session-files";
import { buildCopyImages, heldCopyBuilds, type CopyImageEntry } from "../cells/release";
import { COPY_FAILED_MS, COPY_MAX_AGE_MS, FULL_COPY_KEEPS, holderLive, holderRests, READY_COPY_KEEPS, type CopyHolder } from "./copies";
import { COPY_WAIT_NAMES } from "../domain/todos";
import { CEILING_REST_MS } from "./copy-wait";
import { log } from "../log";
import { COPY_HOURLY, COPY_SIZES, copyHourly, FAMILY_VCPUS, queuePlace, readFullCopies, type CopyNodes, type CopySize, type FullCopy, type FullCopyState, type KindSize } from "./full-copy-lines";
import { MAIN_UNREAD, MAIN_WORD, mainRefOf } from "../main-ref";
import { claimCopyMap, mapSweepWords, sweepMapsIn } from "./copy-maps";

/**
 * A full copy (AFK-3161): afk's own install, its cluster-base, hub and
 * cell, at one commit, on a throwaway AKS cluster in the installation's
 * sandbox, held by a Do or the Verify of its change. A pinned copy is a
 * slim cell's environment; a full copy is the platform itself, for a change
 * to its own parts: charts, install scripts, the cell agent, images or
 * fences. The Security standard's *Full copies* and the Ops policy's
 * *full copies* bullet are what it holds:
 *
 * - **Made** by afk for the holder through terraform-throwaway's route, as
 *   the sandbox runner: afk-deploy's `throwaway/copy` root at main, so no
 *   branch shapes the cluster, as the group `afk-tw-<ref>-<name>` in a
 *   free slot of the sandbox's network. The apply mints the holder's
 *   kubeconfig, as for any throwaway, and the copy's admin credential.
 * - **The admin credential** is a ServiceAccount token of that cluster
 *   alone, expiring with the group. afk's server keeps it in OpenBao
 *   (`afk/copies/<group>`), hands it to an install run as a Secret read into
 *   a mode-600 file and deleted after, and never to a session.
 * - **Images:** the cell serving afk builds what a release builds at the
 *   commit (`buildCopyImages`), unsigned and recorded as no release, and afk
 *   copies them by digest into the copy's own Zot through the copy's API,
 *   in a process of its own beside the server (`copyRelease`, AFK-9501).
 * - **Installed** by the holder's commit's `deploy/copy/install.sh`, in two
 *   Jobs on afk's executor (`copyInstallJob`), once the images are built:
 *   `base` until the copy's Zot answers, then, once the images are in it,
 *   `rest`. Each reaches the copy's
 *   API server alone, and the charts and manifests it installs come packed
 *   beside its tree, fetched here from the hosts {@link COPY_SOURCE_HOSTS}
 *   names and checked against the sha256 the commit's
 *   `deploy/copy/sources.json` gives each.
 * - **The metadata block** is read and applied again after the install,
 *   by afk's fixed guard (`copyGuardJob`) with the copy's own credential,
 *   and an install that lifted it is recorded. The sandbox runner's rights
 *   never reach a copy once its install has run.
 * - **Ends** when the holder lands, rests or closes its todo, 24 hours after
 *   its apply, or five minutes after it failed: its group deleted through
 *   terraform-throwaway's destroy, its routes closed, its credential
 *   deleted. The sandbox's sweep takes any left.
 * - **At once:** as many as {@link copiesAtOnce} reads from the sandbox's
 *   declared slots, each `one` copy on a node size whose family has room
 *   ({@link roomFor}, AFK-10446); one asked past that, or with no family
 *   to take, waits, queued, as one whose apply found no free slot or quota
 *   does.
 *
 * - **A second** a Do may hold beside the first (`copy2`), and afk runs an
 *   installation's move between the two for it (copy-moves.ts, AFK-10068):
 *   the `rest` phase hands back the copy's OpenBao recovery keys sealed to a
 *   key of that run's alone, kept beside its admin credential.
 *
 * A **kind copy** (AFK-6948) is made, held, sized and ended as a full copy
 * is, but its install is the commit's `deploy/copy/kind.sh` in place of
 * afk's charts: one privileged pod in namespace `kind` running Docker, where
 * its holder runs the local sample (`deploy/local/up.sh`) by exec. afk hands
 * the pod what the sample would fetch: kind and the charts (packed, from the
 * commit's `deploy/copy/kind/sources.json` beside `sources.json`), the hub,
 * runner, default and shell images the cell built ({@link KIND_IMAGES},
 * copied into the pod's registry), and the commit itself, as a git bundle
 * streamed in over the copy's API (`handInCommit`). One asked with a second
 * commit `beside` its own (AFK-11586), for a rehearsal of the sample's upgrade
 * from it, holds that commit's four images, its history and its charts too.
 *
 * A copy's record is the setting `full_copies`, by group, which the Cells
 * card reads. A copy being made when the hub restarts is taken up again by
 * the next lifetime ({@link resumeCopy}, AFK-9985). Each run's credential
 * Secret is named in the setting `full_copy_secrets` from before it is made
 * until it is deleted ({@link CopySecretRow}, AFK-10342).
 */

/**
 * The most full copies at once in a sandbox (AFK-8989): each holds a slot of
 * the sandbox's network, so its declared slots less one, the one kept for a
 * Do's throwaway cloud, which is refused at its apply rather than queued
 * where every slot is taken. Dev Squad's sandbox declares four (tw0 to tw3),
 * so three, the three its accepted Ops policy allows beside one throwaway
 * cloud. A sandbox that declares no slots is bounded at one: each start
 * builds its commit's images and runs apply Jobs before its quota could
 * refuse it. A copy that finds no room past this still queues (`NO_ROOM`).
 */
export function copiesAtOnce(config: Pick<ThrowawayConfig, "slots">): number {
  return Math.max(1, Object.keys(config.slots).length - 1);
}

export { COPY_HOURLY, COPY_SIZES };
export type { CopyNodes, CopySize, FullCopy, FullCopyState, KindSize };

/** The vCPUs each family holds for a copy: a `one` copy's 8 on its size's family, and a `three` copy's E4ps_v6, D4ps_v6 and D2ps_v6. */
function familiesOf(c: Pick<FullCopy, "nodes" | "size">): Record<string, number> {
  if (c.nodes === "three") return { StandardEpsv6Family: 4, StandardDpsv6Family: 6 };
  return { [COPY_SIZES.find((s) => s.size === c.size)?.family ?? "StandardDpsv6Family"]: 8 };
}

/**
 * Where a copy fits beside those standing (AFK-10446): for a `one` copy the
 * first of {@link COPY_SIZES} whose family has 8 vCPUs left of
 * {@link FAMILY_VCPUS} and which Azure hasn't refused it since its last wait
 * (`roomSkips`); for a `three` copy its own shape; null where none fits, so
 * it waits queued without an apply. Every copy past its queue holds its
 * family until its record is gone, a failed one's cluster included.
 */
export function roomFor(c: Pick<FullCopy, "nodes" | "roomSkips">, standing: Pick<FullCopy, "nodes" | "size">[]): { size?: CopySize } | null {
  const used: Record<string, number> = {};
  for (const s of standing) for (const [family, n] of Object.entries(familiesOf(s))) used[family] = (used[family] ?? 0) + n;
  const fits = (family: string, n: number) => (used[family] ?? 0) + n <= FAMILY_VCPUS && !c.roomSkips?.includes(family);
  if (c.nodes === "three") return Object.entries(familiesOf(c)).every(([family, n]) => fits(family, n)) ? {} : null;
  const size = COPY_SIZES.find((s) => fits(s.family, 8));
  return size ? { size: size.size } : null;
}

/** The family of {@link COPY_SIZES} a quota refusal names, as AKS or Compute words it; null for the region's quota or any other. */
export function refusedFamily(out: string): string | null {
  const m = /remaining \d+ for family (\w+)/i.exec(out) ?? /exceeding approved (\w+) Cores quota/i.exec(out);
  if (!m) return null;
  return COPY_SIZES.find((s) => s.family.toLowerCase() === m[1].toLowerCase())?.family ?? null;
}

/**
 * A kind copy's size unless its holder names one (AFK-6948): the Ops
 * policy's local-sample venue, 16 GiB and 6 CPUs, on the copy's one 8-vCPU
 * node, which holds at most {@link KIND_MOST} beside AKS's own pods.
 */
export const KIND_DEFAULT: KindSize = { memoryGiB: 16, cpus: 6 };
export const KIND_MOST: KindSize = { memoryGiB: 24, cpus: 8 };

/** The images the local sample's images.sh builds, which a kind copy takes from the cell's build of the commit instead. */
export const KIND_IMAGES = ["hub", "runner", "default", "shell"] as const;

/**
 * Where a kind copy's pod runs, and the label it carries: kind.sh makes both.
 * afk finds the pod by its label, never by a name, since the commit's kind.sh
 * names it: `kind` where it is a bare pod, `kind-0` where a StatefulSet keeps
 * it (AFK-3833).
 */
export const KIND_NS = "kind";
export const KIND_LABEL = "app=kind";


/** The hosts a copy's packed sources may come from: chart repositories and release downloads, read without a credential. */
export const COPY_SOURCE_HOSTS = [
  "charts.jetstack.io",
  "cloudnative-pg.github.io",
  "charts.external-secrets.io",
  "openbao.github.io",
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "registry-1.docker.io",
  "auth.docker.io",
  "production.cloudflare.docker.com",
  "production.cloudfront.docker.com",
  "quay.io",
  "cdn01.quay.io",
  "cdn02.quay.io",
  "cdn03.quay.io",
] as const;

const KEY = "full_copies";

const readAll = readFullCopies;

const g = globalThis as unknown as { __afkFullCopies?: Promise<unknown>; __afkFullCopyRuns?: Set<string>; __afkFullCopyEnds?: Map<string, Promise<boolean>>; __afkCopySecrets?: Set<string>; __afkCopySwept?: Set<string> };

/** Each read-modify-write of the record as one step, on globalThis since the tool and the clock run in different bundles. */
function serially<T>(fn: () => Promise<T>): Promise<T> {
  const next = (g.__afkFullCopies ?? Promise.resolve()).then(fn, fn);
  g.__afkFullCopies = next.catch(() => {});
  return next;
}

/** The groups this lifetime is making: a copy in `making` or `installing` that isn't here was being made by one before a restart. */
const runs = () => (g.__afkFullCopyRuns ??= new Set<string>());

/** The ends under way, by group: a second caller shares the first's rather than destroying the group again beside it. */
const ends = () => (g.__afkFullCopyEnds ??= new Map<string, Promise<boolean>>());

/** The runs' credential Secrets this lifetime holds, by name: one labelled for a copy that isn't here was left by a lifetime before a restart (AFK-10304). */
export const heldSecrets = () => (g.__afkCopySecrets ??= new Set<string>());

/** The ended runs' credential Secrets this lifetime has deleted, by name, so each is tried once. */
const sweptSecrets = () => (g.__afkCopySwept ??= new Set<string>());

/**
 * A run's credential Secret as the store names it, by the Secret's name, in
 * the setting `full_copy_secrets` (AFK-10342): written before the Secret is
 * made and cleared once it is deleted, so a lifetime cut off between making
 * the Secret and its Job leaves a name to delete it by. `at` is when the row
 * was written, on the hub's clock.
 */
export interface CopySecretRow {
  product: string;
  group: string;
  job: string;
  at: string;
}

const SECRETS_KEY = "full_copy_secrets";

/** How long after its row a run's Job may still be coming: the row comes before the Secret, and the Secret before its Job. */
export const COPY_SECRET_MARGIN_MS = 10 * 60_000;

/** Every run's credential Secret the store names. */
export async function copySecretRows(): Promise<Record<string, CopySecretRow>> {
  try {
    return JSON.parse((await getSetting(SECRETS_KEY)) ?? "{}") as Record<string, CopySecretRow>;
  } catch {
    return {};
  }
}

/** Change the rows as one step, in the same line as the copies' record. */
function changeSecretRows(fn: (rows: Record<string, CopySecretRow>) => void): Promise<void> {
  return serially(async () => {
    const rows = await copySecretRows();
    fn(rows);
    await setSettingQuietly(SECRETS_KEY, JSON.stringify(rows));
  });
}

/** A run's credential Secret named in the store before it is made. */
const noteSecret = (secret: string, row: CopySecretRow) =>
  changeSecretRows((rows) => {
    rows[secret] = row;
  });

/** The rows of Secrets that have been deleted, cleared. */
const clearSecrets = (secrets: string[]) =>
  changeSecretRows((rows) => {
    for (const s of secrets) delete rows[s];
  });

/** Change one copy's record; null removes it. */
async function update(group: string, fn: (c: FullCopy) => FullCopy | null): Promise<FullCopy | null> {
  return serially(async () => {
    const all = await readAll();
    const was = all[group];
    if (!was) return null;
    const now = fn(was);
    if (now) all[group] = now;
    else delete all[group];
    await setSettingQuietly(KEY, JSON.stringify(all));
    return now;
  });
}

/** What a copy's record keeps of what it did: as much as any run's output (`OUTPUT_TAIL`, AFK-8998), in whole lines, the newest. */
export function keptLines(text: string): string {
  return text.length <= OUTPUT_TAIL ? text : text.slice(-OUTPUT_TAIL).replace(/^[^\n]*\n/, "");
}

/** A line of what a copy did, kept with the rest, and its step. */
async function say(group: string, line: string, step?: string): Promise<void> {
  log.info("full-copies", `${group}: ${line}`);
  await update(group, (c) => ({ ...c, ...(step ? { step } : {}), output: keptLines([...c.output.split("\n").filter(Boolean), ...line.split("\n")].join("\n")) }));
}

/** Every full copy as recorded. */
export async function fullCopies(): Promise<FullCopy[]> {
  return Object.values(await readAll());
}

/** What a copy has cost so far, by its size and the hours since its apply. */
export function costSoFar(c: Pick<FullCopy, "madeAt" | "nodes" | "size">, now = Date.now()): number {
  if (!c.madeAt) return 0;
  const hours = Math.max(0, now - Date.parse(c.madeAt)) / 3_600_000;
  return Math.round(hours * copyHourly(c) * 100) / 100;
}

/* ---------- where a copy is made, and from what ---------- */

/** The sandbox as the product's terraform-throwaway declares it, and its step's reach: what every copy of the product is made with. */
export interface SandboxReach {
  toolName: string;
  step: string;
  config: ThrowawayConfig;
  context: string;
  credential: string | null;
  spec: TerraformJobTargetSpec;
}

export async function sandboxOf(product: Product): Promise<SandboxReach> {
  for (const declared of await listDeclaredTools(product.id)) {
    const spec = declared.spec as AfkToolSpec;
    if ((spec as { afk?: string }).afk !== "terraform-throwaway") continue;
    const parsed = throwawayConfig.safeParse(spec.config ?? {});
    if (!parsed.success) throw new Error(`${declared.name}'s config doesn't fit, so no copy is made`);
    const step = spec.steps[0];
    const target = step ? await getDeliveryTarget(product.id, step.step) : null;
    if (!step || !target || target.spec.kind !== "terraform-job") throw new Error(`${declared.name} runs on no terraform-job step, so no copy is made`);
    return { toolName: declared.name, step: step.step, config: parsed.data, context: target.spec.context, credential: step.credential, spec: target.spec };
  }
  throw new Error(`${product.name} declares no terraform-throwaway, so it has no sandbox to make a full copy in`);
}

/**
 * Where the cell's built images are read: the cell's Zot, through the
 * credential of the hub target other hubs take their release from
 * (`release.from`), whose cluster the building cell shares, in the
 * namespace that hub's release.json and its cell's cell.env name.
 */
export async function cellZotOf(product: Product): Promise<{ target: string; spec: HelmTargetSpec; namespace: string }> {
  const targets = await listDeliveryTargets(product.id);
  const froms = new Set(targets.flatMap((t) => (t.spec.kind === "helm" && t.spec.release?.from ? [t.spec.release.from] : [])));
  if (froms.size !== 1) throw new Error(`no one hub target is the one others take their release from (${[...froms].join(", ") || "none"}), so the cell's Zot has no reach`);
  const name = [...froms][0];
  const source = targets.find((t) => t.name === name);
  if (!source || source.spec.kind !== "helm") throw new Error(`${name} isn't a helm target`);
  const spec = source.spec;
  const bare = bareRepoPath(product.slug, spec.repo);
  const hubDir = spec.script.trim().split(/\s+/)[1];
  const main = await mainRefOf(bare);
  if (!main) throw new Error(`${spec.repo}: ${MAIN_UNREAD}`);
  const show = async (p: string) => {
    const r = await run(tool("git"), ["show", `${main}:${p}`], { cwd: bare });
    if (!r.ok) throw new Error(`${spec.repo} has no ${p} on main`);
    return r.stdout;
  };
  const cell = (JSON.parse(await show(`${hubDir}/release.json`)) as { cell?: unknown }).cell;
  if (typeof cell !== "string" || !/^[a-z0-9][-a-z0-9]*$/.test(cell)) throw new Error(`${hubDir}/release.json names no cell`);
  const cellName = /^CELL_NAME=["']?([a-z0-9]([-a-z0-9]*[a-z0-9])?)["']?$/m.exec(await show(`cells/${cell}/cell.env`))?.[1];
  if (!cellName) throw new Error(`cells/${cell}/cell.env names no CELL_NAME`);
  return { target: name, spec, namespace: `afk-cell-${cellName}` };
}

/** One source a commit's `deploy/copy/sources.json` names: a file, its URL (https, or oci:// for a chart in a registry), its sha256. */
export interface CopySource {
  name: string;
  url: string;
  sha256: string;
}

/** A commit's sources, refused where one isn't a plain file name, a listed host or a sha256. */
export function copySources(text: string): CopySource[] {
  const list = JSON.parse(text) as unknown;
  if (!Array.isArray(list)) throw new Error("deploy/copy/sources.json isn't a list");
  return list.map((s: Partial<CopySource>) => {
    if (typeof s?.name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/.test(s.name)) throw new Error(`a source's name must be a plain file name: ${JSON.stringify(s?.name)}`);
    if (typeof s.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(s.sha256)) throw new Error(`${s.name} names no sha256`);
    if (typeof s.url !== "string") throw new Error(`${s.name} names no url`);
    const u = new URL(s.url);
    if (u.protocol !== "https:" && u.protocol !== "oci:") throw new Error(`${s.name}: only https and oci sources are fetched`);
    if (!(COPY_SOURCE_HOSTS as readonly string[]).includes(registryHost(u))) throw new Error(`${s.name}: ${u.hostname} isn't a host a copy's sources come from`);
    return { name: s.name, url: s.url, sha256: s.sha256 };
  });
}

/** What a source fetch reaches the network with; a test stands it in. */
export const sourceDeps = {
  get: (url: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> =>
    new Promise((resolve, reject) => {
      const req = httpsRequest(url, { headers, timeout: 120_000 }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > 64 << 20) return req.destroy(new Error(`${url} answered more than 64 MiB`));
          chunks.push(c);
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : String(v ?? "")])), body: Buffer.concat(chunks) }));
        res.on("error", reject);
      });
      req.on("timeout", () => req.destroy(new Error(`${url} timed out`)));
      req.on("error", reject);
      req.end();
    }),
};

/** The host a source is read from: Docker Hub's charts, named docker.io as Helm names them, from its registry's own host. */
const registryHost = (u: URL) => (u.protocol === "oci:" && u.hostname === "docker.io" ? "registry-1.docker.io" : u.hostname);

/** A GET that follows redirects only to listed hosts. */
async function getListed(url: string, headers: Record<string, string> = {}): Promise<Buffer> {
  let at = url;
  for (let hop = 0; hop < 6; hop++) {
    const host = new URL(at).hostname;
    if (!(COPY_SOURCE_HOSTS as readonly string[]).includes(host)) throw new Error(`${url} leads to ${host}, which isn't a host a copy's sources come from`);
    const r = await sourceDeps.get(at, host === new URL(url).hostname ? headers : {});
    if (r.status >= 300 && r.status < 400 && r.headers.location) {
      at = new URL(r.headers.location, at).toString();
      continue;
    }
    if (r.status !== 200) throw new Error(`${at} answered ${r.status}`);
    return r.body;
  }
  throw new Error(`${url} redirects too often`);
}

/** A Helm chart in an OCI registry, read anonymously, with the pull token its registry's challenge names: its one chart layer. */
async function getOci(url: string): Promise<Buffer> {
  const u = new URL(url);
  const [repo, tag] = u.pathname.slice(1).split(":");
  if (!repo || !tag) throw new Error(`${url} names no repository and tag`);
  const at = `https://${u.hostname}/v2/${repo}/manifests/${tag}`;
  const accept = { Accept: "application/vnd.oci.image.manifest.v1+json" };
  let auth: Record<string, string> = {};
  const first = await sourceDeps.get(at, accept);
  if (first.status === 401) {
    const challenge = first.headers["www-authenticate"] ?? "";
    const p = Object.fromEntries([...challenge.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
    if (!p.realm) throw new Error(`${u.hostname} asked for a sign-in it names no realm for`);
    const tokenAt = `${p.realm}?service=${encodeURIComponent(p.service ?? "")}&scope=${encodeURIComponent(p.scope ?? `repository:${repo}:pull`)}`;
    const t = JSON.parse((await getListed(tokenAt)).toString()) as { token?: string; access_token?: string };
    const token = t.token ?? t.access_token;
    if (!token) throw new Error(`no anonymous token for ${repo}`);
    auth = { Authorization: `Bearer ${token}` };
  }
  const manifest = JSON.parse((await getListed(at, { ...auth, ...accept })).toString()) as { layers?: { mediaType: string; digest: string }[] };
  const layer = manifest.layers?.find((l) => l.mediaType === "application/vnd.cncf.helm.chart.content.v1.tar+gzip");
  if (!layer) throw new Error(`${url} holds no Helm chart`);
  return getListed(`https://${u.hostname}/v2/${repo}/blobs/${layer.digest}`, auth);
}

/** Each source, fetched and checked against its sha256. */
export async function fetchSources(sources: CopySource[]): Promise<{ name: string; body: Buffer }[]> {
  const out: { name: string; body: Buffer }[] = [];
  for (const s of sources) {
    const u = new URL(s.url);
    const body = u.protocol === "oci:" ? await getOci(`oci://${registryHost(u)}${u.pathname}`) : await getListed(s.url);
    const got = createHash("sha256").update(body).digest("hex");
    if (got !== s.sha256) throw new Error(`${s.name} from ${s.url} hashes ${got}, not the ${s.sha256} the commit names`);
    out.push({ name: s.name, body });
  }
  return out;
}

/**
 * Files split into ConfigMaps' worth, each bin's bytes at most what `pack`
 * admits, counted decoded as it counts them (PACK_BYTES, AFK-8809). A file
 * past `limit` goes as parts, `<name>.part<i>` in order, which
 * deploy/copy/install.sh puts back together, so reaching the limit costs one
 * ConfigMap more and refuses nothing.
 */
export function binPack(files: { name: string; body: Buffer }[], limit = PACK_BYTES): { name: string; body: Buffer }[][] {
  const bins: { name: string; body: Buffer }[][] = [];
  let size = Infinity;
  const pieces = files.flatMap((f) =>
    f.body.length <= limit ? [f] : Array.from({ length: Math.ceil(f.body.length / limit) }, (_, i) => ({ name: `${f.name}.part${i}`, body: f.body.subarray(i * limit, (i + 1) * limit) })),
  );
  for (const f of pieces.sort((a, b) => b.body.length - a.body.length)) {
    if (size + f.body.length > limit) {
      bins.push([]);
      size = 0;
    }
    bins[bins.length - 1].push(f);
    size += f.body.length;
  }
  return bins;
}

/* ---------- making one ---------- */

/** The copy's admin credential as afk's server keeps it. */
interface AdminCredential {
  server: string;
  ca: string;
  token: string;
  expires: string;
  /** The password of the copy's Dex user, minted for this copy alone: its holder's sign-in to the copy's board. */
  signIn?: string;
  /** Its OpenBao's recovery keys, one a line, as its install handed them back sealed (AFK-10068): what an installation's move between a holder's copies needs. */
  recovery?: string;
}

const credentialPath = (group: string) => `copies/${group}`;

async function keepCredential(group: string, c: AdminCredential): Promise<void> {
  const config = openBaoConfig();
  if (!config) throw new Error("this afk is not on OpenBao, so it has nowhere to keep a copy's admin credential");
  await kvWrite(await serverLogin(config), "afk", credentialPath(group), { ...c }, config);
}

export async function credentialOf(group: string): Promise<AdminCredential> {
  const config = openBaoConfig();
  if (!config) throw new Error("this afk is not on OpenBao");
  const c = (await kvRead(await serverLogin(config), "afk", credentialPath(group), config)) as AdminCredential | null;
  if (!c?.token) throw new Error(`${group}'s admin credential isn't kept`);
  return c;
}

/**
 * The key an apply seals the copy's admin credential to, kept at the
 * credential's own path from just before the apply until keepCredential
 * replaces it, so a lifetime after a restart can read what the apply sealed
 * (AFK-10084). A fresh key for each apply, never logged; an apply that fails
 * clears it.
 */
async function keepSeal(group: string, privateKey: KeyObject): Promise<void> {
  const config = openBaoConfig();
  if (!config) throw new Error("this afk is not on OpenBao, so it has nowhere to keep a copy's seal key");
  await kvWrite(await serverLogin(config), "afk", credentialPath(group), { seal: privateKey.export({ type: "pkcs8", format: "pem" }).toString() }, config);
}

/** The seal key {@link keepSeal} kept for a copy's apply, or null where none is (kept): its credential has replaced it, or its apply never started. */
async function sealOf(group: string): Promise<KeyObject | null> {
  const config = openBaoConfig();
  if (!config) return null;
  const c = (await kvRead(await serverLogin(config), "afk", credentialPath(group), config)) as { seal?: string } | null;
  return c?.seal ? createPrivateKey(c.seal) : null;
}

async function forgetCredential(group: string): Promise<void> {
  const config = openBaoConfig();
  if (config) await kvDelete(await serverLogin(config), "afk", credentialPath(group), config);
}

/** Run `fn` with a kubeconfig file of the copy's own, mode 600 in a directory removed after: what the image copy and the readings use. */
export async function asCopy<T>(group: string, fn: (env: Record<string, string>, context: string) => Promise<T>): Promise<T> {
  const c = await fullCopyDeps.credentialOf(group);
  const dir = mkdtempSync(path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-copy-"));
  try {
    const file = path.join(/*turbopackIgnore: true*/ dir, "kubeconfig");
    writeFileSync(file, copyKubeconfig({ context: group, server: c.server, ca: c.ca, token: c.token }), { mode: 0o600 });
    return await fn({ KUBECONFIG: file }, group);
  } finally {
    await removeTree(dir);
  }
}

/** The copy's API server's IPv4 address, as afk's side resolves it: the one address its install Job may reach. */
export const apiAddress = async (host: string) => (await lookup(host, { family: 4 })).address;

/** What `base` reads beside its kubeconfig: the copy's CA, and its Dex user's password where afk minted one. */
export async function baseFiles(group: string): Promise<Record<string, string>> {
  const { signIn } = await fullCopyDeps.credentialOf(group);
  return { ...(await fullCopyDeps.copyCa()), ...(signIn ? { "dex-password": signIn } : {}) };
}

/**
 * One phase of the install, as a Job in the sandbox runner's namespace, and its
 * log. `rest` hands OpenBao's recovery keys back sealed to a key of that run's
 * alone, as its last line (AFK-10068): kept with the copy's admin credential,
 * and taken out of the log handed back.
 */
export async function installPhase(product: Product, sandbox: SandboxReach, copy: FullCopy, phase: "base" | "rest", o: { sources: string[]; image: string; entries: CopyImageEntry[] }): Promise<string> {
  // A kind copy's pod is handed no CA and no board, and hands back no recovery keys: the sample makes its own (AFK-6948).
  const files = phase === "base" && !copy.kind ? await baseFiles(copy.group) : undefined;
  const seal = phase === "rest" && !copy.kind ? sealKey() : null;
  const out = await fullCopyDeps.runOnCopy(product, sandbox, copy, phase, files, (job, secret, host) =>
    copyInstallJob({
      job,
      namespace: sandbox.config.namespace,
      group: copy.group,
      phase,
      image: o.image,
      sources: o.sources,
      secret,
      env: { ...installEnv(copy, host, o.entries), ...(seal ? { AFK_COPY_SEAL: sealArg(seal.publicPem) } : {}) },
      installer: copy.kind ? "kind.sh" : "install.sh",
    }),
  );
  const sealed = logLines(out, "RECOVERY")[0];
  if (seal && sealed) await keepRecovery(copy.group, unseal(seal.privateKey, sealed));
  return withoutSealed(out);
}

/** A run's log without the sealed lines it hands back (AFK-10068): what a copy's output keeps of it. */
export const withoutSealed = (out: string) => out.split("\n").filter((l) => !/^AFK-(RECOVERY|SIGNING|MOVE-SHA): /.test(l)).join("\n");

/** A public key as deploy/copy/seal.py takes it: its modulus and exponent, in hex. */
export function sealArg(publicPem: string): string {
  const jwk = createPublicKey(publicPem).export({ format: "jwk" });
  const hex = (b64: string | undefined) => Buffer.from(b64 ?? "", "base64url").toString("hex");
  return `${hex(jwk.n)}:${hex(jwk.e)}`;
}

/** A copy's OpenBao recovery keys, one a line, kept beside its admin credential, which goes with the copy. */
export async function keepRecovery(group: string, recovery: string): Promise<void> {
  const keys = recovery.split("\n").map((k) => k.trim()).filter(Boolean);
  if (keys.length < 2) throw new Error(`${group}'s install handed back ${keys.length} recovery keys, where OpenBao's seal needs two`);
  await fullCopyDeps.keepCredential(group, { ...(await fullCopyDeps.credentialOf(group)), recovery: keys.join("\n") });
}

/** What an install phase reads from its environment: the commit, the API host, the size, the images, and the sandbox's egress appliance where its apply named one. */
export function installEnv(copy: FullCopy, host: string, entries: CopyImageEntry[]): Record<string, string> {
  return {
    AFK_COPY_SHA: copy.sha,
    AFK_COPY_API: host,
    AFK_COPY_NODES: copy.nodes,
    AFK_COPY_IMAGES: JSON.stringify(entries),
    ...(copy.egress ? { AFK_COPY_EGRESS: copy.egress } : {}),
    // A kind copy's pod's size, as kind.sh writes it into the pod (AFK-6948).
    ...(copy.kind ? { AFK_KIND_MEMORY_GIB: String(copy.kind.memoryGiB), AFK_KIND_CPUS: String(copy.kind.cpus) } : {}),
  };
}

/**
 * One Job against a copy's cluster with its admin credential, from the
 * sandbox runner's namespace: its egress to the copy's API server alone, the
 * credential a Secret made for the run and deleted after it, with any
 * `files` the run reads beside it. A credential that can't be deleted fails
 * the run, since it must not outlive it. Recorded as {@link recordedPhase}.
 */
export async function runOnCopy(
  product: Product,
  sandbox: SandboxReach,
  copy: FullCopy,
  phase: CopyPhase,
  files: Record<string, string> | undefined,
  manifestOf: (job: string, secret: string, host: string) => Record<string, unknown>,
): Promise<string> {
  return recordedPhase(product, copy, phase, (said) => runPhase(sandbox, copy, phase, files, manifestOf, said));
}

/** A run on a copy: an install phase, the guard, or a step of an installation's move (AFK-10068). */
export type CopyPhase = "base" | "rest" | "guard" | `move-${string}`;

/** What each install and guard phase of a copy is recorded under in `tool_calls`, a name of afk's own beside the sandbox's apply and destroy (AFK-9922). */
export const COPY_PHASE_TOOL = "afk:copy_phase";

/** The line a phase's Job says its peak on, as {@link watchPhase} says it: `jobPeakWords`, without its `[afk] `. */
const PEAK_LINE = /^job \S+(?:'s memory peaked at | said no memory peak)/;

/**
 * A phase run as a `tool_calls` row of its own under {@link COPY_PHASE_TOOL}:
 * its output the Job's peak line, and the run's tail where it fails, so a
 * week of the install and guard Jobs' peaks can be read back from the store
 * once the copy has gone (AFK-9922). Its step is the copy's group, as a
 * `run_in_copy` call's is its environment, never the sandbox's step: a call
 * running on a target's step holds deliveries to it (`holds`), and one
 * ending there wakes its Promote again (`callsEndedSince`), and an hour's
 * install would hold hub-infra so. Each line the run says goes to the
 * copy's output as ever.
 */
export async function recordedPhase(
  product: Product,
  copy: FullCopy,
  phase: CopyPhase,
  run: (said: (line: string) => Promise<void>) => Promise<string>,
): Promise<string> {
  const name = phase === "base" || phase === "rest" ? `install-${phase}` : phase;
  const call = await recordToolCall({
    productId: product.id,
    tool: COPY_PHASE_TOOL,
    step: copy.group,
    args: { phase: name, name: copy.name, for: copy.holder },
    command: [COPY_PHASE_TOOL, `phase=${name}`, `full-copy=${copy.group}`],
    sessionId: copy.holder.startsWith("session:") ? copy.holder.slice("session:".length) : null,
    job: "afk",
    state: "running",
  });
  let peak: string | null = null;
  const said = async (line: string) => {
    if (PEAK_LINE.test(line)) peak = line;
    await say(copy.group, line).catch((e) => log.warn("full-copies", `${copy.group}: ${(e as Error).message}`));
  };
  try {
    const out = await run(said);
    await finishToolCall(call.id, { state: "ok", exitCode: 0, output: peak });
    return out;
  } catch (e) {
    // Why it failed, a kill at its limit named, ahead of what its pod said last.
    const output = (e as { output?: string }).output?.split("\n").slice(-40).join("\n");
    await finishToolCall(call.id, { state: "failed", exitCode: 1, output: [peak, e instanceof Error ? e.message : String(e), output].filter(Boolean).join("\n") });
    throw e;
  }
}

/** {@link runOnCopy}'s Job, each line it says passed to `said`. */
async function runPhase(
  sandbox: SandboxReach,
  copy: FullCopy,
  phase: string,
  files: Record<string, string> | undefined,
  manifestOf: (job: string, secret: string, host: string) => Record<string, unknown>,
  said: (line: string) => Promise<void>,
): Promise<string> {
  const c = await fullCopyDeps.credentialOf(copy.group);
  const host = new URL(c.server).hostname;
  const ip = await apiAddress(host);
  const ns = sandbox.config.namespace;
  const stamp = new Date().toISOString().replace(/\D/g, "").slice(4, 14);
  const job = `copy-${phase}-${copy.group.replace(/^afk-tw-/, "")}-${stamp}`.slice(0, 63).replace(/-+$/, "");
  const secret = credentialSecretOf(job);
  heldSecrets().add(secret);
  const run = async () => {
    // Named in the store before it is made, so a lifetime cut off before its Job leaves a name to delete it by (AFK-10342).
    await noteSecret(secret, { product: copy.product, group: copy.group, job, at: new Date().toISOString() });
    return fullCopyDeps.kubeAs({ context: sandbox.context, credential: sandbox.credential }, async (k) => {
      const egress = await k(["apply", "-f", "-"], JSON.stringify(copyInstallEgress({ namespace: ns, group: copy.group, ip })));
      if (!egress.ok) throw new Error(`applying NetworkPolicy for ${copy.group} failed: ${egress.out.slice(-600)}`);
      const made = await k(["create", "-f", "-"], JSON.stringify(copyCredentialSecret({ namespace: ns, group: copy.group, name: secret, files, kubeconfig: copyKubeconfig({ context: "copy", server: `https://${ip}:443`, tlsServerName: host, ca: c.ca, token: c.token }) })));
      if (!made.ok) throw new Error(`the run's credential wasn't made: ${made.out.slice(-400)}`);
      let ended: string | undefined;
      let failed: unknown;
      try {
        const started = await k(["create", "-f", "-"], JSON.stringify(manifestOf(job, secret, host)));
        if (!started.ok) throw new Error(`starting ${job} failed: ${started.out.slice(-600)}`);
        await fullCopyDeps.scheduled(k, ns, job);
        ended = await watchPhase(k, ns, job, said);
      } catch (e) {
        // What the run's pod said, since the pod goes at the deadline and its log with it.
        const report = await podReport(k, ns, job).catch((r) => `its pod couldn't be read: ${(r as Error).message}`);
        failed = Object.assign(e instanceof Error ? e : new Error(String(e)), { output: [tailOf(e), report].filter(Boolean).join("\n") });
      }
      // The credential lives as long as the run; one this fails to delete is left to the clock, by its row (sweepSecretRows).
      const gone = await k(["-n", ns, "delete", "secret", secret, "--ignore-not-found"]);
      if (!gone.ok) throw new Error(`${ns}/${secret}, the run's credential, couldn't be deleted: ${gone.out.slice(-400)}${failed ? `; the run itself failed: ${(failed as Error).message}` : ""}`);
      // A row this fails to clear names a Secret already gone, which the clock deletes again and clears.
      await clearSecrets([secret]).catch((e) => log.warn("full-copies", `${copy.group}: ${secret}'s row wasn't cleared: ${(e as Error).message}`));
      if (failed) throw failed;
      return ended!;
    });
  };
  return run().finally(() => heldSecrets().delete(secret));
}

/** The Secret a run's credential is kept in for as long as the run: named for its Job. */
export const credentialSecretOf = (job: string) => `${job}-credential`.slice(0, 63);

/**
 * How long a run's pod may wait to be placed: the Terraform pool scales up
 * from none, which takes minutes, and a pod no node takes otherwise waits out
 * the whole phase's deadline unseen.
 */
export const COPY_UNSCHEDULED_S = 900;

type PodRead = { status?: { phase?: string; conditions?: { type: string; status: string; reason?: string; message?: string }[]; containerStatuses?: { state?: { waiting?: { reason?: string; message?: string } } }[] } };

/** Wait until a run's pod is placed on a node; throw, with what it waits on, where none takes it in time. */
export async function scheduled(k: Kube, ns: string, job: string, limitS = COPY_UNSCHEDULED_S): Promise<void> {
  const until = Date.now() + limitS * 1000;
  for (;;) {
    const r = await k(["-n", ns, "get", "pods", "-l", `job-name=${job}`, "-o", "json"]);
    const pods = r.ok ? ((JSON.parse(r.stdout) as { items: PodRead[] }).items ?? []) : [];
    if (pods.some((p) => p.status?.conditions?.some((c) => c.type === "PodScheduled" && c.status === "True"))) return;
    if (Date.now() >= until) {
      const why = pods.flatMap((p) => p.status?.conditions ?? []).find((c) => c.type === "PodScheduled")?.message;
      throw new Error(`job ${ns}/${job}'s pod wasn't placed on a node within ${Math.round(limitS / 60)} min${why ? `: ${why}` : pods.length ? "" : ": no pod was made"}`);
    }
    await new Promise((res) => setTimeout(res, jobPollMs()));
  }
}

/**
 * How long before its Job's deadline a phase stops waiting for it: at the
 * deadline the Job's controller deletes the pod, and its log goes with it.
 */
export const COPY_READ_MARGIN_S = 300;

/** How often a running phase's log is read for its new `== step` lines. */
const STEP_READ_MS = 60_000;

/**
 * Wait for a phase's Job, and hand back its log's last 400 lines. Each
 * `== step` line the install prints goes to the copy's output as it comes,
 * so a holder reads how far it has got. A Job still running
 * {@link COPY_READ_MARGIN_S} before its deadline has its log read while its
 * pod lives, and is left to its deadline (the deliverer may not delete
 * Jobs); it throws, with the log's last 40 lines as `output`, there and
 * where the Job failed or is gone.
 */
export async function watchPhase(k: Kube, ns: string, job: string, said: (line: string) => Promise<void>, limitS = COPY_INSTALL_DEADLINE_S - COPY_READ_MARGIN_S): Promise<string> {
  const first = Date.now();
  let told = 0;
  let readAt = 0;
  const tell = async (text: string) => {
    const steps = text.split("\n").filter((l) => l.startsWith("== "));
    for (const l of steps.slice(told)) await said(l.slice(3));
    told = Math.max(told, steps.length);
  };
  for (;;) {
    const read = await readJob(k, ns, job);
    const from = read.startedAt ? Date.parse(read.startedAt) : first;
    const late = Date.now() >= (Number.isNaN(from) ? first : from) + limitS * 1000;
    if (read.state !== "running" || late || Date.now() - readAt >= STEP_READ_MS) {
      const text = await jobLog(k, ns, job);
      readAt = Date.now();
      await tell(text);
      const tail = (n: number) => text.split("\n").slice(-n).join("\n");
      if (read.state !== "running" || late) {
        // The Job's peak and, where it was killed at its memory limit, the words naming it (AFK-8998).
        const ends = read.state === "absent" ? [] : await jobEnds(k, ns, job);
        await said(jobPeakWords(ns, job, peakOf(text), ends.filter((c) => !c.init).at(-1)?.limitBytes ?? null).replace("[afk] ", ""));
        if (read.state === "succeeded") return tail(400);
        const killed = read.state === "failed" ? jobKilledWords(ends) : undefined;
        const why = late ? `was still running ${Math.round(limitS / 60)} min after it started, so its log was read before its deadline` : read.state === "absent" ? "is gone" : killed ? `failed: ${killed}` : "failed";
        throw Object.assign(new Error(`job ${ns}/${job} ${why}`), { output: failedTail(text, ns, job) });
      }
    }
    await new Promise((res) => setTimeout(res, jobPollMs()));
  }
}

/** A run's pod as it stands: its phase, what it waits on, and why it isn't placed or ready. */
export async function podReport(k: Kube, ns: string, job: string): Promise<string> {
  const lines: string[] = [];
  const pods = await k(["-n", ns, "get", "pods", "-l", `job-name=${job}`, "-o", "json"]);
  for (const p of pods.ok ? ((JSON.parse(pods.stdout) as { items: PodRead[] }).items ?? []) : []) {
    const conds = (p.status?.conditions ?? []).filter((c) => c.status !== "True").map((c) => `${c.type}=${c.status}${c.reason ? ` (${c.reason}${c.message ? `: ${c.message}` : ""})` : ""}`);
    const waiting = (p.status?.containerStatuses ?? []).map((c) => c.state?.waiting).filter(Boolean).map((w) => `waiting: ${w!.reason}${w!.message ? `: ${w!.message}` : ""}`);
    lines.push(`its pod: ${p.status?.phase ?? "unknown"}${[...conds, ...waiting].length ? `; ${[...conds, ...waiting].join("; ")}` : ""}`);
  }
  if (pods.ok && !lines.length) lines.push("its pod: none left");
  return lines.join("\n");
}

/**
 * A copy's CA, as the local sample's (deploy/local/up.sh's ca_cnf): it may
 * sign names under afk.localhost alone. Made here, where afk's image has
 * openssl, for the base phase, which keeps it in the copy's cert-manager
 * namespace; the tools image the install runs has none.
 */
export const COPY_CA_CNF = [
  "[req]",
  "distinguished_name = dn",
  "x509_extensions = ca",
  "prompt = no",
  "[dn]",
  "CN = afk full copy CA",
  "[ca]",
  "basicConstraints = critical, CA:true, pathlen:0",
  "keyUsage = critical, keyCertSign, cRLSign",
  "subjectKeyIdentifier = hash",
  "nameConstraints = critical, permitted;DNS:afk.localhost",
  "",
].join("\n");

/** A copy's CA key and certificate, for the base phase's run, as the files /credential holds. */
export async function copyCa(): Promise<{ "ca.key": string; "ca.crt": string }> {
  const dir = mkdtempSync(path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-copy-ca-"));
  try {
    const at = (f: string) => path.join(/*turbopackIgnore: true*/ dir, f);
    writeFileSync(at("ca.cnf"), COPY_CA_CNF);
    await must("openssl", ["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", at("ca.key")], "making the copy's CA key");
    await must("openssl", ["req", "-x509", "-new", "-key", at("ca.key"), "-days", "30", "-config", at("ca.cnf"), "-out", at("ca.crt")], "making the copy's CA certificate");
    return { "ca.key": readFileSync(at("ca.key"), "utf8"), "ca.crt": readFileSync(at("ca.crt"), "utf8") };
  } finally {
    await removeTree(dir);
  }
}

/**
 * What of afk's tree a copy's install runs: the three installs, the copy's
 * own values, the local sample's Dex, what they source, and the providers
 * cluster-base names. The rest of deploy/ and scripts/ would outgrow a
 * ConfigMap (1.3 MiB packed at 290bd84), and no install reads them.
 */
export const COPY_TREE = ["deploy/copy", "deploy/cluster-base", "deploy/hub", "deploy/cell", "deploy/local", "deploy/delivery.sh", "deploy/terraform/throwaway"];

/**
 * Paths grouped into ConfigMaps' worth of archive (AFK-11047): each path's
 * archive measured alone by `sizeOf`, a path past `limit` taken as its
 * children by `childrenOf`, its own files beside its folders, and each placed
 * first-fit, largest first, in the first group whose sizes it fits beside.
 * Each group is then one archive of its own, never a slice of one, since the
 * install Job's UNPACK extracts each map's tree.tgz whole. A file past
 * `limit` alone is refused, as pack would refuse it.
 */
export async function treeGroups(
  paths: string[],
  sizeOf: (p: string) => Promise<number>,
  childrenOf: (p: string) => Promise<string[]>,
  limit = PACK_BYTES,
): Promise<string[][]> {
  const sized: { path: string; size: number }[] = [];
  const measure = async (p: string): Promise<void> => {
    const size = await sizeOf(p);
    if (size <= limit) return void sized.push({ path: p, size });
    const children = await childrenOf(p);
    if (!children.length) throw new Error(`${p} alone packs ${Math.round(size / 1024)} KiB, more than a ConfigMap holds`);
    for (const c of children) await measure(c);
  };
  for (const p of paths) await measure(p);
  const groups: { paths: string[]; size: number }[] = [];
  for (const s of [...sized].sort((a, b) => b.size - a.size)) {
    const fits = groups.find((g) => g.size + s.size <= limit);
    if (fits) {
      fits.paths.push(s.path);
      fits.size += s.size;
    } else groups.push({ paths: [s.path], size: s.size });
  }
  return groups.map((g) => g.paths);
}

/**
 * The tree of `paths` at `sha`, as archives each within `limit` (AFK-11047):
 * one archive of the whole where it fits, as it does while the tree is
 * small, and otherwise one a group of {@link treeGroups}.
 */
export async function treeArchives(repo: string, sha: string, paths = COPY_TREE, limit = PACK_BYTES): Promise<Buffer[]> {
  const whole = await archive(repo, sha, paths);
  if (whole.length <= limit) return [whole];
  const childrenOf = async (p: string) => {
    const listed = await run(tool("git"), ["ls-tree", "--name-only", sha, "--", `${p}/`], { cwd: repo });
    if (!listed.ok) throw new Error(`listing ${p} at ${sha.slice(0, 12)} failed: ${listed.out.slice(-300)}`);
    return listed.stdout.split("\n").filter(Boolean);
  };
  const groups = await treeGroups(paths, async (p) => (await archive(repo, sha, [p])).length, childrenOf, limit);
  return Promise.all(groups.map((g) => archive(repo, sha, g)));
}

/** The sources a commit's lists name, read from afk's bare repo: deploy/copy/sources.json, and a kind copy's deploy/copy/kind/sources.json beside it. */
async function listedSources(afkBare: string, sha: string, kind: boolean): Promise<CopySource[]> {
  const lists = ["deploy/copy/sources.json", ...(kind ? ["deploy/copy/kind/sources.json"] : [])];
  const sources: CopySource[] = [];
  for (const list of lists) {
    const listed = await run(tool("git"), ["show", `${sha}:${list}`], { cwd: afkBare });
    if (!listed.ok) throw new Error(`afk at ${sha.slice(0, 12)} has no ${list}, so it can't be installed as a ${kind ? "kind" : "full"} copy`);
    sources.push(...copySources(listed.stdout));
  }
  return sources;
}

/**
 * The sources of each commit, one a name (AFK-11586): a name two lists pin at
 * one sha256 is fetched once, and one they pin at two sha256s is refused,
 * since the pod's /work/charts holds one file a name.
 */
export function sourcesUnion(sets: { sha: string; sources: CopySource[] }[]): CopySource[] {
  const by = new Map<string, { source: CopySource; sha: string }>();
  for (const { sha, sources } of sets) {
    for (const s of sources) {
      const had = by.get(s.name);
      if (!had) by.set(s.name, { source: s, sha });
      else if (had.source.sha256 !== s.sha256) throw new Error(`afk at ${had.sha.slice(0, 12)} pins ${s.name} at sha256 ${had.source.sha256.slice(0, 12)} and afk at ${sha.slice(0, 12)} at ${s.sha256.slice(0, 12)}, so one kind copy can't hold both commits`);
    }
  }
  return [...by.values()].map((v) => v.source);
}

/** What a copy's install is handed of its commit's sources lists, and of a kind copy's second commit's beside them (AFK-11586): refused where the two pin one name at two sha256s. */
export async function sourcesOf(product: Product, sha: string, kind = false, beside?: string): Promise<CopySource[]> {
  const afkBare = bareRepoPath(product.slug, "afk");
  const sets = [{ sha, sources: await listedSources(afkBare, sha, kind) }];
  if (beside) sets.push({ sha: beside, sources: await listedSources(afkBare, beside, true) });
  return sourcesUnion(sets);
}

/** The tree and the sources a commit's install runs, packed as ConfigMaps in the runner's namespace: their names. The tree is that of the copy's own commit alone, a tree.tgz a map where it outgrows one (AFK-11047), and a kind copy's second commit adds its sources (AFK-11586). */
async function packInstall(product: Product, sandbox: SandboxReach, copy: Pick<FullCopy, "sha" | "kind" | "beside">): Promise<string[]> {
  const afkBare = bareRepoPath(product.slug, "afk");
  const files = await fetchSources(await sourcesOf(product, copy.sha, !!copy.kind, copy.beside));
  const trees = await treeArchives(afkBare, copy.sha);
  const bins = [...trees.map((body) => [{ name: "tree.tgz", body }]), ...binPack(files)];
  const names: string[] = [];
  return fullCopyDeps.kubeAs({ context: sandbox.context, credential: sandbox.credential }, async (k) => {
    for (const bin of bins) {
      const hash = createHash("sha256");
      for (const f of bin) hash.update(f.name).update("\0").update(f.body);
      const name = `copy-src-${hash.digest("hex").slice(0, 16)}`;
      await claimCopyMap(name);
      await pack(k, sandbox.config.namespace, name, `packing ${bin.map((f) => f.name).join(", ")}`, async () => ({
        labels: { [COPY_INSTALL_LABEL]: "source" },
        binaryData: Object.fromEntries(bin.map((f) => [f.name, f.body.toString("base64")])),
      }));
      names.push(name);
    }
    return names;
  });
}

/** The world a copy is made in; tests stand parts of it in. */
export const fullCopyDeps = {
  sandboxOf,
  cellZotOf,
  buildImages: buildCopyImages,
  packInstall,
  scheduled,
  installPhase,
  runOnCopy,
  copyCa,
  apply: applyCopy,
  copyImages,
  handInCommit,
  sourcesOf,
  guard: guardCopy,
  ready: readyCopy,
  readyKind,
  destroy: destroyCopy,
  leftBehind,
  leftSecrets: sweepLeftSecrets,
  sweepMaps: sweepMapsOf,
  endInSandbox,
  kubeAs,
  appliedLog,
  handOver,
  handCellKubeconfig,
  keepCredential,
  credentialOf,
  keepSeal,
  sealOf,
  forgetCredential,
  putFile: putSessionFile,
};

/** The nodes a copy's apply makes, as its record and its call's name them: a `one` copy's size, or a `three` copy's shape. */
export const sizeOf = (c: Pick<FullCopy, "nodes" | "size">): string => (c.nodes === "three" ? "three (E4ps_v6, D4ps_v6, D2ps_v6)" : (c.size ?? "Standard_D8ps_v6"));

/** The root's apply at afk-deploy's main, as the sandbox runner, with the admin credential minted: what it handed back. */
async function applyCopy(product: Product, sandbox: SandboxReach, copy: FullCopy): Promise<{ log: string; seal: ReturnType<typeof sealKey>; admin: SealedCluster }> {
  const { config, spec } = sandbox;
  const deployBare = bareRepoPath(product.slug, spec.repo);
  const at = await ownCommit(deployBare, MAIN_WORD, null);
  if ("refused" in at) throw new Error(`${spec.repo}: ${at.refused}`);
  const dir = config.roots.copy ?? "throwaway/copy";
  const lock = await run(tool("git"), ["show", `${at.commit}:${dir}/.terraform.lock.hcl`], { cwd: deployBare });
  if (!lock.ok) throw new Error(`${spec.repo} has no ${dir} on main`);
  const seal = sealKey();
  const expires = new Date(Date.now() + config.lifeHours * 3600_000).toISOString().replace(/\.\d+Z$/, "Z");
  const call = await recordToolCall({
    productId: product.id,
    tool: sandbox.toolName,
    step: sandbox.step,
    args: { action: "apply", root: "copy", name: copy.name, for: copy.holder, size: sizeOf(copy) },
    command: ["afk:terraform-throwaway", "action=apply", "root=copy", `name=${copy.name}`, `full-copy=${copy.group}`, `size=${sizeOf(copy)}`],
    sessionId: copy.holder.startsWith("session:") ? copy.holder.slice("session:".length) : null,
    job: "afk",
    state: "running",
  });
  try {
    await fullCopyDeps.keepSeal(copy.group, seal.privateKey);
    const log = await kubeAs({ context: sandbox.context, credential: sandbox.credential }, async (k: Kube) =>
      runJob(
        k,
        config,
        {
          mode: "apply",
          group: copy.group,
          ref: copy.ref,
          expires,
          location: config.location,
          root: dir,
          commit: at.commit,
          ceiling: config.ceiling,
          currency: config.currency,
          providers: mirrorFor(lock.stdout, listedProviders()),
          vars: { ...config.vars, group: copy.group, ref: copy.ref, location: config.location, subscription_id: config.subscription, copy_nodes: copy.nodes, ...(copy.size ? { copy_size: copy.size } : {}) },
          slots: config.slots,
          pubkey: seal.publicPem,
          admin: true,
        },
        { name: createHash("sha256").update(`${dir}\0${at.commit}\0copy`).digest("hex").slice(0, 16), tgz: [await archive(deployBare, at.commit, [dir])] },
      ),
    );
    await finishToolCall(call.id, { state: "ok", exitCode: 0, output: summary(log).join("\n") });
    const admin = logLines(log, "ADMIN").map((raw) => JSON.parse(raw) as SealedCluster)[0];
    if (!admin) throw new Error("the apply minted no admin credential");
    return { log, seal, admin };
  } catch (e) {
    await fullCopyDeps.forgetCredential(copy.group).catch(() => {});
    await finishToolCall(call.id, { state: "failed", exitCode: 1, output: tailOf(e).split("\n").slice(-40).join("\n") });
    throw e;
  }
}

/** The images the cell built, by digest, from the cell's Zot into the copy's own (its hub's, or a kind copy's pod's in `namespace`), through each cluster's API. */
async function copyImages(product: Product, copy: FullCopy, entries: CopyImageEntry[], line: (l: string) => void, namespace = "afk"): Promise<void> {
  const cell = await fullCopyDeps.cellZotOf(product);
  await kubeAs({ ...cell.spec, target: cell.target }, (_k, sourceEnv) =>
    asCopy(copy.group, (copyEnv, context) =>
      copyRelease({
        entries: entries.map(({ from, digest, to, tag }) => ({ from, digest, to, tag })),
        source: sideOf(`${cell.target}'s cell`, cell.namespace, cell.spec.context, sourceEnv),
        target: sideOf(namespace === "afk" ? `${copy.group}'s hub` : `${copy.group}'s ${namespace}`, namespace, context, copyEnv),
        log: line,
      }),
    ),
  );
}

/**
 * afk-no-metadata, read and applied again in the copy's cluster after its
 * install, with the copy's own admin credential in a Job running afk's fixed
 * guard: whether the install left it. Nothing of the sandbox runner's
 * reaches the copy once its branch code holds it.
 */
async function guardCopy(product: Product, sandbox: SandboxReach, copy: FullCopy): Promise<boolean> {
  const image = COPY_TOOLS_IMAGE;
  const out = await runOnCopy(product, sandbox, copy, "guard", undefined, (job, secret) => copyGuardJob({ job, namespace: sandbox.config.namespace, group: copy.group, image, secret }));
  if (!/^AFK-METADATA-STANDS=yes$/m.test(out)) throw new Error(`afk-no-metadata couldn't be put back in ${copy.group}:\n${out.split("\n").slice(-10).join("\n")}`);
  return /^AFK-METADATA-HELD=yes$/m.test(out);
}

/** Whether the copy's hub and cell run: a reading of status alone, through its API. */
async function readyCopy(copy: FullCopy): Promise<string | null> {
  return asCopy(copy.group, async (env, context) => {
    const k = (args: string[]) => run(tool("kubectl"), ["--context", context, ...args], { env, timeout: 60_000 });
    const hub = await k(["-n", "afk", "get", "deployment", "afk-hub", "-o", "jsonpath={.status.readyReplicas}"]);
    if (!hub.ok || Number(hub.stdout.trim() || 0) < 1) return `the copy's afk-hub isn't ready${hub.ok ? "" : `: ${hub.out.slice(-200)}`}`;
    // The cell's agent, in its afk-cell-<name> namespace.
    const agents = await k(["get", "deployments", "-A", "--field-selector", "metadata.name=afk-cell-agent", "-o", "jsonpath={range .items[*]}{.status.readyReplicas} {end}"]);
    if (!agents.ok) return `the copy's cell can't be read: ${agents.out.slice(-200)}`;
    if (!agents.stdout.trim().split(/\s+/).some((n) => Number(n) >= 1)) return "the copy's cell agent isn't ready";
    return null;
  });
}

/** Whether a kind copy's pod is ready and its sample's container runs: a reading of status alone, through its API. */
async function readyKind(copy: FullCopy): Promise<string | null> {
  return asCopy(copy.group, async (env, context) => {
    const k = (args: string[]) => run(tool("kubectl"), ["--context", context, "-n", KIND_NS, ...args], { env, timeout: 60_000 });
    const name = await kindPod(k);
    if (typeof name !== "string") return name.why;
    const pod = await k(["get", "pod", name, "-o", "jsonpath={.status.conditions[?(@.type==\"Ready\")].status}"]);
    if (!pod.ok || pod.stdout.trim() !== "True") return `the kind copy's pod isn't ready${pod.ok ? "" : `: ${pod.out.slice(-200)}`}`;
    const sample = await k(["exec", name, "-c", "docker", "--", "docker", "inspect", "-f", "{{.State.Running}}", "sample"]);
    return sample.ok && sample.stdout.trim() === "true" ? null : `the kind copy's sample container isn't running${sample.ok ? "" : `: ${sample.out.slice(-200)}`}`;
  });
}

/** The name of a kind copy's pod, the one labelled {@link KIND_LABEL}, or why there is none to read. */
async function kindPod(k: (args: string[]) => ReturnType<typeof run>): Promise<string | { why: string }> {
  const got = await k(["get", "pods", "-l", KIND_LABEL, "-o", "jsonpath={.items[*].metadata.name}"]);
  if (!got.ok) return { why: `the kind copy's pod can't be read: ${got.out.slice(-200)}` };
  return got.stdout.trim().split(/\s+/).filter(Boolean)[0] ?? { why: `the kind copy has no pod labelled ${KIND_LABEL} yet` };
}

/** How long a commit's bundle may take to stream into a kind copy's pod. */
const HAND_IN_MS = 10 * 60_000;

/**
 * The commit, into a kind copy's pod as `/work/afk.bundle` (AFK-6948): a git
 * bundle of its whole history, which the sample's version counts, made from
 * afk's bare repo through a repo of its own that borrows its objects and
 * names the commit alone, and the copy's second commit as `beside` where it
 * has one (AFK-11586), and streamed in over the copy's API by `kubectl exec`
 * with the copy's credential. kind.sh's rest clones it.
 */
async function handInCommit(product: Product, copy: FullCopy): Promise<string> {
  const bare = path.resolve(/*turbopackIgnore: true*/ bareRepoPath(product.slug, "afk"));
  const dir = mkdtempSync(path.join(/*turbopackIgnore: true*/ tmpdir(), "afk-kind-"));
  try {
    const repo = path.join(/*turbopackIgnore: true*/ dir, "commit.git");
    await must(tool("git"), ["init", "-q", "--bare", repo], "making the commit's repo");
    writeFileSync(path.join(/*turbopackIgnore: true*/ repo, "objects", "info", "alternates"), `${path.join(/*turbopackIgnore: true*/ bare, "objects")}\n`);
    // A branch of its own, its HEAD, so a clone of the bundle checks the commit out.
    await must(tool("git"), ["-C", repo, "update-ref", "refs/heads/copied", copy.sha], `naming ${copy.sha.slice(0, 12)}`);
    await must(tool("git"), ["-C", repo, "symbolic-ref", "HEAD", "refs/heads/copied"], "pointing HEAD at it");
    if (copy.beside) await must(tool("git"), ["-C", repo, "update-ref", "refs/heads/beside", copy.beside], `naming ${copy.beside.slice(0, 12)}`);
    const file = path.join(/*turbopackIgnore: true*/ dir, "afk.bundle");
    await must(tool("git"), ["-C", repo, "bundle", "create", "-q", file, "HEAD", "copied", ...(copy.beside ? ["beside"] : [])], "bundling the commit");
    return await asCopy(copy.group, async (env, context) => {
      const name = await kindPod((args) => run(tool("kubectl"), ["--context", context, "-n", KIND_NS, ...args], { env, timeout: 60_000 }));
      if (typeof name !== "string") throw new Error(name.why);
      const args = ["--context", context, "-n", KIND_NS, "exec", "-i", name, "-c", "docker", "--", "sh", "-c", "cat > /work/afk.bundle.part && mv /work/afk.bundle.part /work/afk.bundle && wc -c < /work/afk.bundle"];
      const out = await streamInto(file, tool("kubectl"), args, { ...(await commandEnv()), ...env });
      return `the commit's bundle${copy.beside ? `, ${copy.beside.slice(0, 12)} beside it,` : ""} is in the pod: ${out.trim()} bytes`;
    });
  } finally {
    await removeTree(dir);
  }
}

/** Run `cmd` with a file as its stdin, and hand back its stdout; throws with its output's tail where it fails or outlasts {@link HAND_IN_MS}. */
function streamInto(file: string, cmd: string, args: string[], env: Record<string, string>): Promise<string> {
  const fd = openSync(file, "r");
  return new Promise<string>((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: tmpdir(), env: env as NodeJS.ProcessEnv, stdio: [fd, "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout!.on("data", (c: Buffer) => (out = (out + c.toString()).slice(-4000)));
    child.stderr!.on("data", (c: Buffer) => (err = (err + c.toString()).slice(-4000)));
    const timer = setTimeout(() => child.kill("SIGTERM"), HAND_IN_MS);
    child.on("error", (e) => (clearTimeout(timer), reject(e)));
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`streaming the commit in ${signal ? `was stopped (${signal})` : `exited ${code}`}: ${(err || out).slice(-600)}`));
    });
  }).finally(() => closeSync(fd));
}

/** The images a kind copy's sample takes, as the cell built them, each tagged as images.sh tags its own build: the commit's first 12 characters. */
export function kindEntries(sha: string, entries: CopyImageEntry[]): CopyImageEntry[] {
  const out = KIND_IMAGES.map((name) => entries.find((e) => e.name === name));
  const missing = KIND_IMAGES.filter((_, i) => !out[i]);
  if (missing.length) throw new Error(`the cell's build of ${sha.slice(0, 12)} holds no ${missing.join(", ")}`);
  return out.map((e) => ({ ...e!, tag: sha.slice(0, 12) }));
}

/** The copy's group deleted through terraform-throwaway's destroy, as the sandbox runner. */
async function destroyCopy(product: Product, sandbox: SandboxReach, copy: FullCopy): Promise<string> {
  const call = await recordToolCall({
    productId: product.id,
    tool: sandbox.toolName,
    step: sandbox.step,
    args: { action: "destroy", name: copy.name, for: copy.holder },
    command: ["afk:terraform-throwaway", "action=destroy", `name=${copy.name}`, `full-copy=${copy.group}`],
    sessionId: null,
    job: "afk",
    state: "running",
  });
  try {
    const log = await kubeAs({ context: sandbox.context, credential: sandbox.credential }, (k: Kube) => runJob(k, sandbox.config, { mode: "destroy", group: copy.group, ref: copy.ref }));
    await finishToolCall(call.id, { state: "ok", exitCode: 0, output: summary(log).join("\n") });
    return summary(log).join("\n");
  } catch (e) {
    await finishToolCall(call.id, { state: "failed", exitCode: 1, output: tailOf(e).split("\n").slice(-40).join("\n") });
    throw e;
  }
}

/** Errors that mean the sandbox has no room now, rather than that the copy can't be made: it waits, queued. A slot two applies claimed at once (throwaway.sh) is one. */
export const NO_ROOM = /holds a live throwaway|every slot of the sandbox|was taken by .* at the same moment|QuotaExceeded|exceeding approved .* quota|OperationNotAllowed[^\n]*quota|InsufficientVCPUQuota/i;

/**
 * Make one copy, start to end: its images built beside its apply, its
 * holder handed its kubeconfig, its sources packed, `base` installed, its
 * images copied in, `rest` installed, the metadata block read and put back,
 * and its health read. Any failure fails the copy, whose clock then ends it
 * (or, where its record can't say so, takes it up again);
 * one for want of room puts it back in the queue, its group deleted.
 */
export async function makeCopy(product: Product, group: string, claimed = false): Promise<void> {
  // A copy startQueued claimed is already this lifetime's to make.
  if (runs().has(group) && !claimed) return;
  runs().add(group);
  try {
    // A try startQueued claimed began at its claim; any other begins now.
    const copy = await update(group, (c) => ({ ...c, state: "making", step: "making the cluster", roomTryAt: claimed && c.roomTryAt ? c.roomTryAt : new Date().toISOString() }));
    if (!copy) return;
    const sandbox = await fullCopyDeps.sandboxOf(product);
    // The cell builds while the cluster is made: both take tens of minutes.
    const building = startBuilds(product, copy);
    let applied: Awaited<ReturnType<typeof applyCopy>>;
    try {
      applied = await fullCopyDeps.apply(product, sandbox, copy);
    } catch (e) {
      const out = tailOf(e);
      if (NO_ROOM.test(out)) {
        await fullCopyDeps.destroy(product, sandbox, copy).catch(() => "");
        const tries = (copy.roomFailures ?? 0) + 1;
        // A family Azure refused is passed for another with room, tried at once and keeping its turn; with none left, it waits, and every family counts again.
        const family = refusedFamily(out);
        const skips = family ? [...(copy.roomSkips ?? []), family] : [];
        const standing = (await fullCopies()).filter((c) => c.group !== group && c.product === copy.product && c.state !== "queued");
        const other = skips.length ? roomFor({ ...copy, roomSkips: skips }, standing) : null;
        const next = new Date(other ? Date.now() : Date.now() + roomWaitMs(tries)).toISOString();
        await say(group, `no room in the sandbox ${other ? `on ${family}, so it is tried again at once on ${sizeOf({ ...copy, ...other })}` : `yet, so it waits its turn, tried again from ${next}`}:\n${out.split("\n").slice(-6).join("\n")}`);
        // Refused in its turn after room freed, it lets the copies after it take theirs; on its own wait, it holds them back. Room that freed during the try is a turn it still has.
        await serially(async () => {
          const all = await readAll();
          const c = all[group];
          if (!c) return;
          const since = Object.values(all).find((x) => x.product === c.product && x.state === "queued" && x.roomFreedAt && c.roomTryAt && x.roomFreedAt > c.roomTryAt)?.roomFreedAt;
          const freed = other ? (c.roomFreedAt ?? since) : since;
          all[group] = { ...c, state: "queued", step: "waiting for room in the sandbox", roomFailures: tries, nextTryAt: next, roomFreedAt: freed, roomPassed: !other && !since && !!c.roomFreedAt, roomSkips: other ? skips : undefined };
          await setSettingQuietly(KEY, JSON.stringify(all));
        });
        return;
      }
      throw e;
    }
    await madeCopy(product, sandbox, copy, applied, building);
  } catch (e) {
    await failCopy(group, e);
  } finally {
    runs().delete(group);
  }
}

/** What a copy's apply handed back: its log, the key its credentials were sealed to, and its admin credential, sealed. */
type Applied = { log: string; seal: { privateKey: KeyObject }; admin: SealedCluster };

/** A copy whose apply has run, made: its admin credential kept in place of its seal key, its holder handed its kubeconfig, its record moved to installing, and its install run. */
async function madeCopy(product: Product, sandbox: SandboxReach, copy: FullCopy, applied: Applied, building?: ReturnType<typeof buildOnce>): Promise<void> {
  const { group } = copy;
  const admin = applied.admin;
  // A kind copy's board is the sample's own, so afk mints it no sign-in (AFK-6948).
  const signIn = copy.kind ? {} : { signIn: randomBytes(18).toString("base64url") };
  await fullCopyDeps.keepCredential(group, { server: admin.server, ca: admin.ca, token: unseal(applied.seal.privateKey, admin.sealed), ...signIn, expires: new Date(Date.now() + admin.life * 1000).toISOString() });
  const holderSession = copy.holder.startsWith("session:") ? copy.holder.slice("session:".length) : null;
  const { lines: handed, owed } = holderSession ? await fullCopyDeps.handOver({ log: applied.log, seal: applied.seal, group, product, sessionId: holderSession }) : { lines: [], owed: [] };
  const egress = egressListLineIn(applied.log)?.appliance;
  await update(group, (c) => ({ ...c, madeAt: new Date().toISOString(), api: new URL(admin.server).hostname, ...(egress ? { egress } : {}), handed, ...(owed.length ? { owed } : {}), state: "installing", step: INSTALL_STEPS[0], roomFailures: 0, nextTryAt: undefined, roomFreedAt: undefined, roomTryAt: undefined, roomPassed: undefined, roomSkips: undefined }));
  // It took the room that freed before its try, so the copies after it wait for the next freeing.
  if (copy.roomTryAt) await roomTaken(copy.product, copy.roomTryAt);
  await say(group, [`made, on ${sizeOf(copy)}:`, ...summary(applied.log), ...handed].join("\n"));
  await installCopy(product, sandbox, group, 0, building);
}

/** A copy's record says it failed, and its clock ends it. Where the store doesn't take the write, it stays making or installing, and the clock takes it up again ({@link resumeCopy}, AFK-9985). */
async function failCopy(group: string, e: unknown): Promise<void> {
  await say(group, `failed: ${tailOf(e).split("\n").slice(-30).join("\n")}`)
    .then(() => update(group, (c) => ({ ...c, state: "failed", failedAt: new Date().toISOString() })))
    .catch((w) => log.warn("full-copies", `${group} failed (${(e as Error).message.split("\n")[0]}), and its record couldn't say so: ${(w as Error).message}`));
}

/**
 * A copy's install, step by step, as its record names the step it is at: what
 * a copy taken up again after a restart goes on from (AFK-9985). The last,
 * the metadata block's guard, leaves the step as `rest` left it.
 */
export const INSTALL_STEPS = ["packing the install", "building images", "installing: base", "copying images", "installing: rest", "guarding"] as const;

const [, , BASE, COPYING, REST, GUARD] = INSTALL_STEPS.map((_, i) => i);

/**
 * A made copy's install from step `from` of {@link INSTALL_STEPS}: its
 * sources packed and its images built wherever a phase still to run needs
 * them, `base` installed, its images copied in, `rest` installed, the
 * metadata block read and put back, and its health read.
 */
async function installCopy(product: Product, sandbox: SandboxReach, group: string, from: number, building?: ReturnType<typeof buildOnce>): Promise<void> {
  const copy = (await readAll())[group];
  if (!copy) throw new Error(`${group}'s record is gone, so nothing holds the copy it made`);
  const line = (l: string) => void say(group, l).catch((e) => log.warn("full-copies", `${group}: ${(e as Error).message}`));
  const image = COPY_TOOLS_IMAGE;
  let sources: string[] = [];
  let entries: CopyImageEntry[] = [];
  if (from <= REST) {
    sources = await fullCopyDeps.packInstall(product, sandbox, copy);
    // The hub's values name its image by digest, so the install starts once the cell has built them.
    await say(group, "waiting for the cell's build of the commit's images", INSTALL_STEPS[1]);
    entries = await builtEntries(product, copy, building);
    await say(group, builtLine(copy, entries), INSTALL_STEPS[Math.max(from, BASE)]);
  }
  if (from <= BASE) await say(group, (await fullCopyDeps.installPhase(product, sandbox, copy, "base", { sources, image, entries })).split("\n").slice(-40).join("\n"), INSTALL_STEPS[COPYING]);
  if (from <= COPYING) {
    // A kind copy's into its pod's registry, and its commit into the pod beside them.
    await fullCopyDeps.copyImages(product, copy, entries, line, copy.kind ? KIND_NS : "afk");
    if (copy.kind) await say(group, await fullCopyDeps.handInCommit(product, copy));
    await say(group, copy.kind ? "starting the sample's container" : "installing the hub, OpenBao and the cell", INSTALL_STEPS[REST]);
  }
  if (from <= REST) await say(group, (await fullCopyDeps.installPhase(product, sandbox, copy, "rest", { sources, image, entries })).split("\n").slice(-40).join("\n"));
  const held = await fullCopyDeps.guard(product, sandbox, copy);
  if (!held) await say(group, "the install lifted afk-no-metadata; it is put back");
  const notReady = await (copy.kind ? fullCopyDeps.readyKind(copy) : fullCopyDeps.ready(copy));
  if (notReady) throw new Error(notReady);
  await update(group, (c) => ({ ...c, state: "ready", step: "ready", readyAt: new Date().toISOString(), metadata: held ? "held" : "lifted and put back" }));
  await say(group, "ready");
}

/**
 * The images a copy's install takes, once the cell has built them: a kind
 * copy's sample takes four of them (AFK-6948), and its second commit's four
 * beside them, each tagged at its own commit (AFK-11586).
 */
async function builtEntries(product: Product, copy: FullCopy, building?: ReturnType<typeof buildOnce>): Promise<CopyImageEntry[]> {
  const built = await (building ?? buildOnce(product, copy.sha));
  if (!copy.kind) return built.entries;
  const own = kindEntries(copy.sha, built.entries);
  return copy.beside ? [...own, ...kindEntries(copy.beside, (await buildOnce(product, copy.beside)).entries)] : own;
}

/** What a copy's output says the cell built: each image by digest, and by tag where a kind copy holds two commits' (AFK-11586). */
function builtLine(copy: Pick<FullCopy, "beside">, entries: CopyImageEntry[]): string {
  const tagged = (e: CopyImageEntry) => (copy.beside ? `${e.name}:${e.tag}` : e.name);
  return `built ${entries.map((e) => `${tagged(e)}@${e.digest.slice(7, 19)}`).join(", ")}`;
}

/** What a lifetime before a restart left a copy's install doing in the sandbox: its newest phase's Job, waited out. */
export interface LeftPhase {
  phase: "base" | "rest" | "guard";
  ok: boolean;
  /** Its log's tail, or why it failed. */
  output: string;
}

type JobItem = { metadata: { name: string; creationTimestamp?: string; labels?: Record<string, string> }; status?: { active?: number; succeeded?: number; failed?: number } };

/**
 * What a lifetime before a restart left running for a copy in the sandbox
 * runner's namespace, waited out (AFK-9985): its throwaway runs, such as an
 * apply, so no second run of the group starts beside one, and its install
 * Jobs, each one's credential Secret deleted once it has ended, since that
 * lifetime can't. Hands back the newest install Job's outcome, or null where
 * it left none.
 */
async function leftBehind(sandbox: SandboxReach, group: string): Promise<LeftPhase | null> {
  return kubeAs({ context: sandbox.context, credential: sandbox.credential }, (k) => leftIn(k, sandbox.config.namespace, group));
}

/** {@link leftBehind} through `k`, in the runner's namespace `ns`. */
export async function leftIn(k: Kube, ns: string, group: string): Promise<LeftPhase | null> {
  const jobs = async (selector: string) => {
    const r = await k(["-n", ns, "get", "jobs", "-l", selector, "-o", "json"]);
    if (!r.ok) throw new Error(`${group}'s Jobs in ${ns} couldn't be read: ${r.out.slice(-300)}`);
    return ((JSON.parse(r.stdout) as { items?: JobItem[] }).items ?? []).sort((a, b) => (a.metadata.creationTimestamp ?? "").localeCompare(b.metadata.creationTimestamp ?? ""));
  };
  const ended = async (job: string) => {
    while ((await readJob(k, ns, job)).state === "running") await new Promise((res) => setTimeout(res, jobPollMs()));
  };
  for (const j of (await jobs(`afk.dev/group=${group}`)).filter((j) => j.status?.active)) await ended(j.metadata.name);
  const phases = await jobs(`${COPY_INSTALL_LABEL}=${group}`);
  const newest = phases.at(-1);
  let left: LeftPhase | null = null;
  if (newest) {
    const phase = (newest.metadata.labels?.["afk.dev/copy-phase"] ?? "") as LeftPhase["phase"];
    left = await watchPhase(k, ns, newest.metadata.name, (l) => say(group, l).catch(() => {})).then(
      (out) => ({ phase, ok: true, output: out.split("\n").slice(-40).join("\n") }),
      (e: unknown) => ({ phase, ok: false, output: tailOf(e) }),
    );
  }
  for (const j of phases) {
    await ended(j.metadata.name);
    const gone = await k(["-n", ns, "delete", "secret", credentialSecretOf(j.metadata.name), "--ignore-not-found"]);
    if (!gone.ok) throw new Error(`${ns}/${credentialSecretOf(j.metadata.name)}, a run's credential, couldn't be deleted: ${gone.out.slice(-400)}`);
  }
  return left;
}

/**
 * Every run's credential Secret for a copy, whichever lifetime made it, deleted
 * by name through the copy's Jobs, as {@link leftSecretsIn} reads them
 * (AFK-10304): at the copy's end, once its cluster is destroyed.
 */
export async function endSecretsIn(k: Kube, ns: string, group: string): Promise<void> {
  const r = await k(["-n", ns, "get", "jobs", "-l", `${COPY_INSTALL_LABEL}=${group}`, "-o", "json"]);
  if (!r.ok) throw new Error(`${group}'s Jobs in ${ns} couldn't be read: ${r.out.slice(-300)}`);
  for (const j of (JSON.parse(r.stdout) as { items?: JobItem[] }).items ?? []) {
    const gone = await k(["-n", ns, "delete", "secret", credentialSecretOf(j.metadata.name), "--ignore-not-found"]);
    if (!gone.ok) throw new Error(`${ns}/${credentialSecretOf(j.metadata.name)}, a run's credential, couldn't be deleted: ${gone.out.slice(-400)}`);
  }
}

/** What a copy leaves in the sandbox runner's namespace, deleted at its end: its runs' egress, and each run's credential, by its Job and by its row. */
async function endInSandbox(sandbox: SandboxReach, group: string): Promise<void> {
  await fullCopyDeps.kubeAs({ context: sandbox.context, credential: sandbox.credential }, async (k) => {
    await k(["-n", sandbox.config.namespace, "delete", "networkpolicy", `copy-${group}`, "--ignore-not-found"]);
    await endSecretsIn(k, sandbox.config.namespace, group);
    await endSecretRowsIn(k, sandbox.config.namespace, group, heldSecrets());
  });
}

/**
 * Every Secret the store names for a copy (AFK-10342), deleted by name at its
 * end, whatever state it ended in. Only the rows no run here holds are
 * cleared: a held run clears its own once its own delete succeeds, so a run
 * between its row and its Secret never makes a Secret after its row is gone.
 */
export async function endSecretRowsIn(k: Kube, ns: string, group: string, held: ReadonlySet<string>): Promise<void> {
  const named = Object.entries(await copySecretRows()).filter(([, r]) => r.group === group).map(([s]) => s);
  for (const secret of named) {
    const gone = await k(["-n", ns, "delete", "secret", secret, "--ignore-not-found"]);
    if (!gone.ok) throw new Error(`${ns}/${secret}, a run's credential, couldn't be deleted: ${gone.out.slice(-400)}`);
  }
  const cleared = named.filter((s) => !held.has(s));
  if (cleared.length) await clearSecrets(cleared);
}

/** A run's credential Secret a lifetime before a restart left, deleted: its copy's group, its name, and how its Job ended. */
export interface LeftSecret {
  group: string;
  secret: string;
  /** How its Job stood: ended, or not there (never made, or gone a day after it ended), read through its row (AFK-10342). */
  job: "succeeded" | "failed" | "absent";
}

/**
 * The credential Secret of every ended run in the runner's namespace `ns`
 * that this lifetime doesn't hold (`held`), deleted by name (AFK-10304), for a
 * copy in any state: what was there to delete. Read through the runs' Jobs,
 * since the deliverer creates and deletes a Secret by name and may not list
 * one, and a Job is kept a day after it ends (`JOB_TTL_S`), longer than any
 * copy lives. Each Job's Secret is tried once a lifetime (`swept`); one whose
 * Job still runs is left to the next tick. A Secret no Job names, left by a
 * lifetime cut off between making it and its Job, is named by its row in the
 * store, which {@link secretRowsIn} reads (AFK-10342).
 */
export async function leftSecretsIn(k: Kube, ns: string, held: ReadonlySet<string>, swept: Set<string>): Promise<LeftSecret[]> {
  const r = await k(["-n", ns, "get", "jobs", "-l", COPY_INSTALL_LABEL, "-o", "json"]);
  if (!r.ok) throw new Error(`the copies' Jobs in ${ns} couldn't be read: ${r.out.slice(-300)}`);
  const left: LeftSecret[] = [];
  for (const j of (JSON.parse(r.stdout) as { items?: JobItem[] }).items ?? []) {
    const secret = credentialSecretOf(j.metadata.name);
    const job = (j.status?.succeeded ?? 0) > 0 ? "succeeded" : (j.status?.failed ?? 0) > 0 ? "failed" : null;
    if (!job || held.has(secret) || swept.has(secret)) continue;
    const gone = await k(["-n", ns, "delete", "secret", secret, "--ignore-not-found"]);
    if (!gone.ok) throw new Error(`${ns}/${secret}, a run's credential, couldn't be deleted: ${gone.out.slice(-400)}`);
    swept.add(secret);
    if (/deleted/.test(gone.stdout)) left.push({ group: j.metadata.labels?.[COPY_INSTALL_LABEL] ?? "", secret, job });
  }
  return left;
}

/** {@link leftSecretsIn} in a product's sandbox. */
async function sweepLeftSecrets(product: Product): Promise<number> {
  const sandbox = await fullCopyDeps.sandboxOf(product);
  const left = await kubeAs({ context: sandbox.context, credential: sandbox.credential }, (k) => leftSecretsIn(k, sandbox.config.namespace, heldSecrets(), sweptSecrets()));
  await tellLeftSecrets(left);
  return left.length;
}

/**
 * The Secret of each row in the store (AFK-10342) that this lifetime doesn't
 * hold (`held`), in the runner's namespace `ns`, deleted by name once its Job
 * has ended, or isn't there `COPY_SECRET_MARGIN_MS` after the row, then its
 * row cleared: what was there to delete. A row whose Job runs, or can't be
 * read, stays for the next tick, as does one whose Secret couldn't be deleted.
 */
export async function secretRowsIn(k: Kube, ns: string, rows: [string, CopySecretRow][], held: ReadonlySet<string>, now = Date.now()): Promise<LeftSecret[]> {
  const left: LeftSecret[] = [];
  const cleared: string[] = [];
  for (const [secret, row] of rows) {
    if (held.has(secret)) continue;
    const job = await readJob(k, ns, row.job).catch((e: unknown) => (log.warn("full-copies", `${row.group}: ${row.job} couldn't be read, so ${secret} waits: ${(e as Error).message}`), null));
    if (!job || job.state === "running") continue;
    if (job.state === "absent" && now - Date.parse(row.at) < COPY_SECRET_MARGIN_MS) continue;
    const gone = await k(["-n", ns, "delete", "secret", secret, "--ignore-not-found"]);
    if (!gone.ok) {
      log.warn("full-copies", `${ns}/${secret}, a run's credential, couldn't be deleted: ${gone.out.slice(-400)}`);
      continue;
    }
    cleared.push(secret);
    if (/deleted/.test(gone.stdout)) left.push({ group: row.group, secret, job: job.state });
  }
  if (cleared.length) await clearSecrets(cleared);
  return left;
}

/** {@link secretRowsIn} over every row the store holds, each in the sandbox of the product it names: a row can outlive its copy's record. */
async function sweepSecretRows(products: Map<string, Product>, now: number): Promise<number> {
  const held = heldSecrets();
  const byProduct = new Map<string, [string, CopySecretRow][]>();
  for (const [secret, row] of Object.entries(await copySecretRows())) {
    if (held.has(secret)) continue;
    byProduct.set(row.product, [...(byProduct.get(row.product) ?? []), [secret, row]]);
  }
  let n = 0;
  for (const [id, rows] of byProduct) {
    const product = products.get(id);
    if (!product) continue;
    try {
      const sandbox = await fullCopyDeps.sandboxOf(product);
      const left = await fullCopyDeps.kubeAs({ context: sandbox.context, credential: sandbox.credential }, (k) => secretRowsIn(k, sandbox.config.namespace, rows, held, now));
      await tellLeftSecrets(left);
      n += left.length;
    } catch (e) {
      log.warn("full-copies", `${product.slug}: ${(e as Error).message}`);
    }
  }
  return n;
}

/** Each left Secret's deletion, said in its copy's output as well as the log: a holder's kubeconfig reads no Secret, and the log goes with the next install. */
export async function tellLeftSecrets(left: LeftSecret[]): Promise<void> {
  for (const l of left) await say(l.group, leftSecretWords(l)).catch((e) => log.warn("full-copies", `${l.group}: ${(e as Error).message}`));
}

/** The line a left Secret's deletion says. */
export const leftSecretWords = (l: LeftSecret) => `${l.secret}, a run's credential a lifetime before a restart left, is deleted: ${l.job === "absent" ? "no Job of it is there" : `its Job ${l.job}`}`;

/** The log of the newest apply a lifetime before a restart left for a copy, once it has ended, where it succeeded (AFK-10084). */
async function appliedLog(sandbox: SandboxReach, group: string): Promise<string | null> {
  return kubeAs({ context: sandbox.context, credential: sandbox.credential }, (k) => appliedIn(k, sandbox.config.namespace, group));
}

/** {@link appliedLog} through `k`, in the runner's namespace `ns`. */
export async function appliedIn(k: Kube, ns: string, group: string): Promise<string | null> {
  const r = await k(["-n", ns, "get", "jobs", "-l", `afk.dev/group=${group},afk.dev/throwaway=apply`, "-o", "json"]);
  if (!r.ok) throw new Error(`${group}'s apply Jobs in ${ns} couldn't be read: ${r.out.slice(-300)}`);
  const newest = ((JSON.parse(r.stdout) as { items?: JobItem[] }).items ?? []).sort((a, b) => (a.metadata.creationTimestamp ?? "").localeCompare(b.metadata.creationTimestamp ?? "")).at(-1);
  if (!newest || (await readJob(k, ns, newest.metadata.name)).state !== "succeeded") return null;
  return jobLog(k, ns, newest.metadata.name);
}

/** What a copy's apply made, where a lifetime before a restart started it: its seal key as kept, and its admin credential from its Job's log. Null where either is gone. */
async function appliedBefore(sandbox: SandboxReach, group: string): Promise<Applied | null> {
  const privateKey = await fullCopyDeps.sealOf(group);
  if (!privateKey) return null;
  const log = await fullCopyDeps.appliedLog(sandbox, group);
  const admin = log ? logLines(log, "ADMIN").map((raw) => JSON.parse(raw) as SealedCluster)[0] : undefined;
  return log && admin ? { log, seal: { privateKey }, admin } : null;
}

/** The step after a phase a lifetime before a restart left, where it succeeded: `guard` again where the guard itself ran, for what it read. */
const AFTER: Record<LeftPhase["phase"], number> = { base: COPYING, rest: GUARD, guard: GUARD };
const AT: Record<LeftPhase["phase"], number> = { base: BASE, rest: REST, guard: GUARD };

/**
 * Take up again a copy a lifetime before a restart was making (AFK-9985),
 * once what that lifetime left running in the sandbox has ended. One whose
 * cluster is made goes on from its step: a phase that lifetime left, done,
 * counts as done, and one that failed fails the copy. One still in its apply
 * goes on once the apply has ended, with the seal key kept for it
 * (AFK-10084); where the apply failed, or its key or its log is gone, its
 * group is deleted, and it goes back in the queue at its place, to be made
 * again without its holder asking.
 */
export async function resumeCopy(product: Product, group: string): Promise<void> {
  if (runs().has(group)) return;
  runs().add(group);
  try {
    const copy = (await readAll())[group];
    if (!copy || (copy.state !== "making" && copy.state !== "installing")) return;
    const sandbox = await fullCopyDeps.sandboxOf(product);
    const left = await fullCopyDeps.leftBehind(sandbox, group);
    if (copy.state === "making" || !copy.madeAt) {
      const applied = await appliedBefore(sandbox, group);
      if (applied) {
        await say(group, "the hub restarted during its apply, which has since made the cluster; it goes on from there");
        await madeCopy(product, sandbox, copy, applied);
        return;
      }
      await fullCopyDeps.destroy(product, sandbox, copy);
      await fullCopyDeps.forgetCredential(group).catch(() => {});
      await say(group, "the hub restarted during its apply, which made nothing it can go on with, so its group is deleted and it is made again from its place in the queue");
      await update(group, (c) => ({ ...c, state: "queued", step: "queued: made again after the hub restarted" }));
      await roomFreedFor(copy.product);
      return;
    }
    let from = Math.max(0, (INSTALL_STEPS as readonly string[]).indexOf(copy.step));
    if (left && AT[left.phase] !== undefined && AT[left.phase] >= from) {
      if (!left.ok) throw Object.assign(new Error(`its ${left.phase} phase failed while the hub restarted`), { output: `its ${left.phase} phase failed while the hub restarted:\n${left.output}` });
      from = AFTER[left.phase];
    }
    await say(group, `the hub restarted while it was at "${copy.step}"; it is taken up again at "${INSTALL_STEPS[from]}"`);
    await installCopy(product, sandbox, group, from);
  } catch (e) {
    await failCopy(group, e);
  } finally {
    runs().delete(group);
  }
}

/**
 * Room freed in a product's sandbox (AFK-10563): a group that held a cluster
 * destroyed, as a copy's end or a hub restart's leaves it. Never counted at a
 * refusal for room, which freed nothing, nor at a make's failure, whose nodes
 * stay until its end. Every copy then queued is tried in its turn, oldest
 * first, whatever its wait ({@link startQueued}).
 */
async function roomFreedFor(product: string): Promise<void> {
  await serially(async () => {
    const all = await readAll();
    const at = new Date().toISOString();
    let n = 0;
    for (const c of Object.values(all)) {
      if (c.product !== product || c.state !== "queued") continue;
      all[c.group] = { ...c, roomFreedAt: at, roomPassed: false };
      n++;
    }
    if (n) await setSettingQuietly(KEY, JSON.stringify(all));
  });
}

/** The room a freeing before a try (`tryAt`) gave taken, so that turn ends: the copies still queued wait for the next freeing, or the oldest for its own wait. A freeing since starts a turn of its own. */
async function roomTaken(product: string, tryAt: string): Promise<void> {
  await serially(async () => {
    const all = await readAll();
    const queued = Object.values(all).filter((c) => c.product === product && c.state === "queued" && c.roomFreedAt && c.roomFreedAt <= tryAt);
    for (const c of queued) all[c.group] = { ...c, roomFreedAt: undefined };
    if (queued.length) await setSettingQuietly(KEY, JSON.stringify(all));
  });
}

/** What a refusal for room says of a copy's like: copies of one shape take the same machines, so one refused in a turn refuses the rest. */
export function roomShape(c: Pick<FullCopy, "nodes">): string {
  return c.nodes;
}

/** How long a copy refused room waits before its next try: two minutes, doubling with each refusal, at most half an hour. */
export function roomWaitMs(tries: number): number {
  return Math.min(2 * 60_000 * 2 ** Math.max(0, tries - 1), 30 * 60_000);
}

const builds = () => ((globalThis as unknown as { __afkCopyBuilds?: Map<string, Promise<Awaited<ReturnType<typeof buildCopyImages>>>> }).__afkCopyBuilds ??= new Map());

/** A copy's build of its commit's images, a kind copy's second commit's started beside it (AFK-11586), which installCopy waits on through buildOnce. */
function startBuilds(product: Product, copy: Pick<FullCopy, "sha" | "beside">): ReturnType<typeof buildOnce> {
  if (copy.beside) void buildOnce(product, copy.beside);
  return buildOnce(product, copy.sha);
}

/** One build of a commit's images for every copy of it, until it fails: a copy tried again for room, or a second holder at the commit, builds nothing again. */
export function buildOnce(product: Product, sha: string): Promise<Awaited<ReturnType<typeof buildCopyImages>>> {
  const held = builds().get(sha);
  if (held) return held;
  const made = fullCopyDeps.buildImages(product, product.repos.find((r) => r.name === "afk")!, sha);
  builds().set(sha, made);
  // What it built stays in the cell's Zot while it is held here: the train drops none of its digests (AFK-7309).
  made.then((b) => builds().get(sha) === made && heldCopyBuilds().set(sha, b.entries)).catch(() => builds().delete(sha));
  // Kept six hours, past any copy's making.
  setTimeout(() => {
    if (builds().get(sha) !== made) return;
    builds().delete(sha);
    heldCopyBuilds().delete(sha);
  }, 6 * 3600_000).unref?.();
  return made;
}

/**
 * End a copy now: its group destroyed, its routes, kubeconfig and credential
 * gone, its record removed. One end of a group at a time: a caller while one
 * is under way is handed that one's answer.
 */
export function endFullCopy(product: Product, group: string, why: string): Promise<boolean> {
  const under = ends().get(group);
  if (under) return under;
  const ending: Promise<boolean> = endOnce(product, group, why).finally(() => {
    if (ends().get(group) === ending) ends().delete(group);
  });
  ends().set(group, ending);
  return ending;
}

async function endOnce(product: Product, group: string, why: string): Promise<boolean> {
  let was: FullCopyState | null = null;
  const copy = await update(group, (c) => ((was = c.state), { ...c, state: "ending", step: `ending: ${why}` }));
  if (!copy) return false;
  log.info("full-copies", `${group} ends: ${why}`);
  try {
    // One still queued made nothing; any other may have made its group, whatever its record says.
    if (was !== "queued") {
      const sandbox = await fullCopyDeps.sandboxOf(product);
      await fullCopyDeps.destroy(product, sandbox, copy);
      await roomFreedFor(copy.product);
      await fullCopyDeps.endInSandbox(sandbox, group);
    }
    await closeThrowawayRoutes([group]);
    if (copy.holder.startsWith("session:")) {
      await removeKubeconfigs(copy.holder.slice("session:".length), group);
      await withdrawSessionFile(copy.holder.slice("session:".length), boardSignInFile(group)).catch(() => false);
    }
    await forgetCredential(group).catch(() => {});
    // Only the copy it ended: a copy asked for since, at the same group, keeps its record.
    await update(group, (c) => (c.requestedAt === copy.requestedAt && c.holder === copy.holder && c.sha === copy.sha ? null : c));
    return true;
  } catch (e) {
    // Its record stays, so the clock tries again; the sandbox's sweep takes the group at its expiry whatever.
    await say(group, `its end failed, and is tried again: ${tailOf(e).split("\n").slice(-6).join("\n")}`);
    return false;
  }
}

/** The Dex user a copy's board signs its holder in as (deploy/local/dex's values). */
export const COPY_BOARD_USER = "admin@afk.localhost";

/** The session file a copy's board sign-in is handed in. */
export const boardSignInFile = (group: string) => `${group}-board.password`;

/**
 * Hand a ready copy's holder the board's sign-in, the password afk minted
 * for that copy's Dex user, as a mode-600 file of its session: written again
 * on each call, withdrawn at the copy's end, and never in an answer or a log.
 */
export async function handBoardSignIn(group: string, holder: CopyHolder): Promise<string> {
  if (!holder.startsWith("session:")) return "no board sign-in: only a session holds one";
  const { signIn } = await fullCopyDeps.credentialOf(group);
  if (!signIn) return "no board sign-in: afk minted none for this copy";
  const put = await fullCopyDeps.putFile(holder.slice("session:".length), boardSignInFile(group), signIn);
  return "refused" in put ? `no board sign-in: ${put.refused}` : `board sign-in: ${COPY_BOARD_USER}, with the password in ${put.path} (mode 600, this copy's alone, gone at its end)`;
}

/**
 * Put again each cell kubeconfig a made copy's holder was refused (AFK-11364),
 * as a pinned_copy call reads it: a copy made while its Do was parked had no
 * runner to take the file. Each put is made outside the record's lock, since
 * one can wait a minute on a pod's runner, and only the cluster it handed is
 * cleared from the record as it then stands. A copy owing none puts nothing.
 * The copy as its holder then reads it, where it put any, and `report` otherwise.
 */
export async function handOwedKubeconfigs(group: string, holder: CopyHolder, report: FullCopyReport): Promise<FullCopyReport> {
  const copy = (await readAll())[group];
  const owed = owedTo(copy, holder);
  let any = false;
  for (const k of owed) {
    const { line, put } = await fullCopyDeps.handCellKubeconfig(holder.slice("session:".length), group, k);
    if (!put) continue;
    any = true;
    await update(group, (c) => (c.holder !== holder ? c : { ...c, owed: c.owed?.filter((o) => o.cluster !== k.cluster), handed: (c.handed ?? []).map((l) => (l.startsWith(refusedKubeconfig(k.cluster)) ? line : l)) }));
    await say(group, `handed again: ${line}`);
  }
  return any ? ((await readFullCopy(group)) ?? report) : report;
}

/** What a copy owes its holder's session: nothing once it failed or is ending, or before it was made. */
function owedTo(copy: FullCopy | undefined, holder: CopyHolder): NonNullable<FullCopy["owed"]> {
  if (!copy || copy.holder !== holder) return [];
  if (copy.state !== "installing" && copy.state !== "ready") return [];
  return holder.startsWith("session:") ? (copy.owed ?? []) : [];
}

/** A copy as its holder reads it. */
export interface FullCopyReport {
  group: string;
  /** A kind copy's size (AFK-6948). */
  kind?: KindSize;
  /** A kind copy's second commit (AFK-11586). */
  beside?: string;
  state: FullCopyState;
  step: string;
  sha: string;
  /** Its place in the queue, where it waits. */
  queued?: number;
  /** The nodes it was made on, once it was claimed (AFK-10446). */
  size?: string;
  /** The kubeconfig afk handed the holder, and how to name it. */
  kubeconfig?: string[];
  api?: string;
  age?: string;
  cost?: string;
  metadata?: FullCopy["metadata"];
  output: string;
  next: string;
}

export function reportOf(copy: FullCopy, all: FullCopy[], now = Date.now()): FullCopyReport {
  const hours = copy.madeAt ? (now - Date.parse(copy.madeAt)) / 3_600_000 : 0;
  return {
    group: copy.group,
    state: copy.state,
    step: copy.step,
    sha: copy.sha,
    ...(copy.state === "queued" ? { queued: queuePlace(copy, all) } : { size: sizeOf(copy) }),
    ...(copy.handed?.length ? { kubeconfig: copy.handed } : {}),
    ...(copy.api ? { api: copy.api } : {}),
    ...(copy.madeAt ? { age: `${hours.toFixed(1)} h`, cost: `about £${costSoFar(copy, now).toFixed(2)}` } : {}),
    ...(copy.metadata ? { metadata: copy.metadata } : {}),
    ...(copy.kind ? { kind: copy.kind } : {}),
    beside: copy.beside,
    output: copy.output.split("\n").slice(-30).join("\n"),
    next:
      copy.state === "ready" && copy.kind
        ? `ready: the local sample is yours to run in its pod, by exec with the kubeconfig above, which execs in namespace ${KIND_NS} alone: \`kubectl --kubeconfig <file> -n ${KIND_NS} exec -i "$(kubectl --kubeconfig <file> -n ${KIND_NS} get pod -l ${KIND_LABEL} -o name)" -c docker -- /kind/sample '<command>'\` runs a command at the commit's checkout (/work/afk), with docker, kind, kubectl, helm, node and git, the charts afk packed (AFK_CHARTS_DIR) and the images the cell built at the commit (AFK_LOCAL_IMAGES_FROM), so \`deploy/local/up.sh\` builds nothing but afk/agent; with no command it opens a shell.${besideNext(copy)} Its Docker holds ${copy.kind.memoryGiB} GiB and ${copy.kind.cpus} CPUs. ${readyEnds(copy)}; end it sooner with pinned_copy's kind: true, end: "kind".`
        : copy.state === "ready"
        ? `ready: drive it with the kubeconfig above, and sign in to its board with the signIn line's file (through a relay pod in proof, as Driving and proving features on a pinned copy says). ${readyEnds(copy)}; end it sooner with pinned_copy's full: true, end: "copy" (or "verify" for a Verify's).`
        : copy.state === "failed"
          ? "failed, and ends within five minutes: read the output, fix your branch, push, and call again for a new copy."
          : stillMaking(copy, all),
  };
}

/** What a ready kind copy with a second commit tells its holder of it (AFK-11586): how to rehearse the sample's upgrade from that commit to the copy's own. */
function besideNext(copy: FullCopy): string {
  if (!copy.beside) return "";
  const [from, to] = [copy.beside.slice(0, 12), copy.sha.slice(0, 12)];
  return ` /work/afk holds ${from} too, and the registry its images beside ${to}'s, each tagged at its commit: to rehearse an upgrade, run \`git checkout -q --detach ${from} && deploy/local/up.sh\`, then \`git checkout -q --detach ${to} && deploy/local/up.sh\`.`;
}

/**
 * When a ready copy ends, as its holder hears it. A Do's keeps it across a
 * clock rest and a wait on an answer to its own question (AFK-11117), so it
 * is told to run a long command detached and rest until it reads it, rather
 * than poll on a timer, which the hour ceiling turns into a rest of its own.
 */
function readyEnds(copy: FullCopy): string {
  if (!(COPY_WAIT_NAMES as readonly string[]).includes(copy.name)) return "It ends when you land, rest or close, or 24 hours after it was made";
  return `It is kept while you rest_until a time or wait on an answer to your own question, with whatever runs in it: for a run longer than a few minutes, start it detached with its output in a file, and rest_until when to read it, rather than poll on a background timer, which afk parks after an hour on a rest of ${CEILING_REST_MS / 60_000} minutes, the copy kept. It ends when you land, park on anything else or close, or 24 hours after it was made`;
}

/**
 * What a queued copy, or one being made, tells its holder to do next
 * (AFK-10914): park on it with `wait_for`'s `copy`, which keeps its place
 * and the cluster being made, rather than call again on a timer, which the
 * hour ceiling parks. A Verify's copy has no such wait, so it calls again.
 */
function stillMaking(copy: FullCopy, all: FullCopy[]): string {
  const where = copy.state === "queued" ? `queued at place ${queuePlace(copy, all)} in the sandbox's queue, and once room comes it` : "still being made, which";
  const park = (COPY_WAIT_NAMES as readonly string[]).includes(copy.name)
    ? `park on it with wait_for({ copy: "${copy.name}" }), which keeps its place and revives you once it is ready or has failed`
    : "call again to read it";
  return `${where} takes 40 minutes or more: ${park}.`;
}

/** The name a holder's copy takes within its todo's throwaways: a Do's and its Verify's apart, a Do's second (AFK-10068) apart from its first, and a kind copy (AFK-6948) apart from a full one. */
export const copyNameFor = (verify: boolean, second = false, kind = false) => (kind ? (verify ? "kindv" : "kind") : verify ? "verify" : second ? "copy2" : "copy");

/** The group a todo's Do's, or its Verify's, full copy is; `second`, a Do's second copy, for an installation's move between the two (AFK-10068); `kind`, its kind copy (AFK-6948). */
export async function groupFor(product: Product, ref: string, verify: boolean, second = false, kind = false): Promise<string> {
  return groupOf((await fullCopyDeps.sandboxOf(product)).config, ref, copyNameFor(verify, second, kind));
}

/** A holder's asked size for a kind copy, the default where it names none, refused past what the copy's one node holds. */
export function kindSize(o: { memoryGiB?: number; cpus?: number } = {}): KindSize {
  const size = { memoryGiB: o.memoryGiB ?? KIND_DEFAULT.memoryGiB, cpus: o.cpus ?? KIND_DEFAULT.cpus };
  if (!Number.isInteger(size.memoryGiB) || size.memoryGiB < 4 || size.memoryGiB > KIND_MOST.memoryGiB) throw new Error(`a kind copy holds 4 to ${KIND_MOST.memoryGiB} GiB, whole: not ${size.memoryGiB}`);
  if (!Number.isInteger(size.cpus) || size.cpus < 2 || size.cpus > KIND_MOST.cpus) throw new Error(`a kind copy holds 2 to ${KIND_MOST.cpus} CPUs, whole: not ${size.cpus}`);
  return size;
}

/**
 * The commit of afk a holder names, where it is on main or one of its todo's
 * own branches (`s/<ref>/…`); refused otherwise. Named as `main`, it is the
 * commit of the copy the holder already has (`held`) wherever that is still
 * on main, so a call to keep waiting never remakes the copy each time
 * something lands (AFK-9986): `main` then says where main is now.
 */
export async function commitFor(product: Product, commit: string, ref: string, held?: FullCopy | null): Promise<{ sha: string; main?: string }> {
  const bare = bareRepoPath(product.slug, "afk");
  const named = commit.replace(/^refs\/heads\//, "");
  const at = await ownCommit(bare, named, ref);
  if ("refused" in at) throw new Error(`afk: ${at.refused}`);
  if (named !== MAIN_WORD || !held || held.state === "failed" || held.state === "ending" || held.sha === at.commit) return { sha: at.commit };
  const onMain = await run(tool("git"), ["merge-base", "--is-ancestor", held.sha, at.commit], { cwd: bare });
  return onMain.ok ? { sha: held.sha, main: at.commit } : { sha: at.commit };
}

/** A copy as its holder asks for it, to read whether it holds the copy it asks for again: its commit, a kind copy's second commit (AFK-11586) and its size. */
const askOf = (c: Pick<FullCopy, "sha" | "kind" | "beside">) => [c.sha, c.beside, c.kind?.memoryGiB, c.kind?.cpus].join(" ");

/** What a copy ended for a new ask says its holder asked for. */
function askWords(o: Pick<FullCopy, "sha" | "kind" | "beside">): string {
  const beside = o.beside ? ` beside ${o.beside.slice(0, 12)}` : "";
  return `${o.sha.slice(0, 12)}${beside}${o.kind ? ` at ${o.kind.memoryGiB} GiB and ${o.kind.cpus} CPUs` : ""}`;
}

/**
 * A kind copy's second commit as its holder asks for it (AFK-11586): refused
 * where it isn't a commit, beside a full copy, the copy's own commit, or one
 * whose sources lists pin a name at a sha256 the copy's own don't, before
 * anything is ended or made.
 */
async function refuseBeside(product: Product, o: Pick<FullCopy, "sha" | "kind" | "beside">): Promise<void> {
  if (o.beside === undefined) return;
  if (!/^[0-9a-f]{40}$/.test(o.beside)) throw new Error(`not a commit: ${o.beside}`);
  if (!o.kind) throw new Error("a second commit beside the copy's own is a kind copy's alone: add kind: true");
  if (o.beside === o.sha) throw new Error(`${o.sha.slice(0, 12)} is the copy's own commit already: name another beside it, or none`);
  await fullCopyDeps.sourcesOf(product, o.sha, true, o.beside);
}

/**
 * The second commit a holder names beside its kind copy's own (AFK-11586), as
 * {@link commitFor} reads the copy's own: on main or the todo's own branches,
 * and kept at `main` while the one it holds is still on main.
 */
export async function besideFor(product: Product, beside: string | undefined, ref: string, held?: FullCopy | null): Promise<string | undefined> {
  if (!beside) return undefined;
  return (await commitFor(product, beside, ref, held?.beside ? { ...held, sha: held.beside } : null)).sha;
}

/**
 * Start a full copy of afk at `sha` for `holder`, whose todo is `ref`, or
 * read the one it has: never more than one a holder. A holder asking at
 * another commit has its copy ended and a new one made. It waits, queued,
 * where {@link copiesAtOnce} are being made or run.
 */
export async function startFullCopy(product: Product, o: { sha: string; holder: CopyHolder; ref: string; verify: boolean; second?: boolean; nodes?: CopyNodes; kind?: KindSize; beside?: string }): Promise<FullCopyReport> {
  if (!isPlatformProduct(product)) throw new Error("a full copy is afk's own install, so only afk has one");
  if (!/^[0-9a-f]{40}$/.test(o.sha)) throw new Error(`not a commit: ${o.sha}`);
  await refuseBeside(product, o);
  const sandbox = await fullCopyDeps.sandboxOf(product);
  const group = groupOf(sandbox.config, o.ref, copyNameFor(o.verify, o.second, !!o.kind));
  const all = await readAll();
  const mine = all[group];
  if (mine && mine.holder === o.holder && askOf(mine) === askOf(o) && mine.state !== "failed" && mine.state !== "ending") return reportOf(mine, Object.values(all));
  if (mine) {
    if (mine.holder !== o.holder && mine.state !== "failed") throw new Error(`${group} is held by ${mine.holder}: one copy at a time per todo and holder`);
    if (!(await endFullCopy(product, group, `its holder asked for ${askWords(o)}`))) throw new Error(`${group} couldn't be ended yet; call again in a few minutes`);
  }
  const copy: FullCopy = {
    group,
    product: product.id,
    ref: o.ref,
    holder: o.holder,
    sha: o.sha,
    name: copyNameFor(o.verify, o.second, !!o.kind),
    nodes: o.nodes ?? "one",
    ...(o.kind ? { kind: o.kind } : {}),
    beside: o.beside,
    state: "queued",
    step: "queued",
    output: "",
    requestedAt: new Date().toISOString(),
  };
  await serially(async () => {
    const now = await readAll();
    now[group] = copy;
    await setSettingQuietly(KEY, JSON.stringify(now));
  });
  await startQueued();
  return reportOf((await readAll())[group] ?? copy, await fullCopies());
}

/** Read a holder's copy. */
export async function readFullCopy(group: string): Promise<FullCopyReport | null> {
  const all = await readAll();
  return all[group] ? reportOf(all[group], Object.values(all)) : null;
}

/**
 * Give each product's sandbox room to its queued copies in the order they
 * were asked (AFK-10563), while fewer than its {@link copiesAtOnce} are
 * being made or run. Once room frees ({@link roomFreedFor}) every queued copy
 * is tried in its turn, oldest first, one at a time: one refused in its turn
 * lets the next take its own, and one of a shape already refused in the turn
 * is passed over untried. Otherwise only the oldest queued copy is tried, on
 * its own wait, which reads room that frees outside afk's sight. A copy asked
 * while others queue is tried behind them, never at once.
 */
export async function startQueued(now = Date.now()): Promise<number> {
  const products = new Map((await listProducts()).map((p) => [p.id, p]));
  // Each product's bound, read from its sandbox before the claim: one that can't be read starts one, whose make then fails in its words as before.
  const bounds = new Map<string, number>();
  for (const id of new Set(Object.values(await readAll()).filter((c) => c.state === "queued").map((c) => c.product))) {
    const product = products.get(id);
    if (product) bounds.set(id, copiesAtOnce((await fullCopyDeps.sandboxOf(product).catch(() => null))?.config ?? { slots: {} }));
  }
  // The count, the choice and the claim in one write: two callers at once never start past the bound between them.
  const chosen = await serially(async () => {
    const all = await readAll();
    const copies = Object.values(all);
    const started: FullCopy[] = [];
    let changed = false;
    for (const product of new Set(copies.filter((c) => c.state === "queued" && products.has(c.product)).map((c) => c.product))) {
      let live = copies.filter((c) => c.product === product && (c.state !== "queued" || runs().has(c.group))).length;
      const queue = copies.filter((c) => c.product === product && c.state === "queued").sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
      // A copy whose try for room is under way holds the rest back until it has the room or is refused.
      if (copies.some((c) => c.product === product && c.state === "making" && !c.madeAt && (c.roomFreedAt || c.roomFailures))) continue;
      const turn = queue.some((c) => c.roomFreedAt);
      const refused = new Set(queue.filter((c) => c.roomPassed).map(roomShape));
      // How many of the queue ahead of a copy this walk has started: between freeings a copy tries only with none ahead of it left.
      let ahead = 0;
      for (const [i, c] of queue.entries()) {
        if (runs().has(c.group)) break;
        if (turn && c.roomPassed) continue;
        if (turn && c.roomFreedAt && refused.has(roomShape(c))) {
          all[c.group] = { ...c, roomFreedAt: undefined, roomPassed: true, output: keptLines([...c.output.split("\n").filter(Boolean), `room freed, but a copy of its shape (${roomShape(c)}) was refused it in this turn, so it waits its next`].join("\n")) };
          changed = true;
          continue;
        }
        const tries = turn ? !!c.roomFreedAt : i === ahead && (!c.nextTryAt || Date.parse(c.nextTryAt) <= now);
        if (tries && live < (bounds.get(product) ?? 1)) {
          // Each started copy holds its family from here, so two claimed at once never take the same room (AFK-10446).
          const room = roomFor(c, [...copies.filter((x) => x.product === product && x.state !== "queued"), ...started.filter((x) => x.product === product)]);
          if (!room) {
            // No family has room for it: in a turn it is passed, as one refused is; on its own wait it holds the rest back.
            if (!turn) break;
            all[c.group] = { ...c, roomFreedAt: undefined, roomPassed: true, output: keptLines([...c.output.split("\n").filter(Boolean), "room freed, but no family the sandbox holds has room for it, so it waits its next turn"].join("\n")) };
            changed = true;
            continue;
          }
          all[c.group] = { ...c, ...room };
          started.push({ ...c, ...room });
          live++;
          ahead++;
          // A first ask, with nothing queued for room, goes on to the next as before; a try for room holds the rest back.
          if (!c.roomFailures && !c.roomFreedAt) continue;
        }
        break;
      }
    }
    for (const c of started) {
      all[c.group] = { ...all[c.group], state: "making", step: "making the cluster", roomTryAt: new Date().toISOString() };
      runs().add(c.group);
    }
    if (started.length || changed) await setSettingQuietly(KEY, JSON.stringify(all));
    return started.map((c) => c.group);
  });
  for (const group of chosen) {
    const copy = (await readAll())[group];
    void makeCopy(products.get(copy?.product ?? "")!, group, true).catch((e) => log.warn("full-copies", `${group}: ${(e as Error).message}`));
  }
  return chosen.length;
}

/** Why a copy should end now, or null to keep it: its holder gone or resting, its age, or a failure five minutes old. A hub restart is none (AFK-9985). */
export async function fullCopyEnds(
  c: FullCopy,
  facts: { now: number; holderLive: (h: string | null) => Promise<boolean>; holderRests: (h: string | null, c: FullCopy) => Promise<boolean> },
): Promise<string | null> {
  if (c.state === "ending") return "its end is tried again";
  if (!(await facts.holderLive(c.holder))) return `its holder ${c.holder} has ended`;
  if (await facts.holderRests(c.holder, c)) return `its holder ${c.holder} rests or is parked on something other than its Verify or landing`;
  if (c.madeAt && facts.now - Date.parse(c.madeAt) >= COPY_MAX_AGE_MS) return `it has run ${COPY_MAX_AGE_MS / 3_600_000} hours since it was made, the most a copy runs`;
  if (c.state === "failed" && c.failedAt && facts.now - Date.parse(c.failedAt) >= COPY_FAILED_MS) return `it has sat failed for ${COPY_FAILED_MS / 60_000} minutes`;
  return null;
}

/**
 * A Do parked on one of its sandbox copies keeps every one it holds, until its
 * revive (AFK-10914), and one resting on the clock or on an answer keeps those
 * of its own that are ready (AFK-11117). A Verify's copy keeps neither.
 */
const fullCopyHolderRests = (holder: string | null, c: FullCopy) =>
  holderRests(holder, c.state === "ready" && (COPY_WAIT_NAMES as readonly string[]).includes(c.name) ? READY_COPY_KEEPS : FULL_COPY_KEEPS);

/** Every copy that should end, ended, one a lifetime before a restart was making taken up again, and the queue moved on. */
export async function sweepFullCopies(now = Date.now()): Promise<number> {
  const products = new Map((await listProducts()).map((p) => [p.id, p]));
  let ended = 0;
  for (const c of await fullCopies()) {
    const product = products.get(c.product);
    if (!product || runs().has(c.group) || ends().has(c.group)) continue;
    const why = await fullCopyEnds(c, { now, holderLive, holderRests: fullCopyHolderRests });
    if (!why) {
      if (c.state === "making" || c.state === "installing") void resumeCopy(product, c.group).catch((e) => log.warn("full-copies", `${c.group}: ${(e as Error).message}`));
      continue;
    }
    if (await endFullCopy(product, c.group, why).catch((e) => (log.warn("full-copies", `${c.group}: ${(e as Error).message}`), false))) ended++;
  }
  // What a lifetime before a restart left of its runs' credentials: each the store names (AFK-10342), and each an ended Job names in a sandbox a copy is in (AFK-10304).
  await sweepSecretRows(products, now);
  for (const id of new Set((await fullCopies()).map((c) => c.product))) {
    const product = products.get(id);
    if (product) await fullCopyDeps.leftSecrets(product).catch((e) => log.warn("full-copies", `${product.slug}: ${(e as Error).message}`));
  }
  await sweepCopyMaps(products, now);
  await startQueued();
  return ended;
}

/** How often each product's sandbox has its install maps swept (AFK-11706). */
export const MAP_SWEEP_MS = 60 * 60_000;
/** When each product's maps were last swept, on globalThis as every clock's state is. */
const mapsSwept = () => ((globalThis as unknown as { __afkCopyMapsSwept?: Map<string, number> }).__afkCopyMapsSwept ??= new Map());

/** The install maps of each product that declares a sandbox, swept at most every {@link MAP_SWEEP_MS}; logged at a lifetime's first sweep and at any that deletes. */
async function sweepCopyMaps(products: Map<string, Product>, now: number): Promise<void> {
  for (const product of products.values()) {
    const last = mapsSwept().get(product.id);
    if (last !== undefined && now - last < MAP_SWEEP_MS) continue;
    mapsSwept().set(product.id, now);
    const sandbox = await fullCopyDeps.sandboxOf(product).catch(() => null);
    if (!sandbox) continue;
    try {
      const swept = await fullCopyDeps.sweepMaps(sandbox, now);
      if (last === undefined || swept.deleted) log.info("copy-maps", mapSweepWords(product.slug, sandbox.config.namespace, swept));
    } catch (e) {
      log.warn("copy-maps", `${product.slug}: ${(e as Error).message}`);
    }
  }
}

/** {@link sweepMapsIn} in a sandbox, through its deliverer. */
function sweepMapsOf(sandbox: SandboxReach, now: number) {
  return fullCopyDeps.kubeAs({ context: sandbox.context, credential: sandbox.credential }, (k) => sweepMapsIn(k, sandbox.config.namespace, now));
}

/** Every product's next sweep of its install maps due at once, for tests. */
export function forgetMapSweeps(): void {
  mapsSwept().clear();
}

/** End a Do's own copies at its landing (AFK-3161), as `tearDownOwn` ends its following copy. */
export async function endFullCopiesOf(product: Product, ref: string, why: string): Promise<number> {
  let n = 0;
  for (const c of await fullCopies()) {
    if (c.product !== product.id || c.ref.toUpperCase() !== ref.toUpperCase()) continue;
    if (await endFullCopy(product, c.group, why)) n++;
  }
  return n;
}

/** The full copies' clock: every two minutes, as the pinned copies' is. */
export const fullCopiesClock: ClockSpec = {
  name: "full copies",
  everyMs: 2 * 60_000,
  first: 90_000,
  tick: () => sweepFullCopies().then(() => {}),
};
