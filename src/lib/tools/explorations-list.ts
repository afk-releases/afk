import { z } from "zod";
import { getProduct } from "../store/bound/products";
import { getSession } from "../store/bound/sessions";
import { DATED_PAGE, explorationsByDate, PROMPT_OPENING } from "../explorations";
import { isPlatformProduct, readsByDate } from "../history/reach";
import { callerFor, mayRead, placeOf, placeOfRow, reachRefusal, type Caller } from "../reach";
import { decodeSessionCursor, encodeSessionCursor } from "../session-pages";
import { defTool, type HarnessTool } from "../harness-tool";
import { WINDOW_TIME, windowIso } from "./window-instant";

/**
 * `list_explorations` (AFK-10237): a product's explorations over a window,
 * each with what it filed and drew, so a reader finds them without calling
 * read_todo on every ref. Served to explorations and roles alone, on every
 * product (`readsByDate`), and its call refuses any other seat again. It
 * records no finding: what each one found is read_session's and
 * query_history's to show.
 */

export const LIST_EXPLORATIONS_DESCRIPTION = `List a product's explorations active at any point in a window: those started before \`until\` and last active after \`since\`, so one that worked right through the window is listed and one active only before it is not. Newest first by when each started, ${DATED_PAGE} to a page; \`before\` in the answer reads the page before. Each comes with its ref, title, the opening of its prompt (its first ${PROMPT_OPENING} characters), \`createdAt\`, \`lastActivityAt\` and \`place\`, where it stands as the Explorations screen sorts it (open, delivering or done). Then what it made: \`filed\`, the todos it filed with ref, title, state and outcome, and \`product\` where one is on another product; \`epics\` it created; \`documents\`, the plans, records and drafts it still holds, by id, title and kind; and \`designs\` it drew, by id and title. What it filed or drew under a product you can't read is only counted, as \`hiddenFiled\`, \`hiddenEpics\` and \`hiddenDesigns\`. It reads this product unless \`product_id\` names another this session reaches; one it doesn't reach, an archived one, and, from any product but afk's own, afk's own, are refused. It says nothing of what an exploration found: read_session reads its conversation.`;

const REFUSED =
  "list_explorations serves explorations and roles, not a Do, a Verify, a Chat or a pass. An exploration on this product can list them, and read_todo reads an exploration by its ref.";

const AFK_OWN =
  "afk's own explorations are listed only to afk's own sessions: their prompts and what they filed carry every client's work.";

/** A window's start or end as the store compares it, refused in the one wording every history-by-date tool uses (AFK-10471). */
function windowOf(value: string, name: string): string {
  try {
    return windowIso(value, name);
  } catch (e) {
    throw new Error(`list_explorations: ${(e as Error).message}`);
  }
}

export function listExplorationsTools(opts: { productId: string; sessionId: string }): HarnessTool[] {
  return [
    defTool(
      "list_explorations",
      LIST_EXPLORATIONS_DESCRIPTION,
      {
        since: z.string().describe(`The window's start, an ISO date or time (${WINDOW_TIME})`),
        until: z.string().optional().describe(`The window's end, an ISO date or time (${WINDOW_TIME}); now where left out`),
        product_id: z.string().min(1).optional().describe("The product whose explorations to list, by id; this session's own where left out"),
        before: z.string().min(1).optional().describe("The `before` a previous page gave, to read the page before it"),
      },
      async ({ since, until, product_id, before }) => {
        const [self, own] = await Promise.all([getSession(opts.sessionId), getProduct(opts.productId)]);
        if (!self || !own) throw new Error("list_explorations: this session is not known to afk");
        if (!readsByDate(self.job)) throw new Error(REFUSED);
        const window = { since: windowOf(since, "since"), until: until === undefined ? null : windowOf(until, "until") };
        const caller = await callerFor(opts.sessionId);
        const productId = product_id ?? opts.productId;
        const what = `List explorations on product ${productId}`;
        // Reach first, as read_todo checks it (AFK-2404): a product nothing
        // answers to is refused as one out of reach is.
        const product = productId === own.id ? own : await getProduct(productId);
        if (!product || !(await mayRead(caller, await placeOf({ productId }), { what }))) {
          throw new Error(`list_explorations: ${reachRefusal(`product ${productId}`)}`);
        }
        if (isPlatformProduct(product) && !isPlatformProduct(own)) throw new Error(`list_explorations: ${AFK_OWN}`);
        if (product.status !== "active") throw new Error(`list_explorations: ${product.name} is archived, and an archived product's explorations leave the list as they leave the Explorations screen`);
        const cursor = before === undefined ? null : decodeSessionCursor(before);
        if (before !== undefined && !cursor) throw new Error("list_explorations: `before` is not a token a page of this tool gave");
        const page = await explorationsByDate({
          productId,
          ...window,
          before: cursor,
        });
        const seen = await readsOf(caller, page.explorations.flatMap((x) => [...x.filed, ...x.epics].map((m) => m.productId)), what);
        // A design it only versioned may be another owner's: listed where the reader reads that owner, as the details pane cuts them.
        const designs = new Map(
          await Promise.all(
            page.explorations.flatMap((x) => x.designs).map(async (d) => [d.id, await mayRead(caller, await placeOfRow(d), { what })] as const),
          ),
        );
        const names = new Map<string, string>();
        const nameOf = async (id: string) => {
          if (!names.has(id)) names.set(id, (await getProduct(id))?.name ?? id);
          return names.get(id)!;
        };
        const elsewhere = async (id: string) => (id === productId ? {} : { product: await nameOf(id) });
        const explorations = await Promise.all(
          page.explorations.map(async (x) => {
            const filed = x.filed.filter((t) => seen.has(t.productId));
            const epics = x.epics.filter((e) => seen.has(e.productId));
            const drawn = x.designs.filter((d) => designs.get(d.id));
            return {
              ref: x.ref,
              sessionId: x.id,
              title: x.title,
              prompt: x.prompt,
              createdAt: x.createdAt,
              lastActivityAt: x.lastActivityAt,
              place: x.place,
              filed: await Promise.all(filed.map(async (t) => ({ ref: t.ref, ...(await elsewhere(t.productId)), title: t.title, state: t.state, outcome: t.outcome }))),
              ...(x.filed.length > filed.length ? { hiddenFiled: x.filed.length - filed.length } : {}),
              epics: await Promise.all(epics.map(async (e) => ({ ref: e.ref, ...(await elsewhere(e.productId)), title: e.title }))),
              ...(x.epics.length > epics.length ? { hiddenEpics: x.epics.length - epics.length } : {}),
              documents: x.documents,
              designs: drawn.map((d) => ({ id: d.id, title: d.title })),
              ...(x.designs.length > drawn.length ? { hiddenDesigns: x.designs.length - drawn.length } : {}),
            };
          }),
        );
        return JSON.stringify(
          {
            product: product.name,
            explorations,
            ...(page.before ? { before: encodeSessionCursor(page.before) } : {}),
          },
          null,
          2,
        );
      },
    ),
  ];
}

/** The products among these the caller reads, each asked once. */
async function readsOf(caller: Caller, productIds: string[], what: string): Promise<Set<string>> {
  const unique = [...new Set(productIds)];
  const reads = await Promise.all(unique.map(async (id) => [id, await mayRead(caller, await placeOf({ productId: id }), { what })] as const));
  return new Set(reads.filter(([, ok]) => ok).map(([id]) => id));
}
