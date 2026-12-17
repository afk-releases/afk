import { getProduct } from "./store/bound/products";
import { recordPush } from "./store/bound/push-log";
import { deletePushDevice, listPushDevices } from "./store/bound/push";
import { getSession } from "./store/bound/sessions";
import { getSetting, getSettings, setSetting } from "./store/bound/settings";
import { type PushDevice, type PushDeviceOutcome, type PushKind, type PushWithheld } from "./domain/activity";
import { type Account, refuserOf } from "./domain/clients";
import { type AssemblyState, type DemoDeck } from "./domain/demo-deck";
import { type Product } from "./domain/products";
import { type SessionRest } from "./domain/sessions";
import { type Todo } from "./domain/todos";
import { surfacedTitle } from "./scheduled";
import { boardFormat } from "./board-calendar";
import { regainAt } from "./provider-stop";
import { resetWords } from "./usage-limit";
import { addressees } from "./owners";
import { hrefForSession, roleHref, todoHref, whereFor } from "./session-where";
import { COMMAND_TOOL, DECLARED_TOOL_CARD, DELIVERY_TOOL, OPS_POLICY_TOOL, QUESTIONS_TOOL, REPO_GUARDS_CARD, UPSTREAM_ISSUE_CARD } from "./transcript";
import { log as serverLog } from "./log";

/**
 * Web Push: the machine taps you on the shoulder when a session is blocked on
 * a human, wherever you are.
 *
 * ## What this needs to work at all
 *
 * A push subscription can only be minted by a service worker, and a service
 * worker can only be registered in a *secure context* — https, or localhost.
 * A hub is reached at its https origin, a real certificate, from every
 * device, the phone included; a dev server at `http://localhost`, secure by
 * the localhost exemption.
 *
 * The origin is host configuration, not code — this module works the moment
 * the browser can hand it a subscription, and the switch on Settings
 * (`PushToggle`) says so when it can't.
 *
 * A subscription is bound to the origin that created it, so two origins are
 * two separate devices as far as this table is concerned. That is correct: they are two separate installed apps.
 */

/** The keypair, both halves in one setting as JSON (AFK-654). */
const VAPID_PAIR = "push.vapid";
/** Where the halves were kept before AFK-654, one setting each: still read. */
const VAPID_PUBLIC = "push.vapid.public";
const VAPID_PRIVATE = "push.vapid.private";

/**
 * The VAPID `sub` claim: who to shout at if this application server
 * misbehaves. Push services want a real mailto: or https: and nothing more —
 * the project's own URL answers that without putting a personal address in
 * front of Google and Apple.
 */
const VAPID_SUBJECT =
  process.env.AFK_VAPID_SUBJECT ?? "https://github.com/laurence79/afk";

/** web-push, loaded at the call so a file that never pushes never loads it (AFK-2346). */
async function webPush(): Promise<typeof import("web-push")> {
  return (await import("web-push")).default;
}

/**
 * The application server's identity, minted once and kept in settings.
 *
 * Not an env var (as the Next guide has it) because the keypair is *state*,
 * not configuration: every live subscription is signed against it, so losing
 * it silently invalidates every device. Settings live in the same database as
 * the subscriptions, so a copy of the board carries both halves or neither.
 */
async function vapid(): Promise<{ publicKey: string; privateKey: string }> {
  const { [VAPID_PUBLIC]: publicKey, [VAPID_PRIVATE]: privateKey, [VAPID_PAIR]: pair } = await getSettings([
    VAPID_PUBLIC,
    VAPID_PRIVATE,
    VAPID_PAIR,
  ]);
  if (publicKey && privateKey) return { publicKey, privateKey };
  const kept = readPair(pair);
  if (kept) return kept;
  // Two first mints can interleave (AFK-654): each writes the pair whole, only
  // where none is kept yet, and both then use whichever pair landed, so the
  // halves never come from two different mints.
  const fresh = (await webPush()).generateVAPIDKeys();
  await setSetting(VAPID_PAIR, JSON.stringify({ publicKey: fresh.publicKey, privateKey: fresh.privateKey }), { ifAbsent: true });
  const stored = readPair(await getSetting(VAPID_PAIR));
  if (!stored) throw new Error("the VAPID keypair kept in settings is unreadable");
  return stored;
}

