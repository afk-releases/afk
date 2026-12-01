import { z } from "zod";
import { getClient } from "../store/bound/clients";
import { getProduct, setProductStatus, todoPrefixFor, updateProduct } from "../store/bound/products";
import { afkOrigin } from "../afk-url";
import { POD, relocate } from "../cells/pod-boot";
import { assembleProductContext } from "../context";
import { servesWikiTools } from "../job-profiles";
import { liveLink } from "../runner-link";
import { PRODUCT_MOVE_NOTE } from "../preambles";
import { callerFor, requireEdit } from "../reach";
import type { Seat } from "../session-channels";
import {
  askSchema,
  clientIdSchema,
  GOALS_REFUSED_MESSAGE,
  iconSchema,
  PRODUCT_MOVE_REFUSED,
  PRODUCT_PREFIX_HINT,
  productNameSchema,
  requireClient,
  requireFreeProductName,
} from "./catalogue";
import { defTool, type HarnessTool } from "../harness-tool";

/** This seat's product, or a refusal naming it. */
export async function requireProduct(productId: string) {
  const product = await getProduct(productId);
  if (!product) throw new Error(`no product ${productId}`);
  return product;
}

/**
 * Moving a product between clients is portfolio work (AFK-916): an
 * exploration on the product may do it, as a client's exploration can with
 * assign_product; a Do, the ops manager and the product manager may not,
 * so on their surfaces the field is not there at all.
 */
export const explores = (seat: Seat) => seat.todoId === undefined && seat.job === "explore";

/**
 * A product's context as a session in a cell's pod was briefed with it
 * (AFK-6160): the workspace, and the repos in it, where its pod has them, and
 * afk's origin as the runner's way to the hub, which only the runner knows
 * and names at its hello. Moved as its boot was (`podBoot`); where its runner
 * named no way, the origin stays as it is.
 */
export function inPod(text: string, workspace: string, origin: string | null, server: string | null): string {
  return relocate(text, [[workspace, POD.workspace], ...(origin && server ? ([[origin, server]] as [string, string][]) : [])]);
}

/**
 * A product session's own product: its assembled context, and the row's name,
 * goals, icon and prefix — with the client that owns it on an exploration's
 * surface alone.
 */
export function productRecordTools(seat: Seat): HarnessTool[] {
  const { productId, sessionId } = seat;
  const explorer = explores(seat);
  return [
    defTool(
      "get_context",
      "Re-read this session's assembled context: the product with repos, counts, the epics a todo could join (open, and delivered within 14 days) and documents, plus the client's, with the goals whole where the briefing cut them. Fresh on every call.",
      {},
      async () => {
        const text = await assembleProductContext(productId, { epics: true, wholeGoals: true, wikis: servesWikiTools(seat.job) });
        const link = liveLink(sessionId);
        if (!link?.pull) return text;
        return inPod(text, (await requireProduct(productId)).workspacePath, afkOrigin(), link.server);
      },
    ),
    defTool(
      "update_product",
      `Update this product's name, goals — what it must become and the constraints on it — icon, ${explorer ? "the prefix new todos are minted under, and/or the client that owns it" : "and/or the prefix new todos are minted under"}. Goals are refused here on a product with a product manager on: there they are the user's, set from the product screen, and the product manager proposes a change at a sitting. The row stores nothing else: the remote, the PR gate, the run and the architecture stamp are set on a repo (update_repo), and what is true of this codebase goes in the product's documents (create_doc). Unfinished intent goes in todos. Renaming leaves the workspace directory where it is — that name is frozen at creation, so a live checkout never moves under a session.${explorer ? ` ${PRODUCT_MOVE_NOTE}` : ""}`,
      {
        name: productNameSchema.optional(),
        ask: askSchema.optional(),
        icon: iconSchema.optional(),
        todo_prefix: z.string().max(8).optional().describe(PRODUCT_PREFIX_HINT),
        ...(explorer ? { client_id: clientIdSchema.optional() } : {}),
      },
      async ({ name, ask, icon, todo_prefix, ...rest }) => {
        // Only the exploration's schema has the field; a caller on any
        // other surface that sends it anyway is refused, not ignored.
        const client_id = (rest as { client_id?: string }).client_id;
        if (client_id !== undefined && !explorer) {
          throw new Error(PRODUCT_MOVE_REFUSED);
        }
        if (
          name === undefined &&
          ask === undefined &&
          icon === undefined &&
          todo_prefix === undefined &&
          client_id === undefined
        ) {
          throw new Error(
            `nothing to update: pass name, ask, icon${explorer ? ", todo_prefix and/or client_id" : " and/or todo_prefix"}`,
          );
        }
        if (ask !== undefined && (await requireProduct(productId)).rolesOn.includes("product_manager")) {
          throw new Error(GOALS_REFUSED_MESSAGE);
        }
        await requireFreeProductName(productId, name);
        await requireClient(client_id);
        const from = client_id !== undefined ? (await requireProduct(productId)).clientId : undefined;
        // Into another client is a write there, and it changes who reaches
        // whom: only the user moves a product to a client this session
        // does not belong to (AFK-993).
        if (client_id !== undefined && client_id !== from) {
          await requireEdit(await callerFor(sessionId), { productId: null, clientId: client_id }, { what: `Moved this product into client ${client_id}` });
        }
        const p = await updateProduct(productId, { name, ask, icon, todoPrefix: todo_prefix, clientId: client_id });
        if (!p) throw new Error(`no product ${productId}`);
        // Read after the write, and after any move: a product that
        // inherits its client's prefix mints under the new client's now.
        const prefix = await todoPrefixFor(productId);
        return JSON.stringify({
          id: p.id,
          name: p.name,
          ask: p.ask,
          todoPrefix: p.todoPrefix,
          ...(client_id !== undefined
            ? {
                clientId: p.clientId,
                clientName: (await getClient(p.clientId))?.name ?? null,
                movedFrom: from === p.clientId ? null : from,
              }
            : {}),
          // The consequence, not just the setting: what the next todo filed
          // here will be called, and whether that came from this product, its
          // client, or nobody having chosen. todoPrefix above is the override
          // column itself — null while the product inherits — so the resolved
          // one is named apart from it, as it is on every list_products.
          effectiveTodoPrefix: prefix.prefix,
          nextTodoRef: `${prefix.prefix}-${prefix.next}`,
          todoPrefixFrom: prefix.source,
        });
      },
    ),
  ];
}

/** Archiving the product, or restoring it. */
export function archiveProductTools({ productId }: Seat): HarnessTool[] {
  return [
    defTool(
      "archive_product",
      "Archive this product, or restore it. Archiving keeps the record, the documents, the todos and the whole workspace, and stops runs being started — it marks this codebase as no longer maintained, not gone. Restoring is the same call the other way. Nothing here deletes anything.",
      {
        restore: z.boolean().optional().describe("Restore instead of archive (default: false)"),
      },
      async ({ restore }) => {
        const p = await setProductStatus(productId, restore ? "active" : "archived");
        if (!p) throw new Error(`no product ${productId}`);
        return JSON.stringify({ id: p.id, name: p.name, status: p.status });
      },
    ),
  ];
}
