import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { listCells } from "./store/bound/cells";
import { listClients } from "./store/bound/clients";
import { lastDelivered, listDeliveryTargets } from "./store/bound/deliveries";
import { listProducts } from "./store/bound/products";
import { listReleaseBuilds, releaseBuildOf } from "./store/bound/release-builds";
import { listVulnerabilityScans, markVulnerabilitiesWoken, recordVulnerabilityScan, retireVulnerabilitySources, unwokenVulnerabilities } from "./store/bound/vulnerabilities";
import { roleWakes } from "./role-wakes";
import { type Product, type ProductRepo } from "./domain/products";
import { type DeliveryTarget, type EksReach } from "./domain/releases";
import { type RoleWakeResult } from "./domain/sessions";
import { IMAGE_GONE_ERROR, isGoneScan, VULN_WAKE_SEVERITIES, type VulnerabilityFinding, type VulnerabilityReading, type VulnerabilitySeverity } from "./domain/security-reviews";
import { VULN_WAKE_TASK } from "./wakes";
import { scanMain } from "./lander";
import { mirrorFetched } from "./mirror";
import { placeFor, type CellPlace, type ScanOutcome, type ScanSpec } from "./check-place";
import { OUTPUT_TAIL } from "./output-tail";
import { SAY_PEAK, START_HELD } from "./memory-peak";
import { onHub } from "./hub";
import { isPlatformProduct } from "./history/reach";
import { kube } from "./cells/kube";
import { CLUSTER_BASE_EKS_IMAGES, CLUSTER_BASE_IMAGES } from "./cluster-base-images";
import { openbaoImages } from "./openbao-images";
import { cellServing, isAfkOwn } from "./cells/release";
import type { ClockSpec } from "./clock";
import { log } from "./log";
import { ZOT_READ_ENV } from "./check-zot-read";
import { declaredEnvironment, environmentNames, namesFill } from "./environments/declared";
import { placeOfClientNow } from "./environments/place";
import { gitDirsOf, mainOf } from "./environments/deploy";
import { buildInCell, fencedBuildWait } from "./cells/environments";
import { environmentKey } from "./gateway/environment-token";
import type { ReleaseBuild } from "./domain/delivery-chains";
import { rowImage } from "./environments/taken-images";

/**
 * The security lead's vulnerability monitor (AFK-992, part T11 of AFK-988's
 * plan): once a day, each product with the role on has every repo's
 * lockfiles on main and every image its targets last received scanned
 * against the vulnerability databases, and on afk the platform's own parts
 * too. A new finding at HIGH or above wakes the security lead, with the
 * findings in `vulnerability_findings` for `read_vulnerabilities`; a CRITICAL
 * it leaves untriaged reaches the user's Inbox from the platform itself
 * (`vulnAlerts`).
 *
 * **Trivy, for both.** It reads every lockfile format and an image's OS and
 * language packages, and names a severity the threshold reads directly. Its
 * template writes one line per finding, and the scan sends those lines
 * gzipped and base64'd between two markers (AFK-1220): a scan reaches afk
 * only as a check's output tail, which a cell's pod output is too, and an
 * image with ninety-odd findings overran it as plain lines; compressed, it
 * holds well over a thousand. The scans run where the lander's checks run
 * (`scanMain`): a pod in the client's cell. The dev server scans nothing
 * (AFK-2282).
 *
 * **Images by digest.** A delivery records each image it copied from afk's
 * Zot by digest (`pins`). The image (AFK-1028) is in the Zot of the cell that serves the client, which the hub
 * can't reach: Trivy scans it there, as a check pod in the client's checks
 * namespace, straight from that Zot by digest (`--image-src remote`). The
 * agent names its Zot to the pod as `AFK_CELL_ZOT`, and, on the scan's
 * `AFK_CELL_ZOT_READ`, mounts the client's own reader there as Trivy's
 * registry config (AFK-6259): it reads that client's products alone.
 *
 * **The platform's parts**, on afk alone: afk's own runner and default agent
 * images (the base images, Node and the Claude Code CLI in them), the images
 * the cluster runs (OpenBao, Postgres, Zot and the rest), Kubernetes by its
 * version, and the Claude Code CLI afk bundles by its version — those two
 * from osv.dev, since neither is a lockfile or an image Trivy can read. The
 * cluster is the hub's own: the runner and toolchain its values name are scanned in afk's client's cell, which syncs them from
 * the hub's Zot, and Kubernetes' version is the API's `/version`. Its server
 * reads no pods outside its namespace, so a hub's other images go unread.
 *
 * **Each cell's cluster** (AFK-1329, AFK-1453): each cell's agent lists the
 * pods in its own namespaces alone (AFK-1530). An image in a namespace a
 * cell's agent labelled is `cell:<cell>/<image>`; on a cluster holding one
 * cell, every image is that cell's, and on one shared with others, as the
 * AKS hub's, the rest are `cluster:<context>/<image>`. Each image is scanned
 * as a check pod in that cell, from the cell's own Zot or a mirror of its
 * registry there.
 *
 * Ten minutes a tick, a day a scan: the tick is also what retries a wake the
 * role refused while it was already live, and a source whose scan failed
 * (AFK-4963), as a cell's agent restarting refuses its pod.
 */
export const VULN_MONITOR_SWEEP_MS = 10 * 60 * 1000;
export const VULN_SCAN_EVERY_MS = 24 * 3_600_000;
/**
 * How long after each try a failed source is scanned again (AFK-4963): an
 * hour, then two, then four, and then not until the day's run. The line runs
 * a scan lost to it again at once, which an outage of a minute meets too.
 * So the tries come 1, 3 and 7 hours after the run, past the most a build
 * of main waits and runs in the cell's fenced line, `fencedBuildWait().askMs`
 * (AFK-10513).
 */
export const VULN_RETRY_AFTER_MS = [1, 2, 4].map((h) => h * 3_600_000);

/** Trivy, pinned, so a scan changes only when afk does. */
export const TRIVY_IMAGE = "aquasec/trivy:0.76.0";
const TRIVY_CACHE_VOLUME = "afk-trivy-cache";
const TRIVY_CACHE = "--cache-dir /cache/trivy";
const TRIVY_FLAGS = `--quiet ${TRIVY_CACHE} --skip-db-update --skip-java-db-update --scanners vuln --severity HIGH,CRITICAL --format template`;
/**
 * Where Trivy's database is fetched from, in turn (AFK-11033): Trivy's own
 * default order, Google's mirror and then GitHub's. Trivy tries its second
 * only on a registry's own temporary error, so a proxy or a network that
 * refuses the first host failed the scan; the scan fetches it first, from
 * each until one answers, and the scan itself updates nothing.
 */
export const TRIVY_DB_REPOSITORIES = ["mirror.gcr.io/aquasec/trivy-db:2", "ghcr.io/aquasecurity/trivy-db:2"];
/**
 * Where Trivy's Java DB is fetched from, in the same way (AFK-11215). An
 * image scan reads it only for a JAR the image holds, and it is 1 GB, so a
 * scan fetches it only once Trivy, told to update nothing, fails saying
 * `TRIVY_JAVA_DB_FIRST`, and then scans again.
 */
