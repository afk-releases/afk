import type { PersonState } from "./domain/person-state";
import { describe, expect, it } from "vitest";
import type { TodoWait } from "./domain/todos";
import { columnFor } from "./activity";
import { LINE3_CHARS, queuedCardLine, queuedLead } from "./answers-queued";
import { occurrenceWaitWords } from "./awaits";
import type { Occurrence } from "./domain/todos";
import { waitHoldRefusal } from "./rest";
import { restRevivalMessage } from "./wakes";
import { TODO_WAIT_KINDS, WAIT_KINDS, flowColumn, isKnownWaitKind, waitLabel, waitLine, type TodoWaitKind } from "./wait-kinds";

/**
 * One record per wait kind (AFK-2017). tsc already refuses a kind the record
 * leaves out; this holds the list the suite reads to the record, and pins
 * every surface's words for each kind, which moved here from five switches
 * unchanged.
 */

const C = "0123456789abcdef0123456789abcdef01234567";

const WAITS: { [K in TodoWaitKind]: Extract<TodoWait, { kind: K }> } = {
  todo: { kind: "todo", todoId: "t1", ref: "SHOP-12" },
  session: { kind: "session", name: "afk/role/AFK-9" },
  health: { kind: "health", url: "https://stg.example.com/health", commit: C },
  sitting: { kind: "sitting" },
  card: { kind: "card" },
  role: { kind: "role", role: "ops manager" },
  origin: { kind: "origin", sessionId: "s1", name: "AFK-40" },
  guardrail: { kind: "guardrail", holdId: "h1" },
  verdicts: { kind: "verdicts", repo: "afk", through: C, roles: ["tech_lead", "security_lead"] },
  verify: { kind: "verify", verificationId: "v1", repo: "afk", branch: "b", round: 2, outcome: "passed" },
  landing: { kind: "landing", landingId: "l1", repo: "afk", branch: "b", outcome: "failed" },
  accepted: { kind: "accepted", repo: "afk", branch: "b", head: "0123456789abcdef", outcome: "accepted" },
  room: { kind: "room", cellId: "cell-1", holder: "session:s1", since: "2026-11-16T15:00:00.000Z", need: 5 },
  copy: { kind: "copy", group: "afk-tw-afk-1-kind", name: "kind", state: "queued", place: 2, outcome: "ready" },
  delivery: { kind: "delivery", target: "hub", repo: "afk", commit: C, by: "AFK-1384" },
  install: { kind: "install", commit: C },
  colima_restart: { kind: "colima_restart", after: "2026-10-23T20:00:00.000Z" },
  check: { kind: "check", check: { kind: "key_vault_secret", vault: "kv-shop", secret: "stripe-key" } },
  written: { kind: "written", condition: "Google raises the project's quota", recheckOn: "2026-11-02" },
  occurrence: { kind: "occurrence", occurrence: { on: "judgement", target: "hub", state: "refused", words: "rollback" }, after: "2026-11-29T10:00:00.000Z", recheckOn: "2026-12-06" },
  needs: { kind: "needs" },
};

