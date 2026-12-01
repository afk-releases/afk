/**
 * The board AFK-5129's still draws (`landing-order.still.spec.ts`): Activity's
 * Landing column with two landings running on a repo that runs two at once
 * (`depth: 2`), five queued across two repos, one of them an incident's, and
 * a Do queued to resume once its Verify passed. Each parked card went quiet at
 * a time unlike its place, as a Do that woke and parked again does, and the
 * cards are put in the order afk's own route puts them (`inLineOrder`). The
 * todos are a neutral fixture's.
 */
import { inLineOrder } from "../src/lib/activity-order";
import type { LandingOnCard } from "../src/lib/domain/chrome-status";
import type { ActivityTodoCard } from "../src/lib/domain/route-contracts";
import { card, todo } from "./queued-columns-board";

const at = (m: number) => new Date(Date.now() + m * 60_000).toISOString();
const MIN = 60_000;

function landing(id: string, repo: string, over: Partial<LandingOnCard>): LandingOnCard {
  return { id, repo, state: "queued", ahead: 0, train: null, startsInMs: null, doing: null, doingSince: null, landed: null, restart: null, pull: null, ...over };
}

function landingCard(n: number, title: string, l: LandingOnCard, quiet: number, incidentAt: string | null = null) {
  const t = todo(n, title, { waitOn: { kind: "landing", landingId: l.id, repo: l.repo, branch: `b${n}` }, incident: incidentAt && "checkout returns 502", incidentAt });
  return card(t, { column: "landing", landing: l, enteredAt: at(quiet), quietSince: at(quiet) }) as unknown as ActivityTodoCard;
}

/** Each card's ref, in the order the column draws them. */
export const expected = ["JRN-501", "JRN-502", "JRN-503", "JRN-506", "JRN-504", "JRN-507", "JRN-505", "JRN-508"];

const shuffled: ActivityTodoCard[] = [
  card(todo(508, "Gift cards show their balance at checkout", { waitOn: { kind: "verify", verificationId: "e2e0verify508", repo: "app", branch: "gift", round: 1, outcome: "passed" }, waitMetAt: at(-2) }), {
    column: "landing",
    queued: { lead: "the Verify passed", reason: "every Do slot is taken" },
    enteredAt: at(-90),
  }) as unknown as ActivityTodoCard,
  landingCard(505, "Coupons expire at midnight in the shop's zone", landing("e2e0land505", "app", { ahead: 3, startsInMs: 30 * MIN }), -80),
  landingCard(502, "Receipts name the till that took the payment", landing("e2e0land502", "app", { state: "running", train: 1, doing: "checking: suite", doingSince: at(-3) }), -2),
  landingCard(507, "Saved addresses sort by last used", landing("e2e0land507", "admin", { ahead: 3, startsInMs: 35 * MIN }), -70),
  landingCard(503, "Payments retry once on a timeout", landing("e2e0land503", "app", { ahead: 1, startsInMs: 6 * MIN }), -1, at(-40)),
  landingCard(504, "Basket totals round to the penny", landing("e2e0land504", "app", { ahead: 2, startsInMs: 18 * MIN }), -5),
  landingCard(501, "A refund shows on the order's page", landing("e2e0land501", "app", { state: "running", train: 0, doing: "checking: suite", doingSince: at(-8) }), -1),
  landingCard(506, "Order emails carry the delivery slot", landing("e2e0land506", "admin", { ahead: 2, startsInMs: 20 * MIN }), -60),
];

export const cards = [...shuffled].sort(inLineOrder);
