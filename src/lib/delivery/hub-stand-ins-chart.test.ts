import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse, parseAllDocuments } from "yaml";

// The hub chart's standIns (AFK-10899): a full copy's board serves click ops'
// stand-ins, and a real board never does. Where helm is on the machine (not
// in the lander's container); the values files are read everywhere.
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const ROOT = path.join(__dirname, "../../..");
const COPY = "deploy/copy/hub/values.yaml";

const template = (values: string, ...set: string[]) =>
  execFileSync(
    "helm",
    ["template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk", "-f", path.join(ROOT, values), ...set.flatMap((s) => ["--set", s])],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
const refusal = (values: string, ...set: string[]) => {
  try {
    template(values, ...set);
    return null;
  } catch (e) {
    return String((e as { stderr?: string }).stderr);
  }
};
// Every values file afk keeps, walked rather than listed by git: the lander's
// check pod has no .git.
const valuesFiles = () =>
  ["deploy", "examples"].flatMap((dir) =>
    (readdirSync(path.join(ROOT, dir), { recursive: true }) as string[])
      .map((f) => path.join(dir, f))
      .filter((f) => !f.split(path.sep).includes("node_modules") && /^values[^/]*\.yaml$/.test(path.basename(f))),
  );
const setting = (key: string) => valuesFiles().filter((f) => new RegExp(`^\\s*${key}\\s*:`, "m").test(readFileSync(path.join(ROOT, f), "utf8"))).sort();
const serverEnv = (out: string) => {
  const docs = parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
  const server = docs.find((d) => d.kind === "Deployment" && d.metadata.name === "afk-hub").spec.template.spec.containers.find((c: any) => c.name === "afk");
  return Object.fromEntries(server.env.filter((e: any) => "value" in e).map((e: any) => [e.name, e.value]));
};

describe("the hub chart's standIns (AFK-10899)", () => {
  it("is set only in a full copy's values, and off in the chart's own, of every values file afk keeps", () => {
    expect(setting("standIns")).toEqual([COPY, "deploy/hub/chart/values.yaml"]);
    expect(parse(readFileSync(path.join(ROOT, "deploy/hub/chart/values.yaml"), "utf8")).standIns).toBe(false);
    expect(parse(readFileSync(path.join(ROOT, COPY), "utf8")).standIns).toBe(true);
  });

  it("is let through by fullCopy, which only a full copy's values set (AFK-11437)", () => {
    expect(setting("fullCopy")).toEqual([COPY, "deploy/hub/chart/values.yaml"]);
    expect(parse(readFileSync(path.join(ROOT, "deploy/hub/chart/values.yaml"), "utf8")).fullCopy).toBe(false);
    expect(parse(readFileSync(path.join(ROOT, COPY), "utf8")).fullCopy).toBe(true);
  });

  it.skipIf(!helm)("renders AFK_STAND_INS=1 on a full copy's hub, and nothing of it where standIns is off", () => {
    expect(serverEnv(template(COPY)).AFK_STAND_INS).toBe("1");
    for (const example of ["azure", "aws"]) expect(serverEnv(template(`examples/${example}/hub/values.yaml`)).AFK_STAND_INS).toBeUndefined();
    expect(serverEnv(template(COPY, "standIns=false")).AFK_STAND_INS).toBeUndefined();
  });

  it.skipIf(!helm)("is refused on a real board: realBoard true or seedFixture false", () => {
    expect(refusal(COPY)).toBeNull();
    expect(refusal(COPY, "realBoard=true")).toMatch(/standIns is a fixture board's/);
    expect(refusal(COPY, "seedFixture=false", "seed.scriptedAccount=")).toMatch(/standIns is a fixture board's/);
    expect(refusal("deploy/local/hub/values.yaml", "standIns=true")).toMatch(/standIns is a fixture board's/);
  });

  it.skipIf(!helm)("is refused on a delivered fixture board, as staging's is: realBoard false, seedFixture true, no fullCopy (AFK-11437)", () => {
    expect(refusal(COPY, "fullCopy=false")).toMatch(/standIns is a full copy's/);
    expect(refusal(COPY, "fullCopy=false", "standIns=false")).toBeNull();
  });
});

// A full copy's device-code run on the stand-in (AFK-11432): it is told the
// door's own origin inside the cluster, and the door passes the stand-in's
// four machine calls without a sign-in, on a board with standIns alone.
describe("a full copy's stand-in for a run (AFK-11432)", () => {
  const docsOf = (out: string) => parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
  const standInRoute = (out: string) => docsOf(out).find((d) => d.kind === "HTTPRoute" && d.metadata.name === "afk-hub-board-stand-in");

  it.skipIf(!helm)("tells the server the board's host on the door's own port, never the port a browser is forwarded on", () => {
    const env = serverEnv(template(COPY));
    expect(env.AFK_BOARD_ORIGIN).toBe("https://afk.localhost:9443");
    expect(env.AFK_STAND_IN_RUN_ORIGIN).toBe("https://afk.localhost");
    expect(serverEnv(template(COPY, "standIns=false")).AFK_STAND_IN_RUN_ORIGIN).toBeUndefined();
    for (const example of ["azure", "aws"]) expect(serverEnv(template(`examples/${example}/hub/values.yaml`)).AFK_STAND_IN_RUN_ORIGIN).toBeUndefined();
  });

  it.skipIf(!helm)("names the CA that signed the copy's door for the stand-in's gateway entry, and none without an installation CA", () => {
    expect(serverEnv(template(COPY)).AFK_STAND_IN_CA_FILE).toBe("/etc/afk-ca/ca.crt");
    expect(serverEnv(template(COPY, "trust.caConfigMap=")).AFK_STAND_IN_CA_FILE).toBeUndefined();
    expect(serverEnv(template(COPY, "standIns=false")).AFK_STAND_IN_CA_FILE).toBeUndefined();
  });

  it.skipIf(!helm)("names the door's own Service for the gateway to dial for the stand-in's host, only beside standIns", () => {
    expect(serverEnv(template(COPY)).AFK_STAND_IN_RUN_ADDRESS).toBe("afk-door.envoy-gateway-system.svc.cluster.local");
    expect(serverEnv(template(COPY, "standIns=false")).AFK_STAND_IN_RUN_ADDRESS).toBeUndefined();
    for (const example of ["azure", "aws"]) expect(serverEnv(template(`examples/${example}/hub/values.yaml`)).AFK_STAND_IN_RUN_ADDRESS).toBeUndefined();
  });

  it.skipIf(!helm)("passes exactly the stand-in's machine calls past sign-in, as nobody, on a board with standIns", () => {
    const out = template(COPY);
    const route = standInRoute(out);
    expect(route.spec.parentRefs).toEqual([{ name: "afk-hub", sectionName: "board" }]);
    expect(route.spec.hostnames).toEqual(["afk.localhost"]);
    expect(route.spec.rules).toHaveLength(2);
    const [rule] = route.spec.rules;
    expect(rule.matches).toEqual([
      { method: "POST", path: { type: "Exact", value: "/stand-in/device-authorization" } },
      { method: "POST", path: { type: "Exact", value: "/stand-in/token" } },
      { method: "GET", path: { type: "Exact", value: "/stand-in/user" } },
      { method: "POST", path: { type: "Exact", value: "/stand-in/nightly" } },
    ]);
    // Its bearer token stays: the stand-in reads it. Nothing names a person of afk's.
    expect(rule.filters[0].requestHeaderModifier).toEqual({ set: [{ name: "x-afk-door", value: "stand-in" }], remove: ["x-afk-door-person", "x-afk-id-token", "cookie"] });
    expect(rule.backendRefs).toEqual([{ name: "afk-hub", port: 2350 }]);
    // No SecurityPolicy signs it in; the board's still covers the board's route alone.
    const policies = docsOf(out).filter((d) => d.kind === "SecurityPolicy");
    expect(policies.flatMap((p) => p.spec.targetRefs.map((t: any) => t.name))).not.toContain("afk-hub-board-stand-in");
    expect(policies.flatMap((p) => p.spec.targetRefs.map((t: any) => t.name))).toContain("afk-hub-board");
    // The door tries the server on it as on every route to it.
    const toServer = docsOf(out).find((d) => d.kind === "BackendTrafficPolicy" && d.metadata.name === "afk-hub-to-server");
    expect(toServer.spec.targetRefs.map((t: any) => t.name)).toContain("afk-hub-board-stand-in");
  });

  it.skipIf(!helm)("passes the stand-in's pages past sign-in for a click op's driver, with its own cookie and nothing of afk's (AFK-11816)", () => {
    const pages = standInRoute(template(COPY)).spec.rules[1];
    expect(pages.matches).toEqual([
      { method: "GET", path: { type: "PathPrefix", value: "/stand-in/" } },
      { method: "POST", path: { type: "PathPrefix", value: "/stand-in/" } },
    ]);
    expect(pages.filters[0].requestHeaderModifier).toEqual({ set: [{ name: "x-afk-door", value: "stand-in" }], remove: ["x-afk-door-person", "x-afk-id-token", "authorization"] });
    expect(pages.backendRefs).toEqual([{ name: "afk-hub", port: 2350 }]);
  });

  it.skipIf(!helm)("renders no such route where standIns is off, so every /stand-in/ path asks for a sign-in", () => {
    expect(standInRoute(template(COPY, "standIns=false"))).toBeUndefined();
    for (const example of ["azure", "aws"]) expect(standInRoute(template(`examples/${example}/hub/values.yaml`))).toBeUndefined();
    expect(standInRoute(template("deploy/local/hub/values.yaml"))).toBeUndefined();
  });
});
