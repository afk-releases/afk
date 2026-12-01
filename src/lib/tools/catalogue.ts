import { z } from "zod";
import { createClient, getClient, listClients, updateClient } from "../store/bound/clients";
import { listDocsForClient } from "../store/bound/docs";
import { nextRefNumber } from "../store/bound/identity";
import { listProducts } from "../store/bound/products";
import { createProductWithWorkspace } from "../product-workspace";
import { kickOffArchitect } from "../architect";
import { callerFor, namesProduct } from "../reach";
import { SLIDE_POINTS_MAX, SLIDE_POINT_MAX } from "../domain/demo-deck";
import { DEFAULT_TODO_PREFIX, normalizeTodoPrefix, resolveTodoPrefix } from "../refs";
import { defTool, type HarnessTool } from "../harness-tool";

/**
 * The catalogue: the durable things a product lives in and among — clients,
 * and the products they own. Shared by every surface that lets an agent
 * create or re-home one, which is why the schemas and guards below are
 * exported rather than private: the store-wide and client surfaces in
 * surfaces.ts each compose a different subset of them.
 */

const ICON_HINT =
  "The product's icon/thumbnail shown in the app: a single emoji, or an https image URL. Pass '' to clear back to the app's default.";

const CLIENT_HINT =
  "Reassign the product to another client (the entity that owns it) — a client id from list_clients. 'personal' is the built-in home for OSS and personal work.";

export const LIST_CLIENTS_DESC =
  "List the clients this session may name — the entities that own products and are worked on behalf of: its own client, the clients of products it reads, and afk's. Its own client comes with the documents of its own (apart from the product docs). The built-in 'personal' client holds OSS and personal work.";

export const PRODUCT_MOVE_REFUSED =
  "client_id is refused here: moving a product into another client is portfolio work, done from an exploration on the product or from a client's exploration (assign_product), never from a Do or a standing role. Nothing was written.";

export const clientIdSchema = z.string().min(1).describe(CLIENT_HINT);

export async function requireClient(clientId: string | undefined) {
  if (clientId !== undefined && !await getClient(clientId)) {
    throw new Error(
      `no client with id ${clientId} — call list_clients for the valid ids`,
    );
  }
}

export const iconSchema = z.string().max(2000).describe(ICON_HINT);

/**
 * A long free-text field that says its own limit, for the fields an agent
 * writes blind and long.
 *
 * Two things beyond the cap itself, both about how a session finds out it
 * overran. The description states the maximum, so the first attempt has a
 * target at all; the rejection names what was sent and how much to cut, so the
 * retry is arithmetic rather than a blind trim. Raw zod `too_big` gives
 * neither — it names only the maximum — and across 24 sessions that cost 58
 * refusals on todo bodies alone, one session taking eight attempts to
 * converge.
 *
 * `label` is the noun the rejection uses ("body is 4488 characters, …"), so it
 * has to read as the field's own name at the call site.
 *
 * Exported because `set_agenda` needs the rejection half of this on a *nested*
 * field, where the description half cannot reach the agent at all — see the
 * note at that tool.
 */
export function cappedText(label: string, max: number) {
  return z.string().max(max, {
    error: (issue) => overrun(label, String(issue.input).length, max),
  });
}

/** The rejection both halves of the house pattern share — and `edit_todo`,
    which checks a body the schema never sees. */
export function overrun(label: string, sent: number, max: number) {
  return `${label} is ${sent} characters, max ${max} — trim ${sent - max}`;
}

/**
 * `cappedText`'s rejection without its statement. A refinement rather than
 * `.max()`, because `.max()` is what publishes `maxLength` in the served
 * schema, and the point of this one is that an agent never reads the number
 * (AFK-389 — see `TODO_BODY_MAX`).
 */
export function guardedText(label: string, max: number) {
  return z.string().check((ctx) => {
    if (ctx.value.length > max) {
      ctx.issues.push({
        code: "custom",
        input: ctx.value,
        message: overrun(label, ctx.value.length, max),
      });
    }
  });
}

