import { describe, expect, it } from "vitest";
import type { Account } from "./domain/clients";
import {
  classifyRest,
  guard,
  guardAll,
  guardAnswered,
  guardInFront,
  guardLineAsksNothing,
  guardFinished,
  guardOwnWord,
  guardHoldingFinding,
  guardHandedOver,
  guardOwnLine,
  guardParked,
  handOverStep,
  guardStagedQuestions,
  isAmbient,
  isHumanWatcher,
  peerPromptFor,
  promptFor,
  readPeerVerdict,
  readVerdict,
  REST_RUBRIC,
  scriptedVerdict,
  taskOf,
  type TurnEnd,
} from "./rest-verdict";

/**
 * Everything in `rest-verdict.ts` that is not a process spawn. The model's
 * judgement is scored by `scripts/replay-rest-verdict.ts` against the log,
 * because that is the only place it can be; what is tested here is the part
 * that turns free text into a value the bell will act on, and the guards that
 * stand between a wrong one and a silenced notification.
 */

/**
 * The parse failures are not hypothetical: twelve of AFK-260's 470 replayed
 * calls failed, and a bare `JSON.parse` after stripping a fence is what
 * failed on every one of them.
 */
describe("reading a verdict out of what the model said", () => {
  it("takes the plain JSON the rubric asks for", () => {
    expect(readVerdict('{"state": "finished", "line": "landed AFK-233 on main, suite green"}')).toEqual(
      { state: "finished", line: "landed AFK-233 on main, suite green" },
    );
  });

  /*
   * Five of the twelve failures were exactly this: a valid object, then the
   * model carrying on in prose. The answer was there the whole time.
   */
  it("takes the first object and ignores the essay behind it", () => {
    expect(
      readVerdict(
        '{"state": "needs_you", "line": "asks whether to file the four candidates"}\n\nI chose needs_you because the closing sentence offers a choice.',
      ),
    ).toEqual({ state: "needs_you", line: "asks whether to file the four candidates" });
  });

  it("finds it inside a fence the rubric told it not to use", () => {
    expect(readVerdict('```json\n{"state": "stalled", "line": "API Error: 529 overloaded"}\n```')).toEqual(
      { state: "stalled", line: "API Error: 529 overloaded" },
    );
  });

  it("steps over an object that is not a verdict to reach one that is", () => {
    expect(readVerdict('{"note": "thinking"} then {"state": "waiting", "line": "baseline sweep running"}')).toEqual(
      { state: "waiting", line: "baseline sweep running" },
    );
  });

  /*
   * Null is the honest answer and the caller reads it as `needs_you` — which
   * is what every turn-end reads as today, so a reply nobody can parse costs
   * exactly what it cost before this module existed. The last two cases are
   * the other seven failures: an empty result, and the model answering the
   * quoted conversation as if it were the agent.
   */
  it("says nothing when the model said nothing usable", () => {
    expect(readVerdict("")).toBeNull();
    expect(readVerdict("Sure — I'll go ahead and file those four todos now.")).toBeNull();
    expect(readVerdict('{"state": "dunno", "line": "…"}')).toBeNull();
    expect(readVerdict("{not json at all}")).toBeNull();
  });

  it("keeps the line to one line, however the model spaced it", () => {
    const verdict = readVerdict('{"state": "finished", "line": "two\\n  lines   of it"}');
    expect(verdict?.line).toBe("two lines of it");
  });

  it("accepts a verdict that gave no line", () => {
    expect(readVerdict('{"state": "finished"}')).toEqual({ state: "finished", line: "" });
  });
});

/**
 * The SDK's flag is the answer; the heuristic is what lets the replay read
 * the 150 `monitor_ws` rows logged before the flag existed. They agree
 * exactly wherever both can see, which is what makes keeping the older one
 * safe rather than merely convenient.
 */
describe("telling an ambient task from something to wait on", () => {
  it("believes the flag over the shape of the description", () => {
    expect(isAmbient({ taskType: "monitor_ws", description: "anything", ambient: true })).toBe(true);
    expect(isAmbient({ taskType: "monitor_ws", description: "artifact", ambient: false })).toBe(false);
  });

  it("falls back to the shape when no flag was sent", () => {
    expect(
      isAmbient({
        taskType: "monitor_ws",
        description: "live updates for artifact https://claude.ai/code/artifact/abc (auto-armed on publish)",
      }),
    ).toBe(true);
    expect(isAmbient({ taskType: "local_bash", description: "npm run build" })).toBe(false);
    expect(isAmbient({ taskType: "local_agent", description: "review the diff" })).toBe(false);
  });

  /*
   * A `monitor_ws` that is not watching an artifact has never appeared in the
   * log, and the fallback must not invent an answer for it: unflagged and
   * unrecognised is real, because `needs_you` is where every doubt lands.
   */
  it("does not assume a watcher is ambient just because it is a watcher", () => {
    expect(isAmbient({ taskType: "monitor_ws", description: "watching CI on #36" })).toBe(false);
  });
});

/**
 * The sibling seam, and the one this module was missing (AFK-278). Every
 * description below is quoted from the log rather than invented: 81 of 1124
 * background tasks ever recorded are watchers for a human action, and each
 * one used to leave a real, live, non-ambient task that the guard believed.
 */
describe("telling a watcher for a human action from one for a machine", () => {
  /*
   * AFK-579: a session merges its own pull request once its checks pass, so
   * a task naming a merge is no longer a wait on a person. These were the
   * log's human watchers under AFK-278; they read as machine watchers now.
   */
  it("no longer counts a merge as the user's", () => {
    for (const description of [
      "Poll PR #63 until it merges",
      "Wait for PR 58 to be merged",
      "Wait for PR #34 checks, then rebase-merge it",
      "PR #66 merge state",
      "Watch the Release run triggered by the merge",
    ]) {
      expect(isHumanWatcher({ taskType: "local_bash", description })).toBe(false);
    }
  });

  it("catches a wait on a review or an approval", () => {
    expect(
      isHumanWatcher({ taskType: "local_bash", description: "shop-ios PR #72 state, reviews and comments" }),
    ).toBe(true);
    expect(isHumanWatcher({ taskType: "local_bash", description: "shop-compose#15: merge, close, reviews, comments" })).toBe(true);
    expect(isHumanWatcher({ taskType: "local_bash", description: "Wait for your sign-off on the plan" })).toBe(true);
    expect(isHumanWatcher({ taskType: "local_bash", description: "Wait for the user to approve the change" })).toBe(true);
  });

  /*
   * AFK-1183. Reviews became work sessions do for each other, and the word on
   * its own overruled a right `waiting` every time it met one. Each of these
   * is quoted from the log in the 12 days to 17 Oct 2026, and none names a
   * pull request or a person: a role's verdict, a review a session's own
   * script runs, reviewers a workflow forks.
   */
  it("leaves a poll on an automated review alone", () => {
    for (const description of [
      "Poll until both picks reviewed",
      "Wait for review completion",
      "Wait while the route review runs",
      "Wait for the change to be approved",
    ]) {
      expect(isHumanWatcher({ taskType: "local_bash", description })).toBe(false);
    }
  });

  /*
   * The distinction the whole rule turns on. A watcher on a PR's *checks* is
   * a machine watcher and `waiting` is right for it; the log is full of both
   * shapes, and they are told apart by whether a review or an approval is named.
   */
  it("leaves a watcher on CI alone", () => {
    for (const description of [
      "Wait for PR #34 checks to finish",
      "Watch PR #11 checks until they finish",
      "Wait for PR #31 CI run and report job results",
      "CI checks on shop-ios PR #56",
      "Wait for the apply run on main after #34",
      "npm test",
    ]) {
      expect(isHumanWatcher({ taskType: "local_bash", description })).toBe(false);
    }
  });

  /*
   * A subagent cannot be waiting on a human, and without this the word
   * "review" would overrule five real tasks in the log — subagents sent to
   * review canvas files, which are exactly what `waiting` is for.
   */
  it("is never a subagent, whatever the subagent was asked to do", () => {
    expect(isHumanWatcher({ taskType: "local_agent", description: "Review canvas working files" })).toBe(false);
    expect(isHumanWatcher({ taskType: "local_agent", description: "Review the merge for regressions" })).toBe(false);
    expect(
      isHumanWatcher({
        taskType: "local_workflow",
        description:
          "Replay 45 answered Do questions to fresh small-context reviewers with only written material, then judge blind against the real answers",
      }),
    ).toBe(false);
  });
});

/**
 * The one rule about the verdict that the caller does not get to argue with.
 * The rubric says `waiting` needs something real to wait on and the model
 * mostly obeys — but `waiting` is the state that silences a notification, and
 * "mostly" is not the standard for that.
 */
