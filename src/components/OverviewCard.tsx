"use client";

/**
 * The Overview's card, below `ProductOverview.tsx` and every card drawn
 * on it, so a card it shows never loads it back (AFK-5217).
 */

/** One Overview card: a label, an optional right-aligned control, a body. */
export function Card({
  label,
  action,
  id,
  children,
}: {
  label: string;
  action?: React.ReactNode;
  /** An anchor, for a control elsewhere on the page that goes to this card. */
  id?: string;
  children: React.ReactNode;
}) {
  return (
    <section id={id} className="scroll-mt-4 rounded-lg border border-border bg-card px-3.5 py-3">
      {/* Wraps rather than overflowing: a wordy action ("Run an architecture
          pass now") is wider than a 320pt card beside its head (AFK-1011). */}
      <div className="flex min-h-7 flex-wrap items-center gap-2.5">
        <h2 className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">
          {label}
        </h2>
        {action && <span className="ml-auto">{action}</span>}
      </div>
      <div className="mt-2 flex flex-col gap-1.5">{children}</div>
    </section>
  );
}