/**
 * A slide's points (AFK-469), shared by the product manager's slide tools.
 * Bounded like `guardedText`, by refinement
 * rather than `.max()`, so the served schema names no count or length: the
 * writing rule describes a cold reader, and a number here would become the
 * size the presenter writes to.
 */
export function slidePoints(hint: string) {
  return z
    .array(guardedText("a point", SLIDE_POINT_MAX))
    .check((ctx) => {
      if (ctx.value.length > SLIDE_POINTS_MAX) {
        ctx.issues.push({
          code: "custom",
          input: ctx.value,
          message: `points has ${ctx.value.length} items, max ${SLIDE_POINTS_MAX} — the reader needs fewer, not a longer list`,
        });
      }
    })
    .optional()
    .describe(hint);
}

/**
 * A product's goals: what it must become and the constraints on it (AFK-373).
 * Markdown, at any length — unlike a todo body, this is not pasted whole into
 * every turn: `assembleProductContext` clips what it hands a session (`clip`,
 * `BODY_LIMIT`), so the stored text can run long without inflating every
 * briefing. Still the `ask` column and this field's own name, grown rather
 * than replaced (no new entity) — only what the app calls it to a reader
 * changed, to "Goals".
 */
export const askSchema = z.string().describe(
  "The product's goals — what it must become and the constraints on it. Markdown, at any length. It is the first thing a product session reads and what it grills into todos.",
);

/**
 * Why `update_product` refuses a write to `ask` on a product with a product
 * manager on (AFK-373's *Decided*): goals are the user's there, set from the
 * product screen, and the product manager proposes a change for the user to
 * make at a sitting. Shared between the product-scoped and the store-wide
 * `update_product` so the refusal reads identically from either surface.
 */
export const GOALS_REFUSED_MESSAGE =
  "goals are the user's on a product with a product manager on — set them from the product screen; the product manager proposes a change and the user makes the edit at a sitting";

/**
 * The guard on a todo body — against a document pasted whole into one, and
 * nothing else. It is stated nowhere an agent reads, and sits far above any
 * real body (the longest in the store was 5,304 when it was set), so it never
 * fires on genuine writing and cannot become a target.
 *
 * It was a stated 4000 until AFK-389, kept because AFK-6 wanted it to force a
 * body succinct: a body is pasted whole into every session started on it.
 * AFK-126 measured that a bare number is aimed at, and predicted that a norm
 * beside it would stop that. It did not. Measured off the store on
 * 23 Sep 2026, closed todos by last write: before AFK-126 landed, 267 bodies,
 * median 2,568, 10% within a hundred characters of the cap; after, 390
 * bodies, median 3,537, 29% within a hundred. The commonest body length on
 * the closed board was 3,999, and the trim rejection had fired 989 times
 * across 236 sessions — mostly at close, on the body that records what was
 * absorbed, declined and how the work was verified. So bodies were written to
 * fill the number and then cut to fit it, and what was cut was the record a
 * later session most needs. A thousand tokens was never the cost worth that.
 * See "Writing for agents", the norm lever.
 */
export const TODO_BODY_MAX = 20_000;

/**
 * How long a title may be, kept unstated as the body's guard is (AFK-1353):
 * a todo's, an epic's, an exploration's name and a loose end's draft. It
 * refuses only accidents. Agent-written titles doubled in a month while
 * the schema served `maxLength: 200` — weekly medians of 80 in early
 * September, 150 by October — though few sat at the cap: sessions write the
 * next title like the last ones they read, and never see one truncated. So
 * the lever is what each title field says it is for, and no number is
 * served beside it. See "Writing for agents", the norm lever.
 */
export const TODO_TITLE_MAX = 200;

/**
 * What a todo's headline says, in every field that takes one: add_todo's and
 * update_todo's title, a release Verify finding's, and a loose end's draft on
 * ask_questions (AFK-11260). Until then a defect's title said what was wrong
 * as it is now and other work's the thing and what changes (AFK-3987), so a
 * title's direction hung on a kind afk reads apart from the filer: a problem
 * stated as fact on a todo read as a feature read as wanted behaviour, and
 * agents' todo reads carry no kind at all. A title that opens with the
 * work's verb carries its direction in its words, whatever the kind and
 * wherever it shows, as human teams title tasks.
 */