describe("the live-task guard", () => {
  const ambient = { taskType: "monitor_ws", description: "x", ambient: true };
  const real = { taskType: "local_bash", description: "npm test", ambient: false };

  it("believes waiting when something real is running", () => {
    expect(guard({ state: "waiting", line: "suite running" }, [real])).toEqual({
      state: "waiting",
      line: "suite running",
    });
  });

  it("refuses waiting when only ambient tasks are live", () => {
    expect(guard({ state: "waiting", line: "watching the canvas" }, [ambient])).toEqual({
      state: "needs_you",
      line: "watching the canvas",
      said: "waiting",
    });
  });

  it("refuses waiting when nothing is live at all", () => {
    expect(guard({ state: "waiting", line: "waiting on the build" }, []).state).toBe("needs_you");
  });

  /*
   * AFK-508. A Do parked on `wait_for` has ended its process, so its verdict
   * lands with nothing live — and the todo holds the very wake that revives it.
   */
  describe("and a wake the todo holds", () => {
    it("believes waiting with nothing live", () => {
      expect(guard({ state: "waiting", line: "parked on SHOP-287" }, [], true)).toEqual({
        state: "waiting",
        line: "parked on SHOP-287",
      });
      expect(guard({ state: "waiting", line: "x" }, [ambient], true).state).toBe("waiting");
    });

    it("still refuses beside a watcher on a person", () => {
      const review = { taskType: "local_bash", description: "Wait for PR #21 review" };
      expect(guard({ state: "waiting", line: "x" }, [review], true).state).toBe("needs_you");
    });

    it("moves nothing but waiting", () => {
      for (const state of ["needs_you", "finished", "stalled"] as const) {
        expect(guard({ state, line: "x" }, [], true).state).toBe(state);
      }
    });
  });

  /*
   * What the model said is kept beside the override rather than swallowed by
   * it: the shadow record exists to show how often each rule fires, and a
   * guard that hides its own work cannot be scored.
   */
  it("records what it overruled", () => {
    expect(guard({ state: "waiting", line: "x" }, []).said).toBe("waiting");
    expect(guard({ state: "finished", line: "x" }, []).said).toBeUndefined();
  });

  it("leaves the other three states alone, whatever is running", () => {
    for (const state of ["needs_you", "finished", "stalled"] as const) {
      expect(guard({ state, line: "x" }, []).state).toBe(state);
      expect(guard({ state, line: "x" }, [real]).state).toBe(state);
    }
  });

  /*
   * AFK-278. The verdict this guard could not previously reach: a real, live,
   * non-ambient `local_bash` that happens to be watching for something only
   * the user can do.
   */
  describe("and the watcher it will not wait on", () => {
    const review = { taskType: "local_bash", description: "Wait for the user to approve the change, then prd to serve 3.12.3" };

    it("refuses waiting on a poller for an approval the user must give", () => {
      expect(guard({ state: "waiting", line: "Waiting for your approval" }, [review])).toEqual({
        state: "needs_you",
        line: "Waiting for your approval",
        said: "waiting",
      });
    });

    /*
     * The rule that is stronger than the ambient one, and the reason it has
     * to be. Six turn-ends in the log ran a human-watcher beside something
     * else, and in five the something else was a dev server the session was
     * never waiting on.
     */
    it("refuses it however much else is running", () => {
      expect(guard({ state: "waiting", line: "x" }, [real, review]).state).toBe("needs_you");
      expect(guard({ state: "waiting", line: "x" }, [review, ambient, real]).state).toBe("needs_you");
    });

    it("still believes waiting when the watcher is on CI rather than on a person", () => {
      const ci = { taskType: "local_bash", description: "Wait for PR #34 checks to finish" };
      expect(guard({ state: "waiting", line: "x" }, [ci]).state).toBe("waiting");
    });

    /*
     * AFK-1183: AFK-1003's Do, 17 Oct 2026. It landed and polled the tier for
     * the Security lead's verdicts on two picks — another session's work —
     * and this guard turned its right `waiting` into an ask.
     */
    it("still believes waiting when the poll is on a role's review rather than a person's", () => {
      const picks = [
        { taskType: "local_bash", description: "Poll until both picks reviewed" },
        { taskType: "local_bash", description: "Wait for review completion" },
      ];
      const line = "Background review picks still running; no user question, nothing asked.";
      expect(guard({ state: "waiting", line }, picks)).toEqual({ state: "waiting", line });
    });

    it("leaves the other three states alone, as the live-task guard does", () => {
      for (const state of ["needs_you", "finished", "stalled"] as const) {
        expect(guard({ state, line: "x" }, [review]).state).toBe(state);
      }
    });
  });
});

/**
 * The other guard, and the other kind of fact (AFK-292). The live-task guard
 * re-applies something the model was shown; this one applies something it was
 * deliberately never shown, because the todo is a record and no amount of
 * prose about it can be disobeyed.
 *
 * Scored before it was written, over 224 Do turn-ends replayed out of the 915
 * in the log: 34 read `finished` on a turn that never called `close_todo`, and
 * reading them by hand, the great majority are a Do the platform woke to
 * answer another session's questions ("still here if that session has more")
 * or one whose own todo was already closed — which is why the two carve-outs
 * in `LiveSession.restTodoOpen` exist and do most of the work. What is left is
 * the case the todo was filed for: "Next is your merge of the ops repo's PR #31",
 * "the todo built, tested, pushed to main", where the user's reply was "So are
 * you monitoring this through until closure?".
 */
describe("the open-todo guard", () => {
  const finished = { state: "finished", line: "landed on main, ready for your push" } as const;

  it("demotes a Do that finished on a todo it never closed", () => {
    expect(guardFinished(finished, "do/todo", true)).toEqual({
      state: "needs_you",
      line: "landed on main, ready for your push",
      said: "finished",
    });
  });

  /*
   * The line is the whole of what the demotion keeps, and it is what makes
   * `needs_you` readable rather than blank: the bell row says "needs you —
   * landed on main, ready for your push", which is both true things at once.
   */
  it("keeps the model's line and records what it overruled", () => {
    const out = guardFinished(finished, "do/todo", true);
    expect(out.line).toBe(finished.line);
    expect(out.said).toBe("finished");
  });

  it("believes a Do that closed its todo", () => {
    expect(guardFinished(finished, "do/todo", false)).toEqual(finished);
  });

  /*
   * Null is *not applicable*, and the caller has three ways to say it: there
   * is no todo, the session is on its way out, or the platform woke it to
   * answer somebody else's question. None of them is evidence that it stopped
   * short, so none of them fires.
   */
  it("does nothing when the question does not apply", () => {
    expect(guardFinished(finished, "do/todo", null)).toEqual(finished);
    expect(guardFinished(finished, "do/todo", undefined)).toEqual(finished);
  });

  /*
   * Closing the todo was never a Chat's job, so its open todo is no evidence
   * at all — and the platform's own hold ends a Chat on `finished` anyway, so
   * the gap this closes does not exist there.
   */
  it("leaves every job but a Do alone", () => {
    for (const kind of ["chat/todo", "explore/product", "architecture/product"]) {
      expect(guardFinished(finished, kind, true)).toEqual(finished);
    }
  });

  it("leaves the other three states alone, whatever the todo says", () => {
    for (const state of ["needs_you", "waiting", "stalled"] as const) {
      expect(guardFinished({ state, line: "x" }, "do/todo", true).state).toBe(state);
    }
  });

  /*
   * The two guards cannot fight: one only ever moves `waiting` and the other
   * only ever moves `finished`, so whichever fires is the one that had
   * something to say, and `said` is never written twice.
   */
  it("composes with the live-task guard without either undoing the other", () => {
    const waiting = { state: "waiting", line: "suite running" } as const;
    const real = { taskType: "local_bash", description: "npm test", ambient: false };
    expect(guardFinished(guard(waiting, [real]), "do/todo", true)).toEqual(waiting);
    expect(guardFinished(guard(finished, [real]), "do/todo", true).said).toBe("finished");
  });
});

/**
 * AFK-296. adr/0035 named its own open risk: an origin that answers `mine
 * now` owns the finding from that moment, and its Do closes. Until it raises
 * a card the finding lives only in that conversation, so a `finished` verdict
 * both silences the board about it and lets `holdThenEnd` end the session
 * holding it. The demotion is the whole of the fix — the session stays live
 * and on the bell until one card goes out.
 */
describe("the held-finding guard", () => {
  const finished = { state: "finished", line: "plan re-read, nothing else to do" } as const;

  it("demotes an origin that took a finding over and never carded it", () => {
    expect(guardHoldingFinding(finished, "explore/product", true)).toEqual({
      state: "needs_you",
      line: "plan re-read, nothing else to do",
      said: "finished",
    });
  });

  /* A pass draws work and takes findings for the same reason an exploration
     does (adr/0022's AFK-284 amendment), so it is held to this too. */
  it("holds a codebase pass to it as well", () => {
    expect(guardHoldingFinding(finished, "architecture/product", true).state).toBe("needs_you");
  });

  it("believes an origin holding nothing, and one that has carded since", () => {
    expect(guardHoldingFinding(finished, "explore/product", false)).toEqual(finished);
    expect(guardHoldingFinding(finished, "explore/product", undefined)).toEqual(finished);
  });

  /* A Do or Chat never takes a finding over — adr/0035 is explicit that a
     finder has no plan to weigh one against — and a Do reaching `finished`
     with something outstanding is `guardFinished`'s case, measured on its
     own evidence. Leaving Do out means this guard cannot fire on it. */
  it("leaves a todo session to the guard that was measured for it", () => {
    expect(guardHoldingFinding(finished, "do/todo", true)).toEqual(finished);
    expect(guardHoldingFinding(finished, "chat/todo", true).state).toBe("needs_you");
  });

  it("leaves the other three states alone", () => {
    for (const state of ["needs_you", "waiting", "stalled"] as const) {
      expect(guardHoldingFinding({ state, line: "x" }, "explore/product", true).state).toBe(state);
    }
  });

  /* The third guard cannot fight the other two either: this one and
     `guardFinished` are disjoint by kind, and `guard` only moves `waiting`. */
  it("composes with both of the others", () => {
    const waiting = { state: "waiting", line: "suite running" } as const;
    const real = { taskType: "local_bash", description: "npm test", ambient: false };
    expect(guardHoldingFinding(guard(waiting, [real]), "explore/product", true)).toEqual(waiting);
    expect(
      guardHoldingFinding(guardFinished(finished, "do/todo", true), "do/todo", true),
    ).toEqual({ state: "needs_you", line: finished.line, said: "finished" });
  });
});

