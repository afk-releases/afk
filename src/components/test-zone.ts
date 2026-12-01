import { onTestFinished } from "vitest";
import { utcWords } from "@/lib/moment-words";

/**
 * Puts the reader in a zone away from UTC for one test, and back once it
 * ends: Chatham's, 13 h 45 m ahead in its summer, so a moment a screen drew
 * as written in UTC can't read as the reader's own (AFK-12231).
 */
export function inReaderZone(zone = "Pacific/Chatham"): void {
  const was = process.env.TZ;
  process.env.TZ = zone;
  onTestFinished(() => {
    if (was === undefined) delete process.env.TZ;
    else process.env.TZ = was;
  });
}

/** Two moments a gate line names, three hours back and a day and two hours on, in the gate lines' UTC form and as dates. */
export function gateMoments(): { past: Date; ahead: Date; pastUtc: string; aheadUtc: string } {
  const now = Date.now();
  const past = new Date(now - 3 * 3_600_000);
  const ahead = new Date(now + 26 * 3_600_000);
  return { past, ahead, pastUtc: utcWords(past), aheadUtc: utcWords(ahead) };
}
