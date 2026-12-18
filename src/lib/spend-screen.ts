import type { Store } from "./store";
import { KIND_SPEND } from "./verify-rounds";
import { priceLines, shareRollup, type PricedLine, type RateBook } from "./spend-pricing";
import { readClassifierLabel } from "./store/spend";
import type { SpendCut, SpendKind, SpendSource } from "./domain/spend";
import { monthBounds, monthKeyOf } from "./budget-periods";
import { addDays, dayKey, dayStart } from "./board-calendar";
import type { PoolWorld } from "./pool-read";
import { ruleOrder } from "./account-pick";
import { leadAccountAt } from "./session-pick";
import { accountWindows, monthsBetweenResets, WEEK_MS } from "./limit-share";
import { type AccountBudgetStatus, type SpendDay, type SpendItemRow, type SpendKindFigure, type SpendOtherRow, type SpendProductRow, type SpendScreen, type SpendWindow } from "./domain/chrome-status";
import { type Account, type AccountProvider, creditPriceOf, KIRO_CREDIT_PRICE, type PoolLevel, isPaidProvider } from "./domain/clients";
import { ROLE_LABEL } from "./domain/jobs";
import { isRoleJob } from "./domain/sessions";
import { GO_AHEAD_CHECK_LABEL } from "./grill";

/**
 * What the Spend screen reads (AFK-317): one of a Claude account's own
 * seven-day windows, cut every way the screen draws it. Since AFK-429 that
 * is one account at a time: each account's windows reset on their own clock,
 * so one week stepper can't span two accounts. Every figure is that account's
 * rows.
 *
 * **Every figure is dollars at API list price** (AFK-914). The share of the
 * subscription's limit lives on Settings › Claude accounts and the status
 * bar's meter, not here; each dollar is a `shareRollup` bucket's `costUsd`.
 *
 * **One read of the window's rows** (AFK-722): every cut below is added up
 * from the same priced rows, and the names they show are read in one batch
 * per kind of thing, so the screen costs the same few statements however
 * many weeks the board has run.
 *
 * Takes the store's reads rather than importing the process-wide one, so a
 * test hands it a board of its own.
 */
export type SpendScreenDeps = Pick<
  Store,
  | "reportedWeeks"
  | "rateBooksOf"
  | "latestReading"
  | "accountsWithReadings"
  | "spendLines"
  | "firstSpendAt"
  | "firstSpendAtOf"
  | "accountsSpentAt"
  | "listSpend"
  | "listAccounts"
  | "productsByIds"
  | "listClients"
  | "todosByIds"
  | "epicsByIds"
  | "sessionsByIds"
> & {
  /** Every pool, read once (AFK-2754): a scope's accounts are its pool's. */
  pools: () => Promise<PoolWorld>;
  /** A paid account's budgets and what each period has spent (AFK-840), for its month's view. */
  budgetOf?: (accountId: string) => Promise<AccountBudgetStatus | null>;
  /** Where each thing opens, spelled where the app spells it (`session-where.ts`). */
  hrefs: {
    todo(productId: string, ref: string): string;
    epic(productId: string, ref: string): string;
    exploration(sessionId: string): string;
  };
};

/** What the two classifiers are for, keyed by the name `classifierLabel` gives them. */
const CLASSIFIERS: Record<string, { title: string; blurb: string }> = {
  "todo-kind": { title: "Todo kind", blurb: "when a todo is filed or its body edited" },
  "rest-verdict": { title: "Rest verdict", blurb: "after every turn" },
};

/** A Verify's row by what it reviewed (AFK-1894), keyed by the job `rollupSpend` derives from its kind (`KIND_SPEND`, AFK-2008), the go-ahead check's (AFK-10942) and the reading of filed conversations (AFK-14297). */
const JOB_ROW_LABEL: Record<string, string> = {
  ...Object.fromEntries(Object.values(KIND_SPEND).map((k) => [k.job, k.label])),
  go_ahead: GO_AHEAD_CHECK_LABEL,
  conversation: "Conversations",
};

/** A job's row title under Other: a role's label, a Verify's kind, the go-ahead check, or the job itself. */
function jobRowTitle(job: string): string {
  return isRoleJob(job) ? ROLE_LABEL[job] : (JOB_ROW_LABEL[job] ?? job);
}

const noKinds = (): Record<SpendKind, number> => ({
  todos: 0,
  explorations: 0,
  other: 0,
});