function readPair(raw: string | null): { publicKey: string; privateKey: string } | null {
  if (!raw) return null;
  try {
    const { publicKey, privateKey } = JSON.parse(raw) as { publicKey?: unknown; privateKey?: unknown };
    return typeof publicKey === "string" && typeof privateKey === "string" ? { publicKey, privateKey } : null;
  } catch {
    return null;
  }
}

/** What a browser needs before it can call `pushManager.subscribe`. */
export async function vapidPublicKey(): Promise<string> {
  return (await vapid()).publicKey;
}

/** The notification's shape, as `public/sw.js` reads it off the wire. */
interface PushPayload {
  title: string;
  body: string;
  /** Same-origin path to open on tap; the worker resolves it itself. */
  url: string;
  /** Collapse key — one live notification per session, not one per prompt. */
  tag: string;
  /** The Inbox items it carries (AFK-686): what an open app closes it by once they have all left. */
  keys?: string[];
}

/**
 * What tells a service worker to close the notification under `tag`
 * (AFK-686): an Inbox item was acted on somewhere else. It shows nothing.
 */
interface ClosePayload {
  close: string;
}

/**
 * Which devices are these people's (AFK-1040): each device records the
 * person who turned pushes on in it. A device from before is the Mac's one
 * person's, and on a hub nobody's until its person turns pushes on again.
 * Null people is every device, for what isn't addressed (a test, a close).
 */
export async function devicesOf(people: readonly string[] | null): Promise<(device: PushDevice) => boolean> {
  if (people === null) return () => true;
  const wanted = new Set(people);
  const { onHub } = await import("./hub");
  const mac = onHub() ? null : (await (await import("./people")).macPerson()).id;
  return (d) => (d.personId ? wanted.has(d.personId) : mac !== null && wanted.has(mac));
}

type DeviceFilter = (device: PushDevice) => boolean;

/** What the record keeps of a push beyond its payload (AFK-456). */
interface Logged {
  kind: PushKind;
  sessionId?: string | null;
  /** The one person it was sent to (AFK-13836), as a withheld row names them (AFK-13420); absent for a push to several, or to every device. */
  personId?: string | null;
}

/** The session and the one person a push's record names, where it names them. */
function loggedIds(log: Logged): { sessionId: string | null; personId: string | null } {
  return { sessionId: log.sessionId ?? null, personId: log.personId ?? null };
}

/** The push services' own hosts: exact, or any name under the suffix (AFK-11908). */
const PUSH_HOSTS = ["fcm.googleapis.com", "android.googleapis.com"];
const PUSH_HOST_SUFFIXES = [".push.apple.com", ".push.services.mozilla.com", ".notify.windows.com"];

/**
 * Whether afk's server may send to this endpoint (AFK-11908): https on the
 * default port, no userinfo, and a host one of the browsers' push services
 * owns — Google's, Apple's, Mozilla's, or Microsoft's for Edge on Windows.
 * The endpoint comes from whoever posts to `/api/push`, so without this a
 * signed-in person could have the hub POST anywhere it reaches.
 */
export function pushEndpointAllowed(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  const plain = url.protocol === "https:" && `${url.port}${url.username}${url.password}` === "";
  return plain && pushHost(url.hostname);
}

function pushHost(host: string): boolean {
  return PUSH_HOSTS.includes(host) || PUSH_HOST_SUFFIXES.some((s) => host.endsWith(s));
}

/**
 * The stored devices afk may send to. A row saved before the check, or by a
 * route that skipped it, is never sent to: it goes, as a dead subscription
 * does (AFK-11908).
 */
async function sendableDevices(): Promise<PushDevice[]> {
  const listed = await listPushDevices();
  const refused = listed.filter((d) => !pushEndpointAllowed(d.endpoint));
  for (const d of refused) await deletePushDevice(d.endpoint);
  return listed.filter((d) => pushEndpointAllowed(d.endpoint));
}

/** The push service a device's endpoint names; the endpoint is a capability, and is never kept. */
function serviceOf(endpoint: string): string {
  try {
    return new URL(endpoint).hostname;
  } catch {
    return "";
  }
}

