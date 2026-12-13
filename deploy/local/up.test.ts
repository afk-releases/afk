import { cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { NODE, exe, docker, sandbox, crictl, tailscale, ca, run, calls, openssl, pubkey, daysLong, BUILDS, kubelet, V137, LOCAL } from "./up.fixture";

// The local sample's stop, start and CA renewal (AFK-2632), run in a
// scratch copy of deploy/local beside stand-ins for the install scripts it
// calls, and for docker, kind, kubectl and helm, which record every call.
// openssl is the real one, so the CA is really signed. The sandbox and its
// stand-ins are up.fixture.ts's, which up-board, up-network and
// up-sizing.test.ts share (AFK-14021). Nothing here reaches a Docker, a
// cluster or this checkout's own .state.

describe("deploy/local", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("up.sh --start starts a stopped node and waits for the sample, building and upgrading nothing", () => {
    const sb = sandbox({ cluster: true, node: false });
    dir = sb.dir;
    ca(sb, 300);
    const before = readFileSync(path.join(sb.state, "ca.crt"), "utf8");
    const r = run(sb, "up.sh", ["--start"]);
    expect(r.status, r.out).toBe(0);
    expect(calls(sb)).toContain(`docker start ${NODE}`);
    expect(calls(sb).filter((c) => BUILDS.test(c))).toEqual([]);
    for (const wait of ["pod/openbao-0", "cluster.postgresql.cnpg.io/afk-pg", "deployment/zot", "deployment/afk-hub", "deployment/afk-cell-agent"]) {
      expect(calls(sb).some((c) => c.startsWith("kubectl") && c.includes(wait))).toBe(true);
    }
    expect(calls(sb)).toContain(`check.sh ${path.join(sb.local, "cells", "local")} joined`);
    expect(r.out).toContain("local sample is back");
    expect(r.out).not.toContain("Renewing");
    expect(readFileSync(path.join(sb.state, "ca.crt"), "utf8")).toBe(before);
  });

  it("up.sh --start leaves a running node alone", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh", ["--start"]);
    expect(r.status, r.out).toBe(0);
    expect(calls(sb).filter((c) => c.startsWith("docker start"))).toEqual([]);
  });

  it("up.sh --start with no sample refuses, and says to run up.sh", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    const r = run(sb, "up.sh", ["--start"]);
    expect(r.status).toBe(1);
    expect(r.out).toContain(`there's no sample here to start: run ${path.join(sb.local, "up.sh")} to make one`);
    expect(calls(sb).filter((c) => /^docker (start|cp|exec)|^kubectl/.test(c) || BUILDS.test(c))).toEqual([]);
  });

  it("up.sh takes no other argument", () => {
    const sb = sandbox({ cluster: true });
    dir = sb.dir;
    const r = run(sb, "up.sh", ["--stop"]);
    expect(r.status).toBe(2);
    expect(r.out).toContain("usage:");
  });

  it("up.sh --start re-signs a CA within 30 days of its end with the same key, and says to trust it again", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 10);
    const crt = path.join(sb.state, "ca.crt");
    const key = pubkey(crt);
    const r = run(sb, "up.sh", ["--start"]);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("Renewing the sample's CA");
    expect(daysLong(crt)).toBeGreaterThan(360);
    expect(pubkey(crt)).toBe(key);
    // openssl 3 writes "CN = …", openssl 4 "CN=…".
    expect(openssl("x509", "-in", crt, "-noout", "-subject")).toMatch(/^subject=CN ?= ?afk local sample CA$/);
    expect(openssl("x509", "-in", crt, "-noout", "-ext", "nameConstraints")).toContain("DNS:afk.localhost");
    // The cluster's issuer, the node and the pods' trust all take the new one.
    expect(readFileSync(path.join(sb.dir, "secret.crt"), "utf8")).toBe(readFileSync(crt, "utf8"));
    expect(calls(sb)).toContain(`docker cp ${crt} ${NODE}:/usr/local/share/ca-certificates/afk-local.crt`);
    for (const ns of ["afk", "dex", "afk-cell-local"]) {
      expect(calls(sb).some((c) => c.includes(`-n ${ns} create configmap afk-local-ca`))).toBe(true);
    }
    expect(r.out).toContain(`Its CA was renewed: trust ${crt} again`);
    // The key went no further than a file deleted straight after.
    expect(readdirSync(sb.state).filter((f) => f.startsWith("ca.key") || f.endsWith(".new"))).toEqual([]);
    expect(calls(sb).filter((c) => BUILDS.test(c))).toEqual([]);
  });

  it("up.sh re-signs a CA due for renewal too, before it upgrades the sample", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 10);
    const crt = path.join(sb.state, "ca.crt");
    const key = pubkey(crt);
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(daysLong(crt)).toBeGreaterThan(360);
    expect(pubkey(crt)).toBe(key);
    expect(r.out).toContain(`Its CA was renewed: trust ${crt} again`);
    expect(calls(sb)).toContain("images.sh ");
  });

  it("up.sh leaves a CA with more than 30 days left as it is", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 40);
    const before = readFileSync(path.join(sb.state, "ca.crt"), "utf8");
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(readFileSync(path.join(sb.state, "ca.crt"), "utf8")).toBe(before);
    expect(r.out).not.toContain("renewed");
  });

  it("stop.sh stops the node and the builder, and keeps everything", () => {
    const sb = sandbox({ cluster: true, node: true, builder: true });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "stop.sh");
    expect(r.status, r.out).toBe(0);
    expect(calls(sb)).toContain(`docker stop -t 120 ${NODE}`);
    expect(calls(sb)).toContain("docker stop builder-id");
    expect(calls(sb).filter((c) => /^kind delete|^docker (rm|rmi|volume|buildx rm)/.test(c))).toEqual([]);
    expect(existsSync(path.join(sb.state, "ca.crt"))).toBe(true);
    expect(existsSync(path.join(sb.state, "openbao-init.txt"))).toBe(true);
    // And up.sh --start brings it back.
    const back = run(sb, "up.sh", ["--start"]);
    expect(back.status, back.out).toBe(0);
    expect(calls(sb)).toContain(`docker start ${NODE}`);
  });

  it("stop.sh with no sample refuses", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    const r = run(sb, "stop.sh");
    expect(r.status).toBe(1);
    expect(r.out).toContain("there's no sample here to stop");
  });

  // A network whose DNS answers with its egress appliance's private address (AFK-6948).
  it("up.sh takes AFK_LOCAL_EGRESS out of the cell's denied ranges, keeping the rest of its range denied", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh", [], { AFK_LOCAL_EGRESS: "10.100.0.9" });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("✓ the cell's pods reach 10.100.0.9, this machine's way out");
    const deny = readFileSync(path.join(sb.state, "cell-values.yaml"), "utf8").match(/^ {2}denyCidrs: \[(.*)\]$/m)?.[1].split(", ");
    expect(deny).toEqual(["10.244.0.0/16", "10.96.0.0/14", "10.100.0.0/29", "10.100.0.8/32", "10.100.0.10/31", "10.100.0.12/30", "10.100.0.16/28", "10.100.0.32/27", "10.100.0.64/26", "10.100.0.128/25", "10.100.1.0/24", "10.100.2.0/23", "10.100.4.0/22", "10.100.8.0/21", "10.100.16.0/20", "10.100.32.0/19", "10.100.64.0/18", "10.100.128.0/17", "10.101.0.0/16", "10.102.0.0/15", "10.104.0.0/13", "169.254.169.254/32"]);
  });

  it.each(["10.100.0.0/16", "999.1.1.1"])("up.sh refuses an AFK_LOCAL_EGRESS of %s, which isn't one IPv4 address, before its first step", (egress) => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh", [], { AFK_LOCAL_EGRESS: egress });
    expect(r.status).toBe(2);
    expect(r.out).toContain(`AFK_LOCAL_EGRESS is one IPv4 address: not ${egress}`);
    expect(r.out).not.toContain("Traceback");
    expect(r.out).not.toContain("== ");
  });

  // A company proxy at an address inside kind's ranges (AFK-3799), which the cell's gateway, Zot and BuildKit chain through.
  const denied = (sb: { state: string }) =>
    readFileSync(path.join(sb.state, "cell-values.yaml"), "utf8").match(/^ {2}denyCidrs: \[(.*)\]$/m)?.[1].split(", ");
  it("up.sh takes AFK_PROXY's address out of the cell's denied ranges where one holds it", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh", [], { AFK_PROXY: "http://10.244.255.254:8080" });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("✓ the cell's pods reach 10.244.255.254, the installation's proxy");
    expect(denied(sb)).toEqual(["10.244.0.0/17", "10.244.128.0/18", "10.244.192.0/19", "10.244.224.0/20", "10.244.240.0/21", "10.244.248.0/22", "10.244.252.0/23", "10.244.254.0/24", "10.244.255.0/25", "10.244.255.128/26", "10.244.255.192/27", "10.244.255.224/28", "10.244.255.240/29", "10.244.255.248/30", "10.244.255.252/31", "10.244.255.255/32", "10.96.0.0/12", "169.254.169.254/32"]);
  });

  it.each([
    ["a name", "http://proxy.corp.example:3128"],
    ["an address outside them", "http://172.18.0.1:8080"],
  ])("up.sh leaves the cell's denied ranges as they are for an AFK_PROXY at %s", (_, proxy) => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh", [], { AFK_PROXY: proxy });
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toContain("the installation's proxy");
    expect(denied(sb)).toEqual(["10.244.0.0/16", "10.96.0.0/12", "169.254.169.254/32"]);
  });

  it("up.sh takes AFK_PROXY's address and AFK_LOCAL_EGRESS out together, each from the range that holds it", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh", [], { AFK_PROXY: "http://10.244.255.254:8080", AFK_LOCAL_EGRESS: "10.100.0.9" });
    expect(r.status, r.out).toBe(0);
    const deny = denied(sb) ?? [];
    expect(deny).toContain("10.244.255.252/31");
    expect(deny).toContain("10.100.0.8/32");
    expect(deny).not.toContain("10.244.0.0/16");
    expect(deny).not.toContain("10.96.0.0/12");
  });

  it("a rerun of up.sh keeps the sizing, and leaves the rest of the cell's values as values.yaml has them", () => {
    const sb = sandbox({ cluster: true, node: true, vm: "25769803776 8" });
    dir = sb.dir;
    ca(sb, 300);
    expect(run(sb, "up.sh").status).toBe(0);
    const first = readFileSync(path.join(sb.state, "cell-values.yaml"), "utf8");
    expect(run(sb, "up.sh").status).toBe(0);
    expect(readFileSync(path.join(sb.state, "cell-values.yaml"), "utf8")).toBe(first);
    const values = readFileSync(path.join(sb.local, "cells", "local", "values.yaml"), "utf8");
    const unsized = (v: string) => v.replace(/^(sessions:\n {2}memory: ).*$/m, "$1");
    expect(unsized(first)).toBe(unsized(values));
  });

  // A person's terminal in the sample (AFK-8591): up.sh fills the shell
  // image's digest beside the hub's, on the one node, and counts its pod.
  it("up.sh fills the shell image's digest in the hub's values, naming the sample's one node for it", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    expect(run(sb, "up.sh").status).toBe(0);
    const values = parse(readFileSync(path.join(sb.state, "hub-values.yaml"), "utf8"));
    expect(values.shells).toEqual({ image: { digest: "sha256:5e11" }, nodeSelector: { "kubernetes.io/hostname": NODE } });
    expect(readFileSync(path.join(sb.state, "hub-values.yaml"), "utf8")).not.toMatch(/__[A-Z]+_[A-Z_]+__/);
  });

  it("the hub chart's own default names no node for shell pods: only the sample's values do", () => {
    const chart = parse(readFileSync(path.join(LOCAL, "..", "hub", "chart", "values.yaml"), "utf8"));
    expect(chart.shells.nodeSelector).toEqual({});
    expect(chart.shells.image.digest).toBe("");
  });

  it("up.sh counts one shell pod's memory request, as podSpec asks for it, among the sample's own parts", () => {
    const pods = readFileSync(path.join(LOCAL, "..", "..", "src", "lib", "shell-pods", "pods.ts"), "utf8");
    expect(pods).toMatch(/requests: \{ cpu: "50m", memory: "256Mi"/);
    expect(pods).not.toMatch(/priorityClassName/);
    // 9690 MiB the version matrix read on the node before the terminal (AFK-6901), its 256 MiB, the server's limit raised by
    // 1 GiB (AFK-10249), and Calico's 192 and 96 MiB in place of kindnet's 50 (AFK-10529).
    expect(readFileSync(path.join(LOCAL, "up.sh"), "utf8")).toContain(`BASE_MIB, CONVERSATION_MIB = ${9690 + 256 + 1024 - 50 + 192 + 96}, 1536`);
  });

  it("a rerun of up.sh on a sample made before the terminal installs the hub with it, with nothing done by hand", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    // What up.sh filled before AFK-8591: no shells at all.
    writeFileSync(path.join(sb.state, "hub-values.yaml"), "name: local\nimage:\n  digest: sha256:00\n");
    expect(run(sb, "up.sh").status).toBe(0);
    expect(parse(readFileSync(path.join(sb.state, "hub-values.yaml"), "utf8")).shells.image.digest).toBe("sha256:5e11");
    const made = calls(sb);
    const install = made.findIndex((c) => c.startsWith("install.sh") && c.endsWith(path.join(sb.local, "hub")));
    expect(install).toBeGreaterThan(made.indexOf("images.sh"));
    expect(made.indexOf("images.sh push")).toBeGreaterThan(install);
  });

  it("up.sh stamps the cell's chart with the agent's image images.sh built, and hands the cell's install a builder file in its own state (AFK-7337)", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    expect(run(sb, "up.sh").status).toBe(0);
    const made = calls(sb);
    const after = (script: string) => made[made.findIndex((c) => c.startsWith(script)) + 1];
    expect(after("package.sh")).toBe("  AFK_AGENT_IMAGE=afk/agent:abc@sha256:a6e AFK_CELL_ZOT_BUILDER_FILE=");
    expect(after(`install.sh ${path.join(sb.local, "cells/local")}`)).toBe(`  AFK_AGENT_IMAGE=afk/agent:abc@sha256:a6e AFK_CELL_ZOT_BUILDER_FILE=${sb.state}/zot-builder`);
  });

  // The node's images (AFK-10028), as crictl lists them on a sample made
  // before: last commit's hub and toolchain, unused; this commit's hub, run;
  // kind's preloaded helper and its pinned pause image; and an image named
  // both on a Zot and on Docker Hub.
  it("a rerun of up.sh removes the node's unused images from the Zots, and keeps kind's and any in use", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const image = (id: string, tags: string[], extra: Record<string, unknown> = {}) => ({ id, repoTags: tags, repoDigests: [], size: String(2 ** 30), ...extra });
    writeFileSync(path.join(sb.dir, "crictl-images.json"), JSON.stringify({ images: [
      image("sha256:oldhub", [], { repoDigests: ["zot.afk.localhost/afk/hub@sha256:aa"] }),
      image("sha256:oldtool", ["zot.local.afk.localhost:443/afk/default:abc000"]),
      image("sha256:newhub", [], { repoDigests: ["zot.afk.localhost/afk/hub@sha256:bb"] }),
      image("sha256:newrunner", ["zot.local.afk.localhost/afk/runner:abc123"]),
      image("sha256:helper", ["docker.io/kindest/local-path-helper:v20250930"]),
      image("sha256:pause", ["registry.k8s.io/pause:3.10"], { pinned: true }),
      image("sha256:both", ["zot.afk.localhost/afk/shell:abc000", "docker.io/library/busybox:1"]),
    ] }));
    // One container by the image's id, one by the name it was pulled by.
    writeFileSync(path.join(sb.dir, "crictl-ps.json"), JSON.stringify({ containers: [
      { imageRef: "sha256:newhub", image: { image: "sha256:newhub" } },
      { imageRef: "", image: { image: "zot.local.afk.localhost/afk/runner:abc123" } },
    ] }));
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    const made = calls(sb);
    // One removal each, each with room past crictl's 2 s default for
    // containerd's garbage collection.
    expect(made.filter((c) => c.startsWith("crictl ") && c.includes(" rmi "))).toEqual(["crictl --timeout 120s rmi sha256:oldhub", "crictl --timeout 120s rmi sha256:oldtool"]);
    expect(made.findIndex((c) => c.startsWith("crictl ") && c.includes(" rmi "))).toBeGreaterThan(made.findIndex((c) => c.startsWith("check.sh")));
    expect(r.out).toContain("✓ removed 2 unused images from the Zots, 2.0 GiB");
    expect(r.out).not.toContain("kept");
    expect(readdirSync(sb.state).filter((f) => f.startsWith("node-"))).toEqual([]);
  });

  // A removal that misses its deadline (AFK-10666), and one containerd
  // finished after crictl gave up on it, which the node no longer lists.
  it("a rerun of up.sh counts only what went, keeps what it can't remove, and still serves the tailnet and ends on its banner", () => {
    const sb = sandbox({ cluster: true, node: true, tailnet: {} });
    dir = sb.dir;
    ca(sb, 300);
    const image = (id: string, size: number) => ({ id, repoTags: [`zot.afk.localhost/afk/hub:${id.slice(7)}`], repoDigests: [], size: String(size) });
    writeFileSync(path.join(sb.dir, "crictl-images.json"), JSON.stringify({ images: [
      image("sha256:a", 2 ** 30), image("sha256:stuck", 2 ** 32), image("sha256:late", 2 ** 31),
    ] }));
    writeFileSync(path.join(sb.dir, "rmi-fails"), "sha256:stuck\n");
    writeFileSync(path.join(sb.dir, "rmi-late"), "sha256:late\n");
    const r = run(sb, "up.sh", [], { AFK_LOCAL_TAILNET: "1" });
    expect(r.status, r.out).toBe(0);
    const made = calls(sb);
    expect(made.filter((c) => c.startsWith("crictl ") && c.includes(" rmi "))).toEqual(["sha256:a", "sha256:stuck", "sha256:late"].map((id) => `crictl --timeout 120s rmi ${id}`));
    expect(r.out).toContain("✓ removed 2 unused images from the Zots, 3.0 GiB");
    expect(r.out).toContain("kept 1 unused images from the Zots that couldn't be removed: the next up.sh tries them again");
    expect(made.findIndex((c) => c.startsWith("tailscale serve --bg"))).toBeGreaterThan(made.findIndex((c) => c.startsWith("crictl ") && c.includes(" rmi ")));
    expect(r.out).toContain("✓ afk's local sample is up");
    expect(readdirSync(sb.state).filter((f) => f.startsWith("node-"))).toEqual([]);
  });

  it("a rerun of up.sh with nothing left unused on the node removes nothing", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(calls(sb).filter((c) => c.startsWith("crictl ") && c.includes(" rmi "))).toEqual([]);
    expect(r.out).toContain("✓ no image from the Zots is left unused on the node");
  });

  // A network that re-signs TLS with no proxy to name (AFK-3817): AFK_CA_BUNDLE alone.
  it("up.sh takes AFK_CA_BUNDLE with no AFK_PROXY, and has the cell trust it going straight out", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const corp = path.join(sb.dir, "corp-ca.pem");
    cpSync(path.join(sb.state, "ca.crt"), corp);
    const r = run(sb, "up.sh", [], { AFK_CA_BUNDLE: corp });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("with no proxy");
    const values = readFileSync(path.join(sb.state, "cell-values.yaml"), "utf8");
    expect(values).toMatch(/\nupstream:\n {2}caConfigMap: afk-install-ca\n/);
    expect(values).not.toContain("proxy:");
    expect(readFileSync(path.join(sb.state, "hub-values.yaml"), "utf8")).not.toMatch(/^proxy:/m);
    const made = calls(sb);
    expect(made.some((c) => c.startsWith("kubectl") && c.includes("create configmap afk-install-ca"))).toBe(true);
    expect(made.some((c) => c.startsWith("docker cp") && c.endsWith(`${NODE}:/usr/local/share/ca-certificates/afk-install.crt`))).toBe(true);
  });

  it("up.sh still refuses an AFK_CA_BUNDLE that isn't PEM certificates", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const junk = path.join(sb.dir, "junk.pem");
    writeFileSync(junk, "not a certificate\n");
    const r = run(sb, "up.sh", [], { AFK_CA_BUNDLE: junk });
    expect(r.status).toBe(1);
    expect(r.out).toContain("isn't a file of PEM certificates");
  });

  it("up.sh with no proxy and no CA gives the cell no upstream", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    expect(run(sb, "up.sh").status).toBe(0);
    expect(readFileSync(path.join(sb.state, "cell-values.yaml"), "utf8")).not.toContain("upstream:");
    expect(calls(sb).some((c) => c.includes("afk-install-ca"))).toBe(false);
  });

  it("down.sh still deletes the cluster and .state", () => {
    const sb = sandbox({ cluster: true, node: false });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "down.sh");
    expect(r.status, r.out).toBe(0);
    expect(calls(sb)).toContain("kind delete cluster --name afk-local");
    expect(existsSync(sb.state)).toBe(false);
  });

  // What only a build needs (AFK-8549): each stops a plain up.sh before its first step.
  const WHAT_YOU_NEED = "see docs/INSTALL-local.md's What you need";
  const stoppedBeforeFirstStep = (sb: { calls: string }, r: { status: number | null; out: string }) => {
    expect(r.status).toBe(1);
    expect(r.out).not.toContain("== ");
    expect(calls(sb).filter((c) => /^(kind|kubectl|helm|openssl)|^docker (info|run|start|cp|exec)/.test(c) || BUILDS.test(c))).toEqual([]);
  };

  it("up.sh stops before its first step where Docker's buildx plugin isn't installed", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    writeFileSync(path.join(sb.dir, "no-buildx"), "");
    const r = run(sb, "up.sh");
    stoppedBeforeFirstStep(sb, r);
    expect(r.out).toContain(`Docker's buildx plugin isn't installed: ${WHAT_YOU_NEED}`);
  });

  it("up.sh asks for no node, since nothing the sample runs here needs one since package.sh stopped packing the agent (AFK-7337)", () => {
    expect(readFileSync(path.join(LOCAL, "up.sh"), "utf8")).not.toMatch(/command -v node|process\.features\.typescript/);
  });

  it("up.sh --start checks for no buildx, since it builds nothing", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    writeFileSync(path.join(sb.dir, "no-buildx"), "");
    ca(sb, 300);
    const r = run(sb, "up.sh", ["--start"]);
    expect(r.status, r.out).toBe(0);
  });

  it("up.sh, run under a terminal, hands cells.py OpenBao's two recovery keys through --keys-stdin", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    // init.py's output: three keys, of which the threshold's two go to cells.py.
    writeFileSync(path.join(sb.state, "openbao-init.txt"), "Recovery keys:\n  1. key-one\n  2. key-two\n  3. key-three\n");
    // A pseudo-terminal of its own, as a person's: getpass would read it and wait there, not the pipe.
    const pty = `import os, pty, sys\nsys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))`;
    const r = spawnSync("python3", ["-I", "-c", pty, "bash", path.join(sb.local, "up.sh")], {
      cwd: sb.dir,
      encoding: "utf8",
      timeout: 60_000,
      stdio: ["ignore", "pipe", "pipe"],
      env: { HOME: sb.dir, PATH: `${path.join(sb.dir, "bin")}:${process.env.PATH}`, NODE_ENV: "test" },
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(calls(sb)).toContain("cells.py --context kind-afk-local --keys-stdin");
    expect(readFileSync(path.join(sb.dir, "keys"), "utf8")).toBe("key-one\nkey-two\n");
    expect(r.stdout).not.toContain("Recovery key");
  });

  it("a command that fails in up.sh, inside a function included, prints its line and the command", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.dir, "helm-fails"), "");
    const r = run(sb, "up.sh");
    expect(r.status).toBe(1);
    // Dex's install, through the function h.
    const line = readFileSync(path.join(sb.local, "up.sh"), "utf8").split("\n").findIndex((l) => l.startsWith('h() { helm')) + 1;
    expect(r.out).toContain(`✗ up.sh:${line}: helm --kube-context "$CTX" "$@"`);
  });

  // Over the tailnet (AFK-8589).
  const NAME = "mac.tail1234.ts.net";
  const SERVES = ["443 https+insecure://127.0.0.1:9443", "8443 https+insecure://127.0.0.1:5556", "5556 https+insecure://127.0.0.1:5556"];
  const tsCalls = (sb: { calls: string }) => calls(sb).filter((c) => c.startsWith("tailscale"));
  const served = SERVES.map((s) => `tailscale serve --bg --https=${s}`);
  const off = ["443", "8443", "5556"].map((p) => `tailscale serve --https=${p} off`);
  const dexInstalls = (sb: { calls: string }) => calls(sb).filter((c) => c.startsWith("helm") && c.includes("upgrade --install dex"));

  it("up.sh with AFK_LOCAL_TAILNET=1 serves the sample on the Mac's tailnet name, through Serve alone", () => {
    const sb = sandbox({ cluster: true, node: true, tailnet: {} });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh", [], { AFK_LOCAL_TAILNET: "1" });
    expect(r.status, r.out).toBe(0);
    expect(tsCalls(sb)).toEqual(["tailscale status --json", "tailscale serve status --json", ...served]);
    expect(readFileSync(path.join(sb.state, "tailnet"), "utf8").trim()).toBe(NAME);
    expect(dexInstalls(sb)).toHaveLength(1);
    expect(dexInstalls(sb)[0]).toContain(`--set-string tailnet=${NAME}`);
    // The board and designs at the name too, each on a listener that takes Serve's hop with no SNI, and the
    // browser's sign-in at Dex there; this Mac keeps its own names, and Dex's on the door (AFK-8628).
    // Machines, join and Zot, the issuer and the token endpoint stay.
    const hub = readFileSync(path.join(sb.state, "hub-values.yaml"), "utf8");
    expect(hub).toContain("  board: afk.localhost\n");
    expect(hub).toContain("  designs: designs.afk.localhost\n");
    expect(hub).toContain("  authorizationEndpoint: https://dex.afk.localhost:5556/dex/auth\n");
    expect(hub).toContain("  issuer: https://dex.afk.localhost:5556/dex\n");
    expect(hub).toContain("  tokenEndpoint: https://dex.afk.localhost:5556/dex/token\n");
    expect(hub).toContain(
      `  port: 9443\n  alias:\n    name: ${NAME}\n    designsPort: 8443\n    authorizationEndpoint: https://${NAME}:5556/dex/auth\n` +
        "  extraListeners:\n    - { name: dex, hostname: dex.afk.localhost, port: 8443 }\n",
    );
    expect(hub).toMatch(/- \{ port: 443, nodePort: 30443 \}\n +- \{ port: 8443, nodePort: 30556 \}\n/);
    expect(r.out).toContain("and at https://afk.localhost:9443 on this Mac");
    expect(r.out).toContain(`open https://${NAME} and sign in`);
  });

  it("up.sh without the setting never calls tailscale, and leaves the hub's values as values.yaml has them", () => {
    const sb = sandbox({ cluster: true, node: true, tailnet: {} });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(tsCalls(sb)).toEqual([]);
    expect(dexInstalls(sb)).toEqual(["helm --kube-context kind-afk-local upgrade --install dex " + path.join(sb.local, "dex") + " --namespace dex --wait --timeout 5m --reset-values --set priorityClassName=afk-platform -f " + path.join(sb.state, "dex-people.yaml")]);
    const hub = readFileSync(path.join(sb.state, "hub-values.yaml"), "utf8");
    expect(hub).toContain("  board: afk.localhost\n");
    expect(hub).not.toContain("listeners:");
    expect(r.out).toContain("open https://afk.localhost:9443 and sign in");
  });

  it.each([
    ["Funnel is on for the name", { funnel: true }, `Funnel is on for ${NAME}:443`],
    ["the tailnet issues no HTTPS certificates", { https: false }, "Turn on HTTPS Certificates at https://login.tailscale.com/admin/dns"],
    ["Tailscale isn't running", { running: false }, "Tailscale is Stopped on this Mac"],
  ])("up.sh with AFK_LOCAL_TAILNET=1 stops before its first step where %s", (_, t, says) => {
    const sb = sandbox({ cluster: true, node: true, tailnet: t });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh", [], { AFK_LOCAL_TAILNET: "1" });
    expect(r.status).toBe(1);
    expect(r.out).toContain(says);
    expect(r.out).not.toContain("== ");
    expect(calls(sb).filter((c) => /^(kind|kubectl|helm)|^docker (info|start|cp|exec)/.test(c) || BUILDS.test(c))).toEqual([]);
    expect(tsCalls(sb).filter((c) => c.startsWith("tailscale serve --"))).toEqual([]);
  });

  it("up.sh without the setting switches a tailnet sample back: Serve's settings off, and Dex on its port once the door gives it up", () => {
    const sb = sandbox({ cluster: true, node: true, tailnet: {} });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.state, "tailnet"), `${NAME}\n`);
    writeFileSync(path.join(sb.dir, "door-holds-dex"), "");
    // The hub's upgrade drops the door's tailnet listener, and with it Dex's port.
    exe(path.join(sb.dir, "deploy", "hub", "install.sh"), `echo "hub install.sh $*" >> "${sb.calls}"\nrm -f "${path.join(sb.dir, "door-holds-dex")}"`);
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(tsCalls(sb)).toEqual(off);
    expect(existsSync(path.join(sb.state, "tailnet"))).toBe(false);
    const dex = dexInstalls(sb);
    expect(dex).toHaveLength(2);
    expect(dex[0]).toContain("--set nodePort=0");
    // Helm would otherwise reuse nodePort=0 from the first, leaving Dex with no port.
    for (const d of dex) expect(d).toContain("--reset-values");
    expect(dex[1]).not.toMatch(/nodePort|tailnet/);
    const order = calls(sb);
    const hub = order.findIndex((c) => c.startsWith("hub install.sh"));
    expect(order.indexOf(dex[0])).toBeLessThan(hub);
    expect(hub).toBeLessThan(order.lastIndexOf(dex[1]));
    expect(r.out).toContain("open https://afk.localhost:9443 and sign in");
  });

  // Dex and kind's volume provisioner in the bundle's class with the rest (AFK-10872).
  const provisionerPatch = (sb: { calls: string }) =>
    calls(sb).filter((c) => c.startsWith("kubectl") && c.includes("-n local-path-storage patch deployment local-path-provisioner"));

  it("up.sh puts Dex and the volume provisioner in afk-platform, after the cluster base makes it", () => {
    const sb = sandbox({ cluster: true, node: true, tailnet: {} });
    dir = sb.dir;
    ca(sb, 300);
    expect(readFileSync(path.join(sb.local, "hub", "hub.env"), "utf8")).not.toContain("AFK_PLATFORM_PRIORITY");
    writeFileSync(path.join(sb.state, "tailnet"), `${NAME}\n`);
    writeFileSync(path.join(sb.dir, "door-holds-dex"), "");
    exe(path.join(sb.dir, "deploy", "hub", "install.sh"), `echo "hub install.sh $*" >> "${sb.calls}"\nrm -f "${path.join(sb.dir, "door-holds-dex")}"`);
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    const dex = dexInstalls(sb);
    expect(dex).toHaveLength(2);
    for (const d of dex) expect(d).toContain("--set priorityClassName=afk-platform");
    expect(dex[0]).toContain("--set nodePort=0");
    const patch = provisionerPatch(sb);
    expect(patch).toHaveLength(1);
    expect(patch[0]).toContain(`-p {"spec":{"template":{"spec":{"priorityClassName":"afk-platform"}}}}`);
    const order = calls(sb);
    expect(order.findIndex((c) => c.startsWith("install.sh") && c.includes("hub"))).toBeLessThan(order.indexOf(patch[0]));
  });

  it("up.sh names the class on Dex and the volume provisioner whatever the shell's AFK_PLATFORM_PRIORITY, which nothing reads (AFK-10893)", () => {
    const sb = sandbox({ cluster: true, node: true, tailnet: {} });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh", [], { AFK_LOCAL_TAILNET: "1", AFK_PLATFORM_PRIORITY: "" });
    expect(r.status, r.out).toBe(0);
    const dex = dexInstalls(sb);
    expect(dex).toHaveLength(1);
    expect(dex[0]).toContain("--set priorityClassName=afk-platform");
    expect(dex[0]).toContain(`--set-string tailnet=${NAME}`);
    expect(provisionerPatch(sb)).toEqual([
      `kubectl --context kind-afk-local -n local-path-storage patch deployment local-path-provisioner --type merge -p {"spec":{"template":{"spec":{"priorityClassName":"afk-platform"}}}}`,
    ]);
  });

  it("stop.sh takes a tailnet sample off Serve, up.sh --start serves it again, and down.sh takes it off for good", () => {
    const sb = sandbox({ cluster: true, node: true, tailnet: {} });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.state, "tailnet"), `${NAME}\n`);
    expect(run(sb, "stop.sh").status).toBe(0);
    expect(tsCalls(sb)).toEqual(off);
    writeFileSync(sb.calls, "");
    const back = run(sb, "up.sh", ["--start"]);
    expect(back.status, back.out).toBe(0);
    expect(tsCalls(sb)).toEqual(["tailscale status --json", "tailscale serve status --json", ...served]);
    expect(back.out).toContain(`local sample is back, in`);
    expect(back.out).toContain(`s: https://${NAME}`);
    writeFileSync(sb.calls, "");
    expect(run(sb, "down.sh").status).toBe(0);
    expect(tsCalls(sb)).toEqual(off);
    expect(existsSync(sb.state)).toBe(false);
  });

  it("up.sh --start leaves a sample that was never on the tailnet off it", () => {
    const sb = sandbox({ cluster: true, node: true, tailnet: {} });
    dir = sb.dir;
    ca(sb, 300);
    expect(run(sb, "up.sh", ["--start"], { AFK_LOCAL_TAILNET: "1" }).status).toBe(0);
    expect(run(sb, "stop.sh").status).toBe(0);
    expect(tsCalls(sb)).toEqual([]);
  });

  it("up.sh --start brings a tailnet sample back but serves nothing where Funnel is on, or the Mac's name has changed", () => {
    for (const [t, says] of [
      [{ funnel: true }, `Funnel is on for ${NAME}:443`],
      [{ name: "other.tail1234.ts.net" }, `this Mac's tailnet name is other.tail1234.ts.net now, not ${NAME}`],
    ] as const) {
      const sb = sandbox({ cluster: true, node: false, tailnet: t });
      dir = sb.dir;
      ca(sb, 300);
      writeFileSync(path.join(sb.state, "tailnet"), `${NAME}\n`);
      const r = run(sb, "up.sh", ["--start"], { AFK_LOCAL_TAILNET_WAIT: "0" });
      expect(r.status).toBe(1);
      expect(r.out).toContain(says);
      expect(calls(sb)).toContain(`docker start ${NODE}`);
      expect(tsCalls(sb).filter((c) => c.startsWith("tailscale serve --"))).toEqual([]);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("calls tailscale serve and never tailscale funnel, in every script of the sample", () => {
    for (const f of ["up.sh", "stop.sh", "down.sh", "tailnet.sh"]) {
      const code = readFileSync(path.join(LOCAL, f), "utf8").split("\n").filter((l) => !/^\s*#/.test(l) && !/sys\.exit|echo /.test(l));
      expect(code.filter((l) => /\bfunnel\b/.test(l)), f).toEqual([]);
    }
  });

  it("turns Memory QoS throttling on in no chart, and nowhere else but the sample's kubelet (AFK-3602, AFK-6901)", () => {
    // The local sample's kind node throttles where its profile is qos, since
    // AFK-6901's matrix saw a stalled session moved by AFK-3602's way out
    // there; a hosted cell's kubelet is its cloud's.
    const repo = path.resolve(LOCAL, "../..");
    const on: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (e.name !== ".state" && e.name !== "node_modules" && file !== LOCAL) walk(file);
        } else if (/\.(ya?ml|tpl|sh|json|tf)$/.test(e.name) && /MemoryQoS\s*[:=]\s*"?true|memoryThrottlingFactor/.test(readFileSync(file, "utf8"))) on.push(path.relative(repo, file));
      }
    };
    walk(path.join(repo, "deploy"));
    walk(path.join(repo, "k8s"));
    expect(on).toEqual([]);
  });

  it("up.sh's qos profile turns Memory QoS throttling on at AFK_LOCAL_THROTTLE, beside the swap profile's eviction", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    run(sb, "up.sh", [], { AFK_LOCAL_NODE_IMAGE: V137, AFK_LOCAL_KUBELET: "qos", AFK_LOCAL_THROTTLE: "0.5" });
    const k = kubelet(sb);
    expect(k.featureGates).toEqual({ MemoryQoS: true });
    expect(k.memoryThrottlingFactor).toBe(0.5);
    expect(k.memorySwap).toEqual({ swapBehavior: "NoSwap" });
    expect(k.evictionHard["memory.available"]).toBe(`${Math.floor((67584 * 9) / 10)}Ki`);
  });

  it("up.sh's kubelet holds back what Docker reports past AFK_LOCAL_MEMORY_GIB, raising each eviction threshold by it", () => {
    const sb = sandbox({ cluster: false, vm: "33575952384 8" });
    dir = sb.dir;
    const r = run(sb, "up.sh", [], { AFK_LOCAL_NODE_IMAGE: V137, AFK_LOCAL_KUBELET: "swap", AFK_LOCAL_MEMORY_GIB: "16" });
    const held = 33575952384 / 1024 - 16 * 1048576;
    const k = kubelet(sb);
    expect(k.evictionHard["memory.available"]).toBe(`${Math.floor((67584 * 9) / 10) + held}Ki`);
    expect(k.evictionSoft["memory.available"]).toBe(`${524288 + held}Ki`);
    expect(r.out).toContain(`kubelet: ${Math.floor(held / 1024)} MiB held back`);
  });

  it.each([
    ["v1.34.11", "places its pods by its agent's webhook", { placeByPolicy: false }],
    ["v1.36.4", "leaves its placing to MutatingAdmissionPolicy", undefined],
  ])("up.sh's cell on Kubernetes %s %s", (version, _, pool) => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.dir, "kube-version"), version);
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(parse(readFileSync(path.join(sb.state, "cell-values.yaml"), "utf8")).pool).toEqual(pool);
  });

  it.each([
    ["the sample's own 1.37 node", {}, { MemoryQoS: true }, 0.4],
    ["a 1.36 node", { AFK_LOCAL_NODE_IMAGE: "kindest/node:v1.36.4@sha256:099e049362a1526b2db71494e1947aae99bd16290d7c895f2b7ea312e3cbfaed" }, undefined, undefined],
  ])("up.sh's kubelet on %s throttles as the version matrix chose, unnamed", (_, env, gates, factor) => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    run(sb, "up.sh", [], env);
    const k = kubelet(sb);
    expect(k.featureGates).toEqual(gates);
    expect(k.memoryThrottlingFactor).toBe(factor);
    expect(k.failSwapOn).toBe(false);
  });

  it("up.sh's swap profile throttles nothing", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    run(sb, "up.sh", [], { AFK_LOCAL_NODE_IMAGE: V137, AFK_LOCAL_KUBELET: "swap" });
    const k = kubelet(sb);
    expect(k.featureGates).toBeUndefined();
    expect(k.memoryThrottlingFactor).toBeUndefined();
    expect(k.failSwapOn).toBe(false);
    expect(k.evictionSoft["memory.available"]).toBe("524288Ki");
  });

  it.each([
    ["a node before 1.37", { AFK_LOCAL_NODE_IMAGE: "kindest/node:v1.36.4@sha256:099e049362a1526b2db71494e1947aae99bd16290d7c895f2b7ea312e3cbfaed" }, "needs a node image at 1.37 or later"],
    ["a factor past 1", { AFK_LOCAL_NODE_IMAGE: V137, AFK_LOCAL_THROTTLE: "1.5" }, "AFK_LOCAL_THROTTLE is a factor from 0 to 1"],
  ])("up.sh's qos profile refuses %s, and makes no cluster", (_, env, words) => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    const r = run(sb, "up.sh", [], { AFK_LOCAL_KUBELET: "qos", ...env });
    expect(r.status).toBe(1);
    expect(r.out).toContain(words);
    expect(calls(sb).filter((c) => c.startsWith("kind create"))).toEqual([]);
  });
});
