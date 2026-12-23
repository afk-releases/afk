/** A class only each variant of `Button` draws, read in this order, since ghost's hover is outline's too. */
const MARKS = [
  ["default", "bg-primary"],
  ["outline", "border-border"],
  ["secondary", "bg-secondary"],
  ["destructive", "bg-destructive/10"],
  ["link", "underline-offset-4"],
  ["ghost", "hover:bg-muted"],
] as const;

/**
 * A dialog's footer presses in order, each as its variant and its words
 * ("ghost Cancel", "default Publish"), so a test reads the UX standard's *A
 * dialog's footer opens with its dismiss press and ends with its act*
 * (AFK-14973).
 */
export function footerPresses(dialog: Element): string[] {
  return [...dialog.querySelectorAll('[data-slot="dialog-footer"] button')].map((b) => {
    const classes = b.className.split(/\s+/);
    const variant = MARKS.find(([, mark]) => classes.includes(mark))?.[0] ?? "unknown";
    return `${variant} ${b.textContent}`;
  });
}
