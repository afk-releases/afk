"use client";

import { useRef, useState, type ReactNode } from "react";
import { Archive, Check, CornerDownRight, Play, X } from "lucide-react";
import { clipTime, type ClipPlayerHandle } from "./ClipPlayer";
import JourneyRecordingView from "./JourneyRecordingView";
import PageHeader from "./PageHeader";
import Loading from "./Loading";
import MissingOrLoading from "./MissingOrLoading";
import RefChip from "./RefChip";
import { RefPill } from "./RefText";
import JourneyStanding, { journeyDay } from "./JourneyStanding";
import { JourneyRedirectSheet } from "./JourneyPane";
import { useWrite, type Sender } from "./useWrite";
import PressRefusal from "./PressRefusal";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog";
import { useDetail } from "@/lib/client-data";
import type { JourneyPagePayload } from "@/lib/domain/journeys";
import { recordedTail, recordedWhy } from "@/lib/journey-words";

/* ---------------------------------------------------------------------------
 * A journey's page (AFK-1856, P21 of AFK-1826's plan), drawn as board 2 of
 * design 47b3a725, "A journey's page", with board 7's being-built state.
 *
 * - **The header** is a drill-in from Journeys: its back reads ‹ Journeys
 *   at every width, as a step back from the list or a push up to it cold.
 * - **The left column** is its recording and its steps. Its newest clip
 *   plays with a tick on the track per named step (AFK-1861), and its steps
 *   are that clip's chapters, each playing from where it starts. A newer
 *   recording waiting, under way or failed says so above it. With no clip,
 *   the recording says what brings it, and its steps are its test's named
 *   steps kept from the report of its newest run on main (AFK-3504), or
 *   "Shown once its test runs" until it has run.
 * - **The right column** is why it matters, who it is for, what it runs on
 *   and its test (main's `.afk/journeys.yaml`), then its runs at landing
 *   (AFK-1852's `journey_runs`) after its replays against a build being
 *   delivered (AFK-1867's `journey_replays`), the todos that changed it, newest first with those in flight on top, and what
 *   people answered: each acceptance against its version, and each redirect at a step (AFK-1862).
 * - **Redirect…** sits beside Retire where it has a recording (AFK-1862): the
 *   Inbox's sheet, at a step of the recording played, and a person's press
 *   alone.
 * - **Retire** is a Member's, behind a confirm, and a person's press alone:
 *   its route refuses a session's token. The journey leaves the gates for
 *   good and stays listed, last in its group.
 *
 * Below `lg` the columns stack, the recording first.
 * ------------------------------------------------------------------------- */

