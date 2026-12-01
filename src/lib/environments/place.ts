import { clientsOfCell, listCells } from "../store/bound/cells";
import type { CellEnvironments } from "../cells/types";
import { onHub } from "../hub";

/**
 * Where a product's environments run (AFK-814, ADR 0070): in the cell that
 * serves the product's client, through its agent (`cells/environments.ts`).
 * The hub holds no credential for that cluster; the agent does the work and
 * answers. The dev server runs none (AFK-2282).
 *
 * A cell's names come from its agent's report (`CellEnvironments`), kept on
 * its row. They are read here synchronously, from a map the coordinator
 * refreshes whenever a cell says hello or a client moves, so a briefing or a
 * URL never waits on the store.
 *
 * A cell whose chart names no `environments.domain` reports none, as an agent
 * older than AFK-814's did; the store keeps both as null, so the reason given
 * is one that holds for either (AFK-10258).
 */

export type Place =
  | { kind: "cell"; cellId: string; environments: CellEnvironments }
  /** A client no cell serves, one whose cell serves no environments, or any on the dev server. */
  | { kind: "none"; why: string };

/** Why a cell's clients' environments run nowhere where the cell reports none (AFK-10258). */
export const noEnvironments = (cell: string) => `${cell} serves no environments: its chart names no environments.domain`;

/** Why the dev server's environments run nowhere. */
export const DEV_SERVER_PLACE = "this afk is a dev server, which deploys no environments: they run in the cell that serves the product's client, through a hub";

const g = globalThis as unknown as { __afkCellPlaces?: { byClient: Map<string, Place>; loaded: boolean } };
const places = (g.__afkCellPlaces ??= { byClient: new Map(), loaded: false });

/** Read every cell's environments and clients again. */
export async function refreshPlaces(): Promise<void> {
  const next = new Map<string, Place>();
  for (const cell of await listCells()) {
    for (const client of await clientsOfCell(cell.id)) {
      next.set(
        client.id,
        cell.environments
          ? { kind: "cell", cellId: cell.id, environments: cell.environments }
          : { kind: "none", why: noEnvironments(cell.name) },
      );
    }
  }
  places.byClient = next;
  places.loaded = true;
}

/** Where a client's environments run. */
export function placeOfClient(clientId: string): Place {
  if (!onHub()) return { kind: "none", why: DEV_SERVER_PLACE };
  return places.byClient.get(clientId) ?? { kind: "none", why: places.loaded ? "its client is served by no cell" : "this hub hasn't read its cells yet" };
}

/** As {@link placeOfClient}, reading the cells first where they haven't been. */
export async function placeOfClientNow(clientId: string): Promise<Place> {
  if (onHub() && !places.loaded) await refreshPlaces();
  return placeOfClient(clientId);
}

function dns(label: string, max: number): string {
  return label.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/, "");
}

/**
 * An environment's namespace in a cell: `<cell>-<slug>-<env>`. The cell's
 * fence admits only namespaces named for it; the agent computes the same
 * name itself (`environmentNamespace` in `cell-agent/agent.mts`), and the
 * two are held to each other by a test.
 */
export function cellNamespace(cell: string, slug: string, env: string): string {
  const suffix = `-${dns(env, 30)}`;
  return `${cell}-${dns(slug, 63 - cell.length - 1 - suffix.length)}${suffix}`;
}

/** An environment's host label in a cell: `<env>-<slug>`, one DNS label under the cell's domain. */
export function cellHostLabel(slug: string, env: string): string {
  const head = `${dns(env, 30)}-`;
  return `${head}${dns(slug, 63 - head.length)}`;
}

/** An environment's host in a cell: `integration-fixture.devsquad.afk.dev-squad.com`. */
export function cellHost(environments: CellEnvironments, slug: string, env: string): string {
  return `${cellHostLabel(slug, env)}.${environments.domain}`;
}
