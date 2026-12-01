import type { ImageBuild } from "../checks";
import { offerTree, withdrawTree } from "./checks";
import { askCell } from "./ask";
import { BUILDKIT_WAIT_MS, type BuiltChart, type BuiltImage, type CheckImagePod, type ImageBuildArgs, type RunGateway } from "./types";

/**
 * Images a hub has a cell build from a tree it offers that cell alone
 * (AFK-638): the `image-build` task, with the cell's BuildKit into the cell's
 * Zot, the same act as an environment's `env-build` (AFK-814).
 *
 * - **A check's image** (`build:` on a check or one of its services,
 *   AFK-910): `products/<slug>/check-<name>`, at the commit it was built
 *   from, for the architecture of the nodes its pod lands on (AFK-12328).
 *   The check's pod then names it by digest, through the cell's Zot, as it
 *   names every other image, pinned to that architecture.
 * - **afk's own release** (`cells/release.ts`): the platform images and the
 *   cell chart, under `release/` in the cell's Zot, never under `afk/`.
 */

/** A build of images, after its turn on the cell's BuildKit (AFK-4217). */
const BUILD_MS = 45 * 60_000 + BUILDKIT_WAIT_MS;

/** Build images, and the chart where one is named, from one commit's tree, or the tree `offer` names in its stead. */
export async function buildInCellImages(
  cellId: string,
  input: Omit<ImageBuildArgs, "tree"> & { gitDir: string; offer?: string },
  timeoutMs = BUILD_MS,
): Promise<{ images: Record<string, BuiltImage>; chart: BuiltChart | null; output: string; lost?: string }> {
  const { gitDir, offer, ...rest } = input;
  // A release offers its stamped tree (AFK-2563); a check, its commit's own.
  const tree = offerTree(cellId, gitDir, offer ?? input.sha, timeoutMs + 60_000);
  try {
    const r = await askCell(cellId, { action: "image-build", args: { ...rest, tree } }, timeoutMs);
    return {
      images: (r.images ?? {}) as Record<string, BuiltImage>,
      chart: (r.chart ?? null) as BuiltChart | null,
      output: String(r.output ?? ""),
      // An adopt the agent found nothing to join for (AFK-5290).
      ...(typeof r.lost === "string" ? { lost: r.lost } : {}),
    };
  } finally {
    withdrawTree(tree);
  }
}

/** A lander check's image (`build:`), built in the cell from `sha`'s tree: its pull reference by digest. */
export async function buildCheckImageInCell(
  cellId: string,
  opts: { clientId: string; product: string; gitDir: string; sha: string; name: string; build: ImageBuild; gateway?: RunGateway; pod?: CheckImagePod },
): Promise<BuiltImage> {
  const r = await buildInCellImages(cellId, {
    clientId: opts.clientId,
    product: opts.product,
    purpose: "check",
    sha: opts.sha,
    gitDir: opts.gitDir,
    images: [{ name: opts.name, dockerfile: opts.build.dockerfile, context: opts.build.context, target: opts.build.target, args: opts.build.args }],
    // Its RUN steps leave through the cell's gateway with the check run's token (AFK-1457).
    ...(opts.gateway ? { gateway: opts.gateway } : {}),
    // The pod it is for, whose nodes' architecture it is built for (AFK-12328).
    pod: opts.pod,
  });
  const built = r.images[opts.name];
  if (!built?.digest) throw new Error(`the cell built no ${opts.name}:\n${r.output}`);
  return built;
}