export default function JourneyView({ productId, productSlug, refId }: { productId: string; productSlug: string; refId: string }) {
  const endpoint = `/api/products/${encodeURIComponent(productId)}/journeys/${encodeURIComponent(refId)}`;
  const { data, missing, failure, refresh } = useDetail<JourneyPagePayload>(endpoint);
  // Drawn only where the manifest's need for Retire is met (`useWrite`).
  const retire = useWrite("POST", `${endpoint}/retire`, productId);
  const redirect = useWrite("POST", `${endpoint}/redirect`, productId);
  const [retiring, setRetiring] = useState(false);
  const [redirecting, setRedirecting] = useState<number | null>(null);
  const parent = { href: `/p/${encodeURIComponent(productSlug)}/journeys`, label: "Journeys" };

  if (!data) return <MissingOrLoading missing={missing} failure={failure} noun="journey" title="Journeys" name="This journey" />;
  const building = data.standing.kind === "being_built";

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <PageHeader
        parent={parent}
        place={data.ref}
        tab={`${data.ref} ${data.title}`}
        title={data.title}
        meta={
          <span className="text-xs">
            <JourneyStanding standing={data.standing} inFlight={data.changes.filter((c) => c.inFlight).length} retried={data.retried} fix={data.fix} replayFailed={data.replayFailed} />
          </span>
        }
        controls={
          data.standing.kind !== "retired" && (retire || (redirect && data.recording)) ? (
            <>
              {redirect && data.recording && data.recording.steps.length > 0 && data.review?.answered?.how !== "redirected" && (
                <Button variant="outline" size="sm" className="max-lg:min-h-11" onClick={() => setRedirecting(1)}>
                  <CornerDownRight />
                  Redirect…
                </Button>
              )}
              {retire && (
                <Button variant="outline" size="sm" className="max-lg:min-h-11" onClick={() => setRetiring(true)}>
                  <Archive />
                  Retire…
                </Button>
              )}
            </>
          ) : undefined
        }
      />
      <div className="min-h-0 flex-1 overflow-y-auto lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(20rem,26rem)] lg:overflow-hidden">
        <div className="flex flex-col gap-4 p-4 lg:overflow-y-auto">
          <Recording data={data} building={building} />
        </div>
        <aside className="flex flex-col gap-4 border-border p-4 max-lg:border-t lg:overflow-y-auto lg:border-l">
          <p className="text-sm">{data.why}</p>
          <dl className="grid grid-cols-[6rem_minmax(0,1fr)] gap-x-3 gap-y-2 text-xs">
            <dt className="text-muted-foreground">Who</dt>
            <dd className="flex flex-wrap gap-1">
              {data.roles.map((r) => (
                <span key={r} className="rounded border border-border px-1.5 py-px text-2xs">
                  {r}
                </span>
              ))}
            </dd>
            <dt className="text-muted-foreground">Runs on</dt>
            <dd>
              <Declared declared={data.declared}>{(d) => d.surfaces.map((s) => s.name).join(" · ") || "Nothing declared"}</Declared>
            </dd>
            <dt className="text-muted-foreground">Test</dt>
            <dd>
              <Declared declared={data.declared}>
                {(d) => <span className="font-mono text-2xs break-all">{`${d.test.file} › ${d.test.name}`}</span>}
              </Declared>
            </dd>
            <dt className="text-muted-foreground">Ref</dt>
            <dd>
              <RefChip refId={data.ref} />
            </dd>
          </dl>
          <Section title="Runs">
            {data.runs.length === 0 && data.replays.length === 0 ? (
              <p className="text-xs text-muted-foreground">None yet</p>
            ) : (
              <ul className="flex flex-col">
                {data.replays.map((r) => (
                  <li key={`replay:${r.sha}:${r.at}`} className="flex items-start gap-2 border-b border-border py-1.5 text-xs last:border-b-0">
                    {r.state === "passed" ? (
                      <Check aria-hidden className="mt-0.5 size-3.5 shrink-0 text-success" />
                    ) : r.state === "failed" && !r.lost ? (
                      <X aria-hidden className="mt-0.5 size-3.5 shrink-0 text-destructive" />
                    ) : (
                      <Play aria-hidden className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                    )}
                    <span className="min-w-0 flex-1">
                      {r.state === "running" ? "Replaying" : "Replayed"} on {r.place}
                      <span className="block text-muted-foreground">
                        {r.state === "passed" ? "Passed" : r.lost ? "Lost by the infrastructure, so it runs again" : r.state === "failed" ? `Failed${r.failedStep ? ` at step ${r.failedStep}` : ", before the first step"}` : "Under way"} ·{" "}
                        <span className="font-mono">{r.sha.slice(0, 7)}</span>
                      </span>
                      {r.steps && r.steps.length > 0 && (
                        <ol aria-label="Step times" className="mt-1 flex flex-col gap-0.5 text-2xs">
                          {r.steps.map((s) => (
                            <li key={s.step} className="flex flex-wrap gap-x-2">
                              <span className="min-w-0">{s.step}</span>
                              <span className={s.over ? "text-destructive" : "text-muted-foreground"}>{s.time}</span>
                            </li>
                          ))}
                        </ol>
                      )}
                    </span>
                    <span className="shrink-0 font-mono text-2xs text-muted-foreground">{journeyDay(r.at)}</span>
                  </li>
                ))}
                {data.runs.map((r) => (
                  <li key={`${r.sha}:${r.at}`} className="flex items-start gap-2 border-b border-border py-1.5 text-xs last:border-b-0">
                    {r.result === "passed" || r.result === "flaky" ? (
                      <Check aria-hidden className="mt-0.5 size-3.5 shrink-0 text-success" />
                    ) : (
                      <X aria-hidden className="mt-0.5 size-3.5 shrink-0 text-destructive" />
                    )}
                    <span className="min-w-0 flex-1">
                      {r.todoRef ? (
                        <>
                          At{" "}
                          <span className="whitespace-nowrap">
                            <RefPill todoRef={r.todoRef} />
                            &apos;s
                          </span>{" "}
                          landing
                        </>
                      ) : (
                        "At a landing"
                      )}
                      <span className="block text-muted-foreground">
                        {RUN_WORD[r.result]} in {r.check}
                        {r.landed ? "" : ", and the landing didn't land"} · <span className="font-mono">{r.sha.slice(0, 7)}</span>
                      </span>
                    </span>
                    <span className="shrink-0 font-mono text-2xs text-muted-foreground">{journeyDay(r.at)}</span>
                  </li>
                ))}
              </ul>
            )}
          </Section>
          <Section title="Changed by">
            {data.changes.length === 0 ? (
              <p className="text-xs text-muted-foreground">No todo lists it yet</p>
            ) : (
              <ul className="flex flex-col">
                {data.changes.map((c) => (
                  <li key={c.ref} className="flex min-h-11 items-start gap-2 border-b border-border py-1.5 text-xs last:border-b-0 lg:min-h-0">
                    <span className="min-w-0 flex-1">
                      <RefChip refId={c.ref} href={`/todos/${encodeURIComponent(c.ref)}`} className="mr-1.5" />
                      {c.title}
                    </span>
                    <span className="shrink-0 font-mono text-2xs text-muted-foreground">
                      {c.inFlight ? "in flight" : c.closedAt ? journeyDay(c.closedAt) : "open"}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Section>
          <Section title="Answers">
            {data.acceptances.length === 0 && data.redirects.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                {building ? "None yet: it comes to your Inbox once it's recorded" : "Nobody has accepted it yet"}
              </p>
            ) : (
              <ul className="flex flex-col">
                {answersOf(data).map((a) =>
                  a.kind === "accepted" ? (
                    <li key={`a:${a.version}:${a.at}`} className="flex items-start gap-2 border-b border-border py-1.5 text-xs last:border-b-0">
                      <Check aria-hidden className="mt-0.5 size-3.5 shrink-0 text-success" />
                      <span className="min-w-0 flex-1">
                        {a.by ? `${a.by} accepted it` : "Accepted"}
                        <span className="block text-muted-foreground">
                          As recorded at <Commit sha={a.version} />
                        </span>
                      </span>
                      <span className="shrink-0 font-mono text-2xs text-muted-foreground">{journeyDay(a.at)}</span>
                    </li>
                  ) : (
                    <li key={`r:${a.at}`} className="flex items-start gap-2 border-b border-border py-1.5 text-xs last:border-b-0">
                      <CornerDownRight aria-hidden className="mt-0.5 size-3.5 shrink-0 text-warning" />
                      <span className="min-w-0 flex-1">
                        {a.by ? `${a.by} redirected it at step ${a.step}` : `Redirected at step ${a.step}`}
                        <span className="mt-1 block rounded bg-muted px-2 py-1 whitespace-pre-wrap">{a.words}</span>
                        <span className="mt-1 block text-muted-foreground">
                          {a.sentTo === "product_manager" ? (
                            "Sent to the product manager"
                          ) : a.sentTo === "do" ? (
                            "Sent to the Do on the todo it was recorded for"
                          ) : a.session?.href ? (
                            <a href={a.session.href} className="text-primary hover:underline">
                              Started an exploration
                            </a>
                          ) : (
                            "Started an exploration"
                          )}
                        </span>
                      </span>
                      <span className="shrink-0 font-mono text-2xs text-muted-foreground">{journeyDay(a.at)}</span>
                    </li>
                  ),
                )}
              </ul>
            )}
          </Section>
        </aside>
      </div>
      {redirect && data.recording && data.review && (
        <JourneyRedirectSheet
          open={redirecting !== null}
          onClose={() => setRedirecting(null)}
          title={data.title}
          steps={data.recording.steps}
          step={redirecting ?? 1}
          onStep={setRedirecting}
          to={data.review.redirectTo}
          onSend={async (step, words) => {
            const res = await redirect<{ error?: string }>({ body: { recording: data.recording!.id, step, words } });
            if (!res.ok) return res.line;
            await refresh();
            return null;
          }}
        />
      )}
      {retiring && retire && (
        <RetireDialog
          send={retire}
          title={data.title}
          onClose={() => setRetiring(false)}
          onRetired={async () => {
            await refresh();
            setRetiring(false);
          }}
        />
      )}
    </div>
  );
}

/** Its recording and its steps: the newest clip with its chapters, and any newer recording's state. */
function Recording({ data, building }: { data: JourneyPagePayload; building: boolean }) {
  const player = useRef<ClipPlayerHandle>(null);
  const [playhead, setPlayhead] = useState(0);
  const shown = data.recording;
  const marks = shown ? shown.steps.map((s, i) => ({ step: i + 1, offsetMs: s.offsetMs })) : [];
  const current = shown ? shown.steps.reduce((at, s, i) => (s.offsetMs <= playhead ? i : at), -1) : -1;
  return (
    <>
      {/* A journey never recorded draws no waiting line: the empty recording beside it says when it will be (AFK-3732). */}
      {data.pending && !(data.pending.state === "waiting" && recordedWhy(data.pending.reasons).first) && <PendingLine line={data.pending} />}
      {shown && (shown.clip || shown.terminal || shown.http) ? (
        <figure className="flex flex-col gap-1.5">
          <JourneyRecordingView ref={player} recording={shown} marks={marks} label={`${data.title}, recorded`} onTime={setPlayhead} />
          <figcaption className="text-xs text-muted-foreground">
            Recorded {journeyDay(shown.at)} at <Commit sha={shown.sha} />
            {recordedTail(shown.reasons)}
          </figcaption>
        </figure>
      ) : (
        <div className="flex min-h-56 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border p-6 text-center">
          <Play aria-hidden className="size-5 text-muted-foreground" />
          <p className="text-sm font-medium">No recording yet</p>
          <p className="max-w-md text-xs text-muted-foreground">
            {building
              ? "The test is in the repo but switched off. Once it's switched on and passes on main, the whole journey is recorded and comes to your Inbox."
              : "The whole journey is recorded once nothing naming it is being built or verified, and comes to your Inbox."}
          </p>
        </div>
      )}
      <section aria-labelledby="journey-steps">
        <h2 id="journey-steps" className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">
          Steps
        </h2>
        {shown && shown.steps.length > 0 ? (
          <ol className="mt-1.5 flex flex-col">
            {shown.steps.map((s, i) => (
              <li key={`${i}:${s.title}`}>
                <button
                  type="button"
                  aria-current={i === current ? "step" : undefined}
                  onClick={() => player.current?.playFrom(s.offsetMs)}
                  className={`flex min-h-11 w-full items-start gap-2 rounded px-2 py-1.5 text-left text-sm hover:bg-muted lg:min-h-0 ${i === current ? "bg-muted" : ""}`}
                >
                  <span className="w-4 shrink-0 text-right font-mono text-2xs text-muted-foreground">{i + 1}</span>
                  <span className="min-w-0 flex-1">{s.title}</span>
                  <span className="shrink-0 font-mono text-2xs text-muted-foreground">{clipTime(s.offsetMs)}</span>
                </button>
              </li>
            ))}
          </ol>
        ) : data.steps ? (
          <ol aria-labelledby="journey-steps" className="mt-1.5 flex flex-col">
            {data.steps.map((step, i) => (
              <li key={i} className="flex gap-3 border-b border-border py-1.5 text-sm last:border-b-0">
                <span className="w-4 shrink-0 text-right font-mono text-2xs leading-5 text-muted-foreground">{i + 1}</span>
                <span className="min-w-0 flex-1">{step}</span>
              </li>
            ))}
          </ol>
        ) : (
          <p className="mt-1.5 text-sm text-muted-foreground">Shown once the test runs: these are the named steps in the test.</p>
        )}
      </section>
    </>
  );
}

/** What people answered, acceptances and redirects together, newest first. */
function answersOf(data: JourneyPagePayload) {
  return [
    ...data.acceptances.map((a) => ({ kind: "accepted" as const, ...a })),
    ...data.redirects.map((r) => ({ kind: "redirected" as const, ...r })),
  ].sort((a, b) => b.at.localeCompare(a.at));
}

/** A commit's short hash, the whole in its title. */
function Commit({ sha }: { sha: string | null }) {
  if (!sha) return <>an unknown commit</>;
  return (
    <span className="font-mono" title={sha}>
      {sha.slice(0, 7)}
    </span>
  );
}

/** A recording newer than the clip shown: waiting for what names the journey to land, under way, or failed. */
function PendingLine({ line }: { line: NonNullable<JourneyPagePayload["pending"]> }) {
  if (line.state === "failed") {
    return (
      <div role="status" className="rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-xs">
        <p className="font-medium">
          Recording at <Commit sha={line.sha} /> failed{line.failedStep ? ` at step ${line.failedStep}` : ""}, {journeyDay(line.at)}
        </p>
        {line.error && <p className="mt-1 break-words whitespace-pre-wrap text-muted-foreground">{line.error.split("\n").slice(0, 6).join("\n")}</p>}
      </div>
    );
  }
  return (
    <p role="status" className="text-xs text-muted-foreground">
      {line.state === "recording" ? (
        <>
          Being recorded now at <Commit sha={line.sha} />
        </>
      ) : (
        "Changed since: recorded again once nothing naming it is being built or verified"
      )}
      {line.reasons.length > 0 ? ` (${line.reasons.join("; ")})` : ""}
    </p>
  );
}

/** A run's result, as its line reads it. */
const RUN_WORD: Record<JourneyPagePayload["runs"][number]["result"], string> = {
  passed: "Passed",
  flaky: "Passed on a retry",
  failed: "Failed",
  skipped: "Switched off",
  absent: "Not run",
  unread: "Report couldn't be read",
};

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h2 className="mb-1 text-2xs font-medium tracking-wide text-muted-foreground uppercase">{title}</h2>
      {children}
    </section>
  );
}

/** What main's declaration says, once read: "Not declared on main" where it says nothing. */
function Declared({
  declared,
  children,
}: {
  declared: JourneyPagePayload["declared"];
  children: (d: Exclude<JourneyPagePayload["declared"], null | "reading">) => ReactNode;
}) {
  if (declared === "reading") return <Loading inline className="text-xs" />;
  if (declared === null) return <span className="text-muted-foreground">Not declared on main</span>;
  return <>{children(declared)}</>;
}

function RetireDialog({
  send,
  title,
  onClose,
  onRetired,
}: {
  send: Sender;
  title: string;
  onClose: () => void;
  /** Resolves once the page has read the journey back, so Retiring… stands until then. */
  onRetired: () => Promise<unknown>;
}) {
  const [busy, setBusy] = useState(false);
  // A refused retire reads inside the dialog, as role="alert" (AFK-11246).
  const [error, setError] = useState<string | null>(null);
  const retire = async () => {
    setBusy(true);
    setError(null);
    const res = await send<{ error?: string }>();
    if (!res.ok) {
      setBusy(false);
      return setError(res.line);
    }
    await onRetired();
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Retire this journey?</DialogTitle>
          <DialogDescription className="text-xs">
            “{title}” leaves the gates for good: its test no longer gates landing or a release, and a branch may then
            remove it. It stays listed, marked Retired, and can&apos;t be brought back.
          </DialogDescription>
        </DialogHeader>
        <PressRefusal line={error} />
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="destructive" disabled={busy} focusableWhenDisabled onClick={() => void retire()}>
            {busy ? "Retiring…" : "Retire it"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
