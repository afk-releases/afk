"use client";

import { useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { format } from "date-fns/format";
import { ArrowRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useDetail } from "@/lib/client-data";
import { type ArchitectPayload, type LaneVerdict, type PairReading } from "@/lib/domain/sessions";
import { RELATIONSHIP_KIND_LABEL, type RelationshipView } from "@/lib/domain/relationships";
import type { LaneResult } from "@/lib/architect-lane";
import { C4_VIEWS, driftCount, type C4View } from "@/lib/architecture";
import { pinWords } from "@/lib/contract-words";
import Loading, { ReadFailed } from "./Loading";
import { Card } from "./OverviewCard";
import { ArchitectureDrawing, TextFold } from "./ArchitectureViews";
import Markdown from "./Markdown";
import { AmendmentAnswers } from "./AmendmentAnswer";
import { useWrite } from "./useWrite";
import { readAfter, usePressFailure } from "./usePressFailure";
import PressRefusal from "./PressRefusal";

/**
 * The architect's page beside its sessions (AFK-2427, boards 1 and 2 of
 * AFK-2399's design): what of its waits on you, and the architecture as you
 * accepted it, one view at a time, with the weekly check's interval and
 * Check now. Before a baseline is accepted, its first drawing in its place,
 * reviewed at full size while it waits (AFK-3549).
 */

function useArchitect(productId: string) {
  return useDetail<ArchitectPayload>(`/api/products/${encodeURIComponent(productId)}/architect`);
}

const inboxOf = (slug: string) => `/p/${encodeURIComponent(slug)}/inbox`;

/** `?view=` as a C4 view, or null where it names none. */
function viewParam(v: string | null | undefined): C4View | null {
  return (C4_VIEWS as readonly string[]).includes(v ?? "") ? (v as C4View) : null;
}

/** The view a tile in the Inbox opened the page at (AFK-3547), from `?view=`. */
function useOpenedView(): C4View | undefined {
  return viewParam(useSearchParams()?.get("view")) ?? undefined;
}

/** The Deployment place the page opened at, from `?place=` (AFK-14990). */
function useOpenedPlace(): string | null {
  return useSearchParams()?.get("place") || null;
}

/** Keeps the place chosen in the address as `?place=`, so a link opens it, and drops it for All places. */
function keepPlace(place: string | null) {
  const url = new URL(window.location.href);
  if (place) url.searchParams.set("place", place);
  else url.searchParams.delete("place");
  window.history.replaceState(window.history.state, "", url);
}

/** The accepted Architecture, where there is one. */
const acceptedDoc = (data: ArchitectPayload | null) => (data?.doc?.acceptedAt ? data.doc : null);

/** Its first drawing while it waits for your answer: none once an Architecture is accepted or the drawing answered. */
function waitingFirst(data: ArchitectPayload | null) {
  if (!data || acceptedDoc(data)) return null;
  return data.baseline && !data.baseline.answered ? data.baseline : null;
}

/**
 * The Architect page given its first drawing's answer bar while it waits for
 * an answer (AFK-3549), for the page to keep at the window's foot, below the
 * box it scrolls in (AFK-14987).
 */
export function WhileFirstDrawingWaits({
  productId,
  productName,
  children,
}: {
  productId: string;
  productName: string;
  children: (foot?: React.ReactNode) => React.ReactNode;
}) {
  const { data } = useArchitect(productId);
  return children(waitingFirst(data) ? <FirstDrawingBar productId={productId} productName={productName} /> : undefined);
}

/** "07:59", or "28 Oct, 07:59" where it wasn't today. */
function drawnAt(at: string): string {
  const d = new Date(at);
  return d.toDateString() === new Date().toDateString() ? format(d, "HH:mm") : format(d, "d MMM, HH:mm");
}

/** "afk ebf1f0d and afk-deploy c692c0f": each repo's main when the drawing was filed. */
function mainWas(read: { repo: string; commit: string }[]): React.ReactNode {
  return read.map((r, i) => (
    <span key={r.repo}>
      {i > 0 && (i === read.length - 1 ? " and " : ", ")}
      {r.repo} <code className="font-mono">{r.commit}</code>
    </span>
  ));
}

/** "two repos": a small count in words, as the review's sentence reads it. */
const WORDS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
const repos = (n: number) => `${WORDS[n] ?? n} repo${n === 1 ? "" : "s"}`;

/**
 * What sits beneath its first drawing, waiting on you (AFK-3549, boards 2 and
 * 5 of AFK-3531's design; AFK-14987, board *desk-first-drawing*): what the
 * architect read, what it found, every part with what shows it exists, and
 * the text line by line. The drawing is the page's, above it, and Accept,
 * Change it… and Decline… are `FirstDrawingBar`, at the foot of the window.
 */
function FirstDrawingBeneath({ first, productName, parts }: { first: NonNullable<ArchitectPayload["baseline"]>; productName: string; parts: React.ReactNode }) {
  return (
    <Card label="First drawing">
      <p className="text-sm">
        The architect read {productName}&apos;s {repos(first.repos)} and drew {productName} as it stands. Drawn at {drawnAt(first.at)}
        {first.read.length > 0 && <>, when main was {mainWas(first.read)}</>}.<span className="max-lg:hidden"> Choose a part to see what shows it exists.</span>
      </p>
      {first.why.trim() && (
        <div className="mt-3 flex flex-col gap-1 border-t border-border pt-3">
          <h3 className="text-2xs uppercase tracking-wide text-muted-foreground">What it found</h3>
          <div className="text-sm">
            <Markdown>{first.why}</Markdown>
          </div>
        </div>
      )}
      <div className="mt-3 border-t border-border pt-3">{parts}</div>
      <div className="mt-3 border-t border-border pt-2">
        <TextFold>
          <pre className="overflow-x-auto rounded-md border border-border bg-background px-3 py-2 font-mono text-xs whitespace-pre-wrap break-words">{first.content}</pre>
        </TextFold>
      </div>
    </Card>
  );
}

/**
 * Accept, Change it… and Decline… for a waiting first drawing, at the foot
 * of the window wherever the page is scrolled (AFK-3549): beneath the box the
 * page scrolls in, so the drawing's frame ends above it (AFK-14987). Each answers its Inbox item through its route
 * and gate, as the item's own pane would (AFK-3547).
 */
export function FirstDrawingBar({ productId, productName }: { productId: string; productName: string }) {
  const { data, refresh } = useArchitect(productId);
  const first = data && !data.doc?.acceptedAt ? data.baseline : null;
  if (!first || first.answered) return null;
  return (
    <div
      role="region"
      aria-label="Answer the first drawing"
      className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-t border-border bg-background px-4 py-3 lg:px-6"
    >
      <div className="max-sm:w-full">
        <AmendmentAnswers
          productId={productId}
          productName={productName}
          amendmentId={first.item.slice("amendment:".length)}
          document="architect"
          firstDraft
          onActed={refresh}
        />
      </div>
      <p className="text-xs text-muted-foreground max-sm:hidden">
        Accept makes this {productName}&apos;s Architecture, signed by you. The architect holds {productName}&apos;s repos to it from then on.
      </p>
    </div>
  );
}

/**
 * In the page header (AFK-14987, board *desk-containers*): the changes the
 * architect has waiting for you, linking to the Inbox, or, while its first
 * drawing waits, *First drawing · waiting for you*. Below `lg` the page
 * shows it as a strip above the views (`strip`).
 */
export function ArchitectWaiting({ productId, productSlug, strip = false }: { productId: string; productSlug: string; strip?: boolean }) {
  const { data } = useArchitect(productId);
  if (waitingFirst(data)) return <FirstDrawingWaits strip={strip} />;
  const n = acceptedDoc(data) ? data!.changes.length : 0;
  return n > 0 ? <ChangesWait n={n} href={inboxOf(productSlug)} strip={strip} /> : null;
}

/** *First drawing · waiting for you*, in the header or, below `lg`, as a strip. */
function FirstDrawingWaits({ strip }: { strip: boolean }) {
  return strip ? (
    <p className="flex min-h-11 items-center rounded-md bg-warning-soft px-3 text-sm text-warning lg:hidden">First drawing · waiting for you</p>
  ) : (
    <span className="rounded-md bg-warning-soft px-2 py-0.5 text-xs whitespace-nowrap text-warning max-lg:hidden">First drawing · waiting for you</span>
  );
}

/** *N changes wait for you*, linking to the Inbox, in the header or, below `lg`, as a strip 44pt tall. */
function ChangesWait({ n, href, strip }: { n: number; href: string; strip: boolean }) {
  return (
    <Link
      href={href}
      className={
        strip
          ? "flex min-h-11 items-center gap-2 rounded-md border border-warning/40 bg-warning-soft px-3 text-sm text-warning lg:hidden"
          : "inline-flex items-center gap-1.5 text-sm whitespace-nowrap text-warning hover:underline max-lg:hidden"
      }
    >
      <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
      {n === 1 ? "1 change waits for you" : `${n} changes wait for you`}
      <ArrowRight className="size-3" aria-hidden />
    </Link>
  );
}

/** The page's reading column, beneath its drawing. */
function Beneath({ children }: { children: React.ReactNode }) {
  return <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-4 pt-5 lg:px-6">{children}</div>;
}

/**
 * The top of the Architect page (AFK-14987, boards *desk-containers*,
 * *desk-whole*, *desk-first-drawing* and *phone-containers*): the accepted
 * views, or its first drawing while it waits for you, drawn at the main
 * area's width, then beneath them at reading width the role's line and what
 * goes with the drawing, led on a phone by the accepted views' parts
 * (AFK-14989). With nothing to draw, the role's line alone.
 */
export function ArchitectPageDrawing({
  productId,
  productSlug,
  productName,
  intro,
  onOpenDoc,
}: {
  productId: string;
  productSlug: string;
  productName: string;
  /** The role's line on what it does. */
  intro: string;
  onOpenDoc: (id: string) => void;
}) {
  const { data } = useArchitect(productId);
  const view = useOpenedView();
  const place = useOpenedPlace();
  const line = <p className="text-xs text-muted-foreground">{intro}</p>;
  const accepted = acceptedDoc(data);
  const first = waitingFirst(data);
  const drawing = accepted ? (
    <ArchitectureDrawing
      page
      content={accepted.content}
      productName={productName}
      view={view}
      place={place}
      onPlace={keepPlace}
      beneath={(parts) => (
        <Beneath>
          {/* A phone's parts follow the drawing as rows; a desk's are in the Parts panel (AFK-14989). */}
          <div className="lg:hidden">{parts}</div>
          {line}
          <ArchitectureLines productId={productId} onOpenDoc={onOpenDoc} />
        </Beneath>
      )}
    />
  ) : first ? (
    <ArchitectureDrawing
      page
      review
      content={first.content}
      productName={productName}
      view={view}
      place={place}
      onPlace={keepPlace}
      beneath={(parts) => (
        <Beneath>
          {line}
          <FirstDrawingBeneath first={first} productName={productName} parts={parts} />
        </Beneath>
      )}
    />
  ) : null;
  if (!drawing) return <Beneath>{line}</Beneath>;
  return (
    <>
      <div className="px-4 pt-4 lg:hidden">
        <ArchitectWaiting productId={productId} productSlug={productSlug} strip />
      </div>
      {drawing}
    </>
  );
}

/**
 * Above Sessions while nothing is accepted and no first drawing waits: the
 * architect drawing it, or the drawing you answered. The page's own read
 * stands for all its cards until it answers (AFK-9051).
 */
export function ArchitectNotice({ productId, productSlug, productName }: { productId: string; productSlug: string; productName: string }) {
  const { data, failure } = useArchitect(productId);
  const view = useOpenedView();
  // Which of the page's cards it draws turns on the read, so none has a head
  // before it answers: this one line stands for them all (AFK-9051).
  if (!data) return <Loading failure={failure} name="The architecture" />;
  if (data.doc?.acceptedAt) return null;
  // Its first drawing is an Inbox item on its trust todo (AFK-3547), read from the store; while it waits, the page draws it above.
  const first = data.baseline;
  if (first && !first.answered) return null;
  return (
    <Card label="First drawing">
      <p className="text-sm">
        {first
          ? `You answered the first drawing. ${data.live ? "The architect is redrawing it from what you said." : "It waits for a person before it draws again."}`
          : data.live
            ? `The architect is reading ${productName}'s repos and documents to draw it as it stands. The drawing will go to your Inbox.`
            : `The architect draws ${productName} as it stands when it is switched on. Nothing is waiting for you yet.`}
      </p>
      {first && (
        <div className="mt-3">
          <ArchitectureDrawing content={first.content} productName={productName} view={view} />
        </div>
      )}
      {first && (
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <Link
            href={`${inboxOf(productSlug)}?item=${encodeURIComponent(first.item)}`}
            className="inline-flex min-h-11 items-center gap-1 text-sm text-primary hover:underline lg:min-h-9"
          >
            Open {first.ref} in the Inbox <ArrowRight className="size-3" aria-hidden />
          </Link>
          <span className="text-xs text-muted-foreground">drawn {format(new Date(first.at), "HH:mm")}</span>
        </div>
      )}
      <p className="mt-2 text-xs text-muted-foreground">Until you accept it, the architect holds nothing up and asks no one.</p>
    </Card>
  );
}

/** "09:05" today, or "21 Oct": when the check last read the repos. */
function checkedWhen(at: string): string {
  const d = new Date(at);
  return Date.now() - d.getTime() < 86_400_000 ? format(d, "HH:mm") : format(d, "d MMM");
}

/**
 * Beneath the accepted views, at reading width (AFK-14987, board
 * *desk-whole*): when you accepted them, with History and the document; the
 * check's line, whose count of drift opens what drifted; the lane readings;
 * the check's interval and Check now.
 */
function ArchitectureLines({ productId, onOpenDoc }: { productId: string; onOpenDoc: (id: string) => void }) {
  const { data, refresh } = useArchitect(productId);
  const [drifted, setDrifted] = useState(false);
  const doc = acceptedDoc(data);
  if (!data || !doc) return null;
  const drift = data.drift && driftCount(data.drift) > 0 ? data.drift : null;
  return (
    <div className="flex flex-col gap-3 text-sm">
      <p className="flex flex-wrap items-center gap-x-1.5 text-muted-foreground">
        <span>Accepted {format(new Date(doc.acceptedAt!), "d MMM")}</span>
        <span aria-hidden>·</span>
        {/* A signed document's every version is one you accepted (AFK-1974): its History, on the Docs page. */}
        <Link href={`/docs/${encodeURIComponent(doc.id)}?history=all`} className={LINE_PRESS}>
          History
        </Link>
        <span aria-hidden>·</span>
        <button type="button" onClick={() => onOpenDoc(doc.id)} className={LINE_PRESS}>
          Open the document
        </button>
      </p>
      <CheckedLine checkedAt={data.checkedAt} drift={drift} open={drifted} onToggle={() => setDrifted(!drifted)} />
      {drift && drifted && <DriftLines drift={drift} />}
      <LaneLines lane={data.lane} pairs={data.pairs} />
      <CheckInterval productId={productId} days={data.checkIntervalDays} refresh={refresh} />
    </div>
  );
}

/** A press set in a line of words: 44pt tall below `lg`. */
const LINE_PRESS = "inline-flex min-h-11 items-center text-primary hover:underline lg:min-h-0";

/** *Checked 16:32 · 17 drifted*, the count opening what drifted, or *nothing drifted*, or *Not checked yet*. */
function CheckedLine({ checkedAt, drift, open, onToggle }: { checkedAt: string | null; drift: ArchitectPayload["drift"]; open: boolean; onToggle: () => void }) {
  if (!checkedAt) return <p className="text-muted-foreground">Not checked yet</p>;
  return (
    <p className="flex flex-wrap items-center gap-x-1.5 text-muted-foreground">
      <span>Checked {checkedWhen(checkedAt)}</span>
      <span aria-hidden>·</span>
      {drift ? (
        <button type="button" aria-expanded={open} onClick={onToggle} className={LINE_PRESS}>
          {driftCount(drift)} drifted
        </button>
      ) : (
        <span>nothing drifted</span>
      )}
    </p>
  );
}

/** *Checks the views against the repos every N days*, with Save, and Check now with what it found. */
function CheckInterval({ productId, days: saved, refresh }: { productId: string; days: number; refresh: () => unknown }) {
  const pid = encodeURIComponent(productId);
  const setInterval = useWrite("PATCH", `/api/products/${pid}/architect`, productId);
  const checkNow = useWrite("POST", `/api/products/${pid}/architect`, productId);
  const [days, setDays] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  // Save's or Check now's failure, under the weekly check's row (AFK-11246).
  const { failure, saying } = usePressFailure();

  async function saveDays() {
    if (!setInterval || days === null) return;
    const n = Number(days);
    setSaving(true);
    try {
      // Saving… stands until the card has read the interval back (AFK-11246).
      const res = await saying("Could not set the weekly check's interval", readAfter(setInterval({ body: { checkIntervalDays: n } }), refresh));
      if (res.ok) setDays(null);
    } finally {
      setSaving(false);
    }
  }
  async function runCheck() {
    if (!checkNow) return;
    setBusy(true);
    setSaid(null);
    const res = await saying("Could not run the check", checkNow<{ drift: { gone: string[]; undrawn: string[]; relationships?: string[]; unrecorded?: string[]; unmarked?: true }; told: boolean; why?: string; lanes?: LaneResult[] }>());
    if (res.ok) {
      const n = driftCount(res.data.drift);
      const drifted = n === 0 ? "Nothing drifted." : `${n} drifted. ${res.data.told ? "The architect drafts an amendment." : `Not sent to the architect: ${res.data.why ?? "no reason given"}.`}`;
      // What the lane read by hand found (AFK-2434).
      const lanes = (res.data.lanes ?? []).flatMap((l) => (l.ran && l.verdict.lane.pressed ? [l.verdict] : []));
      const lane = lanes.map((v) => (v.relief ? ` The ${v.lane.repo} lane is full with no clean boundary to split along, so the cheaper relief comes first.` : ` The ${v.lane.repo} lane is full, and the architect weighs a split.`)).join("");
      setSaid(drifted + lane);
      // Checking… stands likewise until the card has read the check back.
      await refresh();
    }
    setBusy(false);
  }

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor="architect-check-days" className="text-muted-foreground">
          Checks the views against the repos every
        </label>
        <input
          id="architect-check-days"
          type="number"
          min={1}
          max={365}
          disabled={!setInterval}
          value={days ?? String(saved)}
          onChange={(e) => setDays(e.target.value)}
          className="h-11 w-16 rounded-md border border-border bg-background px-2 text-sm lg:h-8"
        />
        <span className="text-muted-foreground">days</span>
        {days !== null && setInterval && (
          <Button size="sm" variant="outline" disabled={saving} focusableWhenDisabled onClick={() => void saveDays()}>
            {saving ? "Saving…" : "Save"}
          </Button>
        )}
        {checkNow && (
          <Button size="sm" variant="outline" className="ml-auto min-h-11 lg:min-h-8" onClick={() => void runCheck()} disabled={busy}>
            {busy ? "Checking…" : "Check now"}
          </Button>
        )}
      </div>
      <PressRefusal line={failure} />
      {said && (
        <p role="status" className="text-xs text-muted-foreground">
          {said}
        </p>
      )}
    </>
  );
}

