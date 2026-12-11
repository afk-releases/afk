"use client";

import { useState } from "react";
import { format } from "date-fns/format";
import { Check, CircleCheck, CornerDownRight, ExternalLink, LoaderCircle } from "lucide-react";
import { type ByEyeItem, type ByEyeSetUpState, type LeanInboxItem } from "@/lib/domain/activity";
import { useDetail } from "@/lib/client-data";
import { NOT_SET_UP } from "@/lib/by-eye-words";
import { inboxTime } from "@/lib/inbox-format";
import { useWriter } from "./useWrite";
import Loading from "./Loading";
import Markdown, { NewTabWords } from "./Markdown";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import RefText from "./RefText";
import StepText from "./StepText";
import { NOTE_MAX, tooLongWords } from "@/lib/typed-bounds";

/** A clock time today, else the day and time: "14:02", "Yesterday 09:10". */
export function clockOf(iso: string): string {
  const day = inboxTime(iso);
  const clock = format(new Date(iso), "HH:mm");
  return day === clock ? clock : `${day} ${clock}`;
}

/**
 * A device check's set-up box (AFK-11897, design 1028bc4a's boards), as the
 * Inbox's read has the set-up: not set up, dashed, with its press; being set
 * up, in blue with none; ready, in green, with the note, Open and a quieter
 * Set it up again; or not set up after a press, in peach. A press refused
 * says why in the box.
 */
function SetUpBox(props: SetUpBoxProps) {
  const { setUp } = props;
  if (setUp?.state === "being_set_up") return <BeingSetUpBox environment={props.environment} at={setUp.at} />;
  if (setUp?.state === "ready") return <ReadyBox {...props} at={setUp.at} />;
  if (setUp?.state === "not_set_up") return <NotSetUpBox {...props} />;
  return <SetUpPress {...props} />;
}

interface SetUpBoxProps {
  setUp: ByEyeSetUpState | null;
  environment: string;
  environmentUrl: string | null;
  note: string | null;
  reachedAt: string | null;
  busy: string | null;
  refused: string | null;
  onSetUp: () => void;
}

/** Set it up again, quieter than the press it repeats. */
function SetUpAgain({ busy, onSetUp }: Pick<SetUpBoxProps, "busy" | "onSetUp">) {
  return (
    <Button variant="ghost" className="text-muted-foreground" onClick={onSetUp} disabled={busy !== null} focusableWhenDisabled>
      {busy === "set-up" ? "Setting it up…" : "Set it up again"}
    </Button>
  );
}

/** Being set up: blue, and no press. */
function BeingSetUpBox({ environment, at }: { environment: string; at: string }) {
  return (
    <div role="status" className="flex flex-col gap-0.5 rounded-lg border border-info/40 bg-info-soft px-3 py-2.5">
      <p className="flex items-center gap-1.5 text-xs font-medium text-info">
        <LoaderCircle aria-hidden className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" />
        Being set up, asked {clockOf(at)}
      </p>
      <p className="text-xs text-muted-foreground">
        The UX manager is setting it up on {environment}. This item stops counting as waiting on you until it&rsquo;s ready, and you&rsquo;ll get a notification then.
      </p>
    </div>
  );
}

/** Ready to check: green, with the note or that it was redeployed since, Open and Set it up again. */
function ReadyBox({ environment, environmentUrl, note, reachedAt, at, busy, onSetUp }: SetUpBoxProps & { at: string }) {
  const said = reachedAt && reachedAt > at ? `${environment} was redeployed since, at ${clockOf(reachedAt)}, so what was set up may be gone.` : `Set up at ${clockOf(at)}${note ? `: ${note}` : "."}`;
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border border-success/40 bg-success-soft px-3 py-2.5 max-lg:flex-col max-lg:items-stretch">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <p className="flex items-center gap-1.5 text-sm font-medium text-success">
          <CircleCheck aria-hidden className="size-4 shrink-0" />
          Ready to check
        </p>
        <p className="text-xs text-muted-foreground">{said}</p>
      </div>
      {environmentUrl && (
        <Button variant="outline" render={<a href={environmentUrl} target="_blank" rel="noreferrer" />} nativeButton={false}>
          Open {environment} <ExternalLink aria-hidden />
        </Button>
      )}
      <SetUpAgain busy={busy} onSetUp={onSetUp} />
    </div>
  );
}

