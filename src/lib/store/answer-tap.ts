/**
 * Who hears each statement's rows as the store reads them (AFK-6139): the
 * stall profile, while a new leader's first minutes are profiled, so a hold
 * spent in postgres.js parsing rows, a socket callback that names no
 * caller, can name the statements whose rows arrived inside it. Null
 * otherwise, and then the store measures nothing. On `globalThis`, since
 * Next loads the store once per bundle.
 */
export type AnswerTap = (a: { text: string; rows: number; bytes: number }) => void;

const g = globalThis as unknown as { __afkAnswerTapV1?: AnswerTap | null };

export function setAnswerTap(tap: AnswerTap | null): void {
  g.__afkAnswerTapV1 = tap;
}

export function answerTap(): AnswerTap | null {
  return g.__afkAnswerTapV1 ?? null;
}

/** About how many bytes a result's rows hold: their strings' lengths, read off the first 2,000 rows and scaled. */
export function rowBytes(rows: Record<string, unknown>[]): number {
  const n = Math.min(rows.length, 2_000);
  let bytes = 0;
  for (let i = 0; i < n; i++) {
    for (const v of Object.values(rows[i])) {
      if (typeof v === "string") bytes += v.length;
      else if (v && typeof v === "object") bytes += 64;
      else bytes += 8;
    }
  }
  return n === 0 ? 0 : Math.round((bytes * rows.length) / n);
}
