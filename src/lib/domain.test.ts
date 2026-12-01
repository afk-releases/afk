import { platformText } from "./platform-text";
import { describe, expect, it } from "vitest";
import { ADDABLE_SLIDE_KINDS, holdsOpenKickOff, kickOffCardState, type DemoDeck, preparingKickOffTitle, startedKickOffTitle } from "./domain/demo-deck";
import { referenceGapLines, type ReferenceGap } from "./domain/references";
import { architecturePassTitle, atRest, backstopRest, isLiveStatus, needsYou, REST_STATES, REST_WORD, stillUnnamed, titleFromPrompt, type RestState, type SessionRest, type SessionStatus } from "./domain/sessions";
import { listedFromWire, listedOnWire, type ListedTodo } from "./domain/todos";
import {
  amendmentsAnsweredTask,
  ASK_CHECK_WAKE_TASK,
  ARCH_PASS_PROMPT,
  HOLD_KICK_OFF_TASK,
  KICK_OFF_TASK,
  PASS_TASK,
  promptBeneath,
  securityAmendmentsAnsweredTask,
  SITTING_TASK,
  SITTING_TASK_FIRST,
  sittingTask,
  UNATTENDED_WAKE_SUFFIX,
  wakePrompt,
  wakeTitle,
} from "./wakes";

/* AFK-175. A surface shows an exploration's prompt beneath its name only once
   the session has given itself one: before that the name is the prompt's own
   opening, and printing both would say the same words twice. */