export const TRIVY_JAVA_DB_REPOSITORIES = ["mirror.gcr.io/aquasec/trivy-java-db:1", "ghcr.io/aquasecurity/trivy-java-db:1"];
/** What Trivy 0.76.0 says as it fails on a JAR with `--skip-java-db-update` and no Java DB in its cache, read live. */
export const TRIVY_JAVA_DB_FIRST = "'--skip-java-db-update' cannot be specified on the first run";
/** What Trivy 0.76.0 says as it fails to read an image from a remote registry, whatever stopped it: a refusal and a timeout are said this way too. */
export const TRIVY_NO_IMAGE = "unable to find the specified image";
/** The codes and words a registry answers with where it holds no such manifest or repository: an extended regex, read case-insensitively by `notInZot` and the scan's shell alike. */
export const NOT_IN_ZOT = "MANIFEST_UNKNOWN|NAME_UNKNOWN|manifest unknown|repository name not known";
/** The line a scan of an image the registry no longer holds says, with the code it answered, in place of findings (AFK-14343). */
export const IMAGE_GONE = "[afk] image gone, the registry answered:";
/** One line per finding: advisory|severity|package|installed|fixed|target. */
const TRIVY_TEMPLATE = `{{range .}}{{$t := .Target}}{{range .Vulnerabilities}}{{.VulnerabilityID}}|{{.Severity}}|{{.PkgName}}|{{.InstalledVersion}}|{{.FixedVersion}}|{{$t}}{{"\\n"}}{{end}}{{end}}`;
/** The lines that hold a scan's findings, gzipped and base64'd, between them. */
const FINDINGS_BEGIN = "[afk] findings, gzip+base64:";
const FINDINGS_END = "[afk] end of findings";
/** The line a scan says how many findings it kept of how many on, before its block (AFK-8998). */
const FINDINGS_KEPT = "[afk] findings kept:";
/**
 * How many characters a scan's block may take (AFK-8998): the output a
 * check's row keeps (`OUTPUT_TAIL`), less room for what the scan and the
 * lander say beside it. A scan whose findings are larger keeps the worst
 * that fit, CRITICAL first, and says how many it kept of how many, so the
 * rest are told as unread rather than lost with the whole block.
 */
export const FINDINGS_BLOCK_CHARS = OUTPUT_TAIL - 2_000;
/**
 * The most a block unzips to, which guards the hub's heap against a block
 * that swells as it unzips, as a bad tail might: afk's toolchain's 91
 * findings are 16 KB, 1,383 of node:8's 200 KB, and a block that fits
 * `FINDINGS_BLOCK_CHARS` holds fewer. A block past it is told as too large.
 */
const FINDINGS_MAX_BYTES = 4 * 1024 ** 2;
const SCAN_TIMEOUT_MS = 20 * 60_000;
/**
 * What a scan's pod holds and may hold (its request and limit), so it can't
 * take its node's memory from what runs beside it. Every scan's
 * `memory.peak` read the whole 2 GiB it had from 25 Nov to 2 Dec 2026, since
 * Trivy's databases fill the page cache, which the kernel reclaims, so it is
 * sized from the held peak (`START_HELD`) instead. The 572 image and security
 * scans on Dev Squad's hub from 2 to 9 Dec 2026 that said one held 331 to
 * 569 MiB, the largest an image scan of 9 Dec that kept 311 findings
 * (AFK-9922). The figure is that with a fifth to spare (683 MiB), rounded up
 * to 64 MiB, and doubled, as a Job's limit is, which leaves Trivy's databases
 * about 840 MiB of page cache. One killed at it fails with words that lead
 * with the kill and name it (`scanResult`, AFK-8998).
 */
const SCAN_MEMORY_BYTES = 1408 * 1024 ** 2;

/** Where an image is saved for Trivy to read: under afk's home, which Colima's VM shares. */

const run = promisify(execFile);

/**
 * The scan spec for a Trivy command over `/work`: its findings come out
 * compressed between the markers, and a failed Trivy fails the scan
 * (`pipefail`, which the image's busybox sh has), but for an image the
 * registry holds no such manifest or repository for (AFK-14343): that scan
 * passes, saying `IMAGE_GONE` and the code the registry answered with, and
 * prints no findings block.
 */
export function trivySpec(name: string, args: string): ScanSpec {
  const trivy = `trivy ${args.replace("{flags}", `${TRIVY_FLAGS} --template '${TRIVY_TEMPLATE}'`)}`;
  // A fresh database in the cache is kept, and none of the repositories is asked. Its lines go to stderr, apart from the findings.
  const fetch = (only: string, flag: string, repositories: string[]) => `for r in ${repositories.join(" ")}; do trivy image --quiet ${TRIVY_CACHE} ${only} ${flag} "$r" >&2 && break; done`;
  const fail = `{ s=$?; ${SAY_PEAK}; exit $s; }`;
  // An image the registry holds no such manifest for, in Trivy's words and a registry's code both: anything else Trivy can't reach fails as ever (AFK-14343).
  const imageGone = `grep -qF "${TRIVY_NO_IMAGE}" $e && c=$(grep -m 1 -oiE "${NOT_IN_ZOT}" $e | head -n 1) && { echo "${IMAGE_GONE} $c"; ${SAY_PEAK}; exit 0; }`;
  return {
    name,
    image: TRIVY_IMAGE,
    // Trivy's lines sorted CRITICAL first, then as many as fit the block, halving until they do (AFK-8998).
    command: [
      // The held peak's sampler first, so it reads the database's fetch too (AFK-9922).
      `set -o pipefail; ${START_HELD}; f=$(mktemp) && e=$(mktemp) || exit 1`,
      `${fetch("--download-db-only", "--db-repository", TRIVY_DB_REPOSITORIES)} || ${fail}`,
      // Trivy's own words kept, to read whether it met a JAR with no Java DB to read it by.
      `scan() { ${trivy} 2> $e | sort -t '|' -k2,2 > $f; s=$?; cat $e >&2; return $s; }`,
      // Its pod's peak said as it ends, passed or failed, which the scan's check run keeps (AFK-9922).
      `scan || { s=$?; ${imageGone}; grep -qF "${TRIVY_JAVA_DB_FIRST}" $e || { ${SAY_PEAK}; exit $s; }; ${fetch("--download-java-db-only", "--java-db-repository", TRIVY_JAVA_DB_REPOSITORIES)} && scan; } || ${fail}`,
      `m=$(wc -l < $f); n=$m`,
      `while [ $n -gt 0 ] && [ $(head -n $n $f | gzip -9 | base64 | wc -c) -gt ${FINDINGS_BLOCK_CHARS} ]; do n=$((n / 2)); done`,
      `echo "${FINDINGS_KEPT} $n of $m"; echo '${FINDINGS_BEGIN}'; head -n $n $f | gzip -9 | base64; s=$?; echo '${FINDINGS_END}'; ${SAY_PEAK}; exit $s`,
    ].join("; "),
    timeoutMs: SCAN_TIMEOUT_MS,
    memoryBytes: SCAN_MEMORY_BYTES,
    cache: TRIVY_CACHE_VOLUME,
  };
}

const SEVERITIES = new Set<VulnerabilitySeverity>(["CRITICAL", "HIGH", "MEDIUM", "LOW", "UNKNOWN"]);

/** Trivy's template output, a finding a line; anything else on the output (a log line) is passed over. */
export function parseTrivyLines(output: string): VulnerabilityReading[] {
  const readings: VulnerabilityReading[] = [];
  for (const line of output.split("\n")) {
    const parts = line.trim().split("|");
    if (parts.length !== 6) continue;
    const [advisory, severity, pkg, installed, fixed, target] = parts;
    if (!advisory || !pkg || !installed || !SEVERITIES.has(severity as VulnerabilitySeverity)) continue;
    readings.push({
      advisory,
      severity: severity as VulnerabilitySeverity,
      package: pkg,
      installedVersion: installed,
      fixedVersion: fixed || null,
      target: target || null,
    });
  }
  return readings;
}

/**
 * The findings between the markers, unzipped, or null where the output holds
 * no whole block: its head cut off with the tail, a line broken into it, or
 * more than FINDINGS_MAX_BYTES unzipped. gzip's checksum is what says the
 * block arrived whole.
 */
export function findingsBlock(output: string): string | null {
  const read = readBlock(output);
  return "text" in read ? read.text : null;
}

/** The block, or why it isn't whole: too large where it would unzip past `FINDINGS_MAX_BYTES` (AFK-8998). */
function readBlock(output: string): { text: string } | { tooLarge: boolean } {
  const lines = output.split("\n").map((l) => l.trim());
  const begin = lines.lastIndexOf(FINDINGS_BEGIN);
  if (begin < 0) return { tooLarge: false };
  const end = lines.indexOf(FINDINGS_END, begin + 1);
  if (end < 0) return { tooLarge: false };
  const b64 = lines.slice(begin + 1, end).join("");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) return { tooLarge: false };
  try {
    return { text: gunzipSync(Buffer.from(b64, "base64"), { maxOutputLength: FINDINGS_MAX_BYTES }).toString("utf8") };
  } catch (e) {
    return { tooLarge: (e as { code?: string }).code === "ERR_BUFFER_TOO_LARGE" };
  }
}

