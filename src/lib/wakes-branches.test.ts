import { describe, expect, it } from "vitest";
import { amendmentsAnsweredTask, landingSpeedTask, planVerifyTask, routeWords, securityAmendmentsAnsweredTask, verifyTask, type RouteWordsRow } from "./wakes";
import type { LandingTell } from "./landing-speed-types";

/**
 * Each branch of the wakes AFK-11128 split within Code health's limits, read
 * through the function it lives in, so a split that drops or rewords one
 * fails here: written against the words as main had them before the split.
 */

const has = (text: string, words: string[]) => {
  for (const w of words) expect(text).toContain(w);
};

describe("routeWords' rows", () => {
  const reading = (o: Partial<RouteWordsRow["reading"]>): RouteWordsRow["reading"] => ({ p95: 1200, beforeP95: 800, beforeVersion: "v1", requests: 200, errors: 3, target: 1000, ...o });
  const row = (o: Partial<RouteWordsRow>, r: Partial<RouteWordsRow["reading"]> = {}): RouteWordsRow => ({ method: "GET", route: "/p/[id]", kind: "target", quality: "Q1", ...o, reading: reading(r) });
  const said = (o: Partial<RouteWordsRow>, r: Partial<RouteWordsRow["reading"]> = {}) => String(routeWords([row(o, r)]));

  it("says a slower route against the install before it, or the last install where none is named", () => {
    has(said({ kind: "slower" }), ["- GET /p/[id] (Q1): slower than under v1, p95 1,200 ms against 800 ms."]);
    has(said({ kind: "slower" }, { beforeVersion: null, p95: null }), ["slower than under the last install, p95 no p95 against 800 ms."]);
  });

  it("says Q5's failed share, its target, and the front door's count where it reached afk", () => {
    has(said({ quality: "Q5" }, { target: 0.01 }), ["- GET /p/[id] (Q5): over its target, 3 of 200 requests failed (1.50% against 1.00%)."]);
    has(said({ quality: "Q5" }, { requests: 0, errors: 0, target: null }), ["over its target, 0 of 0 requests failed (0.00%)."]);
    has(said({ quality: "Q5" }, { door: { errors: 7, server: 2 } }), ["). The front door counted 7 5xx on people's requests, afk's server 2."]);
  });

  it("says one person's slow request on a route too quiet for a p95, with the installs its looks reach over", () => {
    has(said({}, { single: { ms: 4300, looks: 3 } }), ["over its target on one person's request, about 4,300 ms against 1,000 ms, judged alone since the day held too few looks for a p95 (3, under this install)."]);
    has(said({}, { single: { ms: 4300, looks: 3 }, pooled: { looks: 3, before: 1 } }), ["(3, under this install and the one before it)."]);
    has(said({}, { single: { ms: 4300, looks: 3 }, pooled: { looks: 3, before: 4 } }), ["(3, under this install and the 4 before it)."]);
  });

  it("says a p95 over its target, pooled over the installs before where this one served too few looks", () => {
    has(said({}), ["- GET /p/[id] (Q1): over its target, p95 1,200 ms against 1,000 ms."]);
    has(said({}, { pooled: { looks: 9, before: 1 } }), ["p95 1,200 ms against 1,000 ms, over the day's 9 looks under this install and the one before it."]);
    has(said({}, { pooled: { looks: 9, before: 2 } }), [", over the day's 9 looks under this install and the 2 before it."]);
  });

  it("puts a hold's line under its row", () => {
    has(String(routeWords([{ ...row({}), held: "AFK-1 holds it." }])), ["p95 1,200 ms against 1,000 ms.\n  AFK-1 holds it."]);
  });
});