/** Not set up after a press: peach, saying so, or why the press again was refused. */
function NotSetUpBox({ refused, busy, onSetUp }: SetUpBoxProps) {
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border border-warning/40 bg-warning-soft px-3 py-2.5 max-lg:flex-col max-lg:items-stretch">
      <p role={refused ? "alert" : undefined} className="min-w-0 flex-1 text-xs text-warning">{refused ?? NOT_SET_UP}</p>
      <SetUpAgain busy={busy} onSetUp={onSetUp} />
    </div>
  );
}

/** Not set up yet: dashed, with the press, or why it was refused. */
function SetUpPress({ environment, refused, busy, onSetUp }: SetUpBoxProps) {
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border border-dashed border-border px-3 py-2.5 max-lg:flex-col max-lg:items-stretch">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <p className="text-xs font-medium">Not set up yet</p>
        <p role={refused ? "alert" : undefined} className={`text-xs ${refused ? "text-warning" : "text-muted-foreground"}`}>
          {refused ?? `The UX manager sets it up on ${environment} when you have what it needs to hand. It takes a minute or two, and this item stops counting as waiting on you until it's ready.`}
        </p>
      </div>
      <Button variant="outline" onClick={onSetUp} disabled={busy !== null} focusableWhenDisabled>
        {busy === "set-up" ? "Setting it up…" : `Set it up on ${environment}`}
      </Button>
    </div>
  );
}

/**
 * A device check (AFK-1953, design board *Inbox: a by-eye check*; renamed
 * and redrawn by AFK-11897, design 1028bc4a): where it looks, linked to the
 * address its delivery target records, the question, what to bring, the
 * set-up box, the steps with their links beside a picture of what you
 * should see, and what earlier answers found. The box is the UX manager's
 * set-up as the Inbox's read has it: not set up with its press, being set
 * up in blue with none, ready in green, or not set up in peach; a check
 * whose own steps set it up has none. It reads its detail as it opens; the
 * Inbox's read carries only its row. Accept marks it checked on a device;
 * Redirect… takes what you found to the UX manager. A settled one shows
 * the same, without the presses.
 */
