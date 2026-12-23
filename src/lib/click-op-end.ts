import type { AccountReading, ClickOpPlatform } from "./click-op-platforms";
import { isClickOp } from "./click-op";
import { driverPlan, type DriverPlan } from "./click-op-plan";
import type { Todo } from "./domain/todos";
import { CLICK_OP_LIVE_STATES, type ClickOp, type ClickOpRun } from "./domain/click-ops";
import { DRIVER_HELD_MS, DRIVER_IDLE_END, DRIVER_IDLE_MS, DRIVER_IDLE_WHY } from "./driver-idle";
import { log } from "./log";
import { hasControl, pageCdp, type PageCdp } from "./screens";
import { clickOpRunOfSession, updateClickOpRun } from "./store/bound/click-op-runs";
import { getTodo } from "./store/bound/products";

/*
 * How afk's code ends a click op's driver (AFK-10220): reading the account
 * the page shows and signing out over CDP, then marking the run. Below
 * `click-op-driver.ts`, which starts and drives one, so a session's turn
 * ends (`session-turn-ends.ts`) can end an idle one (AFK-11406) without
 * reaching up into the code that starts sessions.
 */

/** What ending a driver needs beyond the store: its browser, who holds its screen, and the clock, which the suite scripts. */
export interface IdleWorld {
  cdp: (sessionId: string) => Promise<PageCdp | null>;
  /** Whether a person holds control of the driver's screen now: no still is taken then (criterion 11). */
  heldByPerson: (sessionId: string) => boolean;
  now: () => Date;
}

const realIdleWorld: IdleWorld = { cdp: (sessionId) => pageCdp(sessionId), heldByPerson: (sessionId) => hasControl(sessionId), now: () => new Date() };

/* ---------- reading the page ---------- */

/** Wait for the page to finish loading, as far as it will within `ms`. */
async function settle(cdp: PageCdp, ms = 8_000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      const r = await cdp.call<{ result?: { value?: unknown } }>("Runtime.evaluate", { expression: "document.readyState", returnByValue: true }, 3_000);
      if (r.result?.value === "complete") return;
    } catch {
      // A navigation swaps the document under the call: ask again.
    }
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** Open a page in the driver's browser, and wait for it. */
async function open(cdp: PageCdp, url: string): Promise<void> {
  await cdp.call("Page.navigate", { url });
  await settle(cdp);
}

/**
 * Open the platform's own sign-in page in the driver's browser (AFK-12824),
 * unless the page already sits on its host: true where it shows there,
 * false where the browser couldn't open it.
 */
export async function openSignIn(cdp: PageCdp, platform: ClickOpPlatform): Promise<boolean> {
  const host = (url: string) => {
    try {
      return new URL(url).hostname.toLowerCase();
    } catch {
      return null;
    }
  };
  if (host(cdp.page.url) === host(platform.signIn)) return true;
  try {
    const r = await cdp.call<{ errorText?: string }>("Page.navigate", { url: platform.signIn });
    if (r.errorText) {
      log.warn("click-ops", `couldn't open ${platform.name}'s sign-in page: ${r.errorText}`);
      return false;
    }
    await settle(cdp);
    return true;
  } catch (e) {
    log.warn("click-ops", `couldn't open ${platform.name}'s sign-in page: ${(e as Error).message}`);
    return false;
  }
}

/**
 * Each account reading's own code, as a function of a document and its text,
 * to a string or null: the page's own document, or one parsed from what an
 * in-page fetch of the account page answered (`readAccountInPage`). One per
 * kind, so both reads take the same reading.
 */
function readingFunction(read: AccountReading): string {
  switch (read.kind) {
    case "meta":
      return `((doc) => { const m = doc.querySelector(${JSON.stringify(`meta[name="${read.name}"]`)}); return m && m.content ? String(m.content) : null; })`;
    case "text":
      return `((doc) => { const e = doc.querySelector(${JSON.stringify(read.selector)}); const t = e && e.textContent ? e.textContent.trim() : ""; return t || null; })`;
    case "json":
      return `((doc, text) => { try { let v = JSON.parse(text()); for (const k of ${JSON.stringify(read.path)}) v = v == null ? null : v[k]; return typeof v === "string" && v ? v : null; } catch { return null; } })`;
  }
}

/** The expression afk's code reads an account with from the page it shows: never the driver's, and returning only a string or null. */
export function accountExpression(read: AccountReading): string {
  return `${readingFunction(read)}(document, () => document.body.innerText)`;
}