/** How many findings a scan kept of how many Trivy found, where it said (AFK-8998). */
export function findingsKept(output: string): { kept: number; found: number } | null {
  const m = /^\[afk\] findings kept: (\d+) of (\d+)\s*$/m.exec(output);
  return m ? { kept: Number(m[1]), found: Number(m[2]) } : null;
}

/** Why a passed scan's output holds no whole findings block, as its error says. */
function unreadBlock(output: string, read: { text: string } | { tooLarge: boolean }): string {
  if (!output.includes(FINDINGS_BEGIN)) return output.startsWith("…") ? "were longer than its output tail" : "never began";
  if ("tooLarge" in read && read.tooLarge) return `would unzip past the ${FINDINGS_MAX_BYTES / 1024 ** 2} MiB afk reads of a block`;
  return "were cut short, broken or not gzip";
}

/**
 * A scan's outcome as what the store records: its readings, and an error
 * where it failed or its findings didn't arrive whole — in which case what
 * it read stands and nothing it did not read is taken as fixed. Its findings
 * are read only from their compressed block, which is whole wherever it
 * unzips, whatever came before it in the output. A scan that passed with no
 * whole block is an error, never a clean scan, since a clean scan resolves
 * every finding open on its source; so is one that passed saying
 * `IMAGE_GONE`, which read nothing (AFK-14343): its error holds
 * `IMAGE_GONE_ERROR`, which records the source as gone (AFK-14347).
 */
export function scanResult(outcome: Pick<ScanOutcome, "state" | "output" | "killed">): { readings?: VulnerabilityReading[]; error?: string } {
  const read = readBlock(outcome.output);
  const block = "text" in read ? read.text : null;
  const readings = block === null ? [] : parseTrivyLines(block);
  // A scan killed at its memory limit says so first, naming the limit (AFK-8998).
  if (outcome.state !== "passed") return { readings, error: `the scan ${outcome.state}${outcome.killed ? `: ${outcome.killed}` : ""}: ${outcome.output.slice(-1500)}` };
  // An image the registry no longer holds passed with nothing read, so nothing open on it is taken as fixed (AFK-14343).
  const gone = outcome.output.split("\n").find((l) => l.startsWith(IMAGE_GONE));
  if (gone !== undefined) return { readings: [], error: `${IMAGE_GONE_ERROR}: it answered ${gone.slice(IMAGE_GONE.length).trim()}` };
  if (block === null) return { readings, error: `the scan's findings ${unreadBlock(outcome.output, read)}, so nothing it read is recorded: ${outcome.output.slice(-500)}` };
  // The worst it found are recorded; the rest are unread, so nothing open on the source is taken as fixed.
  const kept = findingsKept(outcome.output);
  if (kept && kept.kept < kept.found) {
    return { readings, error: `Trivy found ${kept.found} findings, and the ${kept.kept} worst are recorded: the other ${kept.found - kept.kept} didn't fit the output a scan's record keeps, so they weren't read` };
  }
  return { readings };
}

/** One source a product's monitor scans. */
export interface ScanSource {
  /** `repo:<name>`, `image:<target>/<name>`, `main-build:<name>`, `main-release:<name>`, `platform:<part>`, `cell:<cell>/<image>` or `cluster:<context>/<image>`. */
  source: string;
  scan: () => Promise<{ readings?: VulnerabilityReading[]; error?: string }>;
  /**
   * This stands for a listing that failed (a cluster whose pods couldn't be
   * read, a cell that didn't answer): the prefixes of the sources it would
   * have listed, which the run doesn't know and so retires none of
   * (AFK-1598). The rest it retires as ever, so one cluster that is down,
   * as the AWS rehearsal's is between bring-ups, holds back no other
   * (AFK-4049).
   */
  unlisted?: string[];
}

/** What a tick needs of the world beyond the store — the suite scripts it. */
export interface VulnMonitorWorld {
  sources: (product: Product) => Promise<ScanSource[]>;
  wakeRole: (productId: string) => Promise<RoleWakeResult>;
}

/* ---------- the sources ---------- */

/**
 * A repo's lockfiles, dev dependencies included (AFK-3431): Trivy leaves an
 * npm, yarn or Gradle lockfile's dev packages out unless asked, and a repo
 * whose findings were all in them read clean. They run on every machine that
 * builds or tests the repo, so they are read like the rest.
 */
export const REPO_SCAN_ARGS = "fs {flags} --include-dev-deps /work";

function repoSource(product: Product, repo: ProductRepo): ScanSource {
  return {
    source: `repo:${repo.name}`,
    scan: async () => scanResult(await scanMain(product, repo, trivySpec(`security-scan`, REPO_SCAN_ARGS))),
  };
}

/** `host/repository@sha256:…` → its parts, for an image on afk's Zot. */
export function zotRef(ref: string): { repository: string; digest: string } | null {
  const m = /^[^/]+\/(.+)@(sha256:[0-9a-f]+)$/.exec(ref);
  return m ? { repository: m[1], digest: m[2] } : null;
}

/** A repository, and a tag or digest, as one may sit in a shell word: what Zot names. */
const CELL_IMAGE = /^[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9._-]+|@sha256:[0-9a-f]{64})$/;

/**
 * The Trivy spec for an image in the Zot of the cell that serves the product's
 * client, by tag or digest, as `image:` or `platform:` names it there. An
 * agent older than afk-cell 0.1.24 names no `AFK_CELL_ZOT`, and the scan
 * fails saying so rather than reading anything else.
 */
export function cellImageSpec(name: string, ref: string): ScanSpec {
  if (!CELL_IMAGE.test(ref)) throw new Error(`${ref} is not an image in a cell's Zot`);
  const platform = builtForOne(ref);
  return { ...trivySpec(name, `image --image-src remote${platform ? ` --platform ${platform}` : ""} {flags} "\${AFK_CELL_ZOT:?this cell's agent names no Zot to scan from: it needs afk-cell 0.1.24}/${ref}"`), env: { [ZOT_READ_ENV]: "1" } };
}

/**
 * The platform Trivy is told to scan an afk image in a cell's Zot
 * (`afk/<name>`, or the release's `release/<name>`) for, where it is told
 * one. Trivy otherwise asks for the scan pod's platform, which an index with
 * one child may not have (AFK-5642). The hub's image is scanned for
 * linux/arm64, which every release names: those before AFK-12417 built it
 * for that alone, so a hub still running one is scanned as before. Null for
 * every other image, whose index holds both platforms and so the pod's.
 */
export function builtForOne(ref: string): string | null {
  const name = /^(?:afk|release)\/([a-z0-9-]+)[:@]/.exec(ref)?.[1];
  return name === "hub" ? HUB_SCAN_PLATFORM : null;
}

/** The platform the hub's image is scanned for: built for it by every release, before AFK-12417 and after. */
export const HUB_SCAN_PLATFORM = "linux/arm64";

/** The public registries a cell's Zot mirrors under `mirror/<registry>/` (the cell chart's `zot.mirrors`). */
const CELL_MIRRORS = ["docker.io", "ghcr.io", "mcr.microsoft.com", "public.ecr.aws", "quay.io", "registry.k8s.io"];

/**
 * An image as a cell's Zot names it, by digest where it has one: afk's own
 * (`afk/…`, which it syncs from the hub's Zot) as it is, and a public one
 * under `mirror/<registry>/`, as `mirrorImage` in the cell agent names a
 * check's, so `ghcr.io/x/y:1.0` is `mirror/ghcr.io/x/y:1.0`.
 */
