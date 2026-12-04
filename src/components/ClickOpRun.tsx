"use client";

import { useState } from "react";
import { Check, CircleAlert, CircleCheck, CircleStop, Copy, Hand, ImageOff, KeyRound, LoaderCircle, Smartphone } from "lucide-react";
import type { Todo } from "@/lib/domain/todos";
import type { ClickOp, ClickOpPlanReading, ClickOpPress, ClickOpRun } from "@/lib/domain/click-ops";
import { handsCodeBack, planCountWords, terraformOutput } from "@/lib/click-op";
import { momentNearWords, momentWords } from "@/lib/moment-words";
import { refusalRetries, whySentence } from "@/lib/click-op-words";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SignInScreen } from "./Screens";
import { useWrite } from "./useWrite";
import PressRefusal from "./PressRefusal";

/**
 * A click op's driver run in its pane (AFK-10220, the click ops design's
 * desk-starting, desk-away, desk-doing, desk-done and desk-stopped-you
 * boards, and AFK-10222's desk-stopped-press): a state band saying where afk's browser has got to, the sign-in
 * line while one waits, a line and a still per press, and the presses
 * the state leaves to the person (Stop while afk does it; *Open the
 * sign-in*, *Try again* and Do it myself once it has stopped). Every line
 * here is afk's own: each press's words come from the press itself, and
 * the account from afk's own reading. While the sign-in waits, the run's
 * approver signs in on the driver's screen right here (AFK-10221,
 * desk-signin, desk-control, phone-signin); anyone else reads who is
 * signing in in its place, and no screen is drawn for them. A run that
 * signs itself in by device code (AFK-10223, desk-devicecode) has no
 * browser: its band says where the run has got to, and while it waits, the
 * code and the page afk read from the run, with the code's Copy. A
 * Terraform run (AFK-10226, desk-run) lists its steps as afk read them, and
 * one stopped on its plan (desk-stopped-plan) lists the plan's changes,
 * each marked where its pinned list names it. One whose
 * sign-in hands a code back (AFK-11666, Google's) shows its approver the
 * page and a field to paste the code into, sent once to the run alone.
 */

