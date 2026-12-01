import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import { Agent, agentImageHeldBecause, agentImageOf, agentImageParts, readConfig, stampAgentImage, stampChartImage, stampedValues, type AgentImageZot, type Kube } from "./agent.mts";
import { COSIGN_TYPE, SIGNATURE_ANNOTATION, SIMPLE_SIGNING, signatureTag } from "./release-verify.mts";

/**
 * The agent's own release image (AFK-4677): stamped into the chart by the
 * agent that packages a release, so the chart holds none of its source, and
 * held in the cell's Zot, every platform, and signed, before an upgrade
 * installs a chart naming it, since nothing syncs it once the old pod goes.
 */

const sha = (b: Buffer | string) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const TAG = "0123456789ab";
const D = (c: string) => `sha256:${c.repeat(64)}`;
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const scratch = () => {
  const d = mkdtempSync(path.join(tmpdir(), "afk-agent-image-"));
  dirs.push(d);
  return d;
};

describe("the agent's image a chart names", () => {
  it("is afk/<image>:<tag>@<digest>, stamped into the one agentImage line of the chart's values, and read back", () => {
    const ref = stampAgentImage("agent", TAG, D("a"));
    expect(ref).toBe(`afk/agent:${TAG}@${D("a")}`);
    expect(agentImageParts(ref)).toEqual({ repository: "afk/agent", tag: TAG, digest: D("a") });
    const values = readFileSync(path.join(__dirname, "../deploy/cell/chart/values.yaml"), "utf8");
    expect(agentImageOf(values)).toBeNull();
    const stamped = stampedValues(values, ref);
    expect(agentImageOf(stamped)).toBe(ref);
    expect(stamped.replace(/^agentImage: .*$/m, 'agentImage: ""')).toBe(values);
    expect(() => stampedValues("chart:\n  version: 1\n", ref)).toThrow(/0 agentImage lines/);
    expect(() => stampAgentImage("../x", TAG, D("a"))).toThrow(/not an image name/);
    expect(() => stampAgentImage("agent", TAG, "sha256:abc")).toThrow(/not a digest/);
    for (const bad of ["afk/agent@" + D("a"), "afk/agent:" + TAG, "other/agent:" + TAG + "@" + D("a"), "zot.x/afk/agent:" + TAG + "@" + D("a")]) expect(agentImageParts(bad), bad).toBeNull();
  });
});

/** A stand-in for the cell's Zot: manifests by repository and reference, blobs held by digest, and what was asked. */
function zotOf(manifests: Record<string, Buffer>, blobs: string[]): AgentImageZot & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    manifest: async (repository, reference) => {
      asked.push(`${repository}:${reference}`);
      return manifests[`${repository}:${reference}`] ?? null;
    },
    held: async (_repository, digest) => blobs.includes(digest),
  };
}

/** An image for two platforms, with an attestation manifest as BuildKit adds one: its index, its tag's manifests and blobs. */
function image() {
  const manifest = (config: string, layers: string[]) =>
    Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.manifest.v1+json", config: { digest: config }, layers: layers.map((digest) => ({ digest })) }));
  const arm = manifest(D("1"), [D("2"), D("3")]);
  const amd = manifest(D("4"), [D("5"), D("3")]);
  const att = manifest(D("6"), [D("7")]);
  const index = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: "application/vnd.oci.image.index.v1+json", manifests: [arm, amd, att].map((m) => ({ digest: sha(m) })) }));
  const manifests = { [`afk/agent:${TAG}`]: index, [`afk/agent:${sha(arm)}`]: arm, [`afk/agent:${sha(amd)}`]: amd, [`afk/agent:${sha(att)}`]: att };
  return { index, arm, amd, manifests, blobs: ["1", "2", "3", "4", "5", "6", "7"].map(D), ref: `afk/agent:${TAG}@${sha(index)}` };
}

