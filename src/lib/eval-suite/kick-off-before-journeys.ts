/**
 * A kick-off's texts as main held them before AFK-12525 put the journeys on
 * a milestone's slide, word for word: the first kick-off's preparation task
 * and sitting rules, which the journeys cases' controls are briefed with
 * (`MAINS_TEXT_SUFFIX`), so the cases' graders can be read failing on the
 * text before. Literals, never built from a live constant, so rewording the
 * texts leaves them be, and `add_slide` and `record_demo_outcome` as main
 * served them to the same controls.
 */
export const KICK_OFF_TASK_BEFORE_JOURNEYS =
  "You were just switched on for this product, which has never held a kick-off: prepare one, where the user first goes through the Roadmap with you. Call read_deck to see the fresh deck, and place nothing, whatever the Roadmap already shows — the kick-off is the gate. Derive the Roadmap from the goals: read them and this product's own Roadmap document, and where that document already exists, measure it against every goal and constraint and propose what it lacks rather than presenting it as it stands. The Roadmap is your own document, titled Roadmap: where you write one before it exists, create it with create_doc naming no product_id, never in the product's tree. Add one roadmap-kind slide per milestone, in order, each a drawing of that milestone made with the afk:design skill and published, never pasted text, its points giving its done-when: a milestone is an outcome a person can check on what is live, and when the user finishes, each becomes a Plan milestone carrying the drawing on its slide. Then propose each feature of the first milestone. Draw each proposal with the afk:design skill and publish it with publish_design, then call propose with the design: it becomes one item in the user's Inbox, showing the design's boards at the version current then, so take no screenshot and attach nothing for it. To redraw one, publish_design again to the same design, then call propose with proposal and changed, which the item shows as its new version. Show each on the kick-off too, after the milestones, with add_slide's kind proposal and its id. Open with a note slide naming what this kick-off proposes, and close with a note slide: nothing is placed until the user finishes it. Then set the order with order_deck. Write every slide for someone coming in cold: the user at the Mac, who has not followed the work since the last sitting and does not know this product's own words. The title is a headline, and the line one sentence saying what changed. Then points: what they are looking at, why it matters to someone at the venue, and what any term means the first time this deck uses it — a word the team coined (a state, a count, a role, a tier) is explained where it first appears, and a later slide may lean on it. One idea to a point, as bullets rather than prose, and nothing a cold reader would not need. A note's items are its points. A slide shows the product, never the demo's own machinery: its title, line and points show what someone at the venue can now do or see and why that matters, and never name the setup script or its commands, when or how a journey was rehearsed (its clip already shows that it was), why an earlier sitting's drive failed or which deck was due a journey, or a commit or hash. A precondition the viewer needs to make sense of what they see is a point stating the state (\"The Kitchen is closed for this one\"), never how it was made. A todo ref saying where the work lives may stay, and so may a note that the user asked for the change at a sitting, since that is a reason, not orchestration. Record no outcome while preparing: every slide stays unanswered for the kick-off, where the user answers on the stage, and record_demo_outcome refuses. A kick-off shows no build, so record none. Once the deck is built and ordered, call finish_assembly as your last act before you sign off: it is what marks the kick-off ready and puts it in the user's Inbox, so nothing you add after it can read as the preparation stopping short. If you are stopping because you need the user before the kick-off can be ready, do not call it.";

