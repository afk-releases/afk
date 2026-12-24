import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Every component under src/components is held to axe at landing (Q8,
 * AFK-2045, AFK-2804): a render test of its own calls `expectAccessible`
 * (`test-a11y.ts`) naming it, or this file names why not. A component is a
 * `.tsx` here or in any directory under it, and its tests are `<Name>.test.tsx` and
 * `<Name>.*.test.tsx` beside it. A name tells nothing about what a component
 * draws: a pattern of View, Card and the like missed Settings (AFK-2665),
 * then panes, tables, lists and sheets (AFK-2804).
 *
 * Why not, three ways:
 * - `DRAWN_BY`: a held component draws it, and none of that component's tests
 *   stubs it. A component that opens on a click counts as drawn only by a
 *   test that opens it, so a dialog, menu, popover, sheet or drawer is held
 *   by its own test or waits in `UNTESTED`.
 * - `DRAWS_NOTHING`: a provider, a hook or a component that renders null.
 * - `UNTESTED`: a region whose test is still owed, naming the todo that owes
 *   it. It only shrinks: a name here that has gained a test calling
 *   `expectAccessible` fails this file, and so does the list growing past
 *   `UNTESTED_CEILING`, which comes down as they leave. A component added
 *   later is held or drawn, never put here.
 */

const DIR = __dirname;

/** Each, by the held component whose axe test draws it (AFK-2804 read which from the fibers each test drew). */
const DRAWN_BY: Record<string, string> = {
  AttachedDesigns: "DocsView",
  // Where a tidy found an answer (AFK-14298), drawn under Answered in the team's item.
  AnsweredWhere: "TeamPane",
  // The Inbox's one why chip (AFK-14974), drawn in every item's pane head, a Team's among them.
  InboxWhyChip: "TeamPane",
  // A team's Assign… and its Someone not in afk yet dialog (AFK-14974), opened at a Team's foot in TeamPane's tests.
  TeamAssign: "TeamPane",
  // An Ask's row's line where its person said where they stand (AFK-14300), drawn on every Inbox row.
  AskRowWhy: "InboxView",
  // An open Ask's steps with where its person stands (AFK-14300), drawn by every Ask's pane and page.
  AskStepsPane: "TodoDetail",
  Attachments: "SessionPanel",
  BackControl: "TodoBoard",
  // The hosts by kind (AFK-11817), drawn whole in every declared platform's row.
  ClickOpHosts: "ClickOpPlatformsCard",
  IssueThread: "TodoNeeds",
  DesignBoardFrame: "DesignView",
  DocByline: "DocsView",
  EpicBar: "EpicAlone",
  DocTree: "DocsView",
  EpicContainer: "TodosScreen",
  EpicPill: "EpicPane",
  FiledBy: "EpicPane",
  FilerMark: "EpicPane",
  FilterChip: "TodoBoard",
  GateMark: "ReleasesView",
  IncidentBadge: "ActivityCard",
  // The Inbox's item panes, moved out of InboxView whole (AFK-8066): held as InboxView held them.
  InboxAmendmentPane: "InboxView",
  InboxByEyePane: "InboxView",
  InboxNoticeBodies: "InboxView",
  InboxStuckPane: "InboxView",
  KindGlyph: "TodoDetail",
  KindIcon: "TodoDetail",
  LandingList: "LandingRegion",
  MilestoneFacts: "WhereItStands",
  NeedsMark: "YieldTable",
  OverviewCard: "ProductOverview",
  OwnerLine: "TodoDetail",
  PermissionBody: "SessionPanel",
  PersonAvatar: "PeopleCards",
  PlaceButton: "EpicPane",
  PlanIncidents: "PlanView",
  PlanParts: "PlanView",
  PlanPhone: "PlanView",
  PlanPieces: "PlanView",
  PlanRowMenu: "PlanView",
  PlanUpkeep: "PlanView",
  ProductHeaderControls: "ProductView",
  ProductIcon: "ProductView",
  ProductTodosTab: "TodosScreen",
  RefChip: "TodoBoard",
  RefIcon: "EpicPane",
  RefSummary: "TodoAlone",
  RefText: "SessionPanel",
  ReferenceRow: "TodoAlone",
  SearchBox: "TodoBoard",
  // The transcript's tool rows and timeline rows (AFK-7847), drawn whole in SessionPanel's tests.
  SessionTimelineRows: "SessionPanel",
  SessionToolRows: "SessionPanel",
  // A hook, but the divider it returns is drawn wherever it is used.
  Splitter: "SessionPane",
  // The pieces the Teams page and a team's record share (AFK-14294).
  TeamParts: "TeamsView",
  // The pieces of the pane of a team's Inbox item (AFK-14296), drawn whole in TeamPane's tests.
  TeamPaneParts: "TeamPane",
  TerminalKeyBar: "TerminalSheet",
  RefColumns: "TodoAlone",
  "ui/badge": "TodoDetail",
  "ui/button": "TodoBoard",
  "ui/checkbox": "ReachCards",
  "ui/combobox": "WherePicker",
  "ui/dialog": "MacsCard",
  "ui/dropdown-menu": "MacsCard",
  "ui/input": "TodoBoard",
  "ui/label": "PeopleCards",
  "ui/select": "ReachCards",
  "ui/separator": "ModelsCard",
  "ui/sheet": "MoveSheet",
  "ui/sidebar": "DocsView",
  "ui/switch": "ReachCards",
  "ui/tabs": "SpendList",
  "ui/textarea": "KillSwitchCard",
  UnlinkedRefPill: "EpicPane",
  WhereItLives: "NewUnmanagedProduct",
};

