import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { UPLOAD_PACK_WAIT_MS } from "../git-remote";

// A machine's git at the hub door (AFK-4287), where helm is on the machine
// (not in the lander's container).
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
const PREFIX = "/git/";
const gitRules = (route: any) => route.spec.rules.filter((r: any) => (r.matches ?? []).some((m: any) => m.path?.value === PREFIX));
/** The machines route's catch-all rule, the one an agent's long poll takes. */
const mainRule = (route: any) => route.spec.rules.find((r: any) => !r.matches);

/** A clone of 1 GiB, some thirty times afk's pack in Nov 2026. */
const CLONE_BYTES = 1024 ** 3;
/** The slowest readers seen, AFK-4244's clients. */
const READER_BYTES_PER_S = 2_000_000;
const seconds = (duration: string) => {
  const m = /^(\d+)(h|m|s)$/.exec(duration);
  if (!m) throw new Error(`a duration this test doesn't read: ${duration}`);
  return Number(m[1]) * { h: 3600, m: 60, s: 1 }[m[2] as "h" | "m" | "s"];
};

describe.skipIf(!helm)("a machine's git at the hub door (AFK-4287)", () => {
  for (const example of ["azure", "aws"]) {
    it(`gives ${PREFIX} a rule of its own on ${example}'s machines route, bounded at 10 minutes, with the main rule's filters`, () => {
      const machines = routeOf(docsOf(template(example)), "afk-hub-machines");
      const [rule, ...more] = gitRules(machines);
      expect(more).toEqual([]);
      // Every method: a clone's GET of info/refs, and upload-pack's and receive-pack's POSTs.
      expect(rule.matches).toEqual([{ path: { type: "PathPrefix", value: PREFIX } }]);
      expect(rule.timeouts).toEqual({ request: "10m" });
      const bound = seconds(rule.timeouts.request);
      // Past the main rule's 60 s, which would cut a slow clone part-way.
      expect(bound).toBeGreaterThan(seconds(mainRule(machines).timeouts.request));
      // A slot's wait and a 1 GiB clone to the slowest reader seen fit inside it.
      expect(bound).toBeGreaterThan(UPLOAD_PACK_WAIT_MS / 1000 + CLONE_BYTES / READER_BYTES_PER_S);
      // Bounded, so a stalled reader's upload-pack slot comes free.
      expect(bound).toBeLessThanOrEqual(600);
      expect(rule.filters).toEqual(mainRule(machines).filters);
      expect(rule.backendRefs).toEqual(mainRule(machines).backendRefs);
    });
  }

  it("leaves the board route without it", () => {
    expect(gitRules(routeOf(docsOf(template("azure")), "afk-hub-board"))).toEqual([]);
  });
});