export const TODO_TITLE_SAYS =
  'the work to be done, opening with its verb, and where something is wrong now, what is wrong, as in "Fix query_history failing on the hub"';

/**
 * A todo title. One definition across the same call sites as the body, and
 * until AFK-133 it carried no prose at all — a bare `z.string()` whose only
 * signal to an agent was the cap.
 *
 * It says what a title is for — the headline its row on Plan shows — because
 * a field that says only "one line" is filled to whatever the line will
 * hold (AFK-1353). It also has to make "plain text" mean something. A model
 * that files `&quot;` believes it is writing plain text, so the words alone are
 * the self-assessed bar "Writing for agents" warns does no work; naming where
 * the title is shown is what makes it checkable, because a row is a rendered
 * surface and the words on it are the words as sent (AFK-133).
 *
 * Positively framed on purpose: neither the forbidden form nor a length is
 * named, since a prohibition drags the behaviour it bans into context and a
 * number becomes the target.
 */
export const TODO_TITLE_HINT = `The todo's headline, as the row on Plan shows it, in plain text, written as it should read there: ${TODO_TITLE_SAYS}. How, where, and how you'll know it's done belong in the body.`;

/** An epic's title, in the same register as a todo's (AFK-1353). */
export const EPIC_TITLE_HINT =
  "The epic's headline, as Plan shows it: the deliverable that the todos in it add up to, in plain text, written as it should read there. Why, how and the plan belong in the body and your plan.";

/** An exploration's name, in the same register as a todo's (AFK-1353). */
export const EXPLORATION_TITLE_HINT =
  "This exploration's headline, as the Activity card shows it: what it is about, in plain text, written as it should read there. What the exploration filed or found is on the record already.";

/**
 * A document's title, guarded like a todo's and served without its number
 * (AFK-1359). Doc titles never bunched at the 120 they served, but a stated
 * number is still a target, so this bound is unstated too.
 */
export const DOC_TITLE_MAX = 120;

/** A document's title, in the same register as a todo's (AFK-1359). */
export const DOC_TITLE_HINT =
  "The document's title, as the Docs tree shows it: what it covers, in plain text, written as it should read there. The detail goes in content.";

/** Required for create_doc, optional for update_doc; `.describe()` last, as `todoTitleSchema` does. */
export function docTitleSchema(optional?: false): z.ZodString;
export function docTitleSchema(optional: true): z.ZodOptional<z.ZodString>;
export function docTitleSchema(optional = false) {
  const title = guardedText("title", DOC_TITLE_MAX).min(1);
  return (optional ? title.optional() : title).describe(DOC_TITLE_HINT);
}

/**
 * A document's description (AFK-1970), bounded as a title is, by refinement,
 * so the served schema names no length to write up to.
 */
export const DOC_DESCRIPTION_MAX = 200;

/** What a description is for, as create_doc and update_doc say it. */
export const DOC_DESCRIPTION_HINT =
  "One line on what the document covers, in plain text: list_docs and search_docs show it beside the title, so a session can tell which document answers its question without opening it, and the Docs tree shows it under the title. Say what a reader finds in it, not what changed or why it was written. Every document in a product's or a client's tree carries one.";

/** Optional on create_doc and update_doc; a line break folds to a space. */
export function docDescriptionSchema() {
  return guardedText("description", DOC_DESCRIPTION_MAX).optional().describe(DOC_DESCRIPTION_HINT);
}

/**
 * Required for the tool that files a todo, optional for the one that edits it.
 * `hint` names the title being written, a todo's unless said otherwise.
 *
 * **Overloaded rather than left to the boolean alone**, and the reason is a
 * type error that stood on main. A single signature returns
 * `ZodString | ZodOptional<ZodString>` whatever the argument was, because the
 * value of a parameter cannot narrow a return type — so `z.infer` gave *both*
 * call sites `string | undefined`, and `add_todo`, where a title is required,
 * handed its handler a title it could not prove was there. The overloads say
 * which shape each caller asked for.
 */
