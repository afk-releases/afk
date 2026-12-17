"use client";

import { Fragment, useState } from "react";
import { Minus, Plus } from "lucide-react";
import { formatDistanceToNowStrict } from "date-fns/formatDistanceToNowStrict";
import { useDetail } from "@/lib/client-data";
import { CREDENTIAL_JOB_LABEL, type CredentialJob } from "@/lib/domain/credentials";
import { type TranscriptPick, type TranscriptReviewState, type TranscriptReviewTally } from "@/lib/domain/security-reviews";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import Loading from "./Loading";
import { Card } from "./OverviewCard";
import RefChip from "./RefChip";
import PressRefusal from "./PressRefusal";
import { useRecordedPress } from "./useRecordedPress";
import { usePressFailure } from "./usePressFailure";
import { useWrite } from "./useWrite";

/** How much one press of the stepper moves the sample. */
const STEP = 5;

const SEVERITY_CLASS: Record<string, string> = {
  CRITICAL: "bg-destructive-soft text-destructive",
  HIGH: "bg-warning-soft text-warning",
};

const SEVERITY_ORDER = ["CRITICAL", "HIGH", "MEDIUM", "LOW"];

const jobLabel = (job: string) => CREDENTIAL_JOB_LABEL[job as CredentialJob] ?? job;

/** A tally row's or a pick's label: a client-level session's is counted apart from the product's own (AFK-1456). */
const rowLabel = (job: string, client: boolean) => (client ? `Client-level ${jobLabel(job).toLowerCase()}` : jobLabel(job));

const pct = (n: number, of: number) => (of === 0 ? "—" : `${Math.round((n / of) * 100)}%`);

/**
 * When the daily pick last ran and what it found, the line Pick now's pick
 * shows on, with Pick now's refusal above it (AFK-11246).
 */
function LastPicked({ last, total, failure }: { last: string | null | undefined; total: { reviewed: number; withFindings: number }; failure: string | null }) {
  return (
    <>
      <PressRefusal line={failure} />
      <p className="text-sm text-muted-foreground">
        {last
          ? `Last picked ${formatDistanceToNowStrict(new Date(last), { addSuffix: true })}. ${total.reviewed} reviewed, ${total.withFindings} with findings (${pct(total.withFindings, total.reviewed)}).`
          : "Not picked yet: it picks once a day while the security lead is on, from when it first runs."}
      </p>
    </>
  );
}

/**
 * The security lead's transcript review on its page (AFK-1003): the sample
 * the user sets (every exploration is read; the rest at this share), the
 * tally per job with its hit rate, its client's client-level sessions counted
 * apart (AFK-1456), the latest picks with their verdicts, and
 * Pick now, which runs the daily pick at once. The role recommends a sample;
 * only this card changes it.
 */