/**
 * Every one of the board's days a window touches, first to last, as the
 * `YYYY-MM-DD` keys `rollupSpend` buckets days in, cut at the board's
 * midnight as the store's are, never the process's (AFK-8754). A window
 * resets mid-day (Monday 22:00 here), so the first and last are part-days —
 * eight columns for a week, which is what the canvas drew.
 */
function daysOf(startsAt: string, resetsAt: string): string[] {
  const days: string[] = [];
  const end = Date.parse(resetsAt);
  for (let d = dayStart(new Date(startsAt)); d.getTime() < end; d = addDays(d, 1)) days.push(dayKey(d));
  return days;
}

/**
 * Every day of the London month starting at `startsAt` (AFK-840), as keys
 * of the same numbers: a month's columns are its calendar days, whatever
 * zone the server runs in.
 */
function daysOfMonth(startsAt: string): string[] {
  const [y, m] = monthKeyOf(new Date(startsAt)).split("-").map(Number);
  const length = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const pad = (n: number) => String(n).padStart(2, "0");
  return Array.from({ length }, (_, i) => `${y}-${pad(m)}-${pad(i + 1)}`);
}

/** The distinct ids among `xs`, nulls dropped — what a batched lookup is asked for. */
function ids(xs: (string | null | undefined)[]): string[] {
  return [...new Set(xs.filter((x): x is string => !!x))];
}

/** `f`'s answer, asked for at most once, by every read that needs it. */
function once<T>(f: () => Promise<T>): () => Promise<T> {
  let p: Promise<T> | undefined;
  return () => (p ??= f());
}

/** One millisecond after `iso`: how a `to` bound is made inclusive of it. */
function afterIso(iso: string): string {
  return new Date(Date.parse(iso) + 1).toISOString();
}

/** The lines a share asks about: one kind or one source of them. */
function narrow(lines: PricedLine[], q: { kind?: SpendKind; source?: SpendSource }): PricedLine[] {
  return lines.filter((l) => (!q.kind || l.kind === q.kind) && (!q.source || l.source === q.source));
}

/**
 * A client's or a product's cut of Spend (AFK-830): the account the scope
 * runs on, read whole, and only the scope's rows counted — its products',
 * and at a client its own client-wide sessions' too (AFK-914).
 */
export interface SpendScope {
  kind: "client" | "product";
  name: string;
  /** The client the scope is, or the product's: whose account it runs on. */
  clientId: string;
  /** The products whose rows count — a client's live ones, or the one. */
  productIds: string[];
}

const byUsd = (a: { usd: number }, b: { usd: number }) => b.usd - a.usd;

