/**
 * The setup of AFK-5513's still, as AFK-12340 draws it: a product whose
 * releases have reached different places, the newest waiting on its gates
 * for production with the release before it, which production never ran;
 * one refused on staging and one rolled back from production; and its next
 * release, building while staging holds the newest. Each is as Releases'
 * reads answer it (`versions-read.ts`). The board the still runs on
 * delivers nothing, so the still answers the reads with these. Times are
 * hours before the still runs, so its words read as today's.
 */
import type { ReleasesPayload, ReleaseTodo, ReleaseTodos, VersionRow, VersionRung, VersionsAcrossPayload, VersionsPayload } from "../src/lib/domain/releases";

const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const rung = (state: VersionRung["state"], at: number | null = null, over: Partial<VersionRung> = {}): VersionRung => ({ state, at: at === null ? null : ago(at), until: null, line: null, ...over });
const none = rung("none");
const absent = rung("absent");

export const OPENED = "7c21d4e" + "a1".repeat(16) + "b";
/** The release before it, which staging ran and production never did. */
export const SKIPPED = "a3f9e10" + "d".repeat(33);
/** A commit landed between the two, which went out with OPENED. */
export const BETWEEN = "9bfaead" + "e".repeat(33);

/** A release built `at` hours ago, its staging and production rungs as given, released on no place. */
type Built = Pick<VersionRow, "carries" | "stands" | "tone"> & { at: number; rungs: Omit<VersionRow["rungs"], "built" | "released"> } & Partial<Pick<VersionRow, "alsoTakes">>;

function version(sha: string, { at, rungs, ...rest }: Built): VersionRow {
  return { key: `afk@${sha}`, repo: "afk", sha, at: ago(at), builtAt: ago(at), rungs: { built: rung("done", at), ...rungs, released: absent }, alsoTakes: {}, ...rest };
}

export const versions: VersionRow[] = [
  version(OPENED, {
    at: 1.4,
    carries: 2,
    rungs: { staging: rung("done", 1.2), production: rung("waiting", 1.1) },
    stands: "Production waits on the gates",
    tone: "moving",
    alsoTakes: { production: [{ key: `afk@${SKIPPED}`, sha: SKIPPED, carries: 3 }] },
  }),
  version(SKIPPED, { at: 4, carries: 3, rungs: { staging: rung("done", 2.1, { until: ago(1.2) }), production: none }, stands: "Staging ran it until 7c21d4e replaced it", tone: "settled" }),
  version("2d81c6a" + "e".repeat(33), { at: 6, carries: 6, rungs: { staging: rung("refused", 5, { line: "its delivery failed: the cell's Zot refused its images" }), production: none }, stands: "Refused for staging: its delivery failed: the cell's Zot refused its images", tone: "refused" }),
  version("5e0c2b1" + "f".repeat(33), { at: 12, carries: 4, rungs: { staging: rung("done", 11, { until: ago(9) }), production: rung("done", 8.8) }, stands: "In production", tone: "settled" }),
  version("71e3d08" + "0".repeat(33), { at: 10, carries: 3, rungs: { staging: rung("done", 9.5, { until: ago(9) }), production: rung("rolled-back", 9.3, { until: ago(8.8), line: "presses slowed to 2.6 s" }) }, stands: "Production rolled it back after 31 minutes: presses slowed to 2.6 s", tone: "rolled-back" }),
  version("9b02c47" + "1".repeat(33), { at: 40, carries: 8, rungs: { staging: rung("done", 38, { until: ago(12) }), production: rung("done", 37.9, { until: ago(8.8) }) }, stands: "Production ran it until 71e3d08 replaced it", tone: "settled" }),
];

/** A todo a release carries, landed `hours` ago at `sha`. */
const todo = (ref: string, title: string, { kind, hours, sha }: { kind: string; hours: number; sha: string }): ReleaseTodo => ({ ref, title, kind, sha, landedAt: ago(hours) });

