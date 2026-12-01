import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";

/**
 * A Do's throwaway copy keeps the keys its board signs with across a
 * redeploy (AFK-9659): its home is an emptyDir (AFK-8179), so the Mac
 * coordinator's key and the design links' key come from a Secret the chart
 * makes once and keeps, copied into the home by an init container at each
 * boot. Integration keeps its keys on its claim, and renders neither.
 */

// The chart, where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const ROOT = path.join(__dirname, "../../..");
const CHART = path.join(ROOT, "deploy/integration/chart");

type Doc = {
  kind?: string;
  metadata?: { name?: string };
  data?: Record<string, string>;
  spec?: { template?: { spec?: { initContainers?: { name: string; command?: string[]; volumeMounts?: { name: string; mountPath: string }[] }[]; volumes?: { name: string; secret?: { secretName: string }; emptyDir?: unknown }[] } } };
};

function rendered(env: string): Doc[] {
  const out = execFileSync(
    "helm",
    [
      "template",
      "afk-integration",
      CHART,
      "-n",
      "devsquad-afk-integration",
      ...[`env=${env}`, "image=hub", "host=integration-afk.cell.afk.example.com", "gateway.name=cell", "gateway.namespace=cell", "cell.runner=runner", "cell.toolchain.image=toolchain", "installWait=25"].flatMap((s) => ["--set", s]),
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  return parseAllDocuments(out).map((d) => d.toJS() as Doc).filter(Boolean);
}

const secretOf = (docs: Doc[]) => docs.find((d) => d.kind === "Secret" && d.metadata?.name === "afk-integration-home-keys");
const hubOf = (docs: Doc[]) => docs.find((d) => d.kind === "Deployment" && d.spec?.template?.spec?.volumes?.some((v) => v.name === "home"))!.spec!.template!.spec!;

describe.skipIf(!helm)("a throwaway copy's home keys in afk's chart (AFK-9659)", () => {
  it("makes the Secret for a copy, and copies both keys into its home before the board starts", () => {
    const docs = rendered("do-copy-081d33c-3fa9");
    const secret = secretOf(docs);
    expect(Object.keys(secret?.data ?? {}).sort()).toEqual(["coordinator.key", "design-links.key"]);
    for (const v of Object.values(secret!.data!)) expect(Buffer.from(v, "base64").toString("utf8")).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    const hub = hubOf(docs);
    expect(hub.volumes!.find((v) => v.name === "home-keys")?.secret?.secretName).toBe("afk-integration-home-keys");
    const inits = hub.initContainers!.map((c) => c.name);
    const keys = hub.initContainers!.find((c) => c.name === "home-keys");
    expect(inits.indexOf("home-keys")).toBeGreaterThanOrEqual(0);
    expect(inits.indexOf("home-keys")).toBeLessThan(inits.indexOf("seed"));
    expect(keys?.volumeMounts).toEqual(expect.arrayContaining([{ name: "home", mountPath: "/data" }, { name: "home-keys", mountPath: "/etc/afk-home-keys", readOnly: true }]));
    const script = keys!.command!.join(" ");
    // Where the board reads them: MAC_SERVICE_ROOT/coordinator.key and DESIGN_LINKS_KEY, under AFK_HOME=/data/afk.
    expect(script).toContain("install -m 600 /etc/afk-home-keys/coordinator.key /data/afk/mac-service/coordinator.key");
    expect(script).toContain("install -m 600 /etc/afk-home-keys/design-links.key /data/afk/design-links.key");
  });

  it("leaves integration's keys on its claim", () => {
    const docs = rendered("integration");
    expect(secretOf(docs)).toBeUndefined();
    const hub = hubOf(docs);
    expect(hub.volumes!.some((v) => v.name === "home-keys")).toBe(false);
    expect(hub.initContainers!.some((c) => c.name === "home-keys")).toBe(false);
  });
});

describe("the home keys' Secret", () => {
  it("is made once and kept, as the cells key is: each key is read back from the Secret already there", () => {
    const tpl = readFileSync(path.join(CHART, "templates/secrets.yaml"), "utf8");
    expect(tpl).toContain(`(lookup "v1" "Secret" $ns "afk-integration-home-keys")`);
    expect(tpl).toContain(`{{ dig "data" "coordinator.key" (randBytes 32 | b64enc) $home }}`);
    expect(tpl).toContain(`{{ dig "data" "design-links.key" (randBytes 32 | b64enc) $home }}`);
  });
});
