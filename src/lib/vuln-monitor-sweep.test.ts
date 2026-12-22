import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createProduct, createProductRepo, getProduct, setProductRole } from "@/lib/store/bound/products";
import { putDeliveryTarget, recordEvaluation, updateDelivery } from "@/lib/store/bound/deliveries";
import { createSession } from "@/lib/store/bound/sessions";
import { listVulnerabilityFindings, listVulnerabilityScans, recordVulnerabilityScan, triageVulnerability } from "@/lib/store/bound/vulnerabilities";
import {
  bundledCliVersion,
  cellClusters,
  cellImageSpec,
  cellSources,
  inCellImageSpec,
  type HubCells,
  cellZotPath,
  findingsBlock,
  FINDINGS_BLOCK_CHARS,
  findingsKept,
  forgetRunsForTests,
  hubPlatformSources,
  MAIN_BUILD_PENDING,
  MAIN_SCAN_ENV,
  mainAsksForTests,
  mainBuildError,
  mainBuildSources,
  notInZot,
  IMAGE_GONE,
  prunedRelease,
  TRIVY_NO_IMAGE,
  storedMainAt,
  productSources,
  type MainBuilds,
  builtForOne,
  HUB_SCAN_PLATFORM,
  monitorDue,
  osvQuery,
  parseTrivyLines,
  REPO_SCAN_ARGS,
  rescanFailed,
  retryDue,
  scanProduct,
  scanResult,
  sweepVulnMonitor,
  trivySpec,
  TRIVY_DB_REPOSITORIES,
  TRIVY_JAVA_DB_FIRST,
  TRIVY_JAVA_DB_REPOSITORIES,
  VULN_RETRY_AFTER_MS,
  VULN_SCAN_EVERY_MS,
  wakeAboutFindings,
  zotRef,
  type ScanSource,
  type VulnMonitorWorld,
} from "./vuln-monitor-sweep";
import { heldOf, PEAK_FILES, peakOf } from "./memory-peak";
import { vulnAlerts } from "./vuln-alerts";
import { releaseImages } from "./cells/release";
import { bareRepoPath } from "./git-remote";
import { type Product } from "./domain/products";
import { type DeliveryTarget } from "./domain/releases";
import type { ReleaseBuild } from "./domain/delivery-chains";
import { type RoleWakeResult } from "./domain/sessions";
import { IMAGE_GONE_ERROR, isGoneScan, VULN_CRITICAL_FALLBACK_MS, type VulnerabilityReading } from "./domain/security-reviews";
import { productTools } from "./harness-mcp";
import type { TextTool } from "./harness-tool";
import { setKubeForTests } from "./cells/kube";
import type { ScanSpec } from "./check-place";
import { scanCheck } from "./check-place/shared";

// A stand-in for the place a hub scans in, where a test sets one; every other test reaches the real place.
const standIn = vi.hoisted(() => ({ scan: null as null | ((where: unknown, spec: ScanSpec) => Promise<{ sha: null; state: string; output: string }>) }));
vi.mock("./check-place", async (original) => {
  const actual = await original<typeof import("./check-place")>();
  return { ...actual, placeFor: (product: Parameters<typeof actual.placeFor>[0]) => (standIn.scan ? ({ scan: standIn.scan } as unknown as ReturnType<typeof actual.placeFor>) : actual.placeFor(product)) };
});
import { CLUSTER_BASE_EKS_IMAGES, CLUSTER_BASE_EKS_PINS, CLUSTER_BASE_IMAGES, CLUSTER_BASE_PINS } from "./cluster-base-images";
import { OPENBAO_AWS_IMAGES, OPENBAO_AZURE_IMAGES, OPENBAO_IMAGES } from "./openbao-images";

const reading = (over: Partial<VulnerabilityReading> = {}): VulnerabilityReading => ({
  advisory: "CVE-2026-0001",
  severity: "HIGH",
  package: "left-pad",
  installedVersion: "1.0.0",
  fixedVersion: "1.0.1",
  target: "pnpm-lock.yaml",
  ...over,
});

async function securityProduct(): Promise<Product> {
  const p = await createProduct(`Vuln ${Math.random().toString(36).slice(2)}`);
  return await setProductRole(p.id, "security_lead", true);
}

/** A world whose sources are scripted per product, and whose wakes are recorded. */
function world(sources: Map<string, ScanSource[]>, results: RoleWakeResult[] = []) {
  const woken: string[] = [];
  const w: VulnMonitorWorld = {
    sources: async (product) => sources.get(product.id) ?? [],
    wakeRole: async (productId) => {
      woken.push(productId);
      return results.shift() ?? { ok: true, sessionId: "s" };
    },
  };
  return { w, woken };
}

