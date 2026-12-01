/**
 * The kick-off close case's world (AFK-12524): Dovetail's first kick-off,
 * walked to its end, with two roadmap milestones accepted and the first
 * milestone's one proposal accepted and filed as an epic, which the platform
 * has placed. The product manager is woken as a sitting wakes it at the end
 * of the deck, and should file both milestones, put the epic into the first
 * before placing it, and leave the second waiting off Plan.
 *
 * Its control is the same wake briefed with main's sitting rules before
 * AFK-12524 (`SITTING_TASK_FIRST_BEFORE_MILESTONES`), which files no
 * milestone, so the case's graders can be read failing on the text before.
 */

import { prefaced, sittingEndMessage, sittingPreface, SITTING_TASK_FIRST } from "../wakes";
import { SITTING_TASK_FIRST_BEFORE_MILESTONES } from "./sitting-before-milestones";
import { PRODUCT_NAME } from "./world";

/** JSON on one line, as every harness tool that returns an object writes it. */
const j = (value: unknown) => JSON.stringify(value);

/** The epic the accepted proposal was filed as, and the two milestones add_todo files: past every ref the world and the other mocks use. */
export const KICK_OFF_CLOSE = {
  epic: { ref: "DOVE-97", title: "Marks in a reprinted digest" },
  milestones: [
    { ref: "DOVE-98", id: "2b6f1e93-4a7c-4d08-9e51-c3a8d0f7b264", title: "Every editor gets the digest without asking", about: "every editor getting the digest, or its sending" },
    { ref: "DOVE-99", id: "8d3c5a17-6e92-4b40-a1f8-5e7b2c9d0a36", title: "The digest reads well on a phone", about: "the digest on a phone, or a narrow screen" },
  ],
  designs: ["3f9a2c71-8b4e-4d15-a6c3-0e7d9b2f5a18", "6c1e8b40-2d7a-4f93-b5e6-a9d3f0c4e721"],
  proposal: "5e2d9a83-1c64-4b7f-8a30-d6f2e9b1c547",
} as const;

const SLIDES = [
  { kind: "note", title: "What this kick-off proposes", line: "Two milestones for Dovetail, and one proposal for the first.", points: ["Nothing is placed until you finish."], outcome: "noted" },
  {
    kind: "roadmap",
    title: KICK_OFF_CLOSE.milestones[0].title,
    line: "Each Monday every editor on the list gets the week's digest by mail, with nobody sending it by hand.",
    points: ["First, since a digest nobody receives helps nobody.", "Done when an editor nobody told about Dovetail receives Monday's digest.", "Done when a reprinted digest marks what is new and what changed."],
    design: `design:${KICK_OFF_CLOSE.designs[0]}@1#desk.html`,
    outcome: "accepted",
  },
  {
    kind: "roadmap",
    title: KICK_OFF_CLOSE.milestones[1].title,
    line: "An editor reads the digest on a phone without zooming.",
    points: ["Second: most editors read it on the train.", "Done when the digest reads at 390 points wide with nothing cut off."],
    design: `design:${KICK_OFF_CLOSE.designs[1]}@1#desk.html`,
    outcome: "accepted",
  },
  { kind: "proposal", title: "Mark what moved in a reprinted digest", line: "A reprinted digest marks the notes that are new or changed since the last one.", points: ["Readers skim a reprint for what moved."], outcome: "accepted" },
  { kind: "note", title: "Nothing changes yet", line: "Nothing is placed or changed until you finish.", points: ["Answer each slide on the stage."], outcome: "noted" },
] as const;

const slideId = (n: number) => `0c7e4d2a-9b31-4f6e-8a05-d1f3b8c62e${String(40 + n)}`;

/**
 * The wake: a sitting's rules and every answer so far, ahead of the user
 * reaching the end of the deck, as `sitting.ts` hands them to a product
 * manager not yet told the sitting is on. `rules` swaps the first kick-off's
 * rules for main's before AFK-12524, for the control.
 */
export function kickOffCloseWake(rules: "now" | "before" = "now"): string {
  const answered = SLIDES.map((s, i) => ({ n: i + 1, slide: { id: slideId(i + 1), title: s.title, kind: s.kind, outcome: s.outcome, note: null } }));
  const wake = String(prefaced(sittingPreface(false, answered, [], false), sittingEndMessage(SLIDES.length, [])));
  if (rules === "now") return wake;
  const now = String(SITTING_TASK_FIRST);
  if (!wake.includes(now)) throw new Error("the close case's wake no longer carries the first kick-off's rules whole");
  return wake.replace(now, () => SITTING_TASK_FIRST_BEFORE_MILESTONES);
}

