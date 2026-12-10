import { dayStart } from "./board-calendar";
import type { MetricsScreen } from "./domain/chrome-status";
import { keptBefore, METRICS_KEEP_MS } from "./metrics-kept";
import { buildMetricsScreen } from "./metrics-screen";
import { timePart } from "./request-note";
import { todoHref } from "./session-where";
import { landingWindows, firstTimeWindows, checkRunWindows, startToCloseWindows, landedWindow, partTodoWindows, partVerifications, partLandings, installWindows, landingRunsFrom } from "./store/bound/line-speed";
import { doEndsBetween, doEndsOfDay, doEndsSince, doEventsBetween, doEventsOfDay, liveDoSessionIds, doEventsOfTodos, doneTodosBetween, filedTodosBetween, firstDoAt, firstDoAtFor, handEventsBetween, openTodoCount, wontDoTodosBetween } from "./store/bound/measures";
import { asksBetween, todoClosers, productsByIds, todosByIds } from "./store/bound/products";
import { sessionsByIds } from "./store/bound/sessions";
import { rollupSpend } from "./store/bound/spend";
import { verdictRoundsFor } from "./store/bound/verifications";
import { verifyAsksBetween } from "./store/bound/verify-asks";
import { codeHealthBegan, codeHealthLandedBetween, mainReadingsBetween, mainReadingsStandingAt } from "./store/bound/code-health-readings";
import { codeHealthPolicyReadings } from "./store/bound/docs";
import { listClients } from "./store/bound/clients";

/**
 * Each of `reads` as a part of the look that calls it (`timePart`,
 * AFK-12250), named by its key under the section that asked it first, so a
 * slow look's line names the live reads that held it. A part kept behind
 * the look reads outside it (`kept`), so only a look's own reads are named.
 */
export function timedReads<T extends object>(reads: T): T {
  return Object.fromEntries(
    Object.entries(reads).map(([name, read]) => [
      name,
      typeof read === "function" ? (...args: unknown[]) => timePart(name, () => (read as (...a: unknown[]) => Promise<unknown>)(...args)) : read,
    ]),
  ) as T;
}

/**
 * The Metrics screen over the board's own store (AFK-500): what
 * `/api/metrics` answers, and what the fill reads behind each start and each
 * day's turn (`metrics-fill.ts`, AFK-3862), so both keep the same parts.
 * Every range read is split at today's midnight, its finished part kept
 * (`keptBefore`), so a look reads only today, and the session events only
 * the hour it is in (AFK-8511).
 */
export function readMetrics(opts: Parameters<typeof buildMetricsScreen>[1] = {}): Promise<MetricsScreen> {
  const now = opts.now ? new Date(opts.now) : new Date();
  return buildMetricsScreen(
    keptBefore(
      timedReads({
        doEndsSince,
        doEndsBetween,
        liveDoSessionIds,
        doEventsBetween,
        doEndsOfDay,
        doEventsOfDay,
        firstDoAt,
        doneTodosBetween,
        filedTodosBetween,
        wontDoTodosBetween,
        firstDoAtFor,
        openTodoCount,
        asksBetween,
        todoClosers,
        handEventsBetween,
        rollupSpend,
        verdictRoundsFor,
        sessionsByIds,
        todosByIds,
        productsByIds,
        landingWindows,
        firstTimeWindows,
        checkRunWindows,
        startToCloseWindows,
        landedWindow,
        partTodoWindows,
        doEventsOfTodos,
        partVerifications,
        partLandings,
        installWindows,
        landingRunsFrom,
        codeHealthLandedBetween,
        verifyAsksBetween,
        mainReadingsBetween,
        mainReadingsStandingAt,
        codeHealthBegan,
        codeHealthPolicyReadings,
        listClients,
        hrefs: { todo: (_productId: string, ref: string) => todoHref(ref) },
      }),
      dayStart(now).toISOString(),
      METRICS_KEEP_MS,
      now.getTime(),
    ),
    opts,
  );
}
