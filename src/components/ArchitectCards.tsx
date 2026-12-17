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

/**
 * The Architect page's column, given whether its first drawing waits for an
 * answer (AFK-3549): wide while it does, with `FirstDrawingBar` at its foot.
 */
export function WhileFirstDrawingWaits({
  productId,
  productName,
  children,
}: {
  productId: string;
  productName: string;
  children: (wide: boolean, foot?: React.ReactNode) => React.ReactNode;
}) {
  const { data } = useArchitect(productId);
  const waits = !!data && !data.doc?.acceptedAt && !!data.baseline && !data.baseline.answered;
  return children(waits, waits ? <FirstDrawingBar productId={productId} productName={productName} /> : undefined);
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
 * Its first drawing, waiting on you, reviewed at full size (AFK-3549, boards
 * 2 and 5 of AFK-3531's design): what the architect read, the view switch
 * with each view's count of parts and the key, the drawing, every part with
 * what shows it exists, what it found, and the text line by line. Accept,
 * Change it… and Decline… are `FirstDrawingBar`, at the foot of the window.
 */
function FirstDrawingReview({ first, productName, view }: { first: NonNullable<ArchitectPayload["baseline"]>; productName: string; view: C4View | null }) {
  return (
    <Card label="First drawing" action={<span className="rounded-md bg-warning-soft px-2 py-0.5 text-xs text-warning">Waiting for you</span>}>
      <p className="text-sm">
        The architect read {productName}&apos;s {repos(first.repos)} and drew {productName} as it stands. Drawn at {drawnAt(first.at)}
        {first.read.length > 0 && <>, when main was {mainWas(first.read)}</>}.<span className="max-lg:hidden"> Choose a part to see what shows it exists.</span>
      </p>
      <div className="mt-3">
        <ArchitectureDrawing content={first.content} productName={productName} view={view ?? undefined} review />
      </div>
      {first.why.trim() && (
        <div className="mt-3 flex flex-col gap-1 border-t border-border pt-3">
          <h3 className="text-2xs uppercase tracking-wide text-muted-foreground">What it found</h3>
          <div className="text-sm">
            <Markdown>{first.why}</Markdown>
          </div>
        </div>
      )}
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
 * of the window wherever the page is scrolled (AFK-3549): the column's last
 * child, sticky at its foot. Each answers its Inbox item through its route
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
      className="sticky bottom-0 z-10 -mx-4 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border bg-background px-4 py-3 lg:-mx-6 lg:px-6"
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

/** Above Sessions: what waits on you, or, with nothing accepted, its first drawing. */
export function ArchitectNotice({ productId, productSlug, productName }: { productId: string; productSlug: string; productName: string }) {
  const { data, failure } = useArchitect(productId);
  // The view a tile in the Inbox opened it at (AFK-3547).
  const view = viewParam(useSearchParams()?.get("view"));
  // Which of the page's cards it draws turns on the read, so none has a head
  // before it answers: this one line stands for them all (AFK-9051).
  if (!data) return <Loading failure={failure} name="The architecture" />;
  if (!data.doc?.acceptedAt) {
    // Its first drawing is an Inbox item on its trust todo (AFK-3547), read from the store.
    const first = data.baseline;
    if (first && !first.answered) return <FirstDrawingReview first={first} productName={productName} view={view} />;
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
            <ArchitectureDrawing content={first.content} productName={productName} view={view ?? undefined} />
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
  if (data.changes.length === 0) return null;
  return (
    <Card
      label="Waiting for you"
      action={
        <Link href={inboxOf(productSlug)} className="inline-flex min-h-11 items-center gap-1 text-xs text-primary lg:min-h-0">
          Open the Inbox <ArrowRight className="size-3" aria-hidden />
        </Link>
      }
    >
      <ul className="flex flex-col gap-1.5">
        {data.changes.map((c) => (
          <li key={c.ref} className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
            {c.proposal ? (
              <span className="flex flex-col">
                <span className="font-medium">{c.title}</span>
                <span className="text-xs text-muted-foreground">Architecture change, drawn with the product manager&apos;s proposal</span>
              </span>
            ) : (
              <span className="font-medium">{c.title}</span>
            )}
            <span className={`text-xs ${c.proposal ? "text-primary" : "text-warning"}`}>{c.proposal ? "Proposal" : `Architecture change · ${c.ref}`}</span>
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** "checked 09:05, nothing drifted" or "checked 21 Oct, 3 drifted". */
function checkedLine(data: ArchitectPayload): string {
  if (!data.checkedAt) return "not checked yet";
  const at = new Date(data.checkedAt);
  const when = Date.now() - at.getTime() < 86_400_000 ? format(at, "HH:mm") : format(at, "d MMM");
  const drifted = data.drift ? driftCount(data.drift) : 0;
  return `checked ${when}, ${drifted ? `${drifted} drifted` : "nothing drifted"}`;
}

/**
 * The architecture as you accepted it (board 1): the view switch, the
 * drawing, its parts and evidence, and the weekly check.
 */
export function ArchitectureCard({
  productId,
  productName,
  onOpenDoc,
}: {
  productId: string;
  productName: string;
  onOpenDoc: (id: string) => void;
}) {
  const { data, refresh } = useArchitect(productId);
  const pid = encodeURIComponent(productId);
  const setInterval = useWrite("PATCH", `/api/products/${pid}/architect`, productId);
  const checkNow = useWrite("POST", `/api/products/${pid}/architect`, productId);
  const [days, setDays] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  // Save's or Check now's failure, under the weekly check's row (AFK-11246).
  const { failure, saying } = usePressFailure();
  if (!data) return null;
  if (!data.doc?.acceptedAt) return null;
  const doc = data.doc;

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
    <Card
      label="The architecture"
      action={
        <span className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
          <span>
            accepted {format(new Date(doc.acceptedAt!), "d MMM")} · {checkedLine(data)}
          </span>
          <button type="button" onClick={() => onOpenDoc(doc.id)} className="inline-flex min-h-11 items-center gap-1 text-primary lg:min-h-0">
            Open the document
          </button>
        </span>
      }
    >
      <div className="mt-2 flex flex-col gap-3">
        <ArchitectureDrawing content={doc.content} productName={productName} />
        {data.drift && driftCount(data.drift) > 0 && <DriftLines drift={data.drift} />}
        <LaneLines lane={data.lane} pairs={data.pairs} />
        <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3 text-sm">
          <label htmlFor="architect-check-days" className="text-muted-foreground">
            Checks the views against the repos every
          </label>
          <input
            id="architect-check-days"
            type="number"
            min={1}
            max={365}
            disabled={!setInterval}
            value={days ?? String(data.checkIntervalDays)}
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
      </div>
    </Card>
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
