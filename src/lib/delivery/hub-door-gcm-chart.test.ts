import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";

// The door's OAuth cookies stay AES-GCM (AFK-4100, CVE-2026-47775). Envoy
// Gateway's default bootstrap sets envoy.reloadable_features.oauth2_use_gcm_encryption
// on and oauth2_legacy_cbc_decrypt_compat off from v1.9.1. An EnvoyProxy with
// spec.bootstrap of type Replace, the default type, drops both, so the door's
// EnvoyProxy sets none, and the pin stays at v1.9.1 or later.
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const ROOT = path.join(__dirname, "../../..");

const render = (values: string, ...set: string[]) => {
  const out = execFileSync(
    "helm",
    ["template", "afk-hub", path.join(ROOT, "deploy/hub/chart"), "-n", "afk", "-f", path.join(ROOT, values), ...set.flatMap((s) => ["--set", s])],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  return parseAllDocuments(out).map((d) => d.toJS()).filter(Boolean) as any[];
};

const doorProxy = (docs: any[]) => docs.find((d) => d.kind === "EnvoyProxy" && d.metadata.name === "afk-hub-door");

// Whether an EnvoyProxy spec leaves the bootstrap's two flags as Envoy Gateway
// sets them: no bootstrap, or a Merge that turns neither back. Replace (or no
// type) and JSONPatch can drop the layer, so they fail.
const keepsGcm = (spec: any) => {
  const bootstrap = spec.bootstrap;
  if (!bootstrap) return true;
  if (bootstrap.type !== "Merge") return false;
  const layers = parseAllDocuments(bootstrap.value ?? "")[0]?.toJS()?.layered_runtime?.layers ?? [];
  return !layers.some((l: any) => {
    const flags = l.static_layer ?? {};
    return flags["envoy.reloadable_features.oauth2_use_gcm_encryption"] === false || flags["envoy.reloadable_features.oauth2_legacy_cbc_decrypt_compat"] === true;
  });
};

// Whether install.sh pins Envoy Gateway at v1.9.1 or later.
const pinKeepsGcm = (install: string) => {
  const pin = install.match(/^ENVOY_GATEWAY_VERSION=v(\d+)\.(\d+)\.(\d+)\s*$/m);
  if (!pin) return false;
  const [major, minor, patch] = pin.slice(1).map(Number);
  return major * 1e6 + minor * 1e3 + patch >= 1 * 1e6 + 9 * 1e3 + 1;
};

describe.skipIf(!helm)("the door keeps Envoy Gateway's GCM bootstrap (AFK-4100)", () => {
  it.each([
    ["an AKS hub", "examples/azure/hub/values.yaml", []],
    ["an EKS hub", "examples/aws/hub/values.yaml", []],
    ["an internal EKS door", "examples/aws/hub/values.yaml", ["door.internal=true"]],
    ["deploy/local", "deploy/local/hub/values.yaml", []],
    ["a pinned copy", "deploy/copy/hub/values.yaml", []],
  ])("on %s", (_, values, set) => {
    const docs = render(values, ...(set as string[]));
    expect(docs.filter((d) => d.kind === "EnvoyProxy").map((d) => d.metadata.name)).toEqual(["afk-hub-door"]);
    const proxy = doorProxy(docs);
    expect(proxy.spec.telemetry.accessLog).toBeDefined();
    expect(keepsGcm(proxy.spec)).toBe(true);
  });

  it("fails a door given a Replace bootstrap, or a Merge that turns either flag back", () => {
    const withBootstrap = (...set: string[]) => doorProxy(render("examples/azure/hub/values.yaml", ...set)).spec;
    expect(keepsGcm(withBootstrap("door.envoyProxy.bootstrap.value=admin: {}"))).toBe(false);
    expect(keepsGcm(withBootstrap("door.envoyProxy.bootstrap.type=Replace", "door.envoyProxy.bootstrap.value=admin: {}"))).toBe(false);
    const layer = (flag: string, on: boolean) => `layered_runtime: {layers: [{name: afk, static_layer: {envoy.reloadable_features.${flag}: ${on}}}]}`;
    expect(keepsGcm({ bootstrap: { type: "Merge", value: layer("oauth2_use_gcm_encryption", false) } })).toBe(false);
    expect(keepsGcm({ bootstrap: { type: "Merge", value: layer("oauth2_legacy_cbc_decrypt_compat", true) } })).toBe(false);
    expect(keepsGcm({ bootstrap: { type: "Merge", value: layer("oauth2_use_gcm_encryption", true) } })).toBe(true);
    expect(keepsGcm({ bootstrap: { type: "JSONPatch", jsonPatches: [] } })).toBe(false);
  });
});

describe("Envoy Gateway's pin (AFK-4100)", () => {
  it("is v1.9.1 or later, whose default bootstrap turns GCM cookies on", () => {
    expect(pinKeepsGcm(readFileSync(path.join(ROOT, "deploy/cluster-base/install.sh"), "utf8"))).toBe(true);
  });

  it("fails v1.9.0, and a pin it can't read", () => {
    expect(pinKeepsGcm("ENVOY_GATEWAY_VERSION=v1.9.0\n")).toBe(false);
    expect(pinKeepsGcm("ENVOY_GATEWAY_VERSION=v1.8.9\n")).toBe(false);
    expect(pinKeepsGcm("ENVOY_GATEWAY_VERSION=v1.10.0\n")).toBe(true);
    expect(pinKeepsGcm("ENVOY_GATEWAY_VERSION=latest\n")).toBe(false);
  });
});
