import { cellStartAlerts } from "../cells/start-watch";
import { hubExportAlert } from "../hub-backups";
import { openBaoAlert } from "../openbao-watch";
import { movedFilesAlert } from "../moved-files-words";
import { nodeDiskAlert } from "../node-disk-words";
import { uncleanEndAlert } from "../unclean-end-words";
import { vulnAlerts } from "../vuln-alerts";
import { roleStartAlerts } from "../role-start-alerts";
import { listAccounts } from "../store/bound/accounts";
import { todosByIds } from "../store/bound/products";
import { listLimitedSessions } from "../store/bound/sessions";
import { readPools } from "../pool-read";
import { limitSubject, waitingWords } from "../usage-limit";
import { credentialBody, credentialOf, credentialStop, credentialSubject, credentialTrail, tradeBody, tradeSubject, type AccountStop } from "../account-stop";
import { tradeFaultOf } from "../cells/gateway-trades";
import { sharedOrders } from "../order-read";
import { hrefsForSessions } from "../session-where";
import type { InboxItem } from "../domain/activity";
import type { PoolLevel } from "../domain/clients";
import type { Product } from "../domain/products";
import { fresh, type InboxReader } from "./shared";

/**
 * Each subscription out of usage (AFK-1230), once: "<account> is out of
 * usage until <reset>", with the sessions its window paused, while its
 * stamp's reset is ahead. It arrived when the account reached its limit, so
 * a second session meeting the same window moves nothing, and its push is
 * the Inbox's, once. It leaves at the reset, as the sweep lifts the stamp.
 *
 * Since AFK-2754 it is listed only where a pool holding it is wholly held:
 * an account out of usage in a pool with room needs no one, since the pool
 * runs on its next. Its sessions are those waiting because their own whole
 * pool is held; one the pool can move is woken on the next tick, so it
 * isn't counted.
 */
async function limitItems(
  limited: Awaited<ReturnType<typeof listLimitedSessions>>,
  now: Date,
): Promise<InboxItem[]> {
  const stamped = (await listAccounts()).filter((a) => a.usageLimit && Date.parse(a.usageLimit.until) > now.getTime());
  if (stamped.length === 0) return [];
  const pools = await readPools(now.getTime());
  // A Kiro seat in no pool (the Kiro plan's decision 23) runs only sessions sent to it alone, so its used-up credits always hold them (AFK-6742).
  const unpooled = (a: (typeof stamped)[number]) => a.provider === "kiro" && pools.levelsHolding(a.id).length === 0;
  const out = stamped.filter((a) => unpooled(a) || pools.levelsHolding(a.id).some((l) => pools.heldLine(l) !== null));
  if (out.length === 0) return [];
  const todoIds = limited.flatMap((s) => (s.altitude === "todo" ? [s.attachId] : []));
  const [todos, hrefs] = await Promise.all([todosByIds(todoIds), hrefsForSessions(limited)]);
  // Each marked session's level from its own row, and a todo's from the batch read: no read per session.
  const levelOf = (s: (typeof limited)[number]): PoolLevel | null =>
    s.altitude === "client"
      ? { kind: "client", id: s.attachId }
      : s.altitude === "product"
        ? { kind: "product", id: s.attachId }
        : s.altitude === "todo" && todos.get(s.attachId)
          ? { kind: "product", id: todos.get(s.attachId)!.productId }
          : null;
  const wholly = new Set(limited.filter((s) => pools.heldLine(levelOf(s) ?? { kind: "all" }) !== null).map((s) => s.id));
  return out.map((a): InboxItem => {
    const { at, until } = a.usageLimit!;
    const sessions = limited
      .filter((s) => s.limitedAccountId === a.id && (wholly.has(s.id) || unpooled(a)))
      .map((s) => {
        const todo = s.altitude === "todo" ? todos.get(s.attachId) : undefined;
        return { id: s.id, ref: todo?.ref ?? s.ref, title: todo?.title ?? s.title, href: hrefs.get(s.id) ?? null };
      });
    const credits = a.provider === "kiro";
    const reason = a.usageLimit!.reason;
    const subject = reason ?? limitSubject(a.name, until, now.getTime(), credits);
    return {
      ...fresh(),
      key: `limit:${a.id}`,
      kind: "limit",
      ref: null,
      title: subject,
      product: null,
      client: null,
      from: { lead: a.name, trail: "model account" },
      subject,
      snippet: waitingWords(sessions.length),
      at,
      limit: { accountId: a.id, accountName: a.name, until, sessions, ...(reason ? { reason } : credits ? { credits: true as const } : {}) },
    };
  });
}

/**
 * Each account whose own credential holds its clients' work (AFK-1983),
 * once: a start couldn't read it, or its provider refused it; or since
 * AFK-8032 Identity Center ended its sign-in, which goes to its holder alone
 * (`addressOf`), or the renewal couldn't renew it, which goes to the Admins
 * and leaves at the next renewal that works. It arrived
 * when the account was stamped, so a second start meeting the same fault
 * moves nothing, and its push is the Inbox's, once. It leaves when the stamp
 * does: a credential saved or read again, a Check that signs in, or a turn
 * on the account that runs. Since AFK-15210 a Bedrock account whose Roles
 * Anywhere trade fails in a cell, with no live hour left there, is one too,
 * addressed to the Admins and gone once a trade there works.
 */
