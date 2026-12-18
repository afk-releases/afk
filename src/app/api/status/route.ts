import { NextResponse } from "next/server";
import { listClients } from "@/lib/store/bound/clients";
import { demoCuesFor } from "@/lib/store/bound/decks";
import { knownTodoPrefixes } from "@/lib/store/bound/identity";
import { listProductsWithContext } from "@/lib/store/bound/products";
import { currentQueueStatus } from "@/lib/ready-sweep";
import { liveSessions } from "@/lib/live-sessions";
import { workingCount } from "@/lib/working";
import { chromeInbox, freshenInboxSummary, INBOX_SETTLE_MS } from "@/lib/inbox";
import { explorationsWaitingOn } from "@/lib/explorations-waiting";
import { onHub } from "@/lib/hub";
import { personFrom, personIdOf } from "@/lib/sign-in";
import { hubReleaseChrome, hubReleaseSummary } from "@/lib/release-train";
import { limitStatuses } from "@/lib/limit-status";
import { accountBudgetStatuses } from "@/lib/account-budgets";
import type { AppStatus, ReleaseChrome, ReleaseSummary } from "@/lib/domain/chrome-status";
import { isLiveStatus } from "@/lib/domain/sessions";
import { readRoute } from "@/lib/read-memo";
import { adminAll, guestAt, onlyGuest, seesAll, seesClient, seesProduct, type Sight } from "@/lib/sight";
import { ownerOfIds } from "@/lib/domain/activity";
import { countsFor, itemReaches } from "@/lib/inbox-address";
import { requestNote, timePart, type RequestNote } from "@/lib/request-note";
import { partsWords } from "@/lib/route-timings";
import { REFETCH_HEADER } from "@/lib/refetch-mark";
import { log } from "@/lib/log";

export const dynamic = "force-dynamic";

/**
 * The app chrome's single read: what the sidebar tree lists, what every
 * pill on the desktop status bar shows, the Inbox's and Explorations' counts
 * and the running build. One endpoint, because the chrome is mounted on
 * every page and each fetch it makes is a refetch on every nudge in every
 * tab: the Inbox's items, the live sessions and the version were three more
 * until AFK-723, each sent whole for a number.
 *
 * Active products only — the rule stated once and applied everywhere: trees
 * list live things, and a client's page is where the whole portfolio is. The
 * clients list carries every client, including one whose products are all
 * archived, so the rail still leads to its page.
 *
 * Its answer settles for `INBOX_SETTLE_MS` while only the line moves
 * (AFK-9105): the Working pill, the Ready queue and the meters move with
 * every session's turn, and a pill a few seconds behind ends in a nudge.
 * A person's press breaks the settle, and the Inbox summary's move that
 * follows it counts as one (`keepSummary`), so their count is never late.
 */
