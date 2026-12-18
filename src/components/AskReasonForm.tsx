"use client";

import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { ASK_TICK_BODY_MAX, foldedWords, lineCount, stepYoureOn } from "@/lib/domain/ask-ticks";
import type { ListedTodo } from "@/lib/domain/todos";
import { askStepsOf } from "@/lib/holds";
import { askReasonWords, SEND_BACK_LABELS, sendAskReason, type AskReason, type AskReasonKind } from "./ask-reasons";
import { useOwnWriter } from "./useWrite";

/**
 * An ask's reason (AFK-864): the field, the line under it and the send,
 * which ⋯'s popover and the pane's inline row both draw, so the two say and
 * do the same thing. Can't do this… names the step that went wrong
 * (AFK-10869, decision 11 of AFK-10789's plan): *At step* above the reason,
 * starting at the step you're on and listing every step, and below it a box
 * for what the command printed, held to the output field's terms. The box's
 * text lives in the form alone, never in the browser's storage, until Send
 * back sends it, and afk redacts it before anything is written.
 */
export function AskReasonForm(props: { kind: AskReasonKind; todo: ListedTodo; onSent: () => void; onCancel?: () => void }) {
  return props.kind === "sendback" ? <SendBackForm {...props} /> : <PlainReasonForm {...props} />;
}

type FormProps = {
  kind: AskReasonKind;
  todo: ListedTodo;
  onSent: () => void;
  /** The pane's inline field has a Cancel; the popover closes on a click outside. */
  onCancel?: () => void;
};

/** Send as work… and Won't do…: the reason alone. */
function PlainReasonForm({ kind, todo, onSent, onCancel }: FormProps) {
  const words = askReasonWords(kind, todo);
  const form = useAskReason(kind, todo, onSent);
  return (
    <div className="flex flex-col gap-2">
      <p className="text-2xs uppercase tracking-wide text-muted-foreground">{words.heading}</p>
      <ReasonBox form={form} words={words} label={words.heading} onCancel={onCancel} />
      <AskReasonFoot kind={kind} words={words} form={form} onCancel={onCancel} />
    </div>
  );
}

/** Can't do this…: At step, What happened, and What it printed, if anything. */
function SendBackForm({ kind, todo, onSent, onCancel }: FormProps) {
  const words = askReasonWords(kind, todo);
  const id = useId();
  const [step, setStep] = useState(() => startingStep(todo));
  const [printed, setPrinted] = useState("");
  const at = { step, output: printed };
  const form = useAskReason(kind, todo, onSent, at);
  return (
    <div className="flex flex-col gap-2">
      <p className="text-2xs uppercase tracking-wide text-muted-foreground">{words.heading}</p>
      {step !== null && <SendBackStep id={`${id}-step`} todo={todo} step={step} onChange={setStep} />}
      <label htmlFor={`${id}-reason`} className="-mb-1 text-xs text-muted-foreground">
        {SEND_BACK_LABELS.reason}
      </label>
      <ReasonBox id={`${id}-reason`} form={form} words={words} onCancel={onCancel} />
      <SendBackPrinted id={`${id}-printed`} value={printed} refused={form.tooLarge} onChange={setPrinted} />
      <AskReasonFoot kind={kind} words={words} form={form} onCancel={onCancel} />
    </div>
  );
}

type ReasonState = ReturnType<typeof useAskReason>;

/**
 * A reason's state and its send: null once written, or the refusal to show.
 * A send-back's `at` rides with it, and holds it back while the body would
 * run past the route's cap.
 */
function useAskReason(kind: AskReasonKind, todo: ListedTodo, onSent: () => void, at?: SendBackAt) {
  // A Guest's Can't do this… on an Ask assigned to them too (AFK-14304), which the route checks again.
  const writer = useOwnWriter();
  const [reason, setReason] = useState("");
  const [refusal, setRefusal] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const tooLarge = at ? sendBackTooLarge(reason.trim(), at) : null;
  const ok = reason.trim() !== "" && !sending && tooLarge === null;
  async function send() {
    if (!ok) return;
    setSending(true);
    const refused = await sendAskReason(writer, kind, todo, { reason: reason.trim(), more: sendBackBody(at) });
    setSending(false);
    if (refused === null) onSent();
    else setRefusal(refused);
  }
  const write = (v: string) => {
    setReason(v);
    setRefusal(null);
  };
  return { reason, write, refusal, sending, tooLarge, ok, send };
}

/** The reason's field: ⌘⏎ sends it, and Escape cancels where the form has a Cancel. */
function ReasonBox({ id, form, words, label, onCancel }: { id?: string; form: ReasonState; words: AskReason; label?: string; onCancel?: () => void }) {
  return (
    <Textarea
      id={id}
      autoFocus
      rows={3}
      value={form.reason}
      placeholder={words.placeholder}
      aria-label={label}
      aria-invalid={form.refusal ? true : undefined}
      onChange={(e) => form.write(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void form.send();
        if (e.key === "Escape" && onCancel) onCancel();
      }}
    />
  );
}

