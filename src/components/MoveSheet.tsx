"use client";

import { useState } from "react";
import Link from "next/link";
import { ChipIcon, INLINE_ICON } from "./RefChip";
import { format } from "date-fns/format";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { inboxHref } from "./InboxProvider";
import { ReleaseInstallButton, Subject, Verified } from "./ReleaseControl";
import { GateOverride } from "./PlaceControls";
import GateMark, { gateMarkWords, gateTone } from "./GateMark";
import { useDetail } from "@/lib/client-data";
import { aheadWords, localMoments, sinceWords } from "@/lib/moment-words";
import { refreshingWords, shownVersion } from "@/lib/release-progress";
import { isReading, isUnread, isWaiting, SAYS_READING, type ReleaseMoveSheet, type ReleaseSheetGate, type ReleasesWaiting } from "@/lib/domain/releases";
import { ReadFailed } from "./Loading";
import ReadingWords, { useReadAgainAt } from "./ReadingWords";
import { ScrollRegion } from "./ScrollRegion";

/* ---------------------------------------------------------------------------
 * A move opened on Releases (AFK-1660, the opened-move board of
 * AFK-1626's design c60946c0): a sheet over the grid holding the move's
 * gates as evidence lines, what waits on it, and what it carries. The gates
 * are its delivery's record where one was evaluated, else read now; a gate
 * that can be overridden carries Override for a Production approver
 * (`GateOverride`, AFK-1661's). Read from `readMove`, which never waits on a
 * slow reading: one still on its way is marked, and the nudge that lands it
 * asks again (AFK-4290).
 * ------------------------------------------------------------------------- */

/** Which move is open: a row's key and the move's index in it. */
export interface OpenMove {
  row: string;
  index: number;
}

/** Where a list runs past this many commits, the rest wait behind Show all. */
const COMMITS_SHOWN = 8;

export default function MoveSheet({ productId, open, onClose, onChanged }: { productId: string; open: OpenMove | null; onClose: () => void; onChanged: () => void }) {
  return (
    <Sheet open={!!open} onOpenChange={(next) => !next && onClose()}>
      <SheetContent side="right" className="w-full gap-0 overflow-y-auto p-0 sm:max-w-lg">
        {open && <MoveBody key={`${open.row}:${open.index}`} productId={productId} open={open} onChanged={onChanged} />}
      </SheetContent>
    </Sheet>
  );
}

