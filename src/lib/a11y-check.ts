import type { ClockSpec } from "./clock";
import type { Cdp } from "./design-render";
import { type InboxItem } from "./domain/activity";
import { INBOX_KINDS, INBOX_LEADS, type A11yCheck, type A11yFinding, type A11yPlace, type A11yThings, type A11yUndrawn, type A11yWaiting, type InboxKind, type InboxLead } from "./domain/delivery-chains";
import { type RoleScope } from "./domain/jobs";
import { type Product } from "./domain/products";
import { findingTell, READINGS, registerOwner, tellOnce, type FindingTell } from "./findings";
import { MANAGER_LABEL, MANAGER_PAGES, SCOPED_PAGES } from "./scope";
import type { PlatformText } from "./platform-text";
import { log } from "./log";
import { DECLARED_TOOL_CARD, DELIVERY_TOOL, DRAFTED_TODO_CARD, REPO_GUARDS_CARD, UPSTREAM_ISSUE_CARD } from "./transcript";

/**
 * The accessibility check (AFK-2045): Q8 of afk's Quality register, read in
 * a real browser once per install, past its warm-up. The suite holds what
 * markup alone says at landing (`test-a11y.ts`); this reads what needs
 * layout — contrast, focus, target sizes, overflow — on afk's own pages as
 * the server that runs them draws them, contrast and target size below the
 * first screen too (AFK-2511), and contrast under a row's stretched link
 * (AFK-2533).
 *
 * It opens each of `PAGES` on this server's own origin at each of `WIDTHS`
 * in a headless browser afk launches (`design-render.ts`'s, as design stills
 * do), once each URL the page asked for has answered (`Settling`, AFK-2195),
 * and runs axe-core's WCAG 2.2 AA rules, plus two of afk's own: below
 * `lg` every control is at least 44pt (`target-44`), and at 1024, 768 and
 * 320pt (AFK-9678) nothing is wider than the page, no control's words reach
 * past its sides, no box that hides overflow cuts a control off and no box
 * drawn only to scroll down, as a page's column is, scrolls sideways
 * (`overflow-320`, named for the width it was first read at). What it finds
 * is kept per install
 * in `a11y_checks`, with the places read before they settled and those it
 * couldn't draw (AFK-2722); a rule broken
 * on a page and width the last install didn't break, where that read had
 * settled, tells the UX manager, who keeps Q8, once, as every finding is
 * told (`findings.ts`, AFK-2562).
 *
 * It reads in legs (AFK-2750): a leg starts no place once `WALK_MS` is
 * spent, and the next leg, at once, reads what it left, so a busy board's
 * walk runs long rather than reading places unsettled. A place it fails to
 * read, or runs out of time scrolling through, goes back for a later leg,
 * and after `A11Y_TRIES` stands as a place it couldn't read, or as cut. Until the last leg the read tells nobody.
 *
 * It only reads, as *Walking the real board without acting on it* says:
 * every request that isn't a GET or HEAD is refused before it leaves the
 * browser, and so are a session's stream (a viewer marks its rest read) and
 * the Inbox's seen marker; service workers are bypassed.
 *
 * A dev server reads its own pages so, over its loopback as its one Admin,
 * from a process of its own beside the server (`a11y-reader.ts`, AFK-9229),
 * so no request a page makes waits on the server's thread. A place past
 * `PAGE_MS` has its page closed (`readOne`), so none is left loading.
 * A hub never reads its own (AFK-4511): its pages are reached through its
 * door, and a browser in its pod would run designs' agent-written boards
 * beside its secrets. On afk's real board the leader instead reads each
 * install in a seeded copy of the installed commit, a pod of its own in the
 * cell that serves afk's client (`a11y-copy.ts`), where the copy's own clock
 * reads it as a dev server does and writes the read for the hub to judge
 * and tell (`checkAccessibilityOnHub`). Any other hub reads nothing, and
 * records `not here`. Where there is no browser it records why and holds
 * nothing. A read that failed is tried again on later ticks,
 * up to `A11Y_TRIES` in all, before it stands (AFK-2094); one that stands
 * unread shows on Overview's *Worth a look*, so Q8 never goes unread
 * unseen.
 */

export const CHECK_MS = 5 * 60_000;
/**
 * How long after this server starts its pages are left to settle before the
 * check reads them. Not route timings' ten-minute warm-up: the tier restarts
 * at every landing, often every ten minutes on a busy day, and a read that
 * waited that long was killed by the next restart before it finished.
 */
export const SETTLE_AFTER_BOOT_MS = 2 * 60_000;
/**
 * How many times an install is read before a failure stands: a timeout on a
 * busy tier clears on the next tick, a broken read doesn't. A missing browser
 * isn't tried again, since only a restart, which is a new install, brings one.
 */
export const A11Y_TRIES = 3;
/** As long as route readings are kept, for the same comparison. */
export const KEEP_MS = 30 * 24 * 60 * 60_000;

/**
 * Every place afk draws, read or passed over (AFK-2573): each page route
 * under `src/app` (`route`, as its directory spells it), each value of a
 * route's segment that picks what it draws (`at`: a `[page]`'s page, a
 * `[[...level]]`'s level, "" for none), and each list a page keeps in its
 * URL (`list`, `key=value`), as `a11y-pages.test.ts` finds them in the
 * source, and `of` the kind of thing a route of one ref is read at where it
 * draws more than one (an epic at `/todos/[ref]`, AFK-3453), which names it
 * where the board holds none, so that line never excuses the other kinds. A place is
 * read where `read` names its URL, at a scope where it draws its own
 * content, and passed over where `why` says why not. A page of one thing is
 * read at the oldest of its kind (`A11yThings`), so every install reads the
 * same one. The test fails on a route or list here that
 * isn't in the source, or in the source that isn't here, so the next page
 * or list is read unless someone writes down why not.
 *
 * A pane a link opens by naming one thing in the URL (AFK-2794) is a
 * selection: `from` names the component that keeps it, `list` its key (`item`
 * for each Inbox kind, `item=<kind>`). The test finds each
 * `useUrlState(key, null)`, and each call of a hook in `src/lib` that makes
 * one, such as `useDoc` (AFK-2814), and fails on one that is neither read nor
 * passed over, so a filter, which narrows a list already read, is named too.
 *
 * In a URL, `{slug}` is afk's slug, `{client}` its client's, `{inbox.<kind>}`
 * an Inbox item's key, and the other names the things it is read at
 * (`A11yThings`). In a name, `{slug}` and `{client}` are said as the slugs; a
 * name never carries its thing, so a place is the same place to `newSince`
 * whichever thing it drew.
 *
 * `phone` reads a place below `lg` only, at the widths under 1024: a ref's
 * section page (AFK-3454), whose URL turns into the ref's own page at desk,
 * which is read as itself.
 */
export type A11yPlaceSpec = { route: string; at?: string; list?: string; from?: string; of?: string; phone?: true } & ({ read: string; name: string } | { why: string });

/** Each Inbox kind as a place's name says it, with its article. */
const INBOX_KIND_WORDS: Record<InboxKind, string> = {
  question: "a question",
  ask: "an ask",
  amendment: "an amendment",
  stuck: "a stuck session",
  demo: "a kick-off",
  by_eye: "a device check",
  alert: "an alert",
  held: "a held setting",
  guardrail: "a guardrail change",
  limit: "an account out of usage",
  reset: "an account's reset to use",
  proposal: "a proposal",
  place_next: "a What to place next",
  journey: "a changed journey",
  still: "a still to accept",
  let_through: "a failure to let through",
  team: "a team's item",
  new_team: "a new team to add",
};

/** Each card that can lead a question's item (AFK-3532) as its place's name says it, with its article. */
const INBOX_LEAD_WORDS: Record<InboxLead, string> = {
  command: "a command",
  delivery: "a delivery card",
  tool: "a tool card",
  loose_end: "a loose end",
  repo_guards: "a repo guards card",
  issue: "a public issue",
};

/**
 * The lead each stored card's tool gives a question's item, by the body
 * `PermissionBody` draws for it: every tool `session-cards.ts` stores, and a
 * loose end's (AFK-1162).
 */
export const CARD_LEADS: Record<string, InboxLead> = {
  [DELIVERY_TOOL]: "delivery",
  [DECLARED_TOOL_CARD]: "tool",
  [DRAFTED_TODO_CARD]: "loose_end",
  [REPO_GUARDS_CARD]: "repo_guards",
  [UPSTREAM_ISSUE_CARD]: "issue",
};

/** An Inbox place's words, a kind's or a lead's, with its article. */
const inboxWords = (k: InboxKind | InboxLead): string => (k in INBOX_LEAD_WORDS ? INBOX_LEAD_WORDS[k as InboxLead] : INBOX_KIND_WORDS[k as InboxKind]);

const FILTER = "a filter, which narrows a list read unfiltered";
/** The filters each view keeps in its URL: its file, the route it draws, and their keys. */
const FILTERS: [string, string, string[]][] = [
  ["AuditView.tsx", "/audit", ["person", "kind", "month"]],
  ["SpendView.tsx", "/spend", ["week", "account"]],
  ["MetricsView.tsx", "/metrics", ["week"]],
  ["ExplorationsView.tsx", "/explorations", ["q"]],
  ["TodoBoard.tsx", "/p/[product]/todos", ["by", "owner", "kind", "epics", "q"]],
  ["ProductTodosTab.tsx", "/p/[product]/todos", ["by", "owner", "kind", "epics", "q"]],
  ["JourneysView.tsx", "/p/[product]/journeys", ["role", "state", "q"]],
];

const NOT_AT_SCOPE = "NotAtScope, which says the page is per product and lists the scope's products: read at /todos";
const KEPT_AS_ON_A_SESSION = "the KeptDocument a session's page draws: read at /sessions/<id>?doc=";
const AS_AT_ALL = "the same view as at All, filtered to the scope: read at All";

