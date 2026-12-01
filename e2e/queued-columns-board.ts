/**
 * The board AFK-4932's still draws (`queued-columns.still.spec.ts`), apart so
 * a person proving it on a copy of a branch can hand the same cards to the
 * copy's Activity: one card for each row of the todo's Decided table, its
 * wait met, placed by `columnFor` as afk's own route places it, after one
 * working card in each flow column, and Blocked's two real waits. The todos
 * are a neutral fixture's.
 */
import { columnFor } from "../src/lib/standing";
import type { Todo } from "../src/lib/domain/todos";

const at = (m: number) => new Date(Date.now() + m * 60_000).toISOString();
export const product = { id: "e2e0product01", name: "Shop" };

export function todo(n: number, title: string, over: Partial<Todo>): Todo {
  return {
    id: `e2e0todo${String(n).padStart(4, "0")}`,
    ref: `JRN-${n}`,
    productId: product.id,
    title,
    body: "",
    state: "open",
    outcome: null,
    creator: "human",
    creatorSessionId: null,
    filerPart: null,
    kind: "feature",
    size: null,
    landsCode: null,
    kindAt: null,
    kindReason: null,
    kindModel: null,
    createdAt: at(-600),
    updatedAt: at(-600),
    rankedAt: at(-600),
    closedAt: null,
    onActivityAt: at(-300),
    restAt: null,
    restWhy: null,
    restFor: null,
    waitOn: null,
    waitMetAt: null,
    parkSurfacedAt: null,
    surfacesOn: null,
    awaits: null,
    awaitSetAt: null,
    awaitRecheckOn: null,
    awaitLiftedAt: null,
    awaitLifted: null,
    icedAt: null,
    stoppedAt: null,
    stoppedBy: null,
    upkeepPosition: null,
    incident: null,
    incidentAt: null,
    milestoneAt: null,
    epicId: null,
    acceptance: null,
    hold: null,
    holdAction: null,
    holdCheck: null,
    issue: null,
    askWorking: null,
    askSteps: null,
    askDue: null,
    handedBackAt: null,
    handedBackBy: null,
    sentBackAt: null,
    sentBackStep: null,
    sentBackBy: null,
    sentBackReason: null,
    askRaisedAt: null,
    askTicks: null,
    askTicksRewrite: null,
    clickOp: null,
    readinessCheckedAt: null,
    readinessAskedAt: null,
    readinessWokenAt: null,
    startFailedAt: null,
    startFailedWhy: null,
    startFailures: 0,
    filer: null,
    owner: null,
    accountId: null,
    ...over,
  };
}

export function card(t: Todo, over: Record<string, unknown>) {
  return {
    kind: "todo",
    todo: t,
    product,
    column: "building",
    state: "parked",
    session: null,
    enteredAt: t.onActivityAt,
    quietSince: null,
    unpushed: null,
    classifying: false,
    attachments: [],
    filedBy: null,
    epic: null,
    needs: { needs: [], neededBy: [] },
    placing: { row: null, queued: false, stopped: false, marks: [], blockedBy: [], stalled: false },
    queued: null,
    chain: null,
    verify: null,
    landing: null,
    retryComing: false,
    ...over,
  };
}

const REASON = "every Do slot is taken";
const verify = { kind: "verify" as const, verificationId: "e2e0verify01", repo: "app", branch: "basket", round: 1 };
const landing = { kind: "landing" as const, landingId: "e2e0landing01", repo: "app", branch: "basket" };

// Working cards, one in each flow column: a Do at work, a Verify reading, a landing running, a proving rest.
export const working = [
  card(todo(1, "A shop's basket keeps its items across sign-in", {}), {
    column: "building",
    state: "working",
    session: { id: "e2e0session01", status: "running", mode: "do", rest: null, asks: 0 },
  }),
  card(todo(2, "Receipts name the till that took the payment", { waitOn: verify }), {
    column: "verifying",
    state: "working",
    verify: { round: 1, state: "running", sessionId: "e2e0verifys01", live: true, startedAt: at(-4), endedAt: null, findings: 0, sessions: 1 },
  }),
  card(todo(3, "A refund shows on the order's page", { waitOn: { ...landing, branch: "refunds" } }), {
    column: "landing",
    landing: { id: "e2e0landing03", repo: "app", state: "running", ahead: 0, train: 0, startsInMs: null, doing: "checking: suite", doingSince: at(-3), landed: null, restart: null },
  }),
  card(todo(4, "Search ranks in-stock items first", { restAt: at(120), restWhy: "a day of search readings", restFor: "proving" }), { column: "proving" }),
];

// One queued card for each row of the Decided table, its wait met (the rows in Building first, as the table reads).
const met = (n: number, title: string, lead: string, over: Partial<Todo>) => {
  const t = todo(n, title, { waitMetAt: at(-60 + n), ...over });
  return card(t, { column: columnFor(t as never, null, null, false, true), queued: { lead, reason: REASON } });
};
export const queued = [
  met(10, "Gift cards show their balance at checkout", "the Verify passed", { waitOn: { ...verify, outcome: "passed" } }),
  met(11, "A held landing waits on the Security lead", "the landing is held for the Security lead's verdict", { waitOn: { ...landing, outcome: "held" } }),
  met(12, "Order emails carry the delivery slot", "the Verify sent it back", { waitOn: { ...verify, outcome: "sent_back" } }),
  met(13, "Basket totals round to the penny", "the landing failed", { waitOn: { ...landing, outcome: "failed" } }),
  met(14, "Stock counts refresh every minute", "JRN-90 closed", { waitOn: { kind: "todo", todoId: "e2e0todo0090", ref: "JRN-90" } }),
  met(15, "Coupons expire at midnight in the shop's zone", "the Verify ended", { waitOn: { ...verify, outcome: "lapsed" } }),
  met(16, "Saved addresses sort by last used", "landed app 9d41c7b", { waitOn: { ...landing, outcome: "landed", landed: "9d41c7b0" } }),
  met(17, "The menu loads before the images", "shop.example.com at 3e43ff2 is live", { waitOn: { kind: "health", url: "https://shop.example.com/health", commit: "3e43ff2" } }),
  {
    ...card(todo(18, "Checkout's soak after landing", { restAt: at(-5), restWhy: "a week of checkout readings", restFor: "proving" }), { column: "proving" }),
    column: columnFor(todo(18, "", { restAt: at(-5), restFor: "proving" }) as never, null, null, false, true),
    queued: { lead: "Its rest is over", reason: REASON },
  },
];

// Blocked keeps its real waits: a Do parked on an open need, and a rest for the outside world before any landing.
const blocked = [
  card(todo(20, "Wishlists share by link", { waitOn: { kind: "needs" } }), { column: "blocked" }),
  card(todo(21, "Payment provider's sandbox comes back", { restAt: at(90), restWhy: "the provider's sandbox is down", restFor: "blocked" }), { column: "blocked" }),
];
// A rest for `blocked` after the todo's own landing is stored as `proving` (rest_until, AFK-4932).
const afterLanding = card(todo(22, "Delivery slots soak after landing", { restAt: at(240), restWhy: "a week of slot readings", restFor: "proving" }), { column: "proving" });

export const cards = [...blocked, ...working, afterLanding, ...queued];

