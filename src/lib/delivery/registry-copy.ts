import { createHash } from "node:crypto";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { getDeliveryTarget, listDeliveryTargets } from "../store/bound/deliveries";
import type { ChangeItem } from "../domain/declared-tools";
import type { DeliveryTarget, HelmTargetSpec, RegistryTargetSpec } from "../domain/releases";
import type { ProductRepo } from "../domain/products";
import { bareRepoPath } from "../git-remote";
import { gitleaksFound, gitleaksStopped } from "../public-guard";
import { kubeAs, run, tool } from "./exec";
import { imageFindingWords } from "./image-findings";
import { scanReleaseImages } from "./image-scan";
import { publicCommitOf, publisherOf } from "./published-gate";
import type { Outside } from "./registry-client";
import type { Held, LookItem, Looked } from "./registry-look";
import { EMPTY_CONFIG, sigTag, type OutArtefact, type OutIndex } from "./registry-push";
import { releaseJsonPath } from "./release-json";
import { deliveryToken } from "./secrets";
import { runSpec, scriptCommand } from "./spec-run";
import { loopbackRegistry, registryFromProblem } from "./targets";
import { Refusal, type DeliveryContext, type Evaluation, type TargetAdapter } from "./types";
import { DIGEST, sideOf, type Side } from "./zot-copy";

/**
 * A released version of afk copied to an outside OCI registry (AFK-12419):
 * a `registry` target, such as `ghcr` after `hub` in chain `hub`. Its
 * version is a commit of the installation repo `hub` delivers, and the
 * release it copies is the one `from`'s release file names at that commit
 * (`hub/release.json`): every image and its signature but the k3s upgrade
 * image an installation pins for its own node, and the cell chart
 * the version runs, from the release file where it names one and else from
 * the hub's values (`cells.chart`), read from `from`'s hub Zot by digest
 * and put in the registry unchanged, so each keeps the digest `hub` ran and
 * the train's signature over it. Every byte moves in a process of its own
 * (registry-push.ts and registry-look.ts, in scripts/registry-copy.mts); the server reads the
 * repo, judges and words.
 *
 * - **Evaluate** reads the release, what the hub's Zot holds of it and
 *   what the registry holds at each tag. A source gone from the hub's Zot
 *   fails it, naming what is missing. It refuses (`Refusal`) an artefact
 *   with no signature beside it, a tag the registry holds at another
 *   digest, an afk commit the last one copied isn't an ancestor of, and
 *   any finding of the release-image scan over the images (image-scan.ts),
 *   read from the same Zot the copy reads. A version whose every tag is
 *   held at its digest already copies nothing.
 * - **Execute** copies each artefact not yet held, tags it with the afk
 *   commit (12 characters), the public commit where the product's publish
 *   target has published it, and the chart with its version too, then puts
 *   the version index at `<prefix>/release`, tagged with both commits.
 * - **Verify** reads each tag back, with no sign-in where the registry
 *   answers an anonymous read.
 *
 * The token is read from its delivery secret by the server for the copy's
 * process alone and goes to it on its stdin, never an argv, a file or a
 * log line. The release key's public half rides in the index marked as
 * information only: an installer checks a pull against the key the public
 * repo's docs/INSTALL.md names at its pin.
 */

/** The copy's process's heap: it holds a manifest and one range at a time, and a range is a Buffer, off the heap. */
export const REGISTRY_COPY_HEAP_MB = 128;

/** How the server starts the copy's process, as `scriptCommand` finds it. */
export function registryCopyCommand(cwd = process.cwd()): { command: string; args: string[] } {
  return scriptCommand({ name: "registry-copy", what: "registry copy", heapMb: REGISTRY_COPY_HEAP_MB }, cwd);
}

/** What the server starts the copy's process by, scans the images with and reads the token from; a test stands each in. */
export const registryDeps = { command: registryCopyCommand, scan: scanReleaseImages, token: deliveryToken };

/** The version index's media type, as its manifest's artifactType and its one layer's. */
export const RELEASE_INDEX_TYPE = "application/vnd.afk.release.v1+json";
const MANIFEST = "application/vnd.oci.image.manifest.v1+json";
/** The repository the version index goes to, under the target's prefix. */
export const INDEX_REPO = "release";
/** The one chart a release publishes (the plan's decision 7). */
const CHART = "charts/afk-cell";