/**
 * The expression afk's code reads an account with from inside the page,
 * leaving it where it is (AFK-14884): `{ away }`, the page's host, where the
 * page isn't on the account page's origin; `{ unanswered }` where the fetch
 * got no answer at all; otherwise `{ account }`, the reading of what the account page answered, null
 * where it answered no success, a redirect included, as a signed-out
 * platform's does.
 */
export function inPageAccountExpression(url: string, read: AccountReading): string {
  return `(async () => {
  const url = new URL(${JSON.stringify(url)}, location.href);
  if (url.origin !== location.origin) return { away: location.host };
  let r;
  try {
    r = await fetch(url.href, { credentials: "include", redirect: "manual", cache: "no-store" });
  } catch {
    return { unanswered: true };
  }
  if (!r.ok) return { account: null };
  const body = await r.text();
  const doc = new DOMParser().parseFromString(body, "text/html");
  return { account: ${readingFunction(read)}(doc, () => body) };
})()`;
}

/** An account as afk keeps it: trimmed, at most 200 characters, null where there is none. */
function accountOf(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim().slice(0, 200) : null;
}

/** The account the platform shows, read by afk's code by opening its account page in the driver's tab; null where it can't be read. */
export async function readAccount(cdp: PageCdp, platform: ClickOpPlatform): Promise<string | null> {
  if (!platform.account) return null;
  try {
    await open(cdp, platform.account.url);
    const r = await cdp.call<{ result?: { value?: unknown } }>("Runtime.evaluate", { expression: accountExpression(platform.account.read), returnByValue: true });
    return accountOf(r.result?.value);
  } catch (e) {
    log.warn("click-ops", `couldn't read the account on ${platform.name}: ${(e as Error).message}`);
    return null;
  }
}

/** How long afk's code waits for the in-page read of an account. */
const IN_PAGE_READ_MS = 10_000;

/**
 * The account the platform shows, read by afk's code from inside the page
 * the driver's tab holds, which stays where it is (AFK-14884): `account`,
 * null where the account page answered none, or `unread`, why afk couldn't
 * read it without leaving the page: the page on another origin, no answer
 * from the account page, or the browser not answering the read.
 */
export async function readAccountInPage(cdp: PageCdp, platform: ClickOpPlatform): Promise<{ account: string | null } | { unread: string }> {
  if (!platform.account) return { account: null };
  try {
    const r = await cdp.call<InPageAnswer>("Runtime.evaluate", { expression: inPageAccountExpression(platform.account.url, platform.account.read), awaitPromise: true, returnByValue: true }, IN_PAGE_READ_MS);
    return inPageReading(r, new URL(platform.account.url).host);
  } catch (e) {
    return { unread: (e as Error).message };
  }
}

/** What the browser answers `inPageAccountExpression` with. */
type InPageAnswer = { result?: { value?: unknown }; exceptionDetails?: { text?: string } };

/** The in-page read's answer as `readAccountInPage` gives it, `host` the account page's. */
function inPageReading(r: InPageAnswer, host: string): { account: string | null } | { unread: string } {
  const v = r.exceptionDetails ? null : r.result?.value;
  const said: { away?: unknown; unanswered?: unknown; account?: unknown } = typeof v === "object" && v ? v : {};
  if (typeof said.away === "string") return { unread: `the page is on ${said.away}, not ${host}` };
  if (said.unanswered) return { unread: `${host} didn't answer the account page` };
  if ("account" in said) return { account: accountOf(said.account) };
  return { unread: r.exceptionDetails?.text ?? "the page gave no reading" };
}

/**
 * Sign out of the platform over CDP (criterion 20): open its sign-out, press
 * its button where it asks for one, and read the account again. Signed out
 * where afk now reads none; where the platform keeps no account reading,
 * where the sign-out page opened. False where it offers none afk knows, or
 * the browser is gone.
 */
export async function signOut(cdp: PageCdp | null, platform: ClickOpPlatform): Promise<boolean> {
  if (!cdp || !platform.signOut) return false;
  try {
    await open(cdp, platform.signOut.url);
    if (platform.signOut.press) {
      const pressed = await cdp.call<{ result?: { value?: unknown } }>("Runtime.evaluate", {
        expression: `(() => { const b = document.querySelector(${JSON.stringify(platform.signOut.press)}); if (!b) return false; b.click(); return true; })()`,
        returnByValue: true,
      });
      if (pressed.result?.value !== true) return false;
      await new Promise((r) => setTimeout(r, 500));
      await settle(cdp);
    }
    if (!platform.account) return true;
    return (await readAccount(cdp, platform)) === null;
  } catch (e) {
    log.warn("click-ops", `couldn't sign out of ${platform.name}: ${(e as Error).message}`);
    return false;
  }
}

