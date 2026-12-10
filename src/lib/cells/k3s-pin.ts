import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { CHILD_OUTPUT_BYTES } from "../child-output";
import type { Product } from "../domain/products";
import { bareRepoPath } from "../git-remote";
import { releaseTarget } from "../release-target";
import { getDeliveryTarget } from "../store/bound/deliveries";

const exec = promisify(execFile);

/**
 * The k3s an installation pins for its node's upgrade image (AFK-13696):
 * `<release target dir>/k3s.env` at the main of the repo the release
 * target delivers from (afk-deploy), naming k3s's version and the sha256 of
 * its binary for each platform the image is built for. The release train
 * builds the image from it beside afk's own (`releaseImages`), and builds
 * none where main pins nothing.
 *
 *   K3S_VERSION=v1.37.3+k3s1
 *   K3S_SHA256_AMD64=<64 hex>
 *   K3S_SHA256_ARM64=<64 hex>
 */
export interface K3sPin {
  version: string;
  sha256: { amd64?: string; arm64?: string };
}

/** The pin as read at a landed commit: where, at which commit, and the pin or why it can't be built from. */
export type K3sPinRead = { file: string; commit: string } & ({ pin: K3sPin } | { why: string });

const VERSION = /^v1\.[0-9]+\.[0-9]+\+k3s[0-9]+$/;
const SHA = /^[0-9a-f]{64}$/;
const ARCHES = [
  ["amd64", "K3S_SHA256_AMD64"],
  ["arm64", "K3S_SHA256_ARM64"],
] as const;

type Parsed<T> = T | { why: string };
const failed = <T extends object>(r: Parsed<T>): r is { why: string } => "why" in r;

/** A k3s.env's NAME=value lines, comments and blank lines aside, a value's quotes taken off. */
function envVars(text: string): Parsed<{ vars: Record<string, string> }> {
  const vars: Record<string, string> = {};
  for (const line of text.split("\n").map((l) => l.trim())) {
    const m = /^([A-Z0-9_]+)=("?)([^"#\s]*)\2\s*(#.*)?$/.exec(line);
    if (m) vars[m[1]] = m[3];
    else if (line !== "" && !line.startsWith("#")) return { why: `k3s.env has a line that isn't NAME=value: ${line.slice(0, 80)}` };
  }
  return { vars };
}

/** Each platform's sha256 the vars give, or why one isn't a sha256. */
function shasOf(vars: Record<string, string>): Parsed<{ sha256: K3sPin["sha256"] }> {
  const sha256: K3sPin["sha256"] = {};
  for (const [arch, name] of ARCHES) {
    const v = vars[name] ?? "";
    if (v !== "" && !SHA.test(v)) return { why: `${name} is a sha256 of 64 lowercase hex digits, not '${v}'` };
    if (v !== "") sha256[arch] = v;
  }
  return { sha256 };
}

/** A k3s.env's pin, or why it is none: a version k3s publishes, and a sha256 for one platform at least. */
export function parseK3sPin(text: string): Parsed<{ pin: K3sPin }> {
  const env = envVars(text);
  if (failed(env)) return env;
  const version = env.vars.K3S_VERSION ?? "";
  if (!VERSION.test(version)) return { why: `K3S_VERSION is a k3s release such as v1.37.3+k3s1, not '${version}'` };
  const shas = shasOf(env.vars);
  if (failed(shas)) return shas;
  if (Object.keys(shas.sha256).length === 0) return { why: "k3s.env pins no sha256 for amd64 or arm64" };
  return { pin: { version, sha256: shas.sha256 } };
}

/** What {@link readK3sPin} reads through: the release target, and git in a repo of the product on this hub. */
export interface K3sPinWorld {
  target: typeof getDeliveryTarget;
  git: (product: Product, repo: string, args: string[]) => Promise<string>;
}

const hubGit: K3sPinWorld["git"] = (product, repo, args) =>
  exec("git", ["-C", bareRepoPath(product.slug, repo), ...args], { cwd: tmpdir(), maxBuffer: CHILD_OUTPUT_BYTES }).then((r) => r.stdout);

/** The release target's deploy repo and the k3s.env in its installation directory, where it is a hub's. */
async function pinFile(product: Product, target: K3sPinWorld["target"]): Promise<{ repo: string; file: string } | null> {
  const t = releaseTarget();
  if (t?.product !== product.slug) return null;
  const spec = (await target(product.id, t.target))?.spec;
  if (spec?.kind !== "helm") return null;
  const [script, dir] = spec.script.trim().split(/\s+/);
  return script === "deploy/hub/install.sh" && dir ? { repo: spec.repo, file: `${dir.replace(/\/+$/, "")}/k3s.env` } : null;
}

const firstLine = (e: unknown) => String((e as Error).message).split("\n")[0];
const absent = (e: unknown) => /does not exist in|exists on disk, but not in/.test(String((e as { stderr?: unknown }).stderr ?? ""));

/**
 * The release target's k3s pin for `product`, read at its deploy repo's
 * main as this hub's remote holds it (the bare repo's HEAD, as `atMain`
 * reads it); null where the hub names no release target on this product, or
 * main has no k3s.env, so the release builds no upgrade image. A read git
 * can't make is said as the pin's `why`.
 */
export async function readK3sPin(product: Product, world: K3sPinWorld = { target: getDeliveryTarget, git: hubGit }): Promise<K3sPinRead | null> {
  const at = await pinFile(product, world.target);
  if (!at) return null;
  const file = `${at.repo}:${at.file}`;
  const commit = await world.git(product, at.repo, ["rev-parse", "--verify", "HEAD^{commit}"]).then((out) => out.trim(), (e: unknown) => ({ why: `git can't read ${at.repo}'s main: ${firstLine(e)}` }));
  if (typeof commit !== "string") return { file, commit: "", ...commit };
  const text = await world.git(product, at.repo, ["show", `${commit}:${at.file}`]).then(
    (out) => ({ text: out }),
    (e: unknown) => (absent(e) ? null : { why: `git can't show ${at.file}: ${firstLine(e)}` }),
  );
  if (!text) return null;
  return { file, commit, ...("why" in text ? text : parseK3sPin(text.text)) };
}