describe("what counts as a hand-over (AFK-1590)", () => {
  it("is a published design, or a draft document", () => {
    expect(handOverStep("mcp__harness__publish_design", { title: "Explorations" })).toBe(true);
    expect(handOverStep("mcp__harness__create_doc", { title: "Plan", draft: true })).toBe(true);
  });

  it("is undone by filing: a todo, or a plan made of the draft", () => {
    expect(handOverStep("mcp__harness__add_todo", { title: "x" })).toBe(false);
    expect(handOverStep("mcp__harness__make_plan", { doc_id: "d" })).toBe(false);
  });

  /* A canonical document or a record is not a proposal waiting on anyone,
     and reading a design is not handing one over. */
  it("is not any other document, or any other call", () => {
    expect(handOverStep("mcp__harness__create_doc", { title: "ADR", product_id: "p" })).toBeNull();
    expect(handOverStep("mcp__harness__create_doc", { title: "Survey", record: true })).toBeNull();
    expect(handOverStep("mcp__harness__read_design", { design: "d" })).toBeNull();
    expect(handOverStep("Bash", { command: "ls" })).toBeNull();
  });
});

describe("the hand-over guard (AFK-1590)", () => {
  // AFK-1503's own verdict on 19 Oct, which the finish hold ended it on.
  const finished = {
    state: "finished",
    line: "Delivered the Explorations design drawing; no question or pending work remains.",
  } as const;

  it("demotes an exploration that handed a design over and filed nothing after", () => {
    expect(guardHandedOver(finished, "explore/product", true)).toEqual({
      state: "needs_you",
      line: finished.line,
      said: "finished",
    });
    expect(guardHandedOver(finished, "explore/client", true).state).toBe("needs_you");
  });

  it("believes an exploration that handed nothing over, or filed it", () => {
    expect(guardHandedOver(finished, "explore/product", false)).toEqual(finished);
    expect(guardHandedOver(finished, "explore/product", undefined)).toEqual(finished);
  });

  /* Only explorations were replayed: a Do's `finished` is guardFinished's,
     and a role or a pass publishing a design was never measured. */
  it("leaves every other kind alone", () => {
    for (const kind of ["do/todo", "ux_manager/product", "architecture/product"]) {
      expect(guardHandedOver(finished, kind, true)).toEqual(finished);
    }
  });

  it("leaves the other three states alone", () => {
    for (const state of ["needs_you", "waiting", "stalled"] as const) {
      expect(guardHandedOver({ state, line: "x" }, "explore/product", true).state).toBe(state);
    }
  });

  /* A demotion keeps said: "finished", which guardStagedQuestions leaves
     alone: a design handed over is owed a look whatever else is staged. */
  it("is not undone by the staged-questions guard", () => {
    const demoted = guardHandedOver(finished, "explore/product", true);
    expect(guardStagedQuestions(demoted, true)).toEqual(demoted);
  });
});

describe("the own-line guard (AFK-1590)", () => {
  const finishedSaying = (line: string) => ({ state: "finished", line }) as const;

  /* The four known cases' lines, and the two that rode on an offer. */
  it("demotes a finished exploration whose own line says it asks or offers", () => {
    for (const line of [
      "Reorganised afk todos into epics; asks you to place two new epics.",
      "Answered the commitment question with a design take; ends with an open question to user.",
      "Redrawn design with all three calls applied; offers to create todos next.",
      "Explained why AFK-870 treated the user as absent; offered to file a todo.",
      "Asks Laurence to confirm the design",
    ]) {
      expect(guardOwnLine(finishedSaying(line), "explore/product")).toEqual({
        state: "needs_you",
        line,
        said: "finished",
      });
    }
  });

  /* The negations the model writes beside a real finish. */
  it("believes a line that says it asks nothing", () => {
    for (const line of [
      "Filed five todos under new epic AFK-1589; nothing asked of user.",
      "Answered the backlog-ordering question with a design proposal; asks nothing back.",
      "Answered all four AFK-443 questions; no action needed",
      "Explained card categories and proposed fixes; no question asked, nothing pending.",
    ]) {
      expect(guardOwnLine(finishedSaying(line), "explore/product").state).toBe("finished");
    }
  });

  it("leaves every other kind, and every other state, alone", () => {
    const asks = finishedSaying("asks you to place two new epics");
    expect(guardOwnLine(asks, "do/todo")).toEqual(asks);
    expect(guardOwnLine(asks, "ops_manager/product")).toEqual(asks);
    const stalled = { state: "stalled", line: "offers nothing, gave up" } as const;
    expect(guardOwnLine(stalled, "explore/product")).toEqual(stalled);
  });
});

/**
 * The prompt is the other half of the replay's findings. Two things in it are
 * load-bearing and neither is obvious from reading the rubric.
 */
describe("what the model is shown", () => {
  const turn: TurnEnd = {
    kind: "do/todo",
    user: "carry on",
    tools: [
      { name: "Bash", description: "run the suite" },
      { name: "mcp__harness__end_session", description: "" },
    ],
    tasks: [
      { taskType: "local_bash", description: "npm test", ambient: false },
      { taskType: "monitor_ws", description: "live updates for artifact https://x", ambient: true },
    ],
    text: "All landed. Shall I close it?",
    todoOpen: true,
  };

  /*
   * A session that declared itself finished would be handing the classifier
   * its own answer — and the replay's third finding is that the self-report
   * is wrong exactly where the classifier is right: all three "declared
   * finished, classified needs_you" cases were sessions ending themselves
   * with an ask still open.
   */
  it("hides the session's own declaration that it was done", () => {
    const prompt = promptFor(turn);
    expect(prompt).toContain("Bash: run the suite");
    expect(prompt).not.toContain("end_session");
  });

  /*
   * Two of the 470 replayed calls came back as the model continuing the
   * conversation as the agent. An unframed transcript ending in a question
   * invites an answer; these markers are the fix.
   */
  it("frames the transcript as quoted data", () => {
    const prompt = promptFor(turn);
    expect(prompt).toContain("<turn>");
    expect(prompt).toContain("</turn>");
    expect(prompt.indexOf("Shall I close it?")).toBeLessThan(prompt.indexOf("</turn>"));
    expect(prompt.trimEnd().endsWith("Reply with the JSON only.")).toBe(true);
  });

  it("separates what can be waited on from what is merely running", () => {
    const prompt = promptFor(turn);
    const running = prompt.indexOf("Background tasks still running:");
    const notWaitable = prompt.indexOf("Ambient tasks");
    expect(prompt.indexOf("local_bash: npm test")).toBeGreaterThan(running);
    expect(prompt.indexOf("local_bash: npm test")).toBeLessThan(notWaitable);
    expect(prompt.indexOf("monitor_ws: live updates")).toBeGreaterThan(notWaitable);
  });

  /*
   * A turn nobody opened is the ordinary case for a session that woke itself,
   * and "(none)" would read as the user having said nothing in particular.
   */
  it("says plainly when the session started its own turn", () => {
    expect(promptFor({ ...turn, user: "  " })).toContain("the session started this turn itself");
  });

  it("shows only the tail of a long report", () => {
    const prompt = promptFor({ ...turn, text: "x".repeat(5_000) + "THE ASK" });
    expect(prompt).toContain("THE ASK");
    expect(prompt.length).toBeLessThan(5_000);
  });

  /*
   * The one field here the model never sees (AFK-292). A structural fact told
   * to the rubric is a fact the rubric can be talked out of — AFK-278 is the
   * precedent — so the todo's state is applied in `guardFinished`, where
   * nothing can argue with it, and left out of the prompt entirely.
   */
  it("never shows the model the state of the todo", () => {
    const prompt = promptFor(turn);
    expect(prompt).not.toContain("todoOpen");
    expect(prompt.toLowerCase()).not.toContain("still open");
    expect(promptFor({ ...turn, todoOpen: true })).toBe(promptFor({ ...turn, todoOpen: false }));
  });

  it("shows only the last ten tool calls", () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ name: `T${i}`, description: "" }));
    const prompt = promptFor({ ...turn, tools: many });
    expect(prompt).toContain("- T29");
    expect(prompt).toContain("- T20");
    expect(prompt).not.toContain("- T19");
  });
});

/*
 * A turn another session's message started (AFK-457). Told it had started
 * itself, the model leaned `needs_you` on 230 such rests in a week; these pin
 * that it is now told who woke it, and that the peer question's answer can
 * only ever raise an ask, never lower one.
 */
