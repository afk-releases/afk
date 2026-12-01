"use client";

import type { ReactNode } from "react";
import type { TodoVerify } from "@/lib/domain/activity";
import type { SpendFigure } from "@/lib/domain/chrome-status";
import { useDetail } from "@/lib/client-data";
import { formatUsd, spendRest } from "@/lib/spend-format";
import { verifySessionsWords } from "@/lib/verify-words";
import { ReadFailed } from "./Loading";

/**
 * What a piece of work has cost, as one line under its pane's byline
 * (AFK-318): `$178.87 · 5 sessions`, dollars only (AFK-914). The todo pane and the
 * epic pane wear it, each reading its own figure from `endpoint`.
 *
 * It reads for itself rather than being handed the figure, because both panes
 * are hosted by four surfaces each and none of them holds a ledger read. It is
 * a `useDetail`, so the platform's nudge moves it at each turn's end — which is
 * when the SDK reports cost, and when the ledger row lands.
 *
 * Nothing at all until the first read and for work with nothing recorded: a
 * line of `$0` under every todo nobody has started would be noise on the pane
 * this is meant to be quiet on. A first read that failed says so in the
 * shared line, *Its spend couldn't be read. …* (AFK-9161).
 */
export default function SpendLine({
  endpoint,
  lead,
  verify = null,
  dos = null,
  term = false,
}: {
  endpoint: string;
  lead?: ReactNode;
  /** A todo's Verify (AFK-1747): its sessions are counted apart from the Do's, "1 Do · 2 Verify sessions". */
  verify?: Pick<TodoVerify, "sessions"> | null;
  /** Its Do sessions, from its journey's read: counted there, since a Verify session can spend nothing. */
  dos?: number | null;
  /**
   * A row of a details list instead of a line (AFK-3451): *Spend* and the
   * figure, as a todo's page draws it in its side column. Nothing at all
   * where nothing is spent, so the list holds no empty row.
   */
  term?: boolean;
}) {
  const spent = useSpend(endpoint, verify, dos);
  const failure = useSpendFailure(endpoint);
  // A first read that failed says so where the figure goes, never as nothing spent (AFK-9161).
  if (failure !== null) {
    if (term)
      return (
        <>
          <dt className="text-muted-foreground">Spend</dt>
          <dd className="min-w-0">
            <ReadFailed inline failure={failure} name="The spend" />
          </dd>
        </>
      );
    if (lead)
      return (
        <p className="mt-0.5 text-2xs text-muted-foreground">
          {lead} · <ReadFailed inline failure={failure} name="The spend" />
        </p>
      );
    return <ReadFailed className="mt-0.5 text-xs" failure={failure} name="The spend" />;
  }
  // A lead (the todo's "edited 3 days ago", AFK-1663) starts the line, and stands alone where nothing is spent.
  if (!spent) return lead && !term ? <p className="mt-0.5 text-2xs text-muted-foreground">{lead}</p> : null;
  const { figure, said } = spent;
  if (term) {
    return (
      <>
        <dt className="text-muted-foreground">Spend</dt>
        <dd className="min-w-0">
          <span className="font-mono">{formatUsd(figure.costUsd)}</span>
          {said && <span className="text-muted-foreground"> · {said}</span>}
        </dd>
      </>
    );
  }
  return (
    <p className={lead ? "mt-0.5 text-2xs text-muted-foreground" : "mt-0.5 text-xs"}>
      {lead && <>{lead} · </>}
      <span className={lead ? "font-mono" : "font-mono font-medium"}>{formatUsd(figure.costUsd)}</span>
      {said && <span className="text-muted-foreground"> · {said}</span>}
    </p>
  );
}

/**
 * Why its first read failed, until one answers, where the line, a phone's
 * Work row and an epic's Spend row say so (AFK-9161). The same read as
 * `useSpend`'s, so it fetches nothing more.
 */
export function useSpendFailure(endpoint: string): string | null {
  return useDetail<{ spend: SpendFigure | null }>(endpoint).failure;
}

/**
 * What it has cost and the words after the figure, read as the line reads
 * them: null until read, and where nothing is spent. A phone's Work row says
 * it too (AFK-3454).
 */
export function useSpend(
  endpoint: string,
  verify: Pick<TodoVerify, "sessions"> | null = null,
  dos: number | null = null,
): { figure: SpendFigure; said: string | null } | null {
  const { data } = useDetail<{ spend: SpendFigure | null }>(endpoint);
  const figure = data?.spend ?? null;
  if (!figure) return null;
  // The ledger counts its Verify sessions with its Do's since AFK-1748, so
  // without the journey's count the Do's are the rest, and at least one.
  const rest = verify ? verifySessionsWords(dos ?? Math.max(1, figure.sessions - verify.sessions), verify) : null;
  return { figure, said: rest ?? spendRest(figure, { sessions: true }) };
}