export const A11Y_PLACES: A11yPlaceSpec[] = [
  { route: "/", read: "/", name: "Overview" },
  { route: "/activity", read: "/activity", name: "Activity" },
  { route: "/inbox", read: "/inbox", name: "Inbox" },
  { route: "/backlog", why: "only redirects, to /activity, where Up next took its place (AFK-3593)" },
  { route: "/explorations", read: "/explorations", name: "Explorations" },
  { route: "/releases", read: "/releases", name: "Releases" },
  { route: "/deployments", read: "/deployments", name: "Deployments" },
  { route: "/spend", read: "/spend", name: "Spend" },
  { route: "/metrics", read: "/metrics", name: "Metrics" },
  { route: "/audit", read: "/audit", name: "Audit" },
  { route: "/settings", read: "/settings", name: "Settings" },
  { route: "/todos", read: "/todos", name: "Todos" },
  { route: "/plan", why: NOT_AT_SCOPE },
  { route: "/roadmap", why: "only redirects, to /plan (AFK-3592)" },
  { route: "/docs", why: NOT_AT_SCOPE },
  { route: "/journeys", why: NOT_AT_SCOPE },
  { route: "/teams", why: NOT_AT_SCOPE },
  ...MANAGER_PAGES.map((m) => ({ route: `/${m}`, why: NOT_AT_SCOPE })),
  // A product afk doesn't manage draws an Overview of its own (AFK-2658): read at the oldest on afk's client,
  // at its list's anchor, so its URL names it apart from afk's, and ahead of afk's, which would match it too.
  { route: "/p/[product]", of: "a product afk doesn't manage", read: "/p/{unmanaged}#asked", name: "an unmanaged product's Overview" },
  { route: "/p/[product]", read: "/p/{slug}", name: "{slug}'s Overview" },
  { route: "/p/[product]/todos", read: "/p/{slug}/todos", name: "{slug}'s Todos" },
  { route: "/p/[product]/journeys", read: "/p/{slug}/journeys", name: "{slug}'s Journeys" },
  { route: "/p/[product]/journeys/[ref]", read: "/p/{slug}/journeys/{journey}", name: "a journey's page" },
  { route: "/p/[product]/[page]", at: "plan", read: "/p/{slug}/plan", name: "{slug}'s Plan" },
  { route: "/p/[product]/[page]", at: "roadmap", why: "only redirects, to the product's Plan (AFK-3592)" },
  { route: "/p/[product]/[page]", at: "backlog", why: "only redirects, to the product's Activity, where Up next took its place (AFK-3593)" },
  { route: "/p/[product]/[page]", at: "docs", read: "/p/{slug}/docs", name: "{slug}'s Docs" },
  { route: "/p/[product]/[page]", at: "releases", read: "/p/{slug}/releases", name: "{slug}'s Releases" },
  { route: "/p/[product]/[page]", at: "deployments", read: "/p/{slug}/deployments", name: "{slug}'s Deployments" },
  ...MANAGER_PAGES.map((m) => ({ route: "/p/[product]/[page]", at: m, read: `/p/{slug}/${m}`, name: `{slug}'s ${MANAGER_LABEL[m]}` })),
  { route: "/p/[product]/teams", why: NOT_AT_SCOPE },
  ...SCOPED_PAGES.map((p) => ({ route: "/p/[product]/[page]", at: p, why: AS_AT_ALL })),
  // A product afk doesn't manage draws its uses of its client's connections and *+ Use a connection* (AFK-10104):
  // read at its Connections anchor, so its URL names it apart from afk's Settings.
  { route: "/p/[product]/settings/[[...level]]", at: "", of: "a product afk doesn't manage", read: "/p/{unmanaged}/settings#connections", name: "an unmanaged product's Settings" },
  { route: "/p/[product]/settings/[[...level]]", at: "", read: "/p/{slug}/settings", name: "{slug}'s Settings" },
  { route: "/p/[product]/settings/[[...level]]", at: "client", why: "the client's Settings, as the client draws them: read at /c/<client>/settings" },
  { route: "/p/[product]/settings/[[...level]]", at: "all", why: "All clients' Settings: read at /settings" },
  { route: "/p/[product]/todos/[ref]", why: "Todos with that todo in its pane: the pane is read where it is drawn, on Todos' top row at /p/<slug>/todos, since a todo's own page draws it otherwise (AFK-3451)" },
  { route: "/c/[client]", read: "/c/{client}", name: "{client}'s Overview" },
  { route: "/c/[client]/products/new", read: "/c/{client}/products/new", name: "{client}'s New product for another team" },
  // A client's teams (AFK-14294): its Teams, and the record of a team of it.
  { route: "/c/[client]/teams", read: "/c/{client}/teams", name: "{client}'s Teams" },
  { route: "/c/[client]/teams/[team]", read: "/c/{client}/teams/{team}", name: "a team's record" },
  { route: "/c/[client]/settings/[[...level]]", at: "", read: "/c/{client}/settings", name: "{client}'s Settings" },
  { route: "/c/[client]/settings/[[...level]]", at: "all", why: "All clients' Settings: read at /settings" },
  ...SCOPED_PAGES.map((p) => ({ route: "/c/[client]/[page]", at: p, why: AS_AT_ALL })),
  { route: "/c/[client]/[page]", at: "releases", why: "ReleasesAcross, a row per product as at All: read at /releases" },
  { route: "/c/[client]/[page]", at: "deployments", why: "DeploymentsAcross, a row per product as at All: read at /deployments" },
  { route: "/c/[client]/[page]", at: "docs", why: "DocsView, as a product's Docs draws it, of the client's own documents: read at afk's Docs" },
  { route: "/c/[client]/[page]", at: "roadmap", why: "only redirects, to the client's Plan, which says Plan is per product (AFK-3592)" },
  { route: "/c/[client]/[page]", at: "backlog", why: "only redirects, to the client's Activity, where Up next took its place (AFK-3593)" },
  ...(["todos", "journeys", "plan", ...MANAGER_PAGES] as const).map((p) => ({ route: "/c/[client]/[page]", at: p, why: NOT_AT_SCOPE })),
  // One page for every kind of ref (AFK-3411's plan), read at each kind: a
  // URL can't say which kind its ref names, so both share one name, and only
  // the kind's own undrawn line names it (AFK-3453).
  { route: "/todos/[ref]", read: "/todos/{todo}", name: "a ref's page" },
  { route: "/todos/[ref]", of: "an epic", read: "/todos/{epic}", name: "a ref's page" },
  // A ref's sections, each on a page of its own below `lg` (AFK-3454),
  // named as the ref's page is: one place per section, read at each kind
  // that has it.
  { route: "/todos/[ref]/[section]", at: "description", read: "/todos/{todo}/description", name: "a ref's description", phone: true },
  { route: "/todos/[ref]/[section]", at: "description", of: "an epic", read: "/todos/{epic}/description", name: "a ref's description", phone: true },
  { route: "/todos/[ref]/[section]", at: "path", read: "/todos/{card}/path", name: "a ref's path", phone: true },
  { route: "/todos/[ref]/[section]", at: "done-when", read: "/todos/{todo}/done-when", name: "a ref's done when", phone: true },
  { route: "/todos/[ref]/[section]", at: "done-when", of: "an epic", read: "/todos/{epic}/done-when", name: "a ref's done when", phone: true },
  { route: "/todos/[ref]/[section]", at: "needs", read: "/todos/{todo}/needs", name: "a ref's needs", phone: true },
  { route: "/todos/[ref]/[section]", at: "mentions", read: "/todos/{todo}/mentions", name: "a ref's mentions", phone: true },
  { route: "/todos/[ref]/[section]", at: "work", read: "/todos/{card}/work", name: "a ref's work", phone: true },
  { route: "/todos/[ref]/[section]", at: "attachments", read: "/todos/{attachedTo}/attachments", name: "a ref's attachments", phone: true },
  { route: "/todos/[ref]/[section]", at: "todos", of: "an epic", read: "/todos/{epic}/todos", name: "a ref's todos", phone: true },
  { route: "/todos/[ref]/[section]", at: "drawn-by", of: "an epic", read: "/todos/{epic}/drawn-by", name: "a ref's drawn by", phone: true },
  { route: "/sessions/[id]", read: "/sessions/{session}", name: "a session's page" },
  { route: "/designs/[id]", read: "/designs/{design}", name: "a design's page" },
  { route: "/landings/[id]", read: "/landings/{landing}", name: "a landing's page" },
  // A board's own address draws the design page with that board full screen (AFK-11930).
  { route: "/designs/[id]/boards/[...file]", read: "/designs/{design}/boards/{designBoard}", name: "a design's board full screen" },
  { route: "/p/[product]/[page]", at: "docs", from: "DocsView.tsx", list: "doc", read: "/p/{slug}/docs?doc={doc}", name: "a document in {slug}'s Docs" },
  // A document's History tab (AFK-1974), its newest version picked; another version, a comparison or a version read is the same tab's.
  { route: "/p/[product]/[page]", at: "docs", from: "DocHistory.tsx", list: "history", read: "/p/{slug}/docs?doc={doc}&history=all", name: "a document's History in {slug}'s Docs" },
  { route: "/p/[product]/[page]", at: "docs", from: "DocHistory.tsx", list: "vs", why: "the same History tab with its version compared with another: read with the one before" },
  { route: "/p/[product]/[page]", at: "docs", from: "DocHistory.tsx", list: "as", why: "the Document tab as it stood at a version, the same article under one more line: read at the latest" },
  { route: "/docs/[id]", why: "only redirects, to the document in the owner's Docs" },
  { route: "/clients/[id]", why: "only redirects, to the client's Overview" },
  { route: "/products/[id]", why: "only redirects, to the product's Overview" },
  { route: "/link", why: "a hub's door page, for redeeming a link code there: off a hub it draws one sentence, and the check reads only a dev server, the hub's install in a copy that is one" },
  { route: "/no-role", why: "drawn only for a hub's sign-in with no role: anywhere else it redirects to Overview" },
  { route: "/refused/[[...path]]", why: "drawn only where a hub person's role doesn't reach the page asked for (AFK-5740); the check reads as one who reaches every page, so anywhere else it redirects to that page" },
  { route: "/p/[product]/todos", list: "todos=open", read: "/p/{slug}/todos", name: "{slug}'s Todos" },
  { route: "/p/[product]/todos", list: "todos=iced", read: "/p/{slug}/todos?todos=iced", name: "{slug}'s Icebox" },
  { route: "/p/[product]/todos", list: "todos=scheduled", read: "/p/{slug}/todos?todos=scheduled", name: "{slug}'s Scheduled" },
  { route: "/p/[product]/todos", list: "todos=closed", read: "/p/{slug}/todos?todos=closed", name: "{slug}'s closed todos" },
  { route: "/explorations", list: "explorations=open", read: "/explorations", name: "Explorations" },
  { route: "/explorations", list: "explorations=delivering", read: "/explorations?explorations=delivering", name: "Explorations' Delivering" },
  { route: "/explorations", list: "explorations=done", read: "/explorations?explorations=done", name: "Explorations' Done" },
  { route: "/inbox", list: "tab=yours", read: "/inbox", name: "Inbox" },
  { route: "/inbox", list: "tab=unclaimed", read: "/inbox?tab=unclaimed", name: "the Inbox's Unclaimed" },
  { route: "/inbox", list: "tab=others", read: "/inbox?tab=others", name: "the Inbox's Others'" },
  { route: "/inbox", list: "tab=history", read: "/inbox?tab=history", name: "the Inbox's History" },
  { route: "/spend", list: "list=todos", read: "/spend", name: "Spend" },
  { route: "/spend", list: "list=explorations", read: "/spend?list=explorations", name: "Spend's Explorations" },
  { route: "/spend", list: "list=other", read: "/spend?list=other", name: "Spend's Other" },
  { route: "/spend", list: "list=epics", read: "/spend?list=epics", name: "Spend's Epics" },
  // The panes a link opens (AFK-2794), read at afk's client's scope, where the
  // list beside each holds only what afk reads, and each at the oldest of its kind.
  ...INBOX_KINDS.map((k) => ({
    route: "/c/[client]/[page]",
    from: "InboxView.tsx",
    list: `item=${k}`,
    read: `/c/{client}/inbox?item={inbox.${k}}`,
    name: `${INBOX_KIND_WORDS[k]} in the Inbox`,
  })),
  // A question's item draws the card that leads it (AFK-3532), so each card is a
  // place of its own. `lead` tells the places apart: the pane keeps it and reads nothing of it.
  ...INBOX_LEADS.map((l) => ({
    route: "/c/[client]/[page]",
    from: "InboxView.tsx",
    list: `item=question&lead=${l}`,
    read: `/c/{client}/inbox?item={inbox.${l}}&lead=${l}`,
    name: `${INBOX_LEAD_WORDS[l]} in the Inbox`,
  })),
  { route: "/p/[product]/todos", from: "TodoBoard.tsx", list: "epic", read: "/p/{slug}/todos?epic={epic}", name: "an epic in {slug}'s Todos" },
  { route: "/c/[client]/[page]", from: "ActivityView.tsx", list: "todo", read: "/c/{client}/activity?todo={card}", name: "a card in Activity" },
  { route: "/c/[client]/[page]", from: "SessionPane.tsx", list: "session", read: "/c/{client}/explorations?session={exploration}", name: "an exploration in Explorations" },
  { route: "/todos/[ref]", from: "AttachedDocs.tsx", list: "doc", read: "/todos/{attachedTo}?doc={attached}", name: "a todo's attached document" },
  { route: "/sessions/[id]", from: "SessionScreen.tsx", list: "doc", read: "/sessions/{keptBy}?doc={kept}", name: "an exploration's kept document" },
  { route: "/explorations", from: "ExplorationsView.tsx", list: "doc", why: KEPT_AS_ON_A_SESSION },
  { route: "/p/[product]/[page]", from: "ManagerView.tsx", list: "doc", why: KEPT_AS_ON_A_SESSION },
  { route: "/designs/[id]", list: "v", why: "the same design page at another version: read at its current one" },
  { route: "/landings/[id]", from: "LandingPage.tsx", list: "step", why: "the same landing's page with another step's output under its graph: read at the step it opens on" },
  ...FILTERS.flatMap(([from, route, keys]) => keys.map((list) => ({ route, from, list, why: FILTER }))),
];

const NO_THINGS: A11yThings = {
  client: null,
  todo: null,
  session: null,
  design: null,
  designBoard: null,
  landing: null,
  doc: null,
  epic: null,
  card: null,
  attached: null,
  attachedTo: null,
  journey: null,
  exploration: null,
  kept: null,
  keptBy: null,
  unmanaged: null,
  team: null,
  inbox: {},
};

type Thing = Exclude<keyof A11yThings, "inbox"> | `inbox.${InboxKind | InboxLead}`;

/** How an Inbox item's key begins, by its kind: `questions:<id>` for a question, whatever leads it, `<kind>:` for the rest (`inbox.ts`). */
export function inboxKeyPrefix(kind: InboxKind | InboxLead): string {
  return kind === "question" || kind in INBOX_LEAD_WORDS ? "questions:" : `${kind}:`;
}

/** What the board holds none of, where a page of one thing has nothing to be read at. */
const NONE_OF: Record<Exclude<keyof A11yThings, "inbox">, string> = {
  client: "{slug} has no client",
  todo: "{slug} holds no todo",
  session: "no Do has run on any of {slug}'s todos",
  design: "{slug} holds no design, on itself or one of its todos",
  designBoard: "{slug} holds no design with a board, on itself or one of its todos",
  landing: "{slug} has never landed",
  doc: "{slug} holds no document of its own",
  epic: "{slug} holds no epic",
  card: "none of {slug}'s todos is on Activity",
  attached: "none of {slug}'s todos has a document attached",
  attachedTo: "none of {slug}'s todos has a document attached",
  journey: "{slug} holds no journey",
  exploration: "{slug} holds no exploration",
  kept: "no exploration on {slug} keeps a document",
  keptBy: "no exploration on {slug} keeps a document",
  unmanaged: "{client} holds no product afk doesn't manage",
  team: "{client} holds no team",
};

const noneOf = (k: Thing) =>
  k.startsWith("inbox.")
    ? `the Inbox holds no open ${inboxWords(k.slice("inbox.".length) as InboxKind | InboxLead).replace(/^an? /, "")} {slug} reads`
    : NONE_OF[k as Exclude<keyof A11yThings, "inbox">];

function thingOf(things: A11yThings, k: Thing): string | null {
  return k.startsWith("inbox.") ? (things.inbox[k.slice("inbox.".length) as InboxKind | InboxLead] ?? null) : things[k as Exclude<keyof A11yThings, "inbox">];
}

/**
 * Each place the table reads, in its order: its URL, or why the board gives
 * it none, where it is a page of one thing the board holds none of.
 */
function placesOf(slug: string, things: A11yThings): ({ url: string } | A11yUndrawn)[] {
  return A11Y_PLACES.flatMap((p): ({ url: string } | A11yUndrawn)[] => {
    if (!("read" in p)) return [];
    let missing: Thing | null = null;
    const url = p.read.replace(/\{([\w.]+)\}/g, (_, k: string) => {
      const v = k === "slug" ? slug : thingOf(things, k as Thing);
      if (!v) missing ??= k as Thing;
      // A board's file is a path, encoded a segment at a time as `boardHref` does.
      return k === "designBoard" ? (v ?? "").split("/").map(encodeURIComponent).join("/") : encodeURIComponent(v ?? "");
    });
    if (!missing) return [{ url }];
    const said = (words: string) => words.replace(/\{slug\}/g, slug).replace(/\{client\}/g, things.client ?? "its client");
    return [{ name: said(p.of ? `${p.name}, at ${p.of}` : p.name), page: null, why: said(noneOf(missing)) }];
  });
}

/**
 * The pages read, in the table's order, each once: afk's own under its slug,
 * and each page of one thing at `things`, passed over where the board holds
 * no such thing (`undrawnOf` names those).
 */
export function pagesOf(slug: string, things: A11yThings = NO_THINGS): string[] {
  const out: string[] = [];
  for (const p of placesOf(slug, things)) if ("url" in p && !out.includes(p.url)) out.push(p.url);
  return out;
}

