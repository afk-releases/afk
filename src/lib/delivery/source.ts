import type { ProductRepo } from "../domain/products";
import type { DeliveryTarget, TargetSource } from "../domain/releases";
import { bareRepoPath } from "../git-remote";
import { must, run, tool } from "./exec";
import { allFull, keptGit } from "./git-kept";
import type { DeliveryContext } from "./types";
import { MAIN_UNREAD, mainRefOf } from "../main-ref";

/**
 * Another repo's code a target runs (AFK-1049): an installation repo, such
 * as an AFK's own `afk-deploy`, holds its values and env files and a pin
 * file naming the afk commit whose scripts, charts and modules it runs. So
 * one commit of the installation repo fixes everything a delivery runs, and
 * moving afk forward is a commit there that the judge reads like any other.
 */

const SHA = /^[0-9a-f]{40}$/;

export interface ResolvedSource {
  repo: ProductRepo;
  /** The source repo's commit the version's pin names. */
  commit: string;
}

function repoNamed(ctx: DeliveryContext, name: string, what: string): ProductRepo {
  const repo = ctx.product.repos.find((r) => r.name === name);
  if (!repo) throw new Error(`${ctx.product.name} has no repo ${name}, which ${ctx.target.name} ${what}`);
  return repo;
}

/** The commit `source.pin` names at the version of `repo`, checked to be on the source repo's main; null where the target has no source. */
export async function resolveSource(ctx: DeliveryContext, repo: string, source: TargetSource | null | undefined): Promise<ResolvedSource | null> {
  if (!source) return null;
  const delivered = repoNamed(ctx, repo, "delivers");
  const from = repoNamed(ctx, source.repo, "runs code from");
  const at = ctx.version.slice(0, 12);
  const pinned = (await must(tool("git"), ["show", `${ctx.version}:${source.pin}`], `reading ${source.pin} at ${at}`, { cwd: bareRepoPath(ctx.product.slug, delivered.name) })).trim();
  if (!SHA.test(pinned)) throw new Error(`${source.pin} at ${at} holds ${JSON.stringify(pinned.slice(0, 80))}, not a full commit of ${from.name}`);
  const fromGit = bareRepoPath(ctx.product.slug, from.name);
  const main = await mainRefOf(fromGit);
  if (!main) throw new Error(`${from.name}: ${MAIN_UNREAD}`);
  const onMain = await run(tool("git"), ["merge-base", "--is-ancestor", pinned, main], { cwd: fromGit });
  if (!onMain.ok) throw new Error(`${source.pin} at ${at} pins ${pinned.slice(0, 12)}, which is not on ${from.name}'s main: a delivery runs only landed code`);
  return { repo: from, commit: pinned };
}

/** Another repo's code a target runs at the commit a file in its version names (AFK-1049); null where it runs its own repo's alone. */
export function targetSource(target: Pick<DeliveryTarget, "spec">): TargetSource | null {
  return (target.spec.kind === "helm" || target.spec.kind === "terraform-job") && target.spec.source ? target.spec.source : null;
}

/** The commit a target's pin names at a commit of its repo, or null where it names none; kept for good at a full commit (AFK-10005). */
export async function pinAt(git: string, source: TargetSource, commit: string): Promise<string | null> {
  const args = ["show", `${commit}:${source.pin}`];
  const r = allFull(commit) ? await keptGit(git, args) : await run(tool("git"), args, { cwd: git });
  const sha = r.ok ? r.stdout.trim() : "";
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

/**
 * The commits pins name at many commits of one repo, by one git (AFK-6186):
 * `cat-file --batch` over each `<commit>:<pin>`, keyed so. A pin that names
 * no full commit, or a path git hasn't, is null; where git fails, or answers
 * in a shape this can't follow, every one past that is left out, so the
 * caller reads it again rather than keeping a wrong answer.
 */
export async function pinsAt(git: string, asks: { pin: string; commit: string }[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  for (const [key, body] of await blobsAt(git, asks.map((a) => ({ path: a.pin, commit: a.commit })))) {
    const sha = body?.trim() ?? "";
    out.set(key, SHA.test(sha) ? sha : null);
  }
  return out;
}

/**
 * The text of a file at many commits of one repo, by one git, as `pinsAt`
 * reads a pin (AFK-2607): keyed `<commit>:<path>`, null where git has no
 * such file there, and left out from where git fails or answers in a shape
 * this can't follow. Only ASCII files: one wider stops the read there.
 */
export async function blobsAt(git: string, asks: { path: string; commit: string }[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  const keys = [...new Set(asks.filter((a) => /^[0-9a-f]{4,64}$/.test(a.commit) && a.path && !/[\n\r]/.test(a.path)).map((a) => `${a.commit}:${a.path}`))];
  if (keys.length === 0) return out;
  const r = await run(tool("git"), ["cat-file", "--batch"], { cwd: git, input: `${keys.join("\n")}\n` });
  if (!r.ok) return out;
  const text = r.stdout;
  let at = 0;
  for (const key of keys) {
    const eol = text.indexOf("\n", at);
    if (eol < 0) break;
    const head = text.slice(at, eol);
    if (head.endsWith(" missing") || head.endsWith(" ambiguous")) {
      out.set(key, null);
      at = eol + 1;
      continue;
    }
    const m = /^[0-9a-f]+ (\w+) (\d+)$/.exec(head);
    if (!m) break;
    const size = Number(m[2]);
    const body = text.slice(eol + 1, eol + 1 + size);
    // A file in ASCII alone can be counted in characters, so anything wider stops the read there.
    if (Buffer.byteLength(body) !== size) break;
    out.set(key, m[1] === "blob" ? body : null);
    at = eol + 1 + size + 1;
  }
  return out;
}
