/**
 * The pieces every section of Metrics draws with (AFK-11279, moved out of
 * `MetricsView.tsx` so the Code health section's own file draws with them
 * too): a section's head, a headline tile and its sparkline.
 */

export const panel = "rounded-lg border border-border bg-card p-3.5 sm:p-4";
export const cardHead = "text-2xs font-medium tracking-wider text-muted-foreground uppercase max-sm:text-xs";

export function SectionHead({ title, blurb }: { title: string; blurb: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 pt-1 sm:flex-row sm:items-baseline sm:gap-3">
      <h2 className="text-base font-semibold sm:shrink-0 sm:text-[15px] sm:whitespace-nowrap">{title}</h2>
      <span className="text-sm text-muted-foreground sm:text-xs">{blurb}</span>
    </div>
  );
}

/**
 * One headline figure: the number, six weeks of it, how it moved on the week
 * before, and what it is made of. `long` and `short` are the same sentence
 * for a desktop tile and a phone one, two to a row.
 */
export function Tile({
  label,
  shortLabel,
  value,
  unit,
  spark,
  sparkSuccess,
  delta,
  better,
  detail,
  className = "",
}: {
  label: string;
  /** The label on a phone tile, where it differs. */
  shortLabel?: string;
  value: string;
  /** A word after the number, on a desktop tile only. */
  unit?: string;
  spark: (number | null)[];
  /** The bars to draw green rather than grey or mauve: a week that went the good way. */
  sparkSuccess?: boolean[];
  delta: { long: string; short: string } | null;
  /** Whether the move is the good way: green when it is. */
  better: boolean | null;
  detail: { long: string; short: string };
  className?: string;
}) {
  return (
    <section aria-label={label} className={`${panel} flex min-w-0 flex-col gap-1.5 sm:gap-2 ${className}`}>
      <h3 className={cardHead}>
        {shortLabel ? (
          <>
            <span className="max-sm:hidden">{label}</span>
            <span className="sm:hidden">{shortLabel}</span>
          </>
        ) : (
          label
        )}
      </h3>
      <div className="flex items-end justify-between gap-2">
        <span className="text-[28px] leading-none font-semibold sm:text-3xl">
          {value}
          {unit && <span className="text-sm font-normal text-muted-foreground max-sm:hidden"> {unit}</span>}
        </span>
        <Sparkline values={spark} success={sparkSuccess} />
      </div>
      {delta && (
        <span
          className={`text-sm sm:text-xs ${better === null ? "text-muted-foreground" : better ? "text-success" : "text-warning"}`}
        >
          <span className="max-sm:hidden">{delta.long}</span>
          <span className="sm:hidden">{delta.short}</span>
        </span>
      )}
      <span className="text-sm text-muted-foreground sm:text-xs">
        <span className="max-sm:hidden">{detail.long}</span>
        <span className="sm:hidden">{detail.short}</span>
      </span>
    </section>
  );
}

/**
 * Six bars, the week shown last and in mauve. A null is a stub: not recorded,
 * or nothing to take a figure over. `small` is a table row's, 20 px high.
 */
export function Sparkline({
  values,
  small = false,
  success,
}: {
  values: (number | null)[];
  small?: boolean;
  success?: boolean[];
}) {
  const max = Math.max(0, ...values.map((v) => v ?? 0)) || 1;
  const height = small ? 20 : 28;
  return (
    <div
      aria-hidden
      className={`flex shrink-0 items-end gap-0.5 sm:gap-[3px] ${small ? "h-[18px] sm:h-5" : "h-6 sm:h-7"}`}
    >
      {values.map((v, i) => (
        <div
          key={i}
          className={`w-[5px] rounded-[1px] sm:w-[7px] ${
            v === null
              ? "bg-border"
              : success?.[i]
                ? "bg-success"
                : i === values.length - 1
                  ? "bg-primary"
                  : "bg-muted-foreground/50"
          }`}
          style={{
            height: v === null ? 2 : Math.max(2, Math.round((v / max) * height)),
          }}
        />
      ))}
    </div>
  );
}