/** The pages of one thing `pagesOf` passes over, each with why: the board holds none of that thing (AFK-2722). */
export function undrawnOf(slug: string, things: A11yThings = NO_THINGS): A11yUndrawn[] {
  return placesOf(slug, things).filter((p): p is A11yUndrawn => !("url" in p));
}

/**
 * What leads a question's item, as its pane draws it (`panel-slot.ts`): a
 * command, a stored card by its tool, or else a stored question. A card no
 * place reads leads nothing the check knows, so null.
 */
export function inboxLead(question: { command?: unknown; card?: { tool: string } | null }): InboxLead | "question" | null {
  if (question.command) return "command";
  if (question.card) return CARD_LEADS[question.card.tool] ?? null;
  return "question";
}

/**
 * The Inbox item each kind's pane is read at (AFK-2794): the oldest open one
 * of that kind whose owner (`ownerOf`) is afk's client, or nobody. A
 * question's is read once for each card that can lead it (AFK-3532): the
 * oldest a stored question leads under `question`, and the oldest each other
 * card leads under its lead. Another client's never, a client-level one
 * included, since what the check finds there, samples of its markup among it,
 * is kept as afk's. `ownerOf` answers a client's id, null for an item nobody
 * owns, or undefined where it can't tell or afk doesn't read it, which passes
 * the item over too.
 */
export async function inboxThings<T extends Pick<InboxItem, "key" | "kind" | "at" | "settled"> & { question?: { command?: unknown; card?: { tool: string } | null } }>(
  items: T[],
  mine: string,
  ownerOf: (item: T) => Promise<string | null | undefined>,
): Promise<A11yThings["inbox"]> {
  const out: A11yThings["inbox"] = {};
  const oldest = [...items].sort((a, b) => a.at.localeCompare(b.at));
  for (const i of oldest) {
    const place = i.kind === "question" && i.question ? inboxLead(i.question) : i.kind;
    if (place === null || i.settled !== null || out[place] || !i.key.startsWith(inboxKeyPrefix(i.kind))) continue;
    const owner = await ownerOf(i);
    if (owner === mine || owner === null) out[place] = i.key;
  }
  return out;
}

/** What `inboxOwner` reads of the board. */
export interface InboxOwnerFacts {
  /** A product's client, where afk reads that product; undefined where it doesn't. */
  productClient: (productId: string) => string | undefined;
  /** A session's client, from its altitude: its own at a client's, its product's, or its todo's product's. */
  sessionClient: (sessionId: string) => Promise<string | undefined>;
  /** The clients whose work an account runs, a client inheriting the default account included. */
  accountClients: (accountId: string) => string[];
  /** A held setting's scope, where it is open. */
  heldScope: (heldId: string) => Promise<RoleScope | undefined>;
}

/**
 * Whose an Inbox item is, for `inboxThings`: its product's client where it
 * names one, its client where it names that (AFK-2031), and otherwise what
 * it is about. A question's or a stuck
 * session's is its session's client; an account's limit or credential alert
 * is the one client the account runs, or nobody's where it runs none; a held
 * setting's is its scope's, nobody's at All. Anything else naming no product
 * can't be told, so it is passed over.
 */
export async function inboxOwner(
  item: Pick<InboxItem, "key" | "kind" | "product"> & Partial<Pick<InboxItem, "client">> & { question?: { sessionId: string } },
  facts: InboxOwnerFacts,
): Promise<string | null | undefined> {
  if (item.product) return facts.productClient(item.product.id);
  // A client's own item names its client (AFK-2031).
  if (item.client) return item.client.id;
  const id = item.key.slice(item.key.indexOf(":") + 1);
  if (item.kind === "question" && item.question) return await facts.sessionClient(item.question.sessionId);
  if (item.kind === "stuck") return await facts.sessionClient(id);
  const account = item.kind === "limit" ? id : item.kind === "reset" ? id.split(":")[0] : item.kind === "alert" && id.startsWith("credential:") ? id.slice("credential:".length) : null;
  if (account !== null) {
    const clients = [...new Set(facts.accountClients(account))];
    return clients.length === 0 ? null : clients.length === 1 ? clients[0] : undefined;
  }
  if (item.kind === "held") {
    const scope = await facts.heldScope(id);
    return !scope ? undefined : scope.kind === "all" ? null : scope.kind === "client" ? scope.id : facts.productClient(scope.id);
  }
  return undefined;
}

/**
 * Where a page drew another place than the one asked for (AFK-2722), told
 * from the page itself: the path and query it ended on, where its path
 * differs from the one asked for, or a value asked for in the query is gone
 * or changed. A list that falls back to another replaces its URL with the
 * one it drew (Todos' Icebox and Scheduled, once empty, drop `?todos=`), and
 * a document that is gone drops `?doc=` (`useDoc`). What a page adds to its
 * URL by itself, such as a selection, draws the place it was asked for.
 */
export function drewInstead(asked: string, ended: string): string | null {
  const a = new URL(asked);
  const e = new URL(ended);
  const same = a.pathname === e.pathname && [...a.searchParams].every(([k, v]) => e.searchParams.get(k) === v);
  return same ? null : `${e.pathname}${e.search}`;
}

/**
 * Desk, the narrowest desk, the tablet, the phone and the narrowest width Q8
 * names. `lg` is 1024px, so the three narrow ones are below it and their
 * controls are held to 44pt. 1024 (an iPad held sideways) and 768 (an iPad
 * mini held upright) are where `lg`'s and `md`'s layouts are narrowest with
 * the sidebar open (AFK-9678), so the overflow block reads them as it reads
 * 320: a page, a control or a column running past its edge. At 768 every
 * page's shell has its desk layout, sidebar and all, and a control drawn only
 * there escapes the phone's widths (AFK-2351), so it reads `target-44` too.
 * Only 1280 and 390 run axe.
 */
export const WIDTHS = [
  { width: 1280, height: 800, axe: true, targets: false, overflow: false },
  { width: 1024, height: 768, axe: false, targets: false, overflow: true },
  { width: 768, height: 1024, axe: false, targets: true, overflow: true },
  { width: 390, height: 844, axe: true, targets: true, overflow: false },
  { width: 320, height: 640, axe: false, targets: true, overflow: true },
] as const;

/** Q8's smallest control below `lg`, in CSS pixels (a point on afk's pages). */
export const MIN_TARGET = 44;

/**
 * When a page is read (AFK-2195): once its load event has fired, every URL it
 * has requested has answered at least once, finished or failed, no URL it
 * hadn't requested before has gone out for `QUIET_MS`, and `DRAW_MS` has
 * passed since the last of those first answers, so the page can draw what it
 * got. Then the page itself must go idle (`requestIdleCallback`, asked for
 * from the next frame, AFK-9834) with nothing new asked meanwhile (AFK-2239): a page asks for its data from an effect
 * once it has hydrated, and on a slow CPU hydration can outlast the quiet
 * second, so a quiet network alone would read it before it had asked. A
 * repeat request for a URL already answered doesn't hold it, since
 * with the live channel shut every `useDetail` re-polls on its own interval;
 * nor do WebSockets, EventSource streams or Next's link prefetches. A page
 * still waiting `SETTLE_CAP_MS` after its load is read as it stands, and that
 * page and width is recorded unsettled.
 */
const QUIET_MS = 1_000;
const DRAW_MS = 250;
export const SETTLE_CAP_MS = 15_000;
/**
 * A leg's budget (AFK-2750): past it, the leg starts no new place, and those
 * it hasn't started are left for the next leg, which the clock runs at once.
 * A place already begun keeps its own caps, so no place is read unsettled
 * because the walk ran out. Route timings judge what finishes 10 minutes
 * after the server starts, and the walk starts at 2, so on a quiet board one
 * leg reads every place before then. On a busy one the legs after it run on
 * past 10 minutes, as short as the walk can be, since a single budget that
 * held at a load average of 33 failed a place at 72. Its own page loads
 * aren't judged: the headless shell says it is headless, and `isAutomated`
 * tallies them apart (AFK-2470).
 */
export const WALK_MS = 5 * 60_000;
/**
 * How many pages the walk reads at once (AFK-2573), each in a browser
 * context of its own. A place's time is mostly waiting, for the quiet
 * second, the draw and the idle moment, so two tabs nearly halve the walk.
 * Both stay visible and focused in a headless browser, so neither is held
 * back as a background tab.
 */
const TABS = 2;
const PAGE_MS = 30_000;
/** Past this a leg's reader process is stopped (AFK-9229): a leg starts no place after `WALK_MS`, and each takes at most `PAGE_MS`. */
const READER_MS = WALK_MS + 2 * PAGE_MS + 60_000;
/**
 * The rules axe judges only on screen, which the check reads again below the
 * first screen (AFK-2511), in a viewport made as tall as the page's longest
 * scroller, up to `TALL_MAX` CSS pixels, and at each stop as it scrolls what
 * still overflows. A page's scrolling stops `STOP_MARGIN_MS` short of its
 * `PAGE_MS`, so its read never times out the whole walk.
 */
export const WALKED_RULES = ["target-size", "color-contrast"] as const;
const TALL_MAX = 40_000;
const STOP_MARGIN_MS = 5_000;

/** Whether the browser may send it: reads only, and none of the reads that write. */
export function mayRequest(method: string, url: string): boolean {
  if (method !== "GET" && method !== "HEAD") return false;
  const p = new URL(url).pathname;
  if (/^\/api\/sessions\/[^/]+\/stream/.test(p)) return false;
  if (p === "/api/inbox/seen") return false;
  // An install's callback acts on a GET (AFK-4511): the tier's stubs would answer one and change the board mid-read.
  if (p === "/api/connections/github/callback" || p === "/api/connections/github-app/callback" || p === "/api/vercel/callback") return false;
  return true;
}

/**
 * Whether it asks for a later page of a paged list (AFK-2572): a GET carrying
 * the page token afk's paged lists share, `cursor=` or `before=` (AFK-724).
 * The check reads a paged list's first page only. Its foot loads the next by
 * itself once it comes into view, as the tall viewport brings it, and afk's
 * Closed list alone has some 35 pages, which would outrun `PAGE_MS`. A later
 * page draws the same rows, so it adds time but nothing to judge. Such a
 * request is held, never answered, and nothing waits on it to settle: a
 * refused one would send the foot round again at once, without end. So the
 * foot reads `Loading…` wherever the read brought it into view. A proof can
 * let every page through with `readPages`' `laterPages`.
 */
export function laterPage(method: string, url: string): boolean {
  if (method !== "GET") return false;
  const q = new URL(url).searchParams;
  return q.has("cursor") || q.has("before");
}

/**
 * In the page: what a row's stretched link is (AFK-2533), found by what it is
 * and never by a list of the rows that draw one. An element positioned
 * absolute over the whole of its parent's padding box, as `absolute inset-0`
 * draws it, that paints nothing: no children, no text, no ground, border,
 * shadow, outline or generated content, and not an element that draws for
 * itself. axe-core finds a line's ground from what is painted at it, and
 * returns a line under such an element as incomplete (`bgOverlap`), never
 * as a violation. Since it paints nothing, hiding it changes no colour the
 * rule reads, so `contrastRun` runs `color-contrast` with each one hidden
 * and puts each back before any other rule runs. Fixed and sticky ones are
 * left alone: axe drops what floats from a line's stack.
 */
const OVERLAY_SCRIPT = `
  const DRAWS = /^(input|select|textarea|progress|meter|img|svg|canvas|video|iframe|object|embed)$/i;
  const clear = (c) => c === "transparent" || /^rgba\\(.*,\\s*0\\)$/.test(c) || /\\/\\s*0\\)$/.test(c);
  const generated = (el, at) => { const c = getComputedStyle(el, at).content; return c && c !== "none" && c !== "normal"; };
  const overlaysOf = () => {
    const out = [];
    for (const el of document.body.querySelectorAll("*")) {
      if (el.childElementCount > 0 || DRAWS.test(el.tagName) || (el.textContent || "").trim()) continue;
      const s = getComputedStyle(el);
      if (s.position !== "absolute" || s.display === "none" || s.visibility === "hidden") continue;
      if (!clear(s.backgroundColor) || s.backgroundImage !== "none" || s.boxShadow !== "none") continue;
      if ([s.borderTopWidth, s.borderRightWidth, s.borderBottomWidth, s.borderLeftWidth].some((w) => parseFloat(w) > 0)) continue;
      if (s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0) continue;
      if (generated(el, "::before") || generated(el, "::after")) continue;
      const p = el.parentElement;
      if (!p || p.clientWidth === 0 || p.clientHeight === 0) continue;
      const r = el.getBoundingClientRect();
      const q = p.getBoundingClientRect();
      if (Math.abs(r.left - q.left - p.clientLeft) > 1 || Math.abs(r.top - q.top - p.clientTop) > 1) continue;
      if (Math.abs(r.width - p.clientWidth) > 1 || Math.abs(r.height - p.clientHeight) > 1) continue;
      out.push(el);
    }
    return out;
  };
  // axe's \`color-contrast\` in \`context\` with each overlay hidden, each put back however the run ends.
  const contrastRun = async (context, overlays) => {
    const was = overlays.map((el) => [el, el.style.getPropertyValue("display"), el.style.getPropertyPriority("display")]);
    for (const [el] of was) el.style.setProperty("display", "none", "important");
    try {
      return await axe.run(context, { runOnly: { type: "rule", values: ["color-contrast"] }, resultTypes: ["violations"], elementRef: true });
    } finally {
      for (const [el, value, priority] of was) {
        if (value) el.style.setProperty("display", value, priority);
        else el.style.removeProperty("display");
      }
    }
  };`;

/** What the page script returns: axe's violations, and afk's own two checks. */
interface PageRead {
  violations: { id: string; impact: string | null; help: string; nodes: string[] }[];
  /** Whether the page had settled when it was read (AFK-2195). */
  settled?: boolean;
  /** Whether its scrolling ran out of time before it had been through every scroller (AFK-2511). */
  cut?: boolean;
  /** Where it drew another place than the one asked for, the path and query it ended on (AFK-2722): nothing was read. */
  drew?: string;
  /** Where it read the page before it settled, the requests still out at the cap (AFK-6723). */
  waiting?: A11yWaiting[];
}