function MoveBody({ productId, open, onChanged }: { productId: string; open: OpenMove; onChanged: () => void }) {
  const endpoint = `/api/products/${encodeURIComponent(productId)}/releases/move?row=${encodeURIComponent(open.row)}&index=${open.index}&${SAYS_READING}`;
  const { data: answer, missing, failure, refresh } = useDetail<ReleaseMoveSheet | ReleasesWaiting>(endpoint);
  const reading = !!answer && isReading(answer);
  const unread = answer && isUnread(answer) ? answer : null;
  const data = answer && !isWaiting(answer) ? answer : null;
  useReadAgainAt(unread?.retryAt, refresh);
  useReadAgainAt(answer && !isWaiting(answer) ? answer.gatesUnread?.retryAt : null, refresh);
  const changed = () => {
    refresh();
    onChanged();
  };
  if (!data) {
    return (
      <div className="px-5 py-4">
        {/* A title true in every state: Opening… only while it is (AFK-4652). */}
        <SheetTitle className="text-base font-medium">{missing || failure || unread ? "The move" : "Opening the move…"}</SheetTitle>
        {reading && <ReadingWords className="mt-2">This move&apos;s gates are still being read. They show here once they&apos;re in.</ReadingWords>}
        {unread && (
          <ReadingWords className="mt-2">
            This move&apos;s gates couldn&apos;t be read. afk reads them again at {aheadWords(unread.retryAt)}, and they show here once they&apos;re in.
          </ReadingWords>
        )}
        {missing && <p className="mt-2 text-sm text-muted-foreground">Nothing is ready to move there now.</p>}
        {failure && <ReadFailed failure={failure} name="This move" className="mt-2" />}
      </div>
    );
  }
  const met = data.gates.filter((g) => g.mark === "met").length;
  // No gate answers while the judgement is still on its way or couldn't be read, so neither none nor no gate is known.
  const unknown = data.gates.length === 0 && (!!data.gatesUnread || (!!data.refreshing && !data.refreshing.readAt));
  const short = shownVersion(data.version, /^[0-9a-f]{7,40}$/.test(data.version));
  return (
    <>
      <div className="border-b border-border px-5 py-4 pr-12">
        <SheetTitle className="text-base font-medium">
          {data.name} {short} to {data.to}
        </SheetTitle>
      </div>
      <div className="flex flex-col gap-5 px-5 py-4">
        {data.line && <p className="text-sm text-muted-foreground">{localMoments(data.line)}</p>}

        <section aria-label={`Gates for ${data.to}`} className="flex flex-col gap-2">
          <h3 className="flex items-baseline gap-2 text-2xs font-medium tracking-wide text-muted-foreground uppercase">
            Gates for {data.to}
            {!unknown && <span className="font-normal normal-case">{data.gates.length ? `${met} of ${data.gates.length} met` : "none"}</span>}
          </h3>
          {data.recordedAt && <p className="-mt-1 text-2xs text-muted-foreground">As the delivery recorded them, {format(new Date(data.recordedAt), "EEE d MMM HH:mm")}</p>}
          {data.gates.length > 0 ? (
            <ul className="overflow-hidden rounded-lg border border-border">
              {data.gates.map((g, i) => (
                <SheetGateLine key={g.key} productId={productId} deliveryId={data.deliveryId} gate={g} first={i === 0} onChanged={changed} />
              ))}
            </ul>
          ) : unknown ? null : (
            <p className="text-sm text-muted-foreground">The step lists no gate.</p>
          )}
          {data.gatesUnread ? (
            <ReadingWords className="text-2xs">
              The gates for {data.to} couldn&apos;t be read. afk reads them again at {aheadWords(data.gatesUnread.retryAt)}, and they show here once they&apos;re in.
            </ReadingWords>
          ) : (
            data.refreshing && <p className="text-2xs text-muted-foreground">{refreshingWords(data.refreshing)}</p>
          )}
        </section>

        {data.rollbacks.length > 0 && <Rollbacks data={data} />}

        <section aria-label="What it blocks" className="flex flex-col gap-2">
          <h3 className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">What it blocks</h3>
          {data.waiting.length || data.links.length ? (
            <ul className="overflow-hidden rounded-lg border border-border">
              {data.waiting.map((w, i) => (
                <li key={w.todoId} className={`flex flex-col gap-0.5 px-3 py-2.5 text-sm ${i > 0 ? "border-t border-border" : ""}`}>
                  <span>
                    <Link href={`/todos/${w.ref}`} className="whitespace-nowrap font-mono text-xs text-primary hover:underline">
                      <ChipIcon refId={w.ref} className={INLINE_ICON} />
                      {w.ref}
                    </Link>{" "}
                    {w.title}
                  </span>
                  <span className="text-2xs text-muted-foreground">
                    {w.how === "parked" ? "The Do is parked on " : "Waits on "}
                    {w.words}
                  </span>
                </li>
              ))}
              {data.links.map((l, i) => (
                <li key={`link-${i}`} className={`flex flex-col gap-0.5 px-3 py-2.5 text-sm ${i + data.waiting.length > 0 ? "border-t border-border" : ""}`}>
                  <span>{l.name}</span>
                  <span className="text-2xs text-muted-foreground [overflow-wrap:anywhere]">{l.words}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">This move blocks nothing.</p>
          )}
        </section>

        <Carries data={data} />
      </div>
    </>
  );
}

function SheetGateLine({
  productId,
  deliveryId,
  gate,
  first,
  onChanged,
}: {
  productId: string;
  deliveryId: string | null;
  gate: ReleaseSheetGate;
  first: boolean;
  onChanged: () => void;
}) {
  const tone = gateTone(gate.mark);
  const [more, setMore] = useState(false);
  return (
    <li className={`flex items-start gap-2.5 px-3 py-2.5 ${first ? "" : "border-t border-border"}`}>
      <GateMark mark={gate.mark} className={`mt-0.5 size-3.5 shrink-0 ${tone}`} label={gateMarkWords(gate.mark)} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <p className="text-sm">
          {gate.card || gate.href ? (
            <Link href={gate.card ? inboxHref(gate.card) : gate.href!} className={`hover:underline ${tone}`}>
              {localMoments(gate.label)}
            </Link>
          ) : (
            localMoments(gate.label)
          )}
        </p>
        {gate.reading !== gate.label && <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{localMoments(gate.reading)}</p>}
        {gate.override && (
          <p className="text-2xs text-warning">
            Overridden by {gate.override.by}: {gate.override.reason}
          </p>
        )}
        {gate.lines.length > 0 && (
          <>
            <button type="button" className="w-fit text-2xs text-muted-foreground hover:text-foreground" onClick={() => setMore((v) => !v)} aria-expanded={more}>
              {more ? "less" : `${gate.lines.length} more`}
            </button>
            {more && (
              <ScrollRegion as="pre" label={localMoments(gate.label)} className="max-h-48 overflow-y-auto font-mono text-2xs whitespace-pre-wrap text-muted-foreground">
                {localMoments(gate.lines.join("\n"))}
              </ScrollRegion>
            )}
          </>
        )}
        {gate.install && (
          <div className="mt-1">
            <ReleaseInstallButton />
          </div>
        )}
        {gate.overridable && deliveryId && <GateOverride productId={productId} deliveryId={deliveryId} gate={gate} onChanged={onChanged} />}
      </div>
    </li>
  );
}

/** The place's recent rollbacks (AFK-5511), until Deployments' History lists every move. */
function Rollbacks({ data }: { data: ReleaseMoveSheet }) {
  return (
    <section aria-label={`Rollbacks of ${data.to}`} className="flex flex-col gap-2">
      <h3 className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">Rollbacks of {data.to}</h3>
      <ul className="overflow-hidden rounded-lg border border-border">
        {data.rollbacks.map((r, i) => (
          <li key={r.deliveryId} className={`flex flex-col gap-0.5 px-3 py-2.5 text-sm ${i > 0 ? "border-t border-border" : ""}`}>
            <span>
              Back to <span className="font-mono text-xs">{r.version.slice(0, 7)}</span>
              {r.from && (
                <>
                  {" "}
                  from <span className="font-mono text-xs">{r.from.slice(0, 7)}</span>
                </>
              )}{" "}
              by {r.by}: {r.state}
            </span>
            <span className="text-2xs text-muted-foreground">{format(new Date(r.at), "EEE d MMM HH:mm")}</span>
            {r.why && <span className="text-2xs text-muted-foreground [overflow-wrap:anywhere]">{localMoments(r.why)}</span>}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Carries({ data }: { data: ReleaseMoveSheet }) {
  const [all, setAll] = useState(false);
  const c = data.carries;
  const n = c?.commits.length ?? 0;
  const shown = c ? (all ? c.commits : c.commits.slice(0, COMMITS_SHOWN)) : [];
  return (
    <section aria-label="What it contains" className="flex flex-col gap-2">
      <h3 className="flex items-baseline justify-between gap-2 text-2xs font-medium tracking-wide text-muted-foreground uppercase">
        <span>
          What it contains
          {c && <span className="ml-2 font-normal normal-case">{`${n} commit${n === 1 ? "" : "s"}`}</span>}
        </span>
        {n > COMMITS_SHOWN && (
          <button type="button" className="text-xs font-normal text-primary normal-case hover:underline" onClick={() => setAll((v) => !v)}>
            {all ? "Show fewer" : `Show all ${n}`}
          </button>
        )}
      </h3>
      {!c ? (
        <p className="text-sm text-muted-foreground">{data.carriesWhy}</p>
      ) : (
        <>
          <ul className="overflow-hidden rounded-lg border border-border">
            {shown.map((commit, i) => (
              <li key={commit.sha} className={`flex items-baseline gap-3 px-3 py-2 text-xs ${i > 0 ? "border-t border-border" : ""}`}>
                <span className="shrink-0 font-mono text-2xs text-muted-foreground">{commit.sha.slice(0, 7)}</span>
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="[overflow-wrap:anywhere]">{commit.subject ? <Subject subject={commit.subject} todo={commit.todo} /> : null}</span>
                  <Verified commit={commit} rangeMet={c.range.met} />
                </span>
                {commit.at && <span className="shrink-0 text-2xs text-muted-foreground">{sinceWords(commit.at)}</span>}
              </li>
            ))}
          </ul>
          <p className="text-2xs text-muted-foreground">{c.line}</p>
        </>
      )}
    </section>
  );
}
