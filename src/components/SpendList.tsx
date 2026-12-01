"use client";

import { useState } from "react";
import Link from "next/link";
import { format } from "date-fns/format";
import { useUrlState } from "@/lib/client-data";
import type { SpendItemRow, SpendOtherRow, SpendScreen } from "@/lib/domain/chrome-status";
import { formatSpendUsd } from "@/lib/spend-figures";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import RefChip from "./RefChip";

/**
 * Where it went (AFK-317): the ranked lists under the Spend screen's summary.
 *
 * Todos · Explorations · Other, a rule, then By epic — the first three are the
 * kinds the screen's colours mean, the fourth is a different cut and is set
 * apart. Rows open what they name.
 *
 * **The tabs are cuts of the same rows, not a partition of the week.** A
 * todo's figure is its sessions' turns plus any eval one of them started, the
 * same figure its own pane shows; that eval is kind *other* and is on the
 * Other tab as well. So Todos can sum to a little more than the Todos legend
 * above, and the note under those two tabs says why.
 */

const TABS = ["todos", "explorations", "other", "epics"] as const;
type ListTab = (typeof TABS)[number];

/** Rows shown before "Show all": enough to see where the week went, not a scroll of 170. */
const SHOWN = 25;

export default function SpendList({ screen }: { screen: SpendScreen }) {
  const [tab, setTab] = useUrlState<ListTab>("list", "todos", TABS);
  // A new window is a new list: what was expanded belongs to the last one.
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const open = (t: ListTab) => expanded[`${screen.window?.resetsAt}:${t}`] ?? false;
  const expand = (t: ListTab) =>
    setExpanded((e) => ({ ...e, [`${screen.window?.resetsAt}:${t}`]: true }));

  return (
    <section aria-label="Where it went" className="rounded-lg border border-border bg-card px-4 pt-3 pb-2">
      <Tabs value={tab} onValueChange={(v) => setTab(v as ListTab)} className="gap-0">
        {/* pb-[5px] is room for the line variant's underline, which sits below
            each trigger's box, where this scroller would otherwise clip it. */}
        <div className="overflow-x-auto border-b border-border pb-[5px]">
          <TabsList variant="line" className="gap-1 p-0 sm:gap-5">
            <TabsTrigger value="todos" className="gap-1.5 px-1">
              Todos <Count n={screen.todos.length} />
            </TabsTrigger>
            <TabsTrigger value="explorations" className="gap-1.5 px-1">
              Explorations <Count n={screen.explorations.length} />
            </TabsTrigger>
            <TabsTrigger value="other" className="gap-1.5 px-1">
              Other
              {screen.other.length > 0 && <Count n={screen.other.length} />}
            </TabsTrigger>
            <span aria-hidden className="mx-1 h-4 w-px self-center bg-border" />
            <TabsTrigger value="epics" className="gap-1.5 px-1">
              By epic
            </TabsTrigger>
          </TabsList>
        </div>

        <TabsContent value="todos">
          <ItemRows
            rows={screen.todos}
            all={open("todos")}
            onAll={() => expand("todos")}
            empty={`No todo took any of this ${screen.period ?? "week"}.`}
          />
          <Note>
            A todo&apos;s figure includes any eval its sessions started, which is also on Other.
          </Note>
        </TabsContent>
        <TabsContent value="explorations">
          <ItemRows
            rows={screen.explorations}
            all={open("explorations")}
            onAll={() => expand("explorations")}
            empty={`No exploration took any of this ${screen.period ?? "week"}.`}
          />
        </TabsContent>
        <TabsContent value="other">
          <OtherRows period={screen.period} rows={screen.other} />
        </TabsContent>
        <TabsContent value="epics">
          <ItemRows
            rows={screen.epics}
            all={open("epics")}
            onAll={() => expand("epics")}
            empty={`No epic took any of this ${screen.period ?? "week"}.`}
          />
          <Note>
            An epic&apos;s figure sums its todos and the sessions on the epic itself, evals included, and a
            todo in no epic is on no row here.
          </Note>
        </TabsContent>
      </Tabs>
    </section>
  );
}

/** The count beside a tab, dropped on a phone, where four tabs and their counts do not fit 390pt. */
function Count({ n }: { n: number }) {
  return <span className="text-xs font-normal text-muted-foreground max-sm:hidden">{n}</span>;
}

function Note({ children }: { children: React.ReactNode }) {
  return <p className="border-t border-border/60 py-2 text-2xs text-muted-foreground">{children}</p>;
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="py-6 text-center text-sm text-muted-foreground">{children}</p>;
}

/**
 * The columns every row shares: a ref, what it is, where it belongs, and the
 * figures. Below `lg` the product and the sessions move under the title, which
 * wraps rather than truncates — a phone keeps the dollars the screen is about.
 * The desk's tracks wait for `lg` because they are sized for desk text, and
 * below it afk draws the phone's larger text at any width (AFK-9790).
 */
const ROW =
  "grid items-center gap-x-3.5 border-b border-secondary py-2 last:border-b-0 grid-cols-[minmax(0,1fr)_auto] lg:grid-cols-[5.5rem_minmax(0,1fr)_9rem_5.5rem_5rem] lg:min-h-10 lg:py-0";

function ItemRows({
  rows,
  all,
  onAll,
  empty,
}: {
  rows: SpendItemRow[];
  all: boolean;
  onAll: () => void;
  empty: string;
}) {
  if (rows.length === 0) return <Empty>{empty}</Empty>;
  const shown = all ? rows : rows.slice(0, SHOWN);
  return (
    <div className="flex flex-col">
      {shown.map((r) => (
        <ItemRow key={`${r.ref ?? r.title}:${r.href}`} row={r} />
      ))}
      {!all && rows.length > SHOWN && (
        <Button variant="ghost" size="sm" onClick={onAll} className="my-1 self-start text-muted-foreground">
          Show all {rows.length}
        </Button>
      )}
    </div>
  );
}