/**
 * Run in the page: axe at the tags Q8 names, then, where the width asks,
 * every visible control under `MIN_TARGET` (an inline link in a line of words
 * is exempt, as WCAG's target size exempts it), whether the page is wider
 * than the viewport, each control whose words reach past its own sides
 * (AFK-8423), and each control cut off by a box around it that hides
 * overflow (AFK-4956). Where axe runs, it keeps what it found in the page for
 * `walkScript`. Returns JSON.
 */
export function pageScript(opts: { axe: boolean; targets: boolean; overflow: boolean }): string {
  return `(async () => {
  const describe = (el) => {
    const id = el.id ? "#" + el.id : "";
    const label = el.getAttribute("aria-label") || (el.textContent || "").trim().slice(0, 40);
    return el.tagName.toLowerCase() + id + (label ? " " + JSON.stringify(label) : "");
  };
  const violations = [];
  // Each rule's finding, and the elements already in it, by the element:
  // axe's selector is positional, so one can name two rows of a windowed list.
  const byRule = new Map();
  const seen = new Map();
  const seenOf = (rule) => seen.get(rule) || seen.set(rule, new Set()).get(rule);
  let took = 0;
  const CONTROL = 'a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=link], [role=tab], [role=checkbox], [role=switch], [role=menuitem], [role=option], [role=slider], [role=radio]';
  if (${opts.axe}) {
    ${OVERLAY_SCRIPT}
    const axeFrom = performance.now();
    // Where a row's link is stretched over it, contrast is read apart, with
    // the link hidden, so no other rule sees the page without it (AFK-2533).
    const overlays = overlaysOf();
    const r = await axe.run(document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] },
      ...(overlays.length ? { rules: { "color-contrast": { enabled: false } } } : {}),
      resultTypes: ["violations"],
      elementRef: true,
    });
    const found = [...r.violations];
    if (overlays.length) found.push(...(await contrastRun(document, overlays)).violations);
    for (const v of found) {
      const kept = { id: v.id, impact: v.impact || null, help: v.help, nodes: v.nodes.map((n) => n.target.join(" ")) };
      for (const n of v.nodes) if (n.element) seenOf(v.id).add(n.element);
      byRule.set(v.id, kept);
      violations.push(kept);
    }
    took = performance.now() - axeFrom;
  }
  if (${opts.targets}) {
    const small = [];
    // Whether a link sits in a line of words (AFK-2454): up through the inline
    // elements around it to the box that draws its line, which holds words of
    // its own beside the text of the controls in it. Text in a control, or in
    // a block, flex, grid or list item within that box, is on no line of its.
    const inLine = (el) => {
      let line = el.parentElement;
      while (line && line !== document.body && getComputedStyle(line).display === "inline") line = line.parentElement;
      if (!line) return false;
      const walker = document.createTreeWalker(line, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
        acceptNode: (n) => {
          if (n.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
          if (n.matches(CONTROL)) return NodeFilter.FILTER_REJECT;
          const display = getComputedStyle(n).display;
          return display.startsWith("inline") || display === "contents" ? NodeFilter.FILTER_SKIP : NodeFilter.FILTER_REJECT;
        },
      });
      for (let t = walker.nextNode(); t; t = walker.nextNode()) {
        if (/[\\p{L}\\p{N}]/u.test(t.textContent || "")) return true;
      }
      return false;
    };
    const controls = document.querySelectorAll(CONTROL);
    for (const el of controls) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const style = getComputedStyle(el);
      if (style.visibility === "hidden") continue;
      // No target: hidden from a screen reader or inert, or clipped to
      // nothing, as base UI's native input behind a select is (AFK-2089).
      if (el.closest?.('[aria-hidden="true"], [inert]')) continue;
      if (style.clipPath === "inset(50%)" || style.clip === "rect(0px, 0px, 0px, 0px)") continue;
      // Any inline-level link, as axe's includeInlineBlock reads it: a ref
      // pill is an inline block so its icon and ref never wrap apart (AFK-2603).
      if (el.tagName === "A" && /^inline(-block|-flex|-grid)?$/.test(style.display) && inLine(el)) continue;
      if (r.width < ${MIN_TARGET} || r.height < ${MIN_TARGET}) small.push(describe(el) + " " + Math.round(r.width) + "×" + Math.round(r.height));
    }
    if (small.length) violations.push({ id: "target-44", impact: "serious", help: "Controls are at least ${MIN_TARGET}pt below lg", nodes: small });
  }
  if (${opts.overflow}) {
    const doc = document.documentElement;
    if (doc.scrollWidth > window.innerWidth + 1) {
      const wide = [];
      for (const el of document.body.querySelectorAll("*")) {
        const r = el.getBoundingClientRect();
        if (r.right > window.innerWidth + 1 && r.width > 0 && el.children.length === 0) wide.push(describe(el) + " to " + Math.round(r.right));
        if (wide.length >= 10) break;
      }
      violations.push({ id: "overflow-320", impact: "serious", help: "Nothing overflows its column", nodes: wide.length ? wide : ["the page is " + doc.scrollWidth + " wide"] });
    }
    // A control whose words reach past its own sides (AFK-8423), whether or
    // not the page is wider: one Range per text node holding a letter or a
    // digit, each line of it against the control's box, left and right only,
    // so the lines a clamp hides below it are no matter. A field's words, and
    // a control's nested inside, are read apart or not at all; text clipped to
    // nothing, truncated to an ellipsis or in a box that scrolls is left out.
    const clippedAway = (st) => st.clipPath === "inset(50%)" || st.clip === "rect(0px, 0px, 0px, 0px)";
    const spills = (text, control) => {
      let edge = false;
      for (let el = text.parentElement; el; el = el.parentElement) {
        const st = getComputedStyle(el);
        if (st.visibility === "hidden" || clippedAway(st)) return false;
        if (!edge && st.overflowX !== "visible") {
          edge = true;
          if (st.textOverflow === "ellipsis" || st.overflowX === "auto" || st.overflowX === "scroll") return false;
        }
        if (el === control) return true;
      }
      return false;
    };
    const past = [];
    for (const el of document.querySelectorAll(CONTROL)) {
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) continue;
      const box = el.getBoundingClientRect();
      if (box.width === 0 || box.height === 0 || el.closest?.('[aria-hidden="true"], [inert]')) continue;
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
        acceptNode: (n) => n.nodeType === Node.TEXT_NODE ? NodeFilter.FILTER_ACCEPT : n.matches(CONTROL) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP,
      });
      let most = 0;
      for (let t = walker.nextNode(); t; t = walker.nextNode()) {
        if (!/[\\p{L}\\p{N}]/u.test(t.textContent || "") || !spills(t, el)) continue;
        const range = document.createRange();
        range.selectNodeContents(t);
        for (const line of range.getClientRects()) {
          if (line.width === 0) continue;
          most = Math.max(most, box.left - line.left, line.right - box.right);
        }
      }
      if (most > 1) past.push(describe(el) + " by " + Math.round(most));
      if (past.length >= 10) break;
    }
    // A control cut off by a box around it that hides overflow (AFK-4956),
    // which keeps the page from growing wider, so its width shows nothing:
    // read up from the control, each axis against the inside of each box
    // that hides it (hidden or clip), and no further along an axis once a
    // box scrolls along it, whose content a person scrolls to, nor at all
    // past a layer a frame moves into view (data-pans, a C4 view's drawing).
    // As for words, a control clipped to nothing or hidden is left out, and
    // so is a box that truncates to an ellipsis, sideways; downwards, a box
    // clamped to lines, or held to a height its classes open while focus is
    // inside, is the clamp rule's.
    // Only a box on the control's chain of containing blocks clips it (CSS
    // 2.1, 11.1.1, AFK-9001): an absolute or fixed box's is its offsetParent,
    // which in the check's Chrome names exactly the box that holds it, and
    // null for a fixed box nothing holds, which the viewport does, so no box
    // past it counts; any other box's is its parent, as is an SVG element's,
    // which has no offsetParent. A box drawn inline, or as its contents,
    // clips nothing and scrolls nothing.
    const holder = (node, st) => /^(absolute|fixed)$/.test(st.position) && "offsetParent" in node ? node.offsetParent : node.parentElement;
    const HIDES = /^(hidden|clip)$/;
    const SCROLLS = /^(auto|scroll|overlay)$/;
    const cut = [];
    for (const el of document.querySelectorAll(CONTROL)) {
      if (cut.length >= 10) break;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || el.closest?.('[aria-hidden="true"], [inert]')) continue;
      const own = getComputedStyle(el);
      if (own.visibility === "hidden" || clippedAway(own)) continue;
      let x = true, y = true, most = 0, gone = false;
      let next = holder(el, own);
      for (let a = el.parentElement; a && a !== document.body && (x || y); a = a.parentElement) {
        if (a.hasAttribute("data-pans")) break;
        const st = getComputedStyle(a);
        if (clippedAway(st)) { gone = true; break; }
        if (a !== next) continue;
        next = holder(a, st);
        if (/^(inline|contents)$/.test(st.display)) continue;
        const b = a.getBoundingClientRect();
        const left = b.left + a.clientLeft, top = b.top + a.clientTop;
        const clamped = st.getPropertyValue("-webkit-line-clamp") !== "none" || /(^|\\s)has-\\[:focus-visible\\]:max-h-none(\\s|$)/.test(a.getAttribute("class") || "");
        if (x && HIDES.test(st.overflowX) && st.textOverflow !== "ellipsis") most = Math.max(most, left - r.left, r.right - (left + a.clientWidth));
        if (y && HIDES.test(st.overflowY) && !clamped) most = Math.max(most, top - r.top, r.bottom - (top + a.clientHeight));
        if (SCROLLS.test(st.overflowX)) x = false;
        if (SCROLLS.test(st.overflowY)) y = false;
      }
      if (!gone && most > 1) cut.push(describe(el) + " cut off by " + Math.round(most));
    }
    past.push(...cut);
    // A page's own column scrolling sideways (AFK-8387), which keeps the page
    // from growing wider as a box that hides overflow does. Computed style
    // can't tell a box drawn only to scroll down from one drawn to scroll
    // sideways, since overflow-y: auto computes overflow-x as auto too, so
    // every box that scrolls sideways and is wider inside is probed at once:
    // its overflow-y set to visible, its overflow-x read, every style put
    // back exactly before any geometry is read. Where overflow-x reads
    // visible, the box was drawn to scroll only along the other axis, and
    // what it holds past the inside of its padding is named: an element with
    // no children, or one holding words that run past, read line by line as
    // above, where the box is on its chain of containing blocks with nothing
    // between that scrolls, hides or pans sideways. Where nothing is found,
    // the box itself is named with how far it scrolls.
    const wider = [];
    for (const el of document.body.querySelectorAll("*")) {
      if (SCROLLS.test(getComputedStyle(el).overflowX) && el.scrollWidth > el.clientWidth + 1) wider.push(el);
    }
    const probed = wider.map((el) => ({ el, had: el.hasAttribute("style"), value: el.style.getPropertyValue("overflow-y"), priority: el.style.getPropertyPriority("overflow-y") }));
    for (const k of probed) k.el.style.setProperty("overflow-y", "visible", "important");
    const columns = probed.filter((k) => getComputedStyle(k.el).overflowX === "visible").map((k) => k.el);
    for (const k of probed) {
      k.el.style.removeProperty("overflow-y");
      if (k.value) k.el.style.setProperty("overflow-y", k.value, k.priority);
      if (!k.had && !k.el.getAttribute("style")) k.el.removeAttribute("style");
    }
    const heldBy = (node, box) => {
      let next = holder(node, getComputedStyle(node));
      for (let a = node.parentElement; a; a = a.parentElement) {
        if (a === box) return next === box;
        if (a.hasAttribute("data-pans")) return false;
        if (a !== next) continue;
        const st = getComputedStyle(a);
        next = holder(a, st);
        if (/^(inline|contents)$/.test(st.display)) continue;
        if (st.overflowX !== "visible") return false;
      }
      return false;
    };
    const spilt = [];
    for (const col of columns) {
      if (spilt.length >= 10) break;
      const b = col.getBoundingClientRect();
      const own = getComputedStyle(col);
      if (b.width === 0 || b.height === 0 || own.visibility === "hidden" || clippedAway(own) || col.closest?.('[aria-hidden="true"], [inert]')) continue;
      // Positions as at no sideways scroll, against the content edges.
      const shift = col.scrollLeft;
      const start = b.left + col.clientLeft + parseFloat(own.paddingLeft);
      const end = b.left + col.clientLeft + col.clientWidth - parseFloat(own.paddingRight);
      const reach = new Map();
      const mark = (el, left, right) => {
        const most = Math.max(start - (left + shift), right + shift - end);
        if (most > 1) reach.set(el, Math.max(reach.get(el) || 0, most));
      };
      const visible = (el) => {
        const st = getComputedStyle(el);
        return st.visibility !== "hidden" && !clippedAway(st);
      };
      for (const el of col.querySelectorAll("*")) {
        if (el.children.length) continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0 || !visible(el) || !heldBy(el, col)) continue;
        mark(el, r.left, r.right);
      }
      const walker = document.createTreeWalker(col, NodeFilter.SHOW_TEXT);
      for (let t = walker.nextNode(); t; t = walker.nextNode()) {
        const el = t.parentElement;
        if (!el || !/[\\p{L}\\p{N}]/u.test(t.textContent || "") || !visible(el)) continue;
        if (el !== col) {
          const st = getComputedStyle(el);
          if (!/^(inline|contents)$/.test(st.display) && st.overflowX !== "visible") continue;
          if (!heldBy(el, col)) continue;
        }
        const range = document.createRange();
        range.selectNodeContents(t);
        for (const line of range.getClientRects()) if (line.width > 0) mark(el, line.left, line.right);
      }
      if (!reach.size) spilt.push(describe(col) + " scrolls " + (col.scrollWidth - col.clientWidth) + " sideways");
      for (const [el, most] of reach) {
        if (spilt.length >= 10) break;
        spilt.push(describe(el) + " past its column by " + Math.round(most));
      }
    }
    past.push(...spilt);
    if (past.length) {
      const kept = violations.find((v) => v.id === "overflow-320");
      if (kept) kept.nodes.push(...past);
      else violations.push({ id: "overflow-320", impact: "serious", help: "Nothing overflows its column", nodes: past });
    }
  }
  // Kept for the walk below the first screen that follows (AFK-2511).
  if (${opts.axe}) window.__afkRead = { violations, byRule, seen, took };
  return JSON.stringify({ violations });
})()`;
}