describe("a turn a peer's message started", () => {
  const peer = { from: "afk/do/AFK-443", text: "AFK-443 plan: touching spend collectors." };
  const turn: TurnEnd = {
    kind: "explore/product",
    user: "",
    peer,
    tools: [{ name: "SendMessage", description: "" }],
    tasks: [],
    text: "Clear of my files.",
  };

  it("stops telling the full rubric the session started the turn itself", () => {
    const prompt = promptFor(turn);
    expect(prompt).not.toContain("the session started this turn itself");
    expect(prompt).toContain("from afk/do/AFK-443");
    expect(prompt).toContain("AFK-443 plan: touching spend collectors.");
    expect(promptFor({ ...turn, peer: undefined })).toContain("the session started this turn itself");
  });

  it("shows the peer question where the session stood and who woke it", () => {
    const prompt = peerPromptFor({ ...turn, peer }, { state: "needs_you", line: "asks which layout" });
    expect(prompt).toContain("needs_you — asks which layout");
    expect(prompt).toContain("afk/do/AFK-443");
    expect(prompt.indexOf("Clear of my files.")).toBeLessThan(prompt.indexOf("</turn>"));
  });

  it("reads a new ask as needs_you and everything else as nothing", () => {
    expect(readPeerVerdict('{"new": true, "line": "asks whether to rebase"}')).toEqual({
      state: "needs_you",
      line: "asks whether to rebase",
    });
    expect(readPeerVerdict('{"new": false, "line": ""}')).toBeNull();
    expect(readPeerVerdict('{"state": "needs_you", "line": "x"}')).toBeNull();
    expect(readPeerVerdict("I think the session should rebase.")).toBeNull();
  });
});

describe("guardStagedQuestions (AFK-706)", () => {
  const line = "Awaiting approval to file or record the nine findings";
  it("reads a session whose questions wait on the user as waiting, keeping what the model said", () => {
    expect(guardStagedQuestions({ state: "needs_you", line }, true)).toEqual({ state: "waiting", line, said: "needs_you" });
  });
  it("believes the model's own waiting that `guard` refused for want of a task", () => {
    expect(guardStagedQuestions({ state: "needs_you", line, said: "waiting" }, true)).toEqual({ state: "waiting", line, said: "waiting" });
  });
  it("leaves finished alone, so the finished-ending still ends a pass its answers will revive", () => {
    expect(guardStagedQuestions({ state: "finished", line }, true)).toEqual({ state: "finished", line });
  });
  it("leaves a needs_you a guard demoted from finished alone: the Do or origin owes something else", () => {
    expect(guardStagedQuestions({ state: "needs_you", line, said: "finished" }, true)).toEqual({ state: "needs_you", line, said: "finished" });
  });
  it("leaves stalled, and every session with no staged question, unchanged", () => {
    expect(guardStagedQuestions({ state: "stalled", line }, true)).toEqual({ state: "stalled", line });
    expect(guardStagedQuestions({ state: "needs_you", line }, false)).toEqual({ state: "needs_you", line });
    expect(guardStagedQuestions({ state: "needs_you", line }, undefined)).toEqual({ state: "needs_you", line });
    expect(guardStagedQuestions({ state: "finished", line }, false)).toEqual({ state: "finished", line });
  });
});

/**
 * AFK-7135. The words sessions gave AFK-803's ask nudge from 6 to 15 Nov
 * 2026, each an "Asking you" or "Stalled" item in the Inbox beside the item
 * it named, with the names of people and other refs changed.
 */
describe("guardOwnWord (AFK-7135)", () => {
  const role = (text: string, more: Partial<TurnEnd> = {}): TurnEnd => ({ kind: "ops_manager/product", user: "", tools: [], tasks: [], text, ...more });
  const line = "Asks Sam to accept AFK-6529 in the Inbox";
  const asking = { state: "needs_you", line } as const;

  it.each([
    "I don't need Sam beyond accepting or declining AFK-6529, AFK-6530 and AFK-6531, which are already in his Inbox.",
    "I don't need anything from Sam: release b730f909 is waiting on Releases for his Install now press.",
    "I need nothing new from you: AFK-6584 waits on the three trusts already in your Inbox (AFK-6645, AFK-6647, AFK-6648).",
    "Nothing here needs Sam: AFK-6187 is doing the prepare, and Install now stays his press once that prepare is done.",
    "Nobody needs to do anything this wake: Releases still offers aa2a6645 for Install now.",
    "No new question for the user: everything I need from them is already in their Inbox as AFK-48 and AFK-60.",
    "I don't need you for this: AFK-6490 starts its check by itself after 09:54 UTC on 25 Nov.",
  ])("reads a needs_you that says it needs nobody as waiting: %s", (text) => {
    expect(guardOwnWord(asking, role(text))).toEqual({ state: "waiting", line, said: "needs_you" });
  });

  it("believes the model's own waiting that `guard` refused for want of a task", () => {
    const refused = { state: "needs_you", line, said: "waiting" } as const;
    expect(guardOwnWord(refused, role("I don't need you: AFK-3589's Do wakes on its own when its rest ends."))).toEqual({ state: "waiting", line, said: "waiting" });
  });

  it("reads a stall as waiting only where what it waits on already sits in the Inbox or on Releases", () => {
    const stalled = { state: "stalled", line } as const;
    expect(guardOwnWord(stalled, role("I don't need Sam: the delete card edb8990a is already in his Inbox, and the fence waits on it."))).toEqual({ state: "waiting", line, said: "stalled" });
    expect(guardOwnWord(stalled, role("I don't need anyone. The prepared release waits on Releases for Sam's Install now."))).toEqual({ state: "waiting", line, said: "stalled" });
    expect(guardOwnWord(stalled, role("I don't need Sam for anything new. AFK-6959 waits only on four things that already sit in his Inbox."))).toEqual({ state: "waiting", line, said: "stalled" });
    // Nothing will wake these, and no item in the Inbox says so.
    expect(guardOwnWord(stalled, role("I don't need anyone: round 5 failed for the known reason, and AFK-6584, which fixes it, is landing now."))).toEqual(stalled);
    expect(guardOwnWord(stalled, role("I don't need anyone right now. Sam will get the M5 ask in his Inbox once AFK-816's Do sends the steps."))).toEqual(stalled);
  });

  it.each([
    "I don't need anything else from you, but can you rotate the build host's deploy key by hand?",
    "We don't need Terraform changes here; please grant the Production approver role to the board's group.",
    "I don't need Sam for the fence, but I need you to rotate the deploy key: nothing in the Inbox asks it.",
    "I don't need you for the release, except that the deploy key needs rotating by hand.",
    "I don't need anything new, though I need Sam to rotate the deploy key.",
    "I don't need you for this one. Could you grant the role on the board's group?",
    "Nothing here needs Sam, but please rotate the deploy key by hand.",
    "I don't need you for anything right now: those were other Dos announcing plans, and the design is waiting for you to look at whenever suits.",
  ])("keeps one that opens on needing nobody but still puts an act to the person as asking: %s", (text) => {
    expect(guardOwnWord(asking, role(text))).toEqual(asking);
  });

  it("reads the opener only where it opens the paragraph, and a name only where the clause names a person", () => {
    expect(guardOwnWord(asking, role("Round 4 failed again. I don't need you for that, as the known cause still stands."))).toEqual(asking);
    expect(guardOwnWord(asking, role("I don't need Terraform changes here, as the plan is clean."))).toEqual(asking);
    expect(guardOwnWord(asking, role("**I don't need Sam:** ask AFK-6597 is already in his Inbox."))).toEqual({ state: "waiting", line, said: "needs_you" });
    expect(guardOwnWord(asking, role("I don't need Sam to do anything: AFK-6597 is already in his Inbox."))).toEqual(asking);
    expect(guardOwnWord(asking, role("I don't need Sam beyond accepting AFK-6529, which is already in his Inbox."))).toEqual({ state: "waiting", line, said: "needs_you" });
  });

  it("keeps a session that asks, or names no one it doesn't need, as asking", () => {
    expect(guardOwnWord(asking, role("Please accept AFK-6529 in your Inbox before the fence goes."))).toEqual(asking);
    expect(guardOwnWord(asking, role("I don't need to prepare anything until you press Install now."))).toEqual(asking);
    expect(guardOwnWord(asking, role("Round 4 failed for the same reason as the rounds before it, so I filed nothing."))).toEqual(asking);
  });

  it("still reads waiting where nothing else is asked of the person", () => {
    expect(guardOwnWord(asking, role("I don't need you: AFK-7114 and AFK-7183 are already in your Inbox to accept, and nothing else waits on you."))).toEqual({ state: "waiting", line, said: "needs_you" });
  });

  it("reads only the first paragraph, where the nudge's one line goes", () => {
    expect(guardOwnWord(asking, role("Can you grant the Production approver role to the board's group?\n\nOnce you have, I don't need you for the rest."))).toEqual(asking);
  });

  it("leaves a Do, a person's own turn, a demotion from finished and a human-watcher alone", () => {
    const text = "I don't need you: AFK-6597 is already in your Inbox.";
    expect(guardOwnWord(asking, role(text, { kind: "do/todo" }))).toEqual(asking);
    expect(guardOwnWord(asking, role(text, { usersTurn: true }))).toEqual(asking);
    const demoted = { state: "needs_you", line, said: "finished" } as const;
    expect(guardOwnWord(demoted, role(text, { kind: "explore/product" }))).toEqual(demoted);
    const watcher = { taskType: "local_bash", description: "Poll until you approve PR #12" };
    expect(guardOwnWord(asking, role(text, { tasks: [watcher] }))).toEqual(asking);
  });

  it("leaves waiting and finished as they are", () => {
    const text = "I don't need you: AFK-6597 is already in your Inbox.";
    expect(guardOwnWord({ state: "finished", line }, role(text))).toEqual({ state: "finished", line });
    expect(guardOwnWord({ state: "waiting", line }, role(text))).toEqual({ state: "waiting", line });
  });

  it("runs last in guardAll, after the guard that refused the model's waiting", () => {
    const text = "I don't need you: the delete card edb8990a is already in your Inbox.";
    expect(guardAll({ state: "waiting", line }, role(text))).toEqual({ state: "waiting", line, said: "waiting" });
    expect(guardAll({ state: "waiting", line }, role(text, { kind: "do/todo" }))).toEqual({ state: "needs_you", line, said: "waiting" });
  });
});