/** The run, its click op and where it goes, for a driver session; null for any other session. */
export async function driverOf(sessionId: string): Promise<{ run: ClickOpRun; todo: Todo & { clickOp: ClickOp }; plan: DriverPlan } | null> {
  const run = await clickOpRunOfSession(sessionId);
  if (!run) return null;
  const todo = await getTodo(run.todoId);
  if (!todo || !isClickOp(todo)) return null;
  const { planWorldFor, approvalMoved } = await import("./click-op-declared");
  const plan = driverPlan(todo.clickOp, null, await planWorldFor(todo.productId));
  if ("refused" in plan) return null;
  // A platform changed since Approve, declared (AFK-11816) or built-in (AFK-12280), is not what was approved: nothing of this run reads it.
  if (todo.clickOp.approved && approvalMoved(todo.clickOp, plan.platform)) return null;
  return { run, todo: todo as Todo & { clickOp: ClickOp }, plan };
}

/**
 * Sign out over `cdp`, closing it, then mark the run as `patch` says, with
 * whether the sign-out held. Only from a state in `from`; the run as marked,
 * or null where it had already left those.
 */
export async function signOutRun(
  cdp: PageCdp | null,
  run: ClickOpRun,
  platform: ClickOpPlatform,
  patch: Parameters<typeof updateClickOpRun>[1],
  from: readonly ClickOpRun["state"][] = CLICK_OP_LIVE_STATES,
): Promise<ClickOpRun | null> {
  let out = false;
  try {
    out = await signOut(cdp, platform);
  } finally {
    cdp?.close();
  }
  return await updateClickOpRun(run.id, { ...patch, signedOut: out, ended: true }, from);
}

/* ---------- its idle end (AFK-11406) ---------- */

/** Whether this driver's run is live: what arms its idle end. False for any other session. */
export async function driverRunLive(sessionId: string): Promise<boolean> {
  const run = await clickOpRunOfSession(sessionId);
  return !!run && CLICK_OP_LIVE_STATES.includes(run.state);
}

/**
 * How long a keeper keeps an idle driver from `now`, or null where none
 * does: a sign-in still pending, until its `signInUntil`, and a person
 * holding the screen, another `DRIVER_IDLE_MS` but never past
 * `DRIVER_HELD_MS` from `since`.
 */
function keptFor(run: ClickOpRun, since: number, held: boolean, now: number): number | null {
  const until = run.state === "signing_in" && run.signInUntil ? Date.parse(run.signInUntil) : NaN;
  if (until > now) return until - now;
  const heldUntil = since + DRIVER_HELD_MS;
  return held && now < heldUntil ? Math.min(DRIVER_IDLE_MS, heldUntil - now) : null;
}

/**
 * A driver idle since `since`, its last turn's end or its adoption, with
 * nothing of its own to start another turn: sign out and read its run lost
 * with `DRIVER_IDLE_WHY` (`signOutRun`), then `here.end` ends the session as
 * afk's own act with `DRIVER_IDLE_END`. A keeper answers when to look again
 * rather than ending it: a sign-in still pending at its `signInUntil`, and a
 * person holding the screen another `DRIVER_IDLE_MS` on, never past
 * `DRIVER_HELD_MS` from `since`. Null where it ended, or has no live run to
 * end. `here.stillIdle` is read last, before the sign-out, so a turn begun
 * meanwhile keeps it.
 */
export async function endIdleDriver(
  sessionId: string,
  since: number,
  here: { stillIdle: () => boolean; end: (mark: Record<string, unknown>) => Promise<void> },
  world: IdleWorld = realIdleWorld,
): Promise<number | null> {
  const of = await driverOf(sessionId);
  if (!of || !CLICK_OP_LIVE_STATES.includes(of.run.state)) return null;
  const again = keptFor(of.run, since, world.heldByPerson(sessionId), world.now().getTime());
  if (again !== null) return again;
  if (!here.stillIdle()) return null;
  log.info("click-ops", `${of.todo.ref}'s driver ${sessionId} sat idle after its turn with its run live, so afk signs out and ends it`);
  await signOutRun(await world.cdp(sessionId).catch(() => null), of.run, of.plan.platform, { state: "lost", why: DRIVER_IDLE_WHY });
  await here.end({ ...DRIVER_IDLE_END }).catch((e) => log.error("click-ops", `couldn't end driver ${sessionId}`, e));
  return null;
}