/** Each kind's words as the five switches said them before AFK-2017. */
const SAID: { [K in TodoWaitKind]: { label: string; lead: string; column: string; heldColumn?: string; heldOn: string | null; met: string } } = {
  todo: { label: "SHOP-12 closing", lead: "SHOP-12 closed", column: "blocked", heldColumn: "needs_you", heldOn: "SHOP-12", met: "SHOP-12 has closed" },
  session: { label: "a message from afk/role/AFK-9", lead: "afk/role/AFK-9 has written", column: "blocked", heldColumn: "needs_you", heldOn: "word from afk/role/AFK-9", met: '"afk/role/AFK-9" has sent its message' },
  health: { label: "stg.example.com at 0123456", lead: "0123456 is live", column: "proving", heldOn: "https://stg.example.com/health reaching 0123456", met: '"https://stg.example.com/health" reports 0123456 or a commit descended from it' },
  sitting: { label: "the sitting's answers", lead: "Answers saved", column: "needs_you", heldOn: "the user's answer", met: "the user has answered at the sitting" },
  card: { label: "your answer in the Inbox", lead: "Answers saved", column: "needs_you", heldOn: "the user's answer", met: "the user has answered your card" },
  role: { label: "the ops manager's answers", lead: "the ops manager has answered", column: "blocked", heldOn: "the ops manager's answer", met: "the ops manager has answered what was held for it" },
  origin: { label: "AFK-40's answer", lead: "AFK-40 has answered", column: "blocked", heldOn: "AFK-40's answer", met: "AFK-40 has answered what was held for it" },
  // AFK-2863: a held change waits on the Security lead's verdict, and a widening on the user's answer to its amendment.
  guardrail: { label: "the Security lead's verdict on the held change", lead: "the Security lead's verdict is in", column: "blocked", heldOn: "the Security lead's verdict", met: "the Security lead has given its verdict on your held change" },
  verdicts: {
    label: "Tech lead's and Security lead's verdicts on afk up to 0123456",
    lead: "0123456 passed review",
    column: "blocked",
    heldOn: "Tech lead's and Security lead's verdicts on afk up to 0123456",
    met: "not as you hoped: per-commit review retired (AFK-1751)",
  },
  verify: { label: WAIT_KINDS.verify.label(WAITS.verify), lead: "the Verify passed", column: "verifying", heldOn: null, met: "your Verify's round 2 on afk has ended" },
  // AFK-2290: a Do asleep while it lands, as on its Verify.
  landing: { label: "the landing on afk", lead: "the landing failed", column: "landing", heldOn: null, met: "your landing on afk has ended" },
  // AFK-5505: a Do parked on the Accepts its todo's journeys and still owe before landing.
  accepted: { label: "your Accept of the journeys and still on afk", lead: "the journeys and still are accepted", column: "needs_you", heldOn: null, met: "every journey and still your todo names is accepted for afk, so land can go ahead" },
  room: { label: "room in the cell for a copy", lead: "the cell has room for the copy", column: "blocked", heldOn: null, met: "your turn for room in your cell has come: call pinned_copy or own_environment again now, as you did before, and it is let in at the place you held, which is kept for you for 30 minutes" },
  // AFK-10914: a Do parked on its own sandbox copy, read with its place in the queue.
  copy: { label: "a kind copy, 2nd in the sandbox's queue", lead: "the sandbox copy is ready", column: "blocked", heldOn: null, met: "your kind copy in the sandbox is ready: call pinned_copy again as you did before to read its kubeconfig and sign-in" },
  delivery: { label: "hub carrying afk 0123456, which AFK-1384 delivers", lead: "hub carries afk 0123456", column: "blocked", heldColumn: "needs_you", heldOn: "hub carrying afk 0123456, which AFK-1384 delivers", met: 'the newest finished delivery to "hub" carries afk 0123456 or a commit descended from it' },
  // What a Backlog todo can wait on, for a parked Do (AFK-2247): the user's press in Needs you, the rest Blocked.
  install: { label: "an install carrying 0123456", lead: "0123456 is installed", column: "needs_you", heldOn: "an install carrying 0123456", met: "afk runs an install carrying 0123456" },
  colima_restart: { label: "Colima's VM restarting", lead: "Colima is gone", column: "blocked", heldOn: "Colima's VM restarting", met: "not as you hoped: Colima is gone (AFK-2282), so nothing boots it any more and nothing would lift this wait. Carry on without it, or wait on what you need now" },
  check: { label: "the secret stripe-key in Key Vault kv-shop", lead: "the check has passed", column: "blocked", heldOn: "the secret stripe-key in Key Vault kv-shop", met: "the platform's check of what you waited on has passed" },
  written: { label: "Google raises the project's quota", lead: "the condition is met", column: "blocked", heldOn: "Google raises the project's quota", met: 'what you wrote you were waiting on, "Google raises the project\'s quota", is met' },
  occurrence: {
    label: 'a delivery to hub refused, saying "rollback", after 2026-11-29 10:00 UTC',
    lead: "a delivery to hub was refused",
    column: "blocked",
    heldOn: 'a delivery to hub refused, saying "rollback", after 2026-11-29 10:00 UTC',
    met: 'afk has recorded what you waited on, a delivery to hub refused, saying "rollback", after 2026-11-29 10:00 UTC',
  },
  // AFK-1921.
  needs: { label: "the todos it needs closing", lead: "What it needs has closed", column: "blocked", heldColumn: "needs_you", heldOn: "the todos it needs", met: "every todo it needs has closed as done" },
};