/**
 * How much taller than the viewport the page's tallest scroller holds, in CSS
 * pixels: the window's or any box's content past its height (AFK-2511).
 */
export const TALLER_SCRIPT = `(() => {
  const root = document.scrollingElement || document.documentElement;
  const SCROLLS = /^(auto|scroll|overlay)$/;
  let most = 0;
  const h = getComputedStyle(document.body);
  if (getComputedStyle(root).overflowY !== "hidden" && h.overflowY !== "hidden") most = root.scrollHeight - root.clientHeight;
  for (const el of document.body.querySelectorAll("*")) {
    if (el.scrollHeight <= el.clientHeight + 1 || !SCROLLS.test(getComputedStyle(el).overflowY)) continue;
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) most = Math.max(most, el.scrollHeight - el.clientHeight);
  }
  return Math.max(0, Math.ceil(most));
})()`;

/**
 * Below the first screen (AFK-2511), run once `pageScript` has read the
 * page at a width where axe runs, and once the viewport has been made as tall
 * as the page's longest scroller: axe judges `WALKED_RULES` only on what is
 * on screen. It steps each scroller still overflowing — the window and every
 * box that scrolls, sideways too — a screen at a time along each axis it
 * overflows, overlapping, an inner one brought into view first, and runs
 * `WALKED_RULES` at each stop. A verdict is kept only for an element whole in
 * its box and under no sticky or fixed one, which axe would count as covering
 * it, and each element once, by the element, beside what `pageScript` found.
 * It stops where `walkMs` runs out, or where the next stop wouldn't fit in
 * it, and says so (`cut`). Returns JSON: every violation, and `cut`.
 */
export function walkScript(walkMs: number): string {
  return `(async () => {
  const { violations, byRule, seen, took } = window.__afkRead;
  const seenOf = (rule) => seen.get(rule) || seen.set(rule, new Set()).get(rule);
  let cut = false;
  ${OVERLAY_SCRIPT}
  {
    const deadline = performance.now() + ${Math.max(0, Math.round(walkMs))};
    const RULES = ${JSON.stringify(WALKED_RULES)};
    const SCROLLS = /^(auto|scroll|overlay)$/;
    const overflows = (el) => {
      const s = getComputedStyle(el);
      if (el === root) {
        const h = getComputedStyle(document.body);
        return {
          x: s.overflowX !== "hidden" && h.overflowX !== "hidden" && el.scrollWidth > el.clientWidth + 1,
          y: s.overflowY !== "hidden" && h.overflowY !== "hidden" && el.scrollHeight > el.clientHeight + 1,
        };
      }
      return { x: SCROLLS.test(s.overflowX) && el.scrollWidth > el.clientWidth + 1, y: SCROLLS.test(s.overflowY) && el.scrollHeight > el.clientHeight + 1 };
    };
    const root = document.scrollingElement || document.documentElement;
    const scrollers = [root, ...document.body.querySelectorAll("*")].filter((el) => {
      if (el !== root) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0 || getComputedStyle(el).visibility === "hidden") return false;
      }
      const o = overflows(el);
      return o.x || o.y;
    });
    // The box an element is drawn in: the viewport, cut by each ancestor
    // that clips, to the inside of its borders.
    const clipOf = (el) => {
      let box = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
      for (let a = el.parentElement; a && a !== root; a = a.parentElement) {
        const s = getComputedStyle(a);
        if (s.overflowX === "visible" && s.overflowY === "visible") continue;
        const r = a.getBoundingClientRect();
        const left = r.left + a.clientLeft, top = r.top + a.clientTop;
        box = { left: Math.max(box.left, left), top: Math.max(box.top, top), right: Math.min(box.right, left + a.clientWidth), bottom: Math.min(box.bottom, top + a.clientHeight) };
      }
      return box;
    };
    const pinned = [...document.body.querySelectorAll("*")].filter((el) => /^(sticky|fixed)$/.test(getComputedStyle(el).position));
    // A verdict counts only where its element is whole in its box, and not
    // under a sticky or fixed one, which axe would count as covering it.
    const whole = (el) => {
      const r = el.getBoundingClientRect();
      const box = clipOf(el);
      if (r.width === 0 || r.height === 0) return false;
      if (r.left < box.left - 1 || r.top < box.top - 1 || r.right > box.right + 1 || r.bottom > box.bottom + 1) return false;
      for (const p of pinned) {
        if (!p.isConnected || p.contains(el) || el.contains(p)) continue;
        const q = p.getBoundingClientRect();
        if (q.width > 0 && q.height > 0 && q.left < r.right && r.left < q.right && q.top < r.bottom && r.top < q.bottom) return false;
      }
      return true;
    };
    // Once a stop's rows have drawn: two frames, then no change for 60 ms, within 500.
    const drawn = () => new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => {
        let quiet;
        const done = () => { mo.disconnect(); clearTimeout(quiet); clearTimeout(cap); resolve(); };
        const mo = new MutationObserver(() => { clearTimeout(quiet); quiet = setTimeout(done, 60); });
        mo.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
        quiet = setTimeout(done, 60);
        const cap = setTimeout(done, 500);
      }));
    });
    const stops = (size, view) => {
      const out = [0];
      const step = Math.max(1, view - Math.min(view / 4, 120));
      for (let at = step; at < size - view; at += step) out.push(at);
      if (size - view > 0) out.push(size - view);
      return out;
    };
    // One stop's verdicts on what is on screen in \`context\`, or false where
    // the stop wouldn't fit in what is left of the time: no shorter, at first,
    // than the page's own axe run took.
    let longest = took || 0;
    const judge = async (context) => {
      const began = performance.now();
      if (began + longest >= deadline) return false;
      await drawn();
      // Found again at each stop, since a windowed list mounts rows with
      // links of their own as it scrolls (AFK-2533).
      const overlays = overlaysOf();
      const found = [];
      if (overlays.length) {
        const r = await axe.run(context, { runOnly: { type: "rule", values: RULES.filter((rule) => rule !== "color-contrast") }, resultTypes: ["violations"], elementRef: true });
        found.push(...r.violations, ...(await contrastRun(context, overlays)).violations);
      } else {
        found.push(...(await axe.run(context, { runOnly: { type: "rule", values: RULES }, resultTypes: ["violations"], elementRef: true })).violations);
      }
      for (const v of found) {
        let kept = byRule.get(v.id);
        for (const n of v.nodes) {
          if (!n.element || seenOf(v.id).has(n.element) || !whole(n.element)) continue;
          seenOf(v.id).add(n.element);
          if (!kept) {
            kept = { id: v.id, impact: v.impact || null, help: v.help, nodes: [] };
            byRule.set(v.id, kept);
            violations.push(kept);
          }
          kept.nodes.push(n.target.join(" "));
        }
      }
      longest = Math.max(longest, performance.now() - began);
      return true;
    };
    // The page as the tall viewport draws it, then each scroller still overflowing.
    walk: {
      if (!(await judge(document))) { cut = true; break walk; }
      for (const s of scrollers) {
        if (!s.isConnected) continue;
        const was = [scrollX, scrollY, s.scrollLeft, s.scrollTop].join();
        if (s !== root) s.scrollIntoView({ block: "start", inline: "start" });
        // Where nothing moved, its first stop is what the tall viewport judged.
        const judged = was === "0,0,0,0" && [scrollX, scrollY].join() === "0,0";
        const o = overflows(s);
        const ys = o.y ? stops(s.scrollHeight, s.clientHeight) : [s.scrollTop];
        const xs = o.x ? stops(s.scrollWidth, s.clientWidth) : [s.scrollLeft];
        for (const y of ys) {
          for (const x of xs) {
            if (judged && x === 0 && y === 0) continue;
            s.scrollTo(x, y);
            if (!(await judge(s === root ? document : s))) { cut = true; break walk; }
          }
        }
        s.scrollTo(0, 0);
      }
    }
  }
  return JSON.stringify({ violations, cut });
})()`;
}

/** A page's read as findings: one per rule, its first few elements as a sample. */
export function findingsOf(page: string, width: number, read: PageRead): A11yFinding[] {
  return read.violations.map((v) => ({
    rule: v.id,
    impact: v.impact,
    help: v.help,
    page,
    width,
    nodes: v.nodes.length,
    sample: v.nodes.slice(0, 3).map((n) => n.slice(0, 200)),
  }));
}

const placeOf = (p: A11yPlace) => `${p.page} ${p.width}`;

// Across installs a place is its name, never its URL (AFK-2794): a pane read
// at one thing is the same place whichever thing it drew.
const ruleAt = (f: Pick<A11yFinding, "rule" | "page" | "width">) => `${f.rule} ${pageName(f.page)} ${f.width}`;
const namedPlace = (p: A11yPlace) => `${pageName(p.page)} ${p.width}`;

type Earlier = Pick<A11yCheck, "findings" | "unsettled"> & { version?: string; undrawn?: A11yUndrawn[] };

/**
 * What this install broke that the reads before it didn't: a rule on a place
 * at a width, the place by its name, so a page of one thing, or a pane, that
 * drew another thing calls nothing new for that. `earlier` is the reads
 * before it, newest first, and the newest that read the place judges it
 * (AFK-3028). A read passes the place on to the one before where it named it
 * not drawn (AFK-2722), left it unsettled (AFK-2195) or couldn't read it
 * (AFK-2750), and where it cut it short, passes on only the rules it left
 * partial (AFK-2511). Where no read judges, a rule is new only if every read
 * passed it on as not drawn, as at a place never read; one left unsettled or
 * cut short anywhere excuses it.
 */
export function newSince(earlier: Earlier[], now: A11yFinding[]): A11yFinding[] {
  return judgesOf(earlier, now)
    .filter((j) => j.isNew)
    .map((j) => j.finding);
}

/** Each finding with the read that judged it, if any, and whether it is new there. */
function judgesOf(earlier: Earlier[], now: A11yFinding[]): { finding: A11yFinding; by: string | null; isNew: boolean }[] {
  const reads = earlier.map((c) => ({
    version: c.version,
    had: new Set(c.findings.map(ruleAt)),
    undrawn: new Set((c.undrawn ?? []).map((u) => u.name)),
    unjudged: new Set(c.unsettled.filter((p) => !p.rules).map(namedPlace)),
    partial: new Set(c.unsettled.flatMap((p) => (p.rules ?? []).map((rule) => ruleAt({ rule, ...p })))),
  }));
  return now.map((finding) => {
    let excused = false;
    for (const r of reads) {
      if (r.undrawn.has(pageName(finding.page))) continue;
      if (r.unjudged.has(namedPlace(finding)) || r.partial.has(ruleAt(finding))) {
        excused = true;
        continue;
      }
      return { finding, by: r.version ?? null, isNew: !r.had.has(ruleAt(finding)) };
    }
    return { finding, by: null, isNew: !excused };
  });
}

/**
 * How `check` stands beside the whole reads of other installs among `checks`
 * that came before it: the newest (`before`), what is new since them
 * (`newSince`), and each place and width whose findings a read further back
 * than `before` judged (`judgedBy`), with the rules it judged there. The wake
 * and `read_accessibility_check` both judge by it.
 */
export function judged(
  check: Pick<A11yCheck, "version" | "checkedAt" | "findings">,
  checks: A11yCheck[],
): { before: A11yCheck | null; newSince: A11yFinding[]; judgedBy: { place: string; width: number; rules: string[]; by: string }[] } {
  const earlier = checks
    .filter((c) => c.version !== check.version && c.outcome === "read" && c.checkedAt <= check.checkedAt)
    .sort((a, b) => b.checkedAt.localeCompare(a.checkedAt));
  const before = earlier[0] ?? null;
  const judges = judgesOf(earlier, check.findings);
  const judgedBy: { place: string; width: number; rules: string[]; by: string }[] = [];
  for (const j of judges) {
    if (!j.by || j.by === before?.version) continue;
    const place = pageName(j.finding.page);
    const at = judgedBy.find((g) => g.place === place && g.width === j.finding.width && g.by === j.by);
    if (at) at.rules.push(j.finding.rule);
    else judgedBy.push({ place, width: j.finding.width, rules: [j.finding.rule], by: j.by });
  }
  return { before, newSince: judges.filter((j) => j.isNew).map((j) => j.finding), judgedBy };
}

/** The places a read left unsettled, those whose scrolling it cut short (AFK-2511), and those it couldn't read (AFK-2750). */
export function placesLeft(unsettled: A11yPlace[]): { unsettled: A11yPlace[]; cut: A11yPlace[]; failed: A11yPlace[] } {
  return {
    unsettled: unsettled.filter((p) => !p.rules && p.failed === undefined),
    cut: unsettled.filter((p) => p.rules),
    failed: unsettled.filter((p) => p.failed !== undefined),
  };
}

/** A page's name as *Worth a look* says it, e.g. "Overview" for `/`, from the place it reads. */
export function pageName(page: string): string {
  const found = matchPlace(page);
  if (found) return found.spec.name.replace(/\{(\w+)\}/g, (_, k: string) => found.said[k] ?? k);
  if (page === "/") return "Overview";
  const word = page.slice(1);
  return word.charAt(0).toUpperCase() + word.slice(1);
}

/** The place a page's URL reads, where one names it. */
function specOf(page: string): A11yPlaceSpec | null {
  return matchPlace(page)?.spec ?? null;
}