/**
 * Keep one push in the record (AFK-456). Never throws: a record that cannot
 * be written must not cost the push, nor the withholding.
 */
async function keep(entry: Parameters<typeof recordPush>[0]): Promise<void> {
  try {
    await recordPush(entry);
  } catch (e) {
    serverLog.error("push", "push record failed", e);
  }
}

/**
 * A push withheld (AFK-456), with why. Its words are what was known when it
 * was withheld: often only its tag.
 */
async function withhold(
  log: Logged,
  reason: PushWithheld,
  what: { tag?: string; title?: string; url?: string; keys?: string[]; personId?: string } = {},
): Promise<void> {
  await keep({
    at: new Date().toISOString(),
    kind: log.kind,
    sent: false,
    reason,
    tag: what.tag ?? null,
    title: what.title ?? null,
    url: what.url ?? null,
    sessionId: log.sessionId ?? null,
    personId: what.personId ?? null,
    keys: what.keys ?? null,
    coalesced: (what.keys?.length ?? 0) > 1,
    devices: [],
    error: null,
  });
}

/**
 * Send to every subscribed device, reaping the ones the push service has
 * given up on, and keep what each device made of it (AFK-456): a send that
 * reached no device, or failed before any was tried, is kept too.
 *
 * 404/410 is the push service saying this subscription is permanently gone
 * (app deleted, browser data cleared) — the row is dead and deleting it is
 * the only correct response. Anything else is transient and left alone.
 *
 * `to` is a thunk so that working out whose devices, which reads the
 * addressees, fails inside the record rather than before it.
 */
async function broadcast(
  payload: PushPayload | ClosePayload,
  ttlSeconds: number,
  to: () => DeviceFilter | Promise<DeviceFilter>,
  log: Logged,
): Promise<number> {
  const at = new Date().toISOString();
  const outcomes: PushDeviceOutcome[] = [];
  let failed: string | null = null;
  try {
    const devices = (await sendableDevices()).filter(await to());
    if (devices.length === 0) return 0;
    const { publicKey, privateKey } = await vapid();
    const webpush = await webPush();
    webpush.setVapidDetails(VAPID_SUBJECT, publicKey, privateKey);

    const body = JSON.stringify(payload);
    const results = await Promise.all(
      devices.map(async (d) => {
        const outcome: PushDeviceOutcome = { label: d.label, personId: d.personId, service: serviceOf(d.endpoint), status: null, error: null };
        outcomes.push(outcome);
        try {
          const sent = await webpush.sendNotification(
            { endpoint: d.endpoint, keys: { p256dh: d.p256dh, auth: d.auth } },
            body,
            // iOS drops a notification it considers stale rather than showing it
            // late, and a prompt you answered an hour ago is noise anyway. A
            // caller whose news keeps longer than that says so.
            { TTL: ttlSeconds, urgency: "high" },
          );
          outcome.status = sent.statusCode;
          return true;
        } catch (e) {
          const status = (e as { statusCode?: number }).statusCode;
          outcome.status = status ?? null;
          outcome.error = String((e as { body?: unknown }).body || (e as Error).message || e).slice(0, 500);
          if (status === 404 || status === 410) await deletePushDevice(d.endpoint);
          else serverLog.error("push", "push send failed", status ?? e);
          return false;
        }
      }),
    );
    return results.filter(Boolean).length;
  } catch (e) {
    failed = String((e as Error).message ?? e).slice(0, 500);
    throw e;
  } finally {
    const shown = "close" in payload ? null : payload;
    await keep({
      at,
      kind: log.kind,
      sent: true,
      reason: null,
      tag: "close" in payload ? payload.close : payload.tag,
      title: shown?.title ?? null,
      url: shown?.url ?? null,
      ...loggedIds(log),
      keys: shown?.keys ?? null,
      coalesced: (shown?.keys?.length ?? 0) > 1,
      devices: outcomes,
      error: failed,
    });
  }
}

