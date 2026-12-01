"use client";

import { useState, type ReactNode } from "react";
import { CornerDownRight, type LucideIcon } from "lucide-react";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { useCompactViewport } from "@/lib/client-data";
import { tooLongWords } from "@/lib/typed-bounds";
import PressRefusal from "./PressRefusal";

/* ---------------------------------------------------------------------------
 * The Redirect sheet (AFK-1951, built for AFK-1909's plan and AFK-1862's):
 * your words on an Inbox item, sent to whoever redraws it. One sheet, its
 * send button named for where the words go — *Send to the product manager*
 * on a proposal (and on What to place next, AFK-1952), and AFK-1862's own on
 * a journey, which puts its step picker in `lead`, above the words. It
 * rises from the foot on a phone and sits at the side at a desk.
 *
 * Reject borrows it too, its words optional (`wordsOptional`), and so does
 * a failure's Let through (AFK-5870), with its own icon, its box's name and
 * its busy word.
 *
 * It sends nothing itself: `onSend` is the item's own write, drawn through
 * `useWrite`, and answers with an error to show or null once sent.
 * ------------------------------------------------------------------------- */

export function RedirectSheet({
  open,
  onClose,
  title,
  what,
  lead,
  placeholder,
  send,
  onSend,
  wordsOptional = false,
  icon: Icon = CornerDownRight,
  wordsName = "What should change",
  busyWord = "Sending…",
  most,
}: {
  open: boolean;
  onClose: () => void;
  /** The sheet's heading: "Redirect" and what is redirected. */
  title: string;
  /** One line under it saying what sending does. */
  what: string;
  /** Anything above the words: a journey's step picker. */
  lead?: ReactNode;
  placeholder: string;
  /** The send button's words: where they go. */
  send: string;
  onSend: (words: string) => Promise<string | null>;
  /** A Reject's words may be left out, where a Redirect's may not. */
  wordsOptional?: boolean;
  /** The heading's icon: Redirect's, unless the press is another's. */
  icon?: LucideIcon;
  /** The words box's accessible name. */
  wordsName?: string;
  /** The send button's words while it sends. */
  busyWord?: string;
  /** The most characters the words may run to, said at the box once they pass it (AFK-8984). */
  most?: number;
}) {
  const compact = useCompactViewport();
  const [words, setWords] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const long = most === undefined ? null : tooLongWords(words.trim().length, most);

  async function submit() {
    setBusy(true);
    setError(null);
    const failed = await onSend(words.trim());
    setBusy(false);
    if (failed) {
      setError(failed);
      return;
    }
    setWords("");
    onClose();
  }

  return (
    <Sheet open={open} onOpenChange={(next) => !next && !busy && onClose()}>
      <SheetContent
        side={compact ? "bottom" : "right"}
        className={compact ? "max-h-[85dvh] gap-3 overflow-y-auto rounded-t-xl px-4 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))]" : "w-full gap-3 px-5 py-4 sm:max-w-md"}
      >
        <div className="flex flex-col gap-1 pr-8">
          <SheetTitle className="flex items-center gap-2 text-base font-medium">
            <Icon aria-hidden className="size-4 text-muted-foreground" />
            {title}
          </SheetTitle>
          <SheetDescription className="text-xs leading-normal">{what}</SheetDescription>
        </div>
        {lead}
        <Textarea
          autoFocus
          aria-label={wordsName}
          placeholder={placeholder}
          value={words}
          onChange={(e) => setWords(e.target.value)}
          className="min-h-32 text-sm"
          disabled={busy}
        />
        {long && <p role="status" className="text-xs text-destructive">{long}</p>}
        <PressRefusal line={error} />
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="ghost" className="min-h-11 lg:min-h-8" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button className="min-h-11 lg:min-h-8" onClick={() => void submit()} disabled={busy || !!long || (!wordsOptional && !words.trim())}>
            {busy ? busyWord : send}
          </Button>
        </div>
      </SheetContent>
    </Sheet>
  );
}