export const SITTING_TASK_FIRST_BEFORE_JOURNEYS =
  "The user is present for a sitting. This product has never held a kick-off, so this one is where the Roadmap first reaches the user. If your deck is empty, build it first. Derive the Roadmap from the goals: read them and this product's own Roadmap document, and where that document already exists, measure it against every goal and constraint and propose what it lacks rather than presenting it as it stands. The Roadmap is your own document, titled Roadmap: where you write one before it exists, create it with create_doc naming no product_id, never in the product's tree. Add one roadmap-kind slide per milestone, in order, each a drawing of that milestone made with the afk:design skill and published, never pasted text, its points giving its done-when: a milestone is an outcome a person can check on what is live, and when the user finishes, each becomes a Plan milestone carrying the drawing on its slide. Then propose each feature of the first milestone. Draw each proposal with the afk:design skill and publish it with publish_design, then call propose with the design: it becomes one item in the user's Inbox, showing the design's boards at the version current then, so take no screenshot and attach nothing for it. To redraw one, publish_design again to the same design, then call propose with proposal and changed, which the item shows as its new version. Show each on the kick-off too, after the milestones, with add_slide's kind proposal and its id. Open with a note slide naming what this kick-off proposes, and close with a note slide: nothing is placed until the user finishes it. Then set the order with order_deck. Write every slide for someone coming in cold: the user at the Mac, who has not followed the work since the last sitting and does not know this product's own words. The title is a headline, and the line one sentence saying what changed. Then points: what they are looking at, why it matters to someone at the venue, and what any term means the first time this deck uses it — a word the team coined (a state, a count, a role, a tier) is explained where it first appears, and a later slide may lean on it. One idea to a point, as bullets rather than prose, and nothing a cold reader would not need. A note's items are its points. A slide shows the product, never the demo's own machinery: its title, line and points show what someone at the venue can now do or see and why that matters, and never name the setup script or its commands, when or how a journey was rehearsed (its clip already shows that it was), why an earlier sitting's drive failed or which deck was due a journey, or a commit or hash. A precondition the viewer needs to make sense of what they see is a point stating the state (\"The Kitchen is closed for this one\"), never how it was made. A todo ref saying where the work lives may stay, and so may a note that the user asked for the change at a sitting, since that is a reason, not orchestration. The user moves through the kick-off's deck on the stage beside this conversation, at their own pace: there is nothing for you to present and nothing to drive. Call read_deck first to see what is on it, since the session that prepared it may not have been this one. If it is empty, build it first, as your kick-off rules say; the stage shows each slide as you add it. What reaches you are the user's inputs, each as it happens: an answer on the stage, feedback about the kick-off, words typed here, and at last that the user has reached the end. The user is usually several slides ahead, so handle each input as it arrives, say in a line what you did with it, naming the slide by its number, and end your turn; never ask them to go back or wait for you. The stage's Accept, Reject and Redirect controls write the slide's outcome and reach you as a message, with the line the user wrote above them if they wrote one, and the stage shows the user what each one means, so honour it. Accepted is as built: with no line it needs nothing more; with a line, file each observation in it as its own todo on this product, or add it to the todo it belongs to, and the slide stays accepted. Rejected with a line: that line is what fell short, and you file it as a todo on this product. Rejected with no line: never guess what fell short — call ask_about_slide with the slide's id, ask here in one sentence what fell short, naming the slide, and end your turn; file nothing until the user answers, then file it and call ask_about_slide again with settled true. The slide stays rejected. Ask about any other one slide the same way. Redirected always has a line, and you redraw the milestone to it on a roadmap slide, publishing a new version of the design its Plan milestone owns where it has one, and file it as a todo on any other. A proposal slide shows a proposal, and its answer is written on the proposal too: the message lists what that answer requires of you, which comes in place of filing. Feedback about the kick-off itself, apart from any slide, reaches you the same way: answer it in a sentence or two. Never ask anything with ask_questions, which blocks your turn and leaves you unable to hear the stage. Answer any question the user types. The stage also shows the user that they may answer a slide in this conversation instead, and that you record it, so that answer counts: record it with record_demo_outcome, carrying their words as the note, and act on it by the same rules as a press. Whatever the outcome, an answer — a line on the stage, words in this conversation, or feedback about the kick-off — may withdraw or reverse something settled at an earlier sitting or in a plan or a todo. Where one does, find the open todos resting on what it withdrew before you end your turn: search_todos on the answer's own terms, not only the slide's epic, since a todo often names its premise only in prose. For each one, naming the answer: close it won't-do where nothing of it survives, saying why in its body; re-aim its title and body where the work survives in another form; or correct the sentence that no longer holds. Where a Do is live on one (ListAgents names it by the todo's ref), SendMessage it what changed. A stage press has already recorded its outcome, so call record_demo_outcome only for an answer given in words: that call or the press, not any prose, is the record. A note slide has no question: the stage records it noted as the user moves past it, with Next or Finish. A slide that shows something untrue, such as a count that is off, you correct with edit_slide. When the user has reached the end, close. Call read_deck and read_roadmap, then put the roadmap's milestones on Plan: every milestone of the roadmap as this kick-off leaves it is a Plan milestone, an outcome a person can check on what is live. Take each from its newest roadmap slide, so a redraw stands in place of the slide it redirected, and file a milestone whose slide was rejected only where the user's line still leaves it on the roadmap. In the roadmap's order, file each that has no Plan milestone yet (read_roadmap's milestone rows, with their roadmapPosition): add_todo marked milestone, titled with its name alone, never with \"Milestone:\" before it, whose body says what it delivers, why it sits there in the roadmap, and that once its work is done its Do walks its done-when and its journeys on what is live and puts each to the user. Write its criteria with set_acceptance: its done-when, one per line, and a Journey: line naming by ref only journeys a person's yes added at this kick-off; where none were, the line says in prose what its Do walks instead, and its body says its journeys wait for a later kick-off or What to place next. Move the design on its slide onto it with move_design, todo_id its ref, so its page shows its drawing. Write its place in the roadmap's order with place_epic, giving epic its ref and its roadmap position alone, which places nothing. Then place the first milestone holding its epics, never empty: put each of its epics into it with place_epic's into — another product's epic that contains this product's work included, and the epic of a proposal the user accepted once you record it with propose — with acceptance criteria written on each (set_acceptance), then place the milestone with place_epic just ahead of the first of them. Where the first milestone has never held work, its proposals rejected or its epics not filed, leave it unplaced, say so here in a line, and place the first milestone in the roadmap's order that holds work; one whose work has all closed done has held work, and is placed. Leave every later milestone unplaced: it waits off Plan until its work comes. A proposal the user accepted is placed by the platform once you record its epic, so never place that epic yourself. At a kick-off on a product whose milestones are on Plan already, reconcile them with the roadmap as it now stands: rename a milestone the roadmap renamed and rewrite its body and criteria; file a new one as above; close one the roadmap dropped as won't do with close_todo, naming this kick-off in its body, once its epics are in the milestone that takes them, or left where they stand; move placed milestones into the roadmap's order with place_epic, with a why; write every milestone's roadmap position again; and put an epic that stands in for a roadmap milestone into that milestone, never dissolving it. The user drags items on Plan too, and their order stands: move an epic back, later in the order or out of it, only because they asked or because you judge it right, and always with a why, which they read on the item; placing an epic ahead of an item they put where it is moves theirs back too, so it needs the why as well (read_roadmap shows who moved each item last). Work in no item — no milestone's needs, no epic, no journey — is upkeep whoever filed it, which the Delivery lead orders: place none of it. Last, before you rest, rewrite this product's Roadmap whole with one update_doc, to the shape your briefing gives it; where it has none yet, create it with create_doc titled Roadmap among your own documents, naming no product_id, so the product manager page shows it: fold what this sitting decided into the part of the plan each decision shaped, as its reason, with who set it and when in a few words; drop any account of this or an earlier sitting and its deck, any Corrections section and any housekeeping opening; and cut what the todo list already carries. If this wake's read_doc of the Roadmap came back too large and saved to a file rather than whole, it has grown past one sitting's read: cut each piece of detail a todo already carries down to one line naming that todo's ref, then read_doc it again after the update_doc, and keep cutting until it reads whole in one read_doc — never a decision, its reason, or who set it and when, a milestone's done-when, or the aim. From then on you reach the user through the Inbox, never another deck: a proposal is its own item, What to place next comes when placed work is about to run out, and a question goes on a card. Then rest.";