describe("promptBeneath", () => {
  const prompt =
    "Why do yielding explorations feel like a square peg on Activity, and what would fix it?";

  it("shows nothing while the name is still the prompt's opening", () => {
    expect(promptBeneath(titleFromPrompt(prompt), prompt)).toBeNull();
    expect(promptBeneath("What is a preamble?", "What is a preamble?")).toBeNull();
  });

  it("keeps the prompt whole beneath a name the session gave itself", () => {
    expect(promptBeneath("Explorations as containers", prompt)).toBe(prompt);
  });

  it("has nothing to show where no typed turn was stored", () => {
    expect(promptBeneath("Codebase pass", null)).toBeNull();
  });

  /* AFK-191: a codebase pass is the one session whose prompt nobody
     typed — the Overview's button prefills it — so drawing it beneath the
     date the platform wrote would be the app quoting itself. */
  it("never draws the words a codebase pass is prefilled with", () => {
    expect(promptBeneath(architecturePassTitle(), ARCH_PASS_PROMPT)).toBeNull();
    expect(promptBeneath(titleFromPrompt(ARCH_PASS_PROMPT), ARCH_PASS_PROMPT)).toBeNull();
    // AFK-2424: nor the words a pass was prefilled with before it was renamed.
    const before = "Use the afk:improve-codebase-architecture skill to run an architecture pass on this product.";
    expect(promptBeneath("Architecture pass · 16 Sep 2026", before)).toBeNull();
  });

  /* The half a pass split off: a surface with room shows the prompt in the
     name's place only while the title is still its opening, which a pass's
     date never is — so the pane leads with the date and draws nothing under
     it, rather than falling back to the boilerplate. */
  it("separates a name the platform wrote from one a session never gave itself", () => {
    expect(stillUnnamed(titleFromPrompt(prompt), prompt)).toBe(true);
    expect(stillUnnamed("Explorations as containers", prompt)).toBe(false);
    expect(stillUnnamed(architecturePassTitle(), ARCH_PASS_PROMPT)).toBe(false);
    expect(stillUnnamed("Codebase pass", null)).toBe(false);
  });

  /* Edited before sending, they are the user's words again, and a pass with
     something of its own to say is worth reading. */
  it("draws them again once the user has changed them", () => {
    const edited = `${ARCH_PASS_PROMPT} Start with the store.`;
    expect(promptBeneath(architecturePassTitle(), edited)).toBe(edited);
  });

  /* AFK-341: `wakeRole` titles every platform wake by date, the same
     exception `ARCH_PASS_PROMPT` already was — attended, by the registered
     task; unattended, structurally, by the shared suffix alone. */
  it("never draws a platform wake's task either, attended or not", () => {
    expect(promptBeneath(wakeTitle("UX pass"), PASS_TASK.ux)).toBeNull();
    expect(promptBeneath(wakeTitle("UX pass"), wakePrompt(PASS_TASK.ux, false))).toBeNull();
    expect(
      promptBeneath(wakeTitle("Something else"), wakePrompt(platformText("Use the afk:x skill."), false)),
    ).toBeNull();
  });

  /* AFK-1955: the kick-off's two wakes, registered by `defineWake` the
     same way `PASS_TASK.ux` already is (the demo wake's were, AFK-340). */
  it("never draws a kick-off wake's task either, attended or not", () => {
    for (const task of [KICK_OFF_TASK, HOLD_KICK_OFF_TASK]) {
      expect(promptBeneath(wakeTitle("Kick-off"), task)).toBeNull();
      expect(promptBeneath(wakeTitle("Kick-off"), wakePrompt(task, false))).toBeNull();
    }
  });

  /* AFK-1853 (decision 24 of AFK-1826's plan): a deck rehearses, records
     and screenshots nothing, since a journey comes back as the product's own
     test accepted in the Inbox and a still as an Inbox item. The rehearsal
     agent, its rules and the owed-journey rule went with it. */
  it("rehearses, records and screenshots nothing for a deck, and drives nothing at the sitting", () => {
    for (const task of [KICK_OFF_TASK, HOLD_KICK_OFF_TASK]) {
      for (const gone of ["read_journey", "attach_recording", "save_journey_script", "subagent_type rehearsal", "hold_over_slide", "is owed", "page.afk", "Take every still", "demo tier, running"]) {
        expect(task).not.toContain(gone);
      }
      // AFK-1955: a kick-off shows no build.
      expect(task).toContain("A kick-off shows no build, so record none.");
      // A proposal is its own Inbox item (AFK-1951), shown on the kick-off too (AFK-1955).
      expect(task).toContain("Show each on the kick-off too, after the milestones, with add_slide's kind proposal and its id.");
      expect(task).not.toContain("${");
    }
    for (const task of [SITTING_TASK, SITTING_TASK_FIRST]) {
      expect(task).toContain("there is nothing for you to present and nothing to drive");
      expect(task).not.toContain("subagent_type drive");
      expect(task).not.toContain("a journey still owed");
    }
  });

  /* AFK-394: Derive trust's wake was a platform task like the others, and
     AFK-1010 retired it, so the sessions it started still carry it. */
  it("never draws the retired Ops-policy trust task either, attended or not", () => {
    const derive = "Make this product's auto-mode entries match its accepted Ops policy. read_doc the Ops policy, then read_auto_mode. If the policy has no acceptedAt, derive nothing from it, and remove any entry this role wrote from it. If it has: write an environment entry for each fact it states — what is disposable, what is shared, what is never touched — and an allow entry for each action it licenses without a card, scoped exactly as the policy scopes it (namespace, cluster, product), each in the policy's own terms rather than broader ones. Edit an entry that has drifted from the policy's wording, and remove one the policy no longer supports. Leave entries the user wrote in the app alone. Use set_auto_mode for all of it; it writes at once while the policy is accepted. Entries reach new and revived sessions, never a running one.";
    expect(promptBeneath(wakeTitle("Derive trust"), derive)).toBeNull();
    expect(promptBeneath(wakeTitle("Derive trust"), wakePrompt(platformText(derive), false))).toBeNull();
  });

  /* AFK-437: the rename retired the Mandate-era texts, but the sessions they
     started still carry them, and must not start drawing them as typed. */
  it("still never draws the Mandate-era trust and alert tasks", () => {
    const retired = [
      "Make this product's auto-mode entries match its Mandate. Read the Mandate, then read_auto_mode. If the Mandate does not record the user's acceptance, derive nothing from it, and remove any entry this role wrote from it. If it does: write an environment entry for each fact it states — what is disposable, what is shared, what is never touched — and an allow entry for each action it licenses without a card, scoped exactly as the Mandate scopes it (namespace, cluster, product), each in the Mandate's own terms rather than broader ones. Edit an entry that has drifted from the Mandate's wording, and remove one the Mandate no longer supports. Leave entries the user wrote in the app alone. Use set_auto_mode for all of it; it writes at once. Entries reach new and revived sessions, never a running one.",
      "Your alert poll found a change that has held past a transient. Call read_alerts, and respond per your Mandate's runbook — diagnose always, fix only what the runbook names in the window it names, otherwise wake the user.",
    ];
    for (const task of retired) {
      expect(promptBeneath(wakeTitle("Derive trust"), task)).toBeNull();
      expect(promptBeneath(wakeTitle("Alert"), wakePrompt(platformText(task), false))).toBeNull();
    }
  });

  /* AFK-383: a first sitting's wake is a platform task like the others. */
  it("never draws a first sitting's task either", () => {
    expect(promptBeneath(wakeTitle("Sitting"), SITTING_TASK_FIRST)).toBeNull();
  });

  /* AFK-521: a sitting's wake carries the answers so far after its rules, so
     it is never one fixed string; it is recognised by its opening, which the
     retired at-Mac and remote wordings shared. */
  it("never draws a sitting's wake, with the answers after it, nor the retired wordings", () => {
    expect(promptBeneath(wakeTitle("Sitting"), `${SITTING_TASK}\n\nThe user accepted slide 2.`)).toBeNull();
    expect(promptBeneath(wakeTitle("Sitting"), "The user is present for a sitting, at the Mac — a journey slide can be driven live")).toBeNull();
    expect(promptBeneath(wakeTitle("Sitting"), "The user is present for a sitting, away from the Mac — a journey slide shows")).toBeNull();
  });
});

/**
 * `sittingTask` (AFK-383): the first sitting is the roadmap whichever door
 * opened it. One product's came through Sit down, whose rules then had no
 * first-sitting branch, and presented the Roadmap it already held rather
 * than one measured against the goals.
 */