const HELD = [{ ref: "AFK-1", title: "next" }];

function parkedOn(waitOn: TodoWait) {
  return { state: "open", restAt: null, restFor: null, waitOn, waitMetAt: null } as unknown as Parameters<typeof columnFor>[0];
}

describe("WAIT_KINDS", () => {
  it("has exactly the kinds TODO_WAIT_KINDS lists", () => {
    expect(Object.keys(WAIT_KINDS).sort()).toEqual([...TODO_WAIT_KINDS].sort());
    expect(Object.keys(WAITS).sort()).toEqual([...TODO_WAIT_KINDS].sort());
  });

  for (const kind of TODO_WAIT_KINDS) {
    it(`says a ${kind} wait as it always has, on every surface`, () => {
      const wait = WAITS[kind] as TodoWait;
      const said = SAID[kind];
      expect(waitLabel(wait)).toBe(said.label);
      expect(queuedLead({ restAt: null, waitOn: wait }, false)).toBe(said.lead);
      expect(columnFor(parkedOn(wait), null)).toBe(said.column);
      expect(columnFor(parkedOn(wait), null, { behind: { act: "ask", ref: "AFK-1", productId: "p", direct: true }, fixes: [] })).toBe(said.heldColumn ?? said.column);
      const refusal = waitHoldRefusal(kind === "todo" ? { kind: "todo", ref: "SHOP-12", surfacesOn: null } : (wait as never), HELD, false);
      if (said.heldOn === null) expect(refusal).toBeNull();
      else expect(refusal).toContain(`so a wait on ${said.heldOn} holds it too.`);
      expect(waitHoldRefusal(kind === "todo" ? { kind: "todo", ref: "SHOP-12", surfacesOn: null } : (wait as never), HELD, true)).toBeNull();
      // A verify wait with its verdict's own words says those instead.
      const revival = restRevivalMessage({ ref: "AFK-2", restAt: null, restWhy: "why", waitOn: kind === "verify" ? { ...WAITS.verify, outcome: undefined } : wait });
      expect(revival).toContain(`has happened — ${said.met}`);
    });
  }

  it("says what each hold family says", () => {
    expect(waitHoldRefusal({ kind: "todo", ref: "SHOP-12", surfacesOn: "2026-11-01" }, HELD, false)).toContain(
      "SHOP-12 is scheduled for 2026-11-01, so the wait is that long at least. If what it needs has landed, move what is left into a todo of its own that needs SHOP-12",
    );
    expect(waitHoldRefusal(WAITS.session, HELD, false)).toContain("this wait is to prove it");
    expect(waitHoldRefusal(WAITS.card, HELD, false)).toContain("send it as a `draft` on its loose_end card");
  });

  it("marks only verdicts and Colima's restart retired, and the answer kinds as never put to the filer", () => {
    expect(TODO_WAIT_KINDS.filter((k) => WAIT_KINDS[k].retired)).toEqual(["verdicts", "colima_restart"]);
    expect(TODO_WAIT_KINDS.filter((k) => !WAIT_KINDS[k].surfacesToFiler).sort()).toEqual(["accepted", "card", "copy", "guardrail", "origin", "role", "room", "sitting"]);
  });

  it("names a credential check on a card by its name and scope (AFK-2247)", () => {
    const wait: TodoWait = { kind: "check", check: { kind: "credential", scope: "client", name: "GOOGLE_KEY" } };
    expect(waitLabel(wait)).toBe("GOOGLE_KEY on the client's Credentials card");
  });

  it("leads a failed verdicts wait with the failure, and a sent-back Verify with its send-back", () => {
    expect(queuedLead({ restAt: null, waitOn: { ...WAITS.verdicts, failed: "x" } }, false)).toBe("a commit up to 0123456 failed review");
    expect(queuedLead({ restAt: null, waitOn: { ...WAITS.verify, outcome: "sent_back" } }, false)).toBe("the Verify sent it back");
    expect(queuedLead({ restAt: null, waitOn: { ...WAITS.verify, outcome: undefined } }, false)).toBe("the Verify ended");
  });

  it("puts a landing in Landing while it is in flight, and leads with how it ended (AFK-2290)", () => {
    const queued: TodoWait = { kind: "landing", landingId: "l1", repo: "afk", branch: "b" };
    expect(columnFor(parkedOn(queued), null)).toBe("landing");
    // A wait met at integration's restart before AFK-10549 reads as landed.
    expect(queuedLead({ restAt: null, waitOn: { ...queued, landed: "9d41c7b0", outcome: "restarted" as never } }, false)).toBe("landed afk 9d41c7b");
    expect(queuedLead({ restAt: null, waitOn: { ...queued, landed: "9d41c7b0", outcome: "landed" } }, false)).toBe("landed afk 9d41c7b");
    expect(queuedLead({ restAt: null, waitOn: { ...queued, outcome: "conflict" } }, false)).toBe("the landing met a conflict");
    const said = "your landing on afk failed, and nothing landed.";
    expect(restRevivalMessage({ ref: "AFK-2", restAt: null, restWhy: "why", waitOn: { ...queued, outcome: "failed", said } })).toContain(`has happened — ${said}`);
  });

  it("puts a delivery wait on the todo's own landed commit in Proving, and one on another's in Blocked (AFK-2356)", () => {
    const own: TodoWait = { kind: "delivery", target: "hub", repo: "afk", commit: C, own: true };
    const theirs: TodoWait = { kind: "delivery", target: "hub", repo: "afk", commit: C, by: "AFK-1384" };
    expect(columnFor(parkedOn(own), null)).toBe("proving");
    expect(columnFor(parkedOn(theirs), null)).toBe("blocked");
    // Backlog's Starts cell and the Roadmap read the same column (AFK-2292).
    expect(flowColumn({ waitOn: own, waitMetAt: null, restAt: null, restFor: null })).toBe("proving");
    expect(flowColumn({ waitOn: theirs, waitMetAt: null, restAt: null, restFor: null })).toBeNull();
    // A person's act still comes first.
    const person = { behind: { act: "install" as const, ref: "AFK-7", productId: "p", direct: false }, fixes: [] };
    expect(columnFor(parkedOn(own), null, person)).toBe("needs_you");
    // Behind a held target's fixes, which are work, it is the card's own proof still, and its line names them.
    const fixes = { behind: null, fixes: [{ ref: "AFK-8", productId: "p" }] };
    expect(columnFor(parkedOn(own), null, fixes)).toBe("proving");
    expect(waitLine(own, fixes)).toBe("hub carrying afk 0123456 · held by the fixes AFK-8");
  });

  // AFK-13961: a chain ending at a stored question or a sitting names whose answer, as the card's reader reads it.
  it("names whose answer a chain ends behind, and keeps your where no reader is given", () => {
    const wait: TodoWait = { kind: "todo", todoId: "t-5", ref: "AFK-5" };
    const behind = (act: "card" | "sitting") => ({ behind: { act, ref: "AFK-6", productId: "p", direct: false, whom: null }, fixes: [] });
    expect([
      waitLine(wait, behind("card"), undefined, "your"),
      waitLine(wait, behind("sitting"), undefined, "Bo Lind's"),
      waitLine(wait, behind("card"), undefined, "an"),
      waitLine(wait, behind("card")),
    ]).toEqual([
      "AFK-5 closing · behind your answer on AFK-6",
      "AFK-5 closing · behind Bo Lind's answer on AFK-6",
      "AFK-5 closing · behind an answer on AFK-6",
      "AFK-5 closing · behind your answer on AFK-6",
    ]);
  });

  // AFK-14300: a chain ending at an Ask says where its person stands on it, once one is set, and nothing for Not started or a hidden end.
  it("says where the person on the Ask a chain ends at stands", () => {
    const wait: TodoWait = { kind: "todo", todoId: "t-5", ref: "AFK-5" };
    const at = new Date().toISOString();
    const by = { id: "jo", name: "Jo Bell" };
    const ask = (person?: PersonState, hidden = false) => ({ behind: { act: "ask" as const, ref: "AFK-6", productId: "p", direct: false, askId: "a6", ...(person ? { person } : {}), ...(hidden ? { hidden: true as const } : {}) }, fixes: [] });
    expect([
      waitLine(wait, ask({ state: "on_it", at, by, block: null, told: null, writing: null })),
      waitLine(wait, ask({ state: "blocked", at, by, block: { on: "person", person: { id: "ana", name: "Ana Ruiz" }, why: "x" }, told: null, writing: null })),
      waitLine(wait, ask()),
      waitLine(wait, ask({ state: "not_started", at, by, block: null, told: null, writing: null })),
    ]).toEqual([
      "AFK-5 closing · behind the ask AFK-6 · Jo Bell · on it since today",
      "AFK-5 closing · behind the ask AFK-6 · Jo Bell · blocked on Ana Ruiz since today",
      "AFK-5 closing · behind the ask AFK-6",
      "AFK-5 closing · behind the ask AFK-6",
    ]);
    expect(waitLine(wait, ask({ state: "on_it", at, by, block: null, told: null, writing: null }, true))).not.toContain("Jo Bell");
  });

  it("keeps an Accept every steerer's own whoever reads it, and names nobody only where asked to", () => {
    const accepted = { kind: "accepted", repo: "afk", branch: "b" } as TodoWait;
    expect(waitLabel(accepted, "Bo Lind's")).toBe("your Accept of the journeys and still on afk");
    expect(waitLabel(accepted, "an")).toBe("an Accept of the journeys and still on afk");
  });

  it("names a click op behind a card as one (AFK-10219)", () => {
    const wait: TodoWait = { kind: "todo", todoId: "t-5", ref: "AFK-5" };
    expect(waitLine(wait, { behind: { act: "click_op", ref: "AFK-5", productId: "p", direct: true }, fixes: [] })).toBe("the click op on AFK-5 closing");
    expect(waitLine(wait, { behind: { act: "click_op", ref: "AFK-6", productId: "p", direct: false }, fixes: [] })).toMatch(/ · behind the click op on AFK-6$/);
    expect(columnFor(parkedOn(wait), null, { behind: { act: "click_op", ref: "AFK-5", productId: "p", direct: true }, fixes: [] })).toBe("needs_you");
  });

  it("puts a held change waiting on the Security standard's first draft in Needs you, naming the draft, not a verdict (AFK-5356)", () => {
    const draft: TodoWait = { kind: "guardrail", holdId: "h1", draft: { ref: "AFK-113", title: "Fixture's Security standard" } };
    expect(columnFor(parkedOn(draft), null)).toBe("needs_you");
    expect(waitLabel(draft)).toBe("a person accepting the Security standard's first draft AFK-113: Fixture's Security standard");
    expect(WAIT_KINDS.guardrail.heldOn(draft as never)).toBe("a person accepting AFK-113");
    expect(waitLabel(draft)).not.toMatch(/verdict/);
    expect(columnFor(parkedOn({ kind: "guardrail", holdId: "h1" }), null)).toBe("blocked");
  });

  it("reads a kind a later release wrote as before AFK-2017, rather than throwing (Verification standard 2.3)", () => {
    const later = { kind: "harbour", commit: C } as unknown as TodoWait;
    expect(waitLabel(later)).toBe("a wait this release can't read");
    expect(queuedLead({ restAt: null, waitOn: later }, false)).toBe("The wait is over");
    expect(columnFor(parkedOn(later), null)).toBe("blocked");
    expect(restRevivalMessage({ ref: "AFK-2", restAt: null, restWhy: "why", waitOn: later })).toContain("has happened — a wait this release of afk can't name —");
    expect(isKnownWaitKind("harbour")).toBe(false);
    expect(isKnownWaitKind("toString")).toBe(false);
  });
});