describe("whether the cell's Zot can serve the agent's image", () => {
  it("is so only once every manifest the index names, and each of their blobs, is held, asked first by its tag", async () => {
    const i = image();
    const zot = zotOf(i.manifests, i.blobs);
    expect(await agentImageHeldBecause(zot, i.ref)).toBeNull();
    // By the tag first, so Zot syncs it and keeps it by the tag.
    expect(zot.asked[0]).toBe(`afk/agent:${TAG}`);
  });

  it("names what it lacks: the tag, a platform's manifest, any blob of either platform", async () => {
    const i = image();
    expect(await agentImageHeldBecause(zotOf({}, i.blobs), i.ref)).toBe(`afk/agent:${TAG} is not in the cell's Zot`);
    const { [`afk/agent:${sha(i.amd)}`]: _amd, ...noAmd } = i.manifests;
    expect(await agentImageHeldBecause(zotOf(noAmd, i.blobs), i.ref)).toMatch(new RegExp(`afk/agent@${sha(i.amd)}, which .* names, is not in the cell's Zot`));
    for (const missing of ["4", "5", "7"].map(D)) {
      expect(await agentImageHeldBecause(zotOf(i.manifests, i.blobs.filter((b) => b !== missing)), i.ref)).toMatch(new RegExp(`'s blob ${missing} is not in the cell's Zot$`));
    }
  });

  it("refuses a tag whose manifest isn't the pinned digest, or a ref that isn't pinned", async () => {
    const i = image();
    const other = `afk/agent:${TAG}@${D("e")}`;
    expect(await agentImageHeldBecause(zotOf(i.manifests, i.blobs), other)).toBe(`afk/agent:${TAG} is ${sha(i.index)}, not the ${D("e")} the chart names`);
    expect(await agentImageHeldBecause(zotOf(i.manifests, i.blobs), `afk/agent:${TAG}`)).toMatch(/not an agent image by tag and digest/);
  });
});

/** The cell's Zot as the verifier reads it, every artefact named signed by `key` (or none). */
function registryOf(signed: Record<string, string[]>, privateKey: import("node:crypto").KeyObject, manifests: Record<string, Buffer>) {
  const all = { ...manifests };
  const blobs: Record<string, Buffer> = {};
  for (const [repository, digests] of Object.entries(signed)) {
    for (const d of digests) {
      const payload = Buffer.from(JSON.stringify({ critical: { type: COSIGN_TYPE, image: { "docker-manifest-digest": d }, identity: { "docker-reference": repository } }, optional: null }));
      blobs[sha(payload)] = payload;
      const signature = sign("sha256", payload, { key: privateKey, dsaEncoding: "der" }).toString("base64");
      all[`${repository}:${signatureTag(d)}`] = Buffer.from(JSON.stringify({ layers: [{ mediaType: SIMPLE_SIGNING, digest: sha(payload), annotations: { [SIGNATURE_ANNOTATION]: signature } }] }));
    }
  }
  return { manifest: async (repository: string, reference: string) => all[`${repository}:${reference}`] ?? null, blob: async (_r: string, digest: string) => blobs[digest] ?? null };
}

