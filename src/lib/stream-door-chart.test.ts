import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";

// The session stream's door rules (AFK-7763) as helm renders them: stream-door.test.ts reads the
// same templates as text at every landing, and this pins each rule's place, filters and backend.
const ROOT = path.join(__dirname, "../..");

// The same rules as helm renders them, where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const render = (chart: string, values: string[], set: string[]) => {
  const out = execFileSync(
    "helm",
    ["template", "afk-hub", path.join(ROOT, chart), "-n", "afk", ...values.flatMap((v) => ["-f", path.join(ROOT, v)]), ...set.flatMap((s) => ["--set", s])],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
};
const route = (docs: any[], name: string) => docs.find((d) => d.kind === "HTTPRoute" && d.metadata.name === name);
const STREAM = { type: "RegularExpression", value: "/api/sessions/[^/]+/stream" };
const isStream = (rule: any) => (rule.matches ?? []).some((m: any) => m.path?.value === STREAM.value);
const HUB = ["examples/azure/hub/values.yaml"];
const HUB_SET = ["server.replicas=2", "server.sharedHome.mode=nfs"];

describe.skipIf(!helm)("the stream's rules as rendered (AFK-7763)", () => {
  it.each([false, true])("sits in afk-hub-board, under its SecurityPolicy, with the catch-all's filters and backend (own sign-in: %s)", (own) => {
    const docs = render("deploy/hub/chart", HUB, [...HUB_SET, `identityProvider.own=${own}`]);
    const board = route(docs, "afk-hub-board");
    const rules: any[] = board.spec.rules;
    const stream = rules.filter(isStream);
    expect(stream).toHaveLength(1);
    expect(stream[0].matches).toEqual([{ method: "GET", path: STREAM }]);
    expect(stream[0].timeouts).toEqual({ request: "5m" });
    const catchAll = rules.at(-1);
    expect(catchAll.matches).toBeUndefined();
    expect(stream[0].filters).toEqual(catchAll.filters);
    expect(stream[0].backendRefs).toEqual(catchAll.backendRefs);
    // The board's sign-in covers the route the rule is in, where the door signs people in.
    const policy = docs.find((d) => d.kind === "SecurityPolicy" && (d.spec.targetRefs ?? []).some((t: any) => t.name === "afk-hub-board"));
    expect(Boolean(policy)).toBe(!own);
    // Production's values render no driver route.
    expect(route(docs, "afk-hub-board-driver")).toBeUndefined();
  });

  it("repeats the match in a staging hub's driver route, with the driver's header, filters and backend", () => {
    const docs = render("deploy/hub/chart", HUB, [...HUB_SET, "driver.host=stg.example.com", "driver.key=k"]);
    const board = route(docs, "afk-hub-board").spec.rules.find(isStream);
    const rules: any[] = route(docs, "afk-hub-board-driver").spec.rules;
    const stream = rules.filter(isStream);
    expect(stream).toHaveLength(1);
    const header = rules.at(-1).matches[0].headers;
    expect(stream[0].matches).toEqual([{ ...board.matches[0], headers: header }]);
    expect(stream[0].timeouts).toEqual({ request: "5m" });
    expect(stream[0].filters).toEqual(rules.at(-1).filters);
    expect(stream[0].backendRefs).toEqual(rules.at(-1).backendRefs);
  });

  it("bounds it on integration's board route too, with the catch-all's filters and backend", () => {
    const docs = render("deploy/integration/chart", [], ["gateway.name=g", "gateway.namespace=n", "host=afk.example.com", "image=hub:1", "cell.runner=runner:1", "cell.toolchain.image=toolchain:1", "installWait=25"]);
    const rules: any[] = route(docs, "afk-integration-board").spec.rules;
    const stream = rules.filter(isStream);
    expect(stream).toHaveLength(1);
    expect(stream[0].matches).toEqual([{ method: "GET", path: STREAM }]);
    expect(stream[0].timeouts).toEqual({ request: "5m" });
    expect(stream[0].filters).toEqual(rules.at(-1).filters);
    expect(stream[0].backendRefs).toEqual(rules.at(-1).backendRefs);
  });
});
