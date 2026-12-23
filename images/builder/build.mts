// A product's toolchain build in its cell (AFK-1070), run by the builder pod
// the cell agent makes in the client's builds namespace. It builds what
// AFK-641's builds on the M5 build (src/lib/agent-images/build.ts), the same
// way, and prints what the hub keeps as the toolchain's record:
//
// 1. the commit's tree, from the agent's tree forwarder (a token the hub
//    offered this cell alone), into /work;
// 2. Compose's own resolution of the files the devcontainer.json names
//    (`docker compose config`), and afk's reading of both (`readToolchain`);
// 3. each service the repo builds, into `products/<slug>/toolchain/<service>`;
// 4. the toolchain itself, by `devcontainer build` on buildx's remote driver
//    against the cell's BuildKit, so Features and the lock file apply: once
//    for each platform, since the CLI reads `--platform` as one (AFK-5535),
//    then joined under the commit's tag as one index. Compose and the CLI
//    run with AFK_APT_DAY set to the UTC day, which a devcontainer.json reads
//    as `${localEnv:AFK_APT_DAY}` and a Compose file as `${AFK_APT_DAY}`, to
//    key a step that takes Debian's fixes to the day (AFK-10753);
// 5. the image's user, PATH, CA bundle, musl loader and shell (a probe stage on it,
//    which refuses an image with neither bash nor zsh), and the
//    services' read-only repo files as at this commit, for the pod's
//    ConfigMap.
//
// It reaches its registry only through the agent's push forwarder, with the
// sign-in mounted for this build alone. BuildKit pushes, taking that sign-in
// from buildx's session.
//
// Its environment, set by the agent's `buildPod`:
//   AFK_TREE         the tree's URL on the agent's tree forwarder
//   AFK_CONFIG       the devcontainer.json, repo-relative
//   AFK_REPOSITORY   where the toolchain is pushed: <forwarder>/products/<slug>/toolchain
//   AFK_PULL         the same repository, read back through the push forwarder
//   AFK_TAG          the commit, which every image here is tagged with
//   AFK_BUILDKIT     the cell's BuildKit
//   AFK_PLATFORM     the cell's nodes' platform, linux/arm64, then the next pool's
//                    where the cell names one (AFK-5532): linux/arm64,linux/amd64
//   AFK_PUSH_CONFIG  the build's sign-in, a docker config.json
//   AFK_STEP_PROXY   where the cell runs a gateway, the RUN steps' proxy: the
//                    agent's step forwarder, with this build's step credential
//                    (AFK-10183); the builder's own proxy is its pod's forwarder
//   AFK_IMAGE_MIRRORS  on a cell with registries of its own, the registries its
//                    Zot mirrors, which the devcontainers CLI and the services'
//                    pins read through the push forwarder (AFK-14923,
//                    registry-mirror.mts)

import { constants as bufferConstants } from "node:buffer";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { getHeapStatistics } from "node:v8";
import { buildConfig, composeFilesOf, readToolchain, type ServiceSpec, type ToolchainSpec } from "../../src/lib/agent-images/devcontainer.ts";
import { factsOf, probeDockerfile, type ImageFacts } from "../../src/lib/agent-images/probe.ts";
import { dockerConfig, redacted, trustGateway } from "./gateway.mts";
import { cliEnv, mirrorReference, mirrorsOf, refusalWords } from "./registry-mirror.mts";

/**
 * How much output one child the builder runs may hand back (AFK-8990): a
 * twelfth of its own heap, which Node sizes from the build pod's memory, and
 * never past the longest string V8 makes. The hub's server works its own out
 * with the same formula (src/lib/child-output.ts says why a twelfth), and
 * src/lib/child-output.test.ts runs this copy against it.
 */
export function childOutputBytes(heapLimit: number): number {
  return Math.min(bufferConstants.MAX_STRING_LENGTH, Math.floor(heapLimit / 12));
}

const CHILD_OUTPUT_BYTES = childOutputBytes(getHeapStatistics().heap_size_limit);

/** Words ahead of a child's error where its output passed {@link CHILD_OUTPUT_BYTES}; none for any other error. */
export function overrunOf(err: unknown): string {
  return (err as { code?: unknown } | null)?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? `its output passed the ${Math.round(CHILD_OUTPUT_BYTES / 2 ** 20)} MiB one child's output may take here: ` : "";
}

