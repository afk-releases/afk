import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { DocMeta } from "../domain/documents";
import type { TerraformTargetSpec } from "../domain/releases";
import type { CardVerdict, CardWait } from "../stored-card";
import { branchTip, commitFiles, initRepo } from "../git-objects-testing";

/**
 * The fixtures the delivery test files share (AFK-9565): a product whose
 * Terraform sits on afk's remote, an Ops policy's gate, and a card that
 * parks. Each file sets AFK_HOME before it imports this.
 */
export const db = { ...(await import("../store/bound/deliveries")), ...(await import("../store/bound/kill-switch")), ...(await import("../store/bound/products")), ...(await import("../store/bound/tools")), ...(await import("../store/bound/alert-poll")), ...(await import("../store/bound/deferred-questions")) };
const { bareRepoPath, prepareBare } = await import("../git-remote");

/** Commit `file` on the checkout's main, written in process as `git add` and `git commit` would (AFK-9478). */
export const commit = (cwd: string, file: string, text: string, message: string): string => commitFiles(cwd, { [file]: text }, message);

/**
 * The checkout's mirror on afk's remote, made as the lander keeps it: its main
 * at the checkout's, reading the checkout's objects in place (AFK-7540), so
 * prepareBare finds it mirrored and fetches nothing.
 */
export async function mirror(bare: string, checkout: string): Promise<void> {
  initRepo(bare, { bare: true, alternates: path.join(checkout, ".git", "objects") });
  writeFileSync(path.join(bare, "refs", "heads", "main"), `${branchTip(path.join(checkout, ".git"))}\n`);
  await prepareBare(bare, checkout);
}

/** A policy the gate reads, as an accepted Ops policy with this ops-schedule block. */
export function policy(block: string, accepted = true) {
  return {
    opsPolicyFor: async () => ({ id: "policy", acceptedAt: accepted ? "2026-10-12T00:00:00.000Z" : null }) as unknown as DocMeta,
    getDoc: async () => ({ content: `# Ops policy\n\n\`\`\`ops-schedule\n${block}\n\`\`\`\n` }),
  };
}

export const token = path.join(process.env.AFK_HOME!, "tfc-token");
writeFileSync(token, "a-tfc-token-for-the-stub");

export const TF = (bucket: string) => `resource "aws_s3_bucket" "logs" {\n  bucket = "${bucket}"\n}\n`;

/** A product whose `infra` repo holds Terraform on main, on afk's remote, with a Terraform target on the stub. */
export async function world() {
  const p = await db.createProduct(`delivery ${Math.random().toString(36).slice(2)}`);
  const repo = await db.createProductRepo(p.id, "infra");
  mkdirSync(repo.localPath, { recursive: true });
  initRepo(repo.localPath);
  const first = commit(repo.localPath, "aws/main.tf", TF("afk-logs"), "A bucket");
  const product = (await db.getProduct(p.id))!;
  const bare = bareRepoPath(product.slug, "infra");
  await mirror(bare, repo.localPath);
  const spec: TerraformTargetSpec = {
    kind: "terraform",
    api: "stub://tfc",
    organization: "acme",
    workspace: `aws-${product.slug}`,
    repo: "infra",
    directory: "aws",
    credential: token,
    config: null,
    health: null,
  };
  await db.putDeliveryTarget(product.id, "aws", spec);
  /** Land a commit on main, as the lander would: in the checkout and on afk's remote. */
  const land = (text: string) => {
    const sha = commit(repo.localPath, "aws/main.tf", text, "Change the bucket");
    writeFileSync(path.join(bare, "refs", "heads", "main"), `${sha}\n`);
    return sha;
  };
  return { product, bare, first, land };
}

/**
 * The cases that spawn git and kubectl most (AFK-5306). The lander's check pods stall process spawns several-fold at
 * times while work in process runs on, and both sightings ran delivery.test.ts, before its split (AFK-9565), at about
 * 3.2 times its median and timed out the first case at the suite's 15 s. With a `git` first on PATH that sleeps 0.8 s
 * and `--retry=0`, main's delivery.test.ts then timed out seven of these cases at 15 s and one at its own 30 s. They
 * now sit in delivery.test.ts and delivery-terraform-job.test.ts. With their bounds lifted the slowest took 36.1 s
 * ("reads an apply that ended…"), which 60 s holds at the 1.3 times a Verify's pod has measured, and every other case
 * 8.5 s at most.
 */
export const GIT_HEAVY_BOUND = 60_000;

export const DO = { sessionId: "sess-do", job: "do" };
export const OPS = { sessionId: "sess-ops", job: "ops_manager" };

/** Wait for a condition, 30 s at most. */
export async function until(ok: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 1500 && !(await ok()); i++) await new Promise((r) => setTimeout(r, 20));
}

/**
 * A card that parks on the slot as a session's does (AFK-7403): it says it
 * parked, waits for `answer`, and its signal drops it, answering No as the
 * slot's `letGo` does.
 */
export function parkingCard() {
  const cards: unknown[] = [];
  let answer: (v: CardVerdict) => void = () => {};
  let parked = false;
  let dropped = false;
  const approve = (card: unknown, wait?: CardWait) =>
    new Promise<CardVerdict>((resolve) => {
      cards.push(card);
      answer = resolve;
      wait?.signal?.addEventListener("abort", () => ((dropped = true), resolve({ approved: false })), { once: true });
      parked = true;
      wait?.parked?.();
    });
  return { approve, cards, answer: (v: CardVerdict) => answer(v), parked: () => parked, dropped: () => dropped };
}
