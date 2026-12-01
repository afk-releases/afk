import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * No e2e spec leaves a route handler that fetches after its test ends (AFK-4988).
 *
 * A `page.route` handler that calls `route.fetch()` goes through the context's
 * request, and once the context closes that throws ("Test ended."). Left on the
 * page, the handler answers the page's next refetch after the test, and
 * Playwright fails the whole run on "1 error was not a part of any test", though
 * every test passed. So a spec that calls `route.fetch(` takes its handlers off
 * in an `afterEach`, which runs even where the test fails, before the page's
 * fixture closes it. `page.unrouteAll` leaves a context's routes in place, so
 * such a spec routes on the page, never with `context.route(`.
 */

const E2E = path.resolve(__dirname, "../../e2e");
const UNROUTE = 'test.afterEach(({ page }) => page.unrouteAll({ behavior: "ignoreErrors" }));';

const fetching = readdirSync(E2E)
  .filter((name) => /\.(ts|mts)$/.test(name))
  .map((name) => ({ name, text: readFileSync(path.join(E2E, name), "utf8") }))
  .filter(({ text }) => text.includes("route.fetch("));

describe("e2e route handlers", () => {
  it("are taken off after each test wherever one fetches", () => {
    expect(fetching.filter(({ text }) => !text.includes(UNROUTE)).map(({ name }) => name)).toEqual([]);
  });

  it("are the page's, never the context's, wherever one fetches", () => {
    expect(fetching.filter(({ text }) => text.includes("context.route(")).map(({ name }) => name)).toEqual([]);
  });

  it("are read from the specs that fetch today", () => {
    expect(fetching.map(({ name }) => name)).toEqual(expect.arrayContaining(["cell-start-ended.still.spec.ts", "checking-count.still.spec.ts", "shards.still.spec.ts"]));
  });
});
