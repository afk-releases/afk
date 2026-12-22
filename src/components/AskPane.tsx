"use client";

import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { pressFailure } from "@/lib/client-data";
import { Check, CircleAlert, CircleCheck, KeyRound, RotateCcw } from "lucide-react";
import type { AskField, AskOutput, AskStep, AskTick, Todo } from "@/lib/domain/todos";
import { ASK_TICK_BODY_MAX, answersOf, fieldsOf, foldedWords, lineCount, outputMark, outputNames, readStepAnswers, rewriteLine, sentBackWords, standingTicks, stepsOf, stepYoureOn, thenKey, thenOf, tickCount, withWords } from "@/lib/domain/ask-ticks";
import { PLACEHOLDER_OPEN, placeholderKinds } from "@/lib/redaction-mark";
import { askStepsOf, doneWhen, isSentBack, keyStep } from "@/lib/holds";
import { formatDay, untilDay } from "@/lib/scheduled";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { RadioList } from "@/components/ui/radio-list";
import { Segmented } from "@/components/ui/segmented";
import Markdown from "./Markdown";
import { relativeTime } from "./relative-time";
import { AskReasonForm } from "./AskReasonForm";
import { ASK_REASONS, type AskReasonKind } from "./ask-reasons";
import { momentNearWords, momentWords } from "@/lib/moment-words";
import type { You } from "@/lib/you";
import { useYou } from "./you-context";
import { useWrite, type Sender, type Writer } from "./useWrite";
import PressRefusal from "./PressRefusal";

/**
 * An open ask's pane (AFK-684, drawn on AFK-683's canvas, second row). The
 * steps lead, numbered, in body type: they are what the user does, in their
 * own browser, terminal or hand. *Done when* follows, saying what closes it
 * and how afk knows, and under it the ask's outcomes (AFK-864). The body
 * under them is only the why.
 *
 * Done runs the ask's check on the server before it closes. Where it does
 * not pass the ask stays open and the banner says what the check found
 * (*Not there yet*); where the check cannot run it says why and offers
 * *Close anyway*, a second deliberate press (Decided 17). A step that ends
 * in a key takes it in place: a password field and *Save*, which writes it
 * to the Credentials card and closes the ask, so that ask has no Done —
 * unless its key is probed (AFK-920), where Done tries a refused key again.
 * A step that takes answers (AFK-10867) draws each field under its words:
 * a choice, or one line of text. Ticking the step saves its answers, and
 * Done sends what the pane still holds for steps not yet ticked; an ask
 * filed with a plain slot (AFK-1173) reads it as one text field. A box for
 * what a command printed (AFK-10868) is saved only by its step's tick, so
 * Done ticks such a step first; afk takes its secrets out before it keeps
 * it, and the pane names each kind it took out.
 */

/** The answers the pane holds and hasn't saved, by step number and field name (AFK-10867): kept only while the pane is open, never in the browser's storage. */
export type AskDrafts = Record<number, Record<string, string>>;

/** Where the pane sets what saves its outputs by their steps' ticks before Done (AFK-10868): false where a tick was refused, so Done stops. */
export type AskOutputSaver = RefObject<(() => Promise<boolean>) | null>;

/**
 * What the last Done or Save found, for the banner; on an answer refused or
 * missing, the step and field it names (AFK-11610). `failed` is a Done afk
 * refused or never got, its message in `pressFailure`'s words (AFK-11246).
 */
export type AskFinding = { outcome: "not_yet" | "cannot_check" | "failed"; message: string; at: number; step?: number; field?: string };

/**
 * Done, as the pane's primary button and ⋯ Done both press it: a close
 * through the ask's check, or the user's Close anyway. Resolves to what
 * the check found where the ask stayed open, the failure where afk refused
 * the close or never got it, or null once it closed.
 * `writer` is its pane's (`useWriter`).
 */
export async function pressDone(writer: Writer, todo: Pick<Todo, "id" | "productId">, anyway = false, drafts?: AskDrafts): Promise<AskFinding | null> {
  const send = writer("PATCH", `/api/todos/${encodeURIComponent(todo.id)}`, todo.productId);
  if (!send) return null;
  // The answers the pane holds for steps not yet ticked go with Done (AFK-10867), which saves them as the presser's ticks.
  const answers = drafts && Object.keys(drafts).length > 0 ? drafts : null;
  const res = await send<{ error?: string; ask?: Omit<AskFinding, "at"> }>({
    body: { state: "closed", outcome: "done", ...(anyway ? { anyway: true } : {}), ...(answers ? { answers } : {}) },
  });
  if (res.ok) return null;
  if (res.data.ask) return { ...res.data.ask, at: Date.now() };
  return { outcome: "failed", message: pressFailure("Couldn't close it", res), at: Date.now() };
}

/**
 * The pane's primary button on an open ask with no paste step: the first of
 * its outcomes. Once every step is ticked it takes the primary fill
 * (`allTicked`, AFK-10866), the one press left; ticking the last step
 * closes nothing by itself.
 */
export function AskDoneButton({ busy, onDone, allTicked = false }: { busy: boolean; onDone: () => void; allTicked?: boolean }) {
  return (
    <Button
      size="sm"
      onClick={onDone}
      disabled={busy}
      className={`gap-1.5 max-sm:min-h-11 ${allTicked ? "" : "bg-primary-soft text-primary hover:bg-primary-soft"}`}
      title="Done — afk runs the ask's check first, and closes it only if it passes"
    >
      <CircleCheck className="size-3.5" aria-hidden />
      {busy ? "Checking…" : "Done"}
    </Button>
  );
}

/**
 * Whether an ask's key is tried with its provider (AFK-920). Such a paste
 * ask keeps Done: a key the provider refused stays saved, and Done tries it
 * again once the account is put right, without a new key.
 */
function probes(todo: Pick<Todo, "holdCheck">): boolean {
  return todo.holdCheck?.kind === "credential" && !!todo.holdCheck.probe;
}

/** Whether every one of an ask's steps is ticked (AFK-10866), which gives Done the primary fill. */
export function allTicked(todo: Todo): boolean {
  const { done, of } = tickCount(todo);
  return of > 0 && done === of;
}

