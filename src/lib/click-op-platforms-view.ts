// What the Click-op platforms card on Settings reads (AFK-11817, rows C1 to
// C9 of AFK-11782's plan): read only, since a session proposes a platform
// and the Security lead judges it, and nobody adds one here.
import { builtInLines } from "./click-op-platforms-words";
import { CLICK_OPS_OFF, clickOpsOn, DECLARED_OFF, declaredPlatformsOn } from "./click-ops-switch";
import type { ClickOpPlatformsView, DeclaredPlatform, PlatformRowView } from "./domain/click-op-platforms";
import { productOwner, seesOwner, type Sight } from "./sight";
import { declaredPlatformsFor, declaredPlatformsOfClient } from "./store/bound/click-op-platforms";

/** A declaration as the card draws it (row C5). */
function rowOf(d: DeclaredPlatform): PlatformRowView {
  return {
    name: d.name,
    why: d.why,
    hosts: d.hosts,
    account: d.account.url,
    signOut: d.signOut.url,
    proposedBy: d.proposedBy,
    approverId: d.approvedBy.id,
    approvedBy: d.approvedBy.name,
    approvedAt: d.approvedAt,
  };
}

/**
 * Who approved a declaration, as a reader sees it (AFK-12454): the approving
 * product and the session that proposed there only where the reader's sight
 * reaches that product, and null in their place where it doesn't. The
 * platform itself is the client's or the product's, and stays.
 */
export function approverSeen<T extends { approverId: string | null; approvedBy: string | null; proposedBy?: string | null }>(row: T, sight: Sight): T {
  if (seesOwner(sight, productOwner(row.approverId))) return row;
  return { ...row, approverId: null, approvedBy: null, ...("proposedBy" in row ? { proposedBy: null } : {}) };
}

/** A platforms card's read cut to the reader's sight: every row's approver by `approverSeen`. */
export function platformsViewSeen(view: ClickOpPlatformsView, sight: Sight): ClickOpPlatformsView {
  const seen = (rows: PlatformRowView[]) => rows.map((r) => approverSeen(r, sight));
  return { ...view, own: seen(view.own), client: view.client && { ...view.client, platforms: seen(view.client.platforms) } };
}

/** Row C8's line: Click ops off, else declared platforms off, else none. */
async function offLine(): Promise<string | null> {
  const [clickOps, declared] = await Promise.all([clickOpsOn(), declaredPlatformsOn()]);
  return !clickOps ? CLICK_OPS_OFF : !declared ? DECLARED_OFF : null;
}

/** A product's card: its own declarations, its client's apart (row C7), and afk's own. */
export async function productPlatformsView(product: { id: string }, clientName: string): Promise<ClickOpPlatformsView> {
  const all = await declaredPlatformsFor(product.id);
  return {
    own: all.filter((d) => d.at.scope === "product").map(rowOf),
    client: { name: clientName, platforms: all.filter((d) => d.at.scope === "client").map(rowOf) },
    builtIns: builtInLines(),
    off: await offLine(),
  };
}

/** A client's card: its own declarations, never its products', and afk's own. */
export async function clientPlatformsView(clientId: string): Promise<ClickOpPlatformsView> {
  const all = await declaredPlatformsOfClient(clientId);
  return {
    own: all.filter((d) => d.at.scope === "client").map(rowOf),
    client: null,
    builtIns: builtInLines(),
    off: await offLine(),
  };
}