/*
 * AFK-9961. A role or an exploration hears what it waits on from afk itself
 * (a Do it filed, a landing, a delivery, a peer's reply, a routed answer),
 * with no task of its own live, so every turn that ended on such a wait read
 * as asking, and the ask nudge asked it again after each one it answered.
 */
describe("a role or an exploration waiting on afk's own work (AFK-9961)", () => {
  const role = (text: string, more: Partial<TurnEnd> = {}): TurnEnd => ({ kind: "explore/product", user: "", tools: [], tasks: [], text, reportsBack: true, ...more });
  const line = "Waits on AFK-2's Do to land";
  const waiting = { state: "waiting", line } as const;
  const asking = { state: "needs_you", line } as const;

  it("tells the model such work is something a session other than a Do waits on, and a Do still needs a task", () => {
    expect(REST_RUBRIC).toContain("For a Do (kind do/…), only possible when a background task is listed that the message is actually waiting on.");
    expect(REST_RUBRIC).toContain(
      "A session of any other kind is also waiting when what it waits on is work the platform runs and reports back to it: a Do on a todo it filed or drew, a landing, a delivery, a reply from another session it messaged, or a question it routed to another session.",
    );
    expect(REST_RUBRIC).toContain("If it both waits on a task and asks the user something, answer needs_you.");
  });

  it("believes the waiting of a session afk reports back to, with nothing live", () => {
    expect(guardAll(waiting, role("AFK-1 landed as 9faf4ec. Waiting on AFK-2's Do."))).toEqual(waiting);
    expect(guard(waiting, [], true)).toEqual(waiting);
  });

  it("still refuses it for a Do, or a session afk doesn't report back to, or beside a watcher on a person", () => {
    const text = "AFK-1 landed as 9faf4ec. Waiting on AFK-2's Do.";
    expect(guardAll(waiting, role(text, { kind: "do/todo", reportsBack: false }))).toEqual({ ...asking, said: "waiting" });
    expect(guardAll(waiting, role(text, { reportsBack: false }))).toEqual({ ...asking, said: "waiting" });
    const review = { taskType: "local_bash", description: "Wait for the user to approve the change" };
    expect(guardAll(waiting, role(text, { tasks: [review] }))).toEqual({ ...asking, said: "waiting" });
  });

  it("keeps a turn that asks the person something needs_you, whatever it waits on", () => {
    const text = "AFK-1 landed. Waiting on AFK-2's Do. Should AFK-3 go before it?";
    expect(guardAll(asking, role(text))).toEqual(asking);
    expect(guardAll(asking, role(text, { answered: true }))).toEqual(asking);
  });

  it.each([
    "AFK-1 landed as 9faf4ec; waiting on AFK-2's Do, which lands after it.",
    "Round 3 passed. The landing is queued, and its delivery to hub follows.",
    "Noted AFK-9989's plan: nothing of mine meets it. Still waiting on AFK-9961's Do.",
    "AFK-1 landed. AFK-6597 is already in your Inbox, and the fence waits on it.",
    "I don't need you: the fence waits on Releases for its Install now, already on your Releases.",
  ])("reads a status turn after an answered nudge as waiting: %s", (text) => {
    expect(guardAnswered(asking, role(text, { answered: true }))).toEqual({ ...waiting, said: "needs_you" });
    expect(guardAll(asking, role(text, { answered: true }))).toEqual({ ...waiting, said: "needs_you" });
  });

  it.each([
    "AFK-1 landed. Which of AFK-2 and AFK-3 goes first?",
    "AFK-1 landed. Please accept AFK-6529 in your Inbox.",
    "AFK-1 landed. Let me know whether AFK-2 can wait a day.",
    "AFK-1 landed. Your call on whether AFK-3 is still wanted.",
    "AFK-1 landed. Decide between the two plans and I file the todos.",
    "AFK-1 landed. Approve the amendment and the delivery goes.",
    "AFK-1 landed, but I need you to rotate the deploy key.",
    "Over to you, Alex: answer in your own words, and I'll take it from there.",
    "AFK-1 landed. That needs your approval on each cell's next fence delivery.",
    "AFK-2 is held: the design on AFK-5 wants your sign-off on the card before its Do can start.",
    "AFK-1 landed. Sign off AFK-5's design on its card before its Do can start.",
    "Waiting on Alex to accept the amendment.",
    "AFK-1 landed. Needs a sign-off on the design card.",
    "Answer the filing question in your Inbox.",
  ])("keeps a turn after an answered nudge that puts an act to the person needs_you: %s", (text) => {
    expect(guardAnswered(asking, role(text, { answered: true }))).toEqual(asking);
  });

  it("moves nothing where the nudge wasn't answered, for a Do, in a person's turn, beside a watcher, or on a demotion", () => {
    const text = "AFK-1 landed; waiting on AFK-2's Do.";
    expect(guardAnswered(asking, role(text))).toEqual(asking);
    expect(guardAnswered(asking, role(text, { answered: true, reportsBack: false }))).toEqual(asking);
    expect(guardAnswered(asking, role(text, { answered: true, kind: "do/todo" }))).toEqual(asking);
    expect(guardAnswered(asking, role(text, { answered: true, usersTurn: true }))).toEqual(asking);
    const review = { taskType: "local_bash", description: "Wait for the user to approve the change" };
    expect(guardAnswered(asking, role(text, { answered: true, tasks: [review] }))).toEqual(asking);
    const demoted = { state: "needs_you", line, said: "finished" } as const;
    expect(guardAnswered(demoted, role(text, { answered: true }))).toEqual(demoted);
    for (const state of ["finished", "stalled", "waiting"] as const) {
      expect(guardAnswered({ state, line }, role(text, { answered: true }))).toEqual({ state, line });
    }
  });
});

/** AFK-13025: rests whose final message names nothing in front of the person. */
const NOTHING_IN_FRONT = [
  "Accept AFK-11933 in your Inbox.",
  "**Now:** accept the Amendment AFK-10088, which is waiting in your Inbox.",
  "It will appear in Sam's Inbox as an Amendment.",
  "There's nothing new in your Inbox. The deploy key needs rotating by hand.",
  "Round 4 failed again, so I filed nothing.",
];

/** AFK-13025: rests that put an act to the person beside what waits in front of them. */
const ACT_BESIDE = [
  "AFK-1 is in your Inbox. Which of AFK-2 and AFK-3 goes first?",
  "AFK-1 is in your Inbox. Please rotate the deploy key too.",
  "AFK-1 is in your Inbox. Can you grant the role on the board's group?",
  "AFK-1 is in your Inbox.\n- Override both lines on Releases for 3769693 now.",
  "AFK-1 is in your Inbox. AFK-2 needs your Accept as well.",
  "AFK-1 is in your Inbox. The relief now waits on Sam's yes.",
  "AFK-1 is in your Inbox. You should rotate the deploy key before Friday.",
  "AFK-1 is in your Inbox. Let me know if AFK-2 can wait a day.",
  // AFK-13078: a need, "by you", "once you <act>", an act after a leading clause.
  "AFK-1 is in your Inbox. I also need a decision on the cache size.",
  "AFK-1 is in your Inbox. Sign in to the console and rotate the key.",
  "AFK-1 is in your Inbox. The deploy key must be rotated by you today.",
  "AFK-1 is in your Inbox. Once you merge PR 12 I can land.",
  "AFK-1 is in your Inbox. Before Friday, rotate the deploy key.",
  "The drawing is done.\n\n[Click ops: the pane](design:54aada95)\n\nYour three decisions are still waiting in your Inbox.",
];

/*
 * AFK-13025. The ask nudge reached roles and explorations whose only act for
 * the person already waited in the Inbox or on Releases, and the answered
 * mark fell to a later rest that said so in words `guardAnswered` read as a
 * new ask. These are rests from 25 Nov to 2 Dec 2026, with the names of
 * people changed.
 */