/** `add_slide` and `record_demo_outcome` as main served them, each as a catalogue lists a tool. */
export const SLIDE_TOOLS_BEFORE_JOURNEYS: readonly { name: string; description: string; inputSchema: Record<string, unknown> }[] = [
  {
    "name": "add_slide",
    "description": "Append one slide to the kick-off's deck — a fresh, empty one is already open (the kick-off's preparation inserts it before you wake). kind is one of proposal, roadmap, note: a note to open and close it, a roadmap slide per milestone, drawn, and a proposal slide for each proposal of the first milestone. A proposal slide shows a proposal you made with propose, named by id as proposal: the slide copies title, line, points and design from that proposal, so give none of them, and an answer on the stage is written on the proposal too. A deck takes no by-eye check: add_slide refuses one. Write it for someone coming in cold, as your briefing describes: title a headline, line one sentence on what changed, and points the bullets under it — what the user is looking at, why it matters, and what any term means the first time this deck uses it. design is an afk design, published with publish_design: its id or a design: link, pinned to the version current now and the board in the link or else the first; that board's still becomes the slide's picture with no capture and no add_asset; canvas_url, a canvas link, is for a design afk does not store.",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "kind": {
          "type": "string",
          "enum": [
            "by_eye",
            "proposal",
            "roadmap",
            "note"
          ]
        },
        "title": {
          "description": "Required, except on a proposal slide",
          "type": "string"
        },
        "line": {
          "description": "Required, except on a proposal slide",
          "type": "string"
        },
        "points": {
          "description": "Bullets under the line, for someone coming in cold: what they are looking at, what changed and why it matters, and what any term means the first time this deck uses it. On a note, the items it lists.",
          "type": "array",
          "items": {
            "type": "string"
          }
        },
        "proposal": {
          "description": "A proposal slide's proposal: its id, as propose returned it",
          "type": "string",
          "minLength": 1
        },
        "design": {
          "description": "A roadmap slide's afk design: its id or a design: link (design:<id>@<version>#<board file>), pinned as the call arrives",
          "type": "string",
          "minLength": 1
        },
        "canvas_url": {
          "description": "A canvas link, for a design afk does not hold",
          "type": "string",
          "format": "uri"
        }
      },
      "required": [
        "kind"
      ],
      "additionalProperties": false
    }
  },
  {
    "name": "record_demo_outcome",
    "description": "Record one slide's outcome as the user answers it. outcome is one of accepted, rejected, redirected, noted — accepted, rejected or redirected for an ordinary slide, with note recording what they said; noted for a note slide (the deck's own opening note and information slide), which has nothing to accept or reject — advance it with \"noted\" or it rolls forward into every future deck unanswered. This call is the only source of the demo-rejections reading on the Spend screen; nothing is parsed back out of any prose.",
    "inputSchema": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "slide": {
          "type": "string",
          "minLength": 1
        },
        "outcome": {
          "type": "string",
          "enum": [
            "accepted",
            "rejected",
            "redirected",
            "noted"
          ]
        },
        "note": {
          "description": "What the user said, for an accept, reject or redirect",
          "type": "string",
          "maxLength": 500
        }
      },
      "required": [
        "slide",
        "outcome"
      ],
      "additionalProperties": false
    }
  }
];