// AFK-11832. A met occurrence wait's lead names what afk recorded, for each
// of the five occurrences and for the cut wait a reader outside its product
// gets, and fits a queued card's Line 3 beside "resumes when a slot is free".
describe("an occurrence wait's lead (AFK-11832)", () => {
  const AFTER = "2026-11-29T10:00:00.000Z";
  const lead = (occurrence: Occurrence) => queuedLead({ restAt: null, waitOn: { kind: "occurrence", occurrence, after: AFTER } }, false);
  const fits = (said: string) => queuedCardLine("x", said).length - " — x".length <= LINE3_CHARS;

  const CASES: [string, Occurrence, string][] = [
    ["serves, whole", { on: "serves", target: "hub", repo: "afk", commit: C }, "hub served afk 0123456"],
    ["serves, past a long target and repo", { on: "serves", target: "stg-hub-bundle", repo: "afk-deploy", commit: C }, "stg-hub-bundle served the commit"],
    ["serves, past a longer target still", { on: "serves", target: "dev-squad-integration-pages-prd", repo: "afk-deploy", commit: C }, "a target served the commit"],
    ["alert from Grafana", { on: "alert", source: "grafana" }, "a Grafana alert went bad"],
    ["alert from UptimeRobot", { on: "alert", source: "uptimerobot", label: "shop" }, "an UptimeRobot alert went bad"],
    ["alert from Healthchecks.io", { on: "alert", source: "healthchecks" }, "a Healthchecks.io alert went bad"],
    ["alert from afk's own", { on: "alert", source: "vm_disk" }, "an afk alert went bad"],
    ["judgement refused", { on: "judgement", target: "hub", state: "refused", words: "rollback" }, "a delivery to hub was refused"],
    ["judgement declined", { on: "judgement", target: "hub", state: "declined" }, "a delivery to hub was declined"],
    ["judgement interrupted, past a long target", { on: "judgement", target: "stg-hub-bundle", state: "interrupted" }, "a delivery was interrupted"],
    ["judgement failed", { on: "judgement", target: "hub", state: "failed" }, "a delivery to hub failed"],
    ["judgement delivered", { on: "judgement", target: "stg-hub", state: "delivered" }, "a delivery to stg-hub succeeded"],
    ["route, by method", { on: "route", route: "/api/version", method: "GET" }, "GET /api/version was read"],
    ["route, past a long route", { on: "route", route: "/api/products/[id]/deliveries/[deliveryId]" }, "the route was read"],
    ["export", { on: "export" }, "an Admin exported the record"],
  ];
  for (const [name, occurrence, said] of CASES) {
    it(`says ${name} as "${said}", within Line 3`, () => {
      expect(lead(occurrence)).toBe(said);
      expect(fits(said)).toBe(true);
    });
  }

  // Each as `hiddenOccurrence` in `ref-sight.ts` cuts it: its kind, with nothing it names of the product (a route's from AFK-11768).
  const CUT: [Occurrence, string][] = [
    [{ on: "serves", target: "", repo: "", commit: "" }, "a target served the commit"],
    [{ on: "alert", source: "" }, "a watched alert went bad"],
    [{ on: "judgement", target: "", state: "failed" }, "a delivery failed"],
    [{ on: "route", route: "" }, "the route was read"],
    [{ on: "export" }, "an Admin exported the record"],
  ];
  for (const [occurrence, said] of CUT) {
    it(`says a cut ${occurrence.on} wait as "${said}", naming nothing of its product`, () => {
      expect(lead(occurrence)).toBe(said);
    });
  }

  it("names an alert's source by its product on the wait's own line, never by the kind afk stores", () => {
    expect(occurrenceWaitWords({ occurrence: { on: "alert", source: "uptimerobot" }, after: AFTER })).toBe("An UptimeRobot alert going bad, after 2026-11-29 10:00 UTC");
    expect(occurrenceWaitWords({ occurrence: { on: "alert", source: "vm_disk", label: "cell" }, after: AFTER })).toBe("An afk alert from cell going bad, after 2026-11-29 10:00 UTC");
    expect(occurrenceWaitWords({ occurrence: { on: "alert", source: "" }, after: AFTER })).toBe("A watched alert going bad, after 2026-11-29 10:00 UTC");
  });
});