export function cellZotPath(ref: string): string {
  const image = ref.trim().replace(/:[A-Za-z0-9._-]+(@sha256:[0-9a-f]{64})$/, "$1");
  if (image.startsWith("afk/")) return image;
  const slash = image.indexOf("/");
  const first = slash < 0 ? "" : image.slice(0, slash);
  const named = first.includes(".") || first.includes(":") || first === "localhost";
  const registry = named ? first : "docker.io";
  let rest = named ? image.slice(slash + 1) : image;
  if (!CELL_MIRRORS.includes(registry)) throw new Error(`${ref} is on ${registry}, which a cell's Zot doesn't mirror`);
  if (registry === "docker.io" && !rest.split(/[:@]/)[0].includes("/")) rest = `library/${rest}`;
  return `mirror/${registry}/${rest}`;
}

/** Scan an image in the cell that serves the product's client, from that cell's Zot. */
async function scanCellImage(product: Product, ref: string): Promise<{ readings?: VulnerabilityReading[]; error?: string }> {
  try {
    return scanResult(await placeFor(product).scan({ nothing: product }, cellImageSpec("image-scan", ref)));
  } catch (e) {
    return { error: (e as Error).message };
  }
}

/** An image from afk's Zot by digest, where the product's scans run: from the client's cell's Zot. */
async function scanZotImage(product: Product, name: string, image: { repository: string; digest: string }): Promise<{ readings?: VulnerabilityReading[]; error?: string }> {
  try {
    return scanResult(await placeFor(product).scanImage(product, image, (held) => cellImageSpec("image-scan", held.ref)));
  } catch (e) {
    return { error: (e as Error).message };
  }
}

/** Each image each of the product's targets last received, by digest (`pins`' `image.<name>`). */
async function deliveredImageSources(product: Product): Promise<ScanSource[]> {
  const sources: ScanSource[] = [];
  for (const target of await listDeliveryTargets(product.id)) {
    const delivered = await lastDelivered(product.id, target.name);
    for (const [key, ref] of Object.entries(delivered?.pins ?? {})) {
      if (!key.startsWith("image.")) continue;
      const image = zotRef(ref);
      if (!image) continue;
      const name = key.slice("image.".length);
      sources.push({ source: `image:${target.name}/${name}`, scan: () => scanZotImage(product, "security-scan", image) });
    }
  }
  return sources;
}

/**
 * The environment a build of main for the monitor is asked under
 * (AFK-10394): a `do-` name, so the cell builds it fenced, as it builds a
 * copy's, its RUN steps leaving only through the gateway. Nothing is
 * installed under it.
 */
export const MAIN_SCAN_ENV = "do-main-scan";

/** What the monitor needs to build a product's main and scan what it built (AFK-10394) — the suite scripts it. */
export interface MainBuilds {
  /** main's head of the repo carrying the declaration. */
  head: (product: Product, repo: ProductRepo) => Promise<string>;
  /** The declared images built at that commit, fenced, in the cell that serves the product's client, which pushes each as `products/<slug>/env-<image>:<sha>`. */
  build: (product: Product, repo: ProductRepo, images: string[], sha: string) => Promise<unknown>;
  /** afk's release at main's head where it built in the cell serving afk now, else the newest built there (AFK-10513), or null. */
  release: (product: Product, main: string) => Promise<ReleaseBuild | null>;
  /** An image in the Zot of the cell serving the product's client, by tag or digest. */
  scan: (product: Product, ref: string) => Promise<{ readings?: VulnerabilityReading[]; error?: string }>;
}

const mainBuilds: MainBuilds = {
  head: mainOf,
  build: async (product, repo, wanted, sha) => {
    const spec = (await declaredEnvironment(product))?.spec;
    if (spec?.kind !== "cluster") throw new Error(`${product.name} declares no environment in the cluster`);
    const place = await placeOfClientNow(product.clientId);
    if (place.kind !== "cell") throw new Error(`its environments' images build nowhere: ${place.why}`);
    const names = environmentNames(product, MAIN_SCAN_ENV)!;
    const gitDir = await gitDirsOf(product);
    const count = Number((await promisify(execFile)("git", ["rev-list", "--count", sha], { cwd: gitDir(repo) })).stdout.trim()) || 0;
    return await buildInCell({
      product,
      env: MAIN_SCAN_ENV,
      cellId: place.cellId,
      fileRepo: repo,
      sha,
      images: spec.images.filter((i) => wanted.includes(i.name)),
      f: { sha, count, ...namesFill(names, MAIN_SCAN_ENV), images: {}, hub: { "environment-key": environmentKey() } },
      gitDir,
      runId: randomUUID(),
    });
  },
  release: async (product, main) => {
    const cellId = await cellServing(product);
    const own = await releaseBuildOf(product.id, main);
    if (own?.state === "built" && own.cellId === cellId) return own;
    return (await listReleaseBuilds(product.id, { built: true, cellId, limit: 1 }))[0] ?? null;
  },
  scan: (product, ref) => scanCellImage(product, ref),
};

/**
 * What a `main-build:` source records while its build waits or runs in the
 * cell's fenced line (AFK-10513): an error with no readings, so what the
 * last scan found stands, and a later try reads it.
 */
export const MAIN_BUILD_PENDING = "main's images are still building, or waiting their turn in the cell's fenced build line; a later try scans them";

/**
 * A `main-build:` row's error, ending with the commit the run read, so a
 * try after a restart reads that commit back from the row (`storedMainAt`)
 * rather than main's head then.
 */
export function mainBuildError(words: string, sha: string): string {
  return `${words} (main ${sha})`;
}

/** The commit a run's `main-build:` rows name, where one does: what a try after a restart reads. */
export function storedMainAt(scans: { source: string; error: string | null }[]): string | undefined {
  for (const s of scans) {
    const m = s.source.startsWith("main-build:") ? /\(main ([0-9a-f]{40})\)$/.exec(s.error ?? "") : null;
    if (m) return m[1];
  }
  return undefined;
}

/** A product's ask for a build of main, in flight (AFK-10513). */
interface MainAsk {
  sha: string;
  askedAt: number;
}

/**
 * Each product's ask for a build of main still in flight, one per product,
 * never awaited by a tick (AFK-10513): it waits its turn in the cell's fenced
 * BuildKit line behind Dos' copies. The ask leaves it as it settles, either
 * way, and an ask older than `fencedBuildWait().askMs` counts as gone, since
 * askCell has given up on it by then. A failed build writes its error on
 * each source's row, which the next try replaces by asking again. What it built is found again in the
 * cell's Zot by its tag, never held here, so a restart forgets only the ask:
 * the try reads the run's commit back from its rows (`storedMainAt`), and
 * an ask the hub's last life left waiting in the line, unpushed, is asked
 * again at that commit, which is the one extra build a restart can cost.
 */
const mainAsks = new Map<string, MainAsk>();

/** Each ask for a build of main still in flight, for tests. */
export function mainAsksForTests(): Map<string, MainAsk> {
  return mainAsks;
}

/** Ask for a build of main at `sha`, unless one is in flight for the product already. */
function askMainBuild(product: Product, repo: ProductRepo, names: string[], sha: string, builds: MainBuilds): void {
  const held = mainAsks.get(product.id);
  if (held && Date.now() - held.askedAt < fencedBuildWait().askMs) return;
  const ask: MainAsk = { sha, askedAt: Date.now() };
  mainAsks.set(product.id, ask);
  const say = log.said("vuln-monitor-sweep");
  const took = () => `${Math.round((Date.now() - ask.askedAt) / 60_000)} minutes after it was asked`;
  void builds
    .build(product, repo, names, sha)
    .then(
      () => say(`vulnerability monitor: main ${sha.slice(0, 7)} of ${product.name} built in its cell's fenced line ${took()}`),
      async (e) => {
        const why = (e as Error).message;
        say(`vulnerability monitor: main ${sha.slice(0, 7)} of ${product.name} failed to build ${took()}: ${why.slice(0, 200)}`);
        // Each source's row says why until the next try asks again, as a failed scan's does.
        for (const name of names) await recordVulnerabilityScan(product.id, `main-build:${name}`, { error: mainBuildError(`main's images didn't build: ${why}`, sha) });
      },
    )
    .catch((e) => say(`vulnerability monitor: main's failed build on ${product.name} went unrecorded: ${(e as Error).message}`))
    .finally(() => {
      if (mainAsks.get(product.id) === ask) mainAsks.delete(product.id);
    });
}

