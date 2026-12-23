/**
 * `ProductOverview`'s card, which is the app's one card anatomy: Settings' cards, the Macs card among them.
 *
 * On a Settings page a card with an `id` is a section (AFK-980): the list
 * down the page's left side names it by `section`, or by its label, and its
 * anchor is the id — `/settings#model-accounts` lands on it.
 */
export default function Card({
  label,
  action,
  id,
  section,
  children,
}: {
  label: string;
  action?: React.ReactNode;
  /** The card's anchor, and what makes it a section of a Settings page. */
  id?: string;
  /** Its name in the section list, where the label carries a count. */
  section?: string;
  children: React.ReactNode;
}) {
  return (
    <section
      id={id}
      data-section={id ? (section ?? label) : undefined}
      className="scroll-mt-4 rounded-lg border border-border bg-card px-3.5 py-3"
    >
      {/* A press its head can't share a line with wraps beneath it, whole, as a team's record needs in a phone's column (AFK-14974). */}
      <div className="flex min-h-7 flex-wrap items-center gap-2.5">
        <h2 className="min-w-0 text-2xs font-medium uppercase tracking-wide text-muted-foreground">
          {label}
        </h2>
        {action && <span className="ml-auto">{action}</span>}
      </div>
      <div className="mt-2 flex flex-col gap-1.5">{children}</div>
    </section>
  );
}

/**
 * What a card whose read only an Admin at All clients may make says to
 * anyone else, in place of its value (AFK-5740).
 */
export function OnlyAdminAllSees({ what }: { what: string }) {
  return <p className="text-sm text-muted-foreground">Only an Admin at All clients sees {what}.</p>;
}
