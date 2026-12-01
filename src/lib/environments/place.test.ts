import { describe, expect, it } from "vitest";
import { environmentHostLabel, environmentNamespace } from "../../../cell-agent/agent.mts";
import { cellHostLabel, cellNamespace } from "./place";

/**
 * An environment's names in a cell (AFK-814): the hub shows them and the
 * agent makes them, each from the product's slug and the environment, so the
 * two must agree, and each must be a DNS label the fence admits.
 */
describe("an environment's names in a cell", () => {
  const cases: [string, string, string][] = [
    ["devsquad", "fixture", "integration"],
    ["devsquad", "acme-shop", "demo"],
    ["fixture", "fixture-virtual", "do-afk-814"],
    ["acme", "a-product-whose-slug-runs-on-and-on-well-past-any-dns-label", "do-shop-1234"],
  ];

  it.each(cases)("%s / %s / %s: the hub and the agent agree", (cell, slug, env) => {
    expect(cellNamespace(cell, slug, env)).toBe(environmentNamespace({ cell }, slug, env));
    expect(cellHostLabel(slug, env)).toBe(environmentHostLabel(slug, env));
  });

  it.each(cases)("%s / %s / %s: a namespace named for its cell, and labels DNS takes", (cell, slug, env) => {
    const ns = cellNamespace(cell, slug, env);
    expect(ns.startsWith(`${cell}-`)).toBe(true);
    expect(ns.endsWith(`-${env}`)).toBe(true);
    expect(ns.length).toBeLessThanOrEqual(63);
    expect(cellHostLabel(slug, env)).toMatch(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/);
  });

  it("puts the environment first in the host, so a product's own extra names sit beside it", () => {
    expect(cellHostLabel("fixture", "integration")).toBe("integration-fixture");
    expect(cellNamespace("devsquad", "fixture", "integration")).toBe("devsquad-fixture-integration");
  });
});