export function todoTitleSchema(optional?: false, hint?: string): z.ZodString;
export function todoTitleSchema(optional: true, hint?: string): z.ZodOptional<z.ZodString>;
export function todoTitleSchema(optional = false, hint = TODO_TITLE_HINT) {
  const title = titleText();
  // `.describe()` last, as `todoBodySchema` does, and for a reason worth
  // stating: `.optional()` returns a fresh wrapper that inherits nothing, so
  // describing the inner string leaves update_todo's argument with no prose at
  // all. Same class of silence as the nested-argument trap in "Writing for
  // agents" — zod accepts it, and only the served schema says so.
  return (optional ? title.optional() : title).describe(hint);
}

/** A title of any kind, bare of prose: guarded, never `.max()` (AFK-1353). */
export function titleText() {
  return guardedText("title", TODO_TITLE_MAX).min(1);
}

/**
 * A todo body, with `hint` naming what this particular field is for. One
 * definition because there are four call sites — add_todo twice (the
 * session's own product and the side door onto another), update_todo and an
 * epic's body — and a limit copied four times is a limit that drifts. The
 * hint carries no number: see `TODO_BODY_MAX`.
 */
export function todoBodySchema(hint: string) {
  return guardedText("body", TODO_BODY_MAX).optional().describe(hint);
}

/**
 * A product's name. Three call sites — create_product, the store-wide
 * update_product, and the one a product session gets — and the cap was written
 * out at each of them (AFK-42). Bare of a description: every tool that takes
 * it already says what it is naming, and 80 characters is not a limit an agent
 * writes its way into.
 */
export const productNameSchema = z.string().min(1).max(80);

export async function requireFreeProductName(productId: string, name: string | undefined) {
  if (
    name !== undefined &&
    (await listProducts()).some(
      (p) => p.id !== productId && p.name.toLowerCase() === name.trim().toLowerCase(),
    )
  ) {
    throw new Error(`a product named "${name.trim()}" already exists`);
  }
}

/**
 * The prefix each of these products actually mints under, and which rung of
 * the chain chose it — spliced onto whatever a `list_products` already says.
 *
 * Both halves, always. A product row carries `todoPrefix` as its own override
 * or null, and that null is the trap AFK-22 was filed for: it reads as "no
 * prefix" when it means "inherits", so a session concludes one client means
 * one scope and reasons about a rotation that was never going to touch it.
 * `todoPrefixFrom` is the half that cannot be inferred from the string — AFK
 * and LH look alike, and only the source says which survives a client's
 * rotation.
 *
 * One `listClients()` read for the whole list rather than `todoPrefixFor` per
 * row, which would be a query per product and a counter lookup nobody asked
 * for: a listing answers "what scope is this in", not "what is the next ref".
 */
export async function withEffectiveTodoPrefix<
  T extends { todoPrefix: string | null; clientId: string },
>(products: T[]): Promise<(T & { effectiveTodoPrefix: string; todoPrefixFrom: string })[]> {
  const byClient = new Map((await listClients()).map((c) => [c.id, c.todoPrefix]));
  return products.map((p) => {
    const { prefix, source } = resolveTodoPrefix(p.todoPrefix, byClient.get(p.clientId));
    return { ...p, effectiveTodoPrefix: prefix, todoPrefixFrom: source };
  });
}

/* Creation tools — capability parity: agents create these like humans do.
   The client-scoped surface bakes its clientId in; store-wide passes ids. */

/** Shared wording: the one thing anyone needs to know before choosing one. */
export const TODO_PREFIX_HINT =
  "The prefix this client's todos are minted under — 2–8 letters, e.g. GLOB gives GLOB-1, GLOB-2. Omit for the default, TODO. Refs already minted don't change, so setting a new one rotates rather than renames: nothing already written stops resolving.";