const exec = promisify(execFile);

/** The line the agent reads the result from, at the end of the pod's log. */
export const RESULT_MARK = "AFK-TOOLCHAIN-RESULT ";
/** What a ConfigMap holds at most: Kubernetes's own cap, less room for its keys. */
export const FILES_MAX = 1000 * 1024;

export interface BuildResult {
  digest: string;
  spec: ToolchainSpec;
  facts: ImageFacts;
  /** Each service's image: `products/<slug>/toolchain/<service>@sha256:…` where it was built here, else Compose's own, pinned. */
  serviceImages: Record<string, string>;
  /** Each service's read-only repo files, base64, by their repo-relative path. */
  files: Record<string, string>;
}

function need(k: string): string {
  const v = process.env[k]?.trim();
  if (!v) throw new Error(`${k} is not set`);
  return v;
}

function say(line: string): void {
  process.stdout.write(`${line}\n`);
}

/** A command whose output is the log's, failing with its tail; its echo names no credential (AFK-1531). */
export function run(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<void> {
  say(redacted(`▶ ${cmd} ${args.join(" ")}`));
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: ["ignore", "inherit", "inherit"] });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} ${args[0]} exited ${code}`))));
  });
}

/** A service's image name, as Zot keeps it under the toolchain. */
export function serviceRepository(toolchain: string, service: string): string {
  return `${toolchain}/${service.toLowerCase().replace(/[^a-z0-9._-]+/g, "-")}`;
}

/** The registry host and the repository path of a reference with no tag. */
export function splitRepository(repository: string): { host: string; name: string } {
  const slash = repository.indexOf("/");
  return { host: repository.slice(0, slash), name: repository.slice(slash + 1) };
}

/** Basic auth for a host, from a docker config.json. */
function authFor(config: string, host: string): string | null {
  const auths = (JSON.parse(readFileSync(config, "utf8")) as { auths?: Record<string, { auth?: string }> }).auths ?? {};
  return auths[host]?.auth ?? null;
}

/** The digest a tag names, through the push forwarder, signed in. */
async function digestOf(repository: string, tag: string, config: string): Promise<string> {
  const { host, name } = splitRepository(repository);
  const auth = authFor(config, host);
  const res = await fetch(`http://${host}/v2/${name}/manifests/${tag}`, {
    method: "HEAD",
    headers: {
      ...(auth ? { authorization: `Basic ${auth}` } : {}),
      accept: "application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.docker.distribution.manifest.list.v2+json",
    },
  });
  const digest = res.headers.get("docker-content-digest");
  if (!res.ok || !digest || !/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error(`${name}:${tag} has no digest (${res.status})`);
  return digest;
}

/** The platforms AFK_PLATFORM names, the cell's own first. */
export function platformsOf(platform: string): string[] {
  return platform.split(",").map((p) => p.trim()).filter(Boolean);
}

/** The UTC day a build names in AFK_APT_DAY, as `YYYY-MM-DD` (AFK-10753). */
export function aptDayOf(now: Date): string {
  return now.toISOString().slice(0, 10);
}

/** The tag a platform's own build is pushed under, where several are joined: `<commit>-<arch>`. */
export function platformTag(tag: string, platform: string): string {
  return `${tag}-${platform.split("/").slice(1).join("-")}`;
}

/** One `devcontainer build` for each platform: the CLI reads `--platform` as one, so `linux/arm64,linux/amd64` matches no base image's manifest (AFK-5535). */
export function toolchainBuilds(a: { work: string; config: string; repository: string; tag: string; platform: string }): string[][] {
  const platforms = platformsOf(a.platform);
  return platforms.map((p) => {
    const image = `${a.repository}:${platforms.length > 1 ? platformTag(a.tag, p) : a.tag}`;
    // OCI media types, as every push to a cell's Zot is: Zot refuses Docker's,
    // which `--push` would write.
    return [
      "build", "--workspace-folder", a.work, "--config", a.config, "--image-name", image, "--platform", p,
      "--output", `type=image,name=${image},push=true,oci-mediatypes=true`, "--log-format", "text",
    ];
  });
}