describe("sittingTask", () => {
  it("picks by whether a sitting was ever held — one wording wherever the user is (AFK-521)", () => {
    expect(sittingTask(true)).toBe(SITTING_TASK);
    expect(sittingTask(false)).toBe(SITTING_TASK_FIRST);
    expect(SITTING_TASK).not.toContain("the Mac —");
  });

  it("builds a first sitting's empty deck as the roadmap, measured against the goals", () => {
    for (const task of [SITTING_TASK_FIRST, KICK_OFF_TASK]) {
      expect(task).toContain("measure it against every goal and constraint");
      expect(task).toContain("one roadmap-kind slide per milestone");
    }
    expect(SITTING_TASK).not.toContain("roadmap-kind");
    // A held kick-off redraws the Roadmap as it stands rather than deriving it afresh.
    expect(HOLD_KICK_OFF_TASK).toContain("this product's Roadmap document as it stands");
    expect(HOLD_KICK_OFF_TASK).toContain("one roadmap-kind slide per milestone, in the order you propose");
    expect(HOLD_KICK_OFF_TASK).not.toContain("Derive the Roadmap from the goals");
  });

  /* AFK-521: the user is usually slides ahead, so each input is handled as
     it arrives, a question about one slide is marked on the stage, and the
     close waits for the user to reach the end. */
  it("handles each input as it arrives, asks about a slide with ask_about_slide, and closes at the end", () => {
    for (const task of [SITTING_TASK, SITTING_TASK_FIRST]) {
      expect(task).toContain("handle each input as it arrives");
      expect(task).toContain("call ask_about_slide with the slide's id");
      expect(task).toContain("call ask_about_slide again with settled true");
      expect(task).toContain("When the user has reached the end, close");
      expect(task).not.toContain("One sentence per slide");
      expect(task).not.toContain("before you advance");
    }
  });

  /* AFK-468: any answer can carry words, and an answer in the conversation
     counts. At one product's sixth sitting the user used Redirect for "looks
     good, but…" five times, since Accept sent no line. */
  it("files an Accept's line, asks after a wordless Reject, and records an answer in words", () => {
    for (const task of [SITTING_TASK, SITTING_TASK_FIRST]) {
      expect(task).toContain("file each observation in it as its own todo on this product, or add it to the todo it belongs to, and the slide stays accepted");
      expect(task).toContain("Rejected with a line: that line is what fell short");
      expect(task).toContain("Rejected with no line: never guess what fell short");
      expect(task).toContain("file nothing until the user answers");
      expect(task).toContain("they may answer a slide in this conversation instead, and that you record it, so that answer counts");
    }
  });

  /* AFK-485: a redirect at one product's seventh sitting withdrew another
     product staying on stg, and a todo resting on it in prose, outside the
     slide's epic, stayed open until a fresh product manager approved its plan. */
  it("sweeps the open todos an answer's withdrawn premise rests on, whatever the outcome", () => {
    for (const task of [SITTING_TASK, SITTING_TASK_FIRST]) {
      expect(task).toContain("Whatever the outcome, an answer");
      expect(task).toContain("find the open todos resting on what it withdrew before you end your turn");
      expect(task).toContain("search_todos on the answer's own terms, not only the slide's epic");
      expect(task).toContain("close it won't-do where nothing of it survives");
      expect(task).toContain("re-aim its title and body where the work survives in another form");
      expect(task).toContain("correct the sentence that no longer holds");
      expect(task).toContain("SendMessage it what changed");
    }
  });

  /* AFK-493: AFK-460 gave the Roadmap its shape, but every write was an
     edit that added, and one product's grew to 16,635 words of sitting accounts
     in four days. The close of a sitting now rewrites it whole. */
  it("rewrites the Roadmap whole at the close, folding the sitting into the plan", () => {
    for (const task of [SITTING_TASK, SITTING_TASK_FIRST]) {
      expect(task).toContain("rewrite this product's Roadmap whole with one update_doc, to the shape your briefing gives it");
      expect(task).toContain("fold what this sitting decided into the part of the plan each decision shaped, as its reason");
      expect(task).toContain("drop any account of this or an earlier sitting and its deck, any Corrections section");
      expect(task).toContain("cut what the todo list already carries");
      expect(task.indexOf("rewrite this product's Roadmap whole")).toBeGreaterThan(task.indexOf("When the user has reached the end, close."));
      expect(task.endsWith("Then rest.")).toBe(true);
    }
    expect(KICK_OFF_TASK).not.toContain("Roadmap whole");
    expect(HOLD_KICK_OFF_TASK).not.toContain("Roadmap whole");
  });

  /* AFK-12524: a kick-off's close put no milestone on Plan, so the roadmap's
     milestones showed nowhere but its document. It files each, writes its
     roadmap position and moves its drawing onto it, puts the first one's
     epics in before placing it, and leaves the rest waiting off Plan. */
  it("files the roadmap's milestones at the close, places the first holding its epics, and leaves the rest unplaced", () => {
    for (const task of [SITTING_TASK, SITTING_TASK_FIRST]) {
      const close = task.slice(task.indexOf("When the user has reached the end, close."));
      expect(close).toContain("Call read_deck and read_roadmap, then put the roadmap's milestones on Plan");
      expect(close).toContain("Take each from its newest roadmap slide, so a redraw stands in place of the slide it redirected");
      expect(close).toContain("file a milestone whose slide was rejected only where the user's line still leaves it on the roadmap");
      expect(close).toContain('add_todo marked milestone, titled with its name alone, never with \"Milestone:\" before it');
      expect(close).toContain("its Do walks its done-when and its journeys on what is live and puts each to the user");
      expect(close).toContain("a Journey: line naming by ref only journeys a person's yes added at this kick-off; where none were, the line says in prose what its Do walks instead");
      expect(close).toContain("Move the design on its slide onto it with move_design, todo_id its ref");
      expect(close).toContain("place_epic, giving epic its ref and its roadmap position alone, which places nothing");
      // The epics go in first, and only then is the first milestone placed.
      expect(close.indexOf("put each of its epics into it with place_epic's into")).toBeLessThan(close.indexOf("then place the milestone with place_epic just ahead of the first of them"));
      expect(close).toContain("Where the first milestone has never held work, its proposals rejected or its epics not filed, leave it unplaced, say so here in a line, and place the first milestone in the roadmap's order that holds work");
      expect(close).toContain("Leave every later milestone unplaced: it waits off Plan until its work comes.");
      // A rethink reconciles what Plan already holds.
      for (const act of ["rename a milestone the roadmap renamed", "close one the roadmap dropped as won't do with close_todo, naming this kick-off", "move placed milestones into the roadmap's order with place_epic, with a why", "put an epic that stands in for a roadmap milestone into that milestone, never dissolving it"]) {
        expect(close).toContain(act);
      }
      expect(close.indexOf("put the roadmap's milestones on Plan")).toBeLessThan(close.indexOf("rewrite this product's Roadmap whole"));
      expect(task).toContain("publishing a new version of the design its Plan milestone owns where it has one");
    }
    expect(KICK_OFF_TASK).toContain("when the user finishes, each becomes a Plan milestone carrying the drawing on its slide");
    expect(SITTING_TASK_FIRST).toContain("when the user finishes, each becomes a Plan milestone carrying the drawing on its slide");
    expect(HOLD_KICK_OFF_TASK).toContain("a new version of the design its Plan milestone owns, where it has one");
    expect(HOLD_KICK_OFF_TASK).toContain("When the user finishes, Plan's milestones change to match: renamed, filed, dropped or reordered.");
  });

  /* AFK-570: the fold kept the shape but not the size, about 3k characters
     a day. A spill at the wake's read is what trims, and only copies of what
     a todo carries go. */
  it("trims todo-carried detail to a ref only when the wake's read spilled, never a decision", () => {
    for (const task of [SITTING_TASK, SITTING_TASK_FIRST]) {
      expect(task).toContain("If this wake's read_doc of the Roadmap came back too large and saved to a file rather than whole");
      expect(task).toContain("cut each piece of detail a todo already carries down to one line naming that todo's ref");
      expect(task).toContain("keep cutting until it reads whole in one read_doc");
      expect(task).toContain("never a decision, its reason, or who set it and when, a milestone's done-when, or the aim");
      expect(task.indexOf("came back too large")).toBeGreaterThan(task.indexOf("rewrite this product's Roadmap whole"));
      expect(task.endsWith("Then rest.")).toBe(true);
    }
    expect(KICK_OFF_TASK).not.toContain("came back too large");
    expect(HOLD_KICK_OFF_TASK).not.toContain("came back too large");
  });
});

