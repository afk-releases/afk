import { format } from "date-fns/format";
import { isSameDay } from "date-fns/isSameDay";
import { isSameYear } from "date-fns/isSameYear";
import type { RoadmapJourneyStanding, RoadmapMilestoneStands } from "./domain/role-pages";

/**
 * The words a row of the roadmap's list says (AFK-12522, the plan's words
 * table): where the milestone stands, and its journeys' count and standing.
 */

/** When a milestone was reached: its time today, its day this year, and its day and year before that. */
export function reachedWords(at: string, now: Date = new Date()): string {
  const d = new Date(at);
  if (isSameDay(d, now)) return format(d, "HH:mm");
  return isSameYear(d, now) ? format(d, "d MMM") : format(d, "d MMM yyyy");
}

/** Where a milestone stands, as its row says it, in every state but reached, which names its moment. */
const STANDS_WORDS: Record<Exclude<RoadmapMilestoneStands["kind"], "reached">, string> = {
  under_way: "Under way",
  placed: "Placed",
  not_placed: "Not placed yet",
  iced: "Iced",
  waiting: "Waiting for work",
};

/** Where a milestone stands, as its row says it. */
export function standsWords(stands: RoadmapMilestoneStands, now: Date = new Date()): string {
  return stands.kind === "reached" ? `Reached ${reachedWords(stands.at, now)}` : STANDS_WORDS[stands.kind];
}

/** Each standing as Journeys words it (`STANDING_FILTER`), in lower case inside the line, in the order a journey moves through them. */
const STANDING_WORDS: [RoadmapJourneyStanding, string][] = [
  ["being_built", "being built"],
  ["complete", "complete, not accepted yet"],
  ["waiting", "waiting for you"],
  ["changed", "changed"],
  ["accepted", "accepted"],
  ["retired", "retired"],
];

/**
 * A milestone's journeys: "1 journey · accepted", "2 journeys · being built"
 * where they all stand alike, else each standing counted, "2 journeys · 1
 * being built, 1 waiting for you". Null where its `Journey:` line names none.
 */
export function journeysWords(journeys: readonly RoadmapJourneyStanding[]): string | null {
  if (journeys.length === 0) return null;
  const head = `${journeys.length} ${journeys.length === 1 ? "journey" : "journeys"}`;
  const counted = STANDING_WORDS.flatMap(([kind, word]) => {
    const n = journeys.filter((j) => j === kind).length;
    return n > 0 ? [{ n, word }] : [];
  });
  if (counted.length === 1) return `${head} · ${counted[0].word}`;
  return `${head} · ${counted.map((c) => `${c.n} ${c.word}`).join(", ")}`;
}