const INDEX = "application/vnd.oci.image.index.v1+json";
const MANIFEST = "application/vnd.oci.image.manifest.v1+json";

/** An OCI index of each platform's manifest, as the registry holds it. */
export function indexOf(entries: { platform: string; digest: string; size: number }[]): string {
  return JSON.stringify({
    schemaVersion: 2,
    mediaType: INDEX,
    manifests: entries.map((e) => {
      const [os, architecture, variant] = e.platform.split("/");
      return { mediaType: MANIFEST, digest: e.digest, size: e.size, platform: { os, architecture, ...(variant ? { variant } : {}) } };
    }),
  });
}

/** A platform's manifest as an index entry: the manifest itself, or its one entry for that platform where BuildKit pushed an index. */
export function platformEntry(platform: string, digest: string, body: Buffer): { platform: string; digest: string; size: number } {
  const doc = JSON.parse(body.toString("utf8")) as { mediaType?: string; manifests?: { mediaType?: string; digest: string; size: number; platform?: { os?: string; architecture?: string } }[] };
  if (!Array.isArray(doc.manifests)) {
    if (doc.mediaType && doc.mediaType !== MANIFEST) throw new Error(`${platform}'s build is ${doc.mediaType}, not an OCI image manifest`);
    return { platform, digest, size: body.length };
  }
  const [os, architecture] = platform.split("/");
  const own = doc.manifests.filter((m) => m.platform?.os === os && m.platform?.architecture === architecture && m.mediaType === MANIFEST);
  if (own.length !== 1) throw new Error(`${platform}'s build names ${own.length} manifests for ${platform}`);
  return { platform, digest: own[0].digest, size: own[0].size };
}

