import type { Product } from "./domain/products";
import type { AlertSourceKind, AlertSourceRow } from "./store/alert-poll";
import { isPlatformProduct } from "./history/reach";

/**
 * Which product holds afk's hub-wide alert sources (AFK-13422): the ones
 * whose readings cover the whole installation, every cell and every client,
 * rather than one product's own work. Their sources were made only on the
 * product slugged `AFK_CELL_DISK_PRODUCT ?? "afk"`, so an installation with
 * no `afk` product, any client's, the local sample among them, had none,
 * and its ops manager heard nothing of a filling disk or a stuck gateway.
 *
 * The product is, in turn:
 *
 * 1. the one `AFK_CELL_DISK_PRODUCT` names, where it is set: it decides
 *    alone, so a value naming no active product places nothing rather than
 *    falling through, and the hub chart sets it as `opsHome.product`;
 * 2. afk's own (`isPlatformProduct`), where the installation has it, as
 *    Dev Squad's hub does;
 * 3. on an installation whose active products all belong to one client, the
 *    oldest of them with the ops manager on, and only where no active
 *    product already holds a source of that kind that is disabled or that
 *    its ops manager hears, so a restart or an ops manager turned on
 *    elsewhere makes no second one and a source someone disabled stays
 *    disabled; one whose product's ops manager was turned off gets a second
 *    on a product whose ops manager is on, since nobody hears the first.
 *
 * Where several clients share the installation and nothing names one, no
 * product holds them, since the readings name every client's cells. The
 * alert poll reads a hub-wide source only on a product that may hold it
 * now ({@link holdsHubWide}), so one placed while the installation had a
 * single client stops reaching that client's ops manager once a second
 * client's product is active.
 */
export const HUB_WIDE_KINDS = ["cell_disk", "build_failures", "gateway_behind", "gateway_memory", "agent_restarts", "webhook_path", "hub_pg_disk", "hub_server", "hub_backups"] as const satisfies readonly AlertSourceKind[];
export type HubWideKind = (typeof HUB_WIDE_KINDS)[number];
export const isHubWideKind = (kind: AlertSourceKind): kind is HubWideKind => (HUB_WIDE_KINDS as readonly string[]).includes(kind);

/** `AFK_CELL_DISK_PRODUCT`, the slug the installation names; null where unset or blank. */
export const opsHomeSetting = (): string | null => process.env.AFK_CELL_DISK_PRODUCT?.trim() || null;

type Candidate = Pick<Product, "id" | "slug" | "clientId" | "rolesOn" | "createdAt">;

const oneClient = (active: readonly Candidate[]) => active.length > 0 && active.every((p) => p.clientId === active[0].clientId);

/** Whether `product`, among the installation's active products, may hold a hub-wide source now. */
export function holdsHubWide(product: Pick<Candidate, "slug">, active: readonly Candidate[], setting: string | null = opsHomeSetting()): boolean {
  if (setting) return product.slug === setting;
  if (active.some(isPlatformProduct)) return isPlatformProduct(product);
  return oneClient(active);
}

/**
 * Where a hub-wide kind's source goes now: `place` names the product to
 * upsert it on, `stands` says one already does on an active product, heard
 * or disabled, that the fallback leaves alone, and `none` that no product
 * may hold it yet.
 */
export type OpsHome = { place: Candidate } | { stands: true } | { none: true };

export function opsHomeFor(kind: HubWideKind, active: readonly Candidate[], sources: readonly Pick<AlertSourceRow, "productId" | "kind" | "enabled">[], setting: string | null = opsHomeSetting()): OpsHome {
  if (setting) {
    const named = active.find((p) => p.slug === setting);
    return named ? { place: named } : { none: true };
  }
  const platform = active.find(isPlatformProduct);
  if (platform) return { place: platform };
  if (!oneClient(active)) return { none: true };
  const ids = new Set(active.map((p) => p.id));
  const hearing = active.filter((p) => p.rolesOn.includes("ops_manager"));
  const heard = new Set(hearing.map((p) => p.id));
  if (sources.some((s) => s.kind === kind && ids.has(s.productId) && (!s.enabled || heard.has(s.productId)))) return { stands: true };
  const oldest = hearing.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))[0];
  return oldest ? { place: oldest } : { none: true };
}

/** Made once per process for each kind and setting; a kind no product may hold yet is tried again at its caller's next tick. */
const made = new Map<string, Promise<boolean>>();

/**
 * Put a hub-wide kind's source on its product ({@link opsHomeFor}), once a
 * process; a source someone disabled stays disabled, since the upsert
 * leaves `enabled` as it was. `before` runs on the product first, for a
 * kind whose source was once stored under another label, and where one
 * already stands, on each active product holding one of that kind.
 */
export function ensureHubWideSource(kind: HubWideKind, label: string, before?: (productId: string) => Promise<unknown>): Promise<boolean> {
  const key = `${kind}\n${opsHomeSetting() ?? ""}`;
  let p = made.get(key);
  if (!p) {
    p = (async () => {
      const [{ listAlertSources, upsertAlertSource }, { listProducts }] = await Promise.all([import("./store/bound/alert-poll"), import("./store/bound/products")]);
      const [active, sources] = await Promise.all([listProducts("active"), listAlertSources()]);
      const home = opsHomeFor(kind, active, sources);
      if ("none" in home) return false;
      if ("place" in home) {
        await before?.(home.place.id);
        await upsertAlertSource({ productId: home.place.id, kind, label });
      } else if ("stands" in home && before) {
        // One left alone still takes `before` on each product it stands on, so a rename reaches it (AFK-14175).
        const ids = new Set(active.map((p) => p.id));
        for (const productId of new Set(sources.filter((s) => s.kind === kind && ids.has(s.productId)).map((s) => s.productId))) await before(productId);
      }
      return true;
    })();
    // Not made, or failed: tried again at the next tick.
    p.then((ok) => void (ok || made.delete(key)), () => void made.delete(key));
    made.set(key, p);
  }
  return p;
}

/** Forget what this process made: for tests. */
export function forgetHubWideSources(): void {
  made.clear();
}