/** Why the machine stopped: the question, or the tool it wants to reach for. */
function blockedBecause(toolName: string): string {
  if (toolName === "AskUserQuestion" || toolName === QUESTIONS_TOOL) {
    return "asked you a question";
  }
  if (toolName === COMMAND_TOOL) return "needs you to run a command";
  if (toolName === OPS_POLICY_TOOL) return "recommends a change to a document you sign";
  if (toolName === DECLARED_TOOL_CARD) return "wants a tool, or a call of one, accepted";
  if (toolName === REPO_GUARDS_CARD) return "wants a repo's guards loosened";
  if (toolName === UPSTREAM_ISSUE_CARD) return "wants to file an issue in another team's public tracker";
  if (toolName === DELIVERY_TOOL) return "wants a delivery, a delivery target, a delivery chain or a repo's remote accepted";
  if (toolName === "ExitPlanMode") return "wants to start on its plan";
  return `wants to run ${toolName}`;
}

/**
 * How long a blocked session waits for the human who is already there.
 *
 * Long enough to cover reading the tool input and answering it; short enough
 * that a prompt you genuinely walked away from still reaches your pocket
 * while it feels live.
 */
const GRACE_MS = 20_000;

/** What a buzz says: the verb after the ref, and the sentence before the title. */
interface Buzz {
  /** Completes "`AFK-266` …" — the notification's title. */
  verb: string;
  /** Why it stopped, in a few words — the body, before the session's own name. */
  because: string;
  /** People it is no longer news to (AFK-1132): addressees who have read the finished report. */
  skip?: string[];
}

/**
 * A session stopped and will not move until a human speaks — the moment being
 * away from the machine costs you something.
 *
 * Only *being away* costs you, though: a notification that fires while you
 * are looking at the very session that sent it is noise, and enough noise
 * teaches you to ignore the ones that matter. So nothing is sent for a grace
 * period, and then only if `stillWarranted()` still holds — the session has
 * not moved on, and no browser has it on screen (see
 * `LiveSession.addViewer`). Answer it at your desk and the push is never
 * sent; leave a visible tab and walk off and it fires anyway, once the page
 * has gone five minutes without input and stopped counting (AFK-3107).
 *
 * Never throws and never awaited by the session: a push service that is slow
 * or down must not hold up the prompt the human is being asked about.
 *
 * `say` is a thunk rather than a value because what to say — and since
 * AFK-266, whether to say anything at all — is not known when the buzz is
 * scheduled: the rest verdict behind both is still being classified at that
 * moment (AFK-267). Asking for it here, when the grace is up, is what lets a
 * late verdict fall back to today's wording instead of holding the
 * notification for it. Answering why not cancels the buzz.
 *
 * Every buzz withheld when its grace is up is kept with why (AFK-456), as
 * every one sent is: `stillWarranted` names its reason, as `say` does.
 */
function notifyAfterGrace(
  sessionId: string,
  kind: "session_blocked" | "session_waiting",
  say: () => Buzz | PushWithheld,
  stillWarranted: () => Warrant | Promise<Warrant>,
): void {
  const log: Logged = { kind, sessionId };
  const tag = `session-${sessionId}`;
  const timer = setTimeout(() => {
    void (async () => {
      try {
        // Each way a buzz is withheld is kept, with why (AFK-456).
        const held = await stillWarranted();
        if (held) return await withhold(log, held, { tag });
        const buzz = say();
        if (typeof buzz === "string") return await withhold(log, buzz, { tag });
        const session = await getSession(sessionId);
        if (!session) return await withhold(log, "session_gone", { tag });
        const where = await whereFor(session);
        // Only to whoever it waits on, and not to one of them already
        // looking at it (AFK-1040).
        const { addresseesOfSession } = await import("./owners");
        const { hereNow } = await import("./here-now");
        const watching = new Set(hereNow(sessionId).map((p) => p.id));
        const skip = new Set(buzz.skip ?? []);
        const addressed = await addresseesOfSession(sessionId);
        const to = addressed.filter((id) => !watching.has(id) && !skip.has(id));
        const title = `${where.ref ?? where.title} ${buzz.verb}`;
        const url = await hrefForSession(session) ?? "/";
        if (to.length === 0) return await withhold(log, addressed.length === 0 ? "no_addressees" : "all_watching", { tag, title, url });
        await broadcast({
          title,
          body: `${buzz.because} — ${session.title}`,
          url,
          tag,
        }, 3600, () => devicesOf(to), log);
      } catch (e) {
        serverLog.error("push", "push notify failed", e);
      }
    })();
  }, GRACE_MS);
  // A pending buzz is never a reason to keep the process alive.
  timer.unref?.();
}

