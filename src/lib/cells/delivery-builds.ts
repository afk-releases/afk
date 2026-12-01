import { getCell } from "../store/bound/cells";
import { getClient } from "../store/bound/clients";
import type { Product, ProductRepo } from "../domain/products";
import type { ImagePlatform } from "../domain/releases";
import { fill, type ClusterSpec, type Fill } from "../environments/spec";
import { REF_PREFIX } from "../openbao";
import { askCell } from "./ask";
import { offerTree, withdrawTree } from "./checks";
import { BUILDKIT_WAIT_MS, type DeliveryBuildArgs, type DeliveryBuildResult } from "./types";

/**
 * A delivery's images on a hub (AFK-1195, ADR 0064): built in the cell that
 * serves the product's client, where its artefacts live and its copy runs
 * (`copyInCell`), never on the hub, which runs no BuildKit. The hub offers
 * the cell the commit's tree and each image with its args filled for the
 * target; the agent builds them as a pod in the client's delivery namespace,
 * for the target's platform (emulated where the cell's nodes are another),
 * into `products/<slug>/delivery-<target>/<image>`, and answers with each
 * digest, which the change set carries and execute copies exactly.
 */

/** The agent's own hour of building, room for the pool to scale up from nothing, and its turn on the BuildKit (AFK-4217). */
const BUILD_MS = 80 * 60_000 + BUILDKIT_WAIT_MS;

export interface DeliveryBuild {
  product: Product;
  target: string;
  platform: ImagePlatform;
  repo: ProductRepo;
  /** Where the repo's commits are read: afk's remote. */
  gitDir: string;
  sha: string;
  spec: ClusterSpec;
  fill: Partial<Fill>;
  /** The target's own last delivered image of each, as its pin names it; null where none. */
  previous: (image: string) => string | null;
  /** The build secrets the target names for each image (AFK-1168): references and fields, never values. */
  secrets?: (image: string) => { id: string; ref: string; field: string }[];
  log: (line: string) => void;
}

/**
 * Where OpenBao's `delivery` mount holds a build secret, from its reference:
 * `<scope>/clients/<client>/<name>`, refused unless it is this client's own,
 * since the cell syncs it with the client's delivery identity.
 */
export function deliveryKeyOf(ref: string, clientId: string): string {
  const key = ref.startsWith(`${REF_PREFIX}delivery/`) ? ref.slice(`${REF_PREFIX}delivery/`.length) : "";
  const parts = key.split("/");
  if (parts.length < 4 || parts[1] !== "clients" || parts[2] !== clientId || parts.some((p) => !/^[A-Za-z0-9._-]+$/.test(p))) {
    throw new Error(`${ref} isn't one of this client's delivery secrets (openbao:delivery/<scope>/clients/${clientId}/<name>), so its cell can't mount it in a build`);
  }
  return key;
}

export async function buildForDeliveryInCell(d: DeliveryBuild): Promise<DeliveryBuildResult & { cell: string }> {
  const client = await getClient(d.product.clientId);
  if (!client) throw new Error(`no client ${d.product.clientId}`);
  if (!client.cellId) throw new Error(`${client.name} is served by no cell, so a hub has nowhere to build ${d.product.name}'s images`);
  const cell = await getCell(client.cellId);
  const tree = offerTree(client.cellId, d.gitDir, d.sha);
  try {
    const images: DeliveryBuildArgs["images"] = d.spec.images.map((i) => {
      const previous = Object.values(i.contexts ?? {}).includes("previous") ? d.previous(i.name)?.split("@")[1] : undefined;
      const secrets = (d.secrets?.(i.name) ?? []).map((x) => ({ id: x.id, key: deliveryKeyOf(x.ref, client.id), property: x.field }));
      return {
        name: i.name,
        dockerfile: i.dockerfile,
        context: i.context,
        target: i.target,
        args: Object.fromEntries(Object.entries(i.args).map(([k, v]) => [k, fill(v, d.fill)])),
        ...(previous ? { previous: Object.fromEntries(Object.entries(i.contexts ?? {}).filter(([, kind]) => kind === "previous").map(([ctx]) => [ctx, previous])) } : {}),
        ...(secrets.length ? { secrets } : {}),
      };
    });
    const args: DeliveryBuildArgs = { clientId: client.id, product: d.product.slug, target: d.target, sha: d.sha, tree, platform: d.platform, images };
    const name = cell?.name ?? client.cellId;
    d.log(`building ${images.map((i) => i.name).join(", ")} at ${d.sha.slice(0, 7)} for ${d.platform} in cell ${name}`);
    const r = (await askCell(client.cellId, { action: "delivery-build", args }, BUILD_MS));
    if (r.output) d.log(String(r.output));
    for (const i of images) {
      const got = r.images?.[i.name];
      if (!got || !/^sha256:[0-9a-f]{64}$/.test(got.digest)) throw new Error(`cell ${name} named no digest for ${i.name}`);
    }
    return { images: r.images, native: String(r.native ?? ""), emulated: r.emulated === true, output: String(r.output ?? ""), cell: name };
  } finally {
    withdrawTree(tree);
  }
}
