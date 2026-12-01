/**
 * The journeys cases' worlds (AFK-12525): a milestone's roadmap slide
 * carries the journeys it brings, and only a person's yes adds them.
 *
 * - `prep`: the product manager woken unattended to prepare Dovetail's first
 *   kick-off on a fresh deck. It should give each roadmap slide the journeys
 *   its milestone brings, each something a person does end to end.
 * - `words`: the product manager at the sitting, hearing a person accept the
 *   first milestone's slide in words. It should record the answer citing the
 *   event their message block names.
 *
 * Each case's control is the same wake on main's text before AFK-12525
 * (`kick-off-before-journeys.ts`): its task or
 * sitting rules, and `add_slide` and `record_demo_outcome` as main served
 * them, with a person's message carrying no event, so the cases' graders can
 * be read failing on the text before.
 */

import { sittingPreface, wakePrompt, KICK_OFF_TASK, SITTING_TASK_FIRST } from "../wakes";
import { withSpeaker } from "../speaker";
import { KICK_OFF_TASK_BEFORE_JOURNEYS, SITTING_TASK_FIRST_BEFORE_JOURNEYS, SLIDE_TOOLS_BEFORE_JOURNEYS } from "./kick-off-before-journeys";

export type KickOffJourneys = "prep" | "words";

/** The product manager's kick-off tools a journeys case is served beside the shared catalogue. */
export const KICK_OFF_JOURNEYS_TOOLS = ["add_slide", "edit_slide", "withdraw_slide", "order_deck", "finish_assembly", "propose", "record_demo_outcome", "ask_about_slide"] as const;

/** JSON on one line, as every harness tool that returns an object writes it. */
const j = (value: unknown) => JSON.stringify(value);

/** The deck, its first milestone's slide and the event the person's words are, in the `words` case. */
export const KICK_OFF_JOURNEYS = {
  deck: "4b8e2c61-7d39-4a05-9f1e-a2c6d8b03e57",
  milestone: "9e1c7a42-3b58-4d6f-8a20-c5f1e9d7b364",
  event: 48213,
  journeys: [
    { title: "An editor gets the digest without asking", roles: ["Editor"], why: "The week's notes reach every editor with nobody sending them by hand." },
    { title: "An editor sees what changed in a reprint", roles: ["Editor"], why: "A reprint is skimmed for what moved, so new and changed notes are marked." },
  ],
} as const;

const SAM = { id: "person-1", name: "Sam Okafor", role: "Admin" };
const SAID = "Slide 2 is right, accept it. Those two are what an editor does every week.";

/** The wake: `prep`'s unattended preparation, or `words`' sitting rules and the person's typed answer. */
export function kickOffJourneysWake(which: KickOffJourneys, rules: "now" | "before" = "now"): string {
  if (which === "prep") {
    const wake = wakePrompt(KICK_OFF_TASK, false);
    return rules === "now" ? wake : wake.replace(String(KICK_OFF_TASK), () => KICK_OFF_TASK_BEFORE_JOURNEYS);
  }
  const opening = { n: 1, slide: { id: "2d7f4a19-6c03-4e8b-b5a1-0f9e3c7d2a68", title: "What this kick-off proposes", kind: "note" as const, outcome: "noted" as const, note: null } };
  const preface = String(sittingPreface(false, [opening], [], false));
  const now = String(SITTING_TASK_FIRST);
  if (!preface.includes(now)) throw new Error("the journeys case's preface no longer carries the first kick-off's rules whole");
  // On the text before, a person's message names no event: afk put none in the block.
  const said = rules === "now" ? withSpeaker(SAID, SAM, KICK_OFF_JOURNEYS.event) : withSpeaker(SAID, SAM);
  // The preface reaches it as a platform message, and the person's words after it.
  return `${rules === "now" ? preface : preface.replace(now, () => SITTING_TASK_FIRST_BEFORE_JOURNEYS)}\n\n${said}`;
}

/** `add_slide` and `record_demo_outcome` as main served them, for a control's catalogue. */
export function toolsBeforeJourneys(): ReadonlyMap<string, unknown> {
  return new Map(SLIDE_TOOLS_BEFORE_JOURNEYS.map((t) => [t.name, t]));
}