describe("Trivy's output", () => {
  it("reads a finding a line and passes over anything else", () => {
    const out = [
      "2026-10-14T16:37:15Z\tINFO\tsome log line",
      "CVE-2026-75604|CRITICAL|next|16.3.2|15.5.24, 16.3.3|pnpm-lock.yaml",
      "GHSA-wq5f-xc86-pv6w|HIGH|sharp|0.35.4||pnpm-lock.yaml",
      "nonsense|NOT_A_SEVERITY|x|1|2|y",
    ].join("\n");
    expect(parseTrivyLines(out)).toEqual([
      { advisory: "CVE-2026-75604", severity: "CRITICAL", package: "next", installedVersion: "16.3.2", fixedVersion: "15.5.24, 16.3.3", target: "pnpm-lock.yaml" },
      { advisory: "GHSA-wq5f-xc86-pv6w", severity: "HIGH", package: "sharp", installedVersion: "0.35.4", fixedVersion: null, target: "pnpm-lock.yaml" },
    ]);
  });

  it("calls a failed scan, or one that passed with no findings block, an error and never a clean scan", () => {
    expect(scanResult({ state: "failed", output: "boom" }).error).toMatch(/failed/);
    expect(scanResult({ state: "passed", output: "…CVE-1|HIGH|a|1|2|t" }).error).toMatch(/longer than its output tail/);
    expect(scanResult({ state: "passed", output: "" }).error).toMatch(/never began/);
    expect(scanResult({ state: "passed", output: "CVE-1|HIGH|a|1|2|t" }).error).toMatch(/never began/);
  });

  it("runs Trivy pinned, with the shared cache and the template", () => {
    const spec = trivySpec("security-scan", "fs {flags} /work");
    expect(spec.image).toMatch(/^aquasec\/trivy:\d/);
    expect(spec.cache).toBe("afk-trivy-cache");
    expect(spec.command).toMatch(/scan\(\) \{ trivy fs --quiet --cache-dir \/cache\/trivy .*--severity HIGH,CRITICAL --format template --template '.*' \/work 2> \$e \| sort /);
  });

  it("scans a repo's lockfiles with their dev dependencies", () => {
    expect(trivySpec("security-scan", REPO_SCAN_ARGS).command).toMatch(/scan\(\) \{ trivy fs --quiet .* --include-dev-deps \/work 2> \$e \| sort/);
  });

  // The findings of an image like afk's toolchain, whose target names the image on every line (AFK-1220).
  const target = `zot.cell.example/products/afk/default@sha256:${"d".repeat(64)} (debian 12.12)`;
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `CVE-2026-${10000 + i}|${i % 9 ? "HIGH" : "CRITICAL"}|libpkg${i % 40}|1.${i % 7}.0-1|1.${i % 7}.1-1|${target}`).join("\n");
  const block = (text: string) => `[afk] findings, gzip+base64:\n${gzipSync(text).toString("base64").replace(/.{76}/g, "$&\n")}\n[afk] end of findings`;

  it("reads the findings whole from their compressed block, even where the tail cut what came before it", () => {
    expect(findingsBlock(block(lines(3)))).toBe(lines(3));
    const whole = scanResult({ state: "passed", output: `…ing the tail of the setup\n${block(lines(600))}\n` });
    expect(whole.error).toBeUndefined();
    expect(whole.readings).toHaveLength(600);
    expect(scanResult({ state: "passed", output: block("") })).toEqual({ readings: [] });
  });

  it("records a block cut short, broken, not base64, not gzip or too large as an error with nothing read", () => {
    const b = block(lines(600));
    const bad = (output: string) => {
      const r = scanResult({ state: "passed", output });
      expect(r.error).toBeTruthy();
      expect(r.readings).toEqual([]);
      return r.error;
    };
    expect(bad(`…${b.slice(b.length / 2)}`)).toMatch(/longer than its output tail/);
    expect(bad(b.replace(/\n[A-Za-z0-9+/]{76}\n/, "\nWARN\tsomething Trivy said\n"))).toMatch(/cut short, broken/);
    expect(bad(b.split("\n").slice(0, -1).join("\n"))).toMatch(/cut short, broken/);
    expect(bad(b.replace(/\n([A-Za-z0-9+/]{76})\n/, (_, l: string) => `\n${l.slice(0, 60)}\n`))).toMatch(/cut short, broken/);
    expect(bad("[afk] findings, gzip+base64:\nnot*base64!\n[afk] end of findings")).toMatch(/cut short, broken/);
    expect(bad(`[afk] findings, gzip+base64:\n${Buffer.from(lines(3)).toString("base64")}\n[afk] end of findings`)).toMatch(/cut short, broken/);
    // A block that would unzip past 4 MB, as a bad tail might: refused, not swollen into, and told as too large (AFK-8998).
    expect(bad(block("A".repeat(5 * 1024 ** 2)))).toMatch(/would unzip past the 4 MiB afk reads of a block/);
  });

  it("keeps hundreds of findings inside a check's output tail, and fails with Trivy", () => {
    const bin = mkdtempSync(path.join(tmpdir(), "afk-trivy-"));
    onTestFinished(() => rmSync(bin, { recursive: true, force: true }));
    writeFileSync(path.join(bin, "findings.txt"), `${lines(900)}\n`);
    // A Trivy that prints 900 findings, or fails.
    writeFileSync(path.join(bin, "trivy"), `#!/bin/sh\n[ -n "$TRIVY_FAILS" ] && { echo "FATAL no such image" >&2; exit 1; }\ncat "${path.join(bin, "findings.txt")}"\n`);
    chmodSync(path.join(bin, "trivy"), 0o755);
    const command = trivySpec("security-scan", "image --input /work/image.tar {flags}").command;
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
    // bash, as the Trivy image's busybox sh, has `pipefail`; the lander's own container's sh (dash) has not.
    const sh = (e: NodeJS.ProcessEnv) => spawnSync("bash", ["-c", command], { cwd: bin, env: e, encoding: "utf8" });
    const ok = sh(env);
    expect(ok.status).toBe(0);
    expect(lines(900).length).toBeGreaterThan(100_000);
    // Inside the 16,000 characters of output the lander keeps (OUTPUT_TAIL).
    expect(ok.stdout.length).toBeLessThan(16_000);
    const read = scanResult({ state: "passed", output: ok.stdout });
    expect(read.error).toBeUndefined();
    expect(read.readings).toHaveLength(900);
    expect(read.readings?.[0]).toMatchObject({ advisory: "CVE-2026-10000", severity: "CRITICAL", target });

    const failed = sh({ ...env, TRIVY_FAILS: "1" });
    expect(failed.status).not.toBe(0);
    expect(failed.stderr).toContain("FATAL");
    // Passed or failed, the scan says its container's peak as it ends, where the container keeps one (AFK-9922).
    if (PEAK_FILES.some((f) => existsSync(f))) {
      expect(peakOf(ok.stdout)).toBeGreaterThan(0);
      expect(peakOf(failed.stdout)).toBeGreaterThan(0);
    }
    // And the most it held while it ran, where the container has cgroup v2's memory.stat (AFK-9922).
    if (existsSync("/sys/fs/cgroup/memory.stat")) {
      expect(heldOf(ok.stdout)).toBeGreaterThan(0);
      expect(heldOf(failed.stdout)).toBeGreaterThan(0);
    }

    // An image with no findings is a whole, empty block: a clean scan, which resolves what was open.
    writeFileSync(path.join(bin, "findings.txt"), "");
    const clean = sh(env);
    expect(clean.status).toBe(0);
    expect(scanResult({ state: "passed", output: clean.stdout })).toEqual({ readings: [] });
  });

  it("passes a scan of an image the registry no longer holds, saying so, and fails one Trivy couldn't read otherwise (AFK-14343)", () => {
    const bin = mkdtempSync(path.join(tmpdir(), "afk-trivy-"));
    onTestFinished(() => rmSync(bin, { recursive: true, force: true }));
    // A Trivy whose database fetch succeeds, and whose image scan fails with ANSWER as the registry's, in Trivy 0.76.0's words read from the hub's check runs.
    writeFileSync(
      path.join(bin, "trivy"),
      `#!/bin/sh\ncase "$*" in *--download-db-only*) exit 0;; esac\n[ -n "$NO_WORDS" ] && { echo "FATAL failed to read a layer: $ANSWER" >&2; exit 1; }\nprintf '%s\\n' "FATAL\tFatal error\trun error: image scan error: scan error: unable to initialize a scan service: unable to initialize artifact: unable to initialize container image: ${TRIVY_NO_IMAGE} \\"zot.example.com/afk/runner:4da86cef8b68@sha256:${"d".repeat(64)}\\" in [\\"remote\\"]: 1 error occurred:" "\t* remote error: GET https://zot.example.com/v2/afk/runner/manifests/sha256:${"d".repeat(64)}: $ANSWER" >&2\nexit 1\n`,
    );
    chmodSync(path.join(bin, "trivy"), 0o755);
    // trivySpec as cellImageSpec wraps it: bash reads the apostrophe in that spec's `${AFK_CELL_ZOT:?…}` as a quote, where the Trivy image's busybox sh doesn't.
    const command = trivySpec("image-scan", `image --image-src remote {flags} zot.example.com/afk/runner@sha256:${"d".repeat(64)}`).command;
    const sh = (answer: string) => spawnSync("bash", ["-c", command], { cwd: bin, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ANSWER: answer }, encoding: "utf8", timeout: 30_000 });

    const manifest = sh("MANIFEST_UNKNOWN: manifest unknown; map[description:This error is returned when the manifest, identified by name and tag is unknown to the repository.]");
    expect({ status: manifest.status, gone: manifest.stdout.split("\n").filter((l) => l.startsWith(IMAGE_GONE)), block: manifest.stdout.includes("[afk] findings") }).toEqual({ status: 0, gone: [`${IMAGE_GONE} MANIFEST_UNKNOWN`], block: false });
    if (PEAK_FILES.some((f) => existsSync(f))) expect(peakOf(manifest.stdout)).toBeGreaterThan(0);
    const read = scanResult({ state: "passed", output: manifest.stdout + manifest.stderr });
    // Never a clean scan: nothing open on the source is taken as fixed, a main-build: source asks a build, and a pod's afk/ release is said gone.
    expect(read).toEqual({ readings: [], error: "the registry holds no such image, so nothing was scanned: it answered MANIFEST_UNKNOWN" });
    expect(notInZot(read.error!)).toBe(true);
    expect(prunedRelease(`zot.example.com/afk/runner:4da86cef8b68@sha256:${"d".repeat(64)}`, read).error).toMatch(/^afk\/runner:4da86cef8b68 is gone from the cell's Zot, /);

    const repository = sh("NAME_UNKNOWN: repository name not known to registry");
    expect({ status: repository.status, gone: repository.stdout.includes(`${IMAGE_GONE} NAME_UNKNOWN`) }).toEqual({ status: 0, gone: true });
    expect(prunedRelease(`zot.example.com/afk/runner:4da86cef8b68@sha256:${"d".repeat(64)}`, scanResult({ state: "passed", output: repository.stdout })).error).toMatch(/^afk\/runner:4da86cef8b68 is gone from the cell's Zot, [\s\S]*NAME_UNKNOWN$/);

    // A registry's code alone, without Trivy's words for an image it couldn't find, is some other failure.
    const layer = spawnSync("bash", ["-c", command], { cwd: bin, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ANSWER: "MANIFEST_UNKNOWN: manifest unknown", NO_WORDS: "1" }, encoding: "utf8", timeout: 30_000 });
    expect({ failed: layer.status !== 0, gone: layer.stdout.includes(IMAGE_GONE) }).toEqual({ failed: true, gone: false });

    // Trivy says it couldn't find the image for any remote failure: a refusal or a timeout still fails the scan.
    for (const answer of ["UNAUTHORIZED: authentication required", "dial tcp 10.0.0.1:443: i/o timeout"]) {
      const failed = sh(answer);
      expect({ answer, failed: failed.status !== 0, gone: failed.stdout.includes(IMAGE_GONE) }).toEqual({ answer, failed: true, gone: false });
    }
  });

  it("fetches Trivy's database from GitHub's registry where Google's mirror is refused, and scans with it as fetched (AFK-11033)", () => {
    const bin = mkdtempSync(path.join(tmpdir(), "afk-trivy-"));
    onTestFinished(() => rmSync(bin, { recursive: true, force: true }));
    const calls = path.join(bin, "calls.txt");
    // A Trivy whose database fetch fails for each repository REFUSED names, as one behind a proxy that refuses the host, and that prints one finding otherwise.
    writeFileSync(path.join(bin, "trivy"), `#!/bin/sh\n{ echo "$*" | tr '\\n' ' '; echo; } >> "${calls}"\ncase "$*" in *--download-db-only*) for r in $REFUSED; do case "$*" in *"$r"*) echo "FATAL Get https://$r/v2/: Bad Gateway" >&2; exit 1;; esac; done; echo "db fetched";; *) echo "CVE-1|HIGH|a|1|2|t";; esac\n`);
    chmodSync(path.join(bin, "trivy"), 0o755);
    const run = (refused: string) => {
      rmSync(calls, { force: true });
      // The scan names its own directory, not `/work`, which is the repo itself in a check pod (AFK-14727).
      const out = spawnSync("bash", ["-c", trivySpec("security-scan", `fs {flags} ${bin}`).command], { cwd: bin, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, REFUSED: refused }, encoding: "utf8" });
      return { ...out, calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [] };
    };
    // What each call asked: the repository a fetch named, or the subcommand.
    const asked = (calls: string[]) => calls.map((c) => /--db-repository (\S+)/.exec(c)?.[1] ?? c.split(" ")[0]);
    expect(TRIVY_DB_REPOSITORIES).toEqual(["mirror.gcr.io/aquasec/trivy-db:2", "ghcr.io/aquasecurity/trivy-db:2"]);

    const fallen = run("mirror.gcr.io");
    expect({ status: fallen.status, asked: asked(fallen.calls) }).toEqual({ status: 0, asked: [...TRIVY_DB_REPOSITORIES, "fs"] });
    expect([fallen.calls[1], fallen.calls[2]]).toEqual([
      "image --quiet --cache-dir /cache/trivy --download-db-only --db-repository ghcr.io/aquasecurity/trivy-db:2 ",
      expect.stringMatching(/^fs --quiet --cache-dir \/cache\/trivy --skip-db-update /),
    ]);
    // The fetch's own words stay off stdout, where the findings are read.
    expect({ fetchWords: fallen.stdout.includes("db fetched"), readings: scanResult({ state: "passed", output: fallen.stdout }).readings?.length }).toEqual({ fetchWords: false, readings: 1 });

    // Google's mirror answering, GitHub's is never asked.
    const answered = run("");
    expect(asked(answered.calls)).toEqual([TRIVY_DB_REPOSITORIES[0], "fs"]);

    // Both refused, the scan fails with Trivy's words and scans nothing.
    const none = run("mirror.gcr.io ghcr.io");
    expect({ failed: none.status !== 0, words: none.stderr.includes("Bad Gateway"), asked: asked(none.calls) }).toEqual({ failed: true, words: true, asked: TRIVY_DB_REPOSITORIES });
    expect(scanResult({ state: "failed", output: none.stdout + none.stderr }).error).toMatch(/failed/);
  });

  it("fetches the Java DB only once an image scan meets a JAR, from GitHub's registry where Google's mirror is refused (AFK-11215)", () => {
    const bin = mkdtempSync(path.join(tmpdir(), "afk-trivy-"));
    onTestFinished(() => rmSync(bin, { recursive: true, force: true }));
    const calls = path.join(bin, "calls.txt");
    const javaDb = path.join(bin, "java-db");
    // A Trivy whose fetches fail for each repository REFUSED names, as one behind a proxy that refuses the host. Its image scan meets a JAR unless NO_JAR is set, and with no Java DB fetched fails in Trivy 0.76.0's own words, read live; SCAN_FAILS fails it otherwise.
    const first = `FATAL\tFatal error\trun error: image scan error: scan error: scan failed: failed analysis: post analysis error: post analysis error: Unable to initialize the Java DB: Java DB update failed: '--skip-java-db-update' cannot be specified on the first run`;
    writeFileSync(
      path.join(bin, "trivy"),
      `#!/bin/sh\n{ echo "$*" | tr '\\n' ' '; echo; } >> "${calls}"\ncase "$*" in *--download-*-only*) for r in $REFUSED; do case "$*" in *"$r"*) echo "FATAL Get https://$r/v2/: Bad Gateway" >&2; exit 1;; esac; done; case "$*" in *--download-java-db-only*) touch "${javaDb}";; esac; echo "db fetched"; exit 0;; esac\n[ -n "$SCAN_FAILS" ] && { echo "FATAL no such image" >&2; exit 1; }\n[ -n "$NO_JAR" ] || [ -e "${javaDb}" ] || { printf '%s\\n' "${first}" >&2; exit 1; }\necho "CVE-1|HIGH|org.acme:lib|1|2|app.jar"\n`,
    );
    chmodSync(path.join(bin, "trivy"), 0o755);
    const image = inCellImageSpec("registry.example.com/acme/app:1");
    const run = (env: Record<string, string>) => {
      rmSync(calls, { force: true });
      rmSync(javaDb, { force: true });
      const out = spawnSync("bash", ["-c", image.command], { cwd: bin, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, REFUSED: "", ...env }, encoding: "utf8" });
      return { ...out, calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [] };
    };
    // What each call asked: the repository a fetch named, or the scan.
    const asked = (calls: string[]) => calls.map((c) => /--(?:java-)?db-repository (\S+)/.exec(c)?.[1] ?? "scan");
    expect(TRIVY_JAVA_DB_REPOSITORIES).toEqual(["mirror.gcr.io/aquasec/trivy-java-db:1", "ghcr.io/aquasecurity/trivy-java-db:1"]);
    expect(first).toContain(TRIVY_JAVA_DB_FIRST);

    const fallen = run({ REFUSED: "mirror.gcr.io" });
    expect({ status: fallen.status, asked: asked(fallen.calls) }).toEqual({ status: 0, asked: [...TRIVY_DB_REPOSITORIES, "scan", ...TRIVY_JAVA_DB_REPOSITORIES, "scan"] });
    expect([fallen.calls[2], fallen.calls[4]]).toEqual([
      expect.stringMatching(/^image --image-src remote --quiet --cache-dir \/cache\/trivy --skip-db-update --skip-java-db-update /),
      "image --quiet --cache-dir /cache/trivy --download-java-db-only --java-db-repository ghcr.io/aquasecurity/trivy-java-db:1 ",
    ]);
    expect(scanResult({ state: "passed", output: fallen.stdout }).readings?.map((r) => r.package)).toEqual(["org.acme:lib"]);

    // An image with no JAR fetches no Java DB, and nor does a scan that fails otherwise.
    expect(asked(run({ NO_JAR: "1" }).calls)).toEqual([TRIVY_DB_REPOSITORIES[0], "scan"]);
    const otherwise = run({ SCAN_FAILS: "1" });
    expect({ failed: otherwise.status !== 0, words: otherwise.stderr.includes("no such image"), asked: asked(otherwise.calls) }).toEqual({ failed: true, words: true, asked: [TRIVY_DB_REPOSITORIES[0], "scan"] });

    // Both of the Java DB's refused, the scan fails with Trivy's words and reads nothing.
    const none = run({ REFUSED: "mirror.gcr.io/aquasec/trivy-java-db ghcr.io/aquasecurity/trivy-java-db" });
    expect({ failed: none.status !== 0, words: none.stderr.includes("Bad Gateway"), asked: asked(none.calls) }).toEqual({ failed: true, words: true, asked: [TRIVY_DB_REPOSITORIES[0], "scan", ...TRIVY_JAVA_DB_REPOSITORIES] });
    expect(scanResult({ state: "failed", output: none.stdout + none.stderr }).error).toMatch(/failed/);

    // An image in the cell's Zot is scanned by the same command around its name.
    expect(cellImageSpec("image-scan", "products/acme/app:1").command).toContain(`grep -qF "${TRIVY_JAVA_DB_FIRST}"`);
  });

  it("keeps the worst findings that fit the output a scan's record keeps, and tells the rest as unread (AFK-8998)", () => {
    const bin = mkdtempSync(path.join(tmpdir(), "afk-trivy-"));
    onTestFinished(() => rmSync(bin, { recursive: true, force: true }));
    // Findings that hardly compress, HIGH ones first as Trivy may print them, and two CRITICAL at the end.
    const word = (i: number) => createHash("sha256").update(String(i)).digest("hex").slice(0, 24);
    const many = [...Array.from({ length: 2_000 }, (_, i) => `CVE-${word(i)}|HIGH|${word(i + 1e6)}|1.${i}.0|1.${i}.1|t-${word(i + 2e6)}`), `CVE-last|CRITICAL|a|1|2|t`, `CVE-lost|CRITICAL|b|1|2|t`];
    writeFileSync(path.join(bin, "findings.txt"), `${many.join("\n")}\n`);
    writeFileSync(path.join(bin, "trivy"), `#!/bin/sh\ncat "${path.join(bin, "findings.txt")}"\n`);
    chmodSync(path.join(bin, "trivy"), 0o755);
    const ok = spawnSync("bash", ["-c", trivySpec("security-scan", `fs {flags} ${bin}`).command], { cwd: bin, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8" });
    expect(ok.status).toBe(0);
    expect(ok.stdout.length).toBeLessThan(FINDINGS_BLOCK_CHARS + 200);
    const kept = findingsKept(ok.stdout)!;
    expect(kept.found).toBe(2_002);
    expect(kept.kept).toBeGreaterThan(50);
    expect(kept.kept).toBeLessThan(2_002);
    const read = scanResult({ state: "passed", output: ok.stdout });
    expect(read.readings).toHaveLength(kept.kept);
    // CRITICAL first, wherever Trivy printed them.
    expect(read.readings!.slice(0, 2).map((r) => r.advisory)).toEqual(["CVE-last", "CVE-lost"]);
    expect(read.error).toBe(`Trivy found 2002 findings, and the ${kept.kept} worst are recorded: the other ${2_002 - kept.kept} didn't fit the output a scan's record keeps, so they weren't read`);
  });

  it("leads a scan killed at its memory limit with the kill (AFK-8998)", () => {
    expect(scanResult({ state: "failed", output: "…Killed", killed: "it was killed at its memory limit of 2g" }).error).toBe("the scan failed: it was killed at its memory limit of 2g: …Killed");
  });

  it("reads an image on Zot by digest", () => {
    expect(zotRef("127.0.0.1:5050/products/dq/app@sha256:abc123")).toEqual({ repository: "products/dq/app", digest: "sha256:abc123" });
    expect(zotRef("postgres:16")).toBeNull();
  });
});

describe("osv.dev", () => {
  it("keeps HIGH and above, in Trivy's words, with the fixed versions", async () => {
    const fake = (async () =>
      new Response(
        JSON.stringify({
          vulns: [
            { id: "GHSA-a", database_specific: { severity: "HIGH" }, affected: [{ ranges: [{ events: [{ introduced: "0" }, { fixed: "1.31.5" }] }] }] },
            { id: "GHSA-b", database_specific: { severity: "MODERATE" } },
            { id: "GHSA-c", database_specific: { severity: "CRITICAL" } },
          ],
        }),
      )) as unknown as typeof fetch;
    const r = await osvQuery("Go", "k8s.io/kubernetes", "1.31.4", fake);
    expect(r.readings!.map((x) => [x.advisory, x.severity, x.fixedVersion])).toEqual([
      ["GHSA-a", "HIGH", "1.31.5"],
      ["GHSA-c", "CRITICAL", null],
    ]);
  });

  it("names an answer it could not use", async () => {
    const down = (async () => new Response("no", { status: 503 })) as unknown as typeof fetch;
    expect((await osvQuery("npm", "x", "1", down)).error).toMatch(/503/);
  });
});

describe("the findings store", () => {
  it("opens new findings, resolves what a scan no longer reads, and opens it again when it returns", async () => {
    const p = await securityProduct();
    const first = await recordVulnerabilityScan(p.id, "repo:app", { readings: [reading(), reading({ advisory: "CVE-2026-0002" })] });
    expect(first.map((f) => f.advisory)).toEqual(["CVE-2026-0001", "CVE-2026-0002"]);
    // Read again: nothing new.
    expect(await recordVulnerabilityScan(p.id, "repo:app", { readings: [reading(), reading({ advisory: "CVE-2026-0002" })] })).toEqual([]);
    // One fixed.
    await recordVulnerabilityScan(p.id, "repo:app", { readings: [reading()] });
    expect((await listVulnerabilityFindings(p.id)).map((f) => f.advisory)).toEqual(["CVE-2026-0001"]);
    expect((await listVulnerabilityFindings(p.id, { all: true })).find((f) => f.advisory === "CVE-2026-0002")!.resolvedAt).not.toBeNull();
    // Back again: opened anew.
    const back = await recordVulnerabilityScan(p.id, "repo:app", { readings: [reading(), reading({ advisory: "CVE-2026-0002" })] });
    expect(back.map((f) => f.advisory)).toEqual(["CVE-2026-0002"]);
  });

  it("resolves nothing on a failed or partial scan, and records how it went", async () => {
    const p = await securityProduct();
    await recordVulnerabilityScan(p.id, "repo:app", { readings: [reading()] });
    await recordVulnerabilityScan(p.id, "repo:app", { error: "docker is down" });
    await recordVulnerabilityScan(p.id, "repo:app", { readings: [], error: "cut short" });
    expect(await listVulnerabilityFindings(p.id)).toHaveLength(1);
    const [scan] = await listVulnerabilityScans(p.id);
    expect(scan).toMatchObject({ source: "repo:app", ok: false, error: "cut short" });
  });

  it("keeps each source's findings apart", async () => {
    const p = await securityProduct();
    await recordVulnerabilityScan(p.id, "repo:app", { readings: [reading()] });
    await recordVulnerabilityScan(p.id, "image:prd/app", { readings: [reading()] });
    await recordVulnerabilityScan(p.id, "repo:app", { readings: [] });
    expect((await listVulnerabilityFindings(p.id)).map((f) => f.source)).toEqual(["image:prd/app"]);
  });
});

describe("waking the security lead", () => {
  it("wakes once for new findings at HIGH or above, and not for MEDIUM or triaged ones", async () => {
    const p = await securityProduct();
    const { w, woken } = world(new Map());
    await recordVulnerabilityScan(p.id, "repo:app", { readings: [reading({ severity: "MEDIUM" })] });
    expect(await wakeAboutFindings(p, w)).toBe(false);
    const [high] = await recordVulnerabilityScan(p.id, "repo:app", { readings: [reading({ severity: "MEDIUM" }), reading({ advisory: "CVE-2026-9", severity: "HIGH" })] });
    expect(await wakeAboutFindings(p, w)).toBe(true);
    expect(await wakeAboutFindings(p, w)).toBe(false);
    expect(woken).toEqual([p.id]);
    const [crit] = await recordVulnerabilityScan(p.id, "repo:app", { readings: [reading({ advisory: "CVE-2026-10", severity: "CRITICAL" })] });
    await triageVulnerability(crit.id, "dismissed", "test-only dependency");
    expect(await wakeAboutFindings(p, w)).toBe(false);
    expect(high.severity).toBe("HIGH");
  });

  it("tries again while the role was live", async () => {
    const p = await securityProduct();
    const { w, woken } = world(new Map(), [{ ok: false, reason: "already-live" }]);
    await recordVulnerabilityScan(p.id, "repo:app", { readings: [reading()] });
    expect(await wakeAboutFindings(p, w)).toBe(false);
    expect(await wakeAboutFindings(p, w)).toBe(true);
    expect(woken).toEqual([p.id, p.id]);
  });

  it("scans only where the role is on, once a day, and wakes on what it found", async () => {
    const on = await securityProduct();
    const off = await createProduct(`Vuln off ${Math.random().toString(36).slice(2)}`);
    const scanned: string[] = [];
    const source = (id: string): ScanSource[] => [
      { source: "repo:app", scan: async () => (scanned.push(id), { readings: [reading({ severity: "CRITICAL" })] }) },
      { source: "platform:kubernetes", scan: async () => { throw new Error("no cluster"); } },
    ];
    const { w, woken } = world(new Map([[on.id, source(on.id)], [off.id, source(off.id)]]));
    const now = new Date();
    expect(await monitorDue(off, now)).toBe(false);
    expect(await monitorDue(on, now)).toBe(true);
    await sweepVulnMonitor(now, w);
    expect(scanned).toEqual([on.id]);
    // Other tests' products, left in the shared store, may wake too.
    expect(woken).toContain(on.id);
    expect(woken).not.toContain(off.id);
    expect((await listVulnerabilityScans(on.id)).find((s) => s.source === "platform:kubernetes")).toMatchObject({ ok: false, error: "no cluster" });
    expect(await monitorDue(on, new Date(now.getTime() + 60_000))).toBe(false);
    expect(await monitorDue(on, new Date(now.getTime() + 25 * 3_600_000))).toBe(true);
    await sweepVulnMonitor(new Date(now.getTime() + 60_000), w);
    expect(scanned).toEqual([on.id]);
  });
});

describe("a source whose scan failed (AFK-4963)", () => {
  const H = 3_600_000;
  const lost = "the scan interrupted: [afk] lost to the line: its cell's agent was restarting and couldn't admit its pod";

  it("is scanned again an hour, then two, then four after, and then not until the day's run, which keeps its time", async () => {
    const p = await securityProduct();
    const scans: string[] = [];
    const list: ScanSource[] = [
      { source: "repo:app", scan: async () => (scans.push("repo:app"), { error: lost }) },
      { source: "repo:ok", scan: async () => (scans.push("repo:ok"), { readings: [] }) },
    ];
    const { w } = world(new Map([[p.id, list]]));
    const t0 = new Date();
    const at = (h: number) => new Date(t0.getTime() + h * H);
    const logged: string[] = [];
    await scanProduct(p, w, () => {}, t0);
    expect(scans).toEqual(["repo:app", "repo:ok"]);
    expect(await retryDue(p, at(0.9))).toEqual([]);
    // Each try at its time scans the failed source alone, and the next waits twice as long after it.
    for (const [h, early] of [[1, 2.9], [3, 6.9], [7, 1e9]] as const) {
      expect(await retryDue(p, at(h))).toEqual(["repo:app"]);
      await sweepVulnMonitor(at(h), w, (m) => logged.push(m));
      expect(await retryDue(p, at(early))).toEqual([]);
    }
    expect(scans).toEqual(["repo:app", "repo:ok", "repo:app", "repo:app", "repo:app"]);
    expect(VULN_RETRY_AFTER_MS).toEqual([H, 2 * H, 4 * H]);
    expect(logged.join("\n")).toContain(`tried 1 failed source(s) of ${p.name} again, try 3 of 3, 1 still failing`);
    // The tries never moved the day's run.
    expect(await monitorDue(p, at(23.9))).toBe(false);
    expect(await monitorDue(p, at(24))).toBe(true);
  });

  it("reads clean once a try gets through, and nothing is tried again", async () => {
    const p = await securityProduct();
    let down = true;
    const list: ScanSource[] = [{ source: "repo:app", scan: async () => (down ? { error: lost } : { readings: [reading()] }) }];
    const { w } = world(new Map([[p.id, list]]));
    const t0 = new Date();
    await scanProduct(p, w, () => {}, t0);
    down = false;
    const failed = await retryDue(p, new Date(t0.getTime() + H));
    await rescanFailed(p, failed, new Date(t0.getTime() + H), w);
    expect((await listVulnerabilityScans(p.id))[0]).toMatchObject({ source: "repo:app", ok: true, findings: 1 });
    expect(await retryDue(p, new Date(t0.getTime() + 10 * H))).toEqual([]);
  });

  it("is tried again after a restart, from the store's newest scan", async () => {
    const p = await securityProduct();
    const t0 = Date.now() - 2 * H;
    await recordVulnerabilityScan(p.id, "repo:app", { error: lost }, new Date(t0).toISOString());
    await recordVulnerabilityScan(p.id, "repo:ok", { readings: [] }, new Date(t0).toISOString());
    expect(await retryDue(p, new Date(t0 + 0.5 * H))).toEqual([]);
    expect(await retryDue(p, new Date(t0 + H))).toEqual(["repo:app"]);
  });

  it("never moves the day's run across a restart after a try (AFK-6466)", async () => {
    const p = await securityProduct();
    const scans: string[] = [];
    const list: ScanSource[] = [
      { source: "repo:app", scan: async () => (scans.push("repo:app"), { error: lost }) },
      { source: "repo:ok", scan: async () => (scans.push("repo:ok"), { readings: [] }) },
    ];
    const { w } = world(new Map([[p.id, list]]));
    const t0 = new Date(Date.now() - 2 * H);
    const at = (h: number) => new Date(t0.getTime() + h * H);
    await scanProduct(p, w, () => {}, t0);
    // The first try, an hour after the run, writes the failed source's scan anew.
    await sweepVulnMonitor(at(1), w);
    expect(scans).toEqual(["repo:app", "repo:ok", "repo:app"]);
    const run = new Map((await listVulnerabilityScans(p.id)).map((s) => [s.source, s.runAt]));
    expect(run).toEqual(new Map([["repo:app", t0.toISOString()], ["repo:ok", t0.toISOString()]]));
    forgetRunsForTests();
    // The restarted server takes the day's run from the store, not the try's scan.
    expect(await monitorDue(p, at(23.9))).toBe(false);
    expect(await monitorDue(p, at(24))).toBe(true);
    // Its next try waits an hour after the newest scan.
    expect(await retryDue(p, new Date(Date.now() + 0.5 * H))).toEqual([]);
    expect(await retryDue(p, new Date(Date.now() + H))).toEqual(["repo:app"]);
    await sweepVulnMonitor(at(24), w);
    expect(scans).toEqual(["repo:app", "repo:ok", "repo:app", "repo:app", "repo:ok"]);
  });

  it("is due at once after a restart where no scan holds a run's time, however new its tries (AFK-4049)", async () => {
    const p = await securityProduct();
    // Rows a release before AFK-6466 wrote, one rewritten by a try a minute ago.
    await recordVulnerabilityScan(p.id, "repo:ok", { readings: [] }, new Date(Date.now() - 48 * H).toISOString());
    await recordVulnerabilityScan(p.id, "repo:app", { error: lost }, new Date(Date.now() - 60_000).toISOString());
    forgetRunsForTests();
    expect(await monitorDue(p, new Date())).toBe(true);
    const scans: string[] = [];
    const { w } = world(new Map([[p.id, [{ source: "repo:app", scan: async () => (scans.push("repo:app"), { readings: [] }) }, { source: "repo:ok", scan: async () => (scans.push("repo:ok"), { readings: [] }) }]]]));
    const now = new Date();
    await sweepVulnMonitor(now, w);
    expect(scans).toEqual(["repo:app", "repo:ok"]);
    // The whole run stamps its time, and the next is a day after it.
    forgetRunsForTests();
    expect(await monitorDue(p, new Date(now.getTime() + 23.9 * H))).toBe(false);
    expect(await monitorDue(p, new Date(now.getTime() + 24 * H))).toBe(true);
  });

  it("is left to the day's run where the world no longer lists it, and never retires anything", async () => {
    const p = await securityProduct();
    const { w } = world(new Map([[p.id, [{ source: "cell:a/node:24", scan: async () => ({ error: "registry down" }) }, { source: "repo:app", scan: async () => ({ readings: [] }) }]]]));
    await scanProduct(p, w);
    await rescanFailed(p, ["cell:a/node:24"], new Date(Date.now() + H), world(new Map([[p.id, []]])).w);
    expect((await listVulnerabilityScans(p.id)).map((s) => s.source)).toEqual(["cell:a/node:24", "repo:app"]);
  });

  it("leaves a source whose image is gone to the day's run, which still scans it, and tries a failed one beside it (AFK-14347)", async () => {
    const p = await securityProduct();
    const scans: string[] = [];
    const gone = () => scanResult({ state: "passed", output: `${IMAGE_GONE} MANIFEST_UNKNOWN` });
    const list: ScanSource[] = [
      { source: "repo:app", scan: async () => (scans.push("repo:app"), { error: lost }) },
      { source: "image:old", scan: async () => (scans.push("image:old"), gone()) },
    ];
    const { w } = world(new Map([[p.id, list]]));
    const t0 = new Date();
    const at = (h: number) => new Date(t0.getTime() + h * H);
    await scanProduct(p, w, () => {}, t0);
    expect((await listVulnerabilityScans(p.id)).find((s) => s.source === "image:old")).toMatchObject({ ok: false, error: `${IMAGE_GONE_ERROR}: it answered MANIFEST_UNKNOWN` });
    expect(await retryDue(p, at(1))).toEqual(["repo:app"]);
    for (const h of [1, 3, 7]) await sweepVulnMonitor(at(h), w);
    expect(scans).toEqual(["repo:app", "image:old", "repo:app", "repo:app", "repo:app"]);
    await sweepVulnMonitor(at(24), w);
    expect(scans.slice(5)).toEqual(["repo:app", "image:old"]);
  });

  it("is tried at no hour where every source that didn't scan clean is gone (AFK-14347)", async () => {
    const p = await securityProduct();
    const t0 = Date.now() - 2 * H;
    await recordVulnerabilityScan(p.id, "image:old", scanResult({ state: "passed", output: `${IMAGE_GONE} NAME_UNKNOWN` }), new Date(t0).toISOString());
    await recordVulnerabilityScan(p.id, "repo:ok", { readings: [] }, new Date(t0).toISOString());
    expect(await retryDue(p, new Date(t0 + H))).toEqual([]);
  });

  it("reads an afk/ release gone from the cell's Zot as gone, as prunedRelease words it (AFK-14347)", () => {
    const read = prunedRelease(`zot.example.com/afk/runner:4da86cef8b68@sha256:${"d".repeat(64)}`, scanResult({ state: "passed", output: `${IMAGE_GONE} MANIFEST_UNKNOWN` }));
    expect(isGoneScan(read.error ?? null)).toBe(true);
    expect(isGoneScan(lost)).toBe(false);
    expect(isGoneScan(null)).toBe(false);
  });

  it("is never tried where the role is off", async () => {
    const off = await createProduct(`Vuln off ${Math.random().toString(36).slice(2)}`);
    await recordVulnerabilityScan(off.id, "repo:app", { error: lost }, new Date(Date.now() - 2 * H).toISOString());
    expect(await retryDue(off, new Date())).toEqual([]);
  });
});

describe("a source no run lists any more (AFK-1598)", () => {
  const found = (source: string, advisory = "CVE-2026-0001"): ScanSource => ({ source, scan: async () => ({ readings: [reading({ advisory })] }) });
  const sources = (p: Product, list: ScanSource[]) => world(new Map([[p.id, list]])).w;

  it("is retired once a run whose every listing succeeded leaves it out: its findings resolved, its scan row dropped", async () => {
    const p = await securityProduct();
    await scanProduct(p, sources(p, [found("cell:a/helm:4.3.0"), found("cell:a/helm:4.3.1", "CVE-2026-0002"), found("repo:app")]));
    const logged: string[] = [];
    await scanProduct(p, sources(p, [found("cell:a/helm:4.3.1", "CVE-2026-0002"), found("repo:app")]), (m) => logged.push(m));
    expect((await listVulnerabilityFindings(p.id)).map((f) => f.source).sort()).toEqual(["cell:a/helm:4.3.1", "repo:app"]);
    expect((await listVulnerabilityFindings(p.id, { all: true })).find((f) => f.source === "cell:a/helm:4.3.0")!.resolvedAt).not.toBeNull();
    expect((await listVulnerabilityScans(p.id)).map((s) => s.source)).toEqual(["cell:a/helm:4.3.1", "repo:app"]);
    expect(logged.join("\n")).toContain("retired: cell:a/helm:4.3.0");
    // Run again by some pod: opened anew, as any finding that returns.
    const back = await scanProduct(p, sources(p, [found("cell:a/helm:4.3.0"), found("cell:a/helm:4.3.1", "CVE-2026-0002"), found("repo:app")]));
    expect(back.map((f) => f.source)).toEqual(["cell:a/helm:4.3.0"]);
  });

  it("retires nothing a failed listing would have named, and the rest as ever (AFK-4049)", async () => {
    const p = await securityProduct();
    await scanProduct(p, sources(p, [found("cell:a/helm:4.3.0"), found("cell:c/envoy:1"), found("cluster:b/zot:1"), found("repo:app")]));
    const down: ScanSource = { source: "cluster:b", unlisted: ["cell:c/", "cluster:b/"], scan: async () => ({ error: "could not list the cluster's images: Unauthorized" }) };
    await scanProduct(p, sources(p, [found("repo:app"), down]));
    expect((await listVulnerabilityFindings(p.id)).map((f) => f.source).sort()).toEqual(["cell:c/envoy:1", "cluster:b/zot:1", "repo:app"]);
    expect((await listVulnerabilityFindings(p.id, { all: true })).find((f) => f.source === "cell:a/helm:4.3.0")!.resolvedAt).not.toBeNull();
    expect((await listVulnerabilityScans(p.id)).map((s) => s.source)).toEqual(["cell:c/envoy:1", "cluster:b", "cluster:b/zot:1", "repo:app"]);
    // A run that lists everything again retires the held ones, and the listing's own error row.
    await scanProduct(p, sources(p, [found("repo:app")]));
    expect((await listVulnerabilityScans(p.id)).map((s) => s.source)).toEqual(["repo:app"]);
  });

  it("is never retired by a source whose own scan failed: it is still listed", async () => {
    const p = await securityProduct();
    await scanProduct(p, sources(p, [found("cell:a/node:24")]));
    await scanProduct(p, sources(p, [{ source: "cell:a/node:24", scan: async () => { throw new Error("registry down"); } }]));
    expect((await listVulnerabilityFindings(p.id)).map((f) => f.source)).toEqual(["cell:a/node:24"]);
  });
});

describe("on a hub (AFK-1028)", () => {
  it("scans an image in the cell's Zot by its name there, and refuses anything that isn't one", () => {
    const spec = cellImageSpec("image-scan", "afk/runner:689cdc740d75");
    expect(spec.command).toMatch(/scan\(\) \{ trivy image --image-src remote --quiet .* "\$\{AFK_CELL_ZOT:\?[^}]+\}\/afk\/runner:689cdc740d75" 2> \$e \| sort /);
    // Marked so the agent mounts the client's reader for Trivy (AFK-6259), and the check carries the mark.
    expect(spec.env).toEqual({ AFK_CELL_ZOT_READ: "1" });
    expect(scanCheck(spec).check.env).toEqual({ AFK_CELL_ZOT_READ: "1" });
    expect(() => cellImageSpec("image-scan", "afk/runner:x; rm -rf /")).toThrow(/not an image in a cell's Zot/);
    expect(() => cellImageSpec("image-scan", "ghcr.io/x/y@sha256:abc")).toThrow(/not an image/);
  });

  it("scans the hub at a platform every release builds it for (AFK-12417)", () => {
    expect(releaseImages("c".repeat(40)).find((i) => i.name === "hub")?.platforms).toContain(HUB_SCAN_PLATFORM);
  });

  it("scans the hub's image for linux/arm64, and every other afk image for the pod's (AFK-5642, AFK-12417)", async () => {
    const hub = `afk/hub@sha256:${"c".repeat(64)}`;
    expect(builtForOne(hub)).toBe("linux/arm64");
    expect(cellImageSpec("image-scan", hub).command).toContain("trivy image --image-src remote --platform linux/arm64 --quiet");
    expect(cellImageSpec("image-scan", `release/hub@sha256:${"c".repeat(64)}`).command).toContain("--platform linux/arm64 ");
    for (const ref of ["afk/runner:689cdc740d75", "release/shell@sha256:" + "d".repeat(64), "mirror/docker.io/library/alpine:3", "afk/hubble:1"]) {
      expect(builtForOne(ref)).toBeNull();
      expect(cellImageSpec("image-scan", ref).command).not.toContain("--platform");
    }
    // The hub's platform source, from the chart's values, takes it too.
    const p = await securityProduct();
    const scanned: string[] = [];
    standIn.scan = async (_where, spec) => (scanned.push(spec.command), { sha: null, state: "passed", output: `[afk] findings, gzip+base64:\n${gzipSync("").toString("base64")}\n[afk] end of findings` });
    onTestFinished(() => void (standIn.scan = null));
    const source = hubPlatformSources(p, { AFK_HUB_IMAGES: JSON.stringify({ hub }) }).find((s) => s.source === "platform:hub-image")!;
    expect(await source.scan()).toEqual({ readings: [] });
    expect(scanned[0]).toContain(`--platform linux/arm64 `);
  });

  it("scans the toolchain the release train names by tag and digest by its digest alone (AFK-4214)", async () => {
    const p = await securityProduct();
    const scanned: string[] = [];
    standIn.scan = async (_where, spec) => (scanned.push(spec.command), { sha: null, state: "passed", output: `[afk] findings, gzip+base64:\n${gzipSync("").toString("base64")}\n[afk] end of findings` });
    onTestFinished(() => void (standIn.scan = null));
    const digest = `sha256:${"d".repeat(64)}`;
    const sources = hubPlatformSources(p, {
      AFK_CELL_RUNNER_IMAGE: "afk/runner:689cdc740d75",
      AFK_CELL_TOOLCHAIN: JSON.stringify({ image: `afk/default:689cdc740d75@${digest}`, uid: 1000, gid: 1000, path: "/usr/bin" }),
    });
    expect(await sources.find((s) => s.source === "platform:default-image")!.scan()).toEqual({ readings: [] });
    expect(scanned).toHaveLength(1);
    expect(scanned[0]).toContain(`}/afk/default@${digest}"`);
  });

  it("scans the toolchain builder the hub's values name for its cells, and none where they name none (AFK-4535)", async () => {
    const p = await securityProduct();
    const scanned: string[] = [];
    standIn.scan = async (_where, spec) => (scanned.push(spec.command), { sha: null, state: "passed", output: `[afk] findings, gzip+base64:\n${gzipSync("").toString("base64")}\n[afk] end of findings` });
    onTestFinished(() => void (standIn.scan = null));
    expect(hubPlatformSources(p, {}).some((s) => s.source === "platform:builder-image")).toBe(false);
    const builder = hubPlatformSources(p, { AFK_CELL_BUILDER_IMAGE: "afk/builder:689cdc740d75" }).find((s) => s.source === "platform:builder-image")!;
    expect(await builder.scan()).toEqual({ readings: [] });
    expect(scanned).toHaveLength(1);
    expect(scanned[0]).toContain(`}/afk/builder:689cdc740d75"`);
  });

  it("names an image as a cell's Zot does: afk's own as it is, a public one under its mirror, by digest where it has one (AFK-1196)", () => {
    expect(cellZotPath("afk/hub@sha256:" + "a".repeat(64))).toBe("afk/hub@sha256:" + "a".repeat(64));
    expect(cellZotPath("quay.io/jetstack/cert-manager-controller:v1.21.2")).toBe("mirror/quay.io/jetstack/cert-manager-controller:v1.21.2");
    expect(cellZotPath("ghcr.io/x/y:1.0@sha256:" + "b".repeat(64))).toBe("mirror/ghcr.io/x/y@sha256:" + "b".repeat(64));
    expect(cellZotPath("envoyproxy/envoy:v1")).toBe("mirror/docker.io/envoyproxy/envoy:v1");
    expect(cellZotPath("alpine:3")).toBe("mirror/docker.io/library/alpine:3");
    expect(cellZotPath("registry.k8s.io/agent-sandbox/agent-sandbox-controller:v1.0.13")).toBe("mirror/registry.k8s.io/agent-sandbox/agent-sandbox-controller:v1.0.13");
    expect(() => cellZotPath("registry.example.com/x:1")).toThrow(/doesn't mirror/);
    // Each the bundle pins is one a cell can scan.
    expect(cellZotPath("public.ecr.aws/eks/aws-load-balancer-controller:v3.6.2")).toBe("mirror/public.ecr.aws/eks/aws-load-balancer-controller:v3.6.2");
    // And each of OpenBao's (AFK-14159).
    for (const ref of [...CLUSTER_BASE_IMAGES, ...CLUSTER_BASE_EKS_IMAGES, ...OPENBAO_IMAGES, ...OPENBAO_AZURE_IMAGES, ...OPENBAO_AWS_IMAGES]) expect(() => cellImageSpec("image-scan", cellZotPath(ref))).not.toThrow();
  });

  it("holds the bundle's image list to the versions install.sh pins (AFK-1196)", () => {
    const install = readFileSync(path.join(process.cwd(), "deploy/cluster-base/install.sh"), "utf8");
    const pins = Object.fromEntries([...install.matchAll(/^(?:export )?([A-Z_]+_VERSION)=(\S+)/gm)].map((m) => [m[1], m[2]]));
    // A version moved in install.sh without rerunning deploy/cluster-base/images.sh fails here.
    expect(CLUSTER_BASE_PINS).toEqual(pins);
    // And those it runs on EKS alone (AFK-3005).
    const eks = Object.fromEntries([...install.matchAll(/^([A-Z_]+_CHART)=(\S+)/gm)].map((m) => [m[1], m[2]]));
    expect(Object.keys(eks)).toEqual(["AWS_LB_CONTROLLER_CHART", "CLUSTER_AUTOSCALER_CHART"]);
    expect(CLUSTER_BASE_EKS_PINS).toEqual(eks);
  });

  it("scans what the bundle runs on EKS alone only where the hub's cloud is aws (AFK-3005)", async () => {
    const p = await securityProduct();
    const eks = CLUSTER_BASE_EKS_IMAGES.map((ref) => `platform:${ref}`);
    // Each by digest beside its tag (AFK-14146).
    expect(eks).toEqual([expect.stringMatching(/^platform:public\.ecr\.aws\/eks\/aws-load-balancer-controller:v3\.6\.2@sha256:[0-9a-f]{64}$/), expect.stringMatching(/^platform:registry\.k8s\.io\/autoscaling\/cluster-autoscaler:v1\.35\.0@sha256:[0-9a-f]{64}$/)]);
    const aws = hubPlatformSources(p, { AFK_HUB_CLOUD: "aws" }).map((s) => s.source);
    expect(aws).toEqual(expect.arrayContaining([...eks, ...CLUSTER_BASE_IMAGES.map((ref) => `platform:${ref}`)]));
    // OpenBao's server and jobs' image on both, and the seal's plugin for the hub's own cloud (AFK-14159).
    const openbao = (refs: string[]) => refs.map((ref) => `platform:${ref}`);
    expect(aws).toEqual(expect.arrayContaining([...openbao(OPENBAO_IMAGES), ...openbao(OPENBAO_AWS_IMAGES)]));
    for (const source of openbao(OPENBAO_AZURE_IMAGES)) expect(aws).not.toContain(source);
    for (const env of [{ AFK_HUB_CLOUD: "azure" }, {}]) {
      const azure = hubPlatformSources(p, env).map((s) => s.source);
      for (const source of [...eks, ...openbao(OPENBAO_AWS_IMAGES)]) expect(azure).not.toContain(source);
      expect(azure).toEqual(expect.arrayContaining([...openbao(OPENBAO_IMAGES), ...openbao(OPENBAO_AZURE_IMAGES)]));
    }
  });

  it("names afk's runner and toolchain from the hub's values, reads Kubernetes from the API, and scans what the hub chart and the bundle pin", async () => {
    const p = await securityProduct();
    const asked: string[] = [];
    setKubeForTests({
      get: async (path) => (asked.push(path), { gitVersion: "v1.33.2" }),
      create: async () => ({}),
      remove: async () => {},
    });
    onTestFinished(() => setKubeForTests(null));
    const hub = "afk/hub@sha256:" + "c".repeat(64);
    const sources = hubPlatformSources(p, {
      AFK_CELL_RUNNER_IMAGE: "afk/runner:689cdc740d75",
      AFK_CELL_TOOLCHAIN: JSON.stringify({ image: "afk/default:689cdc740d75", uid: 1000, gid: 1000, path: "/usr/bin" }),
      AFK_HUB_IMAGES: JSON.stringify({ hub, zot: "ghcr.io/project-zot/zot-minimal:v2.1.22" }),
    });
    expect(sources.map((s) => s.source)).toEqual(
      expect.arrayContaining([
        "platform:runner-image",
        "platform:default-image",
        "platform:kubernetes",
        "platform:hub-image",
        "platform:ghcr.io/project-zot/zot-minimal:v2.1.22",
        ...CLUSTER_BASE_IMAGES.map((ref) => `platform:${ref}`),
      ]),
    );
    // A hub reads the images its values and the bundle pin, so the gap is gone.
    expect(sources.map((s) => s.source)).not.toContain("platform:cluster-images");
    // An image on a registry no cell mirrors is that source's error, naming why.
    const stray = hubPlatformSources(p, { AFK_HUB_IMAGES: JSON.stringify({ door: "registry.example.com/x:1" }) }).find((s) => s.source === "platform:registry.example.com/x:1")!;
    expect(await stray.scan()).toMatchObject({ error: expect.stringContaining("doesn't mirror") });
    const k8s = sources.find((s) => s.source === "platform:kubernetes")!;
    const osv: { name: string; version: string }[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
      const q = JSON.parse(init.body) as { package: { name: string }; version: string };
      osv.push({ name: q.package.name, version: q.version });
      return new Response(JSON.stringify({ vulns: [] }));
    });
    onTestFinished(() => void vi.unstubAllGlobals());
    expect(await k8s.scan()).toEqual({ readings: [] });
    expect(asked).toEqual(["/version"]);
    expect(osv).toEqual([{ name: "k8s.io/kubernetes", version: "1.33.2" }]);
    // A hub that names no runner or toolchain has none to scan.
    expect(hubPlatformSources(p, {}).map((s) => s.source)).not.toContain("platform:runner-image");
  });
});

describe("each cell's cluster (AFK-1329)", () => {
  const target = (name: string, script: string, context: string): DeliveryTarget => ({
    id: name,
    productId: "p",
    name,
    spec: { kind: "helm", repo: "afk-deploy", script, context, credential: null, health: null, source: { repo: "afk", pin: "afk.commit" } },
    createdAt: "",
    updatedAt: "",
  });
  const targets = [
    target("ovh-cell-fence", "deploy/cell/install.sh ovh", "afk-ovh-cell"),
    target("devsquad-cell-fence", "deploy/cell/install.sh devsquad", "afk-devsquad"),
    target("hub", "deploy/hub/install.sh hub", "afk-devsquad"),
  ];

  it("reads the clusters cell fence targets deliver to, once each", () => {
    expect(cellClusters(targets)).toEqual([
      { context: "afk-ovh-cell", credential: null, cells: ["ovh"] },
      { context: "afk-devsquad", credential: null, cells: ["devsquad"] },
    ]);
  });

  it("reads an EKS cell's cluster as its fence target reaches it, apart from another reach on the same context (AFK-2146)", async () => {
    const eks = { cluster: "afk-example-cell", region: "eu-west-2", roleArn: "arn:aws:iam::111111111111:role/afk/x/x-access-deliverer" };
    const onEks = { ...target("example-cell-fence", "deploy/cell/install.sh example", "afk-example-cell"), spec: { ...target("x", "deploy/cell/install.sh example", "afk-example-cell").spec, credential: "openbao:delivery/k", eks } } as DeliveryTarget;
    const plain = target("other-cell-fence", "deploy/cell/install.sh other", "afk-example-cell");
    expect(cellClusters([onEks, plain])).toEqual([
      { context: "afk-example-cell", credential: "openbao:delivery/k", eks, target: "example-cell-fence", cells: ["example"] },
      { context: "afk-example-cell", credential: null, cells: ["other"] },
    ]);
  });

  it("scans an image inside its cell from the cell's Zot, a mirror of its registry, or the registry itself", () => {
    const digest = `sha256:${"a".repeat(64)}`;
    expect(inCellImageSpec(`zot.cell.example.com/afk/runner:27ca488@${digest}`).command).toContain(`\${AFK_CELL_ZOT:?`);
    expect(inCellImageSpec(`zot.cell.example.com/afk/runner:27ca488@${digest}`).command).toContain(`}/afk/runner@${digest}"`);
    expect(inCellImageSpec("zot.cell.example.com/mirror/docker.io/library/node:24").command).toContain("}/mirror/docker.io/library/node:24\"");
    expect(inCellImageSpec("docker.io/traefik:v3.7.14").command).toContain("}/mirror/docker.io/library/traefik:v3.7.14\"");
    const ovh = inCellImageSpec("mks.kubernatine.ovh/calico/node:v3.30");
    expect(ovh.command).toContain("--image-src remote");
    expect(ovh.command).toContain(" mks.kubernatine.ovh/calico/node:v3.30");
    expect(ovh.command).not.toContain("AFK_CELL_ZOT");
    expect(() => inCellImageSpec("evil.example.com/x:1;rm -rf /")).toThrow(/not an image/);
  });

  describe("on a hub (AFK-1453)", () => {
    const aksTargets = [
      ...targets,
      target("fixture-cell-fence", "deploy/cell/install.sh cells/fixture", "afk-devsquad"),
    ];
    const listing = (cell: string) => ({
      cell,
      namespaces: { afk: null, "devsquad-personal-checks": "devsquad", "fixture-acme": "fixture", "afk-cell-ovh": "ovh" },
      images: { afk: ["zot.hub.example.com/afk/hub:1"], "devsquad-personal-checks": ["node:24"], "fixture-acme": ["zot.fixture.example.com/products/web@sha256:" + "b".repeat(64)] },
    });

    it("lists each cell's own images through its agent and scans each in that cell, under a client it serves, and nothing of the cluster that's no cell's (AFK-1530)", async () => {
      vi.stubEnv("AFK_HUB", "1");
      onTestFinished(() => void vi.unstubAllEnvs());
      const p = { ...(await securityProduct()), clientId: "dev-squad" };
      const asked: string[] = [];
      const scans: { cellId: string; clientId: string; command: string }[] = [];
      const hub: HubCells = {
        cells: async () => [{ id: "c-ovh", name: "Globex's cell" }, { id: "c-ds", name: "Dev Squad's cell" }, { id: "c-fx", name: "Fixture's cell" }],
        clients: async () => [{ id: "globex", cellId: "c-ovh" }, { id: "acme", cellId: "c-fx" }, { id: "dev-squad", cellId: "c-ds" }],
        images: async (cellId) => {
          asked.push(cellId);
          if (cellId === "c-ovh") throw new Error("no such task: images");
          return listing(cellId === "c-ds" ? "devsquad" : "fixture");
        },
        scan: async (_p, spec, where) => {
          scans.push({ ...where, command: spec.command });
          return { sha: null, state: "passed", output: `[afk] findings, gzip+base64:\n${gzipSync("").toString("base64")}\n[afk] end of findings` };
        },
      };
      const sources = await cellSources(p, aksTargets, hub);
      expect(asked.sort()).toEqual(["c-ds", "c-fx", "c-ovh"]);
      // Each agent's answer counts only for the namespaces its own cell's
      // label names: the hub's `afk`, and the other cell's, are dropped.
      expect(sources.map((s) => s.source)).toEqual([
        "cluster:afk-ovh-cell",
        "cell:devsquad/node:24",
        `cell:fixture/zot.fixture.example.com/products/web@sha256:${"b".repeat(64)}`,
      ]);
      expect(await sources[0].scan()).toMatchObject({ error: expect.stringContaining("older than afk-cell 0.1.55") });
      for (const s of sources.slice(1)) expect(await s.scan()).toEqual({ readings: [] });
      expect(scans.map((s) => [s.cellId, s.clientId])).toEqual([["c-ds", "dev-squad"], ["c-fx", "acme"]]);
      expect(scans[1].command).toContain(`}/products/web@sha256:${"b".repeat(64)}"`);
    });

    it("scans a product's image in a cell's Zot under that product's own client, whose reader alone reads it (AFK-6259)", async () => {
      vi.stubEnv("AFK_HUB", "1");
      onTestFinished(() => void vi.unstubAllEnvs());
      const p = { ...(await securityProduct()), clientId: "dev-squad" };
      const scans: { cellId: string; clientId: string }[] = [];
      const hub: HubCells = {
        cells: async () => [{ id: "c-fx", name: "Fixture's cell" }],
        clients: async () => [{ id: "dev-squad", cellId: "c-fx" }, { id: "acme", cellId: "c-fx" }],
        products: async () => [{ slug: "web", clientId: "acme" }],
        images: async () => listing("fixture"),
        scan: async (_p, _spec, where) => {
          scans.push(where);
          return { sha: null, state: "passed", output: `[afk] findings, gzip+base64:\n${gzipSync("").toString("base64")}\n[afk] end of findings` };
        },
      };
      const sources = await cellSources(p, aksTargets.filter((t) => t.spec.kind === "helm" && t.spec.context === "afk-devsquad"), hub);
      for (const s of sources.filter((x) => x.source.startsWith("cell:"))) await s.scan();
      expect(scans).toEqual([{ cellId: "c-fx", clientId: "acme" }]);
    });

    it("says an afk/ release a pod runs is gone from the cell's Zot where the scan finds no manifest for it (AFK-7088)", async () => {
      vi.stubEnv("AFK_HUB", "1");
      onTestFinished(() => void vi.unstubAllEnvs());
      const p = { ...(await securityProduct()), clientId: "dev-squad" };
      const runner = `zot.devsquad.example.com/afk/runner:4da86cef8b68@sha256:${"d".repeat(64)}`;
      const hub: HubCells = {
        cells: async () => [{ id: "c-ds", name: "Dev Squad's cell" }],
        clients: async () => [{ id: "dev-squad", cellId: "c-ds" }],
        images: async () => ({ cell: "devsquad", namespaces: { "devsquad-sessions": "devsquad" }, images: { "devsquad-sessions": [runner, "node:24"] } }),
        scan: async () => ({ sha: null, state: "failed", output: `[afk] findings, gzip+base64:\nGET https://zot.devsquad.example.com/v2/afk/runner/manifests/sha256:${"d".repeat(64)}: MANIFEST_UNKNOWN: manifest unknown` }),
      };
      const sources = await cellSources(p, aksTargets.filter((t) => t.spec.kind === "helm" && t.spec.context === "afk-devsquad" && t.spec.script.endsWith("devsquad")), hub);
      const [mirror, gone] = await Promise.all(sources.map(async (s) => await s.scan()));
      expect(sources.map((s) => s.source)).toEqual(["cell:devsquad/node:24", `cell:devsquad/${runner}`]);
      expect(gone.error).toMatch(/^afk\/runner:4da86cef8b68 is gone from the cell's Zot, [\s\S]* runs it from its node's image cache, which no scan reads\. the scan failed: [\s\S]*MANIFEST_UNKNOWN/);
      // Only an afk/ release: a mirror's missing manifest is the scan's own error.
      expect(mirror.error).toMatch(/^the scan failed/);
    });

    it("names a cell a cluster's targets deliver to whose agent didn't answer", async () => {
      vi.stubEnv("AFK_HUB", "1");
      onTestFinished(() => void vi.unstubAllEnvs());
      const p = await securityProduct();
      const hub: HubCells = {
        cells: async () => [{ id: "c-ds", name: "Dev Squad's cell" }],
        clients: async () => [{ id: "dev-squad", cellId: "c-ds" }],
        images: async () => listing("devsquad"),
        scan: async () => { throw new Error("not reached"); },
      };
      const sources = await cellSources(p, aksTargets.filter((t) => t.spec.kind === "helm" && t.spec.context === "afk-devsquad"), hub);
      expect(sources.map((s) => s.source)).toEqual(["cluster:afk-devsquad", "cell:devsquad/node:24"]);
      expect(await sources[0].scan()).toMatchObject({ error: expect.stringContaining("no agent of fixture on afk-devsquad") });
      expect(sources.map((s) => s.unlisted)).toEqual([["cell:fixture/", "cluster:afk-devsquad/"], undefined]);
    });

    it("says so where no cell delivered to a cluster has joined, and where a cell serves no client", async () => {
      vi.stubEnv("AFK_HUB", "1");
      onTestFinished(() => void vi.unstubAllEnvs());
      const p = await securityProduct();
      const hub: HubCells = {
        cells: async () => [{ id: "c-ds", name: "Dev Squad's cell" }],
        clients: async () => [],
        images: async () => listing("devsquad"),
        scan: async () => { throw new Error("not reached"); },
      };
      const sources = await cellSources(p, targets, hub);
      expect(sources[0]).toMatchObject({ source: "cluster:afk-ovh-cell" });
      expect(await sources[0].scan()).toMatchObject({ error: expect.stringContaining("none has joined this hub") });
      expect(await sources[1].scan()).toMatchObject({ error: expect.stringContaining("serves no client") });
    });
  });
});

describe("main's images, where no target has delivered an image (AFK-10394)", () => {
  const DIGEST = (c: string) => `sha256:${c.repeat(64)}`;
  const ENVIRONMENT = "images:\n  web: { dockerfile: Dockerfile }\n  worker: { dockerfile: worker/Dockerfile }\nmanifests: deploy/\nfollows_main: false\n";
  const HEAD = "c".repeat(40);

  /** A product with the role on whose repo declares `environment`, as the shared checkout of main holds it. */
  async function declaring(environment: string | null): Promise<Product> {
    const p = await securityProduct();
    const repo = await createProductRepo(p.id, "app");
    if (environment !== null) {
      mkdirSync(path.join(repo.localPath, ".afk"), { recursive: true });
      writeFileSync(path.join(repo.localPath, ".afk/environment.yaml"), environment);
    }
    // A repo reads as cloned once it is a checkout.
    spawnSync("git", ["init", "-q", "-b", "main"], { cwd: repo.localPath });
    return (await getProduct(p.id))!;
  }

  /**
   * Builds scripted as the cell runs them: each build waits until the test
   * settles it, and then pushes each image's tag into a Zot the scans read
   * by tag, as `envBuild` pushes `products/<slug>/env-<image>:<sha>`.
   */
  function builds(opts: { head?: () => string; release?: ReleaseBuild | null } = {}) {
    const zot = new Set<string>();
    const asked: { product: string; sha: string; images: string[]; settle: (why?: string) => void }[] = [];
    const scanned: string[] = [];
    const b: MainBuilds = {
      head: async () => (opts.head ?? (() => HEAD))(),
      build: (product, _repo, images, sha) =>
        new Promise((resolve, reject) => {
          asked.push({
            product: product.id,
            sha,
            images,
            settle: (why) => {
              if (why) return reject(new Error(why));
              for (const n of images) zot.add(`products/${product.slug}/env-${n}:${sha}`);
              resolve({});
            },
          });
        }),
      release: async () => opts.release ?? null,
      scan: async (_product, ref) => {
        scanned.push(ref);
        // An image the Zot doesn't hold as the scan reads it, passed and saying so (AFK-14343).
        if (!zot.has(ref) && !ref.includes("@")) return scanResult({ state: "passed", output: `${IMAGE_GONE} MANIFEST_UNKNOWN` });
        return { readings: [reading({ advisory: "CVE-2026-18963", severity: "CRITICAL", package: "org.keycloak:keycloak-services", target: ref })] };
      },
    };
    /** Every ask settled, and what follows each settling run, until the monitor holds none of them. */
    const settle = async (why?: string) => {
      const settled = asked.splice(0);
      for (const a of settled) a.settle(why);
      await vi.waitFor(() => expect(settled.some((a) => mainAsksForTests().has(a.product))).toBe(false));
    };
    return { b, asked, scanned, zot, settle };
  }

  const onHub = () => {
    vi.stubEnv("AFK_HUB", "1");
    onTestFinished(() => void vi.unstubAllEnvs());
  };

  const RUN = new Date("2026-11-26T01:00:00Z");
  const TRY = new Date(RUN.getTime() + VULN_RETRY_AFTER_MS[0]);
  const rows = async (id: string) => (await listVulnerabilityScans(id)).map((s) => [s.source, s.ok, s.error]).sort();

  it("asks once for main's build, records each source as waiting at once, and a try scans each image by its tag", async () => {
    onHub();
    const p = await declaring(ENVIRONMENT);
    const { b, asked, scanned, settle } = builds();
    const { w, woken } = world(new Map());
    w.sources = async (product) => mainBuildSources(product, [], b);
    await scanProduct(p, w, () => {}, RUN);
    // One ask serves the run's every source, fenced as copies build: a `do-` environment.
    expect(asked.map((a) => [a.sha, a.images])).toEqual([[HEAD, ["web", "worker"]]]);
    expect(MAIN_SCAN_ENV).toMatch(/^do-/);
    expect(await rows(p.id)).toEqual([
      ["main-build:web", false, mainBuildError(MAIN_BUILD_PENDING, HEAD)],
      ["main-build:worker", false, mainBuildError(MAIN_BUILD_PENDING, HEAD)],
    ]);
    // A try while the build still waits asks nothing more, and scans nothing: an image missing from the Zot is waited on, never gone (AFK-14347).
    expect(await retryDue(p, TRY)).toEqual(["main-build:web", "main-build:worker"]);
    scanned.length = 0;
    await rescanFailed(p, await retryDue(p, TRY), TRY, w);
    expect(asked).toHaveLength(1);
    expect(scanned).toEqual([]);
    await settle();
    const later = new Date(TRY.getTime() + VULN_RETRY_AFTER_MS[1]);
    await rescanFailed(p, await retryDue(p, later), later, w);
    expect(scanned.sort()).toEqual([`products/${p.slug}/env-web:${HEAD}`, `products/${p.slug}/env-worker:${HEAD}`]);
    expect((await rows(p.id)).every(([, ok]) => ok)).toBe(true);
    const open = (await listVulnerabilityFindings(p.id)).filter((f) => f.resolvedAt === null);
    expect(open.map((f) => [f.source, f.severity]).sort()).toEqual([
      ["main-build:web", "CRITICAL"],
      ["main-build:worker", "CRITICAL"],
    ]);
    expect(await wakeAboutFindings(p, w)).toBe(true);
    expect(woken).toEqual([p.id]);
  });

  it("holds no tick while a build waits in the line: a later product's scan and its security lead's wake still run (AFK-10513)", async () => {
    onHub();
    const waiting = await declaring(ENVIRONMENT);
    const later = await securityProduct();
    const { b, asked } = builds();
    const { w, woken } = world(new Map([[later.id, [{ source: "repo:app", scan: async () => ({ readings: [reading()] }) }]]]));
    const listed = w.sources;
    w.sources = async (product) => (product.id === waiting.id ? mainBuildSources(product, [], b) : await listed(product));
    // The build never settles while the tick runs: the tick ends all the same.
    await sweepVulnMonitor(RUN, w);
    expect(asked).toHaveLength(1);
    expect(await rows(waiting.id)).toEqual([
      ["main-build:web", false, mainBuildError(MAIN_BUILD_PENDING, HEAD)],
      ["main-build:worker", false, mainBuildError(MAIN_BUILD_PENDING, HEAD)],
    ]);
    expect(await rows(later.id)).toEqual([["repo:app", true, null]]);
    expect(woken).toContain(later.id);
  });

  it("asks again at a try after a failed build, and holds no ask once it settles", async () => {
    onHub();
    const p = await declaring(ENVIRONMENT);
    const { b, asked, settle } = builds();
    const { w } = world(new Map());
    w.sources = async (product) => mainBuildSources(product, [], b);
    await scanProduct(p, w, () => {}, RUN);
    await settle("the gateway refused maven.example.com");
    // The rows say why the build failed until the try asks again.
    const failed = mainBuildError("main's images didn't build: the gateway refused maven.example.com", HEAD);
    expect(await rows(p.id)).toEqual([
      ["main-build:web", false, failed],
      ["main-build:worker", false, failed],
    ]);
    await rescanFailed(p, await retryDue(p, TRY), TRY, w);
    expect(asked).toHaveLength(1);
    expect(await rows(p.id)).toEqual([
      ["main-build:web", false, mainBuildError(MAIN_BUILD_PENDING, HEAD)],
      ["main-build:worker", false, mainBuildError(MAIN_BUILD_PENDING, HEAD)],
    ]);
  });

  it("has each try read the run's commit, never a head that moved since", async () => {
    onHub();
    const p = await declaring(ENVIRONMENT);
    let head = HEAD;
    const { b, asked, scanned, settle } = builds({ head: () => head });
    const { w } = world(new Map());
    w.sources = async (product) => mainBuildSources(product, [], b);
    await scanProduct(p, w, () => {}, RUN);
    await settle();
    head = "d".repeat(40);
    scanned.length = 0;
    await rescanFailed(p, await retryDue(p, TRY), TRY, w);
    expect(scanned.sort()).toEqual([`products/${p.slug}/env-web:${HEAD}`, `products/${p.slug}/env-worker:${HEAD}`]);
    expect(asked).toEqual([]);
    // The day's next run reads main's head as it is then.
    forgetRunsForTests();
    await scanProduct(p, w, () => {}, new Date(RUN.getTime() + VULN_SCAN_EVERY_MS));
    expect(asked.map((a) => a.sha)).toEqual([head]);
  });

  it("has a try after a restart read the run's commit from its rows, though the head moved", async () => {
    onHub();
    const p = await declaring(ENVIRONMENT);
    let head = HEAD;
    const { b, asked, scanned } = builds({ head: () => head });
    const { w } = world(new Map());
    w.sources = async (product) => mainBuildSources(product, [], b);
    await scanProduct(p, w, () => {}, RUN);
    expect(asked.map((a) => a.sha)).toEqual([HEAD]);
    // The hub restarts while the ask still waits in the line, and main moves on.
    forgetRunsForTests();
    mainAsksForTests().delete(p.id);
    head = "d".repeat(40);
    scanned.length = 0;
    // A restart's tries wait from the store's newest scan, written at the clock's time.
    const at = new Date(Date.now() + VULN_RETRY_AFTER_MS[0]);
    await rescanFailed(p, await retryDue(p, at), at, w);
    // The first source finds the run's build unpushed and asks again; the second waits on that ask.
    expect(scanned).toEqual([`products/${p.slug}/env-web:${HEAD}`]);
    expect(await rows(p.id)).toEqual([
      ["main-build:web", false, mainBuildError(MAIN_BUILD_PENDING, HEAD)],
      ["main-build:worker", false, mainBuildError(MAIN_BUILD_PENDING, HEAD)],
    ]);
    // The one build more a restart costs: the orphaned ask's commit, asked again, never the new head's.
    expect(asked.map((a) => a.sha)).toEqual([HEAD, HEAD]);
  });

  it("keeps the run's commit on a row whose scan failed otherwise, and names none where it read the head nowhere", () => {
    expect(storedMainAt([{ source: "main-build:web", error: mainBuildError("the scan error: context deadline exceeded", HEAD) }])).toBe(HEAD);
    expect(storedMainAt([{ source: "repo:app", error: mainBuildError("x", HEAD) }, { source: "main-build:web", error: "main's head couldn't be read: gone" }])).toBeUndefined();
  });

  it("finds a build already pushed by its tag, so a restart asks the line for nothing", async () => {
    onHub();
    const p = await declaring(ENVIRONMENT);
    const { b, asked, zot } = builds();
    for (const n of ["web", "worker"]) zot.add(`products/${p.slug}/env-${n}:${HEAD}`);
    forgetRunsForTests();
    const { w } = world(new Map());
    w.sources = async (product) => mainBuildSources(product, [], b);
    await scanProduct(p, w, () => {}, RUN);
    expect(asked).toEqual([]);
    expect((await rows(p.id)).every(([, ok]) => ok)).toBe(true);
  });

  it("scans afk's main from the release train's images, building nothing (AFK-10513)", async () => {
    onHub();
    const declared = await declaring(ENVIRONMENT.replace("web", "hub").replace("worker", "runner").replace("worker/", "runner/"));
    const afk: Product = { ...declared, slug: "afk", repos: declared.repos.map((r) => ({ ...r, name: "afk" })) };
    const image = (name: string, c: string) => ({ repository: `zot.cell.example.com/release/${name}`, digest: DIGEST(c), tag: HEAD.slice(0, 12) });
    const release = { sha: HEAD, state: "built", images: { hub: image("hub", "a"), runner: image("runner", "b") } } as unknown as ReleaseBuild;
    const { b, asked, scanned } = builds({ release });
    const sources = await mainBuildSources(afk, [], b);
    expect(sources.map((s) => s.source)).toEqual(["main-release:hub", "main-release:runner"]);
    for (const s of sources) expect(await s.scan()).toMatchObject({ readings: [{ severity: "CRITICAL" }] });
    expect(scanned).toEqual([`release/hub@${DIGEST("a")}`, `release/runner@${DIGEST("b")}`]);
    expect(asked).toEqual([]);
    const none = builds({ release: null });
    expect(await (await mainBuildSources(afk, [], none.b))[0].scan()).toEqual({ error: "no release of afk has built in the cell serving it" });
  });

  it("builds nothing where a delivered image stands for main, no images are declared, or off a hub", async () => {
    const p = await declaring(ENVIRONMENT);
    const { b, asked } = builds();
    expect(await mainBuildSources(p, [], b)).toEqual([]);
    onHub();
    const delivered: ScanSource = { source: "image:stg/web", scan: async () => ({ readings: [] }) };
    expect(await mainBuildSources(p, [delivered], b)).toEqual([]);
    expect(await mainBuildSources(await declaring(null), [], b)).toEqual([]);
    expect(await mainBuildSources(await declaring("manifests: deploy/\n"), [], b)).toEqual([]);
    expect(asked).toEqual([]);
  });

  it("tells a scan that found no such image in the Zot from one that failed otherwise", () => {
    expect(notInZot("the scan failed: … MANIFEST_UNKNOWN: manifest unknown")).toBe(true);
    expect(notInZot("the scan failed: … NAME_UNKNOWN: repository name not known to registry")).toBe(true);
    expect(notInZot("the scan failed: context deadline exceeded")).toBe(false);
  });

  it("scans an unmanaged product's mirror only once it holds a fetch (AFK-14252)", async () => {
    const p = await createProduct(`Mirrored ${Date.now()}`, { managed: false });
    await createProductRepo(p.id, "api", { autoPush: false });
    const repos = async () => (await productSources((await getProduct(p.id))!)).map((s) => s.source).filter((s) => s.startsWith("repo:"));
    expect(await repos()).toEqual([]);
    const bare = bareRepoPath(p.slug, "api");
    mkdirSync(bare, { recursive: true });
    writeFileSync(path.join(bare, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(path.join(path.dirname(bare), "api.mirror.json"), JSON.stringify({ upstream: "acme/api", fetchedAt: new Date().toISOString(), triedAt: new Date().toISOString(), bytes: 1, over: false, error: null }));
    expect((await repos()).length).toBe(1);
  });

  it("keeps a target's delivered images, and builds main only for a product whose targets delivered none", async () => {
    onHub();
    const p = await declaring(ENVIRONMENT);
    const listed = async () => (await productSources((await getProduct(p.id))!)).map((s) => s.source).filter((s) => !s.startsWith("repo:"));
    expect(await listed()).toEqual(["main-build:web", "main-build:worker"]);
    // A target that has delivered nothing, or nothing that is an image, leaves main's build standing.
    await putDeliveryTarget(p.id, "infra", { kind: "terraform", repo: "app", dir: "terraform", workspace: null, credential: null } as never);
    const tf = await recordEvaluation({ productId: p.id, target: "infra", version: "c".repeat(40), changes: [], changeText: "~ a change", pins: { "app.commit": "c".repeat(40) }, sessionId: null, job: "ops_manager" });
    await updateDelivery(tf.id, { state: "delivered", finishedAt: new Date().toISOString() });
    expect(await listed()).toEqual(["main-build:web", "main-build:worker"]);
    await putDeliveryTarget(p.id, "stg", { kind: "helm", repo: "app", script: "deploy.sh stg", context: "stg", credential: null, health: null } as never);
    const stg = await recordEvaluation({ productId: p.id, target: "stg", version: "c".repeat(40), changes: [], changeText: "~ a change", pins: { "image.web": `zot.cell.example.com/products/x/env-web@${DIGEST("a")}` }, sessionId: null, job: "ops_manager" });
    await updateDelivery(stg.id, { state: "delivered", finishedAt: new Date().toISOString() });
    expect(await listed()).toEqual(["image:stg/web"]);
  });
});

describe("the CLI's version", () => {
  function sdkAt(dir: string): void {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-agent-sdk", claudeCodeVersion: "2.1.296" }));
  }

  it("is read from a checkout's node_modules, and from a release's .next/node_modules by its hashed name", () => {
    const root = mkdtempSync(path.join(tmpdir(), "afk-cli-version-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const checkout = path.join(root, "checkout");
    sdkAt(path.join(checkout, "node_modules/@anthropic-ai/claude-agent-sdk"));
    expect(bundledCliVersion(checkout)).toEqual({ version: "2.1.296" });
    // A release, as the real board's: the SDK sits in the pnpm store, reached
    // only through Next's alias for an external package (AFK-1027).
    const release = path.join(root, "release");
    const stored = path.join(release, "node_modules/.pnpm/sdk/node_modules/@anthropic-ai/claude-agent-sdk");
    sdkAt(stored);
    mkdirSync(path.join(release, ".next/node_modules/@anthropic-ai"), { recursive: true });
    symlinkSync(stored, path.join(release, ".next/node_modules/@anthropic-ai/claude-agent-sdk-64f102fc94c5e6e7"));
    expect(bundledCliVersion(release)).toEqual({ version: "2.1.296" });
  });

  it("names its error where neither has it, so the scan says so rather than going missing", () => {
    const root = mkdtempSync(path.join(tmpdir(), "afk-cli-version-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    expect(bundledCliVersion(root)).toEqual({ error: expect.stringContaining("could not read the CLI's version") });
  });
});

describe("a CRITICAL nobody triages", () => {
  it("reaches the Inbox from the platform after four hours, and leaves once triaged", async () => {
    const p = await securityProduct();
    const [crit] = await recordVulnerabilityScan(p.id, "repo:app", { readings: [reading({ severity: "CRITICAL" })] }, new Date(Date.now() - VULN_CRITICAL_FALLBACK_MS - 60_000).toISOString());
    await recordVulnerabilityScan(p.id, "repo:other", { readings: [reading({ severity: "CRITICAL" })] });
    const names = new Map([[p.id, p.name]]);
    const items = await vulnAlerts(names);
    expect(items.map((i) => i.key)).toEqual([`alert:vuln-${crit.id}`]);
    expect(items[0]).toMatchObject({ kind: "alert", product: { id: p.id, name: p.name }, subject: "Critical vulnerability in left-pad" });
    await triageVulnerability(crit.id, "raised", "asked the user");
    expect(await vulnAlerts(names)).toEqual([]);
  });
});

describe("the security lead's tools", () => {
  it("are served to its own session, with the role on, and triage only this product's findings", async () => {
    const p = await securityProduct();
    const lead = await createSession("product", p.id, "Security", "security_lead");
    const explorer = await createSession("product", p.id, "Explorer");
    const names = (tools: { name: string }[]) => tools.map((t) => t.name);
    expect(names(await productTools(p.id, explorer.id))).not.toContain("read_vulnerabilities");
    const tools = await productTools(p.id, lead.id);
    expect(names(tools)).toEqual(expect.arrayContaining(["read_vulnerabilities", "triage_vulnerability", "record_security_pass"]));
    const [f] = await recordVulnerabilityScan(p.id, "repo:app", { readings: [reading()] });
    const read = JSON.parse(await (tools.find((t) => t.name === "read_vulnerabilities") as TextTool).run({} as never));
    expect(read.findings.map((x: { id: number }) => x.id)).toEqual([f.id]);
    expect(read.scans).toHaveLength(1);
    expect(read.scans[0].covers).toMatch(/dev dependencies included/);
    const triage = tools.find((t) => t.name === "triage_vulnerability") as TextTool;
    const out = JSON.parse(await triage.run({ id: f.id, triage: "filed", note: "AFK-1" } as never));
    expect(out).toMatchObject({ triage: "filed", triageNote: "AFK-1" });
    const other = await securityProduct();
    const [g] = await recordVulnerabilityScan(other.id, "repo:app", { readings: [reading()] });
    await expect((async () => await triage.run({ id: g.id, triage: "dismissed", note: "x" } as never))()).rejects.toThrow(/no finding/);
  });
});
