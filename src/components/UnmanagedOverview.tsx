"use client";

import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { format } from "date-fns/format";
import type { Product } from "@/lib/domain/products";
import { silenceWords, type AgreementSummary, type AskedOfTeam, type AskedRow } from "@/lib/asked";
import type { ConnectionView } from "@/lib/connections/connect";
import { useDetail } from "@/lib/client-data";
import { mirrorWords } from "@/lib/mirror-words";
import { hiddenLine } from "@/lib/hidden-line";
import { settingsHref, type Scope } from "@/lib/scope";
import { Card } from "./OverviewCard";
import { OVERVIEW_COLUMN, NeedsYouTile, Tile, useOverview } from "./OverviewDashboard";
import { RelationshipsCard } from "./ArchitectCards";
import { isGitHub, KIND_LABEL, KindIcon, lapseWords } from "./ConnectionFields";
import { stateWord } from "./IssueThread";
import RefIcon from "./RefIcon";
import Loading, { ReadFailed } from "./Loading";
import { relativeTime } from "./relative-time";

/**
 * An unmanaged product's Overview (AFK-2658, board 3 of AFK-2418's design),
 * in place of a managed product's bands, none of whose figures applies to a
 * product afk doesn't build: four tiles on what afk has asked of the team,
 * the list of it, longest waiting first, then the Relationships card, the
 * Working agreement and the connections. afk records no team name, so the
 * page names the product's team.
 */
export default function UnmanagedOverview({ scope, product }: { scope: Extract<Scope, { kind: "product" }>; product: Product }) {
  const { data: read, failure: readFailure } = useOverview(scope);
  const { data, failure } = useDetail<AskedOfTeam>(askedUrl(product.id));
  const team = `${product.name}'s team`;
  return (
    <div className={OVERVIEW_COLUMN}>
      {data ? (
        <>
          <section aria-label="What afk has asked of them" className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            {read ? <NeedsYouTile scope={scope} needs={read.now.needsYou} /> : <Tile label="Needs you" value="…">{readFailure ? <ReadFailed inline className="text-xs" failure={readFailure} /> : "Counting."}</Tile>}
            <AskedTile data={data} />
            <HoldingTile data={data} />
            <DoneTile data={data} />
          </section>
          <AskedCard data={data} team={team} />
          <RelationshipsCard productId={product.id} productName={product.name} alone />
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2 [&>*]:min-w-0">
            <AgreementCard agreement={data.agreement} team={team} tracker={data.tracker?.toolName ?? null} />
            <ConnectionsCard connections={data.connections} scope={scope} />
          </div>
        </>
      ) : (
        <Loading failure={failure} />
      )}
    </div>
  );
}

/**
 * The header's line: who runs it, and where afk files, the tool named from the tracker connection.
 * "afk reads it" alone is the line for a product with no tracker, so until `/asked` answers the
 * part after "Run by another team" reads Loading…, and the shared line once that read fails (AFK-8506).
 */
export function RunBy({ productId }: { productId: string }) {
  const { data, failure } = useDetail<AskedOfTeam>(askedUrl(productId));
  const tool = data?.tracker?.toolName;
  return (
    <span className="text-xs text-muted-foreground max-lg:hidden">
      Run by another team ·{" "}
      {data === null ? (
        <Loading inline failure={failure} name="Their tracker" />
      ) : (
        <>afk reads it{tool ? `, and files in their ${tool}` : ""}</>
      )}
    </span>
  );
}

const askedUrl = (productId: string) => `/api/products/${encodeURIComponent(productId)}/asked`;

const days = (n: number) => `${n} ${n === 1 ? "day" : "days"}`;

function AskedTile({ data }: { data: AskedOfTeam }) {
  const n = data.asked.length;
  return (
    <Tile label="Asked of them" href="#asked" value={`${n} open`}>
      {n === 0
        ? "Nothing open in their tracker from afk."
        : data.noReply > 0
          ? `${data.noReply} with no reply since afk followed up`
          : "Each has had a reply, or isn't due a follow-up yet"}
    </Tile>
  );
}

