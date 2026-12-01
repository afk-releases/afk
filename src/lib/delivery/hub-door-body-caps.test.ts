import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { JOIN_BODY_MAX, MACHINE_BODY_MAX } from "../capped-body";
import { API_ROUTES } from "../route-manifest";

// The door's body caps (AFK-4077), where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const ROOT = path.join(__dirname, "../../..");

const docsOf = (example: string) =>
  parseAllDocuments(
    execFileSync("helm", ["template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk", "-f", path.join(ROOT, `examples/${example}/hub/values.yaml`)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }),
  )
    .map((d) => d.toJS())
    .filter(Boolean) as any[];
const find = (docs: any[], kind: string, name: string) => docs.find((d) => d.kind === kind && d.metadata.name === name);

/** A Kubernetes quantity in bytes, as Envoy Gateway reads `requestBuffer.limit`. */
const bytes = (q: string) => {
  const m = /^(\d+)(Ki|Mi|Gi)$/.exec(q);
  if (!m) throw new Error(`a quantity this test doesn't read: ${q}`);
  return Number(m[1]) * { Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3 }[m[2] as "Ki" | "Mi" | "Gi"];
};

/** Whether a rule's match takes a POST to `path`, as Envoy matches a path: exactly, or the regular expression whole. */
const takes = (rule: any, p: string) =>
  rule.matches.some((m: any) => m.method === "POST" && (m.path.type === "Exact" ? m.path.value === p : new RegExp(`^(?:${m.path.value})$`).test(p)));

/** A route manifest path with a sample id in each dynamic segment. */
const sample = (route: string) => route.replace(/\[\[?\.\.\.\w+\]?\]|\[\w+\]/g, "x1");

describe.skipIf(!helm)("the hub door's body caps (AFK-4077)", () => {
  for (const example of ["azure", "aws"]) {
    it(`caps the join route at afk's own join cap on ${example}`, () => {
      const docs = docsOf(example);
      const policy = find(docs, "BackendTrafficPolicy", "afk-hub-join");
      expect(policy.spec.targetRefs).toEqual([{ group: "gateway.networking.k8s.io", kind: "HTTPRoute", name: "afk-hub-join" }]);
      expect(bytes(policy.spec.requestBuffer.limit)).toBe(JOIN_BODY_MAX);
    });

    it(`buffers only the machines' small routes, at afk's machine cap, on ${example}`, () => {
      const docs = docsOf(example);
      const policy = find(docs, "BackendTrafficPolicy", "afk-hub-machines-small");
      expect(policy.spec.targetRefs).toEqual([{ group: "gateway.networking.k8s.io", kind: "HTTPRoute", name: "afk-hub-machines", sectionName: "small" }]);
      expect(bytes(policy.spec.requestBuffer.limit)).toBe(MACHINE_BODY_MAX);

      const route = find(docs, "HTTPRoute", "afk-hub-machines");
      const small = route.spec.rules.find((r: any) => r.name === "small");
      const main = route.spec.rules.find((r: any) => !r.matches);
      expect(small.filters).toEqual(main.filters);
      expect(small.backendRefs).toEqual(main.backendRefs);
      expect(small.timeouts).toEqual(main.timeouts);

      // Every path it buffers is a machine's route afk itself caps at MACHINE_BODY_MAX.
      const machine = Object.entries(API_ROUTES).filter(([, m]) => m.POST?.where.at === "machine").map(([p]) => p);
      const buffered = machine.filter((p) => takes(small, sample(p)));
      expect(buffered.length).toBeGreaterThan(20);
      // What streams, or carries more than the small cap, is never buffered.
      for (const big of [
        "/api/runner/[id]/events",
        "/api/runner/[id]/mcp/[name]",
        "/api/runner/[id]/transcript",
        "/api/cells/agent/recording/[token]",
        "/api/macs/jobs/[id]/appium/[[...path]]",
        "/api/cells/join",
        "/api/macs/agent/join",
      ]) {
        expect(buffered, big).not.toContain(big);
      }
      expect(takes(small, "/git/afk/afk.git/git-receive-pack")).toBe(false);
    });
  }
});

// The same pins read from the template's text, so a landing checks them where helm isn't (AFK-8998).
describe("the hub door's body caps, read without helm (AFK-8998)", () => {
  it("holds the join route to JOIN_BODY_MAX and the machines' small routes to MACHINE_BODY_MAX", () => {
    const door = readFileSync(path.join(ROOT, "deploy/hub/chart/templates/door.yaml"), "utf8");
    const limitOf = (policy: string) => {
      const doc = door.split(/^---$/m).find((d) => /^kind: BackendTrafficPolicy$/m.test(d) && new RegExp(`^  name: ${policy}$`, "m").test(d));
      const m = doc && /^ {2}requestBuffer:\n {4}limit: (\S+)$/m.exec(doc);
      if (!m) throw new Error(`door.yaml has no requestBuffer.limit under ${policy}`);
      return bytes(m[1]);
    };
    expect(limitOf("afk-hub-join")).toBe(JOIN_BODY_MAX);
    expect(limitOf("afk-hub-machines-small")).toBe(MACHINE_BODY_MAX);
  });
});