describe("amendmentsAnsweredTask's lines", () => {
  type Answered = Parameters<typeof amendmentsAnsweredTask>[0][number];
  const one = (o: Partial<Answered>) => String(amendmentsAnsweredTask([{ trustRef: "AFK-9", trustTitle: "Let the thing", outcome: "accepted", note: null, ...o }]));

  it("says an accepted amendment written, with their line where they wrote one, and asks for its trust todo's close", () => {
    has(one({}), ['- AFK-9 ("Let the thing"): accepted. The platform has written it to the Ops policy word for word and stamped it accepted.\n', "Close AFK-9 with close_todo (outcome done)"]);
    has(one({ note: "fine", by: "Ann" }), ['accepted. The platform has written it to the Ops policy word for word and stamped it accepted. They said: "fine".']);
  });

  it("says a refused amendment accepted or settled unanswered, and why nothing was written", () => {
    has(one({ outcome: "refused", by: "Ann" }), ["accepted, but nothing was written, because the Ops policy had moved since you drafted it (its old_string no longer matched)."]);
    has(one({ outcome: "refused", note: "moved" }), ['settled unanswered, and nothing was written, because the Ops policy had moved since you drafted it ("moved").']);
  });

  it("says any other answer with their line, or none, and how to answer it", () => {
    has(one({ outcome: "rejected" }), ["- AFK-9 (\"Let the thing\"): rejected. They wrote no line. Answer it with draft_amendment on AFK-9"]);
    has(one({ outcome: "redirected", note: "narrower", by: "Ann" }), ['redirected. They said: "narrower".', "Otherwise, where the note is about this change alone: Answer it with draft_amendment on AFK-9"]);
  });
});

describe("securityAmendmentsAnsweredTask's lines", () => {
  type Answered = Parameters<typeof securityAmendmentsAnsweredTask>[0][number];
  const one = (o: Partial<Answered>, document?: string) => String(securityAmendmentsAnsweredTask([{ trustRef: "AFK-9", trustTitle: "Let the thing", outcome: "accepted", note: null, ...o }], document));

  it("says a notice the user undid, with who undid it and their reason", () => {
    has(one({ undone: { note: "too wide", by: null } }), ['- AFK-9 (Let the thing): afk\'s judge wrote it as a notice, and the user undid it, so its old lines are back in the Security standard. Their reason: "too wide".']);
    has(one({ undone: { note: "no", by: "Bo" } }, "Quality register"), ["and Bo undid it, so its old lines are back in the Quality register."]);
  });

  it("says an accepted amendment written, with their line where they wrote one", () => {
    has(one({}), ["- AFK-9 (Let the thing): accepted and written into the Security standard. Close AFK-9 done."]);
    has(one({ note: "fine", by: "Ann" }), ['accepted and written into the Security standard. They said: "fine".']);
  });

  it("says a refused amendment accepted or settled unanswered", () => {
    has(one({ outcome: "refused", by: "Ann" }), ["- AFK-9 (Let the thing): accepted, but the Security standard had moved under it, so nothing was written. Redraft it"]);
    has(one({ outcome: "refused", note: "moved" }), ['settled unanswered: the Security standard had moved under it, so nothing was written — "moved".']);
  });

  it("says a declined or sent-back amendment, with the rule on their note where they wrote one", () => {
    has(one({ outcome: "rejected" }), ["- AFK-9 (Let the thing): declined. Redraft it with draft_amendment, or close AFK-9 as won't do"]);
    has(one({ outcome: "redirected", note: "narrower" }), ['sent back for a change — "narrower".', "Otherwise, where the note is about this change alone: Redraft it"]);
  });
});