export function ByEyeBody({ item, live, onActed }: { item: LeanInboxItem; live: boolean; onActed: () => void }) {
  const { id, environment } = item.byEye!;
  const { data, failure } = useDetail<ByEyeItem>(`/api/by-eye/${encodeURIComponent(id)}`);
  const [redirecting, setRedirecting] = useState(false);
  const [words, setWords] = useState("");
  // The press whose write is out: it reads Setting it up…, Accepting… or Sending… until afk answers.
  const [busy, setBusy] = useState<"set-up" | "accept" | "redirect" | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  // Why Set it up was refused, said in its box: the UX manager off, most likely (AFK-11897).
  const [refused, setRefused] = useState<string | null>(null);
  // Its presses are a Member's of its product, as the routes' needs say: anyone else reads the check.
  const writer = useWriter();
  const steers = writer("POST", `/api/by-eye/${encodeURIComponent(id)}/accept`, item.product?.id) !== null;
  if (!data) return <div className="border-t border-border pt-3"><Loading failure={failure} /></div>;
  const c = data.check;
  const place = data.environmentUrl ? (
    <a href={data.environmentUrl} target="_blank" rel="noreferrer" className="text-primary underline underline-offset-2"><NewTabWords>{environment}</NewTabWords></a>
  ) : (
    environment
  );

  async function press(what: "set-up" | "accept" | "redirect") {
    const send = writer("POST", `/api/by-eye/${encodeURIComponent(id)}/${what}`, item.product?.id);
    if (!send) return;
    setBusy(what);
    setSaid(null);
    setRefused(null);
    const res = await send<{ error?: string }>({
      body: what === "redirect" ? { words } : {},
    });
    if (!res.ok) {
      setBusy(null);
      return what === "set-up" ? setRefused(res.line) : setSaid(res.line);
    }
    // The word holds until the Inbox's read shows what the press did: the item set up, or gone.
    await onActed();
    setBusy(null);
  }

  return (
    <>
      <p className="-mt-2 text-2xs text-muted-foreground">
        On {place}
        {c.line && <> · <RefText text={c.line} /></>}
      </p>
      <div className="flex flex-col gap-3 border-t border-border pt-3 text-sm">
        <p className="font-medium"><RefText text={c.question} /></p>
        {c.bring.length > 0 && (
          <ul aria-label="What to bring" className="flex flex-wrap gap-1.5">
            {c.bring.map((b) => (
              <li key={b} className="rounded-md border border-border px-2 py-0.5 text-xs text-muted-foreground">{b}</li>
            ))}
          </ul>
        )}
        {/* A check whose own steps set it up has no box (AFK-11897, board *A device check whose steps set it up*). */}
        {live && steers && c.setUp === "ux_manager" && (
          <SetUpBox
            setUp={item.byEye?.setUp ?? null}
            environment={environment}
            environmentUrl={data.environmentUrl}
            note={c.setUpNote}
            reachedAt={data.reachedAt}
            busy={busy}
            refused={refused}
            onSetUp={() => void press("set-up")}
          />
        )}
        <div className="flex flex-col gap-3 lg:flex-row lg:items-start">
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <p className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">What to do</p>
            <ol className="flex list-decimal flex-col gap-1 pl-5">
              {c.steps.map((step, i) => (
                <li key={i}><StepText text={step} /></li>
              ))}
            </ol>
          </div>
          {c.picture && (
            <div className="w-full max-w-60 shrink-0 overflow-hidden rounded-lg border border-border lg:w-60">
              <Markdown>{`![What you should see](${c.picture})`}</Markdown>
            </div>
          )}
        </div>
        {data.before.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <p className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">Before</p>
            <ul className="flex flex-col gap-1.5">
              {data.before.map((b) => (
                <li key={b.id} className="flex gap-3 text-xs">
                  <span className="w-14 shrink-0 font-mono text-muted-foreground">{b.settledAt ? format(new Date(b.settledAt), "d MMM") : ""}</span>
                  <span>
                    {b.outcome === "accepted" ? "Seen as built." : b.note ? `“${b.note}”` : "Redirected."}
                    <span className="text-muted-foreground">{b.outcome === "redirected" ? " Redirected" : ""}{b.surfaceRef ? <> · <RefText text={b.surfaceRef} /></> : null}</span>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
      {live && steers && (redirecting ? (
        <div className="flex flex-col gap-2 border-t border-border pt-3">
          <Textarea value={words} onChange={(e) => setWords(e.target.value)} placeholder="What you found" rows={3} aria-label="What you found" />
          {tooLongWords(words.length, NOTE_MAX) && <p className="text-xs text-destructive">{tooLongWords(words.length, NOTE_MAX)}</p>}
          <div className="flex gap-2">
            <Button onClick={() => void press("redirect")} disabled={busy !== null || !words.trim() || words.length > NOTE_MAX} focusableWhenDisabled>
              {busy === "redirect" ? "Sending…" : "Send to the UX manager"}
            </Button>
            <Button variant="ghost" onClick={() => setRedirecting(false)} disabled={busy !== null}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
          <Button onClick={() => void press("accept")} disabled={busy !== null} focusableWhenDisabled>
            <Check aria-hidden /> {busy === "accept" ? "Accepting…" : "Accept"}
          </Button>
          <Button variant="outline" onClick={() => setRedirecting(true)} disabled={busy !== null}>
            <CornerDownRight aria-hidden /> Redirect…
          </Button>
          <p className="min-w-0 flex-1 text-xs text-muted-foreground max-lg:basis-full">Accept, and it's marked checked on a device. Redirect goes to the UX manager, which files what you found.</p>
        </div>
      ))}
      {said && <p className="text-xs text-muted-foreground">{said}</p>}
    </>
  );
}
