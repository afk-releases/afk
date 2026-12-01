/**
 * What to place next's texts as main held them before AFK-12526 had its
 * rows name Plan milestones, word for word: the run-out's task as it renders
 * for the case's run-out, and `place_next` as main served it, with its
 * `design` and free-text milestone, which the case's control is woken with
 * and served (`MAINS_TEXT_SUFFIX`), so its graders can be read failing on
 * the text before. Literals, never built from a live constant, so rewording
 * the texts leaves them be.
 */
export const PLACE_NEXT_TASK_BEFORE_MILESTONES =
  "Placed work on this product runs out around 8 Dec 2026, at about $40 a day, so prepare What to place next, which stays in the user's Inbox until they place from it or redirect it. Call read_roadmap, and read this product's Roadmap document. List the next epics to place, in order, from the Roadmap's milestones in their order, enough to carry the order past that day. An epic already filed is ready once its acceptance criteria are written on it (set_acceptance). A piece of a milestone with no epic yet needs a proposal: draw it with the afk:design skill, publish_design it, and call propose, then list the proposal, never an epic filed ahead of the user's Accept; a proposal of yours still open may be listed as it stands. Call place_next with no rows first: it returns which design and version the Roadmap was last drawn at. As soon as you know which epics What to place next will list as ready, and before you call place_next with rows, call check_readiness with those epics' open todos: the ops manager reads each one's Setup line and criteria and files what its Do will need from outside a session \u2014 an amendment or an ask, each of which reaches the user's Inbox. You are told when its checks land. Never judge those needs yourself, and never hold What to place next for them. Redraw the Roadmap, as drawn milestones, only where it has changed since that drawing, publishing the new version to the same design; otherwise name no design and the last drawing is shown again. Then call place_next with rows, in order, each an epic's ref or a proposal's id with its milestone and one line saying what it is, and design where you redrew. That puts What to place next in the user's Inbox. Place nothing yourself: their Place in this order places the ready rows, and each waiting proposal takes its place when they accept it.";

/** `place_next` as main served it, as a catalogue lists a tool. */
export const PLACE_NEXT_TOOL_BEFORE_MILESTONES: { name: string; description: string; inputSchema: Record<string, unknown> } = {
  "name": "place_next",
  "description": "What to place next (AFK-1952): the list the user places from, in their Inbox, when this product's placed work is about to run out \u2014 the roadmap slide and the reminder in one. The platform wakes you for it; you never send one unasked. With no rows, it returns the current state: whether one is asked for (preparing) or open, the run-out, the rows as they are now (ready, placed, or waiting on a proposal), any Redirect the user gave and on which version, and lastDrawing, the design and version the Roadmap was last drawn at. With rows, it prepares it, or refreshes it after a Redirect, in place and unread again: rows are the next epics to place, in order, each with exactly one of epic (an epic's ref on this product's Roadmap, not placed yet, with its acceptance criteria written) or proposal (an open proposal's id, for work with no epic yet), and its milestone (the Roadmap milestone it falls under) and line (one sentence on what it is, for someone arriving cold). design is the Roadmap as drawn, its id or a design: link, only where you redrew it because the Roadmap changed since lastDrawing: name none and the last drawing is shown again. The platform puts each proposal row at its place, so the epic from an accepted proposal lands there among the neighbouring rows. withdraw, a line giving the reason, takes back one asked for or open that no longer applies. You place nothing: Place in this order is the user's press, and Redirect reaches you as a message.",
  "inputSchema": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "properties": {
      "rows": {
        "minItems": 1,
        "maxItems": 10,
        "type": "array",
        "items": {
          "type": "object",
          "properties": {
            "epic": {
              "type": "string",
              "minLength": 1
            },
            "proposal": {
              "type": "string",
              "minLength": 1
            },
            "milestone": {
              "type": "string"
            },
            "line": {
              "type": "string"
            }
          },
          "required": [
            "milestone",
            "line"
          ],
          "additionalProperties": false
        }
      },
      "design": {
        "description": "The Roadmap as drawn, where you redrew it: its id or a design: link",
        "type": "string",
        "minLength": 1
      },
      "withdraw": {
        "description": "Why one asked for or open no longer applies",
        "type": "string",
        "minLength": 1,
        "maxLength": 400
      }
    },
    "additionalProperties": false
  }
};