describe("an upgrade to a chart naming the agent's image", () => {
  const cfg = readConfig({
    CELL_NAME: "fixture",
    CELL_NAMESPACE: "afk-cell-fixture",
    HUB_MACHINES: "https://m.test",
    HUB_JOIN: "https://j.test",
    CELL_ZOT_HOST: "zot.fixture.test",
    CELL_CLIENT_ROLE: "r",
    CELL_CHART_VERSION: "0.2.0",
  });
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const pem = publicKey.export({ type: "spki", format: "pem" }).toString();

  /** An agent whose helm stands in: the chart pulled is `chart`, its values name `agentImage`; and the calls it made. */
  function upgrading(o: { agentImage: string | null; zot: AgentImageZot; signed: string[] }) {
    const dir = scratch();
    const helm = path.join(dir, "helm");
    writeFileSync(path.join(dir, "values.yaml"), `chart:\n  version: 0.3.0\nagentImage: ${JSON.stringify(o.agentImage ?? "")}\n`);
    writeFileSync(
      helm,
      `#!/usr/bin/env bash\necho "$*" >> "${dir}/calls"\ncase "$1" in\n  pull) d=""; prev=""; for a in "$@"; do [ "$prev" = --destination ] && d=$a; prev=$a; done; printf chart > "$d/afk-cell-0.3.0.tgz" ;;\n  show) cat "${dir}/values.yaml" ;;\nesac\n`,
    );
    chmodSync(helm, 0o755);
    const pkg = sha("chart");
    const chartManifest = Buffer.from(JSON.stringify({ layers: [{ digest: pkg }] }));
    const agent = new Agent({ ...cfg, releaseKey: pem }, { apply: async (_p: string, b: unknown) => b, get: async () => null, list: async () => [] } as unknown as Kube);
    agent.helm = helm;
    const pin = o.agentImage ? agentImageParts(o.agentImage)?.digest : undefined;
    agent.zotRegistry = (() =>
      registryOf({ "afk/charts/afk-cell": [sha(chartManifest)], "afk/agent": o.signed.map((s) => (s === "pin" ? pin! : s)) }, privateKey, { "afk/charts/afk-cell:0.3.0": chartManifest })) as never;
    agent.zotPull = () => o.zot;
    const calls = () => (existsSync(path.join(dir, "calls")) ? readFileSync(path.join(dir, "calls"), "utf8") : "");
    return { agent, calls, chart: { version: "0.3.0", digest: pkg } };
  }

  it("installs once the image is held and signed", async () => {
    const i = image();
    const { agent, calls, chart } = upgrading({ agentImage: i.ref, zot: zotOf(i.manifests, i.blobs), signed: ["pin"] });
    await agent.upgradeTo(chart);
    expect(calls()).toMatch(/^upgrade /m);
    expect(agent.unsignedRefused).toBeNull();
  });

  it("installs a chart running the bundle without reading the Zot for an image", async () => {
    const zot = zotOf({}, []);
    const { agent, calls, chart } = upgrading({ agentImage: null, zot, signed: [] });
    await agent.upgradeTo(chart);
    expect(calls()).toMatch(/^upgrade /m);
    expect(zot.asked).toEqual([]);
  });

  it.each([
    ["a blob isn't held", (i: ReturnType<typeof image>) => ({ zot: zotOf(i.manifests, i.blobs.slice(1)), ref: i.ref })],
    ["the tag's digest isn't the pin", (i: ReturnType<typeof image>) => ({ zot: zotOf(i.manifests, i.blobs), ref: `afk/agent:${TAG}@${D("e")}` })],
  ])("runs no helm upgrade where %s, and tries again only later", async (_why, make) => {
    const { zot, ref } = make(image());
    const { agent, calls, chart } = upgrading({ agentImage: ref, zot, signed: ["pin"] });
    await agent.upgradeTo(chart);
    expect(calls()).not.toMatch(/^upgrade /m);
    expect(agent.failedUpgrade?.version).toBe("0.3.0");
    expect(agent.unsignedRefused).toBeNull();
  });

  it("runs no helm upgrade where the image is unsigned, and names the chart refused as unsigned in the orders mark", async () => {
    const i = image();
    const { agent, calls, chart } = upgrading({ agentImage: i.ref, zot: zotOf(i.manifests, i.blobs), signed: [D("e")] });
    await agent.upgradeTo(chart);
    expect(calls()).not.toMatch(/^upgrade /m);
    expect(agent.unsignedRefused).toEqual({ version: "0.3.0", why: `afk/agent@${sha(i.index)} carries no signature` });
  });
});