function ItemRow({ row }: { row: SpendItemRow }) {
  const where = row.product ?? row.client;
  const body = (
    <>
      {/* A ref where there is one; an exploration born before refs reads by its title alone. */}
      <span className="max-lg:hidden">{row.ref && <RefChip refId={row.ref} className="text-xs" />}</span>
      <span className="flex min-w-0 flex-col">
        <span className="text-sm wrap-anywhere lg:truncate">
          {row.ref && <RefChip refId={row.ref} className="mr-1.5 lg:hidden" />}
          {row.title}
        </span>
        <span
          className="text-2xs wrap-anywhere text-muted-foreground lg:hidden"
        >
          {where ?? "—"} · {sessionsLabel(row.sessions)}
        </span>
      </span>
      <span
        className="truncate text-xs text-muted-foreground max-lg:hidden"
      >
        {where ?? "—"}
      </span>
      <span className="text-right text-xs whitespace-nowrap text-muted-foreground max-lg:hidden">
        {sessionsLabel(row.sessions)}
      </span>
      <Figures usd={row.usd} />
    </>
  );
  return row.href ? (
    <Link href={row.href} className={`${ROW} rounded-sm hover:bg-muted`}>
      {body}
    </Link>
  ) : (
    <div className={ROW}>{body}</div>
  );
}

/** The row's dollars at API list price: the one figure Spend ranks by (AFK-914). */
function Figures({ usd }: { usd: number }) {
  return <span className="text-right font-mono text-sm font-medium whitespace-nowrap">{formatSpendUsd(usd)}</span>;
}

const sessionsLabel = (n: number) => `${n} session${n === 1 ? "" : "s"}`;

/* ---------------------------------------------------------------------------
 * Other: what afk spent that is not a session on a todo or an exploration.
 * ------------------------------------------------------------------------- */

const OTHER_ROW =
  "grid items-center gap-x-3.5 border-b border-secondary py-2 last:border-b-0 grid-cols-[minmax(0,1fr)_auto] lg:grid-cols-[6.5rem_minmax(0,1fr)_9rem_7rem_5rem] lg:min-h-10 lg:py-0";

/** The rows counted in sessions: a role's, and a job's that is no role's, as the Verifies and the go-ahead check are (AFK-10942). */
const SESSIONS_COUNTED: readonly SpendOtherRow["source"][] = ["role", "session"];

const OTHER_SOURCE_LABEL: Record<SpendOtherRow["source"], string> = {
  eval: "Eval run",
  classifier: "Classifier",
  role: "Role",
  seat: "Kiro seat",
  session: "Session",
};

function OtherRows({ rows, period = "week" }: { rows: SpendOtherRow[]; period?: "week" | "month" }) {
  if (rows.length === 0) {
    return (
      <Empty>
        Nothing recorded this {period}. Eval runs, the two classifiers (todo kind and rest verdict), any
        standing role, the Verifies of a Do's change, a plan and a release, the go-ahead check, and a Kiro
        seat's credits no session reported are listed here as they cost something.
      </Empty>
    );
  }
  return (
    <div className="flex flex-col">
      {rows.map((r, i) => (
        <div key={`${r.source}:${r.title}:${r.at ?? i}`} className={OTHER_ROW}>
          <span className="text-xs text-muted-foreground max-lg:hidden">{OTHER_SOURCE_LABEL[r.source]}</span>
          <span className="flex min-w-0 flex-col">
            <span className="text-sm wrap-anywhere lg:truncate">{r.title}</span>
            <span className="text-2xs wrap-anywhere text-muted-foreground lg:truncate">{otherSubtitle(r)}</span>
          </span>
          <span className="truncate text-xs text-muted-foreground max-lg:hidden">
            {r.source === "eval" ? (r.product ?? "—") : "all products"}
          </span>
          <span className="truncate text-right text-xs text-muted-foreground max-lg:hidden">
            {r.source === "classifier"
              ? `${r.calls.toLocaleString("en-US")} calls`
              : SESSIONS_COUNTED.includes(r.source)
                ? `${r.calls.toLocaleString("en-US")} session${r.calls === 1 ? "" : "s"}`
                : r.source === "seat"
                  ? `${r.calls.toLocaleString("en-US")} reading${r.calls === 1 ? "" : "s"}`
                  : "from the eval report"}
          </span>
          <Figures usd={r.usd} />
        </div>
      ))}
    </div>
  );
}

function otherSubtitle(r: SpendOtherRow): string {
  if (r.source === "classifier") {
    // The model is the alias the CLI was handed — `haiku` — set in capitals
    // for reading; what the classifier is for comes off the screen's own map.
    const model = r.model ? r.model.charAt(0).toUpperCase() + r.model.slice(1) : null;
    return [model, r.blurb].filter(Boolean).join(" · ");
  }
  if (r.source === "role") return "across every product and todo it answered for";
  if (r.source === "session") return "across every product and todo it read";
  // A Kiro seat's credits no session reported (AFK-6742): the holder's own use, or sessions no gateway counted.
  if (r.source === "seat") return "credits no session of afk's reported";
  const when = r.at ? format(new Date(r.at), "EEE d MMM, HH:mm") : null;
  const from = r.startedFrom ? `started from ${r.startedFrom}` : "not started from a session";
  return [when, from].filter(Boolean).join(" · ");
}
