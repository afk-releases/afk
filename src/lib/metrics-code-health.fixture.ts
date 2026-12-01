import type { CodeHealthLandedWeek, CodeHealthMetrics, CodeHealthWeek } from "./domain/metrics-code-health";

/**
 * Metrics' Code health section in the states its design draws (AFK-11279):
 * a product that has adopted Code health, one that hasn't, and All. For the
 * page's tests, which draw what the server answers.
 */

export const CODE_HEALTH_MONDAYS = ["2026-11-30", "2026-12-07", "2026-12-14", "2026-12-21", "2026-12-28", "2027-01-04"];

const landed = (newOrChanged: number, missed: number, explained = 0): CodeHealthLandedWeek => ({
  newOrChanged,
  missed,
  explained,
  noReading: 0,
  filesUnread: 0,
  share: newOrChanged === 0 ? null : (newOrChanged - missed) / newOrChanged,
});

function weeks(rows: Omit<CodeHealthWeek, "monday" | "current">[]): CodeHealthWeek[] {
  return rows.map((r, i) => ({ ...r, monday: CODE_HEALTH_MONDAYS[i], current: i === rows.length - 1 }));
}

const main = (pastLimit: number, productIds = ["p1"]) => ({ pastLimit, files: 4688, functions: 113902, readOn: "2027-01-07T03:00:00.000Z", productIds });
const asks = (all: number, refused: number) => ({ all, refused });

/** A product that has adopted Code health, its count begun on 9 Dec, its first week below its 98% target. */
export function adoptedProduct(): CodeHealthMetrics {
  return {
    weeks: weeks([
      { landed: null, asks: null, main: null, failed: null },
      { landed: landed(9121, 217, 30), asks: asks(1300, 140), main: main(4600), failed: null },
      { landed: landed(14402, 114, 28), asks: asks(1400, 90), main: main(4500), failed: null },
      { landed: landed(12010, 75, 20), asks: asks(1250, 60), main: main(4420), failed: null },
      { landed: landed(6151, 31, 10), asks: asks(900, 30), main: main(4355), failed: null },
      { landed: { ...landed(7412, 31, 19), noReading: 2, filesUnread: 14 }, asks: asks(1180, 64), main: main(4212), failed: null },
    ]),
    began: { counts: "2026-12-09T10:00:00.000Z", asks: "2026-12-08T10:00:00.000Z", readings: "2026-12-08T03:00:00.000Z" },
    target: 0.98,
    adopted: 1,
    expected: 1,
    unread: [],
    hotspots: {
      rows: [
        { repo: null, path: "cell-agent/agent.mts", functions: 118, figures: [], landings: 131 },
        { repo: null, path: "src/lib/lander.ts", functions: 47, figures: ["average complexity 7.7 (limit 3.9)"], landings: 82 },
        { repo: null, path: "src/lib/wakes.ts", functions: 23, figures: 0, landings: 117 },
      ],
      changed: 391,
      withFindings: 1200,
      past: 4300,
    },
    byProduct: [],
  };
}

/** A product that hasn't adopted Code health: no target, a dash for refused, a week with nothing landed, and no file past a limit changed in four weeks. */
export function notAdoptedProduct(): CodeHealthMetrics {
  return {
    weeks: weeks([
      { landed: null, asks: null, main: null, failed: null },
      { landed: landed(142, 2), asks: null, main: main(100, ["p2"]), failed: null },
      { landed: landed(282, 6), asks: null, main: main(99, ["p2"]), failed: null },
      { landed: landed(0, 0), asks: null, main: main(98, ["p2"]), failed: null },
      { landed: landed(99, 1), asks: null, main: main(97, ["p2"]), failed: null },
      { landed: landed(225, 0), asks: null, main: main(96, ["p2"]), failed: null },
    ]),
    began: { counts: "2026-12-09T10:00:00.000Z", asks: null, readings: "2026-12-08T03:00:00.000Z" },
    target: null,
    adopted: 0,
    expected: 1,
    unread: [],
    hotspots: { rows: [], changed: 0, withFindings: 31, past: 96 },
    byProduct: [],
  };
}

/** All clients: four products, two that have adopted Code health, one whose main wasn't read this week. */
export function allClients(): CodeHealthMetrics {
  const three = ["p1", "p2", "p3"];
  return {
    ...adoptedProduct(),
    weeks: adoptedProduct().weeks.map((w, i) => (i === 5 ? { ...w, main: main(6232, three) } : { ...w, main: w.main && main(w.main.pastLimit, [...three, "p4"]) })),
    target: null,
    adopted: 2,
    expected: 4,
    unread: ["Globex Portal"],
    hotspots: null,
    byProduct: [
      { productId: "p1", name: "Fixture", client: "Example client", adopted: true, target: 0.98, newOrChanged: 7412, missed: 31, explained: 19, share: 7381 / 7412, refused: 64, pastLimit: 4212 },
      { productId: "p2", name: "Acme Storefront", client: "Acme Ltd", adopted: true, target: 0.98, newOrChanged: 1204, missed: 13, explained: 6, share: 1191 / 1204, refused: 11, pastLimit: 640 },
      { productId: "p3", name: "Globex Billing", client: "Globex Ltd", adopted: false, target: null, newOrChanged: 811, missed: 24, explained: 0, share: 787 / 811, refused: null, pastLimit: 1380 },
      { productId: "p4", name: "Globex Portal", client: "Globex Ltd", adopted: false, target: null, newOrChanged: 225, missed: 0, explained: 0, share: 1, refused: null, pastLimit: null },
    ],
  };
}