// The chart, where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!helm)("afk-cell as a current agent packages it, and as one a release behind does (AFK-4677)", () => {
  const base = `name: fixture
hub: { machines: https://m.example.test, join: https://j.example.test }
zot: { hostname: zot.fixture.example.test }
`;
  /** The chart as a release packages it, stamped or not, rendered. A hub from before AFK-7337 packs a bundle into the tree, which stamping leaves out. */
  const render = (stamp: boolean, bundle = false, extra = "") => {
    const dir = scratch();
    cpSync(path.join(__dirname, "../deploy/cell/chart"), path.join(dir, "c"), { recursive: true });
    mkdirSync(path.join(dir, "c/files"), { recursive: true });
    if (bundle) writeFileSync(path.join(dir, "c/files/agent.br"), "agent.br");
    const stamped = stamp ? stampChartImage(path.join(dir, "c"), "agent", TAG, { agent: { digest: D("a") } }) : null;
    writeFileSync(path.join(dir, "v.yaml"), `${base}${extra}`);
    const out = execFileSync("helm", ["template", "f", path.join(dir, "c"), "-n", "afk-cell-fixture", "-f", path.join(dir, "v.yaml"), "--set", "part=cell"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    const docs = parseAllDocuments(out).map((d) => d.toJSON()).filter(Boolean);
    return { docs, stamped, files: readdirSync(path.join(dir, "c/files")) };
  };
  const agentOf = (docs: any[]) => docs.find((d) => d.kind === "Deployment" && d.metadata.name === "afk-cell-agent").spec.template.spec;

  it("runs the agent from its image by digest, with none of its source in the chart, where the packaging agent stamped it", () => {
    const { docs, stamped, files } = render(true, true);
    // The bundle an older hub packed into the tree, left out where the agent stamps.
    expect(files).toEqual([]);
    const pod = agentOf(docs);
    const agent = pod.containers.find((c: any) => c.name === "agent");
    expect(agent.image).toBe(`zot.fixture.example.test/afk/agent:${TAG}@${D("a")}`);
    expect(`zot.fixture.example.test/${stamped}`).toBe(agent.image);
    expect(agent.command).toEqual(["node", "/agent/agent.mts"]);
    expect(agent.volumeMounts.map((m: any) => m.mountPath)).not.toContain("/agent");
    expect(pod.initContainers.map((c: any) => c.name)).not.toContain("unpack");
    expect(pod.volumes.map((v: any) => v.name)).not.toEqual(expect.arrayContaining(["source"]));
    expect(pod.volumes.map((v: any) => v.name)).not.toContain("agent");
    expect(docs.find((d) => d.kind === "ConfigMap" && d.metadata.name === "afk-cell-agent")).toBeUndefined();
    expect(docs.find((d) => d.kind === "Deployment" && d.metadata.name === "afk-cell-agent").spec.template.metadata.annotations["checksum/source"]).toBe(createHash("sha256").update(stamped!).digest("hex"));
  });

  it("renders no agent from a chart naming no image, whatever its files/ holds (AFK-7337)", () => {
    expect(() => render(false)).toThrow(/names no agentImage/);
    expect(() => render(false, true)).toThrow(/names no agentImage/);
  });

  it("renders the fence and a take-down from a chart naming no image, as package.sh packages it without AFK_AGENT_IMAGE (AFK-7337)", () => {
    const dir = scratch();
    cpSync(path.join(__dirname, "../deploy/cell/chart"), path.join(dir, "c"), { recursive: true });
    writeFileSync(path.join(dir, "v.yaml"), base);
    const template = (...set: string[]) =>
      parseAllDocuments(execFileSync("helm", ["template", "f", path.join(dir, "c"), "-n", "afk-cell-fixture", "-f", path.join(dir, "v.yaml"), ...set.flatMap((x) => ["--set", x])], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }))
        .map((d) => d.toJSON())
        .filter(Boolean);
    expect(template("part=fence").some((d) => d.kind === "ClusterRole")).toBe(true);
    expect(template("part=cell", "down=1").map((d) => `${d.kind}/${d.metadata.name}`)).toContain("PersistentVolumeClaim/zot-data");
    expect(template("part=cell", "down=2")).toEqual([]);
    expect(() => template("part=cell")).toThrow(/names no agentImage/);
    // package.sh stamps only the image it is handed.
    const pkg = readFileSync(path.join(__dirname, "../deploy/cell/package.sh"), "utf8");
    expect(pkg).toMatch(/^if \[ -n "\$\{AFK_AGENT_IMAGE:-\}" \]; then$/m);
    expect(pkg).not.toMatch(/agent\.br|agent-bundle/);
  });

  it("keeps the verifying webhook clear of the agent's own namespace, which carries no client label", () => {
    const dir = scratch();
    cpSync(path.join(__dirname, "../deploy/cell/chart"), path.join(dir, "c"), { recursive: true });
    const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    writeFileSync(path.join(dir, "v.yaml"), `${base}releaseVerify: { mode: "on", key: ${JSON.stringify(publicKey.export({ type: "spki", format: "pem" }).toString())} }\n`);
    const out = execFileSync("helm", ["template", "f", path.join(dir, "c"), "-n", "afk-cell-fixture", "-f", path.join(dir, "v.yaml"), "--set", "part=fence"], { encoding: "utf8" });
    const docs = parseAllDocuments(out).map((d) => d.toJSON()).filter(Boolean);
    const verify = docs.find((d) => d.kind === "ValidatingWebhookConfiguration");
    expect(verify, "the fence renders the verifying webhook").toBeDefined();
    for (const w of verify.webhooks) expect(w.namespaceSelector.matchExpressions).toContainEqual({ key: "afk.dev-squad.com/client", operator: "Exists" });
    // install.sh labels the agent's namespace with its cell alone.
    expect(readFileSync(path.join(__dirname, "../deploy/cell/install.sh"), "utf8")).toMatch(/label namespace "\$NS" "afk\.dev-squad\.com\/cell=\$CELL_NAME" --overwrite/);
    expect(readFileSync(path.join(__dirname, "../deploy/cell/install.sh"), "utf8")).not.toMatch(/afk\.dev-squad\.com\/client=/);
  });
});
