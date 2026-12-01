import { dayStart } from "./board-calendar";
import type { MetricsScreen } from "./domain/chrome-status";
import { keptBefore, METRICS_KEEP_MS } from "./metrics-kept";
import { buildMetricsScreen } from "./metrics-screen";
import { todoHref } from "./session-where";
import { landingWindows, firstTimeWindows, checkRunWindows, startToCloseWindows, landedWindow, partTodoWindows, partVerifications, partLandings, installWindows } from "./store/bound/line-speed";
import { doEndsBetween, doEndsOfDay, doEndsSince, doEventsBetween, doEventsOfDay, liveDoSessionIds, doEventsOfTodos, doneTodosBetween, filedTodosBetween, firstDoAt, firstDoAtFor, handEventsBetween, openTodoCount, wontDoTodosBetween } from "./store/bound/measures";
import { asksBetween, todoClosers, productsByIds, todosByIds } from "./store/bound/products";
import { sessionsByIds } from "./store/bound/sessions";
import { rollupSpend } from "./store/bound/spend";
import { verdictRoundsFor } from "./store/bound/verifications";
import { verifyAsksBetween } from "./store/bound/verify-asks";
import { codeHealthBegan, codeHealthLandedBetween, mainReadingsBetween } from "./store/bound/code-health-readings";
import { codeHealthPolicyReadings } from "./store/bound/docs";
import { listClients } from "./store/bound/clients";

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
      {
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
        codeHealthLandedBetween,
        verifyAsksBetween,
        mainReadingsBetween,
        codeHealthBegan,
        codeHealthPolicyReadings,
        listClients,
        hrefs: { todo: (_productId, ref) => todoHref(ref) },
      },
      dayStart(now).toISOString(),
      METRICS_KEEP_MS,
      now.getTime(),
    ),
    opts,
  );
}
