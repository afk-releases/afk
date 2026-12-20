"use client";

import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { isReading, isUnread, isWaiting, SAYS_READING, type ReleaseGroup, type ReleasePlace, type ReleaseRow, type ReleasesPayload, type ReleasesWaiting } from "@/lib/domain/releases";
import { rowProgress } from "@/lib/release-progress";
import { useDetail } from "@/lib/client-data";
import { pageHref, type Scope } from "@/lib/scope";
import { inboxHref } from "./InboxProvider";
import Loading from "./Loading";
import ReadingWords, { useReadAgainAt } from "./ReadingWords";
import { aheadWords } from "@/lib/moment-words";
import { PRODUCTION_APPROVERS } from "@/lib/waiting-on";
import { Card } from "./OverviewCard";

/* ---------------------------------------------------------------------------
 * Overview's Releases card (AFK-1661, drawn on AFK-1626's design c60946c0,
 * board `overview`), in place of the Environments card: one line per thing
 * the product releases, read from the Releases page's own read
 * (`releases-read.ts`), with how far it has got, what is on its way, and
 * peach where a gate waits on you. A group shows what moves, else its first
 * row, and two or more quiet rows past that fold into one line. Overview never acts, so it has no buttons. A row's name opens
 * Releases at the version on its way, else the one furthest on (AFK-5513), and Open Releases goes to the page.
 * ------------------------------------------------------------------------- */

/** Quiet rows past what a group shows one by one fold into a line from this many. */
const FOLD_AT = 2;

type Line =
  | { kind: "row"; row: ReleaseRow; places: ReleasePlace[] }
  | { kind: "folded"; rows: ReleaseRow[] };

/** The lines a payload makes: each row, the quiet ones of a group folded where there are enough of them. */
export function releaseLines(groups: ReleaseGroup[]): Line[] {
  return groups.flatMap((g): Line[] => {
    // A group shows what moves or waits on you, else its first row, so it never reads as only "N more".
    const loud = g.rows.filter((r) => r.waitsOnYou || r.onTheWay);
    const shown = loud.length ? loud : g.rows.slice(0, 1);
    const rest = g.rows.filter((r) => !shown.includes(r));
    const rows = (rs: ReleaseRow[]) => rs.map((row): Line => ({ kind: "row", row, places: g.places }));
    return rest.length >= FOLD_AT ? [...rows(shown), { kind: "folded", rows: rest }] : rows(g.rows);
  });
}

/** Where a row has got: its furthest place holding a version, and what is on its way to where, each named as the row names it. */
export function rowWords(row: ReleaseRow): string {
  const { place, version, next } = rowProgress(row);
  const where = version === null ? (row.cells[0]?.empty ?? "nothing here yet") : `${place ?? "here"} at ${version}`;
  return [where, next && `${next.shown} on its way to ${next.to}`].filter(Boolean).join(" · ");
}

export default function ReleasesCard({ scope, productId }: { scope: Scope; productId: string }) {
  const { data: answer, failure, refresh } = useDetail<ReleasesPayload | ReleasesWaiting>(`/api/products/${encodeURIComponent(productId)}/releases?${SAYS_READING}`);
  const data = answer && !isWaiting(answer) ? answer : null;
  useReadAgainAt(answer && isUnread(answer) ? answer.retryAt : null, refresh);
  const lines = data ? releaseLines(data.groups) : [];
  return (
    <Card
      id="releases"
      label="Releases"
      action={
        <Link href={pageHref("releases", scope)} className="-my-3 flex min-h-11 items-center gap-0.5 text-xs text-primary hover:underline lg:my-0 lg:min-h-0">
          Open Releases <ChevronRight className="size-3.5" aria-hidden="true" />
        </Link>
      }
    >
      {answer && isReading(answer) ? (
        <ReadingWords>Releases is still being read. It shows here once it&apos;s in.</ReadingWords>
      ) : answer && isUnread(answer) ? (
        <ReadingWords>Releases couldn&apos;t be read. afk reads it again at {aheadWords(answer.retryAt)}, and it shows here once it&apos;s in.</ReadingWords>
      ) : !data ? (
        <Loading inline className="text-xs" failure={failure} name="Releases" />
      ) : (
        <>
          {data.environmentError && (
            <p className="text-sm text-warning">
              <code className="font-mono text-xs">.afk/environment.yaml</code> in {data.environmentError.repo} can&apos;t be read: {data.environmentError.error}
            </p>
          )}
          <ul className="flex flex-col">
            {lines.map((l, i) => (
              <li
                key={l.kind === "row" ? l.row.key : `folded-${i}`}
                className="group grid grid-cols-[12px_minmax(0,11rem)_minmax(0,1fr)_auto] items-baseline gap-x-2.5 border-t border-border py-2 text-sm first:border-t-0 first:pt-0"
              >
                {l.kind === "row" ? <RowLine row={l.row} places={l.places} releases={pageHref("releases", scope)} /> : <FoldedLine rows={l.rows} />}
              </li>
            ))}
          </ul>
        </>
      )}
    </Card>
  );
}

