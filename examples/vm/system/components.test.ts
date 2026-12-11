import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse, parseAllDocuments } from "yaml";

// The one node's system components (AFK-13694): components.json lists each by
// name, digest and system namespace, every digest the pack's own files name
// is one it lists, and every file that names the system namespaces names the
// same ones, so admission, the metadata endpoints' refusal and the install
// can't drift apart.

const DIR = __dirname;
const VM = path.join(DIR, "..");
const read = (f: string) => readFileSync(path.join(VM, f), "utf8");
type Component = { name: string; namespace: string; from: string; images: string[]; binary?: { url: string; sha256: string } };
const components = (JSON.parse(read("system/components.json")) as { components: Component[] }).components;

/** The system namespaces as admission.yaml's first policy names them. */
const admission = parseAllDocuments(read("system/admission.yaml")).map((d) => d.toJS() as any);
const SYSTEM: string[] = admission[0].spec.matchConstraints.namespaceSelector.matchExpressions[0].values;

describe("the node's system components (AFK-13694, criterion 10)", () => {
  it("lists each by name, its images by tag and digest, in a system namespace", () => {
    expect(components.map((c) => c.name)).toEqual(["k3s", "cilium", "coredns", "workload-identity-webhook", "disk-csi-driver", "topolvm", "kata-deploy", "binfmt", "system-upgrade-controller"]);
    for (const c of components) {
      expect(SYSTEM, c.name).toContain(c.namespace);
      expect(c.images.length, c.name).toBeGreaterThan(0);
      for (const i of c.images) expect(i, c.name).toMatch(/^([a-z0-9.-]+\.[a-z]+\/)?[a-z0-9._/-]+:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$/);
    }
    expect(components.find((c) => c.name === "k3s")!.binary!.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("lists every digest the pack's own files name", () => {
    const listed = new Set(components.flatMap((c) => [...c.images.map((i) => i.split("@")[1]), ...(c.binary ? [`sha256:${c.binary.sha256}`] : [])]));
    const files = [...readdirSync(path.join(VM, "system")).filter((f) => /\.(ya?ml|sh)$/.test(f)).map((f) => `system/${f}`), "node/render.sh", "node/install.sh"];
    const named = files.flatMap((f) => [...read(f).matchAll(/sha256:([0-9a-f]{64})/g)].map((m) => ({ f, digest: `sha256:${m[1]}` })));
    expect(named.length).toBeGreaterThan(15);
    // admission.yaml names the cell chart's rootless BuildKit, which a cell's
    // delivery installs, not the pack (AFK-13852).
    const buildkit = (parse(readFileSync(path.join(VM, "../../deploy/cell/chart/values.yaml"), "utf8")) as { images: { buildkit: string } }).images.buildkit;
    expect(read("system/admission.yaml")).toContain(`c.image == "${buildkit}"`);
    expect(named.filter((n) => !listed.has(n.digest) && n.digest !== buildkit.split("@")[1])).toEqual([]);
    // And a bare K3S_SHA256 pin, which install.sh checks the binary by.
    expect(listed).toContain(`sha256:${/^K3S_SHA256=([0-9a-f]{64})$/m.exec(read("node/install.sh"))![1]}`);
  });

  it("names the same system namespaces in every policy, in the metadata endpoints' refusal, in the install and in the cell's closed list", () => {
    for (const d of admission.filter((d) => d.spec.matchConstraints?.namespaceSelector)) {
      expect(d.spec.matchConstraints.namespaceSelector.matchExpressions[0].values, d.metadata.name).toEqual(SYSTEM);
    }
    const network = parseAllDocuments(read("system/network.yaml")).map((d) => d.toJS() as any);
    expect(network.find((d) => d.kind === "CiliumClusterwideNetworkPolicy").spec.endpointSelector.matchExpressions[0].values).toEqual(SYSTEM);
    const installed = /^SYSTEM_NAMESPACES="([^"]+)"$/m.exec(read("system/install.sh"))![1].split(" ");
    expect(installed).toEqual(SYSTEM);
    // The agent is bound in no system namespace, so read_cell reads none (AFK-13694).
    expect((parse(read("cells/example/values.yaml")).systemReads as string[]).filter((ns) => SYSTEM.includes(ns))).toEqual([]);
    const closed = parse(read("cells/example/values.yaml")).sessionsKube.alsoClosed as string[];
    expect(closed).toEqual(SYSTEM.filter((ns) => !ns.startsWith("kube-")));
    const made = parseAllDocuments(read("system/namespaces.yaml")).map((d) => (d.toJS() as any).metadata.name);
    expect(made).toEqual(SYSTEM.filter((ns) => !ns.startsWith("kube-")));
  });

  it("fetches each chart and manifest install.sh names from sources.json, by its sha256", () => {
    const sources = JSON.parse(read("system/sources.json")) as { name: string; url: string; sha256: string }[];
    const named = [...read("system/install.sh").matchAll(/source_file ([a-z0-9.-]+)\)/g)].map((m) => m[1]);
    expect(named.sort()).toEqual(sources.map((s) => s.name).sort());
    for (const s of sources) expect(s.sha256, s.name).toMatch(/^[0-9a-f]{64}$/);
  });
});