/* AFK-471: told, not asked. One product's sixth deck asked the user to
   approve hand slides, decisions taken without them, and a journey no script
   could open. Asks, decisions and owed journeys are items on one information
   note now, and a journey that cannot be demoed is the presenter's to fix. */
describe("the information slide and owed journeys (AFK-471)", () => {
  /* AFK-1955: a deck is only a kick-off, and takes no information note,
     hand, amendment, question, journey or still slide. */
  it("adds only proposal, roadmap and note slides", () => {
    for (const kind of ["hand", "amendment", "question", "journey", "still"] as const) {
      expect(ADDABLE_SLIDE_KINDS).not.toContain(kind);
    }
    for (const task of [KICK_OFF_TASK, HOLD_KICK_OFF_TASK]) {
      expect(task).not.toContain("Add one information slide");
      expect(task).not.toContain("hand slide");
    }
  });

  it("places nothing while preparing a kick-off", () => {
    expect(KICK_OFF_TASK).toContain("place nothing, whatever the Roadmap already shows");
    expect(HOLD_KICK_OFF_TASK).toContain("place, move or rewrite nothing while preparing");
    for (const task of [KICK_OFF_TASK, HOLD_KICK_OFF_TASK]) expect(task).not.toMatch(/ready_todo|\bready it\b|owed journey/);
  });

  /* AFK-1190: the sitting's close places epics from the milestones, a move back says why, and the passes' findings are upkeep. */
  it("closes a sitting by placing epics, never readying the passes' findings", () => {
    for (const task of [SITTING_TASK, SITTING_TASK_FIRST]) {
      // AFK-12524: the first milestone's epics go into it, and it is placed holding them.
      expect(task).toContain("put each of its epics into it with place_epic's into — another product's epic that contains this product's work included");
      // AFK-1955: an accepted proposal is placed by the platform, not by the close.
      expect(task).toContain("A proposal the user accepted is placed by the platform once you record its epic, so never place that epic yourself.");
      expect(task).toContain("always with a why, which they read on the item");
      expect(task).toContain("Work in no item — no milestone's needs, no epic, no journey — is upkeep whoever filed it, which the Delivery lead orders: place none of it.");
      expect(task).not.toContain("ready from the roadmap");
      expect(task).not.toContain("the open todos read_deck's passes filed");
    }
  });

  /* AFK-521: nothing is driven or recorded during a sitting. */
  it("drives and records nothing at the sitting", () => {
    for (const task of [SITTING_TASK, SITTING_TASK_FIRST]) {
      expect(task).toContain("there is nothing for you to present and nothing to drive");
      expect(task).not.toContain("rehearse it through the rehearsal agent");
      expect(task).not.toContain("hand slide");
    }
  });
});

/**
 * AFK-487, from one product's ninth deck: a slide shows the product, never the
 * demo's machinery — no script, rehearsal time, sitting history or hash on
 * it, no step that calls the setup script, and no slide of its own for a
 * todo that only made a journey drivable.
 */