/** Each platform's build, joined under `tag` as one index, through the push forwarder, signed in. */
export async function joinPlatforms(repository: string, tag: string, platforms: string[], config: string): Promise<void> {
  const { host, name } = splitRepository(repository);
  const auth = authFor(config, host);
  const headers: Record<string, string> = auth ? { authorization: `Basic ${auth}` } : {};
  const entries: { platform: string; digest: string; size: number }[] = [];
  for (const p of platforms) {
    const res = await fetch(`http://${host}/v2/${name}/manifests/${platformTag(tag, p)}`, { headers: { ...headers, accept: `${MANIFEST}, ${INDEX}` } });
    const body = Buffer.from(await res.arrayBuffer());
    const digest = res.headers.get("docker-content-digest");
    if (!res.ok || !digest || !/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error(`${name}:${platformTag(tag, p)} has no manifest (${res.status})`);
    entries.push(platformEntry(p, digest, body));
  }
  const put = await fetch(`http://${host}/v2/${name}/manifests/${tag}`, { method: "PUT", headers: { ...headers, "content-type": INDEX }, body: indexOf(entries) });
  if (!put.ok) throw new Error(`${name}:${tag} wasn't joined (${put.status}): ${(await put.text()).slice(0, 300)}`);
  say(`▶ joined ${platforms.join(" and ")} under ${name}:${tag}`);
}

/**
 * An image as `tag@digest`, the manifest its tag names now; as it was where
 * the registry won't say. On a cell with registries of its own, an image on
 * a registry its Zot mirrors is read there, through the push forwarder
 * (AFK-14923), since the cell's base list holds no public registry.
 */
async function pinned(image: string, env: NodeJS.ProcessEnv, forwarder: string, signIn: string): Promise<string> {
  if (image.includes("@sha256:")) return image;
  const mirrored = mirrorReference(image, mirrorsOf(env));
  if (mirrored) return digestOf(`${forwarder}/${mirrored.repository}`, mirrored.ref, signIn).then((d) => `${image}@${d}`, () => image);
  try {
    const { stdout } = await exec("docker", ["buildx", "imagetools", "inspect", image, "--format", "{{json .Manifest}}"], { env, timeout: 60_000 });
    const digest = (JSON.parse(stdout) as { digest?: string }).digest;
    return digest ? `${image}@${digest}` : image;
  } catch {
    return image;
  }
}

/** The services' read-only files, base64; a service whose files are a directory, or too many, runs without them and is named. */
export function serviceFiles(repoDir: string, services: ServiceSpec[]): { files: Record<string, string>; refused: { service: string; why: string }[] } {
  const files: Record<string, string> = {};
  const refused: { service: string; why: string }[] = [];
  let total = 0;
  for (const svc of services) {
    const mine: Record<string, string> = {};
    let size = 0;
    let why: string | null = null;
    for (const f of svc.files) {
      const full = path.resolve(repoDir, f.source);
      if (!full.startsWith(repoDir + path.sep)) why = `${f.source} is outside the repo`;
      else if (!existsSync(full)) why = `${f.source} isn't in the repo at this commit`;
      else if (!statSync(full).isFile()) why = `${f.source} is a directory: a sidecar mounts files only`;
      if (why) break;
      const body = readFileSync(full);
      size += body.length;
      mine[f.source] = body.toString("base64");
    }
    if (!why && total + size > FILES_MAX) why = `its files take the pod's ConfigMap past ${FILES_MAX} bytes`;
    if (why) {
      refused.push({ service: svc.name, why });
      continue;
    }
    total += size;
    Object.assign(files, mine);
  }
  return { files, refused };
}

/**
 * The toolchain itself, from its config with Compose taken out (the CLI
 * won't push a Compose config), beside the original, so its lock file
 * applies; its digest once each platform's build is joined. On a cell with
 * registries of its own, the CLI reads images and Features through Zot's
 * mirrors (AFK-14923), and a build that read a registry Zot doesn't mirror
 * fails naming that limit.
 */
async function buildToolchain(a: { work: string; config: string; spec: ToolchainSpec; repository: string; tag: string; platform: string; env: NodeJS.ProcessEnv; signIn: string }): Promise<string> {
  const { work, repository, tag, platform, signIn } = a;
  const derived = path.join(work, path.dirname(a.config), "afk-toolchain.json");
  writeFileSync(derived, JSON.stringify(buildConfig(a.spec), null, 2));
  const refusals = path.join(mkdtempSync(path.join(tmpdir(), "mirror-")), "refused");
  const cli = cliEnv(a.env, splitRepository(repository).host, refusals);
  try {
    for (const args of toolchainBuilds({ work, config: derived, repository, tag, platform })) await run("devcontainer", args, { env: cli, cwd: work });
  } catch (e) {
    const why = refusalWords(existsSync(refusals) ? readFileSync(refusals, "utf8").split("\n") : [], mirrorsOf(a.env));
    throw why ? new Error(why) : e;
  }
  if (platformsOf(platform).length > 1) await joinPlatforms(repository, tag, platformsOf(platform), signIn);
  return digestOf(repository, tag, signIn);
}

async function main(): Promise<void> {
  const config = need("AFK_CONFIG");
  const repository = need("AFK_REPOSITORY");
  const pull = need("AFK_PULL");
  const tag = need("AFK_TAG");
  const platform = need("AFK_PLATFORM");
  if (!/^[0-9a-f]{40}$/.test(tag)) throw new Error("AFK_TAG is not a commit");

  // A writable docker config: buildx keeps its builder there, beside the sign-in.
  const docker = path.join(process.env.HOME ?? "/home/node", ".docker");
  mkdirSync(docker, { recursive: true });
  const signIn = path.join(docker, "config.json");
  writeFileSync(signIn, JSON.stringify(dockerConfig(JSON.parse(readFileSync(need("AFK_PUSH_CONFIG"), "utf8")) as Record<string, unknown>, process.env)), { mode: 0o600 });
  trustGateway(process.env);
  // AFK_APT_DAY, the UTC day, for a devcontainer.json to key a step to (`${localEnv:AFK_APT_DAY}`), as the hub keys the build's inputs to it (AFK-10753).
  const env: NodeJS.ProcessEnv = { ...process.env, DOCKER_CONFIG: docker, BUILDX_NO_DEFAULT_ATTESTATIONS: "1", AFK_APT_DAY: aptDayOf(new Date()) };
  delete env.AFK_GATEWAY_CA;
  await run("docker", ["buildx", "create", "--name", "afk", "--driver", "remote", "--use", need("AFK_BUILDKIT")], { env });

  // 1. The tree.
  const work = "/work";
  mkdirSync(work, { recursive: true });
  const tree = await fetch(need("AFK_TREE"));
  if (!tree.ok || !tree.body) throw new Error(`the tree didn't come: ${tree.status}`);
  const tar = path.join(mkdtempSync(path.join(tmpdir(), "tree-")), "t.tar");
  writeFileSync(tar, Buffer.from(await tree.arrayBuffer()));
  await run("tar", ["-xf", tar, "-C", work]);
  if (!existsSync(path.join(work, config))) throw new Error(`there is no ${config} at ${tag.slice(0, 7)}`);

  // 2. What it builds.
  const configText = readFileSync(path.join(work, config), "utf8");
  const composeFiles = composeFilesOf(configText, config);
  let compose: Record<string, unknown> | null = null;
  if (composeFiles.length > 0) {
    const { stdout } = await exec("docker", ["compose", ...composeFiles.flatMap((f) => ["-f", path.join(work, f)]), "config", "--format", "json"], {
      cwd: work,
      env,
      maxBuffer: CHILD_OUTPUT_BYTES,
    }).catch((e: unknown) => {
      throw overrunOf(e) ? new Error(`docker compose config: ${overrunOf(e)}${(e as Error).message}`) : e;
    });
    compose = JSON.parse(stdout) as Record<string, unknown>;
  }
  const spec = readToolchain({ configText, configPath: config, repoDir: work, compose });
  for (const u of spec.unsupported) say(`  ${u.service}: ${u.key} is not run in a pod: ${u.why}`);

  // 3. The services the repo builds; the rest pinned to the digest their tag names now.
  const serviceImages: Record<string, string> = {};
  const meta = mkdtempSync(path.join(tmpdir(), "meta-"));
  for (const svc of spec.services) {
    if (!svc.build) {
      serviceImages[svc.name] = await pinned(svc.image!, env, splitRepository(repository).host, signIn);
      continue;
    }
    const target = serviceRepository(repository, svc.name);
    const file = path.join(meta, `${svc.name}.json`);
    await run(
      "docker",
      [
        "buildx", "build",
        "--platform", platform,
        // Compose's dockerfile is its context's.
        "-f", path.join(work, svc.build.context, svc.build.dockerfile),
        ...(svc.build.target ? ["--target", svc.build.target] : []),
        ...Object.entries(svc.build.args).flatMap(([k, v]) => ["--build-arg", `${k}=${v}`]),
        "--output", `type=image,name=${target}:${tag},push=true,oci-mediatypes=true`,
        "--metadata-file", file,
        path.join(work, svc.build.context),
      ],
      { env, cwd: work },
    );
    const digest = String((JSON.parse(readFileSync(file, "utf8")) as Record<string, string>)["containerimage.digest"] ?? "");
    if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error(`BuildKit named no digest for ${svc.name}`);
    serviceImages[svc.name] = `${splitRepository(target).name}@${digest}`;
  }

  // 4. The toolchain.
  const digest = await buildToolchain({ work, config, spec, repository, tag, platform, env, signIn });

  // 5. What a pod needs from the image, read by a probe stage on it.
  const probe = mkdtempSync(path.join(tmpdir(), "probe-"));
  writeFileSync(path.join(probe, "Dockerfile"), probeDockerfile(`${pull}@${digest}`, spec.user));
  // Read on the cell's own platform, the first: a local output of several platforms is a directory each.
  await run("docker", ["buildx", "build", "--platform", platform.split(",")[0], "--output", `type=local,dest=${path.join(probe, "out")}`, probe], { env });
  const read = (f: string) => (existsSync(path.join(probe, "out", f)) ? readFileSync(path.join(probe, "out", f), "utf8").trim() : "");
  const facts = factsOf(read, spec.user);

  const { files, refused } = serviceFiles(work, spec.services);
  for (const r of refused) {
    say(`  ${r.service} runs without its files: ${r.why}`);
    spec.unsupported.push({ service: r.service, key: "volumes", why: r.why });
  }
  spec.services = spec.services.filter((s) => !refused.some((r) => r.service === s.name));

  const result: BuildResult = { digest, spec, facts, serviceImages, files };
  say(`${RESULT_MARK}${Buffer.from(JSON.stringify(result)).toString("base64")}`);
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], "file://").href) {
  main().catch((e) => {
    process.stderr.write(`✗ ${(e as Error).message}\n`);
    process.exit(1);
  });
}