/** Providers, hooks and components that render null: nothing for axe to read. */
const DRAWS_NOTHING = new Set<string>([
  "BrowserErrorRecorder",
  "InboxProvider",
  "PushDeepLink",
  "RefKindsProvider",
  "RefPrefixProvider",
  "ScopeProvider",
  "SettingsScope",
  "SightProvider",
  "StatusProvider",
  // Names the browser's tab.
  "TabTitle",
  "UsageRecorder",
  // Who is reading, as a provider and its hook (AFK-6495).
  "you-context",
  "windowed",
]);

/** Regions whose own axe test is still owed, each naming the todo that owes it. */
const UNTESTED: Record<string, string> = {};

const UNTESTED_CEILING = 0;

/**
 * Every component, by its path from here without `.tsx`: `TodoBoard`, `ui/button`.
 * The walk reaches every subdirectory, so a component in a new one is held or named too.
 */
function components(): string[] {
  return readdirSync(DIR, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".tsx") && !f.includes(".test."))
    .map((f) => f.slice(0, -".tsx".length).split(path.sep).join("/"))
    .sort();
}

function testsOf(name: string): string[] {
  const dir = path.join(DIR, path.dirname(name));
  const base = path.basename(name);
  return readdirSync(dir)
    .filter((t) => t === `${base}.test.tsx` || (t.startsWith(`${base}.`) && t.endsWith(".test.tsx")))
    .map((t) => path.join(dir, t));
}

/** A test of its own calls `expectAccessible` naming it, alone or with a state after it ("LandingRegion failed"). */
function held(name: string): boolean {
  const call = new RegExp(`expectAccessible\\([^)]*"${path.basename(name)}[" ]`);
  return testsOf(name).some((t) => call.test(readFileSync(t, "utf8")));
}

/** The components a component imports, by the same paths. */
function importsOf(name: string): string[] {
  const text = readFileSync(path.join(DIR, `${name}.tsx`), "utf8");
  const out: string[] = [];
  for (const [, spec] of text.matchAll(/from "([^"]+)"/g)) {
    const local = spec.startsWith("@/components/")
      ? spec.slice("@/components/".length)
      : spec.startsWith("./")
        ? path.join(path.dirname(name), spec)
        : null;
    if (local) out.push(path.normalize(local));
  }
  return out;
}

/** Whether `from` reaches `to` through its imports at all. */
function reaches(from: string, to: string, all: Set<string>): boolean {
  const seen = new Set<string>();
  const stack = [from];
  while (stack.length) {
    const at = stack.pop()!;
    if (seen.has(at) || !all.has(at)) continue;
    seen.add(at);
    for (const next of importsOf(at)) {
      if (next === to) return true;
      stack.push(next);
    }
  }
  return false;
}

/** Whether any of `host`'s tests stands `child` in with `vi.mock`. */
function stubs(host: string, child: string): boolean {
  const specs = [`./${child}`, `@/components/${child}`];
  return testsOf(host).some((t) => {
    const text = readFileSync(t, "utf8");
    return specs.some((s) => text.includes(`vi.mock("${s}"`));
  });
}

describe("accessibility at landing", () => {
  const all = components();
  const known = new Set(all);

  it("holds every component to axe in a test of its own, or names why not", () => {
    const unheld = all.filter((c) => !held(c) && !(c in DRAWN_BY) && !DRAWS_NOTHING.has(c) && !(c in UNTESTED));
    expect(unheld, 'call expectAccessible(document.body, "<Name>") from a render test of each').toEqual([]);
  });

  it("names a held component that draws each it says is drawn, and doesn't stub it", () => {
    const wrong = Object.entries(DRAWN_BY).flatMap(([child, host]) => {
      if (!known.has(child)) return [`${child}: no such component`];
      if (held(child)) return [`${child}: held by its own test now, so take it out of DRAWN_BY`];
      if (!held(host)) return [`${child}: ${host} isn't held by a test of its own`];
      if (!reaches(host, child, known)) return [`${child}: ${host} doesn't import it`];
      if (stubs(host, child)) return [`${child}: a test of ${host} stubs it`];
      return [];
    });
    expect(wrong).toEqual([]);
  });

  it("lists as drawing nothing only components that exist and aren't held", () => {
    const wrong = [...DRAWS_NOTHING].filter((c) => !known.has(c) || held(c));
    expect(wrong, "take these out of DRAWS_NOTHING").toEqual([]);
  });

  it("lists as untested only regions that still are, and only shrinks", () => {
    const stale = Object.keys(UNTESTED).filter((c) => !known.has(c) || held(c));
    expect(stale, "take these out of UNTESTED").toEqual([]);
    expect(Object.keys(UNTESTED).length, "UNTESTED only shrinks: hold a new component in a test of its own").toBeLessThanOrEqual(UNTESTED_CEILING);
  });
});