const short = (sha: string) => sha.slice(0, 7);
const tag12 = (sha: string) => sha.slice(0, 12);
const sha256 = (b: Uint8Array) => `sha256:${createHash("sha256").update(b).digest("hex")}`;

/** One entry of a hub's release.json. */
interface FileEntry {
  from: string;
  digest: string;
  to: string;
  tag: string;
  signature?: string | null;
}

/** A hub's release.json, as the train writes it (`writeRelease`). */
interface ReleaseFile {
  commit: string;
  key?: string;
  images?: FileEntry[];
  chart?: FileEntry | null;
}

/** An artefact of the version: its name under the prefix, its repository in the hub's Zot, and how its digest is read. */
interface Want extends LookItem {
  signature: string | null;
  chart: boolean;
}

/** What a version copies, worked out at evaluate and carried in its pins to execute and verify. */
interface Copy {
  commit: string;
  publicCommit: string | null;
  artefacts: OutArtefact[];
  index: OutIndex;
}

const specOf = (ctx: DeliveryContext): RegistryTargetSpec => {
  if (ctx.target.spec.kind !== "registry") throw new Error(`${ctx.target.name} is not a registry target`);
  return ctx.target.spec;
};

/** The registry as the copy's process reaches it, with the token where the call needs one. */
export const outsideOf = (spec: RegistryTargetSpec, token: string | null): Outside => ({ url: `${loopbackRegistry(spec.host) ? "http" : "https"}://${spec.host}`, host: spec.host, user: spec.user, token });

/** A mode of the copy's process: its answer, or its words thrown. */
function child<T>(spec: Record<string, unknown>, log: (line: string) => void): Promise<T> {
  return runSpec<T>({ command: registryDeps.command(), spec, what: "registry copy", done: "done", log });
}

/** The helm target whose release the copy reads, refused where `from` can't stand. */
async function hubOf(ctx: DeliveryContext, spec: RegistryTargetSpec): Promise<HelmTargetSpec & { name: string }> {
  const problem = registryFromProblem(spec, await listDeliveryTargets(ctx.product.id));
  if (problem) throw new Error(problem);
  const from = (await getDeliveryTarget(ctx.product.id, spec.from)) as DeliveryTarget;
  return { ...(from.spec as HelmTargetSpec), name: from.name };
}

/** The `from` hub's Zot, reached through its own target's kubeconfig while `fn` runs. */
function withHubZot<T>(hub: HelmTargetSpec & { name: string }, fn: (side: Side) => Promise<T>): Promise<T> {
  return kubeAs({ ...hub, target: hub.name }, (_k, env) => fn(sideOf(`${hub.name}'s hub`, "afk", hub.context, env)));
}

async function show(git: string, version: string, file: string): Promise<string | null> {
  const r = await run(tool("git"), ["show", `${version}:${file}`], { cwd: git });
  return r.ok ? r.stdout : null;
}

/** The release file at the version, read as the train writes it; a version naming none has nothing to copy. */
async function releaseAt(git: string, version: string, file: string): Promise<ReleaseFile> {
  const text = await show(git, version, file);
  if (text === null) throw new Error(`${short(version)} has no ${file}, so it names no release to copy`);
  const rel = JSON.parse(text) as ReleaseFile;
  if (!/^[0-9a-f]{40}$/.test(rel.commit ?? "")) throw new Error(`${file} at ${short(version)} names no afk commit`);
  const stray = [...(rel.images ?? []), ...(rel.chart ? [rel.chart] : [])].find((e) => !isEntry(e));
  if (stray) throw new Error(`${file} at ${short(version)} names something that isn't a release image: ${JSON.stringify(stray)}`);
  return rel;
}

/** Whether a release file's entry names a release image in a hub's Zot by digest, and its signature by digest where it names one. */
function isEntry(e: FileEntry): boolean {
  const signed = e.signature == null || DIGEST.test(e.signature);
  return DIGEST.test(e.digest) && /^afk\/[a-z0-9]+([._/-][a-z0-9]+)*$/.test(e.to) && signed;
}