const read = readRoute(async (req?: Request) => {
  // A tab of this release asks for the chrome's release alone (AFK-3924); one of a release before it, which
  // reads the panel off this answer, is sent the whole summary until it reloads (rule 2.5).
  const chromeOnly = !!req && new URL(req.url).searchParams.get("release") === "chrome";
  // Every read at once (AFK-1806): none of them needs another's answer, and
  // each is a wait on the pool rather than on this thread. Each is timed as
  // a part, so a slow look names the read that set its time (AFK-11001).
  const [products, clients, inbox, refPrefixes, release, queue, working, limits, budgets] = await Promise.all([
    timePart("listProductsWithContext", () => listProductsWithContext("active")),
    timePart("listClients", () => listClients()),
    // The Inbox as the chrome keeps it, never read here (AFK-1806): a nudge
    // follows a write, which nearly always outdated the Inbox's own read.
    timePart("chromeInbox", () => chromeInbox()),
    // Rides the chrome's poll so a tab open across a prefix rotation starts
    // auto-linking the new prefix within a tick — the root layout has already
    // seeded the same list server-side, so this only ever corrects it.
    timePart("knownTodoPrefixes", () => knownTodoPrefixes()),
    // On a hub, its own release train (AFK-638). Only what the chrome draws
    // of it (AFK-3924): the panel reads the commits and a hub's view off
    // `/api/release`, so a look here runs no git and asks no cell.
    timePart("release", () => releaseFor(chromeOnly)),
    // The Ready queue and the cap on live Do sessions (AFK-253): the pill's
    // whole read, as the ready sweep's last tick left it (AFK-723).
    timePart("currentQueueStatus", () => currentQueueStatus()),
    // Every session doing something now, whatever its job (AFK-1274): the
    // Working pill. Read live, since a session's status moves between ticks.
    timePart("workingCount", () => workingCount(liveSessions.listLive())),
    // The weekly-limit gauges, one per Claude account (AFK-316, AFK-429):
    // only as fresh as the last turn of any live session on each account.
    timePart("limitStatuses", () => limitStatuses()),
    // Each paid account's budgets and spend (AFK-840): its dollars meter.
    timePart("accountBudgetStatuses", () => accountBudgetStatuses()),
  ]);
  // Every product's demo cue in one read (AFK-721), and, since a session
  // Needs you lists is counted there and not in Explorations too (AFK-790),
  // the explorations waiting beside it.
  const [cues, waiting] = await Promise.all([
    timePart("demoCuesFor", () => demoCuesFor(products.map((p) => p.id))),
    timePart("explorationsWaitingOn", () => explorationsWaitingOn(new Set(inbox.stuck))),
  ]);
  const explorationsWaiting = waiting.length;
  const status: AppStatus = {
    nav: {
      clients: clients.map((c) => ({
        id: c.id,
        name: c.name,
        slug: c.slug,
        products: products
          .filter((p) => p.clientId === c.id)
          // A ready demo, on the poll every page already makes (AFK-446):
          // the rail's chip, the phone's dot and the product page's banner
          // all read it here, so none of them costs a fetch of its own.
          .map((p) => ({ id: p.id, name: p.name, slug: p.slug, demo: cues.get(p.id) ?? null, rolesOn: p.rolesOn, managed: p.managed })),
      })),
    },
    refPrefixes,
    release,
    queue,
    working,
    limits,
    budgets,
    // What needs you: the count, the rail badge and the phone tab (AFK-790).
    // Each item's product beside its key, so the badge and the switcher
    // count by scope off this one read (AFK-829).
    inbox: {
      keys: inbox.keys,
      products: inbox.products,
      // A client's own item's client (AFK-2031), which the switcher counts it at.
      clients: inbox.clients,
      // Where a team's item lists too (AFK-14296).
      places: inbox.places,
      // Who each is for (AFK-1040), its kind (AFK-2031) and whom it is assigned to (AFK-13843), read by a hub person's cut below, with who reads a team's item (AFK-14296).
      ...(onHub() ? { people: inbox.people, kinds: inbox.kinds, assigned: inbox.assigned, under: inbox.under, guests: inbox.guests } : {}),
    },
    explorationsWaiting,
    ...(onHub() ? { explorationsWaitingTo: waiting.map((w) => w.to) } : {}),
    version: process.env.NEXT_PUBLIC_AFK_VERSION ?? "unknown",
  };
  return NextResponse.json(status);
}, { memo: true, sight: statusFor, settleMs: INBOX_SETTLE_MS, follows: true });

/**
 * The release as a tab asks for it (AFK-3924): only what the chrome draws,
 * for a tab of this release, which reads the panel off `/api/release`, so a
 * look runs no git and asks no cell; the whole summary for a tab of a
 * release before it, which still reads the panel here (rule 2.5). That
 * costs a hub's look what it cost before, and only while such a tab stays
 * open: the version it reads puts ReleaseBanner's strip up, asking for a
 * reload onto this release, and a reloaded tab asks for the lean answer.
 */