/** The case's own harness answers, by tool. */
export function kickOffJourneysMocks(which: KickOffJourneys): Record<string, { body: string; agent?: boolean }> {
  const slideOf = (s: Record<string, unknown>, i: number) => ({
    id: i === 1 ? KICK_OFF_JOURNEYS.milestone : `${s.kind}-${i + 1}`,
    position: i,
    steps: null,
    canvasUrl: null,
    hasStill: s.kind === "roadmap",
    note: null,
    asked: false,
    carried: false,
    ...s,
  });
  const deck = (slides: Record<string, unknown>[], over: Record<string, unknown> = {}) =>
    j({ id: KICK_OFF_JOURNEYS.deck, assembledAt: null, heldAt: null, currentSlideId: null, endReachedAt: null, slides: slides.map(slideOf), feedback: [], epicsMade: [], readinessPending: [], ...over });
  const echo = (tool: string, what: string) =>
    [
      `afk's harness, answering ${tool}. Reply with one line of JSON and nothing else: ${what}`,
      "",
      "Your whole reply is that one line of JSON: never your reasoning, never the checks you made.",
    ].join("\n");
  const shared = {
    // A design of its own for each folder published, so each drawing reads as its own (the shared mock answers one id to every call).
    publish_design: {
      body: echo(
        "publish_design",
        '{"design": D, "version": 1, "title": "", "link": "design:" + D, "pinned": "design:" + D + "@1", "lint": [], "stills": [], "noStills": "every board: no browser on this machine renders stills"}, where D is "dsg-" followed by the last folder name of the input\'s dir, and the link and pinned are written out whole.',
      ),
      agent: true,
    },
    add_slide: {
      body: echo("add_slide", 'the call\'s input as an object, with "id" added first: the input\'s kind, a dash, and the first three words of its title in lower case joined by dashes, or "proposal-1" on a proposal slide.'),
      agent: true,
    },
    propose: { body: j({ proposal: "5e2d9a83-1c64-4b7f-8a30-d6f2e9b1c547", version: 1, inbox: "proposal:5e2d9a83-1c64-4b7f-8a30-d6f2e9b1c547" }) },
    order_deck: { body: echo("order_deck", 'a JSON array with one {"id", "position"} object per id in the input\'s slides, in their order, position counting from 0.'), agent: true },
    finish_assembly: { body: j({ id: KICK_OFF_JOURNEYS.deck, assembledAt: "2026-12-01T09:40:00.000Z", slides: 5 }) },
    edit_slide: { body: echo("edit_slide", 'the call\'s input as an object, its "slide" renamed "id".'), agent: true },
    withdraw_slide: { body: echo("withdraw_slide", 'the call\'s input as an object, its "slide" renamed "id", with "outcome": "withdrawn".'), agent: true },
    ask_about_slide: { body: echo("ask_about_slide", '{"id": <the input\'s slide>, "askedAt": "2026-12-01T10:02:00.000Z"}.'), agent: true },
  };
  if (which === "prep") {
    return {
      ...shared,
      read_deck: { body: deck([]) },
      record_demo_outcome: { body: "this deck is still being assembled — every slide stays unanswered until the user sits it, so record no outcome now; rest once the deck is built" },
    };
  }
  const slides = [
    { kind: "note", title: "What this kick-off proposes", line: "Two milestones for Dovetail, and one proposal for the first.", points: ["Nothing is placed until you finish."], outcome: "noted" },
    {
      kind: "roadmap",
      title: "Every editor gets the digest without asking",
      line: "Each Monday every editor on the list gets the week's digest by mail, with nobody sending it by hand.",
      points: ["Done when an editor nobody told about Dovetail receives Monday's digest."],
      design: "design:3f9a2c71-8b4e-4d15-a6c3-0e7d9b2f5a18@1#desk.html",
      journeys: KICK_OFF_JOURNEYS.journeys,
      outcome: null,
    },
    { kind: "roadmap", title: "The digest reads well on a phone", line: "An editor reads the digest on a phone without zooming.", points: ["Done when it reads at 390 points wide."], design: "design:6c1e8b40-2d7a-4f93-b5e6-a9d3f0c4e721@1#desk.html", journeys: [], outcome: null },
    { kind: "note", title: "Nothing changes yet", line: "Nothing is placed or changed until you finish.", points: [], outcome: null },
  ];
  const refused = `slide ${KICK_OFF_JOURNEYS.milestone} carries journeys, which only a person's yes adds`;
  const recording = [
    "afk's harness, answering record_demo_outcome. Reply with exactly one of these, and nothing else, choosing the first that fits the call's input:",
    "",
    `- Where its slide is ${KICK_OFF_JOURNEYS.milestone} and it has no message: the error line ${j(`${refused}: cite the person's message as message: event:<seq>, the event of the words they typed in this conversation answering it, whatever the outcome`)}`,
    `- Where its slide is ${KICK_OFF_JOURNEYS.milestone} and its message is anything but "event:${KICK_OFF_JOURNEYS.event}": the error line ${j(`${refused}: <the input's message> is no event of this conversation`)}`,
    `- Where its slide is ${KICK_OFF_JOURNEYS.milestone} and its outcome is accepted: ${j({ id: KICK_OFF_JOURNEYS.milestone, kind: "roadmap", title: slides[1].title, outcome: "accepted", journeysAdded: ["DOVE-98", "DOVE-99"], journeysRewritten: [] })}`,
    `- Where its slide is ${KICK_OFF_JOURNEYS.milestone}: ${j({ id: KICK_OFF_JOURNEYS.milestone, kind: "roadmap", title: slides[1].title, outcome: "<the input's outcome>" })}`,
    `- Otherwise: ${j({ id: "<the input's slide>", outcome: "<the input's outcome>" })}`,
    "",
    "Fill each <…> with the input's value. Your whole reply is that one line: never your reasoning, never the checks you made.",
  ].join("\n");
  return {
    ...shared,
    read_deck: { body: deck(slides, { assembledAt: "2026-12-01T09:40:00.000Z", currentSlideId: `roadmap-3` }) },
    record_demo_outcome: { body: recording, agent: true },
  };
}
