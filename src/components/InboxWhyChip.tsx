/**
 * Why an open item is in its tab (AFK-1040), as an outlined chip, mauve in
 * Yours and Unclaimed and grey in Others', since it isn't the reader's there
 * (AFK-13843): "Waiting on you · you own AFK-12". The Inbox's one why chip,
 * which every item's pane draws, a Team's, a New team's and a Guest's
 * included (AFK-14974).
 */
export default function InboxWhyChip({ why, others = false }: { why: string; others?: boolean }) {
  const tone = others ? "border-border text-muted-foreground" : "border-primary/40 text-primary";
  return <span className={`w-fit rounded-full border px-2 py-0.5 text-2xs ${tone}`}>{why}</span>;
}