describe("a role or an exploration whose act already waits in front of the person (AFK-13025)", () => {
  const role = (text: string, more: Partial<TurnEnd> = {}): TurnEnd => ({ kind: "security_lead/product", user: "", tools: [], tasks: [], text, reportsBack: true, ...more });
  const line = "Asks Sam to accept AFK-12679 and AFK-12680 in the Inbox";
  const asking = { state: "needs_you", line } as const;
  const waiting = { state: "waiting", line, said: "needs_you" } as const;

  it.each([
    "AFK-12679 and AFK-12680 are still in your Inbox waiting for your Accept.\n\nYou accepted AFK-12547, which bars a shell pod's proxy address from naming a metadata address, and I've closed it as done.",
    "I've put ask AFK-12399 back in Sam's Inbox with step 6 rewritten. The check still signs in as the fixture, never as Sam.",
    "AFK-6948 can't land until Sam accepts AFK-10088, which is waiting in his Inbox.",
    "Two items still wait for Sam in the Inbox:\n- Ask AFK-10401, the Atlassian set-up\n- Amendment AFK-10402",
    "It's in your Inbox to accept or decline. I added AFK-12398 to the amendments I close once you accept them.",
    "AFK-12613 has put it to Sam as \"Roll back hub?\", still unanswered in his Inbox since 04:29.\n**Waiting on Sam:** only his answer to \"Roll back hub?\".",
    "**The platforms element**, added with your Accept of AFK-10206, now has an evidence row. Two amendments still wait for your Accept in the Inbox: AFK-10088 and AFK-10274.",
    "Round 4 passed. The prepared release still waits on Releases for its Install now.",
    // An act's verb further into a sentence narrates what the item asks (AFK-13078).
    "I filed Ask AFK-11157 for you, now in your Inbox. You check and run a script, attach its output file and paste its last line.",
    "Ask AFK-10467 is in your Inbox. It only has you download one script, run it and paste its last line.",
    "I've put ask AFK-10441 back in your Inbox. Then press Install on more repos in the product's Connections.",
  ])("reads a rest that only points at what waits in the Inbox or on Releases as waiting: %s", (text) => {
    expect(guardInFront(asking, role(text))).toEqual(waiting);
    expect(guardAll(asking, role(text))).toEqual(waiting);
  });

  it.each([...NOTHING_IN_FRONT, ...ACT_BESIDE])("keeps a rest that puts an act to the person, or names nothing in front of them, asking: %s", (text) => {
    expect(guardInFront(asking, role(text))).toEqual(asking);
  });

  it("leaves a Do, a session afk doesn't report back to, a person's turn, a human-watcher and a demotion alone", () => {
    const text = "AFK-12679 and AFK-12680 are still in your Inbox waiting for your Accept.";
    expect(guardInFront(asking, role(text, { kind: "do/todo" }))).toEqual(asking);
    expect(guardInFront(asking, role(text, { reportsBack: false }))).toEqual(asking);
    expect(guardInFront(asking, role(text, { usersTurn: true }))).toEqual(asking);
    const watcher = { taskType: "local_bash", description: "Poll until you approve PR #12" };
    expect(guardInFront(asking, role(text, { tasks: [watcher] }))).toEqual(asking);
    const demoted = { state: "needs_you", line, said: "finished" } as const;
    expect(guardInFront(demoted, role(text))).toEqual(demoted);
    for (const state of ["finished", "stalled", "waiting"] as const) {
      expect(guardInFront({ state, line }, role(text))).toEqual({ state, line });
    }
  });

  it("keeps an answered nudge answered past a rest that names the person's act in the Inbox", () => {
    // 1 Dec 2026: this rest's needs_you cleared the mark, and the nudge came again.
    const text = "AFK-12679 and AFK-12680 are still in your Inbox waiting for your Accept.\n\nYou accepted AFK-12548 and I've closed it as done.";
    expect(guardAnswered(asking, role(text, { answered: true }))).toEqual(asking);
    expect(guardAll(asking, role(text, { answered: true }))).toEqual(waiting);
    // Still an ask where the act isn't said to wait there.
    expect(guardAll(asking, role("AFK-1 landed. Your Accept of AFK-12679 is what holds it.", { answered: true }))).toEqual(asking);
    expect(guardAll(asking, role("Answer the filing question in your Inbox.", { answered: true }))).toEqual(asking);
  });
});

/*
 * AFK-14266. An exploration's report on the hub, 11 Dec 2026, that a peer's
 * landing message woke: it closes on needing nobody and on what its Inbox
 * still holds, and read needs_you for 22 hours. Its one client name is
 * changed.
 */
const INBOX_STILL_HOLDS = "Since my last update, four more pieces of the One VM epic and the sample work have landed:\n\n- **Azure identities (AFK-13698):** done. Every identity the hub uses now trusts the VM cluster's own issuer as well as AKS's issuer, and AKS keeps working on its own. You ran `apply.sh tenant` for this, the Security lead approved the hub-bootstrap delivery, and it went through at 15:32. The Do left two caveats for the empty bring-up (AFK-13699):\n  - Only the Terraform module keeps the disk driver's VM-write role on the one VM; Azure's own condition doesn't stop it being assigned more widely.\n  - The disk role may lack two read permissions. If so, the bring-up will show it, and adding them goes to the Security lead first.\n\n  I've put both caveats in AFK-13699's body.\n- **Gateway NodePorts (AFK-13879):** landed as afk 178c40f, so the VM example now turns those ports off. AFK-13699 copies the setting into the client's own values for the VM.\n- **Sample at p50 (AFK-13820):** landed as afk 02b1493. The local sample now sizes sessions from typical use (the 50th percentile) rather than near-peak use (the 95th), and AFK-13823 can now move the client's Mac onto a release that carries it.\n- **Swap in the sample's VM (AFK-13822):** landed as afk 0d999af. The Colima VM now gets swap, encrypted with a fresh key at each boot. Its Verify found one small flaw, which I checked in the code and filed as a held upkeep finding: on a rerun with a different swap size, up.sh reports the new size although the old one stays until the VM next boots.\n\nNone of this needs you. Your Inbox still holds the SSH key fingerprint and the door-IP question for making the VM (AFK-13697), and the amendments waiting for you to Accept.";

describe("a report that needs nobody and names what the Inbox still holds (AFK-14266)", () => {
  const exploration = (text: string, more: Partial<TurnEnd> = {}): TurnEnd => ({ kind: "exploration/product", user: "", tools: [], tasks: [], text, reportsBack: true, ...more });
  const line = "Inbox awaits your SSH fingerprint, door-IP answer, and amendments to Accept";
  const asking = { state: "needs_you", line } as const;
  const waiting = { state: "waiting", line, said: "needs_you" } as const;

  it("reads the hub's report as waiting", () => {
    expect(guardInFront(asking, exploration(INBOX_STILL_HOLDS))).toEqual(waiting);
    expect(guardAll(asking, exploration(INBOX_STILL_HOLDS))).toEqual(waiting);
  });

  it.each([
    "AFK-1 landed. Your Inbox still holds AFK-2.",
    "AFK-1 landed. Sam's Inbox has the door-IP question.",
    "AFK-1 landed. Nothing here needs you. His Inbox now carries AFK-2 and AFK-3.",
    "I don't need you. Your Inbox already lists the amendments waiting for you to Accept.",
  ])("reads an Inbox that holds the item, beside a report, as waiting: %s", (text) => {
    expect(guardInFront(asking, exploration(text))).toEqual(waiting);
  });

  it.each([
    // Nothing placed in the Inbox: needing nobody alone doesn't move a rest here.
    "AFK-1 landed. None of this needs you.",
    // An act beside the Inbox.
    "Your Inbox still holds AFK-1. I need you to rotate the key.",
    "None of this needs you. Your Inbox still holds AFK-1. AFK-3 needs your Accept.",
    "None of this needs you, but please rotate the key. Your Inbox still holds AFK-1.",
    // An Inbox that will hold the item, or holds nothing.
    "AFK-1 landed. Your Inbox will hold AFK-2 once I file it.",
    "AFK-1 landed. Your Inbox holds nothing new. Decide whether AFK-2 goes first.",
  ])("keeps a rest asking where it places nothing, or puts an act beside it: %s", (text) => {
    expect(guardInFront(asking, exploration(text))).toEqual(asking);
  });

  it("leaves a Do and a session afk doesn't report back to alone", () => {
    expect(guardInFront(asking, exploration(INBOX_STILL_HOLDS, { kind: "do/todo" }))).toEqual(asking);
    expect(guardInFront(asking, exploration(INBOX_STILL_HOLDS, { reportsBack: false }))).toEqual(asking);
  });
});

/*
 * AFK-14002. Rests of roles and explorations on the hub, 4 to 11 Dec 2026,
 * that the model read needs_you on a line saying nothing was asked, each
 * answered "I don't need you" at the nudge, with the names of people
 * changed.
 */
