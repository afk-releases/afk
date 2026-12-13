import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { NODE, docker, sandbox, calico, ca, run, CALICO_CRDS_SHA256, calls, openssl, LOCAL } from "./up.fixture";

// The local sample's Calico (AFK-10529), the terminal behind the
// installation's proxy and the way out for a terminal, run in the sandbox of
// up.fixture.ts, as up.test.ts runs its stop, start and CA renewal
// (AFK-14021). Nothing here reaches a Docker, a cluster or this checkout's
// own .state.

// The sample's CNI (AFK-10529): Calico, never kindnet, whose policy missed pods made after its first sync.
describe("deploy/local's Calico", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const calicoApplied = (sb: { local: string; calls: string }) =>
    calls(sb).some((c) => c.startsWith("kubectl") && c.includes("apply --server-side --force-conflicts -f " + path.join(sb.local, "calico.yaml")));

  it("up.sh makes a cluster without kindnet, over kind's pod range, and installs Calico on it", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    const made = parse(readFileSync(path.join(sb.state, "kind.yaml"), "utf8"));
    expect(made.networking).toEqual({ disableDefaultCNI: true, podSubnet: "10.244.0.0/16" });
    expect(calls(sb)).toContain(`curl -fsSL -o ${calls(sb).find((c) => c.startsWith("curl"))!.split(" ")[3]} https://github.com/projectcalico/calico/releases/download/v3.33.1/crd.projectcalico.org.v1-v3.33.1.tgz`);
    expect(calls(sb).some((c) => c.startsWith("kubectl") && /apply --server-side --force-conflicts -f .*\/crd\.projectcalico\.org\.v1\/templates\/calico$/.test(c))).toBe(true);
    expect(calicoApplied(sb)).toBe(true);
    expect(calls(sb).some((c) => c.includes("rollout status daemonset/calico-node"))).toBe(true);
    // Calico goes in before CoreDNS is waited on, which runs only once pods have a network.
    const at = (re: RegExp) => calls(sb).findIndex((c) => re.test(c));
    expect(at(/calico\.yaml$/)).toBeLessThan(at(/rollout status deployment\/coredns/));
    expect(calls(sb).filter((c) => c === `docker stop ${NODE}`)).toEqual([]);
    expect(r.out).toContain("✓ Calico v3.33.1\n");
    expect(readdirSync(sb.state).filter((f) => f.startsWith("calico."))).toEqual([]);
  });

  it("a rerun of up.sh on a sample made with kindnet moves it to Calico in place, restarting the node once", () => {
    const sb = sandbox({ cluster: true, node: true, kindnet: true });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    const c = calls(sb);
    const at = (s: string) => c.findIndex((x) => x.includes(s));
    expect(at("delete daemonset kindnet")).toBeGreaterThan(c.findIndex((x) => x.endsWith("calico.yaml")));
    expect(at(`docker exec ${NODE} rm -f /etc/cni/net.d/10-kindnet.conflist`)).toBeGreaterThan(at("delete daemonset kindnet"));
    expect(c.filter((x) => x === `docker stop ${NODE}`)).toHaveLength(1);
    expect(c.indexOf(`docker start ${NODE}`)).toBeGreaterThan(c.indexOf(`docker stop ${NODE}`));
    expect(c.filter((x) => x.includes("rollout status daemonset/calico-node"))).toHaveLength(2);
    expect(at("wait --for=condition=Ready node --all")).toBeGreaterThan(c.indexOf(`docker start ${NODE}`));
    // It waits on the pods the restart brought back, after Calico is up again.
    expect(at("get pods --all-namespaces --field-selector=status.phase=Running")).toBeGreaterThan(c.findLastIndex((x) => x.includes("rollout status daemonset/calico-node")));
    expect(r.out).toContain("moving the sample from kindnet to Calico: the node restarts once");
    expect(r.out).toContain("✓ Calico v3.33.1, in kindnet's place");
    // A second rerun finds Calico alone, and restarts nothing.
    writeFileSync(sb.calls, "");
    expect(run(sb, "up.sh").status).toBe(0);
    expect(calls(sb).filter((x) => x === `docker stop ${NODE}` || x.includes("delete daemonset kindnet"))).toEqual([]);
  });

  it("up.sh stops, before the cluster base, where kindnet is still there after the move", () => {
    const sb = sandbox({ cluster: true, node: true, kindnet: true });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.dir, "kindnet-stays"), "");
    const r = run(sb, "up.sh");
    expect(r.status).toBe(1);
    expect(r.out).toContain("kindnet is still in the sample after its move to Calico, so its sessions' egress isn't held");
    expect(calls(sb).some((c) => c.startsWith("install.sh"))).toBe(false);
  });

  it("up.sh refuses a Calico CRD chart whose sha256 isn't the one it pins, and applies nothing of Calico", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.dir, "crds-sum"), "0".repeat(64));
    const r = run(sb, "up.sh");
    expect(r.status).toBe(1);
    expect(r.out).toContain(`crd.projectcalico.org.v1-v3.33.1.tgz hashes ${"0".repeat(64)}, not the ${CALICO_CRDS_SHA256} up.sh names`);
    expect(calls(sb).some((c) => c.startsWith("kubectl") && c.includes("calico"))).toBe(false);
    expect(readdirSync(sb.state).filter((f) => f.startsWith("calico."))).toEqual([]);
  });

  it("up.sh takes Calico's CRD chart from AFK_CHARTS_DIR where it's set, fetching nothing", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const charts = path.join(sb.dir, "charts");
    mkdirSync(charts);
    cpSync(path.join(sb.dir, "calico-crds.tgz"), path.join(charts, "crd.projectcalico.org.v1-v3.33.1.tgz"));
    const r = run(sb, "up.sh", [], { AFK_CHARTS_DIR: charts });
    expect(r.status, r.out).toBe(0);
    expect(calls(sb).filter((c) => c.startsWith("curl") && c.includes("calico"))).toEqual([]);
    expect(calicoApplied(sb)).toBe(true);
  });

  it("calico.yaml pins every image by digest, holds no CRD, and pools kind's pod range with no tunnel", () => {
    const docs = readFileSync(path.join(LOCAL, "calico.yaml"), "utf8").split(/^---$/m).map((d) => parse(d)).filter(Boolean);
    expect(docs.some((d) => d.kind === "CustomResourceDefinition")).toBe(false);
    const images = readFileSync(path.join(LOCAL, "calico.yaml"), "utf8").match(/^\s*image: .*$/gm)!.map((l) => l.trim().slice(7));
    expect(images.length).toBeGreaterThan(0);
    for (const i of images) expect(i).toMatch(/^quay\.io\/calico\/[a-z-]+:v3\.33\.1@sha256:[0-9a-f]{64}$/);
    const node = docs.find((d) => d.kind === "DaemonSet" && d.metadata.name === "calico-node");
    const env = Object.fromEntries(node.spec.template.spec.containers[0].env.map((e: { name: string; value?: string }) => [e.name, e.value]));
    expect(env).toMatchObject({ CALICO_IPV4POOL_CIDR: "10.244.0.0/16", CALICO_IPV4POOL_IPIP: "Never", CALICO_IPV4POOL_VXLAN: "Never" });
  });

  it("a kind copy is handed the same Calico CRD chart up.sh pins", () => {
    const sources = JSON.parse(readFileSync(path.join(LOCAL, "..", "copy", "kind", "sources.json"), "utf8")) as { name: string; sha256: string }[];
    expect(sources.find((s) => s.name === "crd.projectcalico.org.v1-v3.33.1.tgz")?.sha256).toBe(CALICO_CRDS_SHA256);
  });
});

