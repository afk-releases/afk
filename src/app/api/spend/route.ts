import { NextResponse } from "next/server";
import { readPools } from "@/lib/pool-read";
import { listAccounts } from "@/lib/store/bound/accounts";
import { listClients } from "@/lib/store/bound/clients";
import { epicsByIds } from "@/lib/store/bound/epics";
import { accountsWithReadings, latestReading, rateBooksOf, reportedWeeks } from "@/lib/store/bound/limit-readings";
import { productsByIds, todosByIds } from "@/lib/store/bound/products";
import { sessionsByIds } from "@/lib/store/bound/sessions";
import { firstSpendAt, firstSpendAtOf, accountsSpentAt, listSpend, spendLines } from "@/lib/store/bound/spend";
import { epicHref, todoHref } from "@/lib/session-where";
import { buildSpendScreen } from "@/lib/spend-screen";
import { accountBudgetStatuses } from "@/lib/account-budgets";
import { readRoute } from "@/lib/read-memo";
import { spendFor } from "@/lib/ref-sight";
import { readScope, unmatchedScope } from "@/lib/scope-server";

export const dynamic = "force-dynamic";

/** How long an answer may stand on the clock alone: to the end of its minute. */
const SPEND_BUCKET_MS = 60_000;

/**
 * The Spend screen's one read (AFK-317): one of a Claude account's own
 * seven-day windows, cut by kind, day, product and by what it went on.
 * `?account=` names the account (AFK-429). When it is absent, the screen
 * shows the default account. `?client=` or `?product=` cuts it to that
 * scope instead (AFK-830), on the account the scope runs on: a client's
 * products and its own client-wide sessions, or one product. Every figure is
 * dollars at API list price (AFK-914).
 *
 * `?resets=` names the window by its reset instant — the stepper's previous
 * and next are links the payload itself supplies — and absent or unknown it
 * is the window now running. It reads the window's rows once and its names
 * in a batch per kind (AFK-722); closed windows' rates are the store's own,
 * kept from the first time they were read.
 *
 * Remembered per URL while nothing it read has moved (AFK-3558), as an open
 * tab refetches it at every nudge. What it reads off the clock (the running
 * window, today, the days still to come, the week's spenders at a scope)
 * moves at a minute's turn at most, so an answer stands within its minute.
 */
export const GET = readRoute(async (req: Request) => {
  const params = new URL(req.url).searchParams;
  const read = await readScope(params);
  if ("unmatched" in read) return unmatchedScope(read);
  return NextResponse.json(
    await buildSpendScreen(
      {
        reportedWeeks,
        rateBooksOf,
        latestReading,
        accountsWithReadings,
        spendLines,
        firstSpendAt,
        firstSpendAtOf,
        accountsSpentAt,
        listSpend,
        listAccounts,
        budgetOf: async (id) => (await accountBudgetStatuses()).find((b) => b.accountId === id) ?? null,
        productsByIds,
        listClients,
        pools: () => readPools(),
        todosByIds,
        epicsByIds,
        sessionsByIds,
        hrefs: {
          todo: (_productId, ref) => todoHref(ref),
          epic: (_productId, ref) => epicHref(ref),
          // Resolved to its owner's scope on arrival (AFK-829).
          exploration: (id) => `/sessions/${encodeURIComponent(id)}`,
        },
      },
      {
        accountId: params.get("account"),
        resetsAt: params.get("resets"),
        scope: read.scope,
      },
    ),
  );
}, { memo: true, bucketMs: SPEND_BUCKET_MS, sight: spendFor });