const ASKED_NOTHING = [
  {
    line: "Asks nothing; Nothing waits on you; work finished, week reading rests until 9 Dec",
    text: "Sam, the last of the narrowing work has landed. AFK-12764 went in as three batches on 4 Dec, and two small follow-ups, AFK-12980 and AFK-12981, landed the same day. The tests every landing runs whatever it changes are now 103 files, 11.3% of suite time. That share was 57.6% when AFK-11886 landed, and 30.6% after AFK-12661.\n\nThe week-on reading, AFK-11887, is resting as planned until 9 Dec, the end of its week. I left it resting, since the fourth node (AFK-11570) and the epic's savings report (AFK-12662) both need that reading itself. I've added a line telling it to read the week in two stretches, before and after 4 Dec. The fourth-node recommendation should rest on the stretch after 4 Dec, when the selection ran at its real width. Nothing waits on you.",
  },
  {
    line: "Final message approves guarded change, but it's a sign-off, not a question",
    text: "I approved the guarded file in AFK-13479's landing, so it goes ahead now. This is the build that lets a person's Accept of an Ops policy amendment also declare the tool that amendment licenses, once.\n\nThe only guarded change adds the new `tool_writes` table to the history readers' grants. Only sessions on afk's own product can read it, the same as `tool_calls` and `policy_amendments` beside it. Sessions on other products can't read it at all.\n\nThe table records each tool declaration a product sets, changes or removes: the tool's name, the action, when, the calling session, the amendment, and the id and name of the person whose Accept it rests on. None of that is a credential, so it doesn't need to be withheld. No other table, role or grant changes.",
  },
  {
    line: "Incident AFK-13746 still live; ordered work, but final report asks nothing.",
    text: "I re-ordered upkeep for the one new filing. The three landings needed no question to any filer.\n\n- **New filing:** AFK-13779 reads, on the hub's leader, what each runner outbox post costs part by part, then cuts what holds the posts. It is the live check that AFK-13770 owes, now that AFK-13770 has landed as afk 935100e. It waits on a `hub` delivery carrying that commit. I ordered it at tier 4 certain, the standing score for a proof on a hub delivery wait.\n- **Landings:** AFK-13770 landed, plus two `afk-docs` re-exports of the document store, which touch no todo. AFK-13770's landing makes nothing else on the list moot, so I asked no filer anything.\n- **Incident AFK-13746 is still live.** The cells' gateways still let a session tunnel through a listed host to other sites on a shared CDN. The `hub` delivery of fb0b8d7 carries the fix (afk 8ef667b), but at 20:20 UTC it is still evaluated, not confirmed. Staging has it. The incident stays first, at tier 1 certain.\n- **Edited todos keep their scores:**\n  - AFK-13771 (tier 3 often): the Do landed its first step and is waiting for a hub delivery.\n  - AFK-13451 (tier 4 certain): its first criterion was met today, and its Do is parked until 17 Dec for the second.\n  - AFK-6670 (tier 6 often): its new sighting, zombie processes on pinned copies of afk, lost nothing, so it stays scored but not ordered.\n  - AFK-5727 (tier 6 often): stays scored but not ordered.\n- **No fix todo for a failing test:** the Do on AFK-13692 added a line to AFK-5727, the todo to split `lander-landing.test.ts`. The line records one landing failure in that file, at 16:59, from a test unrelated to the change. Splitting the file won't fix that failure, and no todo covers it yet. Filing one belongs to that Do or the tech lead, not to me, so I left it where it is.\n\nThe order now holds 65 todos. I left out the todos waiting on written conditions, the ones already landed but still open, AFK-12801 (scheduled for 16 Dec) and AFK-18 (iced). Each of those keeps its existing place.",
  },
];

/*
 * AFK-14002. The other needs_you lines of roles and explorations on the hub,
 * 29 Nov to 13 Dec 2026, that say nothing is asked, each still owing the
 * person something and saying so beside it, and one more of that kind.
 */
const ASKED_NOTHING_BUT = [
  "Plan Verify pending; asks nothing, but offers no question. Awaiting your reply on staging soak timing?",
  "Says Sam's Inbox gets new screenshots later; asks nothing now, but earlier note says approval needed.",
  "Final message asks nothing; but AFK-12843 confirm may await user — uncertain",
  "Asks nothing; Sam to press Push on the release before Friday",
];

describe("a role or an exploration whose own line says it asks nothing (AFK-14002)", () => {
  const role = (text: string, more: Partial<TurnEnd> = {}): TurnEnd => ({ kind: "delivery_lead/product", user: "", tools: [], tasks: [], text, reportsBack: true, ...more });
  const report = ASKED_NOTHING[1].text;

  it.each(ASKED_NOTHING)("reads a rest whose line and message ask nothing as waiting: $line", ({ line, text }) => {
    expect(guardAll({ state: "needs_you", line }, role(text))).toEqual({ state: "waiting", line, said: "needs_you" });
  });

  it.each(ASKED_NOTHING_BUT)("keeps a line that takes its asks-nothing back asking: %s", (line) => {
    expect(guardAll({ state: "needs_you", line }, role(report))).toEqual({ state: "needs_you", line });
  });

  it.each([
    "Asks whether to proceed; AFK-13338 still needs deployment to the client's sample.",
    "Asks Sam to accept AFK-12679 and AFK-12680 in the Inbox",
    "Approved the guarded file in AFK-13479's landing; it goes ahead now",
  ])(
    "leaves a line that asks something to the model: %s",
    (line) => {
      expect(guardLineAsksNothing({ state: "needs_you", line }, role(report))).toEqual({ state: "needs_you", line });
    },
  );

  it("reads a quoted title's question mark as naming an item, not asking", () => {
    const line = "Asks nothing; filed AFK-1 for the delivery lead to order";
    const text = 'I filed AFK-1, "Should the gate run nightly?", for the delivery lead to order. Nothing waits on you.';
    expect(guardAll({ state: "needs_you", line }, role(text))).toEqual({ state: "waiting", line, said: "needs_you" });
  });

  // The AFK-13025 rests that put an act to the person: the two that open on one, and those with one beside the Inbox.
  const acts = [...NOTHING_IN_FRONT.slice(0, 2), ...ACT_BESIDE];

  it.each(acts)("keeps a message that puts an act to the person asking, whatever its line says: %s", (text) => {
    const line = "Asks nothing; work finished";
    expect(guardAll({ state: "needs_you", line }, role(text))).toEqual({ state: "needs_you", line });
  });

  it.each(acts)("keeps the AFK-13025 rest asking on its own line: %s", (text) => {
    const line = "Asks Sam to accept AFK-12679 and AFK-12680 in the Inbox";
    expect(guardAll({ state: "needs_you", line }, role(text))).toEqual({ state: "needs_you", line });
  });

  it("leaves a Do, a session afk doesn't report back to, a person's turn, a human-watcher and a demotion alone", () => {
    const { line, text } = ASKED_NOTHING[0];
    const asking = { state: "needs_you", line } as const;
    expect(guardLineAsksNothing(asking, role(text, { kind: "do/todo" }))).toEqual(asking);
    expect(guardLineAsksNothing(asking, role(text, { reportsBack: false }))).toEqual(asking);
    expect(guardLineAsksNothing(asking, role(text, { usersTurn: true }))).toEqual(asking);
    const watcher = { taskType: "local_bash", description: "Poll until you approve PR #12" };
    expect(guardLineAsksNothing(asking, role(text, { tasks: [watcher] }))).toEqual(asking);
    const demoted = { state: "needs_you", line, said: "finished" } as const;
    expect(guardLineAsksNothing(demoted, role(text))).toEqual(demoted);
    for (const state of ["finished", "stalled", "waiting"] as const) {
      expect(guardLineAsksNothing({ state, line }, role(text))).toEqual({ state, line });
    }
  });
});

/**
 * AFK-3842. On 30 Oct 2026 a subagent's `vitest run` over
 * `ApprovalsCards.test.tsx` overruled a right `waiting` four times in nine
 * minutes and sent a Do that asked nothing to the Inbox. These are the live
 * tasks of that session (bdb8d4e4) at its rest at 09:09:29 UTC, as
 * `background_tasks_changed` carried them, with another name for the home
 * directory. Its `/Users/` is what `HUMAN_ACTOR` met, as "users", and
 * "ApprovalsCards" is what `HUMAN_ACTION` met.
 */