/**
 * Whether a session's buzz still holds when its grace is up: null for yes,
 * or why it is withheld (AFK-456).
 */
export type Warrant = PushWithheld | null;

/**
 * A session's warrant, from the three things that withhold its buzz, in the
 * order they are asked: it moved on, an addressee has it on screen, or the
 * user is not in its turn, where what it needs is an Inbox item instead
 * (AFK-686).
 */
export function sessionWarrant(held: { movedOn: boolean; viewer: boolean; notYourTurn: boolean }): Warrant {
  if (held.movedOn) return "moved_on";
  if (held.viewer) return "viewer";
  if (held.notYourTurn) return "not_your_turn";
  return null;
}

/** A tool call is frozen mid-flight waiting to be allowed or answered. */
export function notifySessionBlocked(
  sessionId: string,
  toolName: string,
  stillWarranted: () => Warrant | Promise<Warrant>,
): void {
  notifyAfterGrace(
    sessionId,
    "session_blocked",
    () => ({ verb: "needs you", because: blockedBecause(toolName) }),
    stillWarranted,
  );
}

/** What the waiting push said when nothing here could know why it stopped. */
export const WAITING_BECAUSE = "is waiting for you";

/**
 * What a turn ending is worth telling you, or null for nothing (AFK-266).
 *
 * Four situations end a turn and this used to buzz for all four, titled
 * "needs you", because nothing here could tell them apart. Now:
 *
 *  - **needs you, stalled** — the buzz, as it always was, with the verdict's
 *    line in place of "is waiting for you". A session that stopped without
 *    finishing and without asking wants a human as much as one that asked.
 *  - **waiting** — nothing. It stopped on a background task it started and
 *    will wake itself; this is the buzz AFK-247 sent for eight minutes while
 *    its own sweep ran, and the whole point of the classifier is to stop it.
 *  - **finished** — one buzz of its own, because "it's done" is the thing you
 *    most want to hear while away, and the replay found the user replying to
 *    29 of the turns Haiku called finished. Not sent once it has been read:
 *    a report you have already seen is not news. Per person (AFK-1132): an
 *    addressee who read it is skipped, and the others still hear. Unlike the two above, where
 *    having read the question and walked away is still a question outstanding.
 *    A Do that says it has finished on a todo it has not closed is not one of
 *    these: it reads `needs_you` before it gets here (AFK-292), and buzzes
 *    with the sign-off as its line.
 *  - **no verdict** — the old sentence, unchanged. A classifier still out at
 *    the twenty-second mark, a turn that said nothing to classify, a parse
 *    failure: all of them buzz exactly as they did yesterday.
 *
 * Exported for the test that pins the table, and for nothing else.
 */
export function restBuzz(rest: SessionRest | null): Buzz | null {
  if (!rest) return { verb: "needs you", because: WAITING_BECAUSE };
  switch (rest.state) {
    case "waiting":
      return null;
    case "finished":
      // Read by some addressees and not others (AFK-1132): news to the rest.
      if (rest.read && !rest.readBy) return null;
      return { verb: "finished", because: rest.line || "has finished", ...(rest.readBy ? { skip: rest.readBy } : {}) };
    default:
      return { verb: "needs you", because: rest.line || WAITING_BECAUSE };
  }
}

/** Why `restBuzz` said nothing (AFK-456): a `waiting` verdict, or a `finished` report already read. */
export function restWithheld(rest: SessionRest | null): PushWithheld {
  return rest?.state === "waiting" ? "waiting" : "finished_read";
}

/**
 * A turn ended — the other way a session comes to rest on you.
 *
 * `rest` is read when the grace is up rather than when the buzz is scheduled,
 * because the classifier is still out at that moment: p90 is 16s against a
 * 20s grace, so most buzzes carry a verdict and the slow tail reads as it
 * always has. Lengthening the grace to catch the tail is not on offer —
 * `GRACE_MS` is shared with `notifySessionBlocked`, so it would delay every
 * permission prompt to improve the wording of some turn-ends.
 *
 * `restBuzz` has the table.
 */
