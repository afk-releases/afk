import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";

// A staging hub's driver route (AFK-6584, the Security standard's *Staging,
// promotion and rollback*), where helm is on the machine (not in the lander's container).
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
const find = (docs: any[], kind: string, name: string) => docs.find((d) => d.kind === kind && d.metadata.name === name);
const serverOf = (docs: any[]) => (find(docs, "Deployment", "afk-hub") ?? find(docs, "StatefulSet", "afk-hub")).spec.template.spec.containers.find((c: any) => c.name === "afk");

const STAGING = ["driver.host=stg.afk.example.com", "driver.key=stg-public-key"];
const DRIVER_ENV = ["AFK_ENVIRONMENT_DRIVER_KEY", "AFK_ENVIRONMENT_HOST", "AFK_ENVIRONMENT_STAGING"];
/** The ports of afk's server that read which way in a request took (src/lib/sign-in.ts, DOOR_HEADER). */
const DOOR_READING_PORTS = [2350, 2352];

describe.skipIf(!helm)("a staging hub's driver route (AFK-6584)", () => {
  it("renders nothing of it where driver.host is unset, as on every production hub", () => {
    for (const example of ["azure", "aws"]) {
      const out = template(example);
      // A key alone renders nothing either: the host is what turns it on.
      expect([example, template(example, "driver.key=stg-public-key")]).toEqual([example, out]);
      const docs = docsOf(out);
      expect(find(docs, "HTTPRoute", "afk-hub-board-driver")).toBeUndefined();
      expect(out).not.toMatch(/afkenv1/);
      expect(serverOf(docs).env.map((e: any) => e.name)).not.toEqual(expect.arrayContaining([expect.stringMatching(/^AFK_ENVIRONMENT_/)]));
    }
  });

  it("adds the driver route and the server's driver env where driver.host is set, and changes no other object", () => {
    const plain = docsOf(template("azure"));
    const staging = docsOf(template("azure", ...STAGING));
    const route = find(staging, "HTTPRoute", "afk-hub-board-driver");
    expect(route.spec.parentRefs).toEqual([{ name: "afk-hub", sectionName: "board" }]);
    expect(route.spec.hostnames).toEqual(["afk.example.com"]);
    // Every rule asks for a driver token, and strips what could name a person.
    for (const rule of route.spec.rules) {
      expect(rule.matches.map((m: any) => m.headers)).toEqual(rule.matches.map(() => [{ type: "RegularExpression", name: "authorization", value: "^Bearer afkenv1\\..+" }]));
      const mod = rule.filters.find((f: any) => f.type === "RequestHeaderModifier").requestHeaderModifier;
      expect(mod.set).toEqual([{ name: "x-afk-door", value: "driver" }]);
      expect(mod.remove).toEqual(expect.arrayContaining(["x-afk-door-person", "x-afk-id-token", "cookie"]));
    }
    // No SecurityPolicy covers it, so a request it matches never goes to the sign-in: afk refuses a bad token there.
    for (const policy of staging.filter((d) => d.kind === "SecurityPolicy")) {
      expect((policy.spec.targetRefs ?? [policy.spec.targetRef]).map((t: any) => t?.name)).not.toContain("afk-hub-board-driver");
    }
    expect(serverOf(staging).env.filter((e: any) => DRIVER_ENV.includes(e.name))).toEqual([
      { name: "AFK_ENVIRONMENT_DRIVER_KEY", value: "stg-public-key" },
      { name: "AFK_ENVIRONMENT_HOST", value: "stg.afk.example.com" },
      { name: "AFK_ENVIRONMENT_STAGING", value: "1" },
    ]);
    // The door's retry to the server covers the driver route as it covers every route to afk's server (AFK-5335).
    expect(find(staging, "BackendTrafficPolicy", "afk-hub-to-server").spec.targetRefs.map((t: any) => t.name)).toContain("afk-hub-board-driver");
    // Besides the route, the env and the retry's target on it, the staging hub's objects are production's.
    const strip = (docs: any[]) =>
      docs
        .filter((d) => !(d.kind === "HTTPRoute" && d.metadata.name === "afk-hub-board-driver"))
        .map((d) =>
          d.kind === "BackendTrafficPolicy" && d.metadata.name === "afk-hub-to-server"
            ? { ...d, spec: { ...d.spec, targetRefs: d.spec.targetRefs.filter((t: any) => t.name !== "afk-hub-board-driver") } }
            : d,
        )
        .map((d) => JSON.stringify(d, (k, v) => (k === "env" && Array.isArray(v) ? v.filter((e: any) => !DRIVER_ENV.includes(e.name)) : k === "checksum/config" ? undefined : v)));
    expect(strip(staging)).toEqual(strip(plain));
  });

  it("refuses to render a driver route with no key to read its tokens by", () => {
    expect(() => template("azure", "driver.host=stg.afk.example.com")).toThrow(/driver\.key/);
  });

  it("sets which way in on every route to afk's server, so none a client sent gets through, and only the driver route says driver", () => {
    const docs = docsOf(template("azure", ...STAGING));
    const rules = docs
      .filter((d) => d.kind === "HTTPRoute")
      .flatMap((d) => (d.spec.rules ?? []).map((rule: any) => ({ route: d.metadata.name, rule })))
      .filter(({ rule }) => (rule.backendRefs ?? []).some((b: any) => b.name === "afk-hub" && DOOR_READING_PORTS.includes(b.port)));
    expect(rules.length).toBeGreaterThan(4);
    for (const { route, rule } of rules) {
      const mods = (rule.filters ?? []).filter((f: any) => f.type === "RequestHeaderModifier").map((f: any) => f.requestHeaderModifier);
      const set = mods.flatMap((m: any) => m.set ?? []).filter((h: any) => h.name === "x-afk-door");
      const removed = mods.some((m: any) => (m.remove ?? []).includes("x-afk-door"));
      expect([route, set.length === 1 || removed]).toEqual([route, true]);
      expect([route, set.some((h: any) => h.value === "driver")]).toEqual([route, route === "afk-hub-board-driver"]);
    }
  });
});