/** What the last check found apart between the views and the repos. */
function DriftLines({ drift }: { drift: NonNullable<ArchitectPayload["drift"]> }) {
  return (
    <div className="rounded-md border border-warning/40 bg-warning-soft px-3 py-2 text-sm">
      <p className="font-medium">The last check found the views and the repos apart.</p>
      {/* A key is a value afk prints as the repo gives it, so it breaks anywhere rather than run past the page's column (AFK-13313). */}
      <ul className="mt-1 flex flex-col gap-0.5 font-mono text-xs wrap-anywhere">
        {drift.undrawn.map((k) => (
          <li key={`u${k}`}>not drawn: {k}</li>
        ))}
        {drift.gone.map((k) => (
          <li key={`g${k}`}>gone: {k}</li>
        ))}
        {(drift.relationships ?? []).map((n) => (
          <li key={`r${n}`}>a relationship with {n}, not drawn in Context</li>
        ))}
        {(drift.unrecorded ?? []).map((n) => (
          <li key={`x${n}`}>{n}, drawn in Context with no relationship recorded</li>
        ))}
        {drift.unmarked && <li key="edges">no edges marked: the tables have no Edge column</li>}
      </ul>
    </div>
  );
}

/** A lane verdict this old is no longer said: the lane check reads the trailing week. */
const LANE_SHOWN_MS = 7 * 86_400_000;