export function notifySessionWaiting(
  sessionId: string,
  stillWarranted: () => Warrant | Promise<Warrant>,
  rest: () => SessionRest | null = () => null,
): void {
  notifyAfterGrace(sessionId, "session_waiting", () => {
    const now = rest();
    return restBuzz(now) ?? restWithheld(now);
  }, stillWarranted);
}

/**
 * A scheduled todo's day came, and it is back on its list, in its filing place
 * (AFK-153).
 *
 * No grace and no viewer check, unlike the two above: nobody is looking at a
 * todo that was on no list a moment ago, and a certificate that lapsed for
 * three months because nobody was looking is the whole reason this exists. A
 * day's TTL rather than an hour's, because the sweep surfaces at midnight and
 * a phone that is off until morning should still be told.
 *
 * Never throws: the sweep has already surfaced the todo, and a push service
 * that is down must not undo or repeat that.
 */
export async function notifyTodoSurfaced(todo: Todo, day: string, today: string): Promise<void> {
  try {
    const product = await getProduct(todo.productId);
    // Its owner's, or everyone's who steers its product while it's unowned (AFK-1040).
    await broadcast(
      {
        title: surfacedTitle(todo.ref, day, today),
        body: product ? `${product.name}: ${todo.title}` : todo.title,
        url: todoHref(todo.ref),
        tag: `todo-surfaced-${todo.id}`,
      },
      24 * 60 * 60,
      async () => devicesOf(await addressees(todo.owner ? { kind: "owner", owner: todo.owner } : { kind: "steer", scope: { kind: "product", id: todo.productId } })),
      { kind: "todo_surfaced" },
    );
  } catch (e) {
    serverLog.error("push", "push notify failed", e);
  }
}

/** What the push says: the client's teams afk made, and what is theirs to do. */
export function teamsMadePush(clientName: string, names: readonly string[]): { title: string; body: string } {
  const which = names.length === 1 ? `a team, ${names[0]}, for the client's unmanaged product` : `a team for each of the client's ${names.length} unmanaged products`;
  return {
    title: `${clientName} has teams`,
    body: `afk made ${which}, with no holder. Name who holds ${names.length === 1 ? "it" : "each"} on Teams, and rename ${names.length === 1 ? "it" : "any"} as you need.`,
  };
}

/**
 * The teams afk made for a client's unmanaged products (AFK-14294): told
 * once to the client's Admins, who rename each and name its holder.
 * `tellTeamsMade` claims each team told before this is called. Never throws.
 */
export async function notifyTeamsMade(client: { id: string; slug: string; name: string }, names: readonly string[]): Promise<void> {
  try {
    await broadcast(
      { ...teamsMadePush(client.name, names), url: `/c/${encodeURIComponent(client.slug)}/teams`, tag: `teams-made-${client.id}` },
      7 * 24 * 60 * 60,
      async () => devicesOf(await addressees({ kind: "admins", scope: { kind: "client", id: client.id } })),
      { kind: "teams_made" },
    );
  } catch (e) {
    serverLog.error("push", "push notify failed", e);
  }
}

/** A clock time in the board's zone, as the push says it: 13:00 (AFK-8754). */
function clock(iso: string): string {
  return boardFormat(iso, "HH:mm");
}

/**
 * What the demo push says (AFK-382, AFK-446): ready, ready but late, or
 * couldn't be prepared — so silence never again means nothing happened. In
 * the demo's user-facing terms (AFK-444): a deck is *prepared* and a demo
 * *started*, never assembled or sat down to. Null for a state nobody is told
 * about (still preparing, or already held).
 */
export function demoPushText(
  productName: string,
  state: AssemblyState,
  slides: number,
  /** The demo hour the deck was prepared for; null for one prepared by hand. */
  dueAt: string | null,
): { title: string; body: string } | null {
  const count = `${slides} slide${slides === 1 ? "" : "s"}`;
  switch (state.state) {
    case "ready":
      return {
        title: `${productName}: kick-off ready`,
        // A deck prepared by hand has no hour, and says none.
        body: `${count}${dueAt ? ` for ${clock(dueAt)}` : ""}. Tap to start.`,
      };
    case "late":
      return {
        title: `${productName}: kick-off ready, late`,
        body: `${count}, prepared ${clock(state.since)} for ${clock(state.dueAt)}. Tap to start.`,
      };
    case "failed":
      return {
        title: `${productName}: kick-off couldn't be prepared`,
        body: state.reason ? `${state.reason[0].toUpperCase()}${state.reason.slice(1)}.` : "Preparing it failed.",
      };
    default:
      return null;
  }
}