export default function TranscriptReviewCard({ productId }: { productId: string }) {
  const endpoint = `/api/products/${encodeURIComponent(productId)}/transcript-review`;
  const { data, refresh, failure } = useDetail<{
    state: TranscriptReviewState | null;
    samplePct: number;
    tally: TranscriptReviewTally[];
    picks: TranscriptPick[];
  }>(endpoint);
  const [busy, setBusy] = useState(false);
  // Pick now's refusal reads where its pick shows, at the head of the card (AFK-11246).
  const { failure: pickFailure, saying } = usePressFailure();
  // Pick now is a Member's (AFK-2034).
  const pick = useWrite("POST", endpoint, productId);
  // Drawn on every visit, so its head stands while the read is out (AFK-9051).
  if (!data) {
    return (
      <Card label="Transcript review">
        <Loading failure={failure} name="Transcript review" />
      </Card>
    );
  }

  async function pickNow() {
    if (!pick) return;
    setBusy(true);
    await saying("Could not pick transcripts", pick({ body: {} }));
    await refresh();
    setBusy(false);
  }

  const total = data.tally.reduce(
    (t, r) => ({ reviewed: t.reviewed + r.reviewed, withFindings: t.withFindings + r.withFindings }),
    { reviewed: 0, withFindings: 0 },
  );
  const last = data.state?.lastPickAt;

  return (
    <Card
      label="Transcript review"
      action={
        pick && (
          <Button variant="outline" size="sm" onClick={pickNow} disabled={busy}>
            {busy ? "Picking…" : "Pick now"}
          </Button>
        )
      }
    >
      <LastPicked last={last} total={total} failure={pickFailure} />
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-muted-foreground">
          Every exploration is reviewed, and so is every client-level exploration in this product's client. Other sessions are sampled at this rate; the security lead recommends a change when the hit rate calls for one.
        </p>
        <SampleStepper productId={productId} endpoint={endpoint} stored={data.samplePct} onChanged={refresh} />
      </div>
      {data.tally.length > 0 && (
        <table className="w-full text-xs">
          <thead className="text-muted-foreground">
            <tr>
              <th className="text-left font-normal">Job</th>
              <th className="text-right font-normal">Considered</th>
              <th className="text-right font-normal">Picked</th>
              <th className="text-right font-normal">Reviewed</th>
              <th className="text-right font-normal">Hit rate</th>
            </tr>
          </thead>
          <tbody className="tabular-nums">
            {data.tally.map((r) => (
              <tr key={`${r.client ? "client:" : ""}${r.job}`}>
                <td>{rowLabel(r.job, r.client)}</td>
                <td className="text-right">{r.considered}</td>
                <td className="text-right">{r.picked}</td>
                <td className="text-right">{r.reviewed}</td>
                <td className="text-right">{pct(r.withFindings, r.reviewed)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {data.picks.some((p) => p.reason !== "skipped") && (
        <ul className="flex flex-col gap-1.5">
          {data.picks
            .filter((p) => p.reason !== "skipped")
            .map((p) => {
              const worst = SEVERITY_ORDER.find((s) => p.findings.some((f) => f.severity === s));
              return (
                <li key={p.id} className="flex flex-wrap items-center gap-2 text-sm">
                  {p.ref ? (
                    <RefChip refId={p.ref} className="text-xs text-foreground" />
                  ) : (
                    <span className="font-mono text-xs">{p.sessionId.slice(0, 8)}</span>
                  )}
                  <span className="min-w-0 truncate">{p.title}</span>
                  <span className="text-xs text-muted-foreground">
                    {rowLabel(p.job, p.clientId !== null)}, {p.events} events
                  </span>
                  <span className="ml-auto flex items-center gap-1.5 text-xs text-muted-foreground">
                    {p.verdict === "finding" && worst && (
                      <Badge className={SEVERITY_CLASS[worst] ?? "bg-secondary text-foreground"}>{worst}</Badge>
                    )}
                    {p.verdict === "finding"
                      ? (
                          <span className="inline-flex flex-wrap items-center">
                            {p.findings.map((f, i) => (
                              <Fragment key={`${f.todo}:${i}`}>
                                {i > 0 && ",\u00a0"}
                                <RefChip refId={f.todo} className="text-xs" />
                              </Fragment>
                            ))}
                          </span>
                        )
                      : p.verdict === "clean"
                        ? "clean"
                        : "waiting"}
                  </span>
                </li>
              );
            })}
        </ul>
      )}
    </Card>
  );
}

/**
 * The sample's stepper, a press afk only records (AFK-11245): drawn at once,
 * and back to what afk holds on a refusal, which reads under it. The sample
 * is an Admin's of the product to set, which a Member reads (AFK-2034).
 */
function SampleStepper({ productId, endpoint, stored, onChanged }: { productId: string; endpoint: string; stored: number; onChanged: () => unknown }) {
  const setSample = useWrite("PATCH", endpoint, productId);
  const send = setSample && ((next: number) => setSample({ body: { samplePct: next } }));
  const samplePress = useRecordedPress(stored, send, "Couldn't change the transcript sample", onChanged);
  const sample = samplePress.shown;
  return (
    <div className="flex shrink-0 flex-col items-end gap-1">
      <div role="group" aria-label="Transcript sample" className="flex shrink-0 items-center overflow-hidden rounded-md border border-border">
        <Button
          variant="ghost"
          size="icon"
          aria-label="Sample less"
          className="rounded-none text-muted-foreground focus-visible:ring-inset"
          disabled={!setSample || sample <= 0}
          onClick={() => samplePress.press(Math.max(0, sample - STEP))}
        >
          <Minus className="size-3.5" strokeWidth={2.5} />
        </Button>
        <span className="min-w-14 self-stretch flex items-center justify-center border-x border-border font-mono text-sm font-semibold tabular-nums">
          {sample}%
        </span>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Sample more"
          className="rounded-none text-muted-foreground focus-visible:ring-inset"
          disabled={!setSample || sample >= 100}
          onClick={() => samplePress.press(Math.min(100, sample + STEP))}
        >
          <Plus className="size-3.5" strokeWidth={2.5} />
        </Button>
      </div>
      <PressRefusal line={samplePress.failure} className="max-w-48 text-right" />
    </div>
  );
}

