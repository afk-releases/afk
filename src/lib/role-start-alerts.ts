import type { InboxItem } from "./domain/activity";
import type { Product } from "./domain/products";
import { roleStartAlertsUp, type RoleStarts } from "./role-start-failures";
import { roleStartAlertWords } from "./role-start-words";

/**
 * The Inbox's alert for each product role that can't start (AFK-12149), a
 * platform alert from afk addressed to the product's Admins and pushed once,
 * as any new item is. Its words are `roleStartAlertWords`'. It reads nothing
 * of the board: what waits on the role is what the leader's tick last read
 * (`watchRoleStartAlerts`), and a role that is off shows none, while that
 * tick takes its alert down.
 */
export function roleStartAlerts(products: readonly Product[], now = Date.now()): InboxItem[] {
  const byId = new Map(products.map((p) => [p.id, p]));
  return roleStartAlertsUp().flatMap((r) => {
    const product = byId.get(r.productId);
    return product?.rolesOn.includes(r.job) ? [alertOf(r, product, now)] : [];
  });
}

function alertOf(r: RoleStarts, product: Product, now: number): InboxItem {
  const words = roleStartAlertWords(r, product.name, { dos: r.dos, verdicts: r.verdicts }, now);
  return {
    key: `alert:role-start:${r.productId}:${r.job}`,
    kind: "alert",
    ref: null,
    title: words.title,
    product: { id: product.id, name: product.name },
    client: null,
    from: { lead: "afk", trail: null },
    subject: words.subject,
    snippet: words.snippet,
    count: 1,
    at: new Date(r.alertSince!).toISOString(),
    due: null,
    unblocks: [],
    behind: 0,
    unread: false,
    settled: null,
    alert: { id: `role-start:${r.productId}:${r.job}`, body: words.body },
  };
}
