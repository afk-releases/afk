import axe from "axe-core";
import { afterAll, expect, vi } from "vitest";

/**
 * Accessibility at landing (Q8 in afk's Quality register, AFK-2045): axe-core
 * over what a component's render test drew, under jsdom. It holds
 * what the markup alone says — every control and image has an accessible
 * name, roles and ARIA are valid, form fields are labelled, lists and tables
 * are well formed. What needs layout (contrast, target size, overflow at
 * 320pt, focus order) jsdom can't judge: the accessibility check reads that
 * in a browser after each install (`a11y-check.ts`).
 *
 * A component's render test calls this on what it rendered, naming the
 * component, and may add its state after a space ("LandingRegion failed");
 * `a11y-coverage.test.ts` lists any component held by no such call that it
 * doesn't name a reason for (AFK-2804).
 */
export async function expectAccessible(container: Element, view: string): Promise<void> {
  // axe schedules its own work on timers, which a test's fake clock holds, so
  // the clock is real while it runs, then fake again at the date the test had.
  const faked = vi.isFakeTimers();
  const now = vi.getMockedSystemTime() ?? undefined;
  if (faked) vi.useRealTimers();
  const results = await axe
    .run(container, {
      runOnly: { type: "tag", values: TAGS },
      rules: Object.fromEntries(NEEDS_LAYOUT.map((id) => [id, { enabled: false }])),
      resultTypes: ["violations"],
      // A design's boards are framed from their own origin, which the check after each install reads.
      iframes: false,
    })
    .finally(() => {
      if (faked) vi.useFakeTimers({ now });
    });
  // A view is its component's name, a state optionally after a space: the baseline is the component's.
  const component = view.split(" ")[0];
  const allowed = BASELINE[component] ?? {};
  const seen = (seenByComponent[component] ??= new Set());
  const broken: string[] = [];
  for (const v of results.violations) {
    if (allowed[v.id]) {
      seen.add(v.id);
      continue;
    }
    const where = v.nodes.slice(0, 3).map((n) => `    ${n.html.slice(0, 160)}\n      ${n.failureSummary?.split("\n").join(" ") ?? ""}`);
    broken.push(`  ${v.id} (${v.impact}): ${v.help}\n${where.join("\n")}`);
  }
  expect(broken, `${view} breaks axe rules:\n${broken.join("\n")}`).toEqual([]);
}

/** WCAG 2.0, 2.1 and 2.2 at A and AA: Q8's target. */
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

/** Rules jsdom gives axe nothing to judge with: no layout, no colours computed. */
const NEEDS_LAYOUT = ["color-contrast", "target-size", "scrollable-region-focusable"];

/**
 * What a component may still break, by axe rule, each naming the todo that fixes
 * it, in any state its tests draw. It only shrinks: an entry its tests no longer
 * trip fails the file, so the fix that lands removes its line.
 */
const BASELINE: Record<string, Record<string, string>> = {};

const seenByComponent: Record<string, Set<string>> = {};
afterAll(() => {
  const stale: string[] = [];
  for (const [component, seen] of Object.entries(seenByComponent)) {
    for (const [rule, todo] of Object.entries(BASELINE[component] ?? {})) {
      if (!seen.has(rule)) stale.push(`${component}: ${rule} (${todo})`);
    }
  }
  expect(stale, `baseline entries no test tripped: remove them from test-a11y.ts\n${stale.join("\n")}`).toEqual([]);
});
