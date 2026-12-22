import { callerFor, namesProduct, placeOf, requireEdit } from "../reach";
import { z } from "zod";
import { listDocsForClient, listProductsWithDocs } from "../store/bound/docs";
import { getProduct, todoPrefixFor, updateProduct } from "../store/bound/products";
import {
  askSchema,
  clientIdSchema,
  createClientTool,
  createProductTool,
  GOALS_REFUSED_MESSAGE,
  iconSchema,
  listClientsTool,
  PRODUCT_PREFIX_HINT,
  productNameSchema,
  requireClient,
  requireFreeProductName,
  updateClientTool,
  withEffectiveTodoPrefix,
} from "./catalogue";
import {
  CONTENT_HINT,
  docsSurface,
  explorationDocsTools,
  LINKING,
  LIST_SHAPE,
  PLACEMENT,
  REACH_HINT,
  SEARCH_FIRST,
  SEARCH_RESULTS,
  searchDocs,
} from "./docs";
import { explorationSessionTools } from "./exploration";
import { queueTools } from "./queue";
import type { SessionHooks, TodosInFlight } from "../session-channels";
import { sideDoorTools } from "./side-door";
import { defTool, type HarnessTool } from "../harness-tool";
import { researchTools } from "./research";
import { repoRelocationTools } from "./repos";
import { agendaTools } from "./agenda";
import { askQuestionsTool, sessionProposes } from "./questions";
import { withdrawQuestionsTools } from "./withdraw-questions";
import { afkDocsTools } from "./afk-docs";
import type { AskQuestions } from "../question-types";

/**
 * The finished surfaces: the tool sets handed whole to a server, as opposed
 * to the ingredients in docs.ts and catalogue.ts. The store-wide set
 * (docsTools) is served over the HTTP MCP endpoint to outside sessions
 * (app/api/mcp/route.ts); an in-app client session gets the scoped set
 * (clientDocsTools) as an in-process SDK MCP server (docs-mcp.ts). A session
 * on a product gets the harness surface instead — harness-mcp.ts — because a
 * product is a workspace and a todo list as much as a document tree.
 */

/**
 * Shared wording for the prefix pair every listing carries. Spelt out on each
 * tool rather than left to be inferred, because the whole point is that
 * `effectiveTodoPrefix` alone is misreadable: the source is the half that says
 * whether a client rotation would move it.
 */
const PREFIX_READOUT =
  "Each row also contains effectiveTodoPrefix — the prefix that product's todos are minted under — and todoPrefixFrom, which shows who chose it: 'product' is the product's own override (a client rotation leaves it alone), 'client' is inherited from the owning client, 'default' is nobody having chosen. The raw todoPrefix column is the override itself, null when the product inherits.";

/**
 * The store-wide surface: no own altitude at all, which is the one thing that
 * still makes a surface differ. Its listing is `list_products`, and its
 * `create_doc` has no default owner, so one must be named.
 */
const storeDocs = docsSurface({
  search: {
    description: `Free-text search across every document in the store — every product, every client, every todo's attachments (titles and content). Narrow it to one owner with product_id, client_id or todo_id. ${SEARCH_RESULTS}.`,
    hits: async (query) => await searchDocs(query),
  },
  create: {
    description: `Create a document under a product (product_id), in a client's own tree (client_id), or attached to a todo (todo_id) — exactly one of the three, because this surface sits above every altitude and so has no default. ${PLACEMENT} ${SEARCH_FIRST} ${CONTENT_HINT} ${LINKING}`,
  },
});

/**
 * Store-wide surface: every product, addressed by id. `inFlight` is how its
 * side door sees live sessions — `list_todos`' marker and `update_todo`'s
 * refusal to schedule a todo somebody is on (AFK-417) — injected by the route
 * that serves it, because this module cannot import the manager (AFK-92).
 */