/** The cell chart the version's hub values name (`cells.chart`), with the agent image it names, as the train writes them. */
async function chartOfValues(git: string, version: string, hubDir: string): Promise<{ version: string; digest: string; agentImage: string } | null> {
  const env = (await show(git, version, `${hubDir}/hub.env`)) ?? "";
  const name = /^AFK_HUB_VALUES=("?)([^"\n]+)\1/m.exec(env)?.[2]?.trim() || "values.yaml";
  const text = await show(git, version, `${hubDir}/${name}`);
  const chart = (text ? (parseYaml(text) as { cells?: { chart?: Record<string, unknown> } } | null) : null)?.cells?.chart;
  if (!chart?.version) return null;
  return { version: String(chart.version), digest: String(chart.digest ?? ""), agentImage: String(chart.agentImage ?? "") };
}

/**
 * What a release file names that an installation runs on its own node and
 * isn't afk's to publish: the k3s upgrade image its afk-deploy pins
 * (AFK-13696), which no outside installation pulls.
 */
const NOT_PUBLISHED = new Set(["afk/k3s-upgrade"]);

/** Each artefact the version runs, by what names its digest: the release file, else the values for the chart and its agent image. */
async function wantsOf(git: string, version: string, file: string, rel: ReleaseFile): Promise<{ wants: Want[]; chartVersion: string }> {
  const wants: Want[] = (rel.images ?? []).filter((e) => !NOT_PUBLISHED.has(e.to)).map((e) => ({ name: e.to.slice("afk/".length), from: e.to, digest: e.digest, signature: e.signature ?? null, chart: false }));
  if (rel.chart) return { wants: [...wants, { name: CHART, from: rel.chart.to, digest: rel.chart.digest, signature: rel.chart.signature ?? null, chart: true }], chartVersion: rel.chart.tag };
  // The release didn't move the chart, so the version runs the chart its values name, and the agent image that chart names (AFK-4677).
  const named = await chartOfValues(git, version, path.dirname(file));
  if (!named) throw new Error(`${file} at ${short(version)} names no cell chart, and nor do the hub's values, so the version runs no chart to copy`);
  const agent = /^afk\/([a-z0-9][a-z0-9._-]*):[A-Za-z0-9_][A-Za-z0-9_.-]*@(sha256:[0-9a-f]{64})$/.exec(named.agentImage);
  if (agent && !wants.some((w) => w.from === `afk/${agent[1]}`)) wants.push({ name: agent[1], from: `afk/${agent[1]}`, digest: agent[2], signature: null, chart: false });
  wants.push({ name: CHART, from: `afk/${CHART}`, digest: null, tag: named.version, package: named.digest || undefined, signature: null, chart: true });
  return { wants, chartVersion: named.version };
}

/**
 * The version index: each artefact's digest and signature, the chart's
 * version, the afk and public commits, and the release key as information
 * only. Its bytes are the same for one version whenever it is written, so a
 * second copy of the version finds its tags at the same digest.
 */
export function versionIndex(o: { commit: string; publicCommit: string | null; prefix: string; host: string; source: string | null; key: string | null; chartVersion: string; artefacts: { name: string; digest: string; signature: string; chart: boolean }[] }): { manifest: Buffer; config: Buffer; layer: Buffer; digest: string } {
  const sorted = [...o.artefacts].sort((a, b) => a.name.localeCompare(b.name));
  const entry = (a: (typeof sorted)[number]) => ({ repository: `${o.host}/${o.prefix}/${a.name}`, digest: a.digest, signature: a.signature });
  const body = {
    commit: o.commit,
    publicCommit: o.publicCommit,
    images: Object.fromEntries(sorted.filter((a) => !a.chart).map((a) => [a.name, entry(a)])),
    chart: sorted.filter((a) => a.chart).map((a) => ({ ...entry(a), version: o.chartVersion }))[0] ?? null,
    key: o.key ? { use: "information only: check each signature with the key docs/INSTALL.md names in the public repo at your pin", pem: o.key } : null,
  };
  const layer = Buffer.from(`${JSON.stringify(body, null, 2)}\n`);
  const config = Buffer.from("{}");
  const annotations: Record<string, string> = { "org.opencontainers.image.revision": o.publicCommit ?? o.commit, "org.opencontainers.image.version": tag12(o.commit) };
  if (o.source) annotations["org.opencontainers.image.source"] = o.source;
  const manifest = Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: MANIFEST,
      artifactType: RELEASE_INDEX_TYPE,
      config: { mediaType: EMPTY_CONFIG, digest: sha256(config), size: config.length },
      layers: [{ mediaType: RELEASE_INDEX_TYPE, digest: sha256(layer), size: layer.length }],
      annotations,
    }),
  );
  return { manifest, config, layer, digest: sha256(manifest) };
}