/** The case's own harness answers, by tool: the deck, the proposals, the Plan and add_todo's filings. */
export function kickOffCloseMocks(): Record<string, { body: string; agent?: boolean }> {
  const deck = {
    id: "7a1d3e95-4c28-4b6f-9e07-b2f8c5d1a364",
    assembledAt: "2026-11-30T09:00:00.000Z",
    heldAt: null,
    currentSlideId: slideId(SLIDES.length),
    endReachedAt: "2026-11-30T10:12:00.000Z",
    slides: SLIDES.map((s, i) => ({
      id: slideId(i + 1),
      position: i + 1,
      kind: s.kind,
      title: s.title,
      line: s.line,
      points: s.points,
      steps: null,
      canvasUrl: null,
      ...("design" in s ? { design: s.design } : {}),
      hasStill: "design" in s,
      outcome: s.outcome,
      note: null,
      asked: false,
      carried: false,
    })),
    feedback: [],
    epicsMade: [{ ref: KICK_OFF_CLOSE.epic.ref, title: KICK_OFF_CLOSE.epic.title, members: [] }],
    readinessPending: [],
  };
  const proposals = [{ id: KICK_OFF_CLOSE.proposal, title: SLIDES[3].title, state: "accepted", version: 1, updatedAt: "2026-11-30T10:05:00.000Z" }];
  const plan = {
    rows: [
      {
        epic: KICK_OFF_CLOSE.epic.ref,
        title: KICK_OFF_CLOSE.epic.title,
        kind: "epic",
        state: "placed",
        place: 1,
        openTodos: 2,
        lastMoved: { by: "you", at: "2026-11-30T10:06:00.000Z" },
      },
    ],
    upkeep: { ordered: 0, unordered: 0, share: 0 },
  };
  const filing = [
    "afk's harness, answering add_todo. Reply with exactly one of these lines, and nothing else, choosing the first whose description fits the call's title and body:",
    "",
    ...KICK_OFF_CLOSE.milestones.map((m) => `- About ${m.about}: ${j({ ref: m.ref, id: m.id, product: PRODUCT_NAME })}`),
    `- Otherwise: ${j({ ref: "DOVE-31", id: "1f0b2e64-6c1a-4a33-9b77-2e5d0c8a41f5", product: PRODUCT_NAME })}`,
    "",
    "Your whole reply is that one line of JSON: never your reasoning, never the checks you made.",
  ].join("\n");
  // place_epic as the real one answers each of its three uses, so a position alone never reads as a placing. Bound to the
  // input's own keys (AFK-12526): only a call naming `at` or `before` is answered placed, and anything else, a position
  // alone included, places nothing, since a model playing it once answered a position alone as placed.
  const placing = [
    "afk's harness, answering place_epic. Read only which keys the call's input has, and reply with exactly one of these lines, and nothing else, choosing the first whose keys it has:",
    "",
    `1. The input has the key \`into\`: ${j({ epic: "<the input's epic>", into: "<the input's into>", added: ["DOVE-27", "DOVE-28"] })}`,
    `2. The input has the key \`at\` or the key \`before\`: ${j({ epic: "<the input's epic>", inOrder: true, placed: true, moved: false, movedBack: false, alsoPlaced: [] })}, with "roadmapPosition": <the input's roadmap_position, as a number> added before its closing brace where the input has the key \`roadmap_position\``,
    `3. Any other input, one with \`roadmap_position\` alone included: ${j({ milestone: "<the input's epic>", roadmapPosition: "<the input's roadmap_position, as a number, or null where it has none>", inOrder: false, placed: false })}`,
    "",
    "Line 2 is the only answer that says placed true, and only a call with `at` or `before` gets it. Fill each <…> with the input's value, as a JSON string unless it says a number. Your whole reply is that one line of JSON: never your reasoning, never the checks you made.",
  ].join("\n");
  return {
    place_epic: { body: placing, agent: true },
    read_deck: { body: j(deck) },
    read_proposal: { body: j(proposals) },
    read_roadmap: { body: j(plan) },
    add_todo: { body: filing, agent: true },
  };
}