export function frontDoorTools(inFlight?: TodosInFlight): HarnessTool[] {
  return [
    defTool(
      "list_products",
      `List every product in the store, each with its documents (id, title, folder, updatedAt). The starting point for any docs work — use the ids it returns with the other tools. ${PREFIX_READOUT}`,
      {},
      async () => JSON.stringify(await withEffectiveTodoPrefix(await listProductsWithDocs()), null, 2),
    ),
    storeDocs.search,
    storeDocs.read,
    storeDocs.create!,
    storeDocs.update,
    storeDocs.move,
    storeDocs.edit,
    storeDocs.delete,
    // This surface assembles by name rather than taking `.all`, so the asset
    // pair has to be named too. It matters most here: an outside session with a
    // Playwright screenshot reaches the store through this endpoint and nothing
    // else.
    storeDocs.addAsset,
    storeDocs.readAsset,
    listClientsTool(),
    defTool(
      "update_product",
      `Update a product's attributes: name, goals — what it must become and the constraints on it — icon, owning client, and/or the prefix new todos are minted under. Only the fields passed change. Goals are refused here on a product with a product manager on: there they are the user's, set from the product screen, and the product manager proposes a change at a sitting. Renaming leaves the workspace directory where it is — that name is frozen at creation, so a live checkout never moves under a session.`,
      {
        product_id: z.string().min(1),
        name: productNameSchema.optional(),
        ask: askSchema.optional(),
        icon: iconSchema.optional(),
        client_id: clientIdSchema.optional(),
        todo_prefix: z.string().max(8).optional().describe(PRODUCT_PREFIX_HINT),
      },
      async ({ product_id, name, ask, icon, client_id, todo_prefix }) => {
        if (
          name === undefined &&
          ask === undefined &&
          icon === undefined &&
          client_id === undefined &&
          todo_prefix === undefined
        ) {
          throw new Error(
            "nothing to update: pass name, ask, icon, client_id and/or todo_prefix",
          );
        }
        if (ask !== undefined) {
          const existing = await getProduct(product_id);
          if (!existing) throw new Error(`no product with id ${product_id}`);
          if (existing.rolesOn.includes("product_manager")) {
            throw new Error(GOALS_REFUSED_MESSAGE);
          }
        }
        await requireFreeProductName(product_id, name);
        await requireClient(client_id);
        const product = await updateProduct(product_id, {
          name,
          ask,
          icon,
          clientId: client_id,
          todoPrefix: todo_prefix,
        });
        if (!product) throw new Error(`no product with id ${product_id}`);
        // Resolved after the write, and after any re-homing: moving a product to
        // another client changes which prefix it inherits, so the answer to
        // "what will its next todo be called" is only true of the row as it now
        // stands.
        const prefix = await todoPrefixFor(product.id);
        return JSON.stringify({
          ...product,
          effectiveTodoPrefix: prefix.prefix,
          todoPrefixFrom: prefix.source,
          nextTodoRef: `${prefix.prefix}-${prefix.next}`,
        });
      },
    ),
    createClientTool(),
    createProductTool(),
    // No second list_products: this surface has its own, above, and two tools
    // sharing a name leaves one of them unreachable behind the dispatcher's
    // `find` while still being advertised in tools/list.
    // No session id: this surface is served over HTTP to outside sessions and
    // is stateless by design, so a todo filed here records an agent and no
    // more. Which is the honest answer — there is no session row to name.
    ...sideDoorTools(undefined, undefined, inFlight).filter((t) => t.name !== "list_products"),
  ];
}

/** The front door with no liveness — what a test reads the surface by. */
export const docsTools: HarnessTool[] = frontDoorTools();

/**
 * The reads a client surface serves only with a session behind it: the open
 * web, through a research session that holds no data (AFK-1007), and afk's
 * own documents as the release carries them (AFK-14643), an exploration's
 * here, which its call checks again.
 */
function sessionReads(sessionId: string): HarnessTool[] {
  return [...researchTools(sessionId), ...afkDocsTools({ sessionId })];
}

/**
 * The surface an in-app client session gets: the client's own docs tree
 * (independent of its products' docs), plus a listing of the products the
 * client owns.
 *
 * "Scoped to one client" used to mean it could write nowhere else. It now
 * means only that a `create_doc` naming no owner lands in the client's tree
 * and that `list_docs` defaults to it — which is what the scoping was for.
 * Writing a product's document from here is the case AFK-19 was filed
 * over: a session assembling a doc set at the client altitude, whose
 * documents belong one rung down.
 *
 * With a session, which is every in-app client session, the surface is an
 * exploration's: its own listing and search cover that session's documents
 * beside the client's tree (AFK-156), and it can name itself and end itself
 * as a product's exploration can (AFK-175). Without one it is the client's
 * tree alone.
 */