/** Whether `a` is `b` or an ancestor of it, in `git`. */
async function descends(git: string, a: string, b: string): Promise<boolean> {
  return a === b || (await run(tool("git"), ["merge-base", "--is-ancestor", a, b], { cwd: git })).ok;
}

/** Each tag of the copy, `<repository>:<tag>`, with the digest it must read at. */
function tagsOf(c: Pick<Copy, "artefacts" | "index">, indexDigest: string): { to: string; tag: string; digest: string }[] {
  return [...c.artefacts.flatMap((a) => a.tags.map((tag) => ({ to: a.to, tag, digest: a.digest }))), ...c.index.tags.map((tag) => ({ to: c.index.to, tag, digest: indexDigest }))];
}

/** Why the scan refuses the version's images, or null where it found nothing; throws where it couldn't read them whole. */
async function scanned(ctx: DeliveryContext, repo: ProductRepo, images: { name: string; repository: string; digest: string }[], source: Side): Promise<string | null> {
  const scan = await registryDeps.scan(ctx.product, repo, { images, source, log: ctx.log });
  const stopped = scan.secrets?.state === "passed" ? null : scan.secrets;
  if (stopped && !gitleaksFound(stopped)) throw new Error(`the release-image scan's gitleaks ${gitleaksStopped(stopped)}, so the images weren't read whole`);
  if (!scan.findings.length) {
    ctx.log(`the release-image scan read ${images.length} images: nothing found`);
    return null;
  }
  const words = scan.findings.slice(0, 20).map(imageFindingWords);
  return `${words.join("; ")}${scan.findings.length > words.length ? `; and ${scan.findings.length - words.length} more` : ""}`;
}

/** What evaluate has worked out of a version before it reads the hub's Zot. */
interface Judging {
  ctx: DeliveryContext;
  spec: RegistryTargetSpec;
  hub: HelmTargetSpec & { name: string };
  file: string;
  rel: ReleaseFile;
  afkRepo: ProductRepo;
  wants: Want[];
  chartVersion: string;
  publicCommit: string | null;
  source: string | null;
  recheck: Record<string, string> | undefined;
}

/** A registry takes nothing back: an afk commit the last copied isn't an ancestor of is a rollback, refused. */
async function refuseRollback(ctx: DeliveryContext, afkRepo: ProductRepo, commit: string): Promise<void> {
  const last = ctx.prior?.pins?.afk;
  if (!last || (await descends(bareRepoPath(ctx.product.slug, afkRepo.name), last, commit))) return;
  throw new Refusal(`a registry takes nothing back, so ${ctx.target.name} copies only versions after the last it copied: afk ${short(commit)} doesn't descend from afk ${short(last)}`);
}

/** The public commit the product's publish target published the afk commit as, and the public repo the index names as its source. */
async function publicOf(ctx: DeliveryContext, afkRepo: ProductRepo, commit: string): Promise<{ publicCommit: string | null; source: string | null }> {
  const publisher = publisherOf(await listDeliveryTargets(ctx.product.id), afkRepo.name);
  if (publisher?.spec.kind !== "publish") return { publicCommit: null, source: null };
  const publicCommit = await publicCommitOf(ctx.product.slug, afkRepo.name, publisher.name, commit);
  return { publicCommit, source: publisher.spec.to.startsWith("stub://") ? null : `https://github.com/${publisher.spec.to}` };
}

const commitTags = (j: Judging) => [tag12(j.rel.commit), ...(j.publicCommit ? [tag12(j.publicCommit)] : [])];
const toOf = (j: Judging, name: string) => `${j.spec.prefix}/${name}`;
/** An artefact's own tags: both commits, and the chart's version too. */
const tagsFor = (j: Judging, w: Want) => (w.chart ? [j.chartVersion, ...commitTags(j)] : commitTags(j));