/**
 * Tell the user a demo deck has settled (AFK-382). Ready or late opens the
 * product manager's page (AFK-832), whose Kick-off card has *Start the kick-off* on it:
 * the push is a backup to the Inbox, not a way into the preparation. Couldn't be prepared
 * still opens the session that tried, where what went wrong is. Kept for
 * twelve hours: a demo ready at 13:00 is still news at 15:00, unlike a
 * blocked prompt. Never throws, `notifyTodoSurfaced`'s reason: the deck is
 * already stamped announced, and a push service that is down must not
 * repeat it.
 */
export async function notifyDemoDeck(
  product: Product,
  deck: DemoDeck,
  state: AssemblyState,
  slides: number,
): Promise<void> {
  try {
    const text = demoPushText(product.name, state, slides, deck.dueAt);
    if (!text) return;
    const page = roleHref(product.slug, "product_manager");
    const session =
      state.state === "failed" && deck.assemblySessionId ? await getSession(deck.assemblySessionId) : null;
    await broadcast(
      {
        ...text,
        url: (session && await hrefForSession(session)) ?? page,
        tag: `demo-${deck.id}`,
      },
      12 * 60 * 60,
      // Everyone who steers the product (AFK-1040), as its Inbox item is.
      async () => devicesOf(await addressees({ kind: "steer", scope: { kind: "product", id: product.id } })),
      { kind: "demo", sessionId: session?.id ?? null },
    );
  } catch (e) {
    serverLog.error("push", "push notify failed", e);
  }
}

/** Every Admin at All clients' devices (AFK-1040): who an account's pushes go to. */
async function admins(): Promise<DeviceFilter> {
  return devicesOf(await addressees({ kind: "admins", scope: { kind: "all" } }));
}

/**
 * A paid account's budget is spent (AFK-840): once per crossing, per period,
 * which `pushBudgetCrossings` makes so. Names whose work waits and until
 * when, as the canvas's first push does.
 */
export async function notifyBudgetSpent(
  account: Account,
  clients: string[],
  period: "daily" | "weekly" | "monthly",
  until: string,
): Promise<void> {
  // Only clients whose whole pool is held wait (AFK-2754): where none is, the pools carry on on their other accounts.
  const whose = clients.length === 1 ? `${clients[0]}'s work` : "Its clients' work";
  try {
    await broadcast(
      {
        title: `${account.name}'s ${period} budget is spent`,
        body: clients.length === 0
          ? `No work waits: every pool it's in has another account with room until ${until}.`
          : `${whose} waits until ${until}. Running sessions finish their turn.`,
        url: "/settings#model-accounts",
        tag: `account-budget-${account.id}-${period}`,
      },
      24 * 60 * 60,
      admins,
      { kind: "budget_spent" },
    );
  } catch (e) {
    serverLog.error("push", "push notify failed", e);
  }
}

/**
 * What a provider's money stop's push says (AFK-840): where the provider's
 * words name when access comes back, that work resumes then (AFK-11829).
 */
export function providerStopPush(
  account: Pick<Account, "name" | "provider">,
  stop: { kind: "spend_limit" | "billing" | "quota"; message: string },
  now: number = Date.now(),
): { title: string; body: string } {
  const who = refuserOf(account.provider);
  const regain = regainAt(stop.message);
  if (regain !== null) {
    return {
      title: stop.kind === "spend_limit" ? `${who} stopped ${account.name} at its spend limit` : `${who} refused ${account.name} on money`,
      body: `${stop.message} Work on ${account.name} resumes at ${resetWords(regain, now)}, or sooner once it's raised there and a Check passes.`,
    };
  }
  return stop.kind === "quota"
    ? {
        title: `${who} refused ${account.name}: a quota is used up`,
        body: `${stop.message} Waiting won't clear it: it's raised by a request to ${who}.`,
      }
    : stop.kind === "billing"
      ? {
          title: `${who} refused ${account.name} on billing`,
          body: `${stop.message} Sessions on ${account.name} fail until it's settled there.`,
        }
      : {
          title: `${who} stopped ${account.name} at its spend limit`,
          body: `The limit set with ${who} is reached. Sessions on ${account.name} fail until it's raised there.`,
        };
}