export async function buildSpendScreen(
  deps: SpendScreenDeps,
  opts: {
    /** The account to show, by id. When it is absent or unknown, the first that has reported, meaning the default. */
    accountId?: string | null;
    /** The window to show, by its reset; the one now running when absent or unknown. */
    resetsAt?: string | null;
    now?: string;
    /**
     * A client or a product (AFK-830). `accountId` picks among its pool's
     * accounts and any other with its spend in the last week (AFK-2757),
     * and every figure is the scope's rows. Absent, All: the account's every
     * row.
     */
    scope?: SpendScope | null;
  } = {},
): Promise<SpendScreen> {
  const now = opts.now ?? new Date().toISOString();
  const scope = opts.scope ?? null;
  // Every read starts once what it needs has answered (AFK-3558), never
  // behind one it doesn't need. First what picks the account: every account
  // with Claude spend (AFK-840), a subscription once it has reported a
  // window, a paid account once its ledger holds a row. A paid account has
  // no window, so its periods are London's calendar months. At a scope, its
  // pool and the week's spenders as well.
  // A removed account too (AFK-8556): Spend keeps naming it beside the spend it had.
  const accountList = once(() => deps.listAccounts({ removed: true }));
  const [withReadings, everyAccount, spentPaid, pools, spentIds] = await Promise.all([
    deps.accountsWithReadings({ removed: true }),
    accountList(),
    // Every paid account's first row in one statement, however many (AFK-2126).
    accountList().then((all) => deps.firstSpendAtOf(all.filter((a) => isPaidProvider(a.provider)).map((a) => a.id))),
    scope ? deps.pools() : null,
    scope
      ? deps.accountsSpentAt({
          from: new Date(Date.parse(now) - WEEK_MS).toISOString(),
          to: now,
          productIds: scope.productIds,
          clientId: scope.kind === "client" ? scope.clientId : null,
        })
      : null,
  ]);
  const readings = new Set(withReadings.map((a) => a.id));
  const listed: { id: string; name: string; provider: AccountProvider }[] = everyAccount
    .filter((a) => readings.has(a.id) || (isPaidProvider(a.provider) && spentPaid.has(a.id)))
    .map((a) => ({ id: a.id, name: a.name, provider: a.provider }));
  let picked0 = listed.find((a) => a.id === opts.accountId) ?? listed[0] ?? null;
  let accounts = listed.map(({ id, name }) => ({ id, name }));
  if (scope && pools) {
    // The scope's accounts (AFK-2757): its pool's, in the order afk uses
    // them, then any other account with the scope's spend in the last week.
    // It opens on the one asked for, else the one new work goes to now, or
    // its pool's first where every one is held: Overview's account for the
    // same scope (`leadAccountAt`, AFK-5269).
    const level: PoolLevel =
      scope.kind === "product" && scope.productIds[0] ? { kind: "product", id: scope.productIds[0] } : { kind: "client", id: scope.clientId };
    const members = ruleOrder(pools.poolOf(level).members, pools.now).map((m) => m.account);
    const spent = new Set(spentIds ?? []);
    const others = listed.filter((a) => spent.has(a.id) && !members.some((m) => m.id === a.id));
    const choices = [...members.map((m) => ({ id: m.id, name: m.name, provider: m.provider })), ...others];
    const lead = await leadAccountAt(level, pools);
    const own = choices.find((a) => a.id === opts.accountId) ?? choices.find((a) => a.id === lead?.id) ?? choices[0];
    if (!own) return emptyScreen();
    picked0 = own;
    accounts = choices.map(({ id, name }) => ({ id, name }));
    if (!listed.some((a) => a.id === own.id)) return emptyScreen({ id: own.id, name: own.name }, accounts, scope);
  }
  if (!picked0) return emptyScreen();
  const account = { id: picked0.id, name: picked0.name };
  const accountId = account.id;
  const paid = isPaidProvider(picked0.provider);
  // A Kiro seat's windows are its months of credits (AFK-6742), anchored on the reset it reported.
  const credits = picked0.provider === "kiro";
  const weekly = !paid && !credits;

  // The stepper reaches back to the window holding this account's first
  // row of the ledger, from the start of its local day. A subscription's
  // windows are the weeks it reported, bounds alone (AFK-3558): the book
  // they price on is built once, beside the window's lines.
  const weeksRead = once(() => deps.reportedWeeks([accountId]));
  // A subscription's book starts as soon as its weeks answer, beside its
  // first row. Never left unhandled where the screen ends before it prices
  // a line: a failure fails the route where it does.
  const weeklyBook = once(async () => deps.rateBooksOf(await weeksRead()));
  if (weekly) weeklyBook().catch(() => {});
  const [first, weeks, creditsReset] = await Promise.all([
    deps.firstSpendAt({ accountId }),
    weekly ? weeksRead() : null,
    credits ? deps.latestReading("monthly_credits", accountId).then((r) => r?.resetsAt ?? null) : null,
  ]);
  const earliest = first ? dayStart(new Date(first)).toISOString() : now;
  const windows = paid
    ? monthsBetween(first ?? now, now)
    : credits
      ? creditsReset
        ? monthsBetweenResets(earliest, now, creditsReset)
        : []
      : accountWindows(earliest, afterIso(now), weeks?.get(accountId) ?? []);
  if (windows.length === 0) return emptyScreen(account, accounts, scope);

  const running = windows.find((w) => w.startsAt <= now && now < w.resetsAt) ?? windows[windows.length - 1];
  const picked = windows.find((w) => w.resetsAt === opts.resetsAt) ?? running;
  const at = windows.indexOf(picked);
  const range = { from: picked.startsAt, to: picked.resetsAt, accountId };
  // One read of the account's window, cut to the scope here rather than in
  // the query, so a scope costs All's statements (AFK-720's budget). A
  // client's own work (AFK-914) has no product: a client-wide exploration
  // is found through its session row's attachment. The names are read for
  // every line that may be the scope's, so a client's sessions are read in
  // the one batch that names its explorations.
  const lineRead = once(() => deps.spendLines(range));
  // The book prices the lines: anyone's but a subscription's only where the
  // window has lines, as each line is priced on its own account's book alone.
  const bookRead = weekly
    ? weeklyBook
    : once(async () => ((await lineRead()).length ? deps.rateBooksOf(await weeksRead()) : new Map<string, RateBook>()));
  const mayCount = (productId: string | null | undefined) =>
    !scope || (productId ? scope.productIds.includes(productId) : scope.kind === "client");
  const named = Promise.all([lineRead(), deps.listSpend({ ...range, source: "eval" }, 500)]).then(async ([raw, evals]) => {
    const maybe = raw.filter((l) => mayCount(l.productId));
    const [todoById, sessionById, epicById] = await Promise.all([
      deps.todosByIds(ids([...maybe.map((l) => l.todoId), ...evals.filter((r) => mayCount(r.productId)).map((r) => r.todoId)])),
      deps.sessionsByIds(
        ids(maybe.filter((l) => l.kind === "explorations" || (scope?.kind === "client" && !l.productId)).map((l) => l.sessionId)),
      ),
      deps.epicsByIds(ids(maybe.map((l) => l.epicId))),
    ]);
    const inScope = scopeFilter(scope, (sessionId) => {
      const session = sessionId ? sessionById.get(sessionId) : undefined;
      return session?.altitude === "client" && session.attachId === scope?.clientId;
    });
    const scoped = raw.filter((l) => inScope(l.productId, l.sessionId));
    const evalRows = evals.filter((r) => inScope(r.productId, r.sessionId));
    const scopedTodos = ids([...scoped.map((l) => l.todoId), ...evalRows.map((r) => r.todoId)]).flatMap((id) => todoById.get(id) ?? []);
    const scopedEpics = ids(scoped.map((l) => l.epicId)).flatMap((id) => epicById.get(id) ?? []);
    const explored = ids(scoped.filter((l) => l.kind === "explorations").map((l) => l.sessionId)).flatMap((id) => sessionById.get(id) ?? []);
    const [productById, clientName] = await Promise.all([
      deps.productsByIds(
        ids([
          ...scoped.map((l) => l.productId),
          ...scopedTodos.map((t) => t.productId),
          ...scopedEpics.map((e) => e.productId),
          ...explored.filter((x) => x.altitude === "product").map((x) => x.attachId),
          ...evalRows.map((r) => r.productId),
        ]),
      ),
      // Names, read once for the whole screen, where a client's own exploration has spent.
      explored.some((x) => x.altitude === "client")
        ? deps.listClients().then((cs) => new Map(cs.map((c) => [c.id, c.name])))
        : new Map<string, string>(),
    ]);
    return { scoped, evalRows, todoById, sessionById, epicById, productById, clientName };
  });
  // A paid account's month against its budgets (AFK-840): the budgets and
  // the running periods' spend, read for the month now running only, since
  // a closed month's budgets are no longer what they were.
  const [{ scoped, evalRows, todoById, sessionById, epicById, productById, clientName }, books, budget] = await Promise.all([
    named,
    bookRead(),
    paid && picked === running && deps.budgetOf ? deps.budgetOf(accountId) : null,
  ]);
  const lines = priceLines(scoped, books);
  const share = (q: { by: SpendCut[]; kind?: SpendKind; source?: SpendSource }) =>
    shareRollup(narrow(lines, q), q.by);

  /* ---- kinds ---- */
  const kinds = {
    todos: emptyFigure(),
    explorations: emptyFigure(),
    other: emptyFigure(),
  } satisfies Record<SpendKind, SpendKindFigure>;
  let totalUsd = 0;
  let guessedUsd = 0;
  for (const b of share({ by: ["kind"] })) {
    guessedUsd += b.guessedUsd;
    kinds[b.kind!] = {
      usd: b.costUsd,
      // An eval or a classifier call has no session of its own to count:
      // rows are what Other has.
      count: b.kind === "other" ? b.rows : b.sessions,
    };
    totalUsd += b.costUsd;
  }
  const todoCount = (share({ by: ["todo"], kind: "todos" })).filter((b) => b.todoId).length;

  /* ---- days ---- */
  const dayRows = new Map<string, SpendDay>();
  const today = dayKey(new Date(now));
  const dayList = (paid ? daysOfMonth(picked.startsAt) : daysOf(picked.startsAt, picked.resetsAt)).map((key) => {
    const row: SpendDay = { day: key, usd: 0, kinds: noKinds(), future: key > today };
    dayRows.set(key, row);
    return row;
  });
  for (const b of share({ by: ["day", "kind"] })) {
    const row = dayRows.get(b.day!);
    if (!row) continue;
    row.usd += b.costUsd;
    row.kinds[b.kind!] += b.costUsd;
  }
  const busiest = dayList.reduce<SpendDay | null>((a, d) => (d.usd > (a?.usd ?? 0) ? d : a), null);

  /* ---- products ---- */
  const products = new Map<string | null, SpendProductRow>();
  const byProduct = share({ by: ["product", "kind"] });
  const todoBuckets = share({ by: ["todo"] });
  const exploreBuckets = share({ by: ["session"], kind: "explorations" });
  const epicBuckets = share({ by: ["epic"] });
  const productName = (id: string | null | undefined) => (id ? (productById.get(id)?.name ?? null) : null);
  for (const b of byProduct) {
    const id = b.productId ?? null;
    let row = products.get(id);
    if (!row) {
      row = {
        productId: id,
        // At a client, the only rows with no product are its own (AFK-914).
        name: id
          ? (productName(id) ?? "Unknown product")
          : scope?.kind === "client"
            ? `${scope.name}, client-wide`
            : "No product",
        sessions: 0,
        usd: 0,
        kinds: noKinds(),
      };
      products.set(id, row);
    }
    // Sessions are the todos' and the explorations': an eval row names the
    // session that started it, which the product already has a row for.
    if (b.kind !== "other") row.sessions += b.sessions;
    row.usd += b.costUsd;
    row.kinds[b.kind!] += b.costUsd;
  }

  /* ---- the lists ---- */
  const todos: SpendItemRow[] = [];
  for (const b of todoBuckets) {
    const todo = b.todoId ? todoById.get(b.todoId) : null;
    if (!todo) continue;
    todos.push({
      ref: todo.ref,
      title: todo.title,
      href: deps.hrefs.todo(todo.productId, todo.ref),
      product: productName(todo.productId),
      client: null,
      sessions: b.sessions,
      usd: b.costUsd,
    });
  }

  const explorations: SpendItemRow[] = [];
  for (const b of exploreBuckets) {
    const session = b.sessionId ? sessionById.get(b.sessionId) : null;
    if (!session) continue;
    const product = session.altitude === "product" ? productName(session.attachId) : null;
    const client = session.altitude === "client" ? (clientName.get(session.attachId) ?? null) : null;
    explorations.push({
      ref: session.ref,
      title: session.title,
      href: deps.hrefs.exploration(session.id),
      product,
      client,
      sessions: 1,
      usd: b.costUsd,
    });
  }

  const epics: SpendItemRow[] = [];
  for (const b of epicBuckets) {
    const epic = b.epicId ? epicById.get(b.epicId) : null;
    if (!epic) continue;
    epics.push({
      ref: epic.ref,
      title: epic.title,
      href: deps.hrefs.epic(epic.productId, epic.ref),
      product: productName(epic.productId),
      client: null,
      sessions: b.sessions,
      usd: b.costUsd,
    });
  }

  const other: SpendOtherRow[] = [];
  // One row per eval run: the rows themselves say when, from what and
  // against which product.
  for (const row of evalRows) {
    const todo = row.todoId ? todoById.get(row.todoId) : null;
    other.push({
      source: "eval",
      title: row.label ?? "Eval run",
      model: null,
      blurb: null,
      at: row.at,
      startedFrom: todo?.ref ?? null,
      product: productName(row.productId),
      calls: 1,
      usd: row.costUsd,
    });
  }
  // One row per classifier per window — a rest verdict fires hundreds of
  // times a week, and a row for each would bury the eval runs.
  for (const b of share({ by: ["label"], source: "classifier" })) {
    const parts = readClassifierLabel(b.label ?? null);
    const known = parts ? CLASSIFIERS[parts.classifier] : undefined;
    other.push({
      source: "classifier",
      title: known?.title ?? parts?.classifier ?? b.label ?? "Classifier",
      model: parts?.model ?? null,
      blurb: known?.blurb ?? null,
      at: null,
      startedFrom: null,
      product: null,
      calls: b.rows,
      usd: b.costUsd,
    });
  }
  // One row per window for a Kiro seat's credits that its reading counted and
  // no session of afk's reported (AFK-6742): the reconciliation's remainder,
  // which Other's figure counts, so it is named under Other too.
  for (const b of share({ by: ["label"], source: "seat" })) {
    other.push({
      source: "seat",
      title: b.label ?? "Counted from Kiro's credits reading",
      model: null,
      blurb: null,
      at: null,
      startedFrom: null,
      product: null,
      calls: b.rows,
      usd: b.costUsd,
    });
  }
  // One row per standing role per window (AFK-345), beside the classifiers'
  // — summed across every product and todo it answered for, never split by
  // either: AFK-334 declined a split policy nothing here would have a good
  // one for. A role session's own dollars already count toward the
  // *explorations* kind above; this is a further cut of that same money.
  // A Do's Verify row is the same cut of *todos*' money (AFK-1748); a plan's
  // and a release's, which review no todo, cut *explorations*' (AFK-1894).
  // A Verify's and the go-ahead check's are sessions of a job, no role (AFK-10942, AFK-10927).
  for (const b of share({ by: ["job"], source: "session" })) {
    if (!b.job) continue;
    other.push({
      source: isRoleJob(b.job) ? "role" : "session",
      title: jobRowTitle(b.job),
      model: null,
      blurb: null,
      at: null,
      startedFrom: null,
      product: null,
      calls: b.sessions,
      usd: b.costUsd,
    });
  }

  /* ---- the window ---- */
  const window: SpendWindow = {
    startsAt: picked.startsAt,
    resetsAt: picked.resetsAt,
    current: picked === running,
    totalUsd,
    busiestDay: busiest ? { day: busiest.day, usd: busiest.usd } : null,
  };

  return {
    account,
    accounts,
    scope: scope && { kind: scope.kind, name: scope.name },
    period: paid || credits ? "month" : "week",
    paid: paid ? { provider: picked0.provider, periods: budget?.periods ?? null, stopLine: budget?.stopLine ?? null } : null,
    ...(credits ? { credits: creditsOf(picked0.provider, everyAccount.find((a) => a.id === accountId), totalUsd) } : {}),
    guessedUsd,
    window,
    prev: at > 0 ? windows[at - 1].resetsAt : null,
    next: at < windows.length - 1 ? windows[at + 1].resetsAt : null,
    kinds,
    todoCount,
    days: dayList,
    products: [...products.values()].sort(byUsd),
    todos: todos.sort(byUsd),
    explorations: explorations.sort(byUsd),
    epics: epics.sort(byUsd),
    other: other.sort(byUsd),
  };
}