async function releaseFor(chromeOnly: boolean): Promise<ReleaseChrome | ReleaseSummary | null> {
  // Only a hub installs afk (AFK-2282): off one there is no release to draw.
  if (!onHub()) return null;
  return (chromeOnly ? hubReleaseChrome() : hubReleaseSummary()).catch(() => null);
}

/**
 * Each request first asks for the Inbox's summary to be brought up to date,
 * without waiting for it, whether the memo answers it or not: the memo
 * stands on the summary, not on the Inbox's tables, so a write the Inbox
 * reads would otherwise go unnoticed until the push clock read it.
 */
export const GET: typeof read = async (...args) => {
  // Its own part (AFK-11001): what afk-pg runs beside the read, whose statements are nobody's request's.
  void timePart("inbox summary beside", () => freshenInboxSummary());
  const started = performance.now();
  const res = await read(...args);
  logParts(args[0], performance.now() - started);
  return res;
};

/** Whether the look computed the read, or joined one on its way: one the memo answered ran none of its parts. */
const ranTheRead = (memo: RequestNote["memo"]): boolean => memo === "computed" || memo === "joined";

/**
 * Each look that computed the read, or joined one on its way, writes its
 * parts to the log (AFK-11001), whatever its time: how the memo answered,
 * whether it was a tab's refetch, and each read's time beside its own
 * statements'. A look the memo answered ran none of them, and writes none.
 */
function logParts(req: Request | undefined, ms: number): void {
  const note = requestNote();
  if (!note?.parts || !ranTheRead(note.memo)) return;
  const look = req?.headers.get(REFETCH_HEADER) ? "a refetch" : "a first look";
  log.info(
    "status-parts",
    `status parts ${note.memo}, ${look} by ${note.source ?? "nobody"}, in ${Math.round(ms).toLocaleString("en-GB")} ms over ${note.statements} statements, request ${note.id ?? "unknown"}: ${partsWords(note.parts)}`,
  );
}

/**
 * The chrome's read as one person may see it (AFK-1039): the switcher's
 * tree, the runs and the Inbox's count cut to the scopes they hold. Only an
 * Admin at All clients is sent the Claude accounts' meters, the release and
 * the Ready queue's names; anyone else gets how many sessions are live on
 * their scopes in its place.
 */
async function statusFor(status: AppStatus, sight: Sight, req: Request): Promise<AppStatus> {
  const nav = {
    clients: status.nav.clients
      .map((c) => ({ ...c, products: c.products.filter((p) => seesProduct(sight, p.id)) }))
      // A client where they hold Guest, by name alone (AFK-14304): none of its products.
      .filter((c) => c.products.length > 0 || seesClient(sight, c.id) || guestAt(sight).includes(c.id)),
  };
  // Only what is addressed to this person (AFK-1040), as `itemReaches` decides
  // (AFK-2031): the badge, the tab's title and the phone's bubble count
  // their Yours and Unclaimed, as `countsFor` reads them (AFK-13843).
  const me = personIdOf(personFrom(req));
  const { products, clients, kinds, places } = status.inbox;
  const open = status.inbox.keys.map((key, i) => ({
    key,
    product: products[i],
    places: (places?.[i] ?? []).filter((p) => seesProduct(sight, p)),
    ...addressOf(status.inbox, i),
    kind: kinds?.[i] ?? "question",
    client: products[i] ? null : (clients?.[i] ?? null),
    owner: ownerOfIds(products[i], clients?.[i]),
  }));
  const mine = open.filter((i) => itemReaches(i, me, sight));
  // A Mac's reader (no person) has it all, as `itemReaches` gave it.
  const forYou = mine.filter((i) => me === null || countsFor(i.people, i.assigned, me));
  const waiting = (status.explorationsWaitingTo ?? []).filter((to) => me !== null && to.includes(me)).length;
  const { explorationsWaitingTo: _to, ...rest } = status;
  const cut: AppStatus = {
    ...rest,
    nav,
    inbox: {
      keys: forYou.map((i) => i.key),
      products: forYou.map((i) => i.product),
      // A client's own item counts at its client (`inboxItemAt`, AFK-2031).
      clients: forYou.map((i) => i.client),
      places: forYou.map((i) => i.places),
      groupKeys: mine.filter((i) => !forYou.includes(i)).map((i) => i.key),
    },
    explorationsWaiting: waiting,
  };
  if (adminAll(sight)) return cut;
  // A Guest and nothing more (AFK-14304): their own items' counts and their Guest clients' names, and nothing of the installation's.
  if (onlyGuest(sight)) return guestStatus(cut);
  return {
    ...cut,
    release: null,
    limits: [],
    budgets: [],
    // The installation's, as the cells are: `LiveHere` stands in for it.
    working: undefined,
    queue: {
      ...status.queue,
      stalledOn: seesAll(sight) ? status.queue.stalledOn : [],
      // A cell's name and room are the installation's (AFK-1188), and a
      // hosted cell may serve other clients.
      cells: [],
      // What holds work back names cells, accounts and other clients' work.
      held: [],
      products: status.queue.products.filter((p) => seesProduct(sight, p.productId)),
      ...accountHeldFor(status.queue, sight),
    },
    // The reader's own statements after the memo (AFK-11001), named beside the read's.
    liveHere: await timePart("statusFor", () => liveOn(sight)),
  };
}