export function createClientTool(): HarnessTool {
  return defTool(
    "create_client",
    "Create a client — an entity that owns products and is worked on behalf of. Names are unique (case-insensitive).",
    {
      name: z.string().min(1).max(80),
      todo_prefix: z.string().max(8).optional().describe(TODO_PREFIX_HINT),
    },
    async ({ name, todo_prefix }) => {
      if ((await listClients()).some((c) => c.name.toLowerCase() === name.toLowerCase())) {
        throw new Error(`a client named "${name}" already exists`);
      }
      return JSON.stringify(await createClient(name.trim(), todo_prefix));
    },
  );
}

/**
 * Rename this session's client, or set the prefix its todos are minted under
 * (TODO-121). Fixed to the attached client rather than taking an id: a client
 * session's scope is its client, and a rename of somebody else's is not
 * something this altitude is for.
 */
export function updateClientTool(clientId: string): HarnessTool {
  return defTool(
    "update_client",
    "Update this client: the name, and/or the prefix new todos are minted under. Only the fields passed change; pass an empty todo_prefix to go back to the default.",
    {
      name: z.string().min(1).max(80).optional(),
      todo_prefix: z.string().max(8).optional().describe(TODO_PREFIX_HINT),
    },
    async ({ name, todo_prefix }) => {
      if (name === undefined && todo_prefix === undefined) {
        throw new Error("nothing to update: pass name and/or todo_prefix");
      }
      if (name !== undefined && (await listClients()).some(
        (c) => c.id !== clientId && c.name.toLowerCase() === name.trim().toLowerCase(),
      )) {
        throw new Error(`a client named "${name.trim()}" already exists`);
      }
      const client = await updateClient(clientId, {
        name: name?.trim(),
        todoPrefix: todo_prefix,
      });
      if (!client) throw new Error(`no client ${clientId}`);
      const prefix = client.todoPrefix ?? DEFAULT_TODO_PREFIX;
      return JSON.stringify({
        id: client.id,
        name: client.name,
        todoPrefix: client.todoPrefix,
        // What the next todo under a product that inherits this will be
        // called — the consequence of the change, not just the change.
        nextRef: `${prefix}-${await nextRefNumber(prefix)}`,
      });
    },
  );
}

const PRODUCT_DESC =
  "a codebase and the unfinished intent behind it: a workspace of repos, a ranked todo list, documents of its own. Creating one scaffolds the workspace — by default with one empty repo named after the product, so the first session can start; `repos` lists the repos to start with instead. A product with nothing in it but goals is a brief — that is where work begins";

async function doCreateProduct(
  name: string,
  ask: string,
  clientId: string | undefined,
  todoPrefix: string | undefined,
  sessionId: string | null | undefined,
  repos: StartingRepoArg[] | undefined,
): Promise<string> {
  await requireFreeProductName("", name);
  await requireClient(clientId);
  // Before the scaffold, not after: createProductWithWorkspace clones repos
  // onto disk, and a prefix rejected on the way out would leave that workspace
  // standing with nothing owning it.
  const prefix = todoPrefix ? normalizeTodoPrefix(todoPrefix) : null;
  const product = await createProductWithWorkspace(name, {
    ask,
    clientId,
    todoPrefix: prefix,
    creatorSessionId: sessionId ?? null,
    repos: repos?.map((r) => ({ name: r.name, url: r.url })),
    kickOff: kickOffArchitect,
  });
  const client = await getClient(product.clientId);
  const resolved = resolveTodoPrefix(product.todoPrefix, client?.todoPrefix);
  return JSON.stringify({
    id: product.id,
    name: product.name,
    clientId: product.clientId,
    workspacePath: product.workspacePath,
    repos: product.repos.map((r) => r.name),
    // What its todos will be called, and whether that was this product's own
    // choice or the client's — the same pair every other readout carries.
    effectiveTodoPrefix: resolved.prefix,
    todoPrefixFrom: resolved.source,
  });
}

/* The product-level counterpart to TODO_PREFIX_HINT, in two tails off one
   sentence: creating a product has nothing to clear, updating one does. Shared
   so the three surfaces that can set an override describe it identically. */