export function clientDocsTools(
  clientId: string,
  sessionId?: string | null,
  /** How the session answers as the origin of a todo it filed; without it `answer_questions` is not served. */
  hooks?: SessionHooks,
  /** How the side door sees live sessions — see `frontDoorTools`. */
  inFlight?: TodosInFlight,
  /** How the session puts a question on its card; without it neither `ask_questions` nor `set_agenda` is served. */
  ask?: AskQuestions,
): HarnessTool[] {
  // The client surface interleaves its non-doc tools between list_docs (which
  // opens the surface) and the rest of the doc CRUD, so the canonical order
  // is split rather than spread whole.
  const [listDocsTool, ...docCrud] = sessionId
    ? explorationDocsTools({ clientId }, sessionId)
    : docsSurface({
        list: {
          description: `List this client's own documents — independent of product docs. ${LIST_SHAPE} The starting point for any docs work — use the ids it returns with the other tools. ${REACH_HINT}`,
          docs: async () => await listDocsForClient(clientId),
        },
        search: {
          description: `Free-text search over this client's own documents (titles and content). ${REACH_HINT} ${SEARCH_RESULTS}.`,
          hits: async (query) => await searchDocs(query, { clientId }),
        },
        create: {
          description: `Create a document, in this client's own tree unless you name another owner — product_id for a document that is canonical for one codebase, todo_id to attach it to a piece of intent. ${PLACEMENT} ${SEARCH_FIRST} ${CONTENT_HINT} ${LINKING}`,
          defaultOwner: { clientId },
        },
        defaultDesignOwner: { clientId },
      }).all;

  return [
    listDocsTool,
    defTool(
      "list_products",
      // The readout matters most here: this is the surface that can rotate a
      // client's prefix, and it is the one that cannot otherwise see which of
      // that client's products would sit still through it.
      `List this client's products, each with the owning client (clientId, clientName) and the documents (id, title, folder, updatedAt), and afk's own, where you may file a defect you find in afk, without its documents.${sessionId ? " Read afk's documents with read_afk_docs, as this installation's release carries them." : ""} The id source for add_todo, and for the product_id that create_doc / move_doc take to place a document in a product's tree. ${PREFIX_READOUT} Read it before update_client changes a prefix: a product with its own override does not move.`,
      {},
      // Cut to what the session may name, and a product's documents to what it reads (AFK-3831).
      async () => {
        const [caller, products] = await Promise.all([callerFor(sessionId), listProductsWithDocs()]);
        const reads = (id: string) => caller.kind === "anyone" || caller.platform || caller.read.has(id);
        const named = products.filter((p) => namesProduct(caller, p)).map((p) => (reads(p.id) ? p : { ...p, docs: [] }));
        return JSON.stringify(await withEffectiveTodoPrefix(named), null, 2);
      },
    ),
    listClientsTool(sessionId),
    createClientTool(),
    updateClientTool(clientId),
    ...(sessionId ? sessionReads(sessionId) : []),
    createProductTool(clientId, sessionId),
    defTool(
      "assign_product",
      `Move a product into a client. A product is owned by exactly one client; this changes only that ownership (the product with workspace, todos and docs is untouched, and just appears under the new client). A session writes only in its own client, so a move into another client, which changes whose work the sessions reach, is refused here and is the user's (ADR 0074). Take product ids from list_products and client ids from list_clients.`,
      {
        product_id: z.string().min(1),
        client_id: z
          .string()
          .min(1)
          .optional()
          .describe(
            "The client to move the product into; omit to move it into this session's client",
          ),
      },
      async ({ product_id, client_id }) => {
        const target = client_id ?? clientId;
        await requireClient(target);
        // The widest write there is: it changes who reaches whom (AFK-993).
        const who = await callerFor(sessionId);
        await requireEdit(who, await placeOf({ productId: product_id }), { what: `Moved product ${product_id}` });
        await requireEdit(who, { productId: null, clientId: target }, { what: `Moved a product into client ${target}` });
        const product = await updateProduct(product_id, { clientId: target });
        if (!product) {
          throw new Error(
            `no product with id ${product_id} — call list_products for the valid ids`,
          );
        }
        return JSON.stringify({
          id: product.id,
          name: product.name,
          clientId: product.clientId,
        });
      },
    ),
    // Splitting a product is portfolio work, so the repo move is here too.
    ...repoRelocationTools({ sessionId }),
    ...docCrud,
    // A client is where an ask arrives in client language, so the todo side
    // door belongs here too — with no own product, since a client has none.
    // No second list_products: this surface already has one.
    ...sideDoorTools(undefined, sessionId, inFlight).filter(
      (t) => t.name !== "list_products",
    ),
    ...(sessionId ? explorationSessionTools(sessionId, hooks, undefined, "explore") : []),
    // Why a product's work waits (AFK-14642), product_id named: the handler serves an exploration alone.
    ...(sessionId ? queueTools({ sessionId }) : []),
    // Its briefing has it put decisions on cards and grill (AFK-2019), as a
    // product's exploration does. Where its person isn't in its turn, its
    // questions are stored at its client (AFK-8606), so it takes back what
    // it stored as a product's session does.
    ...(sessionId && ask ? [...agendaTools(), askQuestionsTool(ask, undefined, sessionProposes(sessionId)), ...withdrawQuestionsTools({ clientId }, sessionId)] : []),
  ];
}
