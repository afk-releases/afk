import type { RoleScope } from "./domain/jobs";
import type { SettingsWrite } from "./domain/click-ops";

/**
 * The request a click op on afk's own Settings sends (AFK-10224, part 9 of
 * the click ops plan, decision 14): the one call its write makes, to the
 * route a press on Settings calls, with the body that press sends. Only the
 * approver's browser sends it, as their own act, so each route's own checks
 * and its `setting_writes` record apply as for a press on Settings; afk's
 * server stores the write and never sends it, and only components import
 * this (`settings-call.test.ts` holds both). Nothing here reaches the kill
 * switch, record retention or the SIEM sink (decision 32).
 */

export interface SettingsRequest {
  method: "PATCH" | "DELETE" | "POST" | "PUT";
  path: string;
  body?: Record<string, unknown>;
}

const seg = encodeURIComponent;

/** The key's own route, on its product's Credentials card or its client's. */
function keyPath(scope: "product" | "client", ownerId: string, credentialId: string): string {
  return `/api/${scope === "product" ? "products" : "clients"}/${seg(ownerId)}/credentials/${seg(credentialId)}`;
}

export function settingsRequest(w: SettingsWrite): SettingsRequest {
  switch (w.write) {
    case "key_reach":
      // Naming todos, a key reaches only their Dos (AFK-1780); naming none, it keeps its jobs.
      return { method: "PATCH", path: keyPath("product", w.productId, w.credentialId), body: w.todos.length > 0 ? { jobs: ["do"], todos: w.todos } : { todos: [] } };
    case "key_jobs":
      return { method: "PATCH", path: keyPath(w.scope, w.ownerId, w.credentialId), body: { jobs: w.jobs } };
    case "key_removal":
      return { method: "DELETE", path: keyPath(w.scope, w.ownerId, w.credentialId) };
    case "client_cell":
      return { method: "PATCH", path: `/api/clients/${seg(w.clientId)}`, body: { cellId: w.cellId } };
    case "account_models":
      return { method: "PATCH", path: `/api/accounts/${seg(w.accountId)}`, body: { modelMap: w.modelMap } };
    case "cell_resume":
      return { method: "PATCH", path: `/api/cells/${seg(w.cellId)}`, body: { pause: null } };
    case "session_end":
      return { method: "POST", path: `/api/sessions/${seg(w.sessionId)}/end` };
    case "job_dial":
      // The Models card's own press: one dial on one rung, its level named as the card names it.
      return {
        method: "PATCH",
        path: "/api/settings/models",
        body: { job: w.job, [w.dial]: w.value, ...(w.level.kind === "all" ? {} : { [w.level.kind]: w.level.id }) },
      };
    case "product_pace":
      // Plan's own Use on the pace popover, at the product it paces (AFK-11306).
      return { method: "PUT", path: `/api/products/${seg(w.productId)}/pace`, body: { usdPerDay: w.usdPerDay } };
  }
}

/**
 * The scope a press on Settings makes this write at, which decides whether
 * the pane can send it for this person (`useWrite`): a product's key at its
 * product, a client's key or cell at its client, an account or a cell at All
 * clients, a job's dial at the level it sets, a session at the click
 * op's own product, and a pace at the product it paces, which may be
 * another than the click op's (AFK-11306). The route checks
 * the request whatever this says.
 */
export function settingsScope(w: SettingsWrite, productId: string): RoleScope {
  switch (w.write) {
    case "key_reach":
      return { kind: "product", id: w.productId };
    case "key_jobs":
    case "key_removal":
      return { kind: w.scope, id: w.ownerId };
    case "client_cell":
      return { kind: "client", id: w.clientId };
    case "account_models":
    case "cell_resume":
      return { kind: "all" };
    case "session_end":
      return { kind: "product", id: productId };
    case "job_dial":
      return w.level;
    case "product_pace":
      return { kind: "product", id: w.productId };
  }
}