/**
 * What the lane and pair checks last found (AFK-2434): a full lane, and
 * whether a part may split or the cheaper relief comes first, and the repos
 * that change together. Nothing where the lane isn't full and no pair is.
 */
function LaneLines({ lane, pairs }: { lane: LaneVerdict | null; pairs: PairReading[] }) {
  const shown = lane && lane.lane.pressed && Date.now() - Date.parse(lane.at) <= LANE_SHOWN_MS ? lane : null;
  if (!shown && pairs.length === 0) return null;
  return (
    <div className="flex flex-col gap-1 border-t border-border pt-3 text-sm">
      {shown && (
        <p>
          The {shown.lane.repo} lane was over in {shown.lane.over} of the {shown.lane.busyHours} busy hours in the last 7 days.{" "}
          {shown.relief
            ? "No part's boundary is clean enough to split along, so the cheaper relief comes first: running only the checks a change touches, and more than one landing in the queue at a time."
            : `${shown.split.map((p) => p.name).join(", ")} ${shown.split.length === 1 ? "is" : "are"} crossed by fewer than one recent change in ten, so the architect weighs a split.`}{" "}
          <span className="text-xs text-muted-foreground">Read {format(new Date(shown.at), "d MMM, HH:mm")}</span>
        </p>
      )}
      {pairs.map((p) => (
        <p key={`${p.a}+${p.b}`}>
          {p.a} and {p.b} changed together in {p.both} of the {p.either} recent changes to either, so the architect weighs a merge.
        </p>
      ))}
    </div>
  );
}