/** Under a reason's fields: what happens on send, or the refusal, then Cancel where the form has one, and the send. */
function AskReasonFoot({ kind, words, form, onCancel }: { kind: AskReasonKind; words: AskReason; form: ReasonState; onCancel?: () => void }) {
  return (
    <>
      <p role={form.refusal ? "alert" : undefined} className={`text-xs text-pretty ${form.refusal ? "text-destructive" : "text-muted-foreground"}`}>{form.refusal ?? words.hint}</p>
      <div className="flex flex-wrap justify-end gap-1.5">
        {onCancel && (
          <Button variant="ghost" size="sm" className="max-sm:min-h-11" onClick={onCancel}>
            Cancel
          </Button>
        )}
        <Button size="sm" className="max-sm:min-h-11" variant={kind === "decline" ? "destructive" : "default"} disabled={!form.ok} onClick={() => void form.send()}>
          {form.sending ? words.busy : words.button}
        </Button>
      </div>
    </>
  );
}

type Stepped = Pick<ListedTodo, "hold" | "askSteps" | "holdAction" | "askTicks">;

/** What a send-back carries beside its reason (AFK-10869): the step, from 1, and what the command printed, "" where nothing. */
export interface SendBackAt {
  step: number | null;
  output: string;
}

/** The step and output a send-back's body carries, where given: an output of nothing but blank lines is none. */
function sendBackBody(at: SendBackAt | undefined): { step?: number; output?: string } {
  if (!at) return {};
  const step = at.step === null ? {} : { step: at.step };
  return { ...step, ...(at.output.trim() ? { output: at.output } : {}) };
}

/** The step a send-back starts at: the step you're on, the last where every step is ticked, or null on an ask with no steps. */
export function startingStep(todo: Stepped): number | null {
  const steps = askStepsOf(todo);
  if (steps.length === 0) return null;
  return stepYoureOn(todo) ?? steps.length;
}

/**
 * Where a send-back's body runs past the cap the route holds it to (the
 * Security lead's term (a)): the refusal to say under the box, before
 * anything is sent, as an output field's tick says it.
 */
export function sendBackTooLarge(reason: string, at: SendBackAt): string | null {
  const bytes = new TextEncoder().encode(JSON.stringify({ reason, ...sendBackBody(at) })).length;
  if (bytes <= ASK_TICK_BODY_MAX) return null;
  return `That is ${Math.ceil(bytes / 1024)} KB, and afk keeps at most ${ASK_TICK_BODY_MAX / 1024} KB of what a command printed. Paste the part that shows what went wrong.`;
}

/** *At step*: every step by its number and first words, cut to the field. */
export function SendBackStep({ id, todo, step, onChange }: { id: string; todo: Stepped; step: number; onChange: (n: number) => void }) {
  const steps = askStepsOf(todo);
  const words = (n: number) => `${n} · ${foldedWords(steps[n - 1].text)}`;
  return (
    <div className="flex flex-col gap-1">
      <span id={`${id}-label`} className="text-xs text-muted-foreground">
        {SEND_BACK_LABELS.step}
      </span>
      <Select items={Object.fromEntries(steps.map((_, i) => [String(i + 1), words(i + 1)]))} value={String(step)} onValueChange={(v) => onChange(Number(v))}>
        <SelectTrigger aria-labelledby={`${id}-label`} className="w-full min-w-0 *:data-[slot=select-value]:block *:data-[slot=select-value]:truncate">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {steps.map((_, i) => (
            <SelectItem key={i} value={String(i + 1)} className="max-w-[min(36rem,90vw)]">
              <span className="truncate">{words(i + 1)}</span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

/** *What it printed, if anything*: a box in the code face, as an output field's, with its line count, and the refusal under it where it is too long. */
export function SendBackPrinted({ id, value, refused, onChange }: { id: string; value: string; refused: string | null; onChange: (v: string) => void }) {
  const lines = lineCount(value);
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-xs text-muted-foreground">
        {SEND_BACK_LABELS.printed}
      </label>
      <Textarea
        id={id}
        autoComplete="off"
        spellCheck={false}
        value={value}
        placeholder="Paste it here"
        aria-invalid={refused ? true : undefined}
        aria-describedby={`${id}-lines${refused ? ` ${id}-err` : ""}`}
        onChange={(e) => onChange(e.target.value)}
        className="max-h-[8lh] min-h-[3lh] resize-y overflow-auto font-mono text-xs leading-normal whitespace-pre"
      />
      <span id={`${id}-lines`} className="text-xs text-muted-foreground">
        {lines === 1 ? "1 line" : `${lines} lines`}
      </span>
      {refused && (
        <p id={`${id}-err`} role="alert" className="text-xs text-destructive">
          {refused}
        </p>
      )}
    </div>
  );
}