describe("landingSpeedTask's parts", () => {
  const M = 60_000;
  type Flag = LandingTell["flags"][number];
  const flag = (o: Partial<Flag>): Flag => ({ productId: "p", repo: "app", measure: "check", check: "suite", basis: "target", now: 7 * M, than: 6 * M, since: "2026-11-20T00:00:00Z", seenAt: "2026-11-20T00:00:00Z", clearedAt: null, wokenRole: null, wokenAt: null, toldValue: null, toldBeforeAt: null, toldBeforeValue: null, decision: null, backByPassed: null, lastDay: null, ...o });
  const again = (o: Partial<Flag> = {}) => flag({ lastDay: { now: 8 * M, count: 4 }, toldBeforeAt: "2026-11-27T00:00:00Z", toldBeforeValue: 7 * M, wokenAt: "2026-11-28T00:00:00Z", ...o });
  const memory = (onlyScheduled: boolean) => flag({ measure: "memory", now: 3.5, than: 4, memory: { runs: 5, unread: 0, limitGiB: 4, peakGiB: 3.5, at: "AFK-1/x", ...(onlyScheduled ? { onlyScheduled: true as const } : {}) } });
  const place = (now: number, than: number) => flag({ measure: "place", repo: "", check: "", now, than });
  const told = (o: Partial<LandingTell>) => String(landingSpeedTask({ product: { id: "p", name: "Shop" }, flags: [], queues: [], place: null, platform: false, files: [], places: [], starts: [], decide: null, ...o }));

  it("opens on what is new, then memory, then what is told again, each joined to the one before", () => {
    has(told({ flags: [flag({})] }), ["The landing-speed reading finds Shop's landings slower over the last 7 days"]);
    has(told({ flags: [memory(false)] }), ["The landing-speed reading finds a check of Shop's near its memory limit:", "A run past its limit is killed, and a check killed twice in one landing fails it:"]);
    has(told({ flags: [flag({}), memory(true), memory(true)] }), ["And the reading finds checks of Shop's near their memory limits:", "A run past its limit is killed:"]);
    has(told({ flags: [again()] }), ["The landing-speed reading repeats a finding on Shop's landings: you were told of this measure before", "so it hasn't eased since."]);
    has(told({ flags: [memory(false), again(), again({ measure: "landing", check: "" })] }), ["And told again: you were told of these measures before", "so none has eased since."]);
  });

  it("adds the queue, files, starts, places and decision only where something is told", () => {
    const parts = { queues: [{ repo: "app", ms: 4 * M }], places: [{ place: "cell", landings: 9, msPerLanding: 12 * M, dominant: null }], decide: { section: null } };
    has(told({ flags: [flag({})], ...parts }), ["The lander's queue, shown and never judged: 4.0 min at the median in app.", "Where its checks' minutes went in the last 7 days"]);
    expect(told({ flags: [], ...parts })).not.toContain("The lander's queue");
  });

  it("says the place slowed with Shop's own count, or that its checks counted for nothing", () => {
    has(told({ place: "told", flags: [place(2, 3)] }), ["Of Shop's own, 2 of its 3 judged checks rose.", "File one todo on afk's list for that"]);
    has(told({ place: "told", flags: [place(1, 1)] }), ["Of Shop's own, 1 of its 1 judged check rose."]);
    has(told({ place: "told", flags: [place(0, 0)] }), ["None of Shop's own checks was judged against the 7 days before, so it counted for nothing here."]);
    expect(told({ place: null, flags: [place(2, 3)] })).not.toContain("Of Shop's own");
  });

  it("sends each cause to read_landing_speed, the platform's tables too, and where the place slowed elsewhere says the fix is afk's", () => {
    has(told({ flags: [flag({})] }), ["Find each cause by calling read_landing_speed for each repo's and check's figures over the windows you choose, then reading the repo's commits over the last 14 days and its .afk/checks.yaml, and file the causes"]);
    has(told({ flags: [flag({})], platform: true }), [".afk/checks.yaml, and the landings and check runs tables with query_history only for a run's output or one landing's detail, and file"]);
    has(told({ flags: [flag({})], place: "elsewhere" }), ["The lander's place slowed in the last 7 days, so afk is told and the fix is afk's"]);
    has(told({ flags: [again()] }), ["For a measure told again, start from what you did when it was last told"]);
    expect(told({ flags: [flag({})] })).not.toContain("For a measure told again");
  });

  it("always ends on Worth a look, the roll-up rule after it", () => {
    has(told({}), ["Overview's Worth a look shows the row until each measure is back within."]);
  });
});

