import { parse as parseYaml, stringify } from "yaml";
import { listProducts } from "./store/bound/products";
import type { ProductRepo } from "./domain/products";
import type { CheckOutcome } from "./check-place/shared";
import { CHECKS_PATH, parseChecks, type ChecksFile } from "./checks";
import { git } from "./run-command";
import { podDeadlineS } from "./cells/checks";

/**
 * One check pod of a staging hub's run of afk's own setup (AFK-14021,
 * `soak-setup.ts`): the source's checks file as the pod runs it, and the
 * pod asked of the cell that serves the fixture product.
 */

/** The check every pod runs after setup: setup is all it proves. */
export const PROBE_CHECK = "soak-setup";

/** A pod's own bound: setup's install from nothing took about a minute in a check pod; a slow registry gets the rest. */
const POD_TIMEOUT_MS = 15 * 60_000;
const POD_TIMEOUT = `${POD_TIMEOUT_MS / 60_000}m`;

/**
 * How long a pod can stand at most, so how long one a lost try asked for can
 * still hold the room: its pod's deadline as the cell sets it
 * (`podDeadlineS` in cells/checks.ts), its own bound once for setup and once
 * for the check, and the pulls' allowance.
 */
export const POD_DEADLINE_MS = podDeadlineS({ setup: "set -e", timeoutMs: POD_TIMEOUT_MS }) * 1000;

/** The repo a run's pods are of, which names the kept copy's key in the cell: afk's own. */
function afkRepo(productId: string): ProductRepo {
  return {
    id: `${PROBE_CHECK}:${productId}`,
    productId,
    name: "afk",
    remoteUrl: null,
    autoPush: false,
    lander: false,
    toolchain: false,
    dco: false,
    public: false,
    releaseBranch: null,
    pushBranch: null,
    pullRequests: null,
    lastArchPassCommit: null,
    createdAt: new Date(0).toISOString(),
    archivedAt: null,
    localPath: "",
    cloned: false,
  };
}

/**
 * The source's checks file with its own checks swapped for one of `true`,
 * so a pod runs setup as the file declares it (its image, env, `setup:` and
 * `keep:`) and nothing else. Pure, for the suite.
 */
export function probeFile(text: string): ChecksFile {
  const doc = parseYaml(text) as Record<string, unknown> | null;
  if (!doc || typeof doc !== "object") throw new Error(`${CHECKS_PATH} is no map`);
  const file = parseChecks(stringify({ ...doc, checks: { [PROBE_CHECK]: { run: "true", timeout: POD_TIMEOUT } } }));
  if (file.setup.length === 0) throw new Error(`${CHECKS_PATH} declares no setup:, so there is nothing to run`);
  if (file.keep.length === 0) throw new Error(`${CHECKS_PATH} keeps nothing of setup (keep:), so no pod can link a kept copy`);
  return file;
}

/** One pod of the source's setup for the product, staging what it makes as `keepAs`, stopped by `signal`. */
export async function runSetupPod(slug: string, source: { gitDir: string; tree: string }, keepAs: string, signal: AbortSignal): Promise<CheckOutcome> {
  const [{ probeInCell }, { checkShell }] = await Promise.all([import("./check-place/cell"), import("./check-place/shared")]);
  const product = (await listProducts("active")).find((p) => p.slug === slug);
  if (!product) throw new Error(`${slug} is no product of this board`);
  const file = probeFile(await git(["show", `${source.tree}:${CHECKS_PATH}`], source.gitDir));
  const check = file.checks[0];
  const ctx = { product, repo: afkRepo(product.id), clone: source.gitDir, bare: source.gitDir, sha: source.tree, mainSha: source.tree, landingId: null, sessionId: null, trigger: "schedule" as const, shell: await checkShell(), keepAs };
  return await probeInCell(ctx, file, check, signal);
}
