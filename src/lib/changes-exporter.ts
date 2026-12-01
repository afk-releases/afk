import { sightFrom } from "./sight-header";
import { actorFrom } from "./actor";
import { isMachine } from "./dial-out/machine";
import { onHub } from "./hub";
import { macPerson } from "./people";
import { may } from "./sight";
import { personFrom } from "./sign-in";
import type { Actor, RoleScope } from "./domain/jobs";

/**
 * Who may take a product's record of changes (AFK-3776): a person who is an
 * Admin of the product, as the proxy's sight for the request says, and on a
 * Mac its one person. Never a session's or any machine's token, since an
 * agent never takes it in a person's place. Audit's page reads
 * `mayExportChanges` to offer it, and the export `changesExporter` to
 * refuse it and to name who took it.
 */

const scopeOf = (productId: string): RoleScope => ({ kind: "product", id: productId });

export function mayExportChanges(req: Request, productId: string): boolean {
  return !isMachine(personFrom(req)) && may(sightFrom(req), "admin", scopeOf(productId));
}

/** The person taking the export, or the refusal to send instead. */
export async function changesExporter(req: Request, productId: string, name: string): Promise<{ person: Actor } | { refused: Response }> {
  const no = () => Response.json({ error: `only an Admin of ${name} exports its record of changes` }, { status: 403 });
  if (!mayExportChanges(req, productId)) return { refused: no() };
  const person = (await actorFrom(req)) ?? (onHub() ? null : await macPerson());
  return person ? { person } : { refused: no() };
}