const PRODUCT_PREFIX_BASE =
  "Override the client's prefix for this product's todos — 2–8 letters, e.g. AFK gives AFK-1, AFK-2.";

export const NEW_PRODUCT_PREFIX_HINT = `${PRODUCT_PREFIX_BASE} Omit to inherit the client's, which is the normal case.`;

export const PRODUCT_PREFIX_HINT = `${PRODUCT_PREFIX_BASE} Pass '' to go back to inheriting the client's. Refs already minted don't change, so this rotates rather than renames: nothing already written stops resolving.`;

/**
 * What a product starts with (AFK-17): add_repo's arguments, as a list. Its
 * absence is the scaffold, and `[]` is a product created to hold repos that
 * are not added yet.
 */
const startingReposSchema = z
  .array(
    z.object({
      name: z.string().min(1).max(64).describe("The repo directory inside the workspace, e.g. 'api'"),
      url: z.string().max(500).optional().describe("Clone this remote instead of starting empty"),
    }),
  )
  .max(20)
  .optional()
  .describe(
    "The repos this product starts with, each as add_repo takes it: cloned from url, or `git init`ed without one. Omit for one empty repo named after the product — right for a new codebase. Pass [] for none, when the product is being made to hold repos you will add yourself. A repo that fails to clone leaves the product standing and that repo uncloned; adding it again retries it.",
  );

type StartingRepoArg = { name: string; url?: string };

/**
 * `sessionId` is the session calling, where the surface has one: the product
 * records it as its creator, which is what an exploration's yield reads
 * (AFK-148). The HTTP side door has none, and says so by passing nothing.
 */
export function createProductTool(fixedClientId?: string, sessionId?: string | null): HarnessTool {
  const fields = {
    name: productNameSchema,
    ask: askSchema.optional(),
    todo_prefix: z.string().max(8).optional().describe(NEW_PRODUCT_PREFIX_HINT),
    repos: startingReposSchema,
  };
  if (fixedClientId) {
    return defTool(
      "create_product",
      `Create a product owned by this client — ${PRODUCT_DESC}.`,
      fields,
      ({ name, ask, todo_prefix, repos }) =>
        doCreateProduct(name, ask ?? "", fixedClientId, todo_prefix, sessionId, repos),
    );
  }
  return defTool(
    "create_product",
    `Create a product — ${PRODUCT_DESC}. Owned by client_id ('personal' if omitted).`,
    { ...fields, client_id: z.string().min(1).optional() },
    ({ name, ask, client_id, todo_prefix, repos }) =>
      doCreateProduct(name, ask ?? "", client_id, todo_prefix, sessionId, repos),
  );
}

/**
 * `list_clients`, for the store-wide front door, an exploration on a product
 * and a client's exploration: the ids update_product's client_id takes. A
 * product session sees clients otherwise only as the owners list_products
 * names, and its own client may own nothing else yet.
 *
 * A session is named a client only where it may be named one of its
 * products (`namesProduct`), or it is its own, and is handed a client's
 * documents only for its own client, afk's sessions included: they read
 * another client's tree with list_docs, which logs the read (AFK-3831). The
 * front door, with no session, lists every client with its documents.
 */
export function listClientsTool(sessionId?: string | null, ownProductId?: string): HarnessTool {
  return defTool("list_clients", LIST_CLIENTS_DESC, {}, async () => {
    const [caller, clients, products] = await Promise.all([callerFor(sessionId, ownProductId), listClients(), listProducts()]);
    const own = (clientId: string) => caller.kind === "anyone" || clientId === caller.clientId;
    const named = new Set(products.filter((p) => namesProduct(caller, p)).map((p) => p.clientId));
    return JSON.stringify(
      await Promise.all(
        clients
          .filter((c) => own(c.id) || named.has(c.id))
          .map(async (c) => (own(c.id) ? { ...c, docs: await listDocsForClient(c.id) } : c)),
      ),
      null,
      2,
    );
  });
}