const emptyFigure = (): SpendKindFigure => ({ usd: 0, count: 0 });

/**
 * Whether a row counts at the scope; at All, every row does. A row with a
 * product counts where the product is the scope's; one with none counts
 * only where `clientWide` says its session is the scope client's own.
 */
function scopeFilter(
  scope: SpendScope | null,
  clientWide: (sessionId: string | null) => boolean,
): (productId: string | null | undefined, sessionId: string | null | undefined) => boolean {
  if (!scope) return () => true;
  const products = new Set(scope.productIds);
  return (productId, sessionId) =>
    productId ? products.has(productId) : scope.kind === "client" && clientWide(sessionId ?? null);
}

/** A Kiro seat's month in credits (AFK-6742): its dollars at its price per credit. */
function creditsOf(provider: AccountProvider, account: Pick<Account, "providerSettings"> | undefined, totalUsd: number): NonNullable<SpendScreen["credits"]> {
  const price = account ? creditPriceOf(account) : KIRO_CREDIT_PRICE;
  return { provider, price, credits: totalUsd / price };
}

/** London's calendar months from the one holding `from` to the one holding `to`, as windows (AFK-840). */
function monthsBetween(from: string, to: string): { startsAt: string; resetsAt: string }[] {
  const out: { startsAt: string; resetsAt: string }[] = [];
  let key = monthKeyOf(new Date(from));
  const last = monthKeyOf(new Date(to));
  for (let guard = 0; guard < 600; guard++) {
    const b = monthBounds(key)!;
    out.push({ startsAt: b.start, resetsAt: b.end });
    if (key >= last) break;
    key = monthKeyOf(new Date(b.end));
  }
  return out;
}

function emptyScreen(
  account: SpendScreen["account"] = null,
  accounts: SpendScreen["accounts"] = [],
  scope: SpendScope | null = null,
): SpendScreen {
  return {
    account,
    accounts,
    scope: scope && { kind: scope.kind, name: scope.name },
    period: "week",
    paid: null,
    guessedUsd: 0,
    window: null,
    prev: null,
    next: null,
    kinds: {
      todos: emptyFigure(),
      explorations: emptyFigure(),
      other: emptyFigure(),
    },
    todoCount: 0,
    days: [],
    products: [],
    todos: [],
    explorations: [],
    epics: [],
    other: [],
  };
}
