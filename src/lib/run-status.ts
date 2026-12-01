/*
 * How long ago something happened, in the words the app's rows use. The
 * runs a Mac's afk started on the host, which this module once described,
 * went with AFK-2282; how a workshop environment's link was reached went
 * with AFK-10549.
 */

/**
 * How long ago, in the phrase a row uses. Coarse on purpose —
 * nobody reads a result to the second, and a row that ticks every
 * second is a row that moves while you look at it.
 */
export function ago(iso: string, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`;
}