describe("slides show the product, not the demo's machinery (AFK-487)", () => {
  it("keeps the setup script, rehearsal times, sitting history and hashes off every assembled slide", () => {
    for (const task of [KICK_OFF_TASK, HOLD_KICK_OFF_TASK]) {
      expect(task).toContain("A slide shows the product, never the demo's own machinery");
      expect(task).toContain("never name the setup script or its commands, when or how a journey was rehearsed");
      expect(task).toContain("is a point stating the state");
      expect(task).toContain("A todo ref saying where the work lives may stay");
    }
  });

});

/* AFK-191: every pass would otherwise be named the same sixty characters of
   the same prefilled prompt, and what it is was never in doubt — its card
   already says `architecture`. The date is the one thing that tells one from
   the next, spelled as the board spells a day. */
describe("architecturePassTitle", () => {
  it("names the pass by the day it was started", () => {
    expect(architecturePassTitle(new Date("2026-09-16T09:30:00Z"))).toBe(
      "Codebase pass · 16 Sep 2026",
    );
  });

  it("is not the prompt's opening, so a surface reads it as a name the session has", () => {
    expect(architecturePassTitle()).not.toBe(titleFromPrompt(ARCH_PASS_PROMPT));
  });
});

/**
 * `wakePrompt`/`wakeTitle` (AFK-341): the shared composition every platform
 * wake (`wakeRole`) builds its prompt and title from, so the
 * attended/unattended distinction and the dated title are worded once
 * rather than at every call site AFK-343 adds.
 */
describe("wakePrompt", () => {
  const task = platformText("Use the afk:do-a-thing skill to do a thing.");

  it("is the bare task, unchanged, when a human is watching", () => {
    expect(wakePrompt(task, true)).toBe(task);
  });

  it("appends the unattended clause, and only that, when nobody is watching", () => {
    expect(wakePrompt(task, false)).toBe(task + UNATTENDED_WAKE_SUFFIX);
    expect(wakePrompt(task, false).startsWith(task)).toBe(true);
  });
});

describe("wakeTitle", () => {
  it("names the wake by its label and the day, spelled as the board spells one", () => {
    expect(wakeTitle("Codebase pass", new Date("2026-09-16T09:30:00Z"))).toBe(
      "Codebase pass · 16 Sep 2026",
    );
    expect(wakeTitle("UX pass", new Date("2026-09-16T09:30:00Z"))).toBe("UX pass · 16 Sep 2026");
  });

  it("is never the prompt's opening, so `stillUnnamed` alone would not suppress it", () => {
    const title = wakeTitle("UX pass", new Date(2026, 8, 16));
    expect(stillUnnamed(title, PASS_TASK.ux)).toBe(false);
  });
});

/* A gap is a thing that could not be looked at, named. The wording lives in
   one place so no surface invents its own, and the collapsing exists because
   a product can hold twenty-one repos — which the one-repo case must not pay
   for, and the twenty-one-repo case must not drown in. */

const gap = (repo: string, what: ReferenceGap["what"], why: ReferenceGap["why"]) =>
  ({ repo, what, why }) as ReferenceGap;

describe("referenceGapLines", () => {
  it("names the repo when there is exactly one — the drawn case", () => {
    expect(referenceGapLines([gap("ui", "pull_requests", "no_remote")])).toEqual([
      "Pull requests not checked — no remote on ui",
    ]);
  });

  it("counts them instead once there is more than one", () => {
    // Twenty-one uncloned repos is forty-two footnotes said one way and two
    // said the other.
    const gaps = ["a", "b", "c"].flatMap((r) => [
      gap(r, "commits", "no_checkout"),
      gap(r, "pull_requests", "no_checkout"),
    ]);

    expect(referenceGapLines(gaps)).toEqual([
      "Commits not checked — no checkout on 3 repos",
      "Pull requests not checked — no checkout on 3 repos",
    ]);
  });

  it("keeps reasons apart, because they are different answers", () => {
    const lines = referenceGapLines([
      gap("api", "pull_requests", "no_remote"),
      gap("ui", "pull_requests", "forge_unavailable"),
    ]);

    expect(lines).toHaveLength(2);
    expect(lines).toContain("Pull requests not checked — no remote on api");
    // gh being down is about the tool, not about a repo, so it names none.
    expect(lines).toContain("Pull requests not checked — gh unavailable");
  });

  it("says what a hit limit means, since silence would read as an answer", () => {
    expect(referenceGapLines([gap("afk", "pull_requests", "truncated")])).toEqual([
      "Pull requests not checked — more than 200 on afk",
    ]);
  });

  it("has nothing to say when nothing was missed", () => {
    expect(referenceGapLines([])).toEqual([]);
  });
});

/**
 * The two questions every surface asks about a session status, over all seven
 * of them.
 *
 * Both are consulted from many places and re-derived from none — a green dot
 * beside a session the bell is counting is its own small lie — so the table
 * is what stops a new status being classified by accident. `retrying`
 * (AFK-96) is the one worth reading twice: it is the only status that has
 * stopped without needing you, because it will start again on its own.
 */
const STATUSES: { status: SessionStatus; needsYou: boolean; live: boolean }[] = [
  { status: "starting", needsYou: false, live: true },
  { status: "running", needsYou: false, live: true },
  { status: "awaiting_permission", needsYou: true, live: true },
  { status: "idle", needsYou: true, live: true },
  { status: "retrying", needsYou: false, live: true },
  { status: "ended", needsYou: false, live: false },
  { status: "error", needsYou: false, live: false },
];