/** The todos of the release waiting for production, newest first. */
export const openedTodos: ReleaseTodo[] = [
  todo("AFK-5129", "Activity's Landing column draws cards in the lander's order", { kind: "feature", hours: 1.5, sha: OPENED }),
  todo("AFK-4624", "Open in terminal on a hub shows an error", { kind: "bug", hours: 1.9, sha: "4b1c2d3" + "5".repeat(33) }),
];

/** Every release's todos, as the todos parameter answers them. */
const TODOS: Record<string, ReleaseTodo[]> = {
  [`afk@${OPENED}`]: openedTodos,
  [`afk@${SKIPPED}`]: [
    todo("AFK-5293", "Each afk landing runs 16 check pods", { kind: "chore", hours: 4.2, sha: SKIPPED }),
    todo("AFK-5063", "A Do's branch agent is refused on a VM host", { kind: "bug", hours: 4.6, sha: "6c2d3e4" + "6".repeat(33) }),
    todo("AFK-5212", "afk's imports untangled", { kind: "chore", hours: 5, sha: BETWEEN }),
  ],
  "next:afk": [
    todo("AFK-4953", "Activity's region and a phone show a landing's steps as a list", { kind: "feature", hours: 0.3, sha: "e14b7a2" + "3".repeat(33) }),
    todo("AFK-5216", "The last types closing a cycle move down", { kind: "chore", hours: 0.6, sha: "8d3e4f5" + "7".repeat(33) }),
  ],
};

export function todosOf(key: string): ReleaseTodos {
  return { view: "todos", key, train: true, todos: TODOS[key] ?? [] };
}

export function versionsPayload(productId: string): VersionsPayload {
  const next = { key: "next:afk", carries: 2, build: { sha: "e14b7a2" + "3".repeat(33), state: "building" as const, at: ago(0.05), why: null }, hold: { kind: "holds" as const, key: `afk@${OPENED}`, sha: OPENED } };
  return { view: "versions", productId, productName: "afk", placed: true, groups: [{ name: "afk", train: true, versions, next, todos: { key: versions[0].key, todos: openedTodos } }] };
}

/** The places read, with the move the opened version waits on, for its gates. */
export function places(productId: string): ReleasesPayload {
  return {
    productId,
    productName: "afk",
    source: "chains",
    placed: true,
    groups: [
      {
        key: "afk-release",
        heading: "afk's release",
        places: [
          { key: "workshop", label: "Workshop", line: "", health: null, url: null },
          { key: "hub", label: "hub", line: "", health: null, url: null },
        ],
        rows: [
          {
            key: "afk",
            name: "afk",
            line: null,
            repo: "afk",
            chain: null,
            takes: ["afk"],
            places: [
              { name: "Workshop", target: null, carries: { by: "commit", repo: "afk" } },
              { name: "hub", target: "hub", carries: { by: "commit", repo: "afk" } },
            ],
            cells: [
              { version: OPENED, commit: true, at: null, line: null, empty: null, building: null },
              { version: "a3f9e10" + "d".repeat(33), commit: true, at: null, line: null, empty: null, building: null },
            ],
            moves: [
              {
                version: OPENED,
                commit: true,
                gates: [
                  { key: "built", label: "built", mark: "met" },
                  { key: "soak", label: "soak: 1 h 12 min of 2 h", mark: "under-way", overridable: true },
                ],
                quiet: null,
                reason: null,
                deliveryId: "e2e0delivery01",
              },
            ],
            waitsOnYou: false,
            onTheWay: true,
          },
        ],
      },
    ],
    environmentError: null,
    serves: [],
  };
}

export function across(): VersionsAcrossPayload {
  return {
    rows: [
      { productId: "e2e0product01", slug: "afk", name: "afk", clientName: "Fixture", version: versions[0], line: "Production waits on the gates" },
      { productId: "e2e0product02", slug: "shop", name: "Shop", clientName: "Acme", version: { ...versions[3], key: `shop@${"4c1e09a".padEnd(40, "2")}`, repo: "shop", sha: "4c1e09a".padEnd(40, "2"), stands: "In production" }, line: "In production" },
      { productId: "e2e0product03", slug: "kiosk", name: "kiosk", clientName: "Personal", version: null, line: "No releases: none of its delivery targets declares a place" },
    ],
  };
}