// A person's terminal behind the installation's proxy (AFK-8593): the hub chart's shells.proxyEgress and shells.caBundle.
describe("deploy/local, the terminal behind the installation's proxy", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const shellsValues = (sb: { state: string }) => parse(readFileSync(path.join(sb.state, "hub-values.yaml"), "utf8")).shells;
  it("up.sh lets the terminal reach AFK_PROXY's address and port, and trusts AFK_CA_BUNDLE's certificates alone", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    // A CA of the installation's own, which isn't the sample's.
    const corpKey = path.join(sb.dir, "corp.key");
    const corpPem = path.join(sb.dir, "corp.crt");
    spawnSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", corpKey, "-out", corpPem, "-days", "30", "-subj", "/CN=corp fixture CA"], { cwd: tmpdir() });
    const corpCert = readFileSync(corpPem, "utf8").trim();
    const corp = path.join(sb.dir, "corp-ca.pem");
    writeFileSync(corp, `Bag Attributes: exported\n${corpCert}\n`);
    const r = run(sb, "up.sh", [], { AFK_PROXY: "http://10.20.0.5:3128", AFK_CA_BUNDLE: corp });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("✓ the sample's terminal reaches the proxy at 10.20.0.5:3128");
    const shells = shellsValues(sb);
    expect(shells.proxyEgress).toEqual({ address: "10.20.0.5", port: 3128 });
    // The installation's certificates alone: not the line beside them, and never the sample's own CA from trust.pem.
    expect(shells.caBundle.trim()).toBe(corpCert);
    expect(shells.caBundle).not.toContain(readFileSync(path.join(sb.state, "ca.crt"), "utf8").trim().split("\n")[1]);
    // What the sample already set beside them.
    expect(shells.image.digest).toBe("sha256:5e11");
    expect(shells.nodeSelector).toEqual({ "kubernetes.io/hostname": "afk-local-control-plane" });
  });

  it("up.sh takes the proxy's address from AFK_PROXY_ADDRESS where AFK_PROXY names it by a hostname", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh", [], { AFK_PROXY: "http://proxy.corp.example:8080", AFK_PROXY_ADDRESS: "172.18.0.9" });
    expect(r.status, r.out).toBe(0);
    expect(shellsValues(sb).proxyEgress).toEqual({ address: "172.18.0.9", port: 8080 });
    expect(shellsValues(sb).caBundle).toBeUndefined();
  });

  it("up.sh opens no way for the terminal to a proxy named by a hostname alone, and says so", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh", [], { AFK_PROXY: "http://proxy.corp.example:8080" });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("the sample's terminal reaches proxy.corp.example only where it is at a public address");
    expect(shellsValues(sb).proxyEgress).toBeUndefined();
  });

  it("up.sh trusts AFK_CA_BUNDLE in the terminal with no AFK_PROXY, opening no way", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const corp = path.join(sb.dir, "corp-ca.pem");
    cpSync(path.join(sb.state, "ca.crt"), corp);
    expect(run(sb, "up.sh", [], { AFK_CA_BUNDLE: corp }).status).toBe(0);
    expect(shellsValues(sb).caBundle.trim()).toBe(readFileSync(corp, "utf8").trim());
    expect(shellsValues(sb).proxyEgress).toBeUndefined();
  });

  it("up.sh refuses an AFK_PROXY_ADDRESS that isn't one address", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh", [], { AFK_PROXY: "http://proxy.corp.example:8080", AFK_PROXY_ADDRESS: "10.20.0.0/24" });
    expect(r.status).toBe(1);
    expect(r.out).toContain("AFK_PROXY_ADDRESS is one IPv4 or IPv6 address, the proxy's: not 10.20.0.0/24");
  });

  it("up.sh with no proxy and no CA writes neither into the terminal's values", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    expect(run(sb, "up.sh").status).toBe(0);
    expect(Object.keys(shellsValues(sb))).toEqual(["image", "nodeSelector"]);
  });
});

// A person's terminal on a network whose DNS answers with its egress
// appliance's private address (AFK-10884): its one way out, on 443.
describe("deploy/local's way out for a terminal", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("up.sh gives a person's terminal AFK_LOCAL_EGRESS as its way out, and none where it is unset", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh", [], { AFK_LOCAL_EGRESS: "10.100.0.9" });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("✓ a person's terminal reaches 10.100.0.9 on 443, this machine's way out");
    const values = () => parse(readFileSync(path.join(sb.state, "hub-values.yaml"), "utf8"));
    expect(values().shells).toEqual({ wayOut: "10.100.0.9/32", image: { digest: "sha256:5e11" }, nodeSelector: { "kubernetes.io/hostname": NODE } });
    expect(run(sb, "up.sh").status).toBe(0);
    expect(values().shells.wayOut).toBeUndefined();
  });
});