describe("what a status means", () => {
  it.each(STATUSES)("$status", ({ status, needsYou: wants, live }) => {
    expect(needsYou(status, null, 0)).toBe(wants);
    expect(isLiveStatus(status)).toBe(live);
  });

  /* A session waiting out a Claude.ai outage is not a session that needs you
     — the whole point of AFK-96 is that the outage stops being your problem
     — but it is still working the todo it holds, so `list_todos` must go on
     marking that todo in flight. */
  it("keeps a retrying session out of the bell and in flight", () => {
    expect(needsYou("retrying", null, 0)).toBe(false);
    expect(isLiveStatus("retrying")).toBe(true);
  });

  /* Control flow reads the status alone and must go on doing so (AFK-266):
     an origin holding somebody's routed question has stopped for the asker
     whatever the classifier makes of its last message. */
  it.each(STATUSES)("$status is at rest exactly when it needs you unaided", ({ status }) => {
    expect(atRest(status)).toBe(needsYou(status, null, 0));
  });

  /* AFK-366: the backstop's own test is narrower than `atRest` — idle or
     gone, never `awaiting_permission`. That status means the origin is
     blocked on a card of its own, not stopped for the Do waiting on it. */
  it.each(STATUSES)("$status: backstopRest is idle or gone, never awaiting_permission", ({ status, live }) => {
    expect(backstopRest(status)).toBe(status === "idle" || !live);
  });
});

/**
 * The second half of the table: what a rest verdict does to `needsYou`.
 *
 * Only `idle` is classified, and only `idle` reads a verdict — the other six
 * statuses are exact from the stream, so a verdict left over from a turn
 * before must never colour one. Everything that fails — a call still out, a
 * parse failure, a turn with nothing to classify — arrives here as no verdict
 * at all, which is the row that reads exactly as the platform read yesterday.
 */
const rest = (state: RestState, read = false): SessionRest => ({ state, line: "a line", read });

describe("what a rest verdict means", () => {
  it.each([
    { state: "needs_you" as const, wants: true },
    { state: "stalled" as const, wants: true },
    { state: "waiting" as const, wants: false },
    { state: "finished" as const, wants: false },
  ])("idle + $state", ({ state, wants }) => {
    expect(needsYou("idle", rest(state), 0)).toBe(wants);
  });

  it("counts an idle turn nothing has classified yet", () => {
    expect(needsYou("idle", null, 0)).toBe(true);
    expect(needsYou("idle", undefined, 0)).toBe(true);
  });

  it("counts a frozen tool call whatever a stale verdict says", () => {
    expect(needsYou("awaiting_permission", rest("finished"), 0)).toBe(true);
  });

  it("does not resurrect a status that had stopped counting", () => {
    expect(needsYou("retrying", rest("needs_you"), 0)).toBe(false);
    expect(needsYou("ended", rest("needs_you"), 0)).toBe(false);
    expect(needsYou("running", rest("needs_you"), 0)).toBe(false);
  });

  /* Reading a sign-off is what makes it stop being news; a question you read
     and walked away from is still a question. */
  it("leaves being read to the surfaces, not to the predicate", () => {
    expect(needsYou("idle", rest("finished", true), 0)).toBe(false);
    expect(needsYou("idle", rest("needs_you", true), 0)).toBe(true);
  });

  it("has a word for every state", () => {
    expect(REST_STATES.map((s) => REST_WORD[s])).toEqual([
      "needs you",
      "waiting",
      "finished",
      "stalled",
    ]);
  });
});