/** The first place whose URL matches a page's, with what each of its names said. */
function matchPlace(page: string): { spec: Extract<A11yPlaceSpec, { read: string }>; said: Record<string, string> } | null {
  for (const p of A11Y_PLACES) {
    if (!("read" in p)) continue;
    const keys: string[] = [];
    const source = p.read.split(/(\{[\w.]+\})/).map((part) => {
      const k = /^\{([\w.]+)\}$/.exec(part)?.[1];
      if (!k) return part.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
      keys.push(k);
      // An Inbox item's key starts with its kind's, so each kind is a place of its own.
      const kind = k.startsWith("inbox.") ? (k.slice("inbox.".length) as InboxKind | InboxLead) : null;
      if (kind) return `(${encodeURIComponent(inboxKeyPrefix(kind))}[^/?&]*)`;
      // A board's file is a path of its own, slashes and all.
      return k === "designBoard" ? "([^?&]+)" : "([^/?&]+)";
    });
    const m = new RegExp(`^${source.join("")}$`).exec(page);
    if (!m) continue;
    const said = Object.fromEntries(keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
    return { spec: p, said };
  }
  return null;
}

/**
 * How many places went unsettled, how many were cut short, and how many went
 * unread, as the log line says it, naming the first of each and, where it
 * still waited on a request, the one it had waited on longest (AFK-6723).
 */
export function unsettledWords(places: A11yPlace[]): string {
  const { unsettled, cut, failed } = placesLeft(places);
  const at = (p: A11yPlace) => `${pageName(p.page)} at ${p.width}`;
  const held = (p: A11yPlace) => (p.waiting && p.waiting.length > 0 ? `, waiting on ${p.waiting[0].url} for ${(p.waiting[0].ms / 1000).toFixed(1)} s` : "");
  const words = [
    unsettled.length > 0 ? `${unsettled.length} page-and-width place(s) unsettled, first ${at(unsettled[0])}${held(unsettled[0])}` : "every page and width settled",
  ];
  if (cut.length > 0) words.push(`${cut.length} place(s) not scrolled through in time, first ${at(cut[0])}`);
  if (failed.length > 0) words.push(`${failed.length} place(s) it couldn't read, first ${at(failed[0])} (${failed[0].failed}${held(failed[0])})`);
  return words.join("; ");
}

/** The places a read couldn't draw, as the log line says them: "" where it drew every one. */
export function undrawnWords(undrawn: A11yUndrawn[]): string {
  if (undrawn.length === 0) return "";
  return `; ${undrawn.length} place(s) not drawn: ${undrawn.map((u) => `${u.name} (${u.why})`).join(", ")}`;
}

/** Whether a failed read is tried again on the next tick. */
export function triesAgain(c: Pick<A11yCheck, "outcome" | "tries">): boolean {
  return c.outcome === "failed" && c.tries < A11Y_TRIES;
}

/**
 * Why an install's pages stand unread, as *Worth a look* says it, or null
 * where they were read, are still being read or tried, or there's no afk
 * here to read.
 */
export function unreadOf(c: Pick<A11yCheck, "outcome" | "detail" | "tries">): { outcome: string; detail: string; tries: number } | null {
  if (c.outcome === "read" || c.outcome === "reading" || c.outcome === "not here" || triesAgain(c)) return null;
  const detail = (c.detail ?? c.outcome).split("\n")[0].trim().replace(/\.$/, "");
  return { outcome: c.outcome, detail, tries: c.tries };
}

/** Each rule broken, with on how many pages and widths, most first. */
export function rulesOf(findings: A11yFinding[]): { rule: string; places: number }[] {
  const by = new Map<string, number>();
  for (const f of findings) by.set(f.rule, (by.get(f.rule) ?? 0) + 1);
  return [...by].map(([rule, places]) => ({ rule, places })).sort((a, b) => b.places - a.places || a.rule.localeCompare(b.rule));
}

/* ---------------------------------------------------------------------------
 * Reading the pages in a browser.
 * ------------------------------------------------------------------------- */

/**
 * What a leg of the walk found, the places it read before they settled, those
 * that drew another place, and those it didn't read: left for the next leg
 * once its budget was spent, or failed.
 */
export interface PagesRead {
  findings: A11yFinding[];
  unsettled: A11yPlace[];
  /** The pages that drew another place than the one asked for, each with why (AFK-2722). */
  undrawn: A11yUndrawn[];
  /** The places it didn't start, once `walkMs` was spent (AFK-2750), in the order given. */
  left: A11yPlace[];
  /** The places whose read threw, a timeout at `PAGE_MS` among them, each with why as `failed` (AFK-2750). */
  failed: A11yPlace[];
}

/** Each page at every one of `WIDTHS`, in the walk's order: a whole read's places. */
export function placesAt(pages: string[]): A11yPlace[] {
  return pages.flatMap((page) => {
    const phone = specOf(page)?.phone === true;
    return WIDTHS.filter((w) => !phone || w.width < 1024).map((w) => ({ page, width: w.width }));
  });
}

/**
 * Read each place on `origin`, in the browser at `exe`: a page given alone
 * at every width, a place at its own. Each is read once it has settled, or
 * at `capMs` after its load. A page's scrolling (AFK-2511) stops
 * `STOP_MARGIN_MS` short of its `PAGE_MS`, or, for a proof, `scrollMs` after
 * the page was opened. Once `walkMs` is spent no place starts, and those not
 * started come back as `left` (AFK-2750); one already begun keeps its caps.
 * A place whose read throws, past `PAGE_MS` or otherwise, comes back as
 * `failed` with why, and the walk goes on. A paged list's later pages are
 * held (`laterPage`) unless, for a proof, `laterPages` lets them through. It
 * reads `TABS` pages at once, each page's widths in turn, and returns what it
 * found in the pages' order. A page that drew another place than the one
 * asked for (`drewInstead`) keeps nothing it found, and its other widths
 * aren't read (AFK-2722).
 */
export async function readPages(
  origin: string,
  places: (string | A11yPlace)[],
  exe: string,
  opts: { capMs?: number; walkMs?: number; cpuSlowdown?: number; scrollMs?: number; laterPages?: boolean; pageMs?: number } = {},
): Promise<PagesRead> {
  const { Cdp: CdpClient, launch } = await import("./design-render");
  const axe = (await import("axe-core")).default as unknown as { source: string };
  // Each page once, with the widths asked of it, in the order first given.
  const pages: { page: string; widths: A11yPlace[] }[] = [];
  for (const p of places) {
    const at = typeof p === "string" ? placesAt([p]) : [p];
    const page = at[0].page;
    const had = pages.find((g) => g.page === page);
    if (had) had.widths.push(...at);
    else pages.push({ page, widths: at });
  }
  // On Linux Chrome runs without its own sandbox, which needs root (as in a copy's pod on Playwright's image, AFK-4511) or
  // user namespaces a pod's user lacks (AFK-9834): the pod is the sandbox.
  const launched = await launch(exe, { noSandbox: process.platform === "linux" });
  const cdp = await CdpClient.open(launched.socket);
  const until = Date.now() + (opts.walkMs ?? WALK_MS);
  // Each page's widths in turn, and `TABS` pages at once, kept in the pages' order.
  const read: PagesRead[] = pages.map(() => ({ findings: [], unsettled: [], undrawn: [], left: [], failed: [] }));
  let next = 0;
  const tab = async () => {
    for (let i = next++; i < pages.length; i = next++) {
      const { page, widths } = pages[i];
      for (const [k, place] of widths.entries()) {
        // A spent budget starts nothing new: the rest wait for the next leg.
        if (Date.now() >= until) {
          read[i].left.push(...widths.slice(k));
          break;
        }
        const w = WIDTHS.find((x) => x.width === place.width);
        if (!w) throw new Error(`no width ${place.width} to read ${page} at`);
        const stopBy = Date.now() + (opts.scrollMs ?? (opts.pageMs ?? PAGE_MS) - STOP_MARGIN_MS);
        let one: PageRead;
        try {
          one = await readOne(cdp, `${origin}${page}`, w, axe.source, opts.capMs ?? SETTLE_CAP_MS, stopBy, { ms: opts.pageMs ?? PAGE_MS, what: `reading ${page} at ${w.width}` }, opts.cpuSlowdown, opts.laterPages);
        } catch (e) {
          const waiting = e instanceof PlaceUnread ? e.waiting : [];
          read[i].failed.push({ ...place, failed: e instanceof Error ? e.message : String(e), ...(waiting.length > 0 ? { waiting } : {}) });
          continue;
        }
        if (one.drew) {
          // Another place was read here, so nothing found at any width is this one's.
          read[i] = { findings: [], unsettled: [], undrawn: [{ name: pageName(page), page, why: `drew ${one.drew} in its place` }], left: [], failed: [] };
          break;
        }
        read[i].findings.push(...findingsOf(page, w.width, one));
        if (!one.settled) read[i].unsettled.push({ page, width: w.width, ...(one.waiting && one.waiting.length > 0 ? { waiting: one.waiting } : {}) });
        else if (one.cut) read[i].unsettled.push({ page, width: w.width, rules: [...WALKED_RULES] });
      }
    }
  };
  try {
    // A tab that throws fails the leg, once the other tab has stopped at its next page.
    const tabs = await Promise.allSettled(Array.from({ length: Math.min(TABS, pages.length) }, () => tab().catch((e: unknown) => {
      next = pages.length;
      throw e;
    })));
    const failed = tabs.find((t) => t.status === "rejected");
    if (failed) throw failed.reason;
  } finally {
    cdp.close();
    launched.done();
  }
  return {
    findings: read.flatMap((r) => r.findings),
    unsettled: read.flatMap((r) => r.unsettled),
    undrawn: read.flatMap((r) => r.undrawn),
    left: read.flatMap((r) => r.left),
    failed: read.flatMap((r) => r.failed),
  };
}

/**
 * At most this many of the requests a place still waited on are kept with it
 * (AFK-6723), the longest. It protects the size of each place's entry in
 * `a11y_checks.unsettled`, the copy's report and `read_accessibility_check`'s
 * answer, which a page polling many URLs at the cap would otherwise grow by
 * one line each; the longest few are what point to what held the place. Five
 * is the UX manager's call on AFK-6723 (26 Nov 2026): enough to see a pattern.
 */
export const WAITING_MAX = 5;

/**
 * Follows one page's requests to tell when it has settled: each URL it asked
 * for has answered once, nothing new has gone out for `QUIET_MS`, and
 * `DRAW_MS` has passed since the last first answer. Each URL still out is
 * kept with when it was first asked for, so a read that gives up can say
 * what held it (`stillWaiting`, AFK-6723).
 */
export class Settling {
  private readonly urlOf = new Map<string, string>();
  private readonly waiting = new Map<string, number>();
  private readonly answered = new Set<string>();
  private lastAsked = 0;
  private lastAnswered = 0;

  /** `Network.requestWillBeSent`. */
  asked(p: { requestId: string; type?: string; request: { url: string; headers?: Record<string, string> } }, at: number): void {
    // A redirect sends the same request on to a new URL: the old one has answered.
    const was = this.urlOf.get(p.requestId);
    if (was) this.answer(was, at);
    if (p.type === "WebSocket" || p.type === "EventSource") return;
    if (Object.keys(p.request.headers ?? {}).some((h) => h.toLowerCase() === "next-router-prefetch")) return;
    const url = p.request.url;
    this.urlOf.set(p.requestId, url);
    if (this.answered.has(url) || this.waiting.has(url)) return;
    this.waiting.set(url, at);
    this.lastAsked = at;
  }

  /** `Network.loadingFinished` or `Network.loadingFailed`: a refused request has answered too. */
  done(requestId: string, at: number): void {
    const url = this.urlOf.get(requestId);
    this.urlOf.delete(requestId);
    if (url) this.answer(url, at);
  }

  private answer(url: string, at: number): void {
    if (!this.waiting.delete(url)) return;
    this.answered.add(url);
    this.lastAnswered = at;
  }

  settled(at: number): boolean {
    return this.waiting.size === 0 && at - this.lastAsked >= QUIET_MS && at - this.lastAnswered >= DRAW_MS;
  }

  /** Whether a URL it hadn't requested before has gone out at or after `at`. */
  askedSince(at: number): boolean {
    return this.lastAsked >= at;
  }

  /**
   * The URLs still unanswered at `at` (AFK-6723), longest waiting first, at
   * most `WAITING_MAX`: each as its path and query where it is on `origin`,
   * and how long it had waited.
   */
  stillWaiting(at: number, origin: string): A11yWaiting[] {
    return [...this.waiting]
      .sort((a, b) => a[1] - b[1])
      .slice(0, WAITING_MAX)
      .map(([url, asked]) => ({ url: onOrigin(url, origin), ms: Math.max(0, Math.round(at - asked)) }));
  }
}

/** A URL as its path and query where it is on `origin`, and whole elsewhere. */
function onOrigin(url: string, origin: string): string {
  try {
    const u = new URL(url);
    return u.origin === new URL(origin).origin ? `${u.pathname}${u.search}` : url;
  } catch {
    return url;
  }
}

/**
 * Waits until the page has settled (`Settling`) and then gone idle with
 * nothing new asked meanwhile, or until `cap`: whether it got there. Hydration
 * and the effects it runs are main-thread work, so the idle callback waits
 * them out, and whatever they asked for sends the page round again.
 */
async function settle(cdp: Cdp, sessionId: string, settling: Settling, cap: number): Promise<boolean> {
  for (;;) {
    while (!settling.settled(Date.now())) {
      if (Date.now() >= cap) return false;
      await new Promise((r) => setTimeout(r, 50));
    }
    const probed = Date.now();
    if (!(await idleIn(cdp, sessionId, cap - probed))) return false;
    // The request an effect sent can reach us just after the idle answer.
    await new Promise((r) => setTimeout(r, DRAW_MS));
    if (!settling.askedSince(probed) && settling.settled(Date.now())) return true;
  }
}

/**
 * Whether the page's main thread went idle within `ms`. The idle callback is
 * asked for from the next frame (AFK-9834): once a page has drawn something
 * after its load, Playwright's headless shell gives it no idle period until a
 * frame is asked for, so a bare `requestIdleCallback` only ever timed out.
 * The frame and the idle period share `ms`, and past it the answer is no.
 */
async function idleIn(cdp: Cdp, sessionId: string, ms: number): Promise<boolean> {
  if (ms <= 0) return false;
  const { result } = await cdp.send<{ result: { value?: boolean } }>(
    "Runtime.evaluate",
    {
      expression: `new Promise((r) => { const end = performance.now() + ${Math.round(ms)}; const t = setTimeout(() => r(false), ${Math.round(ms)}); requestAnimationFrame(() => requestIdleCallback((d) => { clearTimeout(t); r(!d.didTimeout); }, { timeout: Math.max(1, end - performance.now()) })); })`,
      awaitPromise: true,
      returnByValue: true,
    },
    sessionId,
  );
  return result.value === true;
}

/** What a place's read shares with the one that gave it up: whether it has, what to stop then, and its requests. */
interface Gone {
  closed: boolean;
  stops: (() => void)[];
  settling?: Settling;
}

/** A place that couldn't be read (AFK-6723): why, and the requests its page still waited on then. */
export class PlaceUnread extends Error {
  constructor(
    message: string,
    readonly waiting: A11yWaiting[],
  ) {
    super(message);
  }
}

/**
 * Read one place in a target and browser context of its own, closed and
 * disposed once the read ends, or once `limit.ms` has passed, whatever the
 * read is still waiting for (AFK-9229): a place past its time leaves no page
 * behind it polling the server beside the next place's. A read that fails,
 * past its time or otherwise, throws `PlaceUnread`, with the requests the
 * page still waited on (AFK-6723).
 */
async function readOne(
  cdp: Cdp,
  url: string,
  w: (typeof WIDTHS)[number],
  axeSource: string,
  capMs: number,
  stopBy: number,
  limit: { ms: number; what: string },
  cpuSlowdown?: number,
  laterPages?: boolean,
): Promise<PageRead> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${limit.what} took longer than ${limit.ms / 1000}s`)), limit.ms);
  });
  timedOut.catch(() => {});
  const gone: Gone = { closed: false, stops: [] };
  // Each is closed in the end even where the time ran out while it was being made.
  const context = cdp.send<{ browserContextId: string }>("Target.createBrowserContext", { disposeOnDetach: true });
  const target = context.then(({ browserContextId }) => cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", browserContextId }));
  target.catch(() => {});
  try {
    const { targetId } = await Promise.race([target, timedOut]);
    const read = readIn(cdp, targetId, url, w, axeSource, capMs, stopBy, gone, cpuSlowdown, laterPages);
    // Past its time the read is abandoned: whatever it still awaits fails or ends once its target closes.
    read.catch(() => {});
    return await Promise.race([read, timedOut]);
  } catch (e) {
    // What the page still waited on when it failed, to say what held it (AFK-6723).
    throw new PlaceUnread(e instanceof Error ? e.message : String(e), gone.settling?.stillWaiting(Date.now(), url) ?? []);
  } finally {
    clearTimeout(timer);
    gone.closed = true;
    for (const stop of gone.stops) stop();
    const targetId = await target.then((t) => t.targetId, () => null);
    if (targetId) await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
    const browserContextId = await context.then((c) => c.browserContextId, () => null);
    if (browserContextId) await cdp.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
  }
}

async function readIn(
  cdp: Cdp,
  targetId: string,
  url: string,
  w: (typeof WIDTHS)[number],
  axeSource: string,
  capMs: number,
  stopBy: number,
  gone: Gone,
  cpuSlowdown?: number,
  laterPages?: boolean,
): Promise<PageRead> {
  const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
  if (gone.closed) throw new Error(`${url} was given up before its target was attached to`);
  // A target closed before its load fires ends the wait too, so nothing waits on a page that is gone.
  const loaded = new Promise<void>((resolve) => {
    const off = cdp.on((method, p, sid) => {
      if ((sid === sessionId && method === "Page.loadEventFired") || (method === "Target.detachedFromTarget" && p.sessionId === sessionId)) {
        off();
        resolve();
      }
    });
    gone.stops.push(off);
  });
  const settling = new Settling();
  gone.settling = settling;
  const stopSettling = cdp.on((method, params, sid) => {
    if (sid !== sessionId) return;
    if (method === "Network.requestWillBeSent") {
      const sent = params as Parameters<Settling["asked"]>[0] & { request: { method: string } };
      // A held later page never answers, so nothing waits on it.
      if (!laterPages && laterPage(sent.request.method, sent.request.url)) return;
      settling.asked(sent, Date.now());
    }
    else if (method === "Network.loadingFinished" || method === "Network.loadingFailed") settling.done(params.requestId as string, Date.now());
  });
  gone.stops.push(stopSettling);
  const stopVetting = cdp.on((method, params, sid) => {
    if (sid !== sessionId || method !== "Fetch.requestPaused") return;
    const request = params.request as { method: string; url: string };
    const id = params.requestId as string;
    if (!laterPages && laterPage(request.method, request.url)) return;
    const verdict = mayRequest(request.method, request.url)
      ? cdp.send("Fetch.continueRequest", { requestId: id }, sessionId)
      : cdp.send("Fetch.failRequest", { requestId: id, errorReason: "BlockedByClient" }, sessionId);
    verdict.catch(() => {});
  });
  gone.stops.push(stopVetting);
  await cdp.send("Network.enable", {}, sessionId);
  await cdp.send("Network.setBypassServiceWorker", { bypass: true }, sessionId);
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, sessionId);
  await cdp.send("Page.enable", {}, sessionId);
  // Not as a phone: a phone's browser zooms a too-wide page out to fit,
  // which hides the very overflow Q8 asks about. The width is the CSS width either way.
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: w.width, height: w.height, deviceScaleFactor: 1, mobile: false }, sessionId);
  // Only to prove the check on a slow CPU (AFK-2239): the clock never slows a page.
  if (cpuSlowdown) await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpuSlowdown }, sessionId);
  await cdp.send("Page.navigate", { url }, sessionId);
  await loaded;
  if (gone.closed) throw new Error(`${url} was given up before its load`);
  const settled = await settle(cdp, sessionId, settling, Date.now() + capMs);
  const waiting = settled ? [] : settling.stillWaiting(Date.now(), url);
  // A list that drew another in its place has said so in its URL by now: nothing here is this place's.
  const ended = await cdp.send<{ result: { value?: string } }>("Runtime.evaluate", { expression: "location.href", returnByValue: true }, sessionId);
  const drew = drewInstead(url, ended.result.value ?? url);
  if (drew) return { violations: [], settled, drew };
  const out = (r: PageRead): PageRead => ({ ...r, settled, ...(waiting.length > 0 ? { waiting } : {}) });
  if (w.axe) await cdp.send("Runtime.evaluate", { expression: axeSource }, sessionId);
  const { result, exceptionDetails } = await cdp.send<{ result: { value?: string }; exceptionDetails?: { text: string } }>(
    "Runtime.evaluate",
    { expression: pageScript(w), awaitPromise: true, returnByValue: true },
    sessionId,
  );
  if (exceptionDetails || typeof result.value !== "string") throw new Error(`the check's script failed on ${url}: ${exceptionDetails?.text ?? "no result"}`);
  const read = JSON.parse(result.value) as PageRead;
  if (!w.axe) return out(read);
  return out(await readBelow(cdp, sessionId, url, w, stopBy));
}