function HoldingTile({ data }: { data: AskedOfTeam }) {
  const { count, products, hidden = 0 } = data.holdingUp;
  const names = products.map((p) => p.name).filter(Boolean);
  const unseen = hidden > 0 ? hiddenLine(hidden, ["todo", "todos"]) : null;
  const where = names.length === 0 ? (unseen ?? "") : `on ${names.join(", ")}${unseen ? `, and ${unseen}` : ""}`;
  return (
    <Tile label="Holding up" href="#asked" value={`${count} ${count === 1 ? "todo" : "todos"}`}>
      {count === 0 ? "No work elsewhere waits on them." : `${where}, waiting on what afk asked`}
    </Tile>
  );
}

function DoneTile({ data }: { data: AskedOfTeam }) {
  const { count, medianDays } = data.done;
  return (
    <Tile label="Done by them" value={`${count} this month`}>
      {medianDays === null ? "Nothing afk asked has been done this month." : `${days(medianDays)} from filing to done, at the median`}
    </Tile>
  );
}

/** What afk has asked of the team, longest waiting first: only afk's own filings. */
function AskedCard({ data, team }: { data: AskedOfTeam; team: string }) {
  const tracker = data.tracker;
  return (
    <Card
      id="asked"
      label={`Asked of ${team}`}
      action={
        <span className="flex items-center gap-3 text-xs text-muted-foreground">
          <span>longest waiting first</span>
          {tracker?.url && (
            <a href={tracker.url} target="_blank" rel="noreferrer" className="inline-flex min-h-11 items-center gap-1 text-primary hover:underline lg:min-h-6">
              Open in {tracker.toolName}
              <ArrowUpRight aria-hidden className="size-3" />
            </a>
          )}
        </span>
      }
    >
      {data.asked.length === 0 ? (
        <p className="text-sm text-muted-foreground">afk has nothing open in {tracker ? `their ${tracker.toolName}` : "their tracker"}.</p>
      ) : (
        <ul className="flex flex-col divide-y divide-border" aria-label={`Asked of ${team}`}>
          {data.asked.map((row) => (
            <AskedLine key={row.id} row={row} tool={tracker?.toolName ?? "their tracker"} />
          ))}
        </ul>
      )}
      <p className="text-xs text-muted-foreground">
        Only what afk filed is here. {team.charAt(0).toUpperCase() + team.slice(1)}&rsquo;s own work stays in {tracker ? `their ${tracker.toolName}` : "their tracker"}.
      </p>
    </Card>
  );
}

function AskedLine({ row, tool }: { row: AskedRow; tool: string }) {
  const where = row.restricted ? `${row.key} in ${tool}, restricted to those it names` : `${row.key} in ${tool}`;
  const waits = [
    ...row.neededBy.map((n) => `needed by ${n.ref} on ${n.productName}`),
    ...(row.hiddenNeeds ? [`needed by ${hiddenLine(row.hiddenNeeds, ["todo", "todos"])}`] : []),
  ];
  const filed = row.filedBy ? [`filed by ${row.filedBy.words}`] : [];
  const line = [where, ...waits, ...filed].join(" · ");
  return (
    <li className="flex flex-col gap-1 py-2 lg:flex-row lg:items-start lg:gap-3">
      <span className="flex shrink-0 items-center gap-1.5 pt-0.5 lg:w-24">
        <RefIcon kind={{ names: "todo", kind: null, hold: "issue", productId: "", restricted: row.restricted }} />
        <span className="font-mono text-xs text-muted-foreground">{row.ref}</span>
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <Link href={`/todos/${encodeURIComponent(row.ref)}`} className="inline-flex min-h-11 items-center text-sm font-medium wrap-anywhere hover:underline lg:min-h-0">
          {row.title}
        </Link>
        <span className="text-xs text-muted-foreground">
          {line}
          {row.silence && <span className="text-warning"> · {silenceWords(row.silence)}</span>}
        </span>
      </span>
      <span className="flex shrink-0 items-center gap-3 lg:ml-auto">
        {row.raw && <span className="rounded border border-border px-1.5 py-0.5 text-2xs text-muted-foreground">{stateWord(row.raw)}</span>}
        <span className="text-xs whitespace-nowrap text-muted-foreground">filed {relativeTime(row.filedAt)}</span>
      </span>
    </li>
  );
}

