/** A gate's time as its line says it, below `chain.ts` and the gates it judges, so a gate never loads the chain for it (AFK-5217). */

/** "26h", "3d 2h", "45m". */
export function span(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h${m % 60 ? ` ${m % 60}m` : ""}`;
  return `${Math.floor(h / 24)}d${h % 24 ? ` ${h % 24}h` : ""}`;
}