/** Whether a scan failed because the Zot holds no such image: never pushed (its repository too, on a first build), or gone past the 10 tags its repository keeps. */
export function notInZot(error: string): boolean {
  return new RegExp(NOT_IN_ZOT, "i").test(error);
}

/**
 * The commit a product's run builds main at (AFK-10513): main's head when the
 * run lists its sources, and the same commit at each try after it, never a
 * head that moved on since. A try after a restart has it from the run's rows
 * (`rescanFailed`, `storedMainAt`).
 */
async function runsMainAt(product: Product, repo: ProductRepo, builds: MainBuilds): Promise<string> {
  const run = runs.get(product.id);
  if (run?.main) return run.main;
  const sha = await builds.head(product, repo);
  if (run) run.main = sha;
  return sha;
}

/**
 * The images a product declares, built at main's head and scanned,
 * `main-build:<image>` (AFK-10394), where no target has delivered an image
 * to stand for them: once no integration runs main, nothing else builds it
 * for a product with nothing delivered. Each scan reads its image in the
 * cell's Zot by the tag the build pushes; where the Zot holds none, it asks
 * for one build for the run's every source and records
 * `MAIN_BUILD_PENDING` at once, never waiting for the build (AFK-10513),
 * so the tries scan it once pushed, and a failed one is asked again. afk's
 * own main is the release train's (`mainReleaseSources`). None where a
 * delivered image is scanned already, or where the product declares no
 * images in the cluster.
 */
export async function mainBuildSources(product: Product, delivered: ScanSource[], builds: MainBuilds = mainBuilds): Promise<ScanSource[]> {
  if (!onHub() || delivered.length > 0) return [];
  const declared = await declaredEnvironment(product);
  const spec = declared?.spec;
  if (!declared || spec?.kind !== "cluster" || spec.images.length === 0) return [];
  const names = spec.images.map((i) => i.name);
  if (isAfkOwn(product, declared.repo)) return mainReleaseSources(product, declared.repo, names, builds);
  return names.map((name) => ({
    source: `main-build:${name}`,
    scan: async () => {
      let sha: string;
      try {
        sha = await runsMainAt(product, declared.repo, builds);
      } catch (e) {
        return { error: `main's head couldn't be read: ${(e as Error).message}` };
      }
      const asked = mainAsks.get(product.id);
      if (asked?.sha === sha) return { error: mainBuildError(MAIN_BUILD_PENDING, sha) };
      const read = await builds.scan(product, `products/${product.slug}/env-${name}:${sha}`);
      if (!read.error) return read;
      if (!notInZot(read.error)) return { ...read, error: mainBuildError(read.error, sha) };
      askMainBuild(product, declared.repo, names, sha, builds);
      return { error: mainBuildError(MAIN_BUILD_PENDING, sha) };
    },
  }));
}

/**
 * afk's main, `main-release:<image>` (AFK-10513): the images the release
 * train built at main's head, under `release/` in the Zot of the cell
 * serving afk, or the newest release built there while the head's has not,
 * which that Zot keeps. Read from `release_builds` at each scan.
 */
function mainReleaseSources(product: Product, repo: ProductRepo, names: string[], builds: MainBuilds): ScanSource[] {
  return names.map((name) => ({
    source: `main-release:${name}`,
    scan: async () => {
      let row: ReleaseBuild | null;
      try {
        row = await builds.release(product, await builds.head(product, repo));
      } catch (e) {
        return { error: `main's release couldn't be read: ${(e as Error).message}` };
      }
      if (!row) return { error: "no release of afk has built in the cell serving it" };
      const taken = rowImage(row, name);
      if ("why" in taken) return { error: taken.why };
      const image = zotRef(taken.ref);
      if (!image) return { error: `afk ${row.sha.slice(0, 7)}'s ${name} image isn't in a cell's Zot` };
      return await builds.scan(product, `${image.repository}@${image.digest}`);
    },
  }));
}

/** An OSV severity in Trivy's words: GitHub's MODERATE is MEDIUM. */
function osvSeverity(s: unknown): VulnerabilitySeverity {
  const v = String(s ?? "").toUpperCase();
  if (v === "MODERATE") return "MEDIUM";
  return SEVERITIES.has(v as VulnerabilitySeverity) ? (v as VulnerabilitySeverity) : "UNKNOWN";
}

/** One package at one version, asked of osv.dev, HIGH and above kept. */
export async function osvQuery(
  ecosystem: string,
  name: string,
  version: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ readings?: VulnerabilityReading[]; error?: string }> {
  try {
    const res = await fetchImpl("https://api.osv.dev/v1/query", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ package: { name, ecosystem }, version }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) return { error: `osv.dev answered ${res.status}` };
    const body = (await res.json()) as { vulns?: { id: string; database_specific?: { severity?: string }; affected?: { ranges?: { events?: Record<string, string>[] }[] }[] }[] };
    const readings: VulnerabilityReading[] = [];
    for (const v of body.vulns ?? []) {
      const severity = osvSeverity(v.database_specific?.severity);
      if (severity !== "HIGH" && severity !== "CRITICAL") continue;
      const fixed = (v.affected ?? []).flatMap((a) => (a.ranges ?? []).flatMap((r) => (r.events ?? []).map((e) => e.fixed).filter(Boolean)));
      readings.push({ advisory: v.id, severity, package: name, installedVersion: version, fixedVersion: fixed.join(", ") || null, target: ecosystem });
    }
    return { readings };
  } catch (e) {
    return { error: `could not reach osv.dev: ${(e as Error).message}` };
  }
}

/**
 * The Claude Code CLI afk runs: the one its agent SDK bundles. A checkout has
 * the SDK under `node_modules`; a release (Next's standalone output) has it
 * only under `.next/node_modules`, by a hashed name, since it is an external
 * package — which the real board's monitor missed until AFK-1027.
 */
export function bundledCliVersion(root: string = process.cwd()): { version?: string; error?: string } {
  const candidates = [path.join(/*turbopackIgnore: true*/ root, "node_modules/@anthropic-ai/claude-agent-sdk")];
  try {
    const scope = path.join(/*turbopackIgnore: true*/ root, ".next/node_modules/@anthropic-ai");
    for (const name of readdirSync(/*turbopackIgnore: true*/ scope)) {
      if (name.startsWith("claude-agent-sdk")) candidates.push(path.join(/*turbopackIgnore: true*/ scope, name));
    }
  } catch {
    // No standalone build here: the checkout's node_modules is the one to read.
  }
  for (const dir of candidates) {
    try {
      const pkg = JSON.parse(readFileSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ dir, "package.json"), "utf8")) as { claudeCodeVersion?: string };
      if (pkg.claudeCodeVersion) return { version: pkg.claudeCodeVersion };
    } catch {
      // Try the next place it can be.
    }
  }
  return { error: "could not read the CLI's version from the agent SDK's package.json" };
}

/** Kubernetes by its version, from osv.dev. */
async function kubernetesScan(gitVersion: string | undefined): Promise<{ readings?: VulnerabilityReading[]; error?: string }> {
  const version = /^v?(\d+\.\d+\.\d+)/.exec(gitVersion ?? "")?.[1];
  if (!version) return { error: "the cluster gave no server version" };
  return await osvQuery("Go", "k8s.io/kubernetes", version);
}

function cliSources(): ScanSource[] {
  const cli = bundledCliVersion();
  const version = cli.version;
  return [{
    source: "platform:claude-code",
    scan: async () => version ? await osvQuery("npm", "@anthropic-ai/claude-code", version) : { error: cli.error },
  }];
}