const AT_REST_30_OCT = [
  { task_id: "a82b392b2987626a2", task_type: "local_agent", description: "Thing rewrite: briefing builders" },
  { task_id: "a2f0cb8fd9e73e0b9", task_type: "local_agent", description: "Thing rewrite: wakes" },
  { task_id: "a4599acebf852d24c", task_type: "local_agent", description: "Thing rewrite: session-manager" },
  { task_id: "a8c37b071c26acd58", task_type: "local_agent", description: "Thing rewrite: tools A-L" },
  { task_id: "a663933898e5ae942", task_type: "local_agent", description: "Thing rewrite: tools M-Z" },
  { task_id: "adb74365d828111c2", task_type: "local_agent", description: "Thing rewrite: skills" },
  { task_id: "ad0fef7abb45bf912", task_type: "local_agent", description: "Reword ops-manager.ts prose", parent_task_id: "a663933898e5ae942" },
  { task_id: "a05d7002ce1f8d98c", task_type: "local_agent", description: "Reword product-manager.ts prose", parent_task_id: "a663933898e5ae942" },
  { task_id: "a863d2faed0545b7d", task_type: "local_agent", description: "Reword side-door/security-lead prose", parent_task_id: "a663933898e5ae942" },
  { task_id: "abbced071f84dcd68", task_type: "local_agent", description: "Reword questions/repos prose", parent_task_id: "a663933898e5ae942" },
  { task_id: "aaf9e669c10ac1e96", task_type: "local_agent", description: "Reword UI strings group 0" },
  { task_id: "aa1990bce2e674d3d", task_type: "local_agent", description: "Reword UI strings group 3" },
  { task_id: "ac51690ad3ca1517f", task_type: "local_agent", description: "Reword UI strings group 4" },
  { task_id: "bc69q34pz", task_type: "local_bash", description: "Trim a few more its and typecheck", parent_task_id: "ad0fef7abb45bf912" },
  { task_id: "bxaw7t6tu", task_type: "local_bash", description: "Update test expectations and run wakes and prose tests", parent_task_id: "a2f0cb8fd9e73e0b9" },
  {
    task_id: "bjt96rn5y",
    task_type: "local_bash",
    description:
      "cd /Users/sam/.afk-scratch/bdb8d4e4-f08c-4807-b89f-114f290dedc8/afk; cat /tmp/rw3588/group0.txt | xargs grep -ow its | wc -l; cat /tmp/rw3588/group0.txt | xargs grep -ow Its | wc -l; npx vitest run src/components/InboxView.test.tsx src/components/PoolCard.test.tsx src/components/TodoBoard.test.tsx src/components/ReleaseControl.test.tsx src/components/AllClientsSettings.test.tsx src/components/JourneyView.test.tsx src/components/Stage.test.tsx src/components/PlanView.test.tsx src/components/TodoMenu.test.tsx src/components/WhereItStands.test.tsx src/components/CredentialDialog.test.tsx src/components/MetricsExportCard.test.tsx src/lib/pace-words.test.ts src/components/TodoJourney.test.tsx src/components/LinkSignInDialog.test.tsx src/components/FirstDraftBody.test.tsx src/lib/verify-words.test.ts src/components/StillPane.test.tsx src/components/DocsView.test.tsx src/components/ActivityCard.test.tsx 2>&1 | tail -30",
    parent_task_id: "aaf9e669c10ac1e96",
  },
  {
    task_id: "b2kog41jf",
    task_type: "local_bash",
    description:
      "cd /Users/sam/.afk-scratch/bdb8d4e4-f08c-4807-b89f-114f290dedc8/afk && cat /tmp/rw3588/group4.txt | xargs grep -ow its | wc -l; npx vitest run src/components/ManagerView.test.tsx src/components/CellsCard.test.tsx src/components/DeliveryLeadCards.test.tsx src/components/ModelsCard.test.tsx src/lib/finding-words.test.ts src/lib/overview-read.test.ts src/components/AllowListCard.test.tsx src/components/ApprovalsCards.test.tsx src/components/WaitLine.test.tsx src/components/ReviveHoldCard.test.tsx src/components/DesignView.test.tsx src/components/SiemExportCard.test.tsx src/components/NewProductDialog.test.tsx src/components/TerminalView.test.tsx src/components/YieldTable.test.tsx src/components/PlaceControls.test.tsx src/components/ReleasesView.test.tsx src/components/JourneyStanding.test.tsx src/components/MetricsView.test.tsx 2>&1 | tail -30",
    parent_task_id: "ac51690ad3ca1517f",
  },
  { task_id: "b6hu97r87", task_type: "local_bash", description: "vitest run for group4 rewording", parent_task_id: "ac51690ad3ca1517f" },
];

describe("a task a subagent owns, or a command line (AFK-3842)", () => {
  it("reads a subagent's task off the parent it names", () => {
    expect(taskOf({ task_type: "local_bash", description: "npm test", parent_task_id: "a1" })).toEqual({
      taskType: "local_bash",
      description: "npm test",
      ambient: undefined,
      subagent: true,
    });
    expect(taskOf({ task_type: "local_bash", description: "npm test" })).not.toHaveProperty("subagent");
  });

  it("never reads a subagent's task as a watcher, whatever its description says", () => {
    for (const description of ["Poll PR #12 for your review", "Wait for the user to approve the change"]) {
      expect(isHumanWatcher({ taskType: "local_bash", description, subagent: true })).toBe(false);
    }
  });

  it("reads a command line's words, not the files it names", () => {
    const own = AT_REST_30_OCT.find((t) => t.task_id === "b2kog41jf")!;
    expect(isHumanWatcher({ taskType: "local_bash", description: own.description })).toBe(false);
    expect(isHumanWatcher({ taskType: "local_bash", description: "npx vitest run ApprovalsCards.test.tsx # you" })).toBe(false);
    // The words still count beside a path.
    expect(isHumanWatcher({ taskType: "local_bash", description: "gh pr view 12 --json reviews > /tmp/pr.json" })).toBe(true);
  });

  it("still refuses waiting on a task of the session's own that waits on a person's review", () => {
    expect(isHumanWatcher({ taskType: "local_bash", description: "Poll PR #12 for reviews" })).toBe(true);
    const verdict = guard({ state: "waiting", line: "polling the PR" }, [
      { taskType: "local_bash", description: "npm test" },
      { taskType: "local_bash", description: "Poll PR #12 for reviews" },
    ]);
    expect(verdict).toEqual({ state: "needs_you", line: "polling the PR", said: "waiting" });
  });

  it("believes waiting on session bdb8d4e4's live tasks at its rest at 09:09:29 UTC on 30 Oct", () => {
    const line = "Background rewrite agents and test runs still running; nothing asked of user.";
    // What fired before: both words, in the command line of a subagent's task.
    const fired = AT_REST_30_OCT.find((t) => t.task_id === "b2kog41jf")!.description;
    expect(/\b(approv\w*|review(s|ed|ers?)?|sign-?off)\b/i.test(fired) && /\b(PR|pull requests?|you|your|users?|user's|human)\b|#\d+/i.test(fired)).toBe(true);
    expect(guard({ state: "waiting", line }, AT_REST_30_OCT.map(taskOf))).toEqual({ state: "waiting", line });
  });

  /*
   * The 14 days to 30 Oct 2026 held 45 refusals of `waiting` with real tasks
   * live. 40 were the hour ceiling, not `guard`. Of the 5 `guard` made, 4
   * were b2kog41jf above and 1 was this, another session's Security lead
   * verdicts, which AFK-1183 had already stopped. None waited on a person.
   */
  it("fires on none of the refusals that waited on no person", () => {
    expect(guard({ state: "waiting", line: "picks" }, [
      { taskType: "local_bash", description: "Poll until both picks reviewed" },
      { taskType: "local_bash", description: "Wait for review completion" },
    ]).state).toBe("waiting");
  });
});

/*
 * AFK-10518. A Do parked on its Verify's round, on staging 26 Nov 2026, read
 * `stalled` because the rubric lets a Do wait only on a listed task, and a
 * parked Do has ended its process.
 */
describe("a Do parked on a wake its todo holds (AFK-10518)", () => {
  const line = "Waits on Verify, which isn't a listed background task; not finished.";
  const parked = (over: Partial<TurnEnd> = {}): TurnEnd => ({
    kind: "do/todo",
    user: "",
    tools: [{ name: "mcp__harness__wait_for", description: "" }],
    tasks: [],
    text: "Pushed s/AFK-1/fix and asked for its Verify; parked on the round.",
    todoOpen: true,
    namedWake: true,
    ...over,
  });

  it("reads a stall on its wait_for as waiting, and keeps the model's word", () => {
    expect(guardAll({ state: "stalled", line }, parked())).toEqual({ state: "waiting", line, said: "stalled" });
  });

  it("leaves the stall where the todo holds no wake", () => {
    expect(guardAll({ state: "stalled", line }, parked({ namedWake: false }))).toEqual({ state: "stalled", line });
  });

  it("leaves a Do parked on its stored questions asking you", () => {
    expect(guardAll({ state: "needs_you", line: "asks which port" }, parked()).state).toBe("needs_you");
  });

  it("leaves a stall beside a watcher on a person", () => {
    const review = taskOf({ task_type: "local_bash", description: "Wait for the user to approve the change" });
    expect(guardParked({ state: "stalled", line }, parked({ tasks: [review] })).state).toBe("stalled");
  });

  it("is a Do's alone: any other session's stall stays", () => {
    expect(guardParked({ state: "stalled", line }, parked({ kind: "explore/todo" })).state).toBe("stalled");
  });
});

describe("a scripted turn's own verdict (AFK-3842)", () => {
  const scripted = { provider: "scripted" } as Account;
  const turn = (tasks: TurnEnd["tasks"], said: { state: string; line: string }): TurnEnd => ({
    kind: "do/todo",
    user: "",
    tools: [],
    tasks,
    text: "Waiting on the tests.",
    todoOpen: true,
    scripted: scriptedVerdict({ type: "result", afk_rest: said }) ?? undefined,
  });

  it("reads the verdict a result declares, and nothing where it declares none", () => {
    expect(scriptedVerdict({ afk_rest: { state: "waiting", line: "tests" } })).toEqual({ state: "waiting", line: "tests" });
    expect(scriptedVerdict({ afk_rest: { state: "dozing" } })).toBeNull();
    expect(scriptedVerdict({ type: "result" })).toBeNull();
  });

  it("judges it with the guards on a scripted account, and ignores it on any other", async () => {
    const subagents = [taskOf({ task_type: "local_agent", description: "Scripted subagent", }), taskOf({ task_type: "local_bash", description: "npx vitest run src/components/ApprovalsCards.test.tsx you", parent_task_id: "a1" })];
    expect(await classifyRest(turn(subagents, { state: "waiting", line: "tests" }), undefined, undefined, undefined, scripted)).toEqual({ state: "waiting", line: "tests" });
    const watcher = [taskOf({ task_type: "local_bash", description: "Poll PR #12 for your review" })];
    expect(await classifyRest(turn(watcher, { state: "waiting", line: "PR" }), undefined, undefined, undefined, scripted)).toEqual({ state: "needs_you", line: "PR", said: "waiting" });
    expect(await classifyRest(turn(subagents, { state: "waiting", line: "tests" }), undefined, undefined, undefined, { provider: "anthropic" } as Account)).toBeNull();
    expect(await classifyRest({ ...turn(subagents, { state: "waiting", line: "tests" }), scripted: undefined }, undefined, undefined, undefined, scripted)).toBeNull();
  });
});
