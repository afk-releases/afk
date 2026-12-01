import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";

// The record of changes' download at the people door (AFK-5641), where helm is
// on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const ROOT = path.join(__dirname, "../../..");

const template = (example: string, ...set: string[]) =>
  execFileSync(
    "helm",
    ["template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk", "-f", path.join(ROOT, `examples/${example}/hub/values.yaml`), ...set.flatMap((s) => ["--set", s])],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
const docsOf = (out: string) => parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
const routeOf = (docs: any[], name: string) => docs.find((d) => d.kind === "HTTPRoute" && d.metadata.name === name);
const PATH = "/api/audit/changes";
const downloadRules = (route: any) => route.spec.rules.filter((r: any) => (r.matches ?? []).some((m: any) => m.path?.value === PATH));
/** The people route's catch-all rule, the one every page and API request takes. */
const mainRule = (route: any) => route.spec.rules.find((r: any) => !r.matches);

/** October 2026's record of changes for afk, gzipped, as the hub's leader built it. */
const OCTOBER_BYTES = 24_381_458;
/** The slowest link the todo names. */
const LINK_BITS_PER_S = 5_000_000;
const seconds = (duration: string) => {
  const m = /^(\d+)(h|m|s)$/.exec(duration);
  if (!m) throw new Error(`a duration this test doesn't read: ${duration}`);
  return Number(m[1]) * { h: 3600, m: 60, s: 1 }[m[2] as "h" | "m" | "s"];
};

describe.skipIf(!helm)("the record of changes' download at the people door (AFK-5641)", () => {
  // The door's sign-in, and afk's own (identityProvider.own), where the door forwards no ID token.
  for (const [example, own] of [["azure", false], ["aws", false], ["azure", true]] as const) {
    it(`gives GET ${PATH} a bound of 10 minutes on ${example}'s board route${own ? " where afk signs people in" : ""}, with the main rule's filters`, () => {
      const board = routeOf(docsOf(template(example, `identityProvider.own=${own}`)), "afk-hub-board");
      const [rule, ...more] = downloadRules(board);
      expect(more).toEqual([]);
      expect(rule.matches).toEqual([{ method: "GET", path: { type: "Exact", value: PATH } }]);
      expect(rule.timeouts).toEqual({ request: "10m" });
      // Envoy's default 15 s cut October's file part-way; the bound carries it on a 5 Mbit/s link.
      expect(seconds(rule.timeouts.request)).toBeGreaterThan((OCTOBER_BYTES * 8) / LINK_BITS_PER_S);
      expect(rule.filters).toEqual(mainRule(board).filters);
      expect(rule.backendRefs).toEqual(mainRule(board).backendRefs);
      const mod = rule.filters.find((f: any) => f.type === "RequestHeaderModifier").requestHeaderModifier;
      expect(mod.set).toEqual([{ name: "x-afk-door", value: "people" }]);
      if (own) expect(mod.remove).toEqual(["x-afk-door-person", "x-afk-id-token"]);
      else expect(mod.remove).toBeUndefined();
    });
  }

  it("leaves the machines route without it, and the main rule on Envoy's default", () => {
    const docs = docsOf(template("azure"));
    expect(downloadRules(routeOf(docs, "afk-hub-machines"))).toEqual([]);
    expect(mainRule(routeOf(docs, "afk-hub-board")).timeouts).toBeUndefined();
  });
});