describe("verifyTask's lines", () => {
  type V = Parameters<typeof verifyTask>[1];
  type Earlier = Parameters<typeof verifyTask>[2];
  const v = (o: Partial<V> = {}): V => ({ round: 2, repoName: "afk", branch: "x", headSha: "abc123", proof: "ran it", disputes: [], rulings: [], ...o });
  const passed = { round: 1, state: "passed", headSha: "a".repeat(40), findings: [], note: null } as Earlier[number];
  const sent = { round: 1, state: "sent_back", headSha: "b".repeat(40), findings: [], note: null } as Earlier[number];

  it("names the session only where its name is given", () => {
    has(String(verifyTask("AFK-34", v(), [], { name: "afk/verify/AFK-34" })), ["You are AFK-34's Verify (`afk/verify/AFK-34`).\nUse the afk:verify skill"]);
    expect(String(verifyTask("AFK-34", v(), []))).not.toContain("You are AFK-34's Verify");
  });

  it("says each earlier round, passed or sent back, and how to fetch its head", () => {
    has(String(verifyTask("AFK-34", v(), [passed, sent])), [`- Round 1 passed an earlier change, at ${"a".repeat(40)}; the branch has changed since.`, `- Round 1, at ${"b".repeat(40)}, sent it back with these findings`, "- No ref names an earlier round's head once a later push replaced it"]);
    expect(String(verifyTask("AFK-34", v(), []))).not.toContain("No ref names an earlier round's head");
  });

  it("says the disputes and rulings, and query_history only where the seat is served it", () => {
    const both = v({ disputes: [{ finding: "F1", why: "no" }], rulings: [{ finding: "F2", ruling: "keep", by: "AFK-1" }] as V["rulings"] });
    has(String(verifyTask("AFK-34", both, [], { history: true })), ['- The Do disputes these findings of the last round, in its words: [{"finding":"F1","why":"no"}].', "the session and event that recorded it, which query_history shows."]);
    has(String(verifyTask("AFK-34", both, [])), ["the session and event that recorded it.\nRecord your verdict"]);
    expect(String(verifyTask("AFK-34", v(), []))).not.toContain("The Do disputes");
  });

  it("gives the Test shape line after the shape gate's and the journeys' lines, and none where there is none (AFK-11532)", () => {
    const findings = { tests: "t", dependencies: "d", longFiles: "l", shapeGate: "- The shape gate line.", journeys: "- The journeys line.", testShape: "- The Test shape line." };
    has(String(verifyTask("AFK-34", v(), [], { findings })), ["- The shape gate line.\n- The journeys line.\n- The Test shape line.\n"]);
    expect(String(verifyTask("AFK-34", v(), [], { findings: { ...findings, testShape: undefined } }))).not.toContain("Test shape line");
  });
});

describe("planVerifyTask's lines", () => {
  type P = Parameters<typeof planVerifyTask>[1];
  const exploration = { ref: "AFK-7", sessionId: "sess-7", title: "The draft" };
  const p = (o: Partial<P> = {}): P => ({ round: 1, docId: "doc-1", designId: null, contentKey: "doc-1@1", context: "", rulings: [], ...o });

  it("names a document draft or a design draft", () => {
    has(String(planVerifyTask(exploration, p(), [])), ['- The draft: "The draft", document doc-1. read_doc it', "on its session for the conversation the draft came from, the one session a plan Verify on this product reads, while its round runs."]);
    has(String(planVerifyTask(exploration, p({ docId: null, designId: "des", contentKey: "design:des@2" }), [], { history: "query_history" })), ['- The draft: the design "The draft", design:des@2. read_design it at that version.', "the draft came from; query_history on its session shows the same conversation as rows."]);
  });

  it("adds the context, the architecture, the journeys, earlier rounds and rulings where each is given", () => {
    const words = String(planVerifyTask(exploration, p({ context: "know this", rulings: [{ finding: "F1" }] as P["rulings"] }), [{ round: 1, state: "passed", findings: [] }, { round: 2, state: "sent_back", findings: [] }] as Parameters<typeof planVerifyTask>[2], { architecture: "arch-1", history: "read_session", journeys: [{ ref: "AFK-5", title: "J", steps: null }] }));
    has(words, ['- What the exploration asks you to know, in its words: "know this"', "(document arch-1)", '[{"ref":"AFK-5","title":"J","steps":null}]', "- Round 1 passed an earlier version", "- Round 2 sent it back", "- The user's rulings on findings", "your only way into history on this hub, on any session."]);
  });
});