/**
 * What is below the first screen (AFK-2511): the viewport made as tall as the
 * page's longest scroller holds, a few times over since a box can grow with
 * it, up to `TALL_MAX`, so a list in a box of its own, windowed or not, draws
 * whole at once; then `walkScript` judges it and steps what still overflows,
 * until `stopBy`.
 */
async function readBelow(cdp: Cdp, sessionId: string, url: string, w: (typeof WIDTHS)[number], stopBy: number): Promise<PageRead> {
  let height: number = w.height;
  for (let round = 0; round < 4 && Date.now() < stopBy; round++) {
    const { result } = await cdp.send<{ result: { value?: number } }>("Runtime.evaluate", { expression: TALLER_SCRIPT, returnByValue: true }, sessionId);
    const taller = Math.min(TALL_MAX, height + (result.value ?? 0));
    if (taller <= height) break;
    height = taller;
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: w.width, height, deviceScaleFactor: 1, mobile: false }, sessionId);
  }
  const { result, exceptionDetails } = await cdp.send<{ result: { value?: string }; exceptionDetails?: { text: string } }>(
    "Runtime.evaluate",
    { expression: walkScript(stopBy - Date.now()), awaitPromise: true, returnByValue: true },
    sessionId,
  );
  if (exceptionDetails || typeof result.value !== "string") throw new Error(`the check's walk below the first screen failed on ${url}: ${exceptionDetails?.text ?? "no result"}`);
  return JSON.parse(result.value) as PageRead;
}

/* ---------------------------------------------------------------------------
 * The clock.
 * ------------------------------------------------------------------------- */

export interface A11yCheckWorld {
  version: () => string;
  /** Whether this server is past its warm-up, so its pages draw as they will. */
  warm: () => boolean;
  /** A browser afk may launch, or null where there's none. */
  browser: () => string | null;
  origin: () => string;
  readPages: (origin: string, places: A11yPlace[], exe: string) => Promise<PagesRead>;
  a11yCheckOf: (version: string) => Promise<A11yCheck | null>;
  latestA11yChecks: (limit: number) => Promise<A11yCheck[]>;
  recordA11yCheck: (c: Pick<A11yCheck, "version" | "checkedAt" | "outcome" | "detail" | "findings" | "unsettled" | "undrawn" | "left" | "tries">) => Promise<void>;
  /** Stamp an install's check told to `role` at `at`, where never told: whether it was claimed. */
  claimA11yCheck: (version: string, role: string, at: string) => Promise<boolean>;
  /** Take that claim's stamp off again: the words never arrived. */
  unclaimA11yCheck: (version: string, role: string, at: string) => Promise<void>;
  pruneA11yChecks: (beforeIso: string) => Promise<void>;
  /** The product whose register Q8 is: afk's own. */
  afkProduct: () => Promise<Product | null>;
  /** What afk's pages of one thing are read at (AFK-2573). */
  thingsOf: (productId: string) => Promise<A11yThings>;
  /** Words to Q8's owner through the one door, as every told-once reading's (`FindingTell`). */
  tell: FindingTell;
  /** Its words, saying how many places of the read went unsettled, how many it couldn't scroll through in time, and how many it couldn't read. */
  words: (unsettled: number, cut: number, failed: number) => PlatformText;
  /**
   * A copy's (AFK-4511): where its read goes once it stands, for the hub
   * that started the copy to judge and tell. Set, nobody is told here, since
   * a copy holds no earlier read to judge by.
   */
  report?: (c: A11yCheck) => Promise<void>;
}

/**
 * One tick: read the running install's pages, past its warm-up, a leg at a
 * time (AFK-2750), and once the read is whole tell Q8's owner once for what
 * it broke that the last install read didn't. A leg that leaves places asks
 * the clock for the next at once (`againInMs`). A place a leg fails to read,
 * or couldn't scroll through in time, goes back for a later one, up to
 * `A11Y_TRIES`, then stands as a place it couldn't read, or as cut. Words that never arrive (the role paused, or its wake never
 * came up) are tried again next tick, and so is a leg that failed whole, up
 * to `A11Y_TRIES`, from the places it was given.
 */
export async function checkAccessibility(world: A11yCheckWorld, now: Date): Promise<{ read: boolean; woken: boolean; againInMs?: number }> {
  const at = now.toISOString();
  const version = world.version();
  let mine = await world.a11yCheckOf(version);
  let read = false;
  if (!mine || triesAgain(mine) || mine.outcome === "reading") {
    if (!world.warm()) return { read: false, woken: false };
    const product = await world.afkProduct();
    const exe = world.browser();
    // A read with places left goes on from them, and keeps what it found.
    const going = mine && mine.left.length > 0 ? mine : null;
    let outcome = "read";
    let detail: string | null = null;
    let findings: A11yFinding[] = going?.findings ?? [];
    let unsettled: A11yPlace[] = going?.unsettled ?? [];
    let undrawn: A11yUndrawn[] = going?.undrawn ?? [];
    let left: A11yPlace[] = [];
    let given: A11yPlace[] = going?.left ?? [];
    if (!product) [outcome, detail] = ["not here", "there is no active afk product on this board"];
    else if (!exe) [outcome, detail] = ["no browser", "no browser afk may launch is on this machine (AFK_STILLS_BROWSER, Playwright's, or Chrome)"];
    else {
      try {
        if (!going) {
          const things = await world.thingsOf(product.id);
          given = placesAt(pagesOf(product.slug, things));
          undrawn = undrawnOf(product.slug, things);
        }
        const leg = await world.readPages(world.origin(), given, exe);
        const triesOf = new Map(given.map((p) => [placeOf(p), p.tries ?? 0]));
        const tryAgain = (p: A11yPlace) => (triesOf.get(placeOf(p)) ?? 0) + 1 < A11Y_TRIES;
        const back = new Map(leg.left.map((p) => [placeOf(p), p]));
        const goBack = (p: A11yPlace) => back.set(placeOf(p), { page: p.page, width: p.width, tries: (triesOf.get(placeOf(p)) ?? 0) + 1 });
        // A place whose scrolling ran out goes back whole, what it found there
        // with it, so a later leg's read replaces it; only its last try stands cut.
        const recut = new Set(leg.unsettled.filter((p) => p.rules && tryAgain(p)).map(placeOf));
        // A page that drew another place keeps nothing an earlier leg found there.
        const drew = new Set(leg.undrawn.map((u) => u.page));
        findings = [...findings.filter((f) => !drew.has(f.page)), ...leg.findings.filter((f) => !recut.has(placeOf(f)))];
        unsettled = [...unsettled.filter((p) => !drew.has(p.page)), ...leg.unsettled.filter((p) => !recut.has(placeOf(p)))];
        undrawn = [...undrawn, ...leg.undrawn];
        for (const p of leg.unsettled) if (recut.has(placeOf(p))) goBack(p);
        for (const { failed, ...p } of leg.failed) {
          if (tryAgain(p)) goBack(p);
          else unsettled.push({ page: p.page, width: p.width, failed, ...(p.waiting ? { waiting: p.waiting } : {}) });
        }
        // Left in the walk's order, whichever leg's turn it was.
        left = given.flatMap((p) => back.get(placeOf(p)) ?? []);
        if (left.length > 0) outcome = "reading";
      } catch (e) {
        [outcome, detail] = ["failed", e instanceof Error ? e.message : String(e)];
        // What the failed leg was given waits for the next try.
        left = given;
      }
    }
    // A try is a read begun, or one taken up again after it failed; a leg that goes on is the same try.
    const tries = !mine ? 1 : mine.outcome === "reading" ? mine.tries : mine.tries + 1;
    await world.recordA11yCheck({ version, checkedAt: going?.checkedAt ?? at, outcome, detail, findings, unsettled, undrawn, left, tries });
    if (outcome === "reading") {
      log.info("a11y-check", `accessibility check of ${version}: read ${given.length - left.length} of ${given.length} ${going ? "place(s) left" : "place(s)"}, ${left.length} left for the next leg`);
      return { read: true, woken: false, againInMs: 0 };
    }
    log.info("a11y-check", readLine(version, { outcome, detail, findings, unsettled, undrawn, tries }));
    await world.pruneA11yChecks(new Date(now.getTime() - KEEP_MS).toISOString());
    mine = await world.a11yCheckOf(version);
    read = true;
    // A copy's read goes to the hub that started it once it stands (AFK-4511).
    if (world.report && mine && !triesAgain(mine)) await world.report(mine);
  }
  if (world.report) return { read, woken: false };
  return { read, woken: await tellNew(world, version, mine) };
}