/** The look's process, asked what the hub's Zot holds of each artefact and what the registry holds at each tag. */
async function look(j: Judging, side: Side, items: LookItem[], tags: string[]): Promise<{ items: Looked[]; held: Held }> {
  const outside = outsideOf(j.spec, await registryDeps.token(j.spec.token));
  return child<{ items: Looked[]; held: Held }>({ mode: "look", source: side, outside, items, tags }, j.ctx.log);
}

/** Every tag the version names that can be named before the hub's Zot is read: each artefact's own, its signature's where its digest is named, and the index's. */
function knownTags(j: Judging): string[] {
  const own = j.wants.flatMap((w) => tagsFor(j, w).map((t) => `${toOf(j, w.name)}:${t}`));
  const sigs = j.wants.flatMap((w) => (w.digest ? [`${toOf(j, w.name)}:${sigTag(w.digest)}`] : []));
  return [...own, ...sigs, ...commitTags(j).map((t) => `${toOf(j, INDEX_REPO)}:${t}`)];
}

/** One artefact as the hub's Zot holds it, refused where it carries no signature or another than the release file names. */
function signedOf(j: Judging, w: Want, l: Looked): { name: string; digest: string; signature: string; chart: boolean } {
  if (!l.signature) throw new Refusal(`${w.name} at ${l.digest!.slice(0, 19)} carries no signature by afk's release key beside it on ${j.hub.name}'s Zot, and ${j.ctx.target.name} copies only signed releases`);
  if (w.signature && w.signature !== l.signature) throw new Refusal(`${w.name}'s signature on ${j.hub.name}'s Zot is ${l.signature.slice(0, 19)}, not the ${w.signature.slice(0, 19)} ${j.file} names`);
  return { name: w.name, digest: l.digest!, signature: l.signature, chart: w.chart };
}

/** What the version copies: each artefact and its signature with their tags, and the version index. */
function copyOf(j: Judging, looked: Looked[]): { copy: Copy; digest: string; signed: ReturnType<typeof signedOf>[] } {
  const missing = looked.filter((l) => l.missing).map((l) => l.missing!);
  if (missing.length) {
    throw new Error(`${j.hub.name}'s Zot no longer holds ${missing.join(", ")}, which ${short(j.ctx.version)}'s release names: the hub has since moved past it and its Zot let it go, so it can't be copied from there`);
  }
  const got = new Map(looked.map((l) => [l.name, l]));
  const signed = j.wants.map((w) => signedOf(j, w, got.get(w.name)!));
  const artefacts: OutArtefact[] = signed.flatMap((a, i) => [
    { name: a.name, from: j.wants[i].from, digest: a.digest, to: toOf(j, a.name), tags: tagsFor(j, j.wants[i]) },
    { name: `${a.name}'s signature`, from: j.wants[i].from, digest: a.signature, to: toOf(j, a.name), tags: [sigTag(a.digest)] },
  ]);
  const ix = versionIndex({ commit: j.rel.commit, publicCommit: j.publicCommit, prefix: j.spec.prefix, host: j.spec.host, source: j.source, key: j.rel.key ?? null, chartVersion: j.chartVersion, artefacts: signed });
  const index: OutIndex = { to: toOf(j, INDEX_REPO), tags: commitTags(j), manifest: ix.manifest.toString("base64"), config: ix.config.toString("base64"), layer: ix.layer.toString("base64") };
  return { copy: { commit: j.rel.commit, publicCommit: j.publicCommit, artefacts, index }, digest: ix.digest, signed };
}

/** The change set's items: one a repository, with each tag it lacks. */
function itemsOf(j: Judging, lacking: { to: string; tag: string; digest: string }[]): ChangeItem[] {
  return [...new Set(lacking.map((t) => t.to))].map((repo) => {
    const theirs = lacking.filter((t) => t.to === repo);
    return { adapter: "image", what: `${repo}:${theirs.map((t) => t.tag).join(", ")}`, where: j.spec.host, from: null, to: theirs[0].digest.slice(0, 19), detail: theirs.map((t) => `${t.tag} at ${t.digest}`) };
  });
}