/**
 * An open ask's outcomes (AFK-864), one row at the bottom of its steps,
 * under *Done when*: Done (none on a paste ask, whose Save closes it, unless its
 * key is probed), Can't
 * do this…, Send as work…, Won't do…. The three with a reason open
 * it inline under the row — the same field ⋯'s popover holds. A sent-back
 * ask offers no Can't do this…: it already went back. On a phone the row
 * wraps, at 44pt.
 */
export function AskOutcomes({
  todo,
  busy,
  onDone,
  guest = false,
  sendBackAt = 0,
}: {
  todo: Todo;
  busy: boolean;
  onDone: () => void;
  /** A Guest it is assigned to (AFK-14304): Done and Can't do this… alone, since declining it or sending it as work stays with its Admins. */
  guest?: boolean;
  /** When the state control's Blocked on afk was last picked (AFK-14300): it opens Can't do this… here, the one form for it. */
  sendBackAt?: number;
}) {
  const [open, setOpen] = useState<AskReasonKind | null>(null);
  useEffect(() => {
    if (sendBackAt > 0 && !isSentBack(todo)) setOpen("sendback");
    // Each pick opens it once; the ask's own changes leave it as it is.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sendBackAt]);
  const all: AskReasonKind[] = isSentBack(todo) ? ["handback", "decline"] : ["sendback", "handback", "decline"];
  const kinds = guest ? all.filter((k) => k === "sendback") : all;
  return (
    <div className="mt-3">
      <div role="group" aria-label="What you can do with this ask" className="flex flex-wrap items-center gap-1.5">
        {(!keyStep(todo) || probes(todo)) && <AskDoneButton busy={busy} onDone={onDone} allTicked={allTicked(todo)} />}
        {kinds.map((kind) => (
          <Button
            key={kind}
            size="sm"
            variant={open === kind ? "secondary" : "outline"}
            className="max-sm:min-h-11"
            aria-expanded={open === kind}
            title={ASK_REASONS[kind].title}
            onClick={() => setOpen(open === kind ? null : kind)}
          >
            {ASK_REASONS[kind].label}
          </Button>
        ))}
      </div>
      {open && (
        <div className="mt-2 rounded-md border border-border bg-background p-3">
          <AskReasonForm key={open} kind={open} todo={todo} onSent={() => setOpen(null)} onCancel={() => setOpen(null)} />
        </div>
      )}
    </div>
  );
}

/**
 * A sent-back ask's line under the byline (AFK-864), in the info register:
 * where it went, when, the step it went wrong at (AFK-10869), the user's
 * reason, and what brings it back. Where they sent what the command printed,
 * `output` is it as the pane's read gave it, redacted, and a line under says
 * how long it was and names what afk took out, so they can judge whether to
 * rotate.
 */
export function AskSentBackLine({ todo, output }: { todo: Todo; output?: string }) {
  if (!isSentBack(todo)) return null;
  return (
    <>
      <p className="mt-0.5 text-xs leading-normal text-info">
        <span className="font-medium">
          Sent back to the ops manager{" "}
          <span title={momentWords(todo.sentBackAt!)}>{relativeTime(todo.sentBackAt!)}</span>
          {todo.sentBackStep !== null && `, at step ${todo.sentBackStep}`}
        </span>
        {todo.sentBackReason ? `: ${todo.sentBackReason}.` : "."} It comes back to your Inbox once the ops manager rewrites the {todo.clickOp ? "click op" : "steps"}.
        {output && ` What it printed went with it: ${outputMark(output)}.`}
      </p>
      {output && <TakenOut text={output} />}
    </>
  );
}

/** What afk took out of what a command printed before sending it back (AFK-10869), so the person can judge whether to rotate; nothing where it took nothing. */
function TakenOut({ text }: { text: string }) {
  const taken = takenLine(text, "sending");
  if (!taken) return null;
  return (
    <p className="mt-0.5 flex items-start gap-1.5 text-xs leading-normal text-warning">
      <CircleAlert aria-hidden className="mt-0.5 size-3 shrink-0" />
      <span>{taken}</span>
    </p>
  );
}

/** What Done or Save found, just above the outcomes, where Done was pressed: *Not there yet*, or why the check could not run, with Close anyway. */
export function AskFindingBanner({
  finding,
  closing,
  onCloseAnyway,
}: {
  finding: AskFinding;
  closing: boolean;
  onCloseAnyway: () => void;
}) {
  const notYet = finding.outcome === "not_yet";
  // A Done that failed reads where the check's finding would (AFK-11246): no check ran, so nothing to close on your word.
  if (finding.outcome === "failed") return <PressRefusal line={finding.message} className="mt-2 text-sm" />;
  return (
    <div role="status" className="mt-2 flex items-start gap-2.5 rounded-md bg-warning-soft px-3 py-2.5 text-sm leading-normal text-warning">
      <CircleAlert className="mt-[3px] size-3.5 shrink-0" aria-hidden />
      <div className="min-w-0 flex-1">
        <span className="font-semibold">{notYet ? "Not there yet." : "afk couldn't check this."}</span>{" "}
        <span className="text-foreground">
          {notYet ? `${finding.message} Finish the steps, then press Done again.` : `${finding.message.replace(/^afk couldn't run this ask's check: /, "")} If you've done the steps, you can close it on your word.`}
        </span>{" "}
        <span className="text-muted-foreground">Checked just now.</span>
        {!notYet && (
          <div className="mt-2">
            <Button
              size="sm"
              variant="outline"
              disabled={closing}
              onClick={onCloseAnyway}
              title="Close it on your word — the body records that the check could not run"
            >
              {closing ? "Closing…" : "Close anyway"}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * The steps, numbered, and the *Done when* line, with a paste step's field
 * where the ask has one. Each step's number is its tick (AFK-10866): a
 * ticked step folds to its first words on one line, with who ticked it and
 * when, and a press on that line opens it again, where it can be unticked.
 * The first step left carries the mauve edge and a ringed number, and the
 * pane opens scrolled to it. A Viewer sees the ticks and makes none, and an
 * ask sent back can't be ticked until its steps come back. `plain` draws
 * plain numbers, as a click op's steps folded beside Approve read: what
 * they describe is afk's to do, so they take no answers either.
 *
 * A step that takes answers (AFK-10867) draws its fields under its words.
 * Its tick sends them, and where one is refused the step stays open with
 * the reason under that field; a folded step shows its answers under its
 * line. What the pane holds unticked goes into `drafts`, which Done sends.
 *
 * A press draws at once (AFK-11179): the check, or the number on an
 * untick, before the write returns, the step folding or opening with it,
 * once the step's fields pass the check the server runs (`readStepAnswers`).
 * Each step has at most one write out; a press while it is out is drawn
 * too, and sent once it returns where afk then holds otherwise. The steps
 * draw from the todo the tick route answers with until the page's next
 * read, and a refusal puts the step back to what afk holds. An untick
 * opens the step with its answers back in its fields (AFK-14716).
 */
export function AskSteps({
  todo,
  onFinding,
  plain = false,
  drafts,
  saveOutputs,
  outputs = [],
  finding = null,
  answerable = false,
  state,
  readOnly = false,
}: {
  todo: Todo;
  /** A Guest it is assigned to (AFK-14304): fields take answers, which Done sends, though no step is ticked. */
  answerable?: boolean;
  /**
   * Where its person stands (AFK-14300): the control, at the right of the
   * steps' head, and the box under the head while it is blocked.
   */
  state?: { control: ReactNode; box?: ReactNode };
  /** The steps read only, ticks as marks and fields disabled: the person the Ask is blocked on reads them so (AFK-14300). */
  readOnly?: boolean;
  onFinding: (finding: AskFinding | null) => void;
  /** What the pane's last Done found: an answer it refused at a step is said under that field too (AFK-11610). */
  finding?: AskFinding | null;
  plain?: boolean;
  /** Where the pane keeps the answers not yet saved, for its Done (`pressDone`). */
  drafts?: RefObject<AskDrafts>;
  /** Where this sets what ticks each step holding an unsaved output, which Done runs first (AFK-10868). */
  saveOutputs?: AskOutputSaver;
  /** What a command printed on each step, as the pane's read gave it, redacted (AFK-10868). */
  outputs?: AskOutput[];
}) {
  const steps = askStepsOf(todo);
  // A Viewer reads the steps, and has no field to paste a key into (AFK-1267), as the route's need says.
  const paste = useWrite("POST", `/api/todos/${encodeURIComponent(todo.id)}/paste`, todo.productId);
  const tick = useWrite("POST", `/api/todos/${encodeURIComponent(todo.id)}/tick`, todo.productId);
  const you = useYou();
  const [refusedHere, setRefused] = useState<StepRefusal | null>(null);
  // Done's refusal of an answer goes under its field as a tick's does, until the next press here.
  const [doneAt, setDoneAt] = useState(0);
  const refused = refusedHere ?? doneRefusal(finding, doneAt);
  const [held, setHeld] = useState<AskDrafts>({});
  // A tick's answers are saved once afk records it: Done no longer sends them. A refused untick lets go of what it put back the same way.
  const saved = (n: number) => {
    setHeld(({ [n]: _saved, ...rest }) => (void _saved, rest));
    if (drafts) drafts.current = Object.fromEntries(Object.entries(drafts.current ?? {}).filter(([k]) => Number(k) !== n));
  };
  // A 413 on a step taking an output is worded as the pane words it (AFK-10868), never as the raw error.
  const refuse = (r: StepRefusal) =>
    setRefused(r.status === 413 ? { ...tickRefusal(steps[r.step - 1], { step: r.step, done: true, answers: stepAnswers(r.step) }, { status: 413, line: r.message }), step: r.step } : r);
  const { shown, send, outputs: answeredOutputs } = useTickPresses(todo, you, saved, refuse);
  const ticks = plain ? [] : standingTicks(shown);
  const byStep = new Map(ticks.map((t) => [t.step, t]));
  const open = todo.state === "open" && todo.hold === "ask";
  const { on, sentAt } = stepMarks(todo, shown, plain);
  const mayTick = ticksTaken(todo, plain || readOnly) ? tick : null;
  const [unfolded, setUnfolded] = useState<ReadonlySet<number>>(new Set());
  const onStep = useRef<HTMLLIElement>(null);
  const anyTicked = ticks.length > 0;
  // Coming back to an ask finds your place: it opens scrolled to the step you're on.
  useEffect(() => {
    if (anyTicked) onStep.current?.scrollIntoView?.({ block: "center" });
    // Once as each ask opens, never again as ticks come in.
  }, [todo.id]);

  /** What the pane holds for a step's fields, where the person changed them. */
  function hold(next: AskDrafts) {
    setHeld(next);
    // Done sends only the steps not yet ticked: a ticked step's answers are already saved.
    if (drafts) drafts.current = Object.fromEntries(Object.entries(next).filter(([n]) => !byStep.has(Number(n))));
  }
  // The tick route's outputs, where it answered since the page's last read, stand in for the read's whole (AFK-14716).
  const printed = (n: number, name: string) => (answeredOutputs ?? outputs).find((o) => o.step === n && o.name === name)?.text ?? null;
  // A saved output shows as afk kept it, its tick holding only the line count; anything else as the pane holds or the tick saved it.
  const shownValue = (n: number, field: AskField, ticked: boolean) => (field.kind === "output" && ticked ? (printed(n, field.name) ?? "") : answerOf(n, field));
  const answerOf = (n: number, field: AskField): string => heldOr(n, field.name);
  const heldOr = (n: number, key: string): string => held[n]?.[key] ?? byStep.get(n)?.answers?.[key] ?? "";
  // The words a choice's picked option asks for (AFK-11610), kept beside the option under its own key.
  const wordsOf = (n: number, field: AskField): string | null => (thenOf(field, answerOf(n, field)) ? heldOr(n, thenKey(field.name)) : null);
  // A click op's steps beside Approve take no answers: what they describe is afk's to do.
  const fieldsShown = (step: (typeof steps)[number]) => (plain ? [] : fieldsOf(step));
  // What a tick of step n sends: each of its fields' answers, where it has any.
  const stepAnswers = (n: number) => {
    const fields = fieldsOf(steps[n - 1]);
    return fields.length > 0 ? Object.fromEntries(fields.flatMap((f) => answerEntries(f, answerOf(n, f), wordsOf(n, f)))) : undefined;
  };
  // A refusal's words for what sits under `key` on step n, a field or an option's words (AFK-11610).
  const refusedUnder = (n: number, key: string) => (refused && refused.step === n && refused.field === key ? refused.message : null);
  // Picking an option clears the words the last one asked for (AFK-11610).
  const pick = (n: number, field: AskField, v: string) => hold({ ...held, [n]: { ...held[n], [field.name]: v, ...(field.kind === "choice" && field.then ? { [thenKey(field.name)]: "" } : {}) } });

  function press(n: number, done: boolean) {
    if (!mayTick) return;
    setRefused(null);
    setDoneAt(Date.now());
    const answers = done ? stepAnswers(n) : undefined;
    // A field's check runs here first, as the server runs it, so no check is drawn that an answer can't keep.
    const read = answers ? readStepAnswers(fieldsOf(steps[n - 1]), answers) : null;
    if (read && "error" in read) return setRefused({ message: read.error, step: n, field: read.field });
    // What a command printed is held to the tick's cap (AFK-10868): said under its box before anything is sent.
    const tooMuch = answers ? outputTooLarge(steps[n - 1], { step: n, done, answers }) : null;
    if (tooMuch) return setRefused({ ...tooMuch, step: n });
    putBack(n, { tick: byStep.get(n), step: steps[n - 1], printed, held, setHeld, drafts });
    unfold(n, false);
    send(n, { done, at: new Date().toISOString(), answers }, mayTick);
  }
  // Done ticks each step still holding an unsaved output first, in step order, and stops at the first refused (AFK-10868).
  if (saveOutputs) {
    saveOutputs.current = async () => {
      const due = steps.flatMap((step, i) => {
        const n = i + 1;
        return !byStep.has(n) && outputNames(step).some((name) => held[n]?.[name]?.trim()) ? [n] : [];
      });
      for (const n of due) if (!(await saveOutput(n))) return false;
      return true;
    };
  }
  /** Step n's output saved by its tick, awaited, as Done needs it: true once afk recorded it, else the refusal under its field. */
  async function saveOutput(n: number): Promise<boolean> {
    if (!mayTick) return true;
    const body = { step: n, done: true, answers: stepAnswers(n) };
    const tooMuch = outputTooLarge(steps[n - 1], body);
    if (tooMuch) return (setRefused({ ...tooMuch, step: n }), false);
    const res = await mayTick<{ error?: string; field?: string }>({ body });
    if (!res.ok) return (setRefused({ ...tickRefusal(steps[n - 1], body, res), step: n }), false);
    saved(n);
    return true;
  }
  const unfold = (n: number, to: boolean) =>
    setUnfolded((was) => { const next = new Set(was); if (to) next.add(n); else next.delete(n); return next; });
  const who = (t: AskTick) => (t.by && t.by.id !== you?.id ? `${t.by.name} · ` : "") + momentNearWords(t.at);

  return (
    <div className="mt-2 border-t border-border pt-3">
      {!plain && open && shown.askTicksRewrite && <RewriteBanner todo={shown} you={you} />}
      <StepsHead count={anyTicked ? `${ticks.length} of ${steps.length} done` : String(steps.length)} state={state} />
      <ol className="mt-2 flex flex-col gap-3 text-sm leading-relaxed">
        {steps.map((step, i) => {
          const n = i + 1;
          const done = byStep.get(n);
          const folded = done && !unfolded.has(n);
          const here = n === on;
          const fields = fieldsShown(step);
          const key = keyStep({ hold: todo.hold, askSteps: [step], holdAction: null });
          return (
            <li
              key={i}
              ref={here ? onStep : undefined}
              aria-current={here ? "step" : undefined}
              className={`grid grid-cols-[auto_minmax(0,1fr)] items-start gap-2.5 ${plain ? "" : `-ml-3 border-l-2 pl-2.5 ${here ? "border-primary" : "border-transparent"}`}`}
            >
              {plain ? (
                <>
                  <StepMark n={n} done={false} here={false} />
                  <span className="sr-only">Step {n}: </span>
                </>
              ) : mayTick ? (
                <Button
                  variant="ghost"
                  size="icon-xs"
                  role="checkbox"
                  aria-checked={!!done}
                  aria-label={`Step ${n} done`}
                  onClick={() => press(n, !done)}
                  // Below lg the 44pt press is raised so the circle at its centre sits on the first line (AFK-11179).
                  className="-mt-[9.5px] mb-0 rounded-full p-0 hover:bg-transparent lg:-mt-[2.5px] lg:-mb-0.5"
                >
                  <StepMark n={n} done={!!done} here={here} />
                </Button>
              ) : (
                <>
                  <StepMark n={n} done={!!done} here={here} sent={n === sentAt} />
                  <span className="sr-only">Step {n}{done ? ", done" : ""}: </span>
                </>
              )}
              {folded ? (
                <Button
                  variant="ghost"
                  aria-expanded={false}
                  onClick={() => unfold(n, true)}
                  className="-mt-[0.5px] h-auto min-h-11 w-full min-w-0 flex-col items-stretch justify-start gap-0.5 lg:h-auto px-0 py-0 text-left text-sm font-normal whitespace-normal text-muted-foreground hover:bg-transparent lg:-mt-px lg:min-h-6"
                >
                  <span className="flex min-w-0 items-baseline gap-3">
                    <span className="min-w-0 flex-1 truncate">{foldedWords(step.text)}</span>{" "}
                    <span className="shrink-0 text-xs">{who(done)}</span>
                  </span>
                  {fields.length > 0 && <FoldedAnswers fields={fields} tick={done} printed={(name) => printed(n, name)} />}
                </Button>
              ) : (
                <div className="min-w-0 [&_.prose-doc>:first-child]:mt-0!">
                  {done && (
                    <div className="float-right ml-3">
                      <Button variant="ghost" size="xs" aria-expanded onClick={() => unfold(n, false)} className="font-normal text-muted-foreground">
                        {who(done)}
                        <span className="sr-only">, fold step {n}</span>
                      </Button>
                    </div>
                  )}
                  <Markdown>{step.text}</Markdown>
                  <SentBackHere n={n} at={sentAt} reason={todo.sentBackReason} />
                  {fields.map((field) => (
                    <StepField
                      key={field.name}
                      id={`ask-${todo.id}-${n}-${field.name}`}
                      field={field}
                      value={shownValue(n, field, !!done)}
                      saved={field.kind === "output" && !!done}
                      // A ticked step's answers are saved: untick it to change them. A Viewer, a sent-back ask and a closed one read them.
                      disabled={!(mayTick || (answerable && open)) || !!done}
                      refused={refusedUnder(n, field.name)}
                      onChange={(v) => pick(n, field, v)}
                      words={wordsOf(n, field)}
                      wordsRefused={refusedUnder(n, thenKey(field.name))}
                      onWords={(v) => hold({ ...held, [n]: { ...held[n], [thenKey(field.name)]: v } })}
                    />
                  ))}
                  {key && paste && (
                    <PasteField
                      send={paste}
                      todo={todo}
                      name={key.name}
                      card={key.scope === "client" ? "the client's" : "this product's"}
                      onFinding={onFinding}
                    />
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ol>
      {refused && !refused.field && <p role="alert" className="mt-2 text-xs text-destructive">{refused.message}</p>}
      <DoneWhenLine todo={todo} />
    </div>
  );
}

/** An ask's rewritten steps say so above them, naming who ticked what before (AFK-10866). */
function RewriteBanner({ todo, you }: { todo: Todo; you: You | null }) {
  return (
    <p role="status" className="mb-3 flex items-start gap-2 rounded-md bg-info-soft px-3 py-2.5 text-sm leading-normal text-info">
      <RotateCcw aria-hidden className="mt-[3px] size-3.5 shrink-0" />
      <span>{rewriteWords(todo, you)}</span>
    </p>
  );
}

/** The steps' head: their count, and at its right where the person stands (AFK-14300), with the box under it while it is blocked. */
function StepsHead({ count, state }: { count: string; state?: { control: ReactNode; box?: ReactNode } }) {
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-2xs uppercase tracking-wide text-muted-foreground">Steps · {count}</p>
        {state?.control}
      </div>
      {state?.box}
    </>
  );
}

/** *Done when* under the steps: what closes the ask and how afk knows, and when it is due where the ops manager knows. */
function DoneWhenLine({ todo }: { todo: Todo }) {
  return (
    <p className="mt-3 flex items-start gap-2 text-xs leading-normal text-muted-foreground">
      <KeyRound className="mt-0.5 size-3.5 shrink-0" aria-hidden />
      <span>
        <span className="text-foreground">Done when</span> {doneWhen(todo)}
        {todo.askDue && (
          <>
            {" "}
            <span className="text-foreground">Due {formatDay(todo.askDue.slice(0, 10))}</span> · {untilDay(todo.askDue.slice(0, 10))}.
          </>
        )}
      </span>
    </p>
  );
}

/**
 * An untick puts the tick's answers back in the step's fields (AFK-14716),
 * held and in Done's drafts, so they can be changed and ticked again: each
 * field's answer and its option's words as the tick holds them, and an
 * output as afk kept it, placeholders and all, never the tick's line count.
 * They live only in the open pane. A tick, of a step not ticked, finds
 * nothing to put back.
 */
function putBack(
  n: number,
  pane: { tick: AskTick | undefined; step: AskStep | undefined; printed: (n: number, name: string) => string | null; held: AskDrafts; setHeld: (next: (was: AskDrafts) => AskDrafts) => void; drafts?: RefObject<AskDrafts> },
) {
  const { tick, held, drafts } = pane;
  if (!tick) return;
  const outs = outputNames(pane.step);
  const answers = Object.entries(tick.answers ?? {}).filter(([k]) => !outs.includes(k));
  const printedOuts = outs.flatMap((name): [string, string][] => {
    const text = pane.printed(n, name) ?? held[n]?.[name];
    return text === undefined ? [] : [[name, text]];
  });
  const back = { ...held[n], ...Object.fromEntries([...answers, ...printedOuts]) };
  pane.setHeld((was) => ({ ...was, [n]: back }));
  if (drafts) drafts.current = { ...drafts.current, [n]: back };
}

/** Whether an ask's steps take ticks here: open and not sent back, and drawn neither plain nor read only. */
function ticksTaken(todo: Todo, readsOnly: boolean): boolean {
  if (readsOnly || isSentBack(todo)) return false;
  return todo.state === "open" && todo.hold === "ask";
}

/** Done's refusal of an answer (AFK-11610), said under the field it names until the next press on the steps. */
function doneRefusal(finding: AskFinding | null, since: number): StepRefusal | null {
  return finding?.step && finding.field && finding.at > since ? { message: finding.message, step: finding.step, field: finding.field } : null;
}

/** What a tick sends of one field: its answer, and the words its picked option asks for where it asks for any (AFK-11610). */
function answerEntries(field: AskField, value: string, words: string | null): [string, string][] {
  return words === null ? [[field.name, value]] : [[field.name, value], [thenKey(field.name), words]];
}

/** Why a tick didn't take: afk's words, the step, and the field they name, where they name one. */
type StepRefusal = { message: string; step: number; field: string | null; status?: number };

/**
 * A step's presses as they are made (AFK-11179): `send` draws a press at
 * once and writes it, at most one write out per step, sending the step's
 * latest press again once a write returns where afk then holds otherwise.
 * `shown` is the todo with afk's newest answer over the page's read and
 * each press not yet answered over that. `outputs` is what the tick route
 * last answered of the todo's outputs, kept as long as that todo (AFK-14716),
 * null before. A refusal drops the press, so the step goes back to what afk
 * last answered, and a refused untick calls `onSaved` too, so the pane lets
 * go of the answers the untick put back.
 */
function useTickPresses(todo: Todo, you: You | null, onSaved: (n: number) => void, onRefused: (r: StepRefusal) => void) {
  const [wanted, setWanted] = useState<Record<number, Wanted>>({});
  const wantedNow = useRef(wanted);
  const out = useRef(new Set<number>());
  // The todo the tick route last answered with, and its outputs, until a page read with no write out.
  const [answered, setAnswered] = useState<Todo | null>(null);
  const [answeredOutputs, setAnsweredOutputs] = useState<AskOutput[] | null>(null);
  const want = (next: (was: Record<number, Wanted>) => Record<number, Wanted>) => {
    wantedNow.current = next(wantedNow.current);
    setWanted(wantedNow.current);
  };
  const unwant = (n: number) => want(({ [n]: _gone, ...rest }) => (void _gone, rest));
  const read = JSON.stringify([todo.askSteps, todo.askTicks, todo.askTicksRewrite]);
  useEffect(() => {
    if (out.current.size > 0) return;
    setAnswered(null);
    setAnsweredOutputs(null);
    want(() => ({}));
    // Only a read that changes the steps or their ticks, never a render that passes the same todo again.
  }, [read]);

  /** Once afk records step n's press `w`: draw its answer, and drop the press where nothing later wants otherwise. */
  function settle(n: number, w: Wanted, answer: Todo | undefined, outputs: AskOutput[] | undefined) {
    // An untick pressed while the tick was out keeps the answers it put back (AFK-14716).
    if (w.done && wantedNow.current[n]?.done !== false) onSaved(n);
    if (!answer) return; // With no todo in the answer, the press stays drawn until the page's next read.
    setAnswered(answer);
    if (outputs) setAnsweredOutputs(outputs);
    if (sameWant(wantedNow.current[n], w)) unwant(n);
  }

  /** Writes step n's press, then the step's latest while it asks afk to hold otherwise than the write before. */
  async function write(n: number, sender: Sender) {
    out.current.add(n);
    try {
      for (let w: Wanted | undefined = wantedNow.current[n]; w; ) {
        const res = await sender<{ error?: string; field?: string; todo?: Todo; outputs?: AskOutput[] }>({ body: { step: n, done: w.done, ...(w.answers ? { answers: w.answers } : {}) } });
        if (!res.ok) {
          unwant(n);
          if (!w.done) onSaved(n); // A refused untick lets go of the answers it put back, so the step reads what afk holds (AFK-14716).
          return onRefused({ message: res.data?.error ?? res.line, step: n, field: res.data?.field ?? null, status: res.status });
        }
        settle(n, w, res.data?.todo, res.data?.outputs);
        const was: Wanted = w;
        w = sameWant(wantedNow.current[n], was) ? undefined : wantedNow.current[n];
      }
    } finally {
      out.current.delete(n);
    }
  }

  const send = (n: number, w: Wanted, sender: Sender) => {
    want((was) => ({ ...was, [n]: w }));
    if (!out.current.has(n)) void write(n, sender);
  };
  const base = answered ? { ...todo, askTicks: answered.askTicks, askTicksRewrite: answered.askTicksRewrite } : todo;
  return { shown: drawnTicks(base, wanted, you), send, outputs: answeredOutputs };
}

/** A press on a step's circle not yet answered (AFK-11179): what it shows, when, and the answers it sends. */
type Wanted = { done: boolean; at: string; answers?: Record<string, string> };

/** Whether two presses ask afk to hold the same: a later press back to what the write out sends needs no write of its own. */
const sameWant = (a: Wanted | undefined, b: Wanted) => !!a && a.done === b.done && JSON.stringify(a.answers ?? null) === JSON.stringify(b.answers ?? null);

/** The ticks as the circles draw them: afk's, with each press not yet answered put over them, as the presser's. */
function drawnTicks(todo: Todo, wanted: Record<number, Wanted>, you: You | null): Todo {
  if (Object.keys(wanted).length === 0) return todo;
  const steps = stepsOf(todo);
  const kept = (todo.askTicks ?? []).filter((t) => !(t.step in wanted));
  const drawn = Object.entries(wanted)
    .filter(([n, w]) => w.done && steps[Number(n) - 1])
    .map(([n, w]): AskTick => {
      const step = steps[Number(n) - 1];
      return { step: Number(n), text: step.text, ...(step.fields ? { fields: step.fields } : {}), by: you?.id ? { id: you.id, name: you.name } : null, at: w.at, ...(w.answers ? { answers: w.answers } : {}) };
    });
  return { ...todo, askTicks: [...kept, ...drawn] };
}

/**
 * A folded step's answers under its line (AFK-10867): each field's label,
 * then the person's answer, cut to the line. What a command printed
 * (AFK-10868) reads as its line count and what afk took out of it:
 * "What it printed 41 lines · 1 Anthropic key taken out".
 */
function FoldedAnswers({ fields, tick, printed }: { fields: AskField[]; tick: AskTick; printed: (name: string) => string | null }) {
  const given = fields.filter((f) => tick.answers?.[f.name] !== undefined);
  if (given.length === 0) return null;
  return (
    <span className="block min-w-0 truncate text-xs">
      {given.map((f, i) => {
        const text = f.kind === "output" ? printed(f.name) : null;
        const taken = text === null ? "" : takenWords(text);
        return (
          <span key={f.name}>
            {i > 0 && " · "}
            {f.label} <span className="text-foreground">{text !== null ? outputMark(text) : f.kind === "output" ? markOf(tick.answers![f.name]) : foldedValue(f, tick.answers!)}</span>
            {taken && (
              <>
                {" · "}
                <span className="text-warning">{taken} taken out</span>
              </>
            )}
          </span>
        );
      })}
    </span>
  );
}

/** A folded choice's option with the words it asked for, "Differs: Webhook is active" (AFK-11610); any other answer as it was given. */
function foldedValue(field: AskField, answers: Record<string, string>): string {
  const value = answers[field.name];
  return withWords({ value, words: thenOf(field, value) ? answers[thenKey(field.name)] : undefined });
}

/** Where a tick's body runs past the tick's cap on a step taking an output (AFK-10868): the refusal to say under its box, before anything is sent. */
function outputTooLarge(step: Parameters<typeof outputNames>[0], body: object): { message: string; field: string } | null {
  const output = outputNames(step)[0];
  const bytes = new TextEncoder().encode(JSON.stringify(body)).length;
  return output && bytes > ASK_TICK_BODY_MAX ? { message: tooMuchOutput(bytes), field: output } : null;
}

/** A refused tick's words and the field they go under: a 413 on a step taking an output is worded as the pane words it, never as the raw error. */
function tickRefusal(step: Parameters<typeof outputNames>[0], body: object, res: { status: number; line: string; data?: { error?: string; field?: string } }): { message: string; field: string | null } {
  const output = outputNames(step)[0];
  if (res.status === 413 && output) return { message: tooMuchOutput(new TextEncoder().encode(JSON.stringify(body)).length), field: output };
  return { message: res.data?.error ?? res.line, field: res.data?.field ?? null };
}

/** An output's tick as the folded line gives it while the pane's read hasn't the text: afk's line count, or a press not yet answered counted as afk will count it, never its words. */
function markOf(value: string): string {
  return /^\d+ lines?$/.test(value) ? value : outputMark(value);
}

/** The words a refused or too-large output gets under its box (AFK-10868), never the raw 413. */
function tooMuchOutput(bytes: number): string {
  return `That is ${Math.ceil(bytes / 1024)} KB, and afk keeps at most ${ASK_TICK_BODY_MAX / 1024} KB of what a command printed. Paste the part the step asks for.`;
}

/** What afk took out of a saved output, kind by kind: "1 Anthropic key", "1 Anthropic key and 2 GitHub tokens"; "" where nothing. */
export function takenWords(text: string): string {
  const parts = placeholderKinds(text).map(({ kind, count }) => `${count} ${count === 1 ? kind : `${kind}s`}`);
  return parts.length <= 1 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

/**
 * The line under a saved output (AFK-10868), so the person can judge
 * whether to rotate: "afk took out 1 secret before saving: an Anthropic
 * key. If it was live, rotate it."
 */
export function takenLine(text: string, when: "saving" | "sending" = "saving"): string | null {
  const kinds = placeholderKinds(text);
  if (kinds.length === 0) return null;
  const total = kinds.reduce((n, k) => n + k.count, 0);
  const each = kinds.map(({ kind, count }) => (count === 1 ? `${/^[aeiou]/i.test(kind) ? "an" : "a"} ${kind}` : `${count} ${kind}s`));
  const list = each.length === 1 ? each[0] : `${each.slice(0, -1).join(", ")} and ${each[each.length - 1]}`;
  return `afk took out ${total} ${total === 1 ? "secret" : "secrets"} before ${when}: ${list}. If ${total === 1 ? "it was" : "any was"} live, rotate it.`;
}

/** A saved output's text with each placeholder marked in place on the warning tint (AFK-10868). */
function MarkedOutput({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  let at = 0;
  for (let open = text.indexOf(PLACEHOLDER_OPEN); open !== -1; open = text.indexOf(PLACEHOLDER_OPEN, at)) {
    const end = text.indexOf("]", open);
    if (end === -1) break;
    parts.push(text.slice(at, open));
    parts.push(
      <mark key={open} className="rounded-sm bg-warning-soft px-0.5 text-warning">
        {text.slice(open, end + 1)}
      </mark>,
    );
    at = end + 1;
  }
  parts.push(text.slice(at));
  return <>{parts}</>;
}

/**
 * One field on a step (AFK-10867), under its label: two or three choices as
 * the segmented control, four or five as a list of radios, and a text as
 * one line with its example for a placeholder. A refused answer's reason
 * sits under it. A choice whose picked option asks for words (AFK-11610)
 * draws one line for them under the choice, labelled as its `then` says.
 */
function StepField({
  id,
  field,
  value,
  disabled,
  refused,
  onChange,
  saved = false,
  words = null,
  wordsRefused = null,
  onWords,
}: {
  id: string;
  field: AskField;
  value: string;
  disabled: boolean;
  refused: string | null;
  onChange: (v: string) => void;
  /** An output its tick saved (AFK-10868): drawn as afk kept it, its secrets marked, read only. */
  saved?: boolean;
  /** The words the picked option asks for (AFK-11610), or null where it asks for none. */
  words?: string | null;
  wordsRefused?: string | null;
  onWords?: (v: string) => void;
}) {
  const err = `${id}-err`;
  return (
    <div className="mt-2 flex flex-col gap-1.5">
      {field.kind === "output" ? (
        <OutputBox id={id} label={field.label} value={value} disabled={disabled} saved={saved} refused={refused ? err : null} onChange={onChange} />
      ) : field.kind === "text" ? (
        <>
          <label htmlFor={id} className="text-xs text-muted-foreground">
            {field.label}
          </label>
          <LineInput id={id} value={value} disabled={disabled} example={field.example} refused={refused ? err : null} onChange={onChange} />
        </>
      ) : (
        <>
          <span className="text-xs text-muted-foreground">{field.label}</span>
          {field.options.length <= 3 ? (
            <Segmented label={field.label} options={field.options.map((o) => [o, o] as const)} value={value} onChange={(v) => !disabled && onChange(v)} />
          ) : (
            <RadioList label={field.label} options={field.options} value={value} disabled={disabled} onChange={onChange} />
          )}
        </>
      )}
      {refused && <FieldRefusal id={err} text={refused} />}
      <ThenField id={`${id}-then`} field={field} picked={value} value={words} disabled={disabled} refused={wordsRefused} onChange={(v) => onWords?.(v)} />
    </div>
  );
}

/** The words a picked option asks for (AFK-11610): one line under the choice, labelled as its `then` says, with the reason under it where they were refused; nothing where the option asks for none. */
function ThenField({ id, field, picked, value, disabled, refused, onChange }: { id: string; field: AskField; picked: string; value: string | null; disabled: boolean; refused: string | null; onChange: (v: string) => void }) {
  const then = thenOf(field, picked);
  if (!then || value === null) return null;
  return (
    <div className="mt-1 flex flex-col gap-1.5">
      <label htmlFor={id} className="text-xs text-muted-foreground">
        {then.label}
      </label>
      <LineInput id={id} value={value} disabled={disabled} example={then.example} refused={refused ? `${id}-err` : null} onChange={onChange} />
      {refused && <FieldRefusal id={`${id}-err`} text={refused} />}
    </div>
  );
}

/** One line of text on a step: a text field's, or the words a picked option asks for (AFK-11610), with its example for a placeholder. */
function LineInput({ id, value, disabled, example, refused, onChange }: { id: string; value: string; disabled: boolean; example?: string; refused: string | null; onChange: (v: string) => void }) {
  return (
    <Input
      id={id}
      type="text"
      autoComplete="off"
      spellCheck={false}
      value={value}
      disabled={disabled}
      placeholder={example}
      aria-invalid={refused ? true : undefined}
      aria-describedby={refused ?? undefined}
      onChange={(e) => onChange(e.target.value)}
      className="font-mono"
    />
  );
}

/** Why an answer on a step was refused, under its field as an alert. */
function FieldRefusal({ id, text }: { id: string; text: string }) {
  return (
    <p id={id} role="alert" className="flex items-start gap-1.5 text-xs leading-normal text-destructive">
      <CircleAlert aria-hidden className="mt-0.5 size-3 shrink-0" />
      <span>{text}</span>
    </p>
  );
}

/**
 * A box for what a command printed (AFK-10868): a textarea in the code
 * face that grows with what was pasted to about eight lines, then scrolls,
 * with the line count under it.
 * Nothing is kept in the browser's storage: the text lives in the pane
 * until the step's tick saves it. Saved, it is drawn read only as afk kept
 * it, each secret's typed placeholder marked in place, and a line under it
 * names what was taken out.
 */
function OutputBox({
  id,
  label,
  value,
  disabled,
  saved,
  refused,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  disabled: boolean;
  saved: boolean;
  /** The id of the refusal under it, where there is one. */
  refused: string | null;
  onChange: (v: string) => void;
}) {
  const lines = lineCount(value);
  const count = `${id}-lines`;
  const taken = saved ? takenLine(value) : null;
  // It grows with what was pasted to about eight lines, then scrolls (the design's phone-paste and desk-rewritten boards).
  const box = "max-h-[8lh] min-h-[3lh] overflow-auto whitespace-pre font-mono text-xs leading-normal";
  return (
    <>
      {saved ? (
        <>
          <span id={`${id}-label`} className="text-xs text-muted-foreground">
            {label}
          </span>
          <pre
            id={id}
            role="textbox"
            aria-readonly
            aria-multiline
            aria-labelledby={`${id}-label`}
            aria-describedby={count}
            tabIndex={0}
            className={`m-0 rounded-lg border border-input bg-input/30 px-2.5 py-2 text-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none ${box}`}
          >
            <MarkedOutput text={value} />
          </pre>
        </>
      ) : (
        <>
          <label htmlFor={id} className="text-xs text-muted-foreground">
            {label}
          </label>
          <Textarea
            id={id}
            autoComplete="off"
            spellCheck={false}
            value={value}
            disabled={disabled}
            placeholder="Paste it here"
            aria-invalid={refused ? true : undefined}
            aria-describedby={[count, refused].filter(Boolean).join(" ")}
            onChange={(e) => onChange(e.target.value)}
            className={`resize-y ${box}`}
          />
        </>
      )}
      <span id={count} className="text-xs text-muted-foreground">
        {lines === 1 ? "1 line" : `${lines} lines`}
      </span>
      {taken && (
        <p className="flex items-start gap-1.5 text-xs leading-normal text-warning">
          <CircleAlert aria-hidden className="mt-0.5 size-3 shrink-0" />
          <span>{taken}</span>
        </p>
      )}
    </>
  );
}

/**
 * Which step a pane marks: the step you're on, or, on an open ask sent back
 * at a step (AFK-10869), that step, which wears the warning circle in its
 * place until the steps come back. Neither on a click op's plain steps.
 */
function stepMarks(todo: Todo, shown: Todo, plain: boolean): { on: number | null; sentAt: number | null } {
  if (plain) return { on: null, sentAt: null };
  const sentAt = isSentBack(todo) ? todo.sentBackStep : null;
  return { on: sentAt === null ? stepYoureOn(shown) : null, sentAt };
}

/** Under the words of step `n`, where it is the step a sent-back ask went wrong at (AFK-10869): where it went back, and why. */
function SentBackHere({ n, at, reason }: { n: number; at: number | null; reason: string | null }) {
  if (n !== at) return null;
  return (
    <p className="mt-1 text-xs leading-normal text-muted-foreground">
      <span className="text-warning">Sent back here</span>
      {reason ? ` · ${reason}` : ""}
    </p>
  );
}

/**
 * The rewrite's info line (AFK-10866), with who sent the ask back and when
 * where the rewrite brought it back from a send-back (AFK-10869): "after
 * you sent it back at 14:11", or their name to anyone else.
 */
function rewriteWords(todo: Todo, you: You | null): string {
  const rewrite = todo.askTicksRewrite!;
  const answered = answersOf(todo).some((a) => rewrite.kept.includes(a.step));
  const sent = rewrite.sentBack ? sentBackWords(rewrite.sentBack, you?.id ?? null, momentNearWords(rewrite.sentBack.at)) : "";
  return rewriteLine(rewrite, answered, sent);
}

/** A step's number in its circle, or the success check once it is ticked; ringed in mauve on the step you're on, and in the warning colour on the step a sent-back ask went wrong at (AFK-10869). */
function StepMark({ n, done, here, sent = false }: { n: number; done: boolean; here: boolean; sent?: boolean }) {
  if (done) {
    return (
      <span aria-hidden className="mt-px flex size-[22px] items-center justify-center rounded-full bg-success-soft text-success">
        <Check className="size-3.5" strokeWidth={3} />
      </span>
    );
  }
  return (
    <span
      aria-hidden
      className={`mt-px flex size-[22px] items-center justify-center rounded-full border bg-secondary text-xs font-semibold ${here ? "border-primary text-primary ring-2 ring-primary/30" : sent ? "border-warning bg-warning-soft text-warning" : "border-border"}`}
    >
      {n}
    </span>
  );
}

/**
 * A paste step's field (Decided 18): the key goes from here to afk's own
 * Credentials card and nowhere else — no session reads it, and nothing
 * sends it back, so the field is a password field and empties on Save.
 * A value that is no key is a text field on its step (`StepField`).
 */
function PasteField({
  send,
  todo,
  name,
  card,
  onFinding,
}: {
  send: Sender;
  todo: Todo;
  name: string;
  /** Whose Credentials card it is saved on, as the line under the field says it. */
  card: string;
  onFinding: (finding: AskFinding | null) => void;
}) {
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  async function save() {
    if (!value.trim()) return;
    setSaving(true);
    setRefused(null);
    try {
      const res = await send<{ error?: string; closed?: boolean; ask?: { outcome: AskFinding["outcome"]; message: string } }>({ body: { value } });
      if (!res.ok) {
        setRefused(res.line);
        return;
      }
      setValue("");
      onFinding(res.data.ask ? { ...res.data.ask, at: Date.now() } : null);
    } finally {
      setSaving(false);
    }
  }
  const id = `paste-${todo.id}`;
  return (
    <div className="mt-2 flex flex-col gap-2">
      <div className="flex items-stretch gap-2">
        <label htmlFor={id} className="sr-only">
          {name}
        </label>
        <input
          id={id}
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void save();
          }}
          placeholder="Paste the key"
          className="min-w-0 flex-1 rounded-md border border-border bg-background px-2.5 py-2 font-mono text-sm"
        />
        <Button size="sm" className="min-h-9" disabled={saving || !value.trim()} onClick={() => void save()}>
          {saving ? "Saving…" : "Save"}
        </Button>
      </div>
      <span className="text-xs leading-normal text-muted-foreground">
        afk stores it on {card} Credentials card as <code className="font-mono">{name}</code>, for the jobs that need it, and never shows it again.
      </span>
      {refused && <span role="alert" className="text-xs text-destructive">{refused}</span>}
    </div>
  );
}