/**
 * afk's own parts on a hub: the runner, default toolchain and toolchain
 * builder its values name for its cells (the builder since AFK-4535), scanned in afk's client's cell, the CLI, the hub's cluster
 * by the API's `/version`, which any service account may read, and the
 * images the hub chart, the cluster-base bundle and OpenBao pin (`hubImageSources`).
 */
export function hubPlatformSources(product: Product, env: Record<string, string | undefined> = process.env): ScanSource[] {
  const sources: ScanSource[] = [];
  let toolchain: string | undefined;
  try {
    toolchain = (JSON.parse(env.AFK_CELL_TOOLCHAIN ?? "null") as { image?: string } | null)?.image;
  } catch {
    toolchain = undefined;
  }
  const images: [string, string | undefined][] = [
    ["runner", env.AFK_CELL_RUNNER_IMAGE?.trim()],
    ["default", toolchain?.trim()],
    ["builder", env.AFK_CELL_BUILDER_IMAGE?.trim()],
  ];
  for (const [kind, ref] of images) {
    // By digest alone where the values name one, as the toolchain's `afk/default:<tag>@sha256:…` (AFK-4214).
    if (ref) sources.push({ source: `platform:${kind}-image`, scan: () => scanCellImage(product, cellZotPath(ref)) });
  }
  sources.push(...cliSources());
  sources.push({
    source: "platform:kubernetes",
    scan: async () => {
      try {
        const v = (await kube().get("/version")) as { gitVersion?: string } | null;
        return await kubernetesScan(v?.gitVersion);
      } catch (e) {
        return { error: `could not read the cluster's version: ${(e as Error).message}` };
      }
    },
  });
  sources.push(...hubImageSources(product, env));
  return sources;
}

/**
 * The hub cluster's own images, from what the repo pins rather than its pods,
 * which a hub's server can't list (AFK-1196): the hub chart's, as its values
 * name them in `AFK_HUB_IMAGES` (`hub` and `shell` afk's own, the rest
 * public), and the cluster-base bundle's at the versions its install.sh pins,
 * with those it runs on EKS alone where the chart names the hub's cloud aws
 * in `AFK_HUB_CLOUD` (AFK-3005), and OpenBao's, which install.sh runs outside
 * both: its server, its jobs' image and the seal's plugin for that cloud
 * (AFK-14159). Each is scanned in afk's client's cell, from that cell's Zot.
 */
function hubImageSources(product: Product, env: Record<string, string | undefined>): ScanSource[] {
  let named: Record<string, string> = {};
  try {
    named = (JSON.parse(env.AFK_HUB_IMAGES ?? "null") as Record<string, string> | null) ?? {};
  } catch {
    named = {};
  }
  const images = new Map<string, string>();
  for (const [name, ref] of Object.entries(named)) {
    if (typeof ref !== "string" || !ref.trim()) continue;
    images.set(ref.startsWith("afk/") ? `platform:${name}-image` : `platform:${ref.trim()}`, ref.trim());
  }
  const bundle = env.AFK_HUB_CLOUD === "aws" ? [...CLUSTER_BASE_IMAGES, ...CLUSTER_BASE_EKS_IMAGES] : CLUSTER_BASE_IMAGES;
  for (const ref of [...bundle, ...openbaoImages(env.AFK_HUB_CLOUD)]) if (!images.has(`platform:${ref}`)) images.set(`platform:${ref}`, ref);
  return [...images].map(([source, ref]) => ({
    source,
    scan: async () => {
      try {
        return await scanCellImage(product, cellZotPath(ref));
      } catch (e) {
        return { error: (e as Error).message };
      }
    },
  }));
}

/** afk's own parts, on afk alone: `hubPlatformSources`, and none on the dev server, which scans nothing (AFK-2282). */
async function platformSources(product: Product): Promise<ScanSource[]> {
  return onHub() ? hubPlatformSources(product) : [];
}

/** The label a cell's agent puts on each namespace it makes, naming the cell. */
const CELL_LABEL = "afk.dev-squad.com/cell";

/**
 * A cluster a product's cell fence targets deliver to, reached as they are
 * delivered: its context and credential, and on EKS the role it is reached as
 * (AFK-2146), with the target whose role session it is. The cells are those
 * `deploy/cell/install.sh <cell>` delivers there.
 */
export interface CellCluster {
  context: string;
  credential: string | null;
  eks?: EksReach | null;
  target?: string;
  cells: string[];
}

/**
 * The clusters a product's cell fence targets deliver to (`deploy/cell/install.sh <cell>`),
 * one per way of reaching one: two targets on one context that reach it
 * differently (another credential, or EKS) stay two.
 */
export function cellClusters(targets: DeliveryTarget[]): CellCluster[] {
  const byReach = new Map<string, CellCluster>();
  for (const t of targets) {
    if (t.spec.kind !== "helm") continue;
    const m = /^deploy\/cell\/install\.sh\s+(\S+)/.exec(t.spec.script);
    if (!m) continue;
    const eks = t.spec.eks ?? null;
    const key = JSON.stringify([t.spec.context, t.spec.credential, eks]);
    const cluster = byReach.get(key) ?? { context: t.spec.context, credential: t.spec.credential, ...(eks ? { eks, target: t.name } : {}), cells: [] };
    // A target names its cell's directory, `cells/<cell>` or the bare name.
    const cell = path.basename(m[1]);
    if (!cluster.cells.includes(cell)) cluster.cells.push(cell);
    byReach.set(key, cluster);
  }
  return [...byReach.values()];
}

/**
 * Each image by the cell whose namespace runs it, `cell:<cell>/<image>`;
 * on a cluster holding one cell, every image that cell's; and the rest
 * `cluster:<context>/<image>`.
 */
function namedImages(context: string, cellOf: Map<string, string>, podImages: [string, string[]][]): { source: string; ref: string }[] {
  const cells = new Set(cellOf.values());
  const only = cells.size === 1 ? [...cells][0] : null;
  const seen = new Map<string, string>();
  for (const [ns, images] of podImages) {
    const cell = cellOf.get(ns) ?? only;
    for (const ref of images) {
      const source = cell ? `cell:${cell}/${ref}` : `cluster:${context}/${ref}`;
      seen.set(source, ref);
    }
  }
  return [...seen].sort(([a], [b]) => a.localeCompare(b)).map(([source, ref]) => ({ source, ref }));
}

/** An image as a cell's agent can be told to scan it (AFK-1453): a registry, a repository, and a tag or digest. */
const REMOTE_IMAGE = /^[a-z0-9][a-z0-9.-]*(:[0-9]+)?\/[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9._-]+)?(@sha256:[0-9a-f]{64})?$/;

/**
 * The Trivy spec for an image a cell runs, scanned inside that cell
 * (AFK-1453): one in a Zot of afk's (`zot.<host>/…`) from the cell's own
 * Zot by the same path, which reads anonymously there; a public one through
 * the cell's mirror of its registry; and one on a registry the cell doesn't
 * mirror from that registry, which a checks namespace reaches.
 */
export function inCellImageSpec(ref: string): ScanSpec {
  const zot = /^zot\.[^/]+\/(.+)$/.exec(ref);
  if (zot) return cellImageSpec("image-scan", zot[1].replace(/:[A-Za-z0-9._-]+(@sha256:[0-9a-f]{64})$/, "$1"));
  let mirrored: string | null = null;
  try {
    mirrored = cellZotPath(ref);
  } catch {
    mirrored = null;
  }
  if (mirrored) return cellImageSpec("image-scan", mirrored);
  if (!REMOTE_IMAGE.test(ref)) throw new Error(`${ref} is not an image a cell can be told to scan`);
  return trivySpec("image-scan", `image --image-src remote {flags} ${ref}`);
}

/**
 * A scan of an afk/ release the cell's Zot no longer holds (AFK-7088), its
 * error saying why: the Zot keeps only its newest afk/ tags, and syncs an
 * older one from the hub's on demand, which keeps its newest five releases.
 * A warm pod or a long session made before both dropped it runs it from its
 * node's image cache, which no scan reads, so the source stays unread.
 */