/** The scan over the version's images, read from the hub's Zot the copy reads; any finding refuses it. */
async function refuseFindings(j: Judging, signed: ReturnType<typeof signedOf>[], side: Side): Promise<void> {
  const images = signed.filter((s) => !s.chart).map((s) => ({ name: s.name, repository: j.wants.find((w) => w.name === s.name)!.from, digest: s.digest }));
  const found = await scanned(j.ctx, j.afkRepo, images, side);
  if (found) throw new Refusal(found);
}

/** Evaluate's reading of the hub's Zot and the registry, and its judgement. */
async function judgeOn(j: Judging, side: Side): Promise<Evaluation> {
  const looked = await look(j, side, j.wants.map(({ signature: _s, chart: _c, ...w }) => w), knownTags(j));
  const { copy, digest, signed } = copyOf(j, looked.items);
  const tags = tagsOf(copy, digest);
  // A signature's tag named before its artefact's digest was known is read now.
  const unread = tags.map((t) => `${t.to}:${t.tag}`).filter((t) => !(t in looked.held));
  const held: Held = { ...looked.held, ...(unread.length ? (await look(j, side, [], unread)).held : {}) };
  const moved = tags.find((t) => ![null, undefined, t.digest].includes(held[`${t.to}:${t.tag}`]));
  if (moved) throw new Refusal(`${j.spec.host}/${moved.to} already holds ${moved.tag} at another digest`);
  const pins = { afk: j.rel.commit, public: j.publicCommit ?? "", index: digest, copy: JSON.stringify(copy) };
  const lacking = tags.filter((t) => held[`${t.to}:${t.tag}`] !== t.digest);
  if (!lacking.length) {
    j.ctx.log(`${j.spec.host}/${j.spec.prefix} holds every tag of afk ${short(j.rel.commit)} at its digest already: nothing to copy`);
    return { items: [], pins };
  }
  // The confirming call's look at the target reads only where it is: the scan judged this version already.
  if (!j.recheck) await refuseFindings(j, signed, side);
  return { items: itemsOf(j, lacking), pins };
}

export const registryTarget: TargetAdapter = {
  // A copy put again finds what it put held at the same digests, and moves no tag.
  resumable: true,
  // The release-image scan reads, gitleaks and greps every image: 40 minutes and more on afk's release.
  evaluatesOffTick: true,

  async evaluate(ctx, recheck) {
    const spec = specOf(ctx);
    const hub = await hubOf(ctx, spec);
    const git = bareRepoPath(ctx.product.slug, spec.repo);
    const file = releaseJsonPath(hub.script)!;
    const rel = await releaseAt(git, ctx.version, file);
    const afkRepo = ctx.product.repos.find((r) => r.name === spec.images.repo);
    if (!afkRepo) throw new Error(`${ctx.product.name} has no repo ${spec.images.repo}`);
    await refuseRollback(ctx, afkRepo, rel.commit);
    const { wants, chartVersion } = await wantsOf(git, ctx.version, file, rel);
    const j: Judging = { ctx, spec, hub, file, rel, afkRepo, wants, chartVersion, recheck, ...(await publicOf(ctx, afkRepo, rel.commit)) };
    return withHubZot(hub, (side) => judgeOn(j, side));
  },

  async execute(ctx, judged) {
    const spec = specOf(ctx);
    const hub = await hubOf(ctx, spec);
    const copy = JSON.parse(judged.pins.copy) as Copy;
    const token = await registryDeps.token(spec.token);
    const put = await withHubZot(hub, (side) => child<string[]>({ mode: "copy", source: side, outside: outsideOf(spec, token), artefacts: copy.artefacts, index: copy.index }, ctx.log));
    ctx.log(`put ${put.length} tag${put.length === 1 ? "" : "s"} for afk ${short(copy.commit)} on ${spec.host}/${spec.prefix}`);
  },

  async verify(ctx, judged: Evaluation) {
    const spec = specOf(ctx);
    const copy = JSON.parse(judged.pins.copy) as Copy;
    await child<{ anonymous: boolean }>({ mode: "verify", outside: outsideOf(spec, await registryDeps.token(spec.token)), expect: tagsOf(copy, judged.pins.index) }, ctx.log);
  },
};