/** The Working agreement, as it stands: accepted when and by whom, where afk files and writes, the caps used, and a pause. */
function AgreementCard({ agreement: a, team, tracker }: { agreement: AgreementSummary | null; team: string; tracker: string | null }) {
  if (!a) {
    return (
      <Card label="Working agreement">
        <p className="text-sm text-muted-foreground">No Working agreement yet. The ops manager drafts one for you to accept, and afk files nothing until you have.</p>
      </Card>
    );
  }
  const accepted = a.acceptedAt ? `accepted ${format(new Date(a.acceptedAt), "d MMM")}${a.acceptedBy ? ` by ${a.acceptedBy}` : ""}` : "not accepted yet";
  const caps = [a.openCap !== null ? `${a.open} of ${a.openCap} open` : `${a.open} open`, a.weekCap !== null ? `${a.thisWeek} of ${a.weekCap} new this week` : `${a.thisWeek} new this week`];
  return (
    <Card
      label="Working agreement"
      action={
        <span className="flex items-center gap-3 text-xs text-muted-foreground">
          <span>{accepted}</span>
          <Link href={`/docs/${encodeURIComponent(a.docId)}`} className="inline-flex min-h-11 min-w-11 items-center justify-center text-primary hover:underline lg:min-h-0 lg:min-w-0">
            Open it
          </Link>
        </span>
      }
    >
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
        <dt className="text-muted-foreground">Files in</dt>
        <dd className="min-w-0 break-words">{a.filesIn ?? `${tracker ?? "Their tracker"}, though its terms don't read`}</dd>
        <dt className="text-muted-foreground">Writes in</dt>
        <dd className="min-w-0 break-words">{a.writesIn ?? "Nowhere its terms say"}</dd>
        <dt className="text-muted-foreground">Used</dt>
        <dd>{caps.join(" · ")}</dd>
      </dl>
      {a.pausedAt ? (
        <p className="text-sm text-warning">
          Paused by {team} on {format(new Date(a.pausedAt), "d MMM")}: afk files, comments and writes nothing there until they take the label {a.stopLabel ?? "afk-pause"} off.
        </p>
      ) : a.acceptedAt ? (
        <p className="text-xs text-muted-foreground">
          Filing as usual. {team.charAt(0).toUpperCase() + team.slice(1)} can pause afk by adding the label {a.stopLabel ?? "afk-pause"} to any of its issues.
        </p>
      ) : (
        <p className="text-xs text-warning">It waits for you to accept it in the Inbox, and afk files nothing until you have.</p>
      )}
    </Card>
  );
}

/**
 * How afk reaches the team (AFK-9810, `overview.html`): each use's tool and
 * where, whose key afk uses there and when it lapses, as Settings ›
 * Connections lists them, with a link to the product's Settings.
 */
function ConnectionsCard({ connections, scope }: { connections: ConnectionView[]; scope: Scope }) {
  return (
    <Card
      label="Connections"
      action={
        <span className="flex items-center gap-3 text-xs text-muted-foreground">
          <Link href={settingsHref(scope, "product", "connections")} className="inline-flex min-h-11 items-center text-primary hover:underline lg:min-h-0">
            Its Settings
          </Link>
        </span>
      }
    >
      {connections.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nothing used yet: Settings › Connections picks which of the client&rsquo;s connections serve the code, tracker and wiki.</p>
      ) : (
        <ul className="flex flex-col divide-y divide-border" aria-label="Connections">
          {connections.map((c) => (
            <li key={c.id} className="flex items-start gap-3 py-2">
              <span className="flex w-20 shrink-0 items-start gap-2">
                <KindIcon kind={c.kind} />
                <span className="text-sm">{KIND_LABEL[c.kind]}</span>
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="min-w-0 break-words text-sm">
                  {c.toolName} · <span className="font-mono">{c.kind === "code" || isGitHub(c.tool) ? c.place : (c.place.split("/")[1] ?? c.place)}</span>
                  {c.public && <span className="text-muted-foreground"> · public</span>}
                </span>
                <span className="min-w-0 break-words text-xs text-muted-foreground">
                  {isGitHub(c.tool) ? c.signIn : c.identityLine} · {lapseWords(c.lapsesAt, c.tool, c.identity.kind)}
                </span>
                {c.mirrors?.map((m) => {
                  const w = mirrorWords(m);
                  return (
                    <span key={m.name} className={`min-w-0 wrap-anywhere text-xs ${m.refused ? "text-destructive" : w.trouble ? "text-warning" : "text-muted-foreground"}`}>
                      {w.text}
                    </span>
                  );
                })}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