function Dot({ tone }: { tone: string }) {
  return (
    <span className="flex size-3 items-center justify-center self-center" aria-hidden="true">
      <span className={`size-2 rounded-full ${tone}`} />
    </span>
  );
}

/**
 * The version a row's line opens on Releases: the one on its way, as the
 * commit it runs where that is another repo's (`runs`, AFK-12799), else the
 * furthest a place holds, where either is a commit.
 */
export function lineVersion(row: ReleaseRow): string | null {
  const move = row.moves.find((m) => m.version && m.commit && !m.unasked);
  if (move) return move.runs ?? move.version;
  const held = [...row.cells].reverse().find((c) => c.version && c.commit);
  return held?.version ?? null;
}

function RowLine({ row, places, releases }: { row: ReleaseRow; places: ReleasePlace[]; releases: string }) {
  const version = lineVersion(row);
  const tone = row.waitsOnYou ? "bg-warning" : row.onTheWay ? "bg-info" : row.cells.some((c) => c.version) ? "bg-success" : "border-[1.5px] border-border";
  // Where nothing moves, the health of the furthest place that holds a version and reads one.
  let health: ReleasePlace["health"] = null;
  for (let i = 0; i < places.length; i++) if (row.cells[i]?.version && places[i].health) health = places[i].health;
  return (
    <>
      <Dot tone={tone} />
      {/* Below lg its box holds 44pt as the approval link's does, claiming the row's padding (AFK-6858). */}
      <Link
        href={version ? `${releases}?v=${version}` : releases}
        className="-my-2 flex min-h-11 min-w-0 items-center font-medium group-first:mt-0 hover:underline lg:my-0 lg:min-h-0"
      >
        <span className="truncate">{row.name}</span>
      </Link>
      <span className="truncate text-xs text-muted-foreground">{rowWords(row)}</span>
      <RowState row={row} health={health} />
    </>
  );
}

/** Below lg a link here holds 44pt on the row's baseline, claiming the row's own padding: none above the first row (AFK-2354). */
const STATE_LINK = "-my-2 inline-flex min-h-11 items-center text-2xs group-first:mt-0 hover:underline lg:my-0 lg:min-h-0";

/**
 * What a row waits on, or how its furthest place stands: a stored Delivery
 * waits on your approval only where the route's cut left it yours, and on
 * the Production approvers, in the on-its-way colour, to anyone else
 * (AFK-14586).
 */
function RowState({ row, health }: { row: ReleaseRow; health: ReleasePlace["health"] }) {
  const gates = row.moves.flatMap((m) => m.gates);
  if (row.waitsOnYou) {
    const card = gates.find((g) => g.mark === "you" && g.card)?.card;
    if (!card) return <span className="text-2xs text-warning">waits on you</span>;
    return (
      <Link href={inboxHref(card)} className={`${STATE_LINK} text-warning`}>
        waits on your approval
      </Link>
    );
  }
  const theirs = gates.find((g) => g.approval === "stored" && g.card)?.card;
  if (theirs) {
    return (
      <Link href={inboxHref(theirs)} className={`${STATE_LINK} text-info`}>
        waits on {PRODUCTION_APPROVERS.group}
      </Link>
    );
  }
  if (row.onTheWay) return <span className="text-2xs text-info">on its way</span>;
  return <span className={`text-2xs ${health === "down" ? "text-warning" : "text-muted-foreground"}`}>{health === "healthy" ? "Healthy" : health === "down" ? "Down" : "nothing waiting"}</span>;
}

function FoldedLine({ rows }: { rows: ReleaseRow[] }) {
  const names = rows.map((r) => r.name);
  return (
    <>
      <Dot tone="bg-success" />
      <span className="truncate font-medium">{rows.length} more</span>
      <span className="truncate text-xs text-muted-foreground">{`${names.slice(0, -1).join(", ")} and ${names.at(-1)}`}</span>
      <span className="text-2xs text-muted-foreground">nothing waiting</span>
    </>
  );
}