export function prunedRelease(ref: string, r: { readings?: VulnerabilityReading[]; error?: string }): { readings?: VulnerabilityReading[]; error?: string } {
  const afk = /^zot\.[^/]+\/(afk\/[a-z0-9-]+):([A-Za-z0-9._-]+)@sha256:[0-9a-f]{64}$/.exec(ref);
  if (!afk || !r.error || !notInZot(r.error)) return r;
  return {
    ...r,
    error: `${afk[1]}:${afk[2]} is gone from the cell's Zot, which keeps only its newest afk/ tags, and from the hub's, which it syncs them from: a pod made before then runs it from its node's image cache, which no scan reads. ${r.error}`,
  };
}

/** What a hub needs of its cells to list and scan the images they run (AFK-1453) — the suite scripts it. */
export interface HubCells {
  cells: () => Promise<{ id: string; name: string }[]>;
  clients: () => Promise<{ id: string; cellId: string | null }[]>;
  /** Which client each product is, by slug: a product's image in a cell's Zot is scanned under its own client, whose reader alone reads it (AFK-6259). */
  products?: () => Promise<{ slug: string; clientId: string }[]>;
  /** The agent's `images` task: its cell, each namespace's cell label, and each namespace's images. */
  images: (cellId: string) => Promise<Record<string, unknown>>;
  scan: (product: Product, spec: ScanSpec, where: CellPlace) => Promise<ScanOutcome>;
}

/** How long a hub waits on a cell's agent to list its cell's pods. */
const IMAGES_TIMEOUT_MS = 2 * 60_000;

const hubCells: HubCells = {
  cells: async () => await listCells(),
  clients: async () => await listClients(),
  products: async () => (await listProducts()).map((p) => ({ slug: p.slug, clientId: p.clientId })),
  images: async (cellId) => {
    const { askCell } = await import("./cells/coordinator");
    // Read as untrusted (`readCellImages`), so spread out of its declared shape.
    return { ...(await askCell(cellId, { action: "images", args: {} }, IMAGES_TIMEOUT_MS)) };
  },
  scan: async (product, spec, where) => ({ sha: null, ...(await placeFor(product).scan({ nothing: product, where }, spec)) }),
};

/**
 * An agent's answer to `images`, as the hub trusts it: strings only, and
 * only the namespaces its own cell's label names (AFK-1530), so an agent
 * never reports another cell's images, or the hub's, as its own.
 */
export function readCellImages(r: Record<string, unknown>): { cell: string; podImages: [string, string[]][] } {
  if (typeof r.cell !== "string" || !r.cell) throw new Error("the cell's agent named no cell");
  const cell = r.cell;
  const own = new Set(Object.entries((r.namespaces ?? {}) as Record<string, unknown>).filter(([, c]) => c === cell).map(([ns]) => ns));
  const podImages: [string, string[]][] = [];
  for (const [ns, images] of Object.entries((r.images ?? {}) as Record<string, unknown>)) {
    if (own.has(ns) && Array.isArray(images)) podImages.push([ns, images.filter((i): i is string => typeof i === "string" && i.length > 0 && i.length <= 400)]);
  }
  return { cell, podImages };
}

/**
 * Each cell cluster's images on a hub (AFK-1453), which reads no cell's pods
 * itself: each cell's agent lists the pods in its own namespaces alone
 * (AFK-1530), and each image is scanned as a check pod in that cell, under a
 * client it serves (the image's own product's client for a product's image
 * in the cell's Zot, AFK-6259, else the product's own where it can), in that
 * client's checks namespace, which holds no secret but its reader. The cluster's other images, the hub's,
 * the bundle's and the system's, are no cell's to list: the hub's and the
 * bundle's are scanned from what the repo pins (`hubPlatformSources`), and a
 * managed cluster's own by its version.
 */
async function hubCellSources(product: Product, clusters: CellCluster[], hub: HubCells): Promise<ScanSource[]> {
  if (clusters.length === 0) return [];
  const cells = await hub.cells();
  const answers = await Promise.all(
    cells.map(async (c) => {
      try {
        return { cellId: c.id, name: c.name, listed: readCellImages(await hub.images(c.id)) };
      } catch (e) {
        const msg = (e as Error).message;
        return { cellId: c.id, name: c.name, error: /no such task/.test(msg) ? "its agent is older than afk-cell 0.1.55, which lists them" : msg };
      }
    }),
  );
  const clients = await hub.clients();
  const owners = new Map(((await hub.products?.()) ?? []).map((p) => [p.slug, p.clientId]));
  const placeIn = (cellId: string, ref: string): CellPlace | null => {
    // A product's own image in the cell's Zot, under its own client where the cell serves it: no other client's reader reads it (AFK-6259).
    const slug = /^zot\.[^/]+\/products\/([a-z0-9][a-z0-9-]*)[/@:]/.exec(ref)?.[1];
    const owner = slug ? clients.find((c) => c.id === owners.get(slug) && c.cellId === cellId) : undefined;
    const own = owner ?? clients.find((c) => c.id === product.clientId && c.cellId === cellId);
    const any = own ?? clients.find((c) => c.cellId === cellId);
    return any ? { cellId, clientId: any.id } : null;
  };
  const sources: ScanSource[] = [];
  for (const cluster of clusters) {
    const here = answers.filter((a) => a.listed && cluster.cells.includes(a.listed.cell));
    const unlisted = cluster.cells.filter((c) => !here.some((a) => a.listed!.cell === c));
    if (unlisted.length > 0) {
      const why = answers.filter((a) => a.error).map((a) => `${a.name}: ${a.error}`);
      const error = `no agent of ${unlisted.join(", ")} on ${cluster.context} listed its pods${why.length > 0 ? ` (${why.join("; ")})` : ", or none has joined this hub"}`;
      const held = [...unlisted.map((c) => `cell:${c}/`), `cluster:${cluster.context}/`];
      sources.push({ source: `cluster:${cluster.context}`, unlisted: held, scan: async () => ({ error }) });
    }
    for (const a of here) {
      const { cell, podImages } = a.listed!;
      for (const { source, ref } of namedImages(cluster.context, new Map(podImages.map(([ns]) => [ns, cell])), podImages)) {
        const where = placeIn(a.cellId, ref);
        sources.push({
          source,
          scan: async () => {
            if (!where) return { error: "the cell that would scan it serves no client, so it has no checks namespace to scan in" };
            try {
              return prunedRelease(ref, scanResult(await hub.scan(product, inCellImageSpec(ref), where)));
            } catch (e) {
              return { error: (e as Error).message };
            }
          },
        });
      }
    }
  }
  return sources;
}

/** Every image each of the product's cells' clusters runs (AFK-1329), through the cells' agents (AFK-1453); none on the dev server. */
export async function cellSources(product: Product, targets?: DeliveryTarget[], hub: HubCells = hubCells): Promise<ScanSource[]> {
  if (!onHub()) return [];
  return await hubCellSources(product, cellClusters(targets ?? (await listDeliveryTargets(product.id))), hub);
}

/** The repos a product's monitor scans from afk's remote: each with a checkout, and an unmanaged product's mirrors that hold a fetch (AFK-2651), each asked at once. */
async function scannedRepos(product: Product): Promise<ProductRepo[]> {
  const fetched = await Promise.all(product.repos.map(async (r) => r.cloned || (product.managed === false && (await mirrorFetched(product, r.name)))));
  return product.repos.filter((_, i) => fetched[i]);
}

/** Every source a product's monitor scans. */
export async function productSources(product: Product): Promise<ScanSource[]> {
  const delivered = await deliveredImageSources(product);
  return [
    // An unmanaged product's repos are mirrors, scanned from afk's remote as any repo's main is (AFK-2651).
    ...(await scannedRepos(product)).map((r) => repoSource(product, r)),
    ...delivered,
    ...(await mainBuildSources(product, delivered)),
    ...(await cellSources(product)),
    ...(isPlatformProduct(product) ? await platformSources(product) : []),
  ];
}

