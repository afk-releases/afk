/** The Monday (UTC) starting the ISO week a moment falls in, as YYYY-MM-DD: a day, an instant or milliseconds since the epoch. */
export function weekOf(when: string | number): string {
  const d = new Date(when);
  const day = (d.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day)).toISOString().slice(0, 10);
}