/**
 * A paid account's provider refused on money (AFK-840): a spend limit, a
 * billing error, or a quota. Once per stop, which `markProviderStop` makes
 * so, never a buzz per session.
 */
export async function notifyProviderStop(
  account: Account,
  stop: { kind: "spend_limit" | "billing" | "quota"; message: string },
): Promise<void> {
  const content = providerStopPush(account, stop);
  try {
    await broadcast(
      { ...content, url: "/settings#model-accounts", tag: `account-provider-stop-${account.id}` },
      24 * 60 * 60,
      admins,
      { kind: "provider_stop" },
    );
  } catch (e) {
    serverLog.error("push", "push notify failed", e);
  }
}

/**
 * A push for new Inbox items (AFK-686), to their addressees' devices: one item's, or a
 * minute's worth coalesced into one. `inbox-push.ts` decides when, what it
 * says and that it is never sent twice; this only sends it. Tagged so a
 * later close can find it, and carrying its items' keys so an open app can
 * close it once they have all left. Kept for twelve hours, as a ready
 * demo's was: an item still in the Inbox at teatime is still news. Answers
 * how many devices took it; never throws.
 */
export async function notifyInbox(
  push: { title: string; body: string; url: string; tag: string; keys: string[] },
  /** Whose devices (AFK-1040): the items' addressees; null for every device. */
  people: readonly string[] | null = null,
): Promise<number> {
  try {
    // A push to one person names them (AFK-13836), whether or not a device of theirs took it.
    const personId = people?.length === 1 ? people[0] : null;
    return await broadcast(push, 12 * 60 * 60, () => devicesOf(people), { kind: "inbox", personId });
  } catch (e) {
    serverLog.error("push", "push notify failed", e);
    return 0;
  }
}

/**
 * An Inbox item left never pushed (AFK-456): seen first, or gone before its
 * window closed. Kept per item, so a week's items can be counted after
 * `inbox_pushes` has forgotten them. On a hub, a pushed window keeps one
 * for each addressee it left out (AFK-13420), naming them: `seen`, or
 * `viewer` where they had its session on screen. Never throws.
 */
export async function inboxWithheld(key: string, reason: InboxWithheld, personId?: string): Promise<void> {
  await withhold({ kind: "inbox" }, reason, { keys: [key], ...(personId ? { personId } : {}) });
}

/** Why an Inbox item's push was withheld: seen first, gone before its window closed, or, for one person, on screen in its session. */
export type InboxWithheld = "seen" | "gone" | "viewer";

/**
 * Whether a device is Apple's (Safari on iOS or macOS). Safari revokes the
 * subscription of a site whose pushes show nothing, so a close push, which
 * shows nothing, is never sent to one: its notification closes when the app
 * is next open instead (`InboxProvider`).
 */
export function isApplePush(endpoint: string): boolean {
  try {
    const host = new URL(endpoint).hostname;
    return host === "push.apple.com" || host.endsWith(".push.apple.com");
  } catch {
    return false;
  }
}

/**
 * Close the notification under `tag` on every device that can be told
 * without showing anything (AFK-686): its items were acted on. Apple's are
 * left to the app, `isApplePush`'s reason. Never throws.
 */
export async function closeInboxNotification(tag: string): Promise<void> {
  try {
    await broadcast({ close: tag }, 12 * 60 * 60, () => (d) => !isApplePush(d.endpoint), { kind: "inbox_close" });
  } catch (e) {
    serverLog.error("push", "push close failed", e);
  }
}

/** The "does this actually reach my phone" check, from Settings' switch: to that device alone, where it is named. */
export async function sendTestNotification(endpoint?: string): Promise<number> {
  return broadcast(
    {
      title: "afk",
      body: "Notifications are working on this device.",
      url: "/",
      tag: "afk-test",
    },
    3600,
    () => (endpoint ? (d) => d.endpoint === endpoint : () => true),
    { kind: "test" },
  );
}
