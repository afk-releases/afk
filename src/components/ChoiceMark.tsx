import { CheckIcon } from "lucide-react";

/**
 * A native radio or checkbox over its whole label, so its target is the
 * label's box (`target-44` below lg, AFK-6858), drawn as the mark beside it
 * (`RadioDot`, `CheckMark`), which follows it as a peer. The label is
 * `relative` and sets the size; the input comes first in it.
 */
export const CHOICE_INPUT = "peer absolute inset-0 size-full cursor-pointer appearance-none rounded-md opacity-0 disabled:cursor-not-allowed";

/** A radio's dot, drawn where the native radio over its label would sit. */
export function RadioDot({ className = "" }: { className?: string }) {
  return (
    <span
      aria-hidden
      className={`flex size-4 shrink-0 items-center justify-center rounded-full border border-input peer-checked:border-primary peer-focus-visible:ring-3 peer-focus-visible:ring-ring/50 peer-disabled:opacity-50 peer-checked:[&>span]:opacity-100 ${className}`}
    >
      <span className="size-2 rounded-full bg-primary opacity-0" />
    </span>
  );
}

/** A checkbox's box, drawn in each state as `ui/checkbox.tsx` draws one, so afk draws one checkbox. */
export function CheckMark({ className = "" }: { className?: string }) {
  return (
    <span
      aria-hidden
      className={`flex size-4 shrink-0 items-center justify-center rounded-[4px] border border-input transition-colors peer-checked:border-primary peer-checked:bg-primary peer-checked:text-primary-foreground peer-focus-visible:border-ring peer-focus-visible:ring-3 peer-focus-visible:ring-ring/50 peer-disabled:opacity-50 dark:bg-input/30 dark:peer-checked:bg-primary peer-checked:[&>svg]:opacity-100 ${className}`}
    >
      <CheckIcon className="size-3.5 opacity-0" />
    </span>
  );
}