/**
 * Below Sessions while nothing is accepted (board 2): what the architect
 * does once it is, and the architecture's and the relationships' places,
 * empty.
 */
export function ArchitectBeforeBaseline({ productId, productName, does }: { productId: string; productName: string; does: string[] }) {
  const { data } = useArchitect(productId);
  if (!data || data.doc?.acceptedAt) return null;
  // Its first drawing, waiting, is the architecture to read (AFK-3549).
  const waiting = !!data.baseline && !data.baseline.answered;
  return (
    <>
      <Card label="What the architect does">
        <ul className="flex list-disc flex-col gap-1.5 pl-5 text-sm">
          {does.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </Card>
      {!waiting && (
        <Card label="The architecture">
          <p className="text-sm text-muted-foreground">Nothing accepted yet.</p>
        </Card>
      )}
      <Card label="Relationships">
        <p className="text-sm text-muted-foreground">
          None recorded yet. Once you accept the architecture, the architect records what {productName} uses from other products and gives them.
        </p>
      </Card>
    </>
  );
}

/** One side of the Relationships card: what the product uses, or what it gives. */
function RelationshipRows({ side, rows, productName }: { side: "uses" | "gives"; rows: RelationshipView[]; productName: string }) {
  const label = side === "uses" ? "Uses" : "Gives";
  if (rows.length === 0) {
    return (
      <li className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3 gap-y-0.5 border-t border-border py-2 text-sm first:border-t-0 md:grid-cols-[4.5rem_12rem_minmax(0,1fr)]">
        <span className="text-2xs uppercase tracking-wide text-muted-foreground">{label}</span>
        <span className="text-muted-foreground">Nothing yet</span>
        <span className="col-start-2 text-muted-foreground md:col-start-3">
          {side === "uses" ? `${productName} uses nothing from another product.` : `No other product uses ${productName}.`}
        </span>
      </li>
    );
  }
  return (
    <>
      {rows.map((r) => {
        const other = side === "uses" ? r.provider : r.consumer;
        return (
          <li key={r.id} className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3 gap-y-0.5 border-t border-border py-2 text-sm first:border-t-0 md:grid-cols-[4.5rem_12rem_minmax(0,1fr)]">
            <span className="text-2xs uppercase tracking-wide text-muted-foreground">{label}</span>
            <span className="flex flex-col">
              <span className="font-medium">{other.name}</span>
              <span className="text-xs text-info">{RELATIONSHIP_KIND_LABEL[r.kind]}</span>
            </span>
            <span className="col-start-2 md:col-start-3">
              {r.crosses}
              {r.release && r.pin && <>{/[.!?]$/.test(r.crosses) ? "" : "."} {pinWords({ consumer: r.consumer.name, release: r.release, pin: r.pin, watch: r.watch, releaseRead: r.releaseRead, now: new Date() })}</>}
            </span>
          </li>
        );
      })}
    </>
  );
}

/**
 * What this product uses from other products and gives them (AFK-2428,
 * board 1 of AFK-2399's design), each with its kind, as the relationships
 * its client's architects recorded and you accepted. Where the provider is
 * a product another team runs and a release ref is named, the row says the
 * consumer's pin and the newest release (AFK-2660, board 3 of AFK-2418's).
 */
export function RelationshipsCard({
  productId,
  productName,
  alone = false,
}: {
  productId: string;
  productName: string;
  /**
   * Where it is the architect's read's only region, as on an unmanaged
   * product's Overview: a failed first read says so here, with no head,
   * since no `ArchitectNotice` stands for it (AFK-9051).
   */
  alone?: boolean;
}) {
  const { data, failure } = useArchitect(productId);
  if (!data && alone && failure !== null) return <ReadFailed failure={failure} name="Relationships" />;
  if (!data?.doc?.acceptedAt) return null;
  const uses = data.relationships.filter((r) => r.consumerId === productId);
  const gives = data.relationships.filter((r) => r.providerId === productId);
  return (
    <Card label="Relationships" action={<span className="text-xs text-muted-foreground">what {productName} uses from other products, and gives them</span>}>
      <ul className="mt-1 flex flex-col" aria-label="Relationships">
        <RelationshipRows side="uses" rows={uses} productName={productName} />
        <RelationshipRows side="gives" rows={gives} productName={productName} />
      </ul>
    </Card>
  );
}