async function credentialItems(products: Product[]): Promise<InboxItem[]> {
  const accounts = await listAccounts();
  const stamped = accounts.flatMap((a) => {
    const stop = credentialStop(a, tradeFaultOf(a.id));
    return stop ? [{ a, stop }] : [];
  });
  if (stamped.length === 0) return [];
  // What waits on each account (AFK-2754): an order whose product's whole
  // pool is held, counted on each account of that pool. The alert itself
  // stands per account whatever the pool, since a token that can't be read
  // needs a person.
  const pools = await readPools();
  const waiting = new Map<string, number>();
  for (const order of (await sharedOrders()).orders) {
    if (!products.some((p) => p.id === order.productId)) continue;
    const level = { kind: "product" as const, id: order.productId };
    if (pools.heldLine(level) === null) continue;
    for (const m of pools.poolOf(level).members) waiting.set(m.account.id, (waiting.get(m.account.id) ?? 0) + order.sequence.length);
  }
  return stamped.map(({ a, stop }): InboxItem => {
    if (stop.kind === "trade") return tradeItem(a, stop, waiting.get(a.id) ?? 0);
    const why = stop.kind === "unreadable" || stop.kind === "signedOut" || stop.kind === "renewal" ? stop.kind : "refused";
    const credential = credentialOf(a);
    const mark = a.providerSettings.signIn;
    const holder = why === "signedOut" ? (a.holder ?? null) : null;
    const subject = credentialSubject(a.name, credential, why, holder?.name ?? null);
    const n = waiting.get(a.id) ?? 0;
    const detail = why === "unreadable" ? a.credentialUnreadable!.why : why === "renewal" ? mark!.fault!.why : null;
    const at = why === "unreadable" ? a.credentialUnreadable!.at : why === "signedOut" ? mark!.endedAt! : why === "renewal" ? mark!.fault!.at : a.tokenRefusedAt!;
    // An alert, so a tab still on the release before draws it with the
    // body it already knows rather than meeting a kind it doesn't (2.5).
    return {
      ...fresh(),
      key: `alert:credential:${a.id}`,
      kind: "alert",
      ref: null,
      title: subject,
      product: null,
      client: null,
      from: { lead: a.name, trail: credentialTrail(a.provider) },
      subject,
      snippet: todosWaiting(n),
      at,
      alert: { id: `credential:${a.id}`, body: credentialBody(a.name, credential, why, detail, holder?.name ?? null) },
      credential: { accountId: a.id, accountName: a.name, provider: a.provider, why, noun: credential.noun, signIn: credential.signIn, holder, detail, waiting: n },
    };
  });
}

const todosWaiting = (n: number) => (n === 0 ? "nothing waiting" : n === 1 ? "1 todo waiting" : `${n} todos waiting`);

/**
 * A failing trade's item (AFK-15210): an alert under the credential item's
 * key, its words in the alert's body and no `credential`, so a tab on the
 * release before draws it as written rather than as a refused key. A tab
 * from this release wears it the credential item's key (`glyphOf`).
 */
function tradeItem(a: { id: string; name: string; provider: Parameters<typeof credentialTrail>[0] }, stop: Extract<AccountStop, { kind: "trade" }>, n: number): InboxItem {
  const subject = tradeSubject(a.name, stop);
  return {
    ...fresh(),
    key: `alert:credential:${a.id}`,
    kind: "alert",
    ref: null,
    title: subject,
    product: null,
    client: null,
    from: { lead: a.name, trail: credentialTrail(a.provider) },
    subject,
    snippet: todosWaiting(n),
    at: stop.since,
    alert: { id: `credential:${a.id}`, body: tradeBody(a.name, stop) },
  };
}

/** Each subscription out of usage (AFK-1230): it leaves at the reset, and History keeps the row it arrived with. */
export const limitReader: InboxReader = {
  open: (ctx) => limitItems(ctx.limited, ctx.now),
  settled: null,
};

/**
 * Alerts: an account whose credential holds its clients' work (AFK-1983),
 * and the platform's (AFK-792): OpenBao sealed or unreachable (AFK-768), a cell that can't start sessions, each from the
 * reading its sweep keeps, a product role whose starts keep failing (AFK-12149), the hub node's disk full where no ops manager
 * hears it (AFK-10028), afk's server restarting in its pod where none
 * hears that (AFK-10712), the scheduled export with no archive for 36 hours
 * (AFK-10245), the secret files the move into OpenBao left on afk's home
 * (AFK-10955), and a CRITICAL vulnerability left untriaged
 * (AFK-992). History keeps the row each arrived with.
 */
export const alertReader: InboxReader = {
  open: async (ctx) => {
    const [credentials, vulns] = await Promise.all([credentialItems(ctx.products), vulnAlerts(ctx.names, ctx.now)]);
    const platform = [openBaoAlert(), movedFilesAlert(), nodeDiskAlert(undefined, ctx.now), uncleanEndAlert(undefined, ctx.now), hubExportAlert(undefined, ctx.now), ...cellStartAlerts(ctx.now.getTime()), ...roleStartAlerts(ctx.products, ctx.now.getTime()), ...vulns].filter((a): a is InboxItem => a !== null);
    return [...credentials, ...platform];
  },
  settled: null,
};