describe("kickOffCardState — the Kick-off card's five states (AFK-445, AFK-1955)", () => {
  const t = (h: number) => new Date(2026, 0, 15, h).toISOString();
  const base: DemoDeck = {
    id: "d",
    productId: "p",
    assembledAt: null,
    presentingSessionId: null,
    currentSlideId: null,
    endReachedAt: null,
    passesReleasedAt: null,
    heldAt: null,
    createdAt: t(10),
    dueAt: t(12),
    assemblySessionId: "s1",
    assemblyFailedAt: null,
    assemblyFailedReason: null,
    announcedAt: null,
    joinedAt: null,
  };

  it("is between kick-offs with no deck, or a held one", () => {
    expect(kickOffCardState(null, 0).state).toBe("between");
    expect(kickOffCardState({ ...base, assembledAt: t(11), heldAt: t(13), currentSlideId: "x" }, 5).state).toBe("between");
  });

  it("is ready on a prepared deck with a slide and nothing presented — demoCue's rule", () => {
    const s = kickOffCardState({ ...base, assembledAt: t(11) }, 22);
    expect(s).toMatchObject({ state: "ready", cue: { state: "ready", slides: 22 } });
    expect(kickOffCardState({ ...base, assembledAt: t(13) }, 3)).toMatchObject({ state: "ready", cue: { state: "late" } });
  });

  it("is not ready on a deck nobody prepared, or one that settled empty", () => {
    // A deck nobody prepared reads ready in assemblyState from birth.
    expect(kickOffCardState({ ...base, assemblySessionId: null, dueAt: null }, 2).state).toBe("between");
    expect(kickOffCardState({ ...base, assembledAt: t(11) }, 0).state).toBe("between");
  });

  it("is in progress once a slide is presented — not because a product manager is live", () => {
    expect(kickOffCardState({ ...base, assembledAt: t(11), currentSlideId: "x", presentingSessionId: "s2" }, 22).state).toBe(
      "in_progress",
    );
    // A deck nobody prepared that a sitting presented from counts too.
    expect(kickOffCardState({ ...base, assemblySessionId: null, currentSlideId: "x" }, 1).state).toBe("in_progress");
  });

  it("is preparing while the assembly is unsettled, and failed once it failed", () => {
    expect(kickOffCardState(base, 14)).toEqual({ state: "preparing", dueAt: t(12) });
    expect(kickOffCardState({ ...base, assemblyFailedAt: t(11), assemblyFailedReason: "no slides" }, 14)).toEqual({
      state: "failed",
      at: t(11),
      reason: "no slides",
    });
  });

  /* AFK-12512: only the session preparing or presenting the open kick-off
     opens beside the stage; every other product manager session opens as
     any role's does. */
  describe("holdsOpenKickOff", () => {
    it("holds for the session preparing the open kick-off, and while it is ready", () => {
      expect(holdsOpenKickOff(base, 0, "s1")).toBe(true);
      expect(holdsOpenKickOff({ ...base, assembledAt: t(11) }, 3, "s1")).toBe(true);
    });

    it("holds for the session presenting it once it is under way", () => {
      const presenting = { ...base, assembledAt: t(11), currentSlideId: "x", presentingSessionId: "s2" };
      expect(holdsOpenKickOff(presenting, 3, "s2")).toBe(true);
      expect(holdsOpenKickOff(presenting, 3, "s1")).toBe(true);
    });

    it("never holds for any other product manager session", () => {
      expect(holdsOpenKickOff(base, 0, "s9")).toBe(false);
      expect(holdsOpenKickOff(null, 0, "s1")).toBe(false);
    });

    it("lets go once the kick-off is held", () => {
      const held = { ...base, assembledAt: t(11), currentSlideId: "x", presentingSessionId: "s2", heldAt: t(13) };
      expect(holdsOpenKickOff(held, 3, "s2")).toBe(false);
      expect(holdsOpenKickOff(held, 3, "s1")).toBe(false);
    });

    it("lets go of a preparation that failed or settled empty", () => {
      expect(holdsOpenKickOff({ ...base, assemblyFailedAt: t(11), assemblyFailedReason: "no slides" }, 0, "s1")).toBe(false);
      expect(holdsOpenKickOff({ ...base, assembledAt: t(11) }, 0, "s1")).toBe(false);
    });
  });
});

/* AFK-458 sized a deck to a sitting, and AFK-748 bounded only its journeys
   by the time before the hour; since AFK-1853 a deck has no journey to bound. */
describe("a deck's length and order", () => {
  it("orders the kick-off between an opening and a closing note, and takes no question", () => {
    for (const task of [KICK_OFF_TASK, HOLD_KICK_OFF_TASK]) {
      expect(task).toContain("Open with a note slide naming what this kick-off proposes");
      expect(task).toContain("close with a note slide: nothing");
      expect(task).toContain("Then set the order with order_deck.");
      expect(task).not.toMatch(/question slide/);
      expect(task).not.toMatch(/\b(twenty|20) slides\b/);
      expect(task).not.toContain("carried slide");
    }
  });

  it("has every assembly say it is finished with a tool, and no sitting (AFK-482)", () => {
    for (const task of [KICK_OFF_TASK, HOLD_KICK_OFF_TASK]) {
      expect(task).toContain("call finish_assembly as your last act before you sign off");
    }
    for (const task of [SITTING_TASK, SITTING_TASK_FIRST]) {
      expect(task).not.toContain("finish_assembly");
    }
  });

  /* AFK-1953: a by-eye check is the UX manager's, in the Inbox, so no deck takes one. */
  it("takes no by-eye slide", () => {
    for (const task of [KICK_OFF_TASK, HOLD_KICK_OFF_TASK]) {
      expect(task).not.toMatch(/by_eye slide|by-eye slide/);
    }
  });
});

describe("a deck with no pass in it (AFK-1906)", () => {
  it("has no assembly task start, wait for, report or order a pass", () => {
    for (const task of [KICK_OFF_TASK, HOLD_KICK_OFF_TASK]) {
      expect(task).not.toMatch(/read_deck's passes|the passes'|What the passes did|a pass still running|pass this demo started|passes this demo started/);
      expect(task).not.toMatch(/\b(architecture|UX) pass\b/);
    }
  });

  it("has the ops manager's ask-check wake say nothing of an assembly", () => {
    expect(ASK_CHECK_WAKE_TASK).not.toMatch(/assembl|demo|deck/i);
    expect(ASK_CHECK_WAKE_TASK).toContain("about once a day");
  });
});

/* AFK-1010: an accepted amendment owes no auto-mode write, only its close. */
describe("amendmentsAnsweredTask", () => {
  it("hands an accepted amendment its close, and no derive", () => {
    const task = amendmentsAnsweredTask([{ trustRef: "AFK-9", trustTitle: "Hub", outcome: "accepted", note: null }]);
    expect(task).toContain("stamped it accepted");
    expect(task).toContain("Close AFK-9 with close_todo (outcome done)");
    expect(task).not.toMatch(/auto-mode|set_auto_mode/);
  });
});