/** The line the server logs once a read stands, or fails. */
function readLine(version: string, c: Pick<A11yCheck, "outcome" | "detail" | "findings" | "unsettled" | "undrawn" | "tries">): string {
  const again = c.outcome !== "failed" ? "" : triesAgain(c) ? `; trying again (${c.tries} of ${A11Y_TRIES})` : `; it stands after ${c.tries} tries`;
  return `accessibility check of ${version}: ${c.outcome === "read" ? `${c.findings.length} finding(s), ${unsettledWords(c.unsettled)}${undrawnWords(c.undrawn)}` : `${c.outcome}, ${c.detail}${again}`}`;
}

/**
 * Tell Q8's owner once of what the install's read broke that the reads
 * before it didn't (`judged`), where the read is whole and nobody was told:
 * whether anyone was.
 */
async function tellNew(world: Pick<A11yCheckWorld, "a11yCheckOf" | "latestA11yChecks" | "afkProduct" | "tell" | "claimA11yCheck" | "unclaimA11yCheck" | "words">, version: string, mine: A11yCheck | null): Promise<boolean> {
  if (!mine || mine.outcome !== "read" || mine.wokenAt) return false;
  if (judged(mine, await world.latestA11yChecks(20)).newSince.length === 0) return false;
  const product = await world.afkProduct();
  const owner = product ? registerOwner(READINGS.a11y.owner, product.rolesOn) : null;
  if (!product || !owner) return false;
  const left = placesLeft(mine.unsettled);
  const told = await tellOnce(world.tell, product.id, owner, {
    reading: "a11y",
    due: async () => {
      const now = await world.a11yCheckOf(version);
      return now && now.outcome === "read" && !now.wokenAt ? [now] : [];
    },
    claim: async ([c], role, at) => ((await world.claimA11yCheck(c.version, role, at)) ? [c] : []),
    unclaim: async ([c], role, at) => await world.unclaimA11yCheck(c.version, role, at),
    words: () => ({
      message: world.words(left.unsettled.length, left.cut.length, left.failed.length),
      event: { type: "a11y_check", payload: { version, unsettled: left.unsettled.length, cut: left.cut.length, failed: left.failed.length, label: READINGS.a11y.label } },
    }),
  });
  return told > 0;
}

/** What a hub's read needs (AFK-4511): the clock's world, less a browser and pages of its own, with a copy in a cell to read instead. */
export interface A11yHubWorld extends Pick<A11yCheckWorld, "version" | "warm" | "a11yCheckOf" | "latestA11yChecks" | "recordA11yCheck" | "claimA11yCheck" | "unclaimA11yCheck" | "pruneA11yChecks" | "afkProduct" | "tell" | "words"> {
  /** Whether this hub is afk's real board, the one board that reads Q8. */
  realBoard: () => boolean;
  /** Read `version` of afk in a seeded copy in the cell that serves afk's client (`a11y-copy.ts`): what the copy's read came to, or why there is none. */
  readCopy: (product: Product, version: string) => Promise<Pick<A11yCheck, "outcome" | "detail" | "findings" | "unsettled" | "undrawn" | "tries"> | { failed: string }>;
}

/**
 * One tick on a hub (AFK-4511): once per install, past its warm-up, read
 * the installed commit in a seeded copy in afk's cell, record what it came
 * to as the install's, and tell Q8's owner once of what it newly broke, as
 * a dev server's own read does. A copy is the same whichever hub starts it,
 * so only afk's real board reads: any other records `not here` and tries
 * nothing. On the real board every install ends with an outcome Overview
 * can show. A pod that hands back no read, or a commit afk's repo lacks, is
 * `failed`, tried again on later ticks up to `A11Y_TRIES`. A copy whose own
 * read didn't stand as read (no browser, or failed after its own tries) is
 * `failed` at once, since a copy of the same commit reads the same way.
 */
export async function checkAccessibilityOnHub(world: A11yHubWorld, now: Date): Promise<{ read: boolean; woken: boolean }> {
  const version = world.version();
  let mine = await world.a11yCheckOf(version);
  let read = false;
  if (!mine || triesAgain(mine)) {
    if (!world.warm()) return { read: false, woken: false };
    const product = world.realBoard() ? await world.afkProduct() : null;
    const tries = (mine?.tries ?? 0) + 1;
    const none = { findings: [], unsettled: [], undrawn: [] };
    let c: Pick<A11yCheck, "outcome" | "detail" | "findings" | "unsettled" | "undrawn" | "tries">;
    if (!world.realBoard()) c = { outcome: "not here", detail: "only afk's real board reads Q8: a read of a seeded copy is the same whichever hub starts it", ...none, tries };
    else if (!product) c = { outcome: "failed", detail: "there is no active afk product on this board", ...none, tries };
    else {
      const r = await world.readCopy(product, version).catch((e: unknown) => ({ failed: `afk's read of its copy failed: ${e instanceof Error ? e.message : String(e)}` }));
      if ("failed" in r) c = { outcome: "failed", detail: r.failed, ...none, tries };
      else if (r.outcome !== "read") c = { outcome: "failed", detail: `its copy's read stood as ${r.outcome}: ${r.detail ?? "it said no more"}`, ...none, tries: A11Y_TRIES };
      else c = { ...r, tries };
    }
    await world.recordA11yCheck({ version, checkedAt: now.toISOString(), ...c, left: [] });
    log.info("a11y-check", readLine(version, c));
    await world.pruneA11yChecks(new Date(now.getTime() - KEEP_MS).toISOString());
    mine = await world.a11yCheckOf(version);
    read = true;
  }
  return { read, woken: await tellNew(world, version, mine) };
}

/**
 * What the board's pages of one thing and panes are read at, on `productId`
 * (afk): `a11yThingsOf`, and an Inbox item of each kind from `items` whose
 * owner, as `inboxOwner` reads the board, is afk's client or nobody. The
 * tier's seed test reads it too, so a kind the seed draws none of fails
 * there (AFK-2814).
 */
export async function boardThingsOf(productId: string, items: InboxItem[]): Promise<A11yThings> {
  const db = { ...(await import("./store/bound/a11y-checks")), ...(await import("./store/bound/audit")), ...(await import("./store/bound/products")), ...(await import("./store/bound/sessions")) };
  const { productReads } = await import("./reach");
  const [things, reads, products, pools, held] = await Promise.all([
    db.a11yThingsOf(productId),
    productReads(productId),
    db.listProducts(),
    (await import("./pool-read")).readPools(),
    db.openHeldSettings(),
  ]);
  const clientOf = new Map(products.map((p) => [p.id, p.clientId]));
  const facts: InboxOwnerFacts = {
    productClient: (id) => (reads.has(id) ? clientOf.get(id) : undefined),
    sessionClient: async (id) => {
      const s = await db.getSession(id);
      if (!s) return undefined;
      if (s.altitude === "client") return s.attachId;
      if (s.altitude === "product") return clientOf.get(s.attachId);
      const todo = await db.getTodo(s.attachId);
      return todo ? clientOf.get(todo.productId) : undefined;
    },
    // The clients whose pool, own or used, holds the account (AFK-2754).
    accountClients: (id) => pools.clientsHolding(id).map((c) => c.id),
    heldScope: async (id) => held.find((h) => h.id === id)?.scope,
  };
  const mine = clientOf.get(productId) ?? "";
  return { ...things, inbox: await inboxThings(items, mine, (i) => inboxOwner(i, facts)) };
}

async function platformWorld(): Promise<A11yCheckWorld> {
  // A copy a hub reads its install in (AFK-4511), told where its read goes.
  const reportTo = process.env.AFK_A11Y_REPORT?.trim();
  const db = { ...(await import("./store/bound/a11y-checks")), ...(await import("./store/bound/products")) };
  const { roleWakes } = await import("./role-wakes");
  const { afkOf, runningVersion } = await import("./route-timings");
  const { stillsBrowsers } = await import("./design-render");
  const { a11yWords } = await import("./wakes");
  const { sharedInbox } = await import("./inbox");
  const { readPagesApart } = await import("./a11y-reader");
  return {
    version: runningVersion,
    warm: () => process.uptime() * 1000 >= SETTLE_AFTER_BOOT_MS,
    browser: () => stillsBrowsers()[0] ?? null,
    origin: () => `http://127.0.0.1:${process.env.PORT ?? "3000"}`,
    // In a process of its own, so no request a page makes waits on this server's thread (AFK-9229).
    readPages: async (origin, places, exe) => await readPagesApart<PagesRead>(origin, places, exe, { log: (line) => log.info("a11y-check", line), stopMs: READER_MS }),
    a11yCheckOf: db.a11yCheckOf,
    latestA11yChecks: db.latestA11yChecks,
    recordA11yCheck: db.recordA11yCheck,
    claimA11yCheck: db.claimA11yCheck,
    unclaimA11yCheck: db.unclaimA11yCheck,
    pruneA11yChecks: db.pruneA11yChecks,
    afkProduct: async () => afkOf(await db.listProducts("active")),
    thingsOf: async (productId) => await boardThingsOf(productId, (await sharedInbox()).items),
    tell: findingTell(roleWakes, "a11y"),
    words: a11yWords,
    ...(reportTo ? { report: async (c: A11yCheck) => await writeReport(reportTo, c) } : {}),
  };
}

/** A copy's read, written whole for its pod to hand back (AFK-4511): to a file beside it first, then moved, so the pod never reads half of one. */
async function writeReport(to: string, c: A11yCheck): Promise<void> {
  const { mkdir, rename, writeFile } = await import("node:fs/promises");
  const path = await import("node:path");
  await mkdir(path.dirname(to), { recursive: true });
  const { outcome, detail, findings, unsettled, undrawn, tries } = c;
  await writeFile(`${to}.part`, JSON.stringify({ outcome, detail, findings, unsettled, undrawn, tries }));
  await rename(`${to}.part`, to);
  log.info("a11y-check", `the copy's read of ${c.version} is written for its hub to judge`);
}

async function hubWorld(): Promise<A11yHubWorld> {
  const db = { ...(await import("./store/bound/a11y-checks")), ...(await import("./store/bound/products")) };
  const { roleWakes } = await import("./role-wakes");
  const { afkOf, runningVersion } = await import("./route-timings");
  const { a11yWords } = await import("./wakes");
  const { isRealBoard } = await import("./repo-path");
  const { readCopyInCell } = await import("./a11y-copy");
  return {
    version: runningVersion,
    warm: () => process.uptime() * 1000 >= SETTLE_AFTER_BOOT_MS,
    realBoard: () => isRealBoard(),
    readCopy: readCopyInCell,
    a11yCheckOf: db.a11yCheckOf,
    latestA11yChecks: db.latestA11yChecks,
    recordA11yCheck: db.recordA11yCheck,
    claimA11yCheck: db.claimA11yCheck,
    unclaimA11yCheck: db.unclaimA11yCheck,
    pruneA11yChecks: db.pruneA11yChecks,
    afkProduct: async () => afkOf(await db.listProducts("active")),
    tell: findingTell(roleWakes, "a11y"),
    words: a11yWords,
  };
}

export const a11yCheckClock: ClockSpec = {
  name: "accessibility check",
  everyMs: CHECK_MS,
  // Its first look as soon as the pages have settled, not a tick later.
  first: SETTLE_AFTER_BOOT_MS,
  // A dev server reads itself; a hub reads its install in a copy in its cell (AFK-4511).
  on: "both",
  tick: async (now) => ((await import("./hub")).onHub() ? hubTick(now) : await checkAccessibility(await platformWorld(), now)),
};

const reading = globalThis as unknown as { __afkA11yHubRead?: Promise<unknown> };

/**
 * A hub's tick (AFK-4511): its read runs for as long as its copy's pod
 * takes, up to hours with a wait for room, so the tick starts it and
 * returns, as the replays' clock starts a replay, rather than hold the
 * clock's promise hooks on every request that long. One at a time, across
 * every copy of this module.
 */
function hubTick(now: Date): { started: boolean } {
  if (reading.__afkA11yHubRead) return { started: false };
  reading.__afkA11yHubRead = hubWorld()
    .then((world) => checkAccessibilityOnHub(world, now))
    .catch((e: unknown) => log.warn("a11y-check", "the hub's accessibility read failed", e))
    .finally(() => {
      reading.__afkA11yHubRead = undefined;
    });
  return { started: true };
}