/** Whom the summary's item at `i` is addressed to: the scopes under it, its people, its assignee and its Guests. */
function addressOf(inbox: AppStatus["inbox"], i: number): { under: string[]; people: string[]; assigned: string | null; guests: string[] } {
  return { under: inbox.under?.[i] ?? [], people: inbox.people?.[i] ?? [], assigned: inbox.assigned?.[i] ?? null, guests: inbox.guests?.[i] ?? [] };
}

/** The chrome's read for a Guest and nothing more (AFK-14304): what `cut` kept of their own items and clients, every count of the board's left at nothing. */
function guestStatus(cut: AppStatus): AppStatus {
  return {
    ...cut,
    // Each of their items counts at the client they reach it at, which every one carries (`guestClient`), and at no product.
    inbox: { ...cut.inbox, products: cut.inbox.products.map(() => null) },
    refPrefixes: [],
    release: null,
    limits: [],
    budgets: [],
    working: undefined,
    queue: { cells: [], live: 0, queued: 0, stalledOn: [], heldForAccount: [], heldForAccountProducts: [], products: [], held: [] },
    explorationsWaiting: 0,
    // No count of sessions in its place: a Guest reaches none, so the status bar is empty (the Guest design).
    liveHere: undefined,
  };
}

/**
 * The account-held refs on products a person sees (AFK-4045), with each
 * one's product kept beside it. A queue that carries no products, as a
 * sweep of the release before left it, names none.
 */
function accountHeldFor(queue: AppStatus["queue"], sight: Sight): Pick<AppStatus["queue"], "heldForAccount" | "heldForAccountProducts"> {
  const products = queue.heldForAccountProducts ?? [];
  const seen = queue.heldForAccount.flatMap((ref, i) => (products[i] && seesProduct(sight, products[i]) ? [{ ref, productId: products[i] }] : []));
  return { heldForAccount: seen.map((h) => h.ref), heldForAccountProducts: seen.map((h) => h.productId) };
}

/** How many sessions are live on the products and clients a person reads. */
async function liveOn(sight: Sight): Promise<number> {
  const { todosByIds } = await import("@/lib/store/bound/products");
const { sessionsByIds } = await import("@/lib/store/bound/sessions");
  const live = liveSessions.listLive().filter((s) => isLiveStatus(s.status));
  const rows = [...(await sessionsByIds(live.map((s) => s.id))).values()];
  const todos = await todosByIds(rows.filter((s) => s.altitude === "todo").map((s) => s.attachId));
  return rows.filter((s) =>
    s.altitude === "client"
      ? seesClient(sight, s.attachId)
      : seesProduct(sight, s.altitude === "product" ? s.attachId : (todos.get(s.attachId)?.productId ?? "")),
  ).length;
}