/** A run's state band: its tone, its glyph, its lead words and what follows them. */
function band(run: ClickOpRun, clickOp: ClickOp, approvedBy: string, youId: string | null): { tone: string; icon: React.ReactNode; lead: string; rest: string } {
  const at = (iso: string | null) => (iso ? momentNearWords(iso) : "");
  const approved = `Approved by ${approvedBy}${clickOp.approved ? ` at ${at(clickOp.approved.at)}` : ""}.`;
  if (clickOp.signIn.kind === "device_code") return runBand(run, clickOp, approved, youId, at);
  switch (run.state) {
    case "starting":
      return { tone: "bg-primary-soft text-primary", icon: <LoaderCircle aria-hidden className="size-3.5 shrink-0 animate-spin" />, lead: "Starting afk's browser.", rest: `${approved} ${clickOp.platform}'s sign-in opens in a moment.` };
    case "signing_in":
      return screenSignInBand(run, youId, at);
    case "doing":
      return { tone: "bg-primary-soft text-primary", icon: <LoaderCircle aria-hidden className="size-3.5 shrink-0 animate-spin" />, lead: "afk is doing it.", rest: approved };
    case "done":
      return { tone: "bg-success-soft text-success", icon: <CircleCheck aria-hidden className="size-3.5 shrink-0" />, lead: `Done at ${at(run.endedAt)}.`, rest: run.result ?? "" };
    case "unchecked":
      return { tone: "bg-warning-soft text-warning", icon: <CircleAlert aria-hidden className="size-3.5 shrink-0" />, lead: "Not done yet.", rest: `${run.why ?? ""}${run.result ? ` afk's browser said: ${run.result}` : ""}` };
    case "away":
      return { tone: "bg-warning-soft text-warning", icon: <Hand aria-hidden className="size-3.5 shrink-0" />, lead: "Waiting for your sign-in.", rest: `${approved} Nobody signed in by ${at(run.signInUntil ?? run.endedAt)}, so afk closed the browser. Your approval stands.` };
    case "stopped":
      if (run.stopped === "press") {
        return {
          tone: "bg-destructive-soft text-destructive",
          icon: <CircleStop aria-hidden className="size-3.5 shrink-0" />,
          lead: `Stopped at ${at(run.endedAt)}.`,
          rest: "afk's judge refused a press, so afk stopped before making it.",
        };
      }
      if (run.stopped === "account") {
        return {
          tone: "bg-destructive-soft text-destructive",
          icon: <CircleStop aria-hidden className="size-3.5 shrink-0" />,
          lead: `Stopped at ${at(run.endedAt)}.`,
          rest: run.accountFound
            ? `${clickOp.platform} showed ${run.accountFound} signed in, not ${clickOp.account}, so afk pressed nothing and closed the browser.`
            : `afk couldn't read which account signed in on ${clickOp.platform}, so it pressed nothing and closed the browser.`,
        };
      }
      return { tone: "bg-destructive-soft text-destructive", icon: <CircleStop aria-hidden className="size-3.5 shrink-0" />, lead: `Stopped by ${stopperWords(run, youId)} at ${at(run.endedAt)}.`, rest: "afk closed the browser at once." };
    case "refused":
      return { tone: "bg-warning-soft text-warning", icon: <CircleAlert aria-hidden className="size-3.5 shrink-0" />, lead: "afk's browser didn't start.", rest: whySentence(run.why) };
    case "lost":
      return { tone: "bg-warning-soft text-warning", icon: <CircleAlert aria-hidden className="size-3.5 shrink-0" />, lead: "afk's browser ended before it finished.", rest: lostRest(run) };
  }
}

/** The band while afk waits for the approver: their sign-in, or a check mid-act, which hands the screen back as a sign-in does, in words of its own (AFK-11816, row P5). */
function screenSignInBand(run: ClickOpRun, youId: string | null, at: (iso: string | null) => string): { tone: string; icon: React.ReactNode; lead: string; rest: string } {
  const yours = !!youId && run.approver.id === youId;
  const lead = run.check ? (yours ? "Waiting for you to pass a check" : `Waiting for ${run.approver.name} to pass a check`) : yours ? "Waiting for your sign-in" : `Waiting for ${run.approver.name}'s sign-in`;
  return { tone: "bg-warning-soft text-warning", icon: <Hand aria-hidden className="size-3.5 shrink-0" />, lead, rest: run.signInUntil ? `until ${at(run.signInUntil)}.` : "." };
}

/**
 * What a lost run's band says after its lead: why, where afk ended it idle
 * and signed out first (AFK-11406), its sign-out read below the band; an end
 * under the run says only what stays done.
 */
function lostRest(run: ClickOpRun): string {
  const kept = "What it did before then stays done.";
  if (run.signedOut === null || !run.why) return kept;
  return `${whySentence(run.why)} ${kept}`;
}

/** A Terraform run's band where it differs from any device-code run's (AFK-10226): planning or applying, applied, or stopped on its plan. */
function terraformBand(run: ClickOpRun, clickOp: ClickOp, approved: string, at: (iso: string | null) => string): { tone: string; icon: React.ReactNode; lead: string; rest: string } | null {
  const expected = clickOp.terraform?.expected;
  if (run.state === "doing") {
    return { tone: "bg-primary-soft text-primary", icon: <LoaderCircle aria-hidden className="size-3.5 shrink-0 animate-spin" />, lead: run.plan?.applying ? "afk is applying it." : "afk is planning it.", rest: approved };
  }
  if (run.state === "done") {
    return { tone: "bg-success-soft text-success", icon: <CircleCheck aria-hidden className="size-3.5 shrink-0" />, lead: `Applied at ${at(run.plan?.applied ?? run.endedAt)}.`, rest: `Signed in as ${run.accountFound ?? clickOp.account}, afk applied the plan that matched ${expected}.` };
  }
  if (run.stopped !== "plan") return null;
  return { tone: "bg-destructive-soft text-destructive", icon: <CircleStop aria-hidden className="size-3.5 shrink-0" />, lead: `Stopped at ${at(run.endedAt)}.`, rest: "The plan didn't match the pinned change, so afk applied nothing." };
}

/** A device-code run's state band (AFK-10223, desk-devicecode): its own words, since no browser of afk's is in it. */
function runBand(run: ClickOpRun, clickOp: ClickOp, approved: string, youId: string | null, at: (iso: string | null) => string): { tone: string; icon: React.ReactNode; lead: string; rest: string } {
  const script = clickOp.run?.path ?? "the script";
  const tf = clickOp.terraform && terraformBand(run, clickOp, approved, at);
  if (tf) return tf;
  switch (run.state) {
    case "starting":
      // A `why` on a run still starting is its wait for its cell (AFK-11330), in the run's own words.
      if (run.why) return { tone: "bg-primary-soft text-primary", icon: <LoaderCircle aria-hidden className="size-3.5 shrink-0 animate-spin" />, lead: "Waiting for the cell.", rest: `${approved} ${run.why}` };
      return { tone: "bg-primary-soft text-primary", icon: <LoaderCircle aria-hidden className="size-3.5 shrink-0 animate-spin" />, lead: "Starting afk's run.", rest: `${approved} The sign-in ${shownWord(clickOp)} shows in a moment.` };
    case "signing_in":
      return signingInBand(run, at);
    case "doing":
      return { tone: "bg-primary-soft text-primary", icon: <LoaderCircle aria-hidden className="size-3.5 shrink-0 animate-spin" />, lead: `Signed in as ${run.accountFound ?? clickOp.account}.`, rest: `afk is running ${script}.` };
    case "done":
      return { tone: "bg-success-soft text-success", icon: <CircleCheck aria-hidden className="size-3.5 shrink-0" />, lead: `Done at ${at(run.endedAt)}.`, rest: `Signed in as ${run.accountFound ?? clickOp.account}, afk ran ${script} and it ended with exit 0.` };
    case "unchecked":
      return { tone: "bg-warning-soft text-warning", icon: <CircleAlert aria-hidden className="size-3.5 shrink-0" />, lead: "Not done yet.", rest: run.why ?? "" };
    case "away":
      return { tone: "bg-warning-soft text-warning", icon: <Smartphone aria-hidden className="size-3.5 shrink-0" />, lead: "Waiting for your sign-in.", rest: `${approved} Nobody ${handWord(run)} the code by ${at(run.device?.until ?? run.endedAt)}, so afk ended the run. Your approval stands.` };
    case "stopped":
      if (run.stopped === "account") {
        return {
          tone: "bg-destructive-soft text-destructive",
          icon: <CircleStop aria-hidden className="size-3.5 shrink-0" />,
          lead: `Stopped at ${at(run.endedAt)}.`,
          rest: run.accountFound
            ? `${clickOp.platform} signed in ${run.accountFound}, not ${clickOp.account}, so afk ran nothing and ended the run.`
            : `afk couldn't read which account signed in on ${clickOp.platform}, so it ran nothing and ended the run.`,
        };
      }
      return { tone: "bg-destructive-soft text-destructive", icon: <CircleStop aria-hidden className="size-3.5 shrink-0" />, lead: `Stopped by ${stopperWords(run, youId)} at ${at(run.endedAt)}.`, rest: "afk ended the run at once, and the sign-in with it." };
    case "refused":
      return { tone: "bg-warning-soft text-warning", icon: <CircleAlert aria-hidden className="size-3.5 shrink-0" />, lead: "afk's run didn't go ahead.", rest: whySentence(run.why) };
    case "lost":
      return { tone: "bg-warning-soft text-warning", icon: <CircleAlert aria-hidden className="size-3.5 shrink-0" />, lead: "afk's run ended before it finished.", rest: whySentence(run.why) };
  }
}

/** A run's band while it signs in: waiting on the person, or, once a code-back run's code went (AFK-11666), signing in. */
function signingInBand(run: ClickOpRun, at: (iso: string | null) => string): { tone: string; icon: React.ReactNode; lead: string; rest: string } {
  const device = run.device;
  if (device?.codeSentAt) return { tone: "bg-primary-soft text-primary", icon: <LoaderCircle aria-hidden className="size-3.5 shrink-0 animate-spin" />, lead: "Signing in.", rest: `afk handed the code to the run at ${at(device.codeSentAt)}.` };
  return { tone: "bg-warning-soft text-warning", icon: <Smartphone aria-hidden className="size-3.5 shrink-0" />, lead: "Waiting for your sign-in.", rest: device?.until ? `The ${device.code === null ? "sign-in" : "code"} works until ${at(device.until)}.` : "" };
}

/** What a starting run's sign-in shows first: a code-back run's link (AFK-11666), any other's code. */
const shownWord = (clickOp: ClickOp): string => (handsCodeBack(clickOp) ? "link" : "code");

/** What nobody did with the code of a run left away: pasted it, for a code-back run's (AFK-11666), or entered it. */
const handWord = (run: ClickOpRun): string => (run.device?.code === null ? "pasted" : "entered");

/** A device-code run's sign-in while it waits on one, or null. */
function signInWaiting(run: ClickOpRun, clickOp: ClickOp): NonNullable<ClickOpRun["device"]> | null {
  if (run.state !== "signing_in" || clickOp.signIn.kind !== "device_code") return null;
  return run.device ?? null;
}

/** The sign-in a run waits on (desk-devicecode): its code to enter at the page, or, a code-back run's (AFK-11666), its page and the field for the code it hands back. */
function RunSignIn({ todo, run, clickOp, mine, onChange }: { todo: Todo; run: ClickOpRun; clickOp: ClickOp; mine: boolean; onChange: () => unknown }) {
  const device = signInWaiting(run, clickOp);
  if (!device) return null;
  if (device.code === null) return <CodeBack todo={todo} run={{ ...run, device }} clickOp={clickOp} mine={mine} onChange={onChange} />;
  return <DeviceCode run={{ ...run, device: { ...device, code: device.code } }} clickOp={clickOp} />;
}

/**
 * The code and the page a device-code run's sign-in shows (desk-devicecode):
 * the page as afk read it from the run and checked it against its
 * provider's own, the code at 20 px in mono with its Copy, and the line
 * saying how long afk uses the sign-in.
 */
function DeviceCode({ run, clickOp }: { run: ClickOpRun & { device: NonNullable<ClickOpRun["device"]> & { code: string } }; clickOp: ClickOp }) {
  const [copied, setCopied] = useState(false);
  const page = run.device.link.replace(/^https?:\/\//, "");
  return (
    <div className="flex flex-col gap-3 rounded-md border border-border px-3.5 py-3">
      <p className="text-sm leading-relaxed">
        On your phone or computer, open{" "}
        <a href={run.device.link} target="_blank" rel="noreferrer" className="font-medium text-primary underline underline-offset-2 [overflow-wrap:anywhere]">
          {page}
        </a>{" "}
        and enter this code.
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <span className="font-mono text-xl tracking-[0.12em] [overflow-wrap:anywhere]">{run.device.code}</span>
        <Button size="sm" variant="outline" className="max-sm:min-h-11" aria-label={copied ? "Copied the code" : "Copy the code"} onClick={() => void navigator.clipboard?.writeText(run.device.code).then(() => setCopied(true))}>
          {copied ? <Check aria-hidden className="size-3.5" /> : <Copy aria-hidden className="size-3.5" />}
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      <p className="flex items-start gap-2 text-sm">
        <KeyRound aria-hidden className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
        <span>
          <span className="font-semibold">Sign in as {clickOp.account}.</span> afk uses the sign-in for this one run, an hour at most, and keeps nothing of it.
        </span>
      </p>
    </div>
  );
}

/** One step of a Terraform run (desk-run): done, under way or failed, its words, and when afk read it. */
function Step({ at, state, children }: { at: string | null; state: "done" | "going" | "bad"; children: React.ReactNode }) {
  return (
    <li className="flex items-center gap-2 py-1 text-sm">
      {state === "done" ? (
        <Check aria-hidden className="size-3.5 shrink-0 text-success" />
      ) : state === "going" ? (
        <LoaderCircle aria-hidden className="size-3.5 shrink-0 animate-spin text-primary" />
      ) : (
        <CircleAlert aria-hidden className="size-3.5 shrink-0 text-destructive" />
      )}
      <span className={`min-w-0 flex-1 break-words ${state === "going" ? "text-primary" : ""}`}>{children}</span>
      {at && (
        <span className="shrink-0 font-mono text-2xs text-muted-foreground" title={momentWords(at)}>
          {momentNearWords(at)}
        </span>
      )}
    </li>
  );
}

/** A Terraform run's steps as afk read them (AFK-10226, desk-run): signed in, planned, matched to the pin, applying, applied, and the fresh plan after it. */
function PlanSteps({ plan, run, clickOp, mine }: { plan: ClickOpPlanReading; run: ClickOpRun; clickOp: ClickOp; mine: boolean }) {
  const live = run.state === "doing";
  const signedIn = `${mine ? "You" : run.approver.name} signed in as ${run.accountFound ?? clickOp.account}`;
  return (
    <ul aria-label="The run's steps" className="flex flex-col">
      {planSteps(plan, live, signedIn).map((s) => (
        <Step key={s.text} at={s.at} state={s.state}>
          {s.text}
        </Step>
      ))}
    </ul>
  );
}

interface StepRow {
  at: string | null;
  state: "done" | "going" | "bad";
  text: string;
}

/** The steps a reading has reached, in order: each a line, its time and whether it went well. */
function planSteps(plan: ClickOpPlanReading, live: boolean, signedIn: string): StepRow[] {
  const said = (at: string, good: boolean, yes: string, no: string): StepRow => ({ at, state: good ? "done" : "bad", text: good ? yes : no });
  const rows: (StepRow | null)[] = [
    plan.signedIn ? { at: plan.signedIn, state: "done", text: signedIn } : null,
    plan.planned ? { at: plan.planned.at, state: "done", text: `Planned: ${planCountWords(plan.planned.lines)}` } : live ? { at: null, state: "going", text: "Planning" } : null,
    plan.matched && said(plan.matched.at, plan.matched.match, "The plan matches the pinned change", "The plan doesn't match the pinned change"),
    appliedStep(plan, live),
    plan.verified && said(plan.verified.at, plan.verified.clean, "A fresh plan changes nothing", "A fresh plan still changes something"),
  ];
  return rows.filter((r): r is StepRow => r !== null);
}

/** Applied, applying while the run lives, or an apply that started and didn't finish. */
function appliedStep(plan: ClickOpPlanReading, live: boolean): StepRow | null {
  if (plan.applied) return { at: plan.applied, state: "done", text: "Applied" };
  if (!plan.applying) return null;
  return { at: plan.applying, state: live ? "going" : "bad", text: live ? "Applying" : "The apply didn't finish" };
}

/** A Terraform run's own part of the pane (AFK-10226): its steps, or, stopped on its plan, the plan's changes. */
function TerraformRun({ run, clickOp, mine }: { run: ClickOpRun; clickOp: ClickOp; mine: boolean }) {
  if (!clickOp.terraform || !run.plan) return null;
  if (run.stopped !== "plan") return <PlanSteps plan={run.plan} run={run} clickOp={clickOp} mine={mine} />;
  return run.plan.planned ? <StoppedPlan planned={run.plan.planned} /> : null;
}

/** A plan that didn't match its pin (AFK-10226, desk-stopped-plan): each change it made, marked where the pin names it, then each pinned change it didn't make. */
function StoppedPlan({ planned }: { planned: NonNullable<ClickOpPlanReading["planned"]> }) {
  const rows = [
    ...planned.lines.map((l) => ({ line: l.line, good: l.pinned, tag: l.pinned ? "pinned and planned" : "planned, not pinned" })),
    ...planned.missing.map((line) => ({ line, good: false, tag: "pinned, not planned" })),
  ];
  return (
    <section aria-label="The plan" className="flex flex-col gap-1">
      <h3 className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">
        The plan · {planned.lines.length} change{planned.lines.length === 1 ? "" : "s"}
      </h3>
      <ul className="flex flex-col overflow-hidden rounded-md border border-border">
        {rows.map((r, i) => (
          <li key={i} className={`flex items-center gap-2 border-b border-border px-3 py-2 last:border-b-0 max-sm:flex-wrap ${r.good ? "" : "bg-destructive-soft"}`}>
            {r.good ? <Check aria-hidden className="size-3.5 shrink-0 text-success" /> : <CircleStop aria-hidden className="size-3.5 shrink-0 text-destructive" />}
            <span className="min-w-0 flex-1 font-mono text-xs [overflow-wrap:anywhere]">{r.line}</span>
            <span className={`shrink-0 text-2xs ${r.good ? "text-muted-foreground" : "text-destructive"}`}>{r.tag}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * A code-back run's sign-in (AFK-11666): to its approver, the page afk read
 * from the run, its host named and its whole link opened, and a field for
 * the code the page shows, sent once; to anyone else, whose sign-in it is.
 * Once sent, the band says so, and nothing of the code is drawn again.
 */
function CodeBack({ todo, run, clickOp, mine, onChange }: { todo: Todo; run: ClickOpRun & { device: NonNullable<ClickOpRun["device"]> }; clickOp: ClickOp; mine: boolean; onChange: () => unknown }) {
  const send = useWrite("POST", `/api/todos/${encodeURIComponent(todo.ref)}/click-op/code`, todo.productId);
  const [code, setCode] = useState("");
  const [sending, setSending] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  if (run.device.codeSentAt) return null;
  if (!mine) return <p className="text-sm text-muted-foreground">Waiting for {run.approver.name} to sign in as {clickOp.account} and paste the code.</p>;
  const url = new URL(run.device.link);
  const page = `${url.host}${url.pathname}`;

  async function pressSend() {
    if (!send || !code.trim()) return;
    setSending(true);
    setRefused(null);
    try {
      const res = await send<{ error?: string }>({ body: { code: code.trim() } });
      if (!res.ok) setRefused(res.line);
      else setCode("");
      await onChange();
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="flex flex-col gap-3 rounded-md border border-border px-3.5 py-3">
      <p className="text-sm leading-relaxed">
        Open{" "}
        <a href={run.device.link} target="_blank" rel="noreferrer" className="font-medium text-primary underline underline-offset-2 [overflow-wrap:anywhere]">
          {page}
        </a>
        , sign in as {clickOp.account}, and paste the code it shows you here.
      </p>
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void pressSend();
        }}
      >
        <label htmlFor={`code-${run.id}`} className="sr-only">
          Sign-in code
        </label>
        <Input id={`code-${run.id}`} value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" spellCheck={false} placeholder="Sign-in code" className="min-w-0 flex-1 basis-60 font-mono" />
        <Button type="submit" size="sm" className="max-sm:min-h-11" disabled={!send || sending || !code.trim()} focusableWhenDisabled>
          {sending ? "Sending…" : "Send code"}
        </Button>
      </form>
      {refused && (
        <p role="alert" className="text-sm text-destructive">
          {refused}
        </p>
      )}
      <p className="flex items-start gap-2 text-sm">
        <KeyRound aria-hidden className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
        <span>
          <span className="font-semibold">Sign in as {clickOp.account}.</span> afk hands the code to this one run, which uses the sign-in for an hour at most, and keeps nothing of either.
        </span>
      </p>
    </div>
  );
}

/** Who pressed Stop, as the reader reads it: "you" where it was them. */
function stopperWords(run: ClickOpRun, youId: string | null): string {
  if (!run.stoppedBy || (youId && run.stoppedBy.id === youId)) return "you";
  return run.stoppedBy.name;
}

/** Whether afk signed out of the platform as the run ended, in words; null where nothing was signed in or it hasn't ended. */
function signedOutWords(run: ClickOpRun, clickOp: ClickOp): string | null {
  if (run.signedOut === null || run.state === "away" || run.state === "refused" || clickOp.signIn.kind === "device_code") return null;
  return run.signedOut ? `afk signed out of ${clickOp.platform}.` : `afk couldn't sign out of ${clickOp.platform}: sign out of ${clickOp.account} there yourself.`;
}

/** A line's words: the sign-in's, a check's and its hand back (AFK-11816, row P5), or a press's own. */
function pressWords(press: ClickOpPress, mine: boolean, approver: string, platform: string): string {
  if (press.kind === "signed_in") return `${mine ? "You" : approver} signed in as ${press.line}`;
  if (press.kind === "check") return `${platform} showed a check from ${press.line}, so afk handed ${mine ? "you" : approver} the screen`;
  if (press.kind === "checked") return `${mine ? "You" : approver} passed the check, still signed in as ${press.line}`;
  return press.line;
}

/** One line of a run: its time, its still or why there is none, and afk's words for it. */
function PressLine({ press, mine, approver, ended, platform }: { press: ClickOpPress; mine: boolean; approver: string; ended: boolean; platform: string }) {
  const words = pressWords(press, mine, approver, platform);
  return (
    <li className="flex items-center gap-3 border-b border-border py-2 last:border-b-0 max-sm:items-start">
      <span className="w-10 shrink-0 font-mono text-2xs text-muted-foreground" title={momentWords(press.at)}>
        {momentNearWords(press.at)}
      </span>
      {press.assetId ? (
        <a
          href={`/api/assets/${encodeURIComponent(press.assetId)}`}
          target="_blank"
          rel="noreferrer"
          aria-label={`Open the still: ${momentNearWords(press.at)}, ${words}`}
          className="block h-12 w-[4.75rem] shrink-0 overflow-hidden rounded border border-border bg-card"
        >
          <img src={`/api/assets/${encodeURIComponent(press.assetId)}`} alt="" className="size-full object-cover object-top" />
        </a>
      ) : (
        <span role="img" aria-label="No still" className="grid h-12 w-[4.75rem] shrink-0 place-items-center rounded border border-border bg-secondary text-muted-foreground">
          <ImageOff aria-hidden className="size-3.5" />
        </span>
      )}
      <span className="flex min-w-0 flex-col text-sm">
        <span className="break-words">{words}</span>
        {(press.kind === "signed_in" || press.kind === "check") && <small className="text-xs text-muted-foreground">No still while {mine ? "you" : approver} had control</small>}
        {press.kind === "press" && !press.assetId && !ended && <small className="text-xs text-muted-foreground">The still is on the way</small>}
      </span>
    </li>
  );
}

/** The press afk's judge refused (desk-stopped-press): its still, what it would have pressed on which page, for which account, and why. */
function RefusedPress({ press, clickOp }: { press: ClickOpPress; clickOp: ClickOp }) {
  return (
    <section aria-label="The refused press" className="flex flex-col gap-2">
      <h3 className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">The refused press</h3>
      <div className="flex items-start gap-3 max-sm:flex-col">
        {press.assetId ? (
          <a
            href={`/api/assets/${encodeURIComponent(press.assetId)}`}
            target="_blank"
            rel="noreferrer"
            aria-label={`Open the still of the page: ${press.pageTitle ?? press.line}`}
            className="block h-24 w-36 shrink-0 overflow-hidden rounded border border-border bg-card"
          >
            <img src={`/api/assets/${encodeURIComponent(press.assetId)}`} alt="" className="size-full object-cover object-top" />
          </a>
        ) : (
          <span role="img" aria-label="No still" className="grid h-24 w-36 shrink-0 place-items-center rounded border border-border bg-secondary text-muted-foreground">
            <ImageOff aria-hidden className="size-4" />
          </span>
        )}
        <div className="flex min-w-0 flex-col gap-2 text-sm">
          <p className="break-words">
            <span className="font-semibold">{press.line}</span>
            {press.pageTitle ? `, on ${clickOp.platform}'s page ${press.pageTitle}` : press.pageUrl ? `, on ${press.pageUrl}` : ""}, for the account{" "}
            <span className="font-semibold">{clickOp.account}</span>.
          </p>
          {press.reason && <p className="break-words">{press.reason}</p>}
        </div>
      </div>
    </section>
  );
}

export default function ClickOpRunView({
  todo,
  run,
  youId,
  steers,
  onMyself,
  onChange,
}: {
  todo: Todo & { clickOp: ClickOp };
  run: ClickOpRun;
  youId: string | null;
  steers: boolean;
  onMyself: () => void;
  /** The run moved: read it again now. Stopping… or Starting… stands until that read lands (AFK-11246). */
  onChange: () => unknown;
}) {
  const clickOp = todo.clickOp;
  const mine = !!youId && run.approver.id === youId;
  const approvedBy = clickOp.approved ? (clickOp.approved.by.id === youId ? "you" : clickOp.approved.by.name) : mine ? "you" : run.approver.name;
  const b = band(run, clickOp, approvedBy, youId);
  const stop = useWrite("POST", `/api/todos/${encodeURIComponent(todo.ref)}/click-op/stop`, todo.productId);
  const start = useWrite("POST", `/api/todos/${encodeURIComponent(todo.ref)}/click-op/start`, todo.productId);
  const [pressing, setPressing] = useState<"stop" | "start" | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  const live = run.state === "starting" || run.state === "signing_in" || run.state === "doing";
  const refusedPress = run.state === "stopped" && run.stopped === "press" ? (run.presses.findLast((p) => p.verdict === "refused") ?? null) : null;
  const presses = run.presses.filter((p) => p !== refusedPress);
  const stoppedByYou = run.state === "stopped" && run.stopped === "you";
  const ended = !live;
  const out = signedOutWords(run, clickOp);

  async function pressStop() {
    if (!stop) return;
    setPressing("stop");
    setRefused(null);
    try {
      const res = await stop<{ error?: string }>({ body: {} });
      if (!res.ok) setRefused(res.line);
      await onChange();
    } finally {
      setPressing(null);
    }
  }

  async function pressStart() {
    if (!start) return;
    setPressing("start");
    setRefused(null);
    try {
      const res = await start<{ error?: string }>({ body: {} });
      if (!res.ok) setRefused(res.line);
      await onChange();
    } finally {
      setPressing(null);
    }
  }

  // A refused run offers Try again only where its refusal invites one (AFK-12288).
  const startable = !!start && (run.state !== "refused" || refusalRetries(run));
  const presented = presses.length > 0;
  const listHeading = stoppedByYou ? `Done before ${stopperWords(run, youId)} stopped it` : refusedPress ? "Done before it stopped" : "Presses";

  return (
    <div className="flex flex-col gap-3">
      <div className={`flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md px-3 py-2.5 ${b.tone}`}>
        <p role="status" className="flex min-w-0 flex-1 basis-60 items-start gap-2 text-sm">
          <span className="mt-0.5">{b.icon}</span>
          <span className="min-w-0">
            <span className="font-semibold">{b.lead}</span> <span className="text-foreground">{b.rest}</span>
          </span>
        </p>
        {live && steers && stop && (
          <Button size="sm" variant="outline" className="border-destructive text-destructive hover:bg-destructive-soft max-sm:min-h-11" disabled={pressing !== null} focusableWhenDisabled onClick={() => void pressStop()}>
            <CircleStop aria-hidden className="size-3.5" />
            {pressing === "stop" ? "Stopping…" : "Stop"}
          </Button>
        )}
      </div>
      <RunSignIn todo={todo} run={run} clickOp={clickOp} mine={mine} onChange={onChange} />
      {(run.state === "starting" || run.state === "signing_in") && clickOp.signIn.kind === "screen" && <SignInBlock run={run} clickOp={clickOp} mine={mine} />}
      <TerraformRun run={run} clickOp={clickOp} mine={mine} />
      <RunOutput output={shownOutput(run, clickOp)} />
      {refusedPress && <RefusedPress press={refusedPress} clickOp={clickOp} />}
      {presented && (
        <section aria-label={listHeading} className="flex flex-col gap-1">
          <h3 className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">
            {listHeading} · {presses.length}
          </h3>
          <ol className="flex flex-col">
            {presses.map((p) => (
              <PressLine key={p.id} press={p} mine={mine} approver={run.approver.name} ended={ended} platform={clickOp.platform} />
            ))}
          </ol>
          {live && <p className="text-xs leading-normal text-muted-foreground">Stop closes afk&apos;s browser at once; what afk has done by then stays done.</p>}
          {(stoppedByYou || refusedPress) && <p className="text-xs leading-normal text-muted-foreground">afk undoes nothing done before the stop.</p>}
        </section>
      )}
      {out && <p className="text-xs leading-normal text-muted-foreground">{out}</p>}
      {ended && run.state !== "done" && steers && <EndedPresses run={run} clickOp={clickOp} startable={startable} starting={pressing === "start"} busy={pressing !== null} onStart={() => void pressStart()} onMyself={onMyself} />}
      <PressRefusal line={refused} />
    </div>
  );
}

/** What an ended run leaves the person (AFK-11330, AFK-12288): Try again, or Open the sign-in once nobody signed in, where a start can pass, and Do it myself. */
function EndedPresses({ run, clickOp, startable, starting, busy, onStart, onMyself }: { run: ClickOpRun; clickOp: ClickOp; startable: boolean; starting: boolean; busy: boolean; onStart: () => void; onMyself: () => void }) {
  return (
    <div className="flex flex-col gap-2">
      <div role="group" aria-label="What you can do with this click op" className="flex flex-wrap items-center gap-2">
        {startable && (
          <Button className="max-sm:min-h-11 max-sm:flex-1" disabled={busy} focusableWhenDisabled onClick={onStart}>
            {starting ? "Starting…" : run.state === "away" ? "Open the sign-in" : "Try again"}
          </Button>
        )}
        <Button variant="outline" className="max-sm:min-h-11 max-sm:flex-1" onClick={onMyself}>
          Do it myself
        </Button>
      </div>
      {startable && <p className="text-xs leading-normal text-muted-foreground">{againNote(run, clickOp)}</p>}
    </div>
  );
}

/** What a start under an ended run does: a new sign-in once nobody signed in, else a fresh plan, run or browser. */
function againNote(run: ClickOpRun, clickOp: ClickOp): string {
  const byCode = clickOp.signIn.kind === "device_code";
  if (run.state === "away") {
    return byCode
      ? `Open the sign-in starts afk's run again, with a new ${shownWord(clickOp)} to sign in as ${clickOp.account}.`
      : `Open the sign-in starts afk's browser at ${clickOp.platform}'s sign-in again, for you to sign in as ${clickOp.account}.`;
  }
  if (clickOp.terraform) return "Try again plans afresh, with a new code to sign in.";
  return byCode ? `Try again starts afk's run afresh, with a new ${shownWord(clickOp)}, and you sign in again.` : "Try again opens afk's browser afresh, and you sign in again.";
}

/**
 * The output a run's pane shows, a Terraform run's without the run's markers. The release
 * before sends no `output` key during a roll, which reads as no output, never as an empty
 * box (AFK-11874).
 */
function shownOutput(run: ClickOpRun, clickOp: ClickOp): string | null {
  const output = run.output ?? null;
  return clickOp.terraform ? terraformOutput(output) : output;
}

/**
 * A run's script output (AFK-10227, desk-run): its last lines, redacted
 * before afk kept them, and nothing before the script prints. Wraps rather
 * than scrolls sideways, so it reads whole on a phone.
 */
function RunOutput({ output }: { output: string | null }) {
  if (output === null) return null;
  return (
    <section aria-label="Output" className="flex flex-col gap-1">
      <h3 className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">Output</h3>
      <pre className="rounded-md border border-border bg-background px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere">{output}</pre>
      <p className="text-xs leading-normal text-muted-foreground">afk keeps these last lines, with secrets taken out, and nothing of the sign-in, which ends with the run.</p>
    </section>
  );
}

/**
 * Where the approver signs in, or passes a check mid-act (AFK-11816, row
 * P5), on the driver's screen; anyone else reads who it waits for, and no
 * screen is drawn for them.
 */
function SignInBlock({ run, clickOp, mine }: { run: ClickOpRun; clickOp: ClickOp; mine: boolean }) {
  if (!mine) {
    // Nobody but the approver sees the screen: afk's server refuses its frames to anyone else, and nothing is drawn here.
    return (
      <p className="flex items-start gap-2 rounded-md border border-border bg-secondary px-3 py-2.5 text-sm">
        <Hand aria-hidden className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
        <span>
          {run.check ? `Waiting for ${run.approver.name} to pass a check.` : `Waiting for ${run.approver.name} to sign in as ${clickOp.account}.`} Only they see afk&apos;s browser until the click op ends; afk keeps nothing of the sign-in.
        </span>
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <p className="flex items-start gap-2 text-sm">
        <KeyRound aria-hidden className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
        {run.check ? (
          <span>
            <span className="font-semibold">Pass the check</span>, then press Hand back. afk presses nothing on a check itself, and reads the account again once you hand back.
          </span>
        ) : (
          <span>
            <span className="font-semibold">Sign in as {clickOp.account}</span>, then press Hand back. afk keeps nothing of your sign-in: the browser and everything in it go when the click op ends.
          </span>
        )}
      </p>
      {run.sessionId && (
        <SignInScreen
          sessionId={run.sessionId}
          starting={run.state === "starting"}
          reach="afk's browser goes only to the hosts under Browser goes to"
          note={run.check ? "Pass the check, then Hand back. afk waits, and presses nothing on it." : `Sign in as ${clickOp.account}, then Hand back. afk waits, and keeps nothing of your sign-in.`}
        />
      )}
    </div>
  );
}