const managerWorld: VulnMonitorWorld = {
  sources: productSources,
  wakeRole: async (productId) =>
    await roleWakes.wakeRole({ altitude: "product", id: productId }, "security_lead", {
      label: "Vulnerabilities found",
      task: VULN_WAKE_TASK,
      attended: false,
      scheduled: true,
      // A finding's wake, as an alert's: it never waits for room (AFK-12491).
      finding: true,
    }),
};

/* ---------- the tick ---------- */

/**
 * Each product's last whole run as this server ran it, and the tries since at
 * its failed sources (AFK-4963), so a try never moves the day's run. A
 * restart empties it, and the store's newest run stands in (AFK-6466): each
 * scan a run records keeps the run's time, and a try leaves it alone. So a
 * restart never moves the day's run, and starts the tries over an hour after
 * the newest scan.
 */
const runs = new Map<string, Run>();

/** A product's run as this server ran it, with the commit its `main-build:` sources read at each try (AFK-10513). */
interface Run {
  at: number;
  tries: number;
  triedAt: number;
  main?: string;
}

/** A restart, for tests: this server's runs forgotten, as a new process has none. */
export function forgetRunsForTests(): void {
  runs.clear();
}

/**
 * When a product's monitor last ran whole: this server's run, else the
 * store's newest run, else never, where only a release before AFK-6466
 * scanned: a scan with no run's time may be a try's, and taking it for the
 * run let each restart put the run off again (AFK-4049). The next try still
 * waits from the store's newest scan.
 */
function lastRun(productId: string, scans: { scannedAt: string; runAt: string | null }[]): Run {
  const known = runs.get(productId);
  if (known) return known;
  const newest = Math.max(0, ...scans.map((s) => Date.parse(s.scannedAt)));
  const ran = scans.filter((s) => s.runAt !== null).map((s) => Date.parse(s.runAt!));
  return { at: ran.length > 0 ? Math.max(...ran) : 0, tries: 0, triedAt: newest };
}

/** Whether a product's monitor is due: the role on, and no whole run within a day. */
export async function monitorDue(product: Product, now: Date): Promise<boolean> {
  if (!product.rolesOn.includes("security_lead")) return false;
  return now.getTime() - lastRun(product.id, await listVulnerabilityScans(product.id)).at >= VULN_SCAN_EVERY_MS;
}

/**
 * The sources of a product whose last scan failed and are due to be tried
 * again (AFK-4963): `VULN_RETRY_AFTER_MS` after the run or the try before,
 * while it has tries left. None where the role is off. A source whose image
 * is gone from the registry is left to the daily run (AFK-14347).
 */
export async function retryDue(product: Product, now: Date): Promise<string[]> {
  if (!product.rolesOn.includes("security_lead")) return [];
  const scans = await listVulnerabilityScans(product.id);
  const failed = scans.filter((s) => !s.ok && !isGoneScan(s.error)).map((s) => s.source);
  if (failed.length === 0) return [];
  const run = lastRun(product.id, scans);
  const wait = VULN_RETRY_AFTER_MS[run.tries];
  return wait !== undefined && now.getTime() - run.triedAt >= wait ? failed : [];
}

/**
 * Scan again the sources of a product named, as the world lists them now
 * (AFK-4963); one it no longer lists is left to the day's run. Retires
 * nothing, since it lists only some. Returns what the scans opened.
 */
export async function rescanFailed(product: Product, failed: string[], now: Date, world: VulnMonitorWorld = managerWorld, log: (msg: string) => void = () => {}): Promise<VulnerabilityFinding[]> {
  const scans = await listVulnerabilityScans(product.id);
  const run = lastRun(product.id, scans);
  // A run this server didn't hold, after a restart, keeps the commit its main-build: rows name (AFK-10513).
  runs.set(product.id, { ...run, main: run.main ?? storedMainAt(scans), tries: run.tries + 1, triedAt: now.getTime() });
  const named = new Set(failed);
  const opened: VulnerabilityFinding[] = [];
  let still = 0;
  for (const s of (await world.sources(product)).filter((s) => named.has(s.source))) {
    const result = await scanned(s);
    opened.push(...(await recordVulnerabilityScan(product.id, s.source, result)));
    if (result.error) {
      still++;
      log(`vulnerability scan of ${s.source} on ${product.name}, try ${run.tries + 1} again: ${result.error.slice(0, 200)}`);
    }
  }
  log(`vulnerability monitor: tried ${failed.length} failed source(s) of ${product.name} again, try ${run.tries + 1} of ${VULN_RETRY_AFTER_MS.length}, ${still} still failing, ${opened.length} new`);
  return opened;
}

/** One source's scan, a throw read as its error. */
async function scanned(s: ScanSource): Promise<{ readings?: VulnerabilityReading[]; error?: string }> {
  try {
    return await s.scan();
  } catch (e) {
    return { error: (e as Error).message };
  }
}

/**
 * Scan every source of one product, each recorded as it finishes; returns what
 * the scans opened. Then retire the sources it no longer lists, whose findings
 * nothing would otherwise ever resolve (AFK-1598), but for those a failed
 * listing would have named (AFK-4049).
 */
export async function scanProduct(product: Product, world: VulnMonitorWorld = managerWorld, log: (msg: string) => void = () => {}, now: Date = new Date()): Promise<VulnerabilityFinding[]> {
  runs.set(product.id, { at: now.getTime(), tries: 0, triedAt: now.getTime() });
  const opened: VulnerabilityFinding[] = [];
  const sources = await world.sources(product);
  for (const s of sources) {
    const result = await scanned(s);
    opened.push(...(await recordVulnerabilityScan(product.id, s.source, result, new Date().toISOString(), now.toISOString())));
    if (result.error) log(`vulnerability scan of ${s.source} on ${product.name}: ${result.error.slice(0, 200)}`);
  }
  const held = sources.flatMap((s) => s.unlisted ?? []);
  const retired = await retireVulnerabilitySources(product.id, sources.map((s) => s.source), held);
  if (retired.length > 0) log(`vulnerability monitor: ${product.name} no longer runs ${retired.length} source(s), retired: ${retired.join(", ").slice(0, 500)}`);
  return opened;
}

/**
 * Wake the security lead about what has not woken it yet, at HIGH or above
 * and untriaged. A wake refused while the role is live leaves them unwoken,
 * so the next tick tries again.
 */
export async function wakeAboutFindings(product: Product, world: VulnMonitorWorld = managerWorld): Promise<boolean> {
  if (!product.rolesOn.includes("security_lead")) return false;
  const unwoken = await unwokenVulnerabilities(product.id, VULN_WAKE_SEVERITIES);
  if (unwoken.length === 0) return false;
  const result = await world.wakeRole(product.id);
  if (!result.ok) return false;
  await markVulnerabilitiesWoken(unwoken.map((f) => f.id));
  return true;
}

/** One tick: scan each due product, or try its failed sources again where they are due, then wake each role with findings it has not been told of. */
export async function sweepVulnMonitor(now: Date = new Date(), world: VulnMonitorWorld = managerWorld, log: (msg: string) => void = () => {}): Promise<void> {
  for (const product of await listProducts("active")) {
    try {
      if (await monitorDue(product, now)) {
        const opened = await scanProduct(product, world, log, now);
        log(`vulnerability monitor: scanned ${product.name}, ${opened.length} new`);
      } else {
        const failed = await retryDue(product, now);
        if (failed.length > 0) await rescanFailed(product, failed, now, world, log);
      }
      if (await wakeAboutFindings(product, world)) log(`vulnerability monitor: woke security_lead on ${product.name}`);
    } catch (e) {
      log(`vulnerability monitor on ${product.name} failed: ${(e as Error).message}`);
    }
  }
}

/** The sweep's clock, started from `instrumentation.ts` beside the others. A tick still scanning holds the next one off. */
export const vulnMonitorClock: ClockSpec = {
  name: "vulnerability monitor",
  everyMs: VULN_MONITOR_SWEEP_MS,
  tick: (now) => sweepVulnMonitor(now, managerWorld, log.said("vuln-monitor-sweep")),
};