/* AFK-4481: a person's note on an answer may state a rule for the whole document. */
describe("a note on an answered amendment, as a candidate rule", () => {
  const RULE = "First decide whether that note states a rule for the whole";
  const WRITE = "where it governs every later change, citing the note and who wrote it (Ada Lovelace)";
  const note = "Quality should not name implementation specifics; focus on uptime.";
  const tasks = (outcome: "accepted" | "rejected" | "redirected" | "refused", n: string | null) => ({
    ops: String(amendmentsAnsweredTask([{ trustRef: "AFK-9", trustTitle: "Hub", outcome, note: n, by: "Ada Lovelace" }])),
    role: String(securityAmendmentsAnsweredTask([{ trustRef: "AFK-9", trustTitle: "Q13", outcome, note: n, by: "Ada Lovelace" }], "Quality register")),
  });

  it("asks of a declined or sent-back note whether it is a rule, and says what each answer owes", () => {
    for (const outcome of ["rejected", "redirected"] as const) {
      const { ops, role } = tasks(outcome, note);
      expect(ops).toContain(`${RULE} Ops policy, or is only about this change.`);
      expect(role).toContain(`${RULE} Quality register, or is only about this change.`);
      for (const [task, doc] of [[ops, "Ops policy"], [role, "Quality register"]] as const) {
        expect(task).toContain(JSON.stringify(note).slice(1, -1));
        expect(task).toContain(`write the rule into the ${doc} ${WRITE}: in your redraft where the two touch, or as an amendment of its own`);
        expect(task).toContain("Otherwise, where the note is about this change alone:");
        expect(task).toMatch(/won't do|wont_do/);
      }
    }
  });

  it("asks the same of a note on an Accept, leaving the judgement to the role", () => {
    const { ops, role } = tasks("accepted", note);
    expect(ops).toContain("Decide whether that note states a rule for the whole Ops policy, or only gives a reason for this change");
    expect(role).toContain("Decide whether that note states a rule for the whole Quality register, or only gives a reason for this change");
    expect(role).toContain(`write the rule into the Quality register ${WRITE}, as an amendment of its own`);
    expect(role).toContain("Close AFK-9 done.");
  });

  it("says nothing new of an answer with no note, or of a refused Accept's reason", () => {
    for (const outcome of ["accepted", "rejected", "redirected", "refused"] as const) {
      const { ops, role } = tasks(outcome, null);
      expect(ops).not.toContain("states a rule");
      expect(role).not.toContain("states a rule");
    }
    expect(tasks("redirected", null).role).toBe("The user answered your amendments to the Quality register:\n- AFK-9 (Q13): sent back for a change. Redraft it with draft_amendment, or close AFK-9 as won't do where they don't want the change.");
    expect(tasks("redirected", null).ops).toContain("redirected. They wrote no line. Answer it with draft_amendment on AFK-9");
    const refused = tasks("refused", "old_string not found");
    expect(refused.ops).not.toContain("states a rule");
    expect(refused.role).not.toContain("states a rule");
  });

  it("names the person who answered as the one who answered, where the store has no name", () => {
    const task = String(securityAmendmentsAnsweredTask([{ trustRef: "AFK-9", trustTitle: "Q13", outcome: "rejected", note, by: null }], "Quality register"));
    expect(task).toContain("citing the note and who wrote it (the person who answered)");
  });
});

/* AFK-455, AFK-1955: a kick-off's sessions are named by the day its deck was made. */
describe("kick-off session titles", () => {
  const deck = { createdAt: "2026-10-29T09:30:00.000Z" };

  it("names the preparation and the started kick-off by its deck's day", () => {
    expect(preparingKickOffTitle(deck)).toBe("Preparing the 29 Oct kick-off");
    expect(startedKickOffTitle(deck)).toBe("The 29 Oct kick-off");
  });
});

describe("a list row on the wire (AFK-2160)", () => {
  const row = {
    id: "t1", ref: "AFK-1", productId: "p1", title: "A row", state: "open", outcome: null,
    creator: "agent", creatorSessionId: null, kind: null, size: null, landsCode: null, kindAt: null, kindReason: null,
    kindModel: null, createdAt: "2026-10-23T00:00:00.000Z", updatedAt: "2026-10-23T00:00:00.000Z",
    rankedAt: "2026-10-23T00:00:00.000Z", closedAt: null, icedAt: null, startFailures: 0, owner: null,
    restWhy: "a revive", waitOn: { kind: "todo", todoId: "t2", ref: "AFK-2" },
  } as unknown as ListedTodo;

  it("leaves its null fields off, and keeps its false, zero and set ones", () => {
    const wire = listedOnWire(row) as Record<string, unknown>;
    for (const k of ["outcome", "creatorSessionId", "kind", "size", "landsCode", "kindAt", "closedAt", "icedAt", "owner"]) expect(k in wire).toBe(false);
    expect(wire).toMatchObject({ startFailures: 0, creator: "agent", restWhy: "a revive", waitOn: row.waitOn });
    expect(JSON.stringify(wire).length).toBeLessThan(JSON.stringify(row).length);
  });

  it("is put back as it was, every nullable field null", () => {
    const back = listedFromWire(JSON.parse(JSON.stringify(listedOnWire(row)))) as unknown as Record<string, unknown>;
    expect(back).toMatchObject(row as unknown as Record<string, unknown>);
    expect(back.filer).toBeNull();
    expect(back.handedBackAt).toBeNull();
    expect(listedFromWire(row)).toEqual(back);
  });
});
