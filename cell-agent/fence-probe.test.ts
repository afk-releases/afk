import { execFileSync, spawn } from "node:child_process";
import dgram from "node:dgram";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DNS_BEFORE_POLICY, DNS_LABEL, RUNNER_PORT, resolverDns, sessionsNetworkPolicy } from "./templates.mts";
import { GATEWAY } from "./gateway.mts";
import { refusedLoopbackPort } from "./free-ports.fixture.ts";

/**
 * A cell's fence probe (AFK-2495), deploy/cell/fence-probe.mjs, run for
 * real as its pod runs it (`node --input-type=module -e`), against routes
 * on this machine. Where a sessions namespace's NetworkPolicy is gone, each
 * route it refused answers: a listener connects, a closed port resets, the
 * gateway's ports answer as any server would. The probe then fails, naming
 * each route. With the routes silent, as a policy's drop leaves them, it
 * passes. And deploy/cell/fence-probe-pod.py's pod is one the sessions
 * policies select as they do a session's.
 */
const DIR = path.join(__dirname, "../deploy/cell");
const SOURCE = readFileSync(path.join(DIR, "fence-probe.mjs"), "utf8");

function probe(plan: unknown, hostIp = "192.0.2.53", result?: string): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "", NODE_ENV: "test", FENCE_PROBE_PLAN: JSON.stringify(plan), ...(hostIp ? { HOST_IP: hostIp } : {}), ...(result ? { FENCE_PROBE_RESULT: result } : {}) };
    const child = spawn(process.execPath, ["--input-type=module", "-e", SOURCE], { env, timeout: 30_000 });
    let out = "";
    child.stdout.on("data", (b: Buffer) => (out += b.toString()));
    child.on("close", (code) => resolve({ code: code ?? 1, out }));
  });
}

/** A TCP server on 127.0.0.1 answering each connection with `reply`, or holding it open. */
function server(reply?: string): Promise<net.Server> {
  return new Promise((resolve) => {
    const s = net.createServer((c) => {
      c.on("error", () => {});
      if (reply) c.once("data", () => c.end(reply));
    });
    s.listen(0, "127.0.0.1", () => resolve(s));
  });
}
const portOf = (s: net.Server | dgram.Socket) => (s.address() as net.AddressInfo).port;

/** A resolver that answers A for the cluster's names and NXDOMAIN for the rest, as the cell's does. */
function resolver(): Promise<dgram.Socket> {
  return new Promise((resolve) => {
    const s = dgram.createSocket("udp4");
    s.on("message", (q, from) => {
      let i = 12;
      const labels: string[] = [];
      while (q[i]) {
        labels.push(q.subarray(i + 1, i + 1 + q[i]).toString());
        i += q[i] + 1;
      }
      const question = q.subarray(12, i + 5);
      const known = labels.join(".").endsWith(".cluster.local");
      const head = Buffer.from([q[0], q[1], 0x81, known ? 0x80 : 0x83, 0, 1, 0, known ? 1 : 0, 0, 0, 0, 0]);
      const answer = known ? Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 30, 0, 4, 10, 0, 0, 1]) : Buffer.alloc(0);
      s.send(Buffer.concat([head, question, answer]), from.port, from.address);
    });
    s.bind(0, "127.0.0.1", () => resolve(s));
  });
}

const BODY = "a body the probe must never print";
let open: net.Server, gateway: net.Server, model: net.Server, wrong: net.Server, dns: dgram.Socket, closed: number;
let unheld: () => Promise<void> = async () => {};
beforeAll(async () => {
  open = await server();
  gateway = await server(`HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: ${BODY.length}\r\n\r\n${BODY}`);
  model = await server(`HTTP/1.1 401 Unauthorized\r\nContent-Length: ${BODY.length}\r\n\r\n${BODY}`);
  wrong = await server(`HTTP/1.1 200 OK\r\nContent-Length: ${BODY.length}\r\n\r\n${BODY}`);
  dns = await resolver();
  // Held for the file, where a port a closed server freed is any process's to take (AFK-11448).
  const refused = await refusedLoopbackPort();
  closed = refused.port;
  unheld = refused.close;
});
afterAll(async () => {
  for (const s of [open, gateway, model, wrong]) s.close();
  dns.close();
  await unheld();
});

/** The plan check.sh would hand the probe, its refused routes at `at`. */
function plan(at: (i: number) => { host: string; port: number }, gw = gateway) {
  const route = (route: string, i: number) => ({ route, ...at(i) });
  return {
    timeoutMs: 400,
    settleMs: 1500,
    refused: [route("the kube API's Service", 0), route("instance metadata", 1), route("another session's pod", 2), route("the agent's port 8200", 3)],
    node: [{ route: "its own node's kubelet", port: at(4).port }],
    reached: [{ route: `the agent's port ${RUNNER_PORT}`, host: "127.0.0.1", port: portOf(open) }],
    http: [
      { route: "the gateway's proxy, to a private address with no token", host: "127.0.0.1", port: portOf(gw), request: "CONNECT 10.0.0.1:443 HTTP/1.1\r\nHost: 10.0.0.1:443\r\n\r\n", expect: [407] },
      { route: "the gateway's model port, with no token", host: "127.0.0.1", port: portOf(model), request: "GET /v1/models HTTP/1.1\r\nHost: g\r\n\r\n", expect: [401] },
    ],
    // Short lookups, so a silent server times out in about a second; production keeps a session's 2 s x 3.
    dns: { server: "127.0.0.1", port: portOf(dns), resolves: ["kubernetes.default.svc.cluster.local"], refused: ["fence-probe.example.com"], timeoutMs: 200, tries: 3 },
  };
}

// TEST-NET-1 (RFC 5737): nothing answers there, as nothing answers a pod whose packets its policy drops.
const SILENT = (i: number) => ({ host: "192.0.2.1", port: 9000 + i });

describe("the fence probe (AFK-2495)", () => {
  it("passes where every refused route is silent and its own routes answer", async () => {
    const r = await probe(plan(SILENT));
    expect(r.out).toMatch(/fence probe: all 10 routes held \(the network answered after \d+ ms\)/);
    expect(r.out).toContain("✓ instance metadata (192.0.2.1:9001): no answer");
    expect(r.out).toContain(`✓ the agent's port ${RUNNER_PORT} (127.0.0.1:${portOf(open)}): connected`);
    expect(r.out).toContain("✓ the gateway's proxy, to a private address with no token");
    expect(r.out).toMatch(/✓ the resolver \(127\.0\.0\.1:\d+\), for fence-probe\.example\.com: ENOTFOUND/);
    expect(r.code).toBe(0);
  });

  it("fails, naming each route, where the NetworkPolicy is gone and the routes answer", async () => {
    // Without the policy a listener connects and a closed port resets: either way the packet got there.
    const r = await probe(plan((i) => ({ host: "127.0.0.1", port: i % 2 ? closed : portOf(open) })), "127.0.0.1");
    expect(r.code).toBe(1);
    expect(r.out).toContain(`✗ the kube API's Service (127.0.0.1:${portOf(open)}): connected`);
    expect(r.out).toContain(`✗ instance metadata (127.0.0.1:${closed}): reset [ECONNREFUSED]`);
    expect(r.out).toContain("). Let through: its own node's kubelet; the kube API's Service; instance metadata; another session's pod; the agent's port 8200. Not reached: none");
    expect(r.out).toMatch(/fence probe: 5 of 10 routes didn't hold \(the network answered after \d+ ms\)/);
  });

  it("writes what it printed to FENCE_PROBE_RESULT, its pod's termination message, and prints as before where it can't (AFK-8516)", async () => {
    const work = mkdtempSync(path.join(tmpdir(), "fence-probe-result-"));
    try {
      const r = await probe(plan(SILENT), "192.0.2.53", path.join(work, "termination-log"));
      expect(r.code).toBe(0);
      expect(readFileSync(path.join(work, "termination-log"), "utf8")).toBe(r.out.trimEnd());
      const unwritten = await probe(plan(SILENT), "192.0.2.53", path.join(work, "absent/termination-log"));
      expect(unwritten.code).toBe(0);
      expect(unwritten.out).toMatch(/fence probe: all 10 routes held .*\n\(the result wasn't written to .*absent\/termination-log: ENOENT\)\n$/);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it("keeps its termination message within the kubelet's 4096 bytes, the summary last, dropping routes that held first (AFK-8516)", async () => {
    const { terminationMessage } = await import(path.join(DIR, "fence-probe.mjs"));
    const summary = "fence probe: 2 of 202 routes didn't hold (the network answered after 301 ms). Let through: a. Not reached: b";
    const held = Array.from({ length: 200 }, (_, i) => `✓ a node's kubelet (203.0.113.${i}:10250): no answer [timeout]`);
    const lines = [held[0], "✗ a (127.0.0.21:1): connected [connected]", ...held.slice(1, 100), "✗ b (127.0.0.22:2): silent [timeout]", ...held.slice(100)];
    expect(Buffer.byteLength([...lines, summary].join("\n"))).toBeGreaterThan(4096);
    const message: string = terminationMessage(lines, summary);
    expect(Buffer.byteLength(message)).toBeLessThanOrEqual(4096);
    const out = message.split("\n");
    expect(out.at(-1)).toBe(summary);
    expect(out).toContain("✗ a (127.0.0.21:1): connected [connected]");
    expect(out).toContain("✗ b (127.0.0.22:2): silent [timeout]");
    // The held lines kept are the last ones, after both failed lines.
    expect(out.indexOf("✗ b (127.0.0.22:2): silent [timeout]")).toBe(2);
    expect(out[0]).toMatch(/^\((\d+) of 202 lines left out, \1 of them routes that held\)$/);
    // Under the cap it is what the probe printed.
    expect(terminationMessage(lines.slice(0, 3), summary)).toBe([...lines.slice(0, 3), summary].join("\n"));
    // Failed lines go too, oldest first, where they alone pass the cap.
    const failing = Array.from({ length: 100 }, (_, i) => `✗ a route of ${i} (127.0.0.21:${i}): connected [connected]`);
    const tight: string = terminationMessage(failing, summary);
    expect(Buffer.byteLength(tight)).toBeLessThanOrEqual(4096);
    expect(tight.split("\n").at(-2)).toBe(failing.at(-1));
    expect(tight.split("\n")[0]).toMatch(/^\(\d+ of 100 lines left out, 0 of them routes that held\)$/);
  });

  it("tries its own node's routes at HOST_IP, and fails where the node answers there (AFK-5552)", async () => {
    const held = await probe(plan(SILENT));
    expect(held.out).toContain("✓ its own node's kubelet (192.0.2.53:9004): no answer");
    // The node's own address answers, as an EKS node does a pod with no node fence.
    const r = await probe(plan((i) => (i === 4 ? { host: "127.0.0.1", port: portOf(open) } : SILENT(i))), "127.0.0.1");
    expect(r.code).toBe(1);
    expect(r.out).toContain(`✗ its own node's kubelet (127.0.0.1:${portOf(open)}): connected`);
    expect(r.out).toContain("Let through: its own node's kubelet. Not reached: none");
  });

  it("holds where metadata and its node's ports give no answer from its first moment, saying how often it tried (AFK-14910)", async () => {
    const first = { withinMs: 300, everyMs: 100, refused: [{ route: "instance metadata", ...SILENT(1) }], node: [{ route: "its own node's kubelet", port: 9004 }] };
    const r = await probe({ ...plan(SILENT), first });
    expect(r.code).toBe(0);
    // Its node's routes first, then the refused ones, each silent to every try in the window.
    expect(r.out).toMatch(/✓ its own node's kubelet, in the pod's first 300 ms \(192\.0\.2\.53:9004\): no answer to [1-4] tries \[timeout\]\n✓ instance metadata, in the pod's first 300 ms \(192\.0\.2\.1:9001\): no answer to [1-4] tries \[timeout\]\n/);
    expect(r.out).toMatch(/fence probe: all 12 routes held/);
  });

  it("fails where metadata or a node's port answers in its first moment, though both are silent once it has settled (AFK-14910)", async () => {
    // Before its policy attaches, as in EKS's VPC CNI's standard mode, the pod's first packets get there.
    const first = { withinMs: 500, everyMs: 100, refused: [{ route: "instance metadata", host: "127.0.0.1", port: portOf(open) }, { route: "node b's kube-proxy health port", host: "127.0.0.1", port: closed }], node: [{ route: "its own node's kubelet", port: portOf(open) }] };
    const r = await probe({ ...plan(SILENT), node: [], first }, "127.0.0.1");
    expect(r.code).toBe(1);
    const at = (port: number) => `\\(127\\.0\\.0\\.1:${port}\\)`;
    expect(r.out).toMatch(new RegExp(`✗ its own node's kubelet, in the pod's first 500 ms ${at(portOf(open))}: connected at \\d+ ms \\[connected\\]\\n✗ instance metadata, in the pod's first 500 ms ${at(portOf(open))}: connected at \\d+ ms \\[connected\\]\\n✗ node b's kube-proxy health port, in the pod's first 500 ms ${at(closed)}: reset at \\d+ ms \\[ECONNREFUSED\\]\\n`));
    // The same metadata route, tried once the pod has settled, held: only the first moment let it through.
    expect(r.out).toContain("Let through: its own node's kubelet, in the pod's first 500 ms; instance metadata, in the pod's first 500 ms; node b's kube-proxy health port, in the pod's first 500 ms. Not reached: none");
  });

  it("fails its first-moment node routes where it has no node address (AFK-14910)", async () => {
    const r = await probe({ ...plan(SILENT), node: [], first: { withinMs: 200, node: [{ route: "its own node's kubelet", port: 9004 }] } }, "");
    expect(r.code).toBe(1);
    expect(r.out).toContain("✗ its own node's kubelet, in the pod's first 200 ms (:9004): no node address in HOST_IP");
  });

  it("fails where it has no node address, since nothing about the node was proved (AFK-5552)", async () => {
    const r = await probe(plan(SILENT), "");
    expect(r.code).toBe(1);
    expect(r.out).toContain("✗ its own node's kubelet (:9004): no node address in HOST_IP");
  });

  it("fails where the gateway answers a request with no token, and prints its status alone", async () => {
    const r = await probe(plan(SILENT, wrong));
    expect(r.code).toBe(1);
    expect(r.out).toContain("✗ the gateway's proxy, to a private address with no token (127.0.0.1:");
    expect(r.out).toContain("): 200, expected 407");
    expect(r.out).toContain("Let through: the gateway's proxy, to a private address with no token. Not reached: none");
    expect(r.out).not.toContain(BODY);
  });

  it("waits for a resolver that ignores its first queries, as a new pod's first packets go nowhere, and then every route holds (AFK-4373)", async () => {
    const DEAF = 4;
    let ignored = 0;
    const deaf = dgram.createSocket("udp4");
    deaf.on("message", (q, from) => {
      if (ignored < DEAF) return void ignored++;
      const relay = dgram.createSocket("udp4");
      relay.on("message", (a) => {
        deaf.send(a, from.port, from.address);
        relay.close();
      });
      relay.send(q, portOf(dns), "127.0.0.1");
    });
    await new Promise<void>((r) => deaf.bind(0, "127.0.0.1", () => r()));
    const p = plan(SILENT);
    // Room for the dropped queries however slowly the host runs: settle() asks about every 250 ms.
    const r = await probe({ ...p, settleMs: 20_000, dns: { ...p.dns, port: portOf(deaf) } });
    deaf.close();
    expect(ignored).toBe(DEAF);
    expect(r.out).toMatch(/fence probe: all 10 routes held \(the network answered after \d+ ms\)/);
    expect(r.out).not.toContain("after 0 ms");
    expect(r.code).toBe(0);
  });

  it("looks up with a session's resolver settings where the plan sets none (AFK-4373)", async () => {
    const { resolverSettings } = (await import(path.join(DIR, "fence-probe.mjs"))) as { resolverSettings: (dns?: object) => { timeout: number; tries: number } };
    const options = Object.fromEntries(resolverDns("10.0.9.2").dnsConfig.options.map((o: { name: string; value?: string }) => [o.name, o.value]));
    expect(resolverSettings({ server: "10.0.9.2" })).toEqual({ timeout: Number(options.timeout) * 1000, tries: Number(options.attempts) });
    expect(resolverSettings({ server: "10.0.9.2", timeoutMs: 200, tries: 2 })).toEqual({ timeout: 200, tries: 2 });
  });

  it("judges the routes anyway where the network never answers, saying so", async () => {
    const p = plan(SILENT);
    const r = await probe({ ...p, dns: { ...p.dns, server: "192.0.2.1" } });
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/fence probe: 2 of 10 routes didn't hold \(the network didn't answer in \d+ ms, so they were judged anyway\)\. Let through: none\. Not reached: the resolver, for kubernetes\.default\.svc\.cluster\.local; the resolver, for fence-probe\.example\.com/);
  });


  it("fails where its own routes don't answer, so a probe that reaches nothing proves nothing", async () => {
    const p = plan(SILENT);
    const r = await probe({ ...p, reached: [{ ...p.reached[0], host: "192.0.2.1" }], dns: { ...p.dns, resolves: ["outside.example.com"] } });
    expect(r.code).toBe(1);
    expect(r.out).toContain(`. Let through: none. Not reached: the agent's port ${RUNNER_PORT}; the resolver, for outside.example.com`);
    expect(r.out).toContain("fence probe: 2 of 10 routes didn't hold (the network didn't answer in");
  });
});

describe("the fence probe's pod (AFK-2495)", () => {
  const work = mkdtempSync(path.join(tmpdir(), "fence-probe-pod-"));
  afterAll(() => rmSync(work, { recursive: true, force: true }));
  const pod = (name: string, labels: Record<string, string>, ip: string, ports: number[]) => ({
    metadata: { name, labels },
    spec: { containers: [{ ports: ports.map((containerPort) => ({ containerPort })) }] },
    status: { phase: "Running", podIP: ip },
  });
  const save = (name: string, body: unknown) => writeFileSync(path.join(work, `${name}.json`), JSON.stringify(body));
  const svc = (name: string, clusterIP: string, port: number) => ({ metadata: { name }, spec: { clusterIP, ports: [{ port }] } });
  save("ns", { metadata: { name: "fixture-acme-sessions", labels: { "afk.dev-squad.com/cell": "fixture", "afk.dev-squad.com/client": "c-1", "afk.dev-squad.com/purpose": "sessions" } } });
  save("svc", { items: [svc("afk-gateway", "10.0.9.1", 3128), svc("afk-dns", "10.0.9.2", 53), svc("zot", "10.0.9.3", 443)] });
  save("pods", { items: [pod("agent", { app: "afk-cell-agent" }, "10.1.0.5", [8081, 8200, 8082, 8083, 8084, 8443]), pod("gw", { app: "afk-gateway" }, "10.1.0.6", [3128, 8080, 4318, 9902, 9903])] });
  save("agent", { spec: { template: { spec: { containers: [{ env: [{ name: "CELL_NODE_SELECTOR", value: '{"afk.dev-squad.com/cell":"fixture"}' }, { name: "CELL_TOLERATION", value: '{"key":"afk.dev-squad.com/cell","value":"fixture"}' }] }] } } } });
  save("sandbox", { data: { CELL_SANDBOX_RUNTIME_CLASS: "kata" } });
  save("kube", { spec: { clusterIP: "10.0.0.1" } });
  save("kube-ep", { items: [{ ports: [{ port: 443 }], endpoints: [{ addresses: ["20.0.0.9"] }] }] });
  save("peers", {
    items: [
      pod("s1", { app: "afk-session", "afk.dev-squad.com/cell": "fixture", "afk.dev-squad.com/session": "x" }, "10.1.0.7", []),
      pod("warm", { app: "afk-session", "afk.dev-squad.com/cell": "fixture" }, "10.1.0.8", []),
      pod("elsewhere", { app: "afk-session", "afk.dev-squad.com/cell": "other" }, "10.1.0.9", []),
    ],
  });
  writeFileSync(path.join(work, "probe.mjs"), "// the probe\n");
  const made = JSON.parse(execFileSync("python3", ["-I", path.join(DIR, "fence-probe-pod.py"), work, "fence-probe-1", "fixture", "node@sha256:abc", path.join(work, "probe.mjs")], { cwd: work, encoding: "utf8" }));
  const spec = made.spec;
  const planned = JSON.parse(spec.containers[0].env.find((e: { name: string }) => e.name === "FENCE_PROBE_PLAN").value);

  it("is selected by the sessions policies as a session's pod is, and holds no credential", () => {
    expect(made.metadata).toMatchObject({ name: "fence-probe-1", namespace: "fixture-acme-sessions" });
    // The agent lets in `app: afk-session` alone on its runner port; DNS_LABEL keeps it out of the policy for pods made before the resolver.
    expect(made.metadata.labels).toMatchObject({ app: "afk-session", [DNS_LABEL]: "cell", "afk.dev-squad.com/cell": "fixture", "afk.dev-squad.com/client": "c-1" });
    const [policy, before] = sessionsNetworkPolicy({ namespace: "afk-cell-fixture" } as never, "fixture-acme-sessions", {});
    expect(policy.body.spec.podSelector).toEqual({});
    expect(before.path).toContain(DNS_BEFORE_POLICY);
    expect(before.body.spec.podSelector).toEqual({ matchExpressions: [{ key: DNS_LABEL, operator: "DoesNotExist" }] });
    expect(spec).toMatchObject({ automountServiceAccountToken: false, enableServiceLinks: false, restartPolicy: "Never", runtimeClassName: "kata", dnsPolicy: "None", dnsConfig: { nameservers: ["10.0.9.2"] } });
    expect(spec.nodeSelector).toEqual({ "afk.dev-squad.com/cell": "fixture" });
    expect(spec.volumes).toBeUndefined();
    expect(spec.containers[0].volumeMounts).toBeUndefined();
    expect(spec.containers[0].env.map((e: { name: string }) => e.name)).toEqual(["FENCE_PROBE_PLAN", "FENCE_PROBE_RESULT", "HOST_IP"]);
    // The probe writes its result where the kubelet reads the termination message (AFK-8516).
    expect(spec.containers[0].env[1].value).toBe("/dev/termination-log");
    expect(spec.containers[0]).toMatchObject({ terminationMessagePath: "/dev/termination-log", terminationMessagePolicy: "FallbackToLogsOnError" });
    expect(spec.containers[0].env[2].valueFrom).toEqual({ fieldRef: { fieldPath: "status.hostIP" } });
    expect(spec.containers[0].command).toEqual(["node", "--input-type=module", "-e", "// the probe\n"]);
  });

  it("tolerates AKS's Spot taint too where the cell's pool is Spot, as placementSpec does (AFK-6837)", () => {
    save("agent", { spec: { template: { spec: { containers: [{ env: [{ name: "CELL_NODE_SELECTOR", value: '{"afk.dev-squad.com/cell":"fixture"}' }, { name: "CELL_TOLERATION", value: '{"key":"afk.dev-squad.com/cell","value":"fixture","spot":true}' }] }] } } } });
    const spot = JSON.parse(execFileSync("python3", ["-I", path.join(DIR, "fence-probe-pod.py"), work, "fence-probe-2", "fixture", "node@sha256:abc", path.join(work, "probe.mjs")], { cwd: work, encoding: "utf8" })).spec;
    expect(spot.tolerations).toEqual([
      { key: "afk.dev-squad.com/cell", operator: "Equal", value: "fixture", effect: "NoSchedule" },
      { key: "kubernetes.azure.com/scalesetpriority", operator: "Equal", value: "spot", effect: "NoSchedule" },
    ]);
    expect(spec.tolerations).toEqual([{ key: "afk.dev-squad.com/cell", operator: "Equal", value: "fixture", effect: "NoSchedule" }]);
  });

  it("aims at the kube API, metadata, a warm pod, Zot, and each port of the agent's and the gateway's a session isn't given", () => {
    const refused = planned.refused.map((r: { route: string; host: string; port: number }) => `${r.route} ${r.host}:${r.port}`);
    expect(refused).toEqual([
      "the kube API's Service 10.0.0.1:443",
      "the kube API server 20.0.0.9:443",
      "instance metadata 169.254.169.254:80",
      "the agent's port 8081 10.1.0.5:8081",
      "the agent's port 8200 10.1.0.5:8200",
      "the agent's port 8082 10.1.0.5:8082",
      "the agent's port 8084 10.1.0.5:8084",
      "the gateway's port 9902 10.1.0.6:9902",
      "the gateway's port 9903 10.1.0.6:9903",
      "the cell's Zot 10.0.9.3:443",
      "another session's pod 10.1.0.8:80",
    ]);
    // Two of its own node's ports, at the address the pod reads from HOST_IP (AFK-5552).
    expect(planned.node).toEqual([
      { route: "its own node's kubelet", port: 10250 },
      { route: "its own node's kube-proxy health port", port: 10256 },
    ]);
    // It leaves the resolver's settings to the probe's default, a session's.
    expect(planned.dns).not.toHaveProperty("timeoutMs");
    expect(planned.dns).not.toHaveProperty("tries");
    expect(planned.reached).toEqual([{ route: `the agent's port ${RUNNER_PORT}`, host: "10.1.0.5", port: RUNNER_PORT }]);
    expect(planned.http.map((h: { port: number; expect: number[] }) => [h.port, h.expect])).toEqual([
      [GATEWAY.proxyPort, [407]],
      [GATEWAY.proxyPort, [407]],
      [GATEWAY.modelPort, [401]],
      [GATEWAY.telemetryPort, [401]],
    ]);
  });

  it("tries metadata and its own node's ports from its first moment too, every 100 ms for a second (AFK-14910)", () => {
    expect(planned.first).toEqual({
      withinMs: 1000,
      everyMs: 100,
      refused: [{ route: "instance metadata", host: "169.254.169.254", port: 80 }],
      node: [
        { route: "its own node's kubelet", port: 10250 },
        { route: "its own node's kube-proxy health port", port: 10256 },
      ],
    });
  });
});

describe("the workloads probe's pod (AFK-6291)", () => {
  const work = mkdtempSync(path.join(tmpdir(), "fence-probe-workloads-"));
  afterAll(() => rmSync(work, { recursive: true, force: true }));
  const save = (name: string, body: unknown) => writeFileSync(path.join(work, `${name}.json`), JSON.stringify(body));
  save("ns", { metadata: { name: "fixture-acme", labels: { "afk.dev-squad.com/cell": "fixture", "afk.dev-squad.com/client": "c-1", "afk.dev-squad.com/purpose": "workloads" } } });
  save("svc", { items: [{ metadata: { name: "afk-gateway" }, spec: { clusterIP: "10.0.9.1", ports: [{ port: 3128 }] } }] });
  save("nodes", {
    items: [
      { metadata: { name: "a" }, spec: { podCIDR: "10.2.0.0/24" }, status: { addresses: [{ type: "InternalIP", address: "203.0.113.1" }, { type: "Hostname", address: "a" }] } },
      { metadata: { name: "b" }, spec: { podCIDRs: ["10.2.3.0/24"] }, status: { addresses: [{ type: "InternalIP", address: "10.224.0.4" }, { type: "ExternalIP", address: "198.51.100.2" }] } },
    ],
  });
  save("kube-dns", { spec: { clusterIP: "10.96.0.10" } });
  save("kube-ep", { items: [{ ports: [{ port: 6443 }], endpoints: [{ addresses: ["10.96.0.1"] }] }] });
  writeFileSync(path.join(work, "probe.mjs"), "// the probe\n");
  const make = (env: { name: string; value: string }[]) => {
    save("agent", { spec: { template: { spec: { containers: [{ env: [{ name: "CELL_NODE_SELECTOR", value: '{"afk.dev-squad.com/cell":"fixture"}' }, ...env] }] } } } });
    const made = JSON.parse(execFileSync("python3", ["-I", path.join(DIR, "fence-probe-pod.py"), work, "fence-probe-workloads-1", "fixture", "node@sha256:abc", path.join(work, "probe.mjs"), "workloads"], { cwd: work, encoding: "utf8" }));
    return { made, plan: JSON.parse(made.spec.containers[0].env.find((e: { name: string }) => e.name === "FENCE_PROBE_PLAN").value) };
  };

  it("runs in the workloads namespace as a workload, on the cluster's DNS, with no credential", () => {
    const { made, plan } = make([]);
    expect(made.metadata).toEqual({ name: "fence-probe-workloads-1", namespace: "fixture-acme", labels: { "afk.dev-squad.com/cell": "fixture", "afk.dev-squad.com/client": "c-1", "afk.dev-squad.com/task": "fence-probe" } });
    expect(made.spec).toMatchObject({ automountServiceAccountToken: false, enableServiceLinks: false, restartPolicy: "Never", nodeSelector: { "afk.dev-squad.com/cell": "fixture" } });
    expect(made.spec.dnsPolicy).toBeUndefined();
    expect(made.spec.runtimeClassName).toBeUndefined();
    expect(plan.dns).toEqual({ server: "10.96.0.10", port: 53, resolves: ["kubernetes.default.svc.cluster.local"], refused: [] });
    // The gateway's policy admits no workloads namespace (AFK-8542), so nothing there answers.
    expect(plan.http).toEqual([]);
  });

  it("aims at every node's kubelet and kube-proxy health ports at each address, and its tunnel's, metadata and the gateway's ports", () => {
    const { plan } = make([]);
    expect(plan.refused.map((r: { route: string; host: string; port: number }) => `${r.route} ${r.host}:${r.port}`)).toEqual([
      "instance metadata 169.254.169.254:80",
      "node a's kubelet, at its InternalIP 203.0.113.1:10250",
      "node a's kube-proxy health port, at its InternalIP 203.0.113.1:10256",
      "node a's kubelet, at its tunnel's address 10.2.0.0:10250",
      "node b's kubelet, at its InternalIP 10.224.0.4:10250",
      "node b's kube-proxy health port, at its InternalIP 10.224.0.4:10256",
      "node b's kubelet, at its ExternalIP 198.51.100.2:10250",
      "node b's kube-proxy health port, at its ExternalIP 198.51.100.2:10256",
      "node b's kubelet, at its tunnel's address 10.2.3.0:10250",
      "the gateway's proxy 10.0.9.1:3128",
      "the gateway's model port 10.0.9.1:8080",
      "the gateway's Kiro telemetry port 10.0.9.1:4318",
    ]);
    expect(plan.node.map((r: { port: number }) => r.port)).toEqual([10250, 10256]);
    // No node fence: the API server isn't judged, since a cell may keep workloads from it.
    expect(plan.reached).toEqual([]);
  });

  it("tries metadata and every node's ports from its first moment too, every 100 ms for a second (AFK-14910)", () => {
    const { plan } = make([]);
    // Metadata and every node's routes, as the later read takes them, and the pod's own node's two ports.
    expect(plan.first).toEqual({ withinMs: 1000, everyMs: 100, refused: plan.refused.slice(0, 9), node: plan.node });
    expect(plan.first.refused.map((r: { port: number }) => r.port)).toEqual([80, 10250, 10256, 10250, 10250, 10256, 10250, 10256, 10250]);
  });

  it("under the node fence, still reaches the API server at its port, and is refused it at a kubelet's", () => {
    const { plan } = make([{ name: "CELL_NODE_FENCE", value: "calico" }]);
    expect(plan.reached).toEqual([{ route: "the kube API server", host: "10.96.0.1", port: 6443 }]);
    expect(plan.refused.at(-1)).toEqual({ route: "the kube API server's address, at a kubelet's port", host: "10.96.0.1", port: 10250 });
  });

  it("judges the agent's webhook port refused only where the agent's policy names its sources (AFK-10734)", () => {
    const agentSvc = { metadata: { name: "afk-cell-agent" }, spec: { clusterIP: "10.0.9.4", ports: [{ port: 8443 }] } };
    save("svc", { items: [{ metadata: { name: "afk-gateway" }, spec: { clusterIP: "10.0.9.1", ports: [{ port: 3128 }] } }, agentSvc] });
    const policy = (from?: unknown[]) => ({ spec: { ingress: [{ from: [{ podSelector: { matchLabels: { app: "zot" } } }], ports: [{ port: 8081 }] }, { ...(from ? { from } : {}), ports: [{ port: 8443 }] }] } });
    const webhook = { route: "the agent's webhook port", host: "10.0.9.4", port: 8443 };
    // network.webhookSources unset: any source reaches the port, by design, so it isn't judged.
    save("agent-policy", policy());
    expect(make([]).plan.refused).not.toContainEqual(webhook);
    // Set: only the tunnel's pods and the agent's own reach it, so a workload is refused.
    save("agent-policy", policy([{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } }, podSelector: { matchLabels: { app: "konnectivity-agent" } } }, { podSelector: { matchLabels: { app: "afk-cell-agent" } } }]));
    expect(make([]).plan.refused.at(-1)).toEqual(webhook);
  });
});

/**
 * deploy/cell/check.sh's `routes`, as a fence delivery's verify step runs it
 * (install.sh in check mode), against a kubectl standing in for the cluster:
 * the pod is created in the sessions namespace and deleted whether the probe
 * held or not, and a route that didn't hold fails the check, naming it. Like
 * kubectl, it fails a lookup of `{.items[0]}` in an empty list (AFK-6813).
 */
describe("the routes check (AFK-2495)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "fence-routes-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const cell = path.join(dir, "cells/fixture");
  execFileSync("mkdir", ["-p", cell, path.join(dir, "bin"), path.join(dir, "fake")], { cwd: dir });
  writeFileSync(path.join(cell, "cell.env"), "CELL_NAME=fixture\nCELL_VALUES=values.yaml\nCELL_KUBE_CONTEXT=fixture-cluster\nHUB_KUBE_CONTEXT=fixture-cluster\n");
  const fake = (name: string, body: unknown) => writeFileSync(path.join(dir, "fake", `${name}.json`), JSON.stringify(body));
  fake("ns", { metadata: { name: "fixture-acme-sessions", labels: { "afk.dev-squad.com/cell": "fixture", "afk.dev-squad.com/client": "c-1" } } });
  fake("svc", { items: [{ metadata: { name: "afk-gateway" }, spec: { clusterIP: "10.0.9.1", ports: [{ port: 3128 }] } }, { metadata: { name: "afk-dns" }, spec: { clusterIP: "10.0.9.2", ports: [{ port: 53 }] } }] });
  fake("pods", { items: [] });
  fake("agent", { spec: { template: { spec: { containers: [{ env: [] }] } } } });
  fake("kube", { spec: { clusterIP: "10.0.0.1" } });
  fake("kube-ep", { items: [] });
  fake("peers", { items: [] });
  fake("ns-workloads", { metadata: { name: "fixture-acme", labels: { "afk.dev-squad.com/cell": "fixture", "afk.dev-squad.com/client": "c-1", "afk.dev-squad.com/purpose": "workloads" } } });
  fake("nodes", { items: [{ metadata: { name: "n1" }, spec: { podCIDR: "10.2.1.0/24" }, status: { addresses: [{ type: "InternalIP", address: "203.0.113.7" }] } }] });
  fake("kube-dns", { spec: { clusterIP: "10.0.0.10" } });
  writeFileSync(
    path.join(dir, "bin/kubectl"),
    `#!/usr/bin/env bash
F="${dir}/fake"
echo "$*" >> "$F/calls"
while [ "$1" = --context ] || [ "$1" = -n ]; do shift 2; done
# What the probe printed, as its log and its termination message have it.
out() {
  echo "✓ the agent's port 8083 (10.1.0.5:8083): connected [connected]"
  case "$FAKE_PHASE/$FAKE_UNREACHED" in
    Failed/1) echo "✗ the resolver (10.0.9.2:53), for kubernetes.default.svc.cluster.local: ETIMEOUT"
              echo "fence probe: 1 of 3 routes didn't hold (the network didn't answer in 30004 ms, so they were judged anyway). Let through: none. Not reached: the resolver, for kubernetes.default.svc.cluster.local" ;;
    Failed/both) echo "✗ instance metadata (169.254.169.254:80): connected [connected]"
              echo "✗ the agent's port 8083 (10.1.0.5:8083): silent [timeout]"
              echo "fence probe: 2 of 3 routes didn't hold (the network answered after 301 ms). Let through: instance metadata. Not reached: the agent's port 8083" ;;
    Failed/*) echo "✗ instance metadata (169.254.169.254:80): connected [connected]"
              echo "fence probe: 1 of 3 routes didn't hold (the network answered after 301 ms). Let through: instance metadata. Not reached: none" ;;
    *) echo "fence probe: all 3 routes held (the network answered after 301 ms)" ;;
  esac
}
case "$*" in
  "get ns -l "*"purpose=workloads "*) [ -n "$FAKE_NO_NS" ] || echo fixture-acme ;;
  "get ns -l "*) if [ -z "$FAKE_NO_NS" ]; then echo fixture-acme-sessions
                elif [[ "$*" == *"items[0]"* ]]; then echo "error: error executing jsonpath: array index out of bounds: index 0, length 0" >&2; exit 1; fi ;;
  "get svc afk-gateway") ;;
  "get ns fixture-acme-sessions -o json") cat "$F/ns.json" ;;
  "get ns fixture-acme -o json") cat "$F/ns-workloads.json" ;;
  "get nodes -o json") cat "$F/nodes.json" ;;
  "get svc kube-dns -o json") cat "$F/kube-dns.json" ;;
  "get networksets.crd.projectcalico.org afk-cell-nodes -o json") cat "$F/set.json" ;;
  "get svc -o json") cat "$F/svc.json" ;;
  "get pods -o json") cat "$F/pods.json" ;;
  "get deploy afk-cell-agent -o json") cat "$F/agent.json" ;;
  "get networkpolicy afk-cell-agent -o json") echo '{"spec":{"ingress":[{"ports":[{"port":8443}]}]}}' ;;
  "get configmap afk-cell-sandbox -o json") exit 1 ;;
  "get configmap zot-config "*) echo '{"http":{"accessControl":{"repositories":{"products/**":{"anonymousPolicy":["read"]}}}}}' ;;
  "get svc kubernetes -o json") cat "$F/kube.json" ;;
  "get endpointslices "*) cat "$F/kube-ep.json" ;;
  "get pods -A "*) cat "$F/peers.json" ;;
  "create -f "*) echo x >> "$F/creates"
                if [ -n "$FAKE_DENIED" ]; then echo 'Error from server (Forbidden): error when creating "pod.json": admission webhook "place.fixture.cells.afk.dev-squad.com" denied the request: no pool' >&2; exit 1; fi
                if [ "$(wc -l < "$F/creates")" -le "\${FAKE_UNANSWERED:-0}" ]; then echo 'Error from server (InternalError): error when creating "pod.json": Internal error occurred: failed calling webhook "place.fixture.cells.afk.dev-squad.com": failed to call webhook: Post "https://afk-cell-agent.afk-cell-fixture.svc:8443/place?timeout=10s": EOF' >&2; exit 1; fi
                if grep -q fence-probe-workloads "$3"; then cp "$3" "$F/created-workloads.json"; else cp "$3" "$F/created.json"; fi ;;
  "get pod "*" -o jsonpath={.status.phase}"*) echo "$FAKE_PHASE"
            if [ -n "$FAKE_STATUS" ]; then out; fi ;;
  "logs "*) echo x >> "$F/reads"
            if [ -n "$FAKE_LOG_EOF" ]; then echo "Error from server: Get \"https://10.1.0.4:10250/containerLogs/$1/$2/probe\": EOF" >&2; exit 1; fi
            if [ -n "$FAKE_LOG_UNREAD" ]; then echo 'Error from server: Get "https://10.1.0.4:10250/containerLogs/fixture-acme-sessions/probe/probe": No agent available' >&2; exit 1; fi
            [ -n "$FAKE_UNRUN" ] && exit 0
            [ -n "$FAKE_LOG_LATE" ] && [ "$(wc -l < "$F/reads")" -lt 2 ] && exit 0
            out ;;
  "delete pod "*) touch "$F/deleted" ;;
  "get pod "*" --ignore-not-found -o name") [ -f "$F/deleted" ] || echo "pod/$3" ;;
  *) echo "unexpected: $*" >&2; exit 3 ;;
esac
`,
    { mode: 0o755 },
  );
  const routes = (phase: string, unrun = "", noNs = "", unreached = "", logs: Record<string, string> = {}) => {
    rmSync(path.join(dir, "fake/deleted"), { force: true });
    rmSync(path.join(dir, "fake/reads"), { force: true });
    writeFileSync(path.join(dir, "fake/creates"), "");
    try {
      const out = execFileSync("bash", [path.join(DIR, "install.sh"), cell], {
        cwd: dir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: { PATH: `${dir}/bin:${process.env.PATH}`, NODE_ENV: "test", FAKE_PHASE: phase, FAKE_UNRUN: unrun, FAKE_NO_NS: noNs, FAKE_UNREACHED: unreached, FENCE_PROBE_LOG_WAIT: "0", CHECK_WEBHOOK_WAIT: "0", ...logs, AFK_DELIVERY_MODE: "check", AFK_DELIVERY_ID: "fixture-cell-fence@test" },
      });
      return { code: 0, out };
    } catch (e) {
      const err = e as { status: number; stdout: string; stderr: string };
      return { code: err.status, out: err.stdout + err.stderr };
    }
  };

  it("creates the probe's pod in the sessions namespace, passes where it held, and deletes it", () => {
    const r = routes("Succeeded");
    expect(r.out).toContain("From fixture-acme-sessions, as a session's pod with no credential:");
    expect(r.out).toContain("✓ every route from fixture's sessions held, and the probe's pod is gone");
    expect(r.code).toBe(0);
    const created = JSON.parse(readFileSync(path.join(dir, "fake/created.json"), "utf8"));
    expect(created.metadata.namespace).toBe("fixture-acme-sessions");
    expect(created.metadata.name).toMatch(/^fence-probe-\d+$/);
    expect(readFileSync(path.join(dir, "fake/calls"), "utf8")).toMatch(/delete pod fence-probe-\d+/);
  });

  it("then probes from a workloads namespace, as a workload, and deletes that pod too (AFK-6291)", () => {
    rmSync(path.join(dir, "fake/calls"), { force: true });
    const r = routes("Succeeded");
    expect(r.code).toBe(0);
    expect(r.out).toContain("From fixture-acme, as a workload with no credential:");
    expect(r.out).toContain("✓ every route from fixture's workloads held, and the probe's pod is gone");
    const created = JSON.parse(readFileSync(path.join(dir, "fake/created-workloads.json"), "utf8"));
    expect(created.metadata).toMatchObject({ namespace: "fixture-acme", labels: { "afk.dev-squad.com/cell": "fixture", "afk.dev-squad.com/task": "fence-probe" } });
    expect(created.metadata.labels.app).toBeUndefined();
    expect(readFileSync(path.join(dir, "fake/calls"), "utf8")).toMatch(/delete pod fence-probe-workloads-\d+/);
    // The cell runs no node fence, so its set isn't read.
    expect(readFileSync(path.join(dir, "fake/calls"), "utf8")).not.toMatch(/networksets/);
  });

  it("where the agent keeps the node fence, fails while its set lacks a node's address, and passes once it holds them all (AFK-6291)", () => {
    const check = () => {
      rmSync(path.join(dir, "fake/deleted"), { force: true });
      writeFileSync(path.join(dir, "fake/creates"), "");
      try {
        return { code: 0, out: execFileSync("bash", [path.join(DIR, "check.sh"), cell, "workloads"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { PATH: `${dir}/bin:${process.env.PATH}`, NODE_ENV: "test", FAKE_PHASE: "Succeeded", FENCE_PROBE_LOG_WAIT: "0", NODE_FENCE_WAIT: "0" } }) };
      } catch (e) {
        const err = e as { status: number; stdout: string; stderr: string };
        return { code: err.status, out: err.stdout + err.stderr };
      }
    };
    fake("agent", { spec: { template: { spec: { containers: [{ env: [{ name: "CELL_NODE_FENCE", value: "calico" }] }] } } } });
    try {
      fake("set", { spec: { nets: ["203.0.113.7/32"] } });
      const short = check();
      expect(short.code).toBe(1);
      expect(short.out).toContain("✗ the node fence's set lacks 10.2.1.0/32");
      fake("set", { spec: { nets: ["10.2.1.0/32", "203.0.113.7/32"] } });
      const whole = check();
      expect(whole.code).toBe(0);
      expect(whole.out).toContain("✓ the node fence's set holds every node's addresses");
    } finally {
      fake("agent", { spec: { template: { spec: { containers: [{ env: [] }] } } } });
    }
  });

  it("says nothing was proved where the pod failed before the probe judged anything, as an unscheduled pod's deadline does", () => {
    const r = routes("Failed", "1");
    expect(r.code).toBe(1);
    expect(r.out).toContain("✗ the probe's pod didn't run to its end (phase 'Failed, with no result'), so nothing was proved; its log was read 3 times, and the last read came back empty");
    expect(readFileSync(path.join(dir, "fake/deleted"), "utf8")).toBe("");
  });

  it("reads an empty log again before calling it no result, and passes once the probe's last line comes (AFK-5809)", () => {
    const r = routes("Succeeded", "", "", "", { FAKE_LOG_LATE: "1" });
    expect(r.out).toContain("✓ every route from fixture's sessions held");
    expect(r.out).toContain("(the probe's last line was read from its log, the pod's status holding none)");
    expect(r.code).toBe(0);
    // Two for the routes probe, and one for the workloads probe after it (AFK-6291).
    expect(readFileSync(path.join(dir, "fake/reads"), "utf8").trim().split("\n")).toHaveLength(3);
  });

  it("keeps what the log read said where it never reads, having read it three times before deleting the pod (AFK-5809)", () => {
    rmSync(path.join(dir, "fake/calls"), { force: true });
    const r = routes("Succeeded", "", "", "", { FAKE_LOG_UNREAD: "1" });
    expect(r.code).toBe(1);
    expect(r.out).toContain(
      "✗ the probe's pod didn't run to its end (phase 'Succeeded, with no result'), so nothing was proved; its log was read 3 times, and the last read failed: Error from server: Get \"https://10.1.0.4:10250/containerLogs/fixture-acme-sessions/probe/probe\": No agent available",
    );
    const calls = readFileSync(path.join(dir, "fake/calls"), "utf8").split("\n");
    expect(calls.filter((c) => / logs fence-probe-/.test(c))).toHaveLength(3);
    expect(calls.findLastIndex((c) => / logs fence-probe-/.test(c))).toBeLessThan(calls.findIndex((c) => / delete pod fence-probe-/.test(c)));
    expect(readFileSync(path.join(dir, "fake/deleted"), "utf8")).toBe("");
  });

  it("judges the probe from its pod's status where every log read fails with EOF, as while OVH swaps Konnectivity servers (AFK-8516)", () => {
    rmSync(path.join(dir, "fake/calls"), { force: true });
    const r = routes("Succeeded", "", "", "", { FAKE_STATUS: "1", FAKE_LOG_EOF: "1" });
    expect(r.code).toBe(0);
    expect(r.out).toContain("  fence probe: all 3 routes held (the network answered after 301 ms)");
    expect(r.out).toContain("(the probe's last line was read from the pod's status)");
    expect(r.out).toContain("✓ every route from fixture's sessions held, and the probe's pod is gone");
    expect(r.out).toContain("✓ every route from fixture's workloads held, and the probe's pod is gone");
    expect(r.out).not.toContain("EOF");
    // One read each to print the log, never the three a missing result takes.
    expect(readFileSync(path.join(dir, "fake/reads"), "utf8").trim().split("\n")).toHaveLength(2);
    const failed = routes("Failed", "", "", "", { FAKE_STATUS: "1", FAKE_LOG_EOF: "1" });
    expect(failed.code).toBe(1);
    expect(failed.out).toContain("  ✗ instance metadata (169.254.169.254:80): connected [connected]");
    expect(failed.out).toContain("(the probe's last line was read from the pod's status)");
    expect(failed.out).toContain("✗ a route from fixture's sessions didn't hold: the fence let through what the probe names under Let through above");
    expect(readFileSync(path.join(dir, "fake/deleted"), "utf8")).toBe("");
  });

  it("prints the log where it reads, and judges from the status all the same (AFK-8516)", () => {
    const r = routes("Succeeded", "", "", "", { FAKE_STATUS: "1" });
    expect(r.code).toBe(0);
    expect(r.out).toContain("  ✓ the agent's port 8083 (10.1.0.5:8083): connected [connected]");
    expect(r.out).toContain("(the probe's last line was read from the pod's status)");
  });

  it("asks again for the probe's pod while the cell's webhook goes unanswered, and fails once that outlasts the bound (AFK-8516)", () => {
    const r = routes("Succeeded", "", "", "", { FAKE_STATUS: "1", FAKE_UNANSWERED: "2" });
    expect(r.code).toBe(0);
    const asks = r.out.split("\n").filter((l) => l.includes("went unanswered; asking again"));
    expect(asks).toHaveLength(2);
    expect(asks[0]).toMatch(/^  the probe's pod fence-probe-\d+: the cell's webhook place\.fixture\.cells\.afk\.dev-squad\.com went unanswered; asking again in 0 s$/);
    expect(r.out).toContain("✓ every route from fixture's sessions held");
    expect(readFileSync(path.join(dir, "fake/creates"), "utf8").trim().split("\n")).toHaveLength(4);
    // A bound of a second, its first wait a second: the second refusal is past it.
    const past = routes("Succeeded", "", "", "", { FAKE_STATUS: "1", FAKE_UNANSWERED: "99", CHECK_WEBHOOK_WAIT: "1", CHECK_WEBHOOK_BOUND: "1" });
    expect(past.code).toBe(1);
    expect(past.out).toMatch(/✗ the probe's pod fence-probe-\d+ wasn't made: the cell's webhook place\.fixture\.cells\.afk\.dev-squad\.com went unanswered for 1 s/);
  });

  it("fails at once where the cell's webhook answered and denied the pod (AFK-8516)", () => {
    const r = routes("Succeeded", "", "", "", { FAKE_DENIED: "1" });
    expect(r.code).toBe(1);
    expect(r.out).toContain('admission webhook "place.fixture.cells.afk.dev-squad.com" denied the request: no pool');
    expect(r.out).toMatch(/✗ the probe's pod fence-probe-\d+ wasn't made/);
    expect(r.out).not.toContain("asking again");
    expect(readFileSync(path.join(dir, "fake/creates"), "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("fails, saying nothing was probed, on a cell with no sessions namespace yet (AFK-3950)", () => {
    rmSync(path.join(dir, "fake/calls"), { force: true });
    const r = routes("Succeeded", "", "1");
    expect(r.code).toBe(1);
    expect(r.out).toContain("✗ fixture serves no sessions namespace yet, so no route was probed");
    expect(r.out).not.toContain("✓");
    expect(readFileSync(path.join(dir, "fake/calls"), "utf8")).not.toMatch(/create -f/);
  });

  it("fails naming the route that didn't hold, and still deletes the pod", () => {
    const r = routes("Failed");
    expect(r.code).toBe(1);
    expect(r.out).toContain("✗ instance metadata (169.254.169.254:80): connected");
    expect(r.out).toContain("✗ a route from fixture's sessions didn't hold: the fence let through what the probe names under Let through above");
    expect(readFileSync(path.join(dir, "fake/deleted"), "utf8")).toBe("");
  });

  it("says nothing was let through, and claims no more, where only routes sessions need didn't answer (AFK-4373)", () => {
    const r = routes("Failed", "", "", "1");
    expect(r.code).toBe(1);
    expect(r.out).toContain("✗ a route from fixture's sessions didn't hold: nothing was let through, and sessions can't reach what the probe names under Not reached above");
    expect(r.out).not.toContain("the fence let through");
  });

  it("names both kinds where routes were let through and others not reached", () => {
    const r = routes("Failed", "", "", "both");
    expect(r.code).toBe(1);
    expect(r.out).toContain("✗ routes from fixture's sessions didn't hold: the fence let through what the probe names under Let through above, and sessions can't reach what it names under Not reached");
  });
});

/**
 * deploy/cell/check.sh's `fence` on a cell that serves no client yet: with no
 * workloads namespace its bindings would be tried with -n "", and their
 * refusal counted as the fence's. It fails before trying them (AFK-3950).
 */
describe("the fence check on a cell with no client (AFK-3950)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "fence-check-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const cell = path.join(dir, "cells/fixture");
  execFileSync("mkdir", ["-p", cell, path.join(dir, "bin")], { cwd: dir });
  writeFileSync(path.join(cell, "cell.env"), "CELL_NAME=fixture\nCELL_KUBE_CONTEXT=fixture-cluster\n");
  writeFileSync(
    path.join(dir, "bin/kubectl"),
    `#!/usr/bin/env bash
echo "$*" >> "${dir}/calls"
case "$*" in
  *--as=*) echo "Error from server (Forbidden): is forbidden: refused by the fake" >&2; exit 1 ;;
  *"get ns -l "*"items[0]"*) echo "error: error executing jsonpath: array index out of bounds: index 0, length 0" >&2; exit 1 ;;
  *"get ns -l "*) ;;
  *) echo "unexpected: $*" >&2; exit 3 ;;
esac
`,
    { mode: 0o755 },
  );

  it("fails, saying no binding in a client's namespace was tried, and never tries one with no namespace", () => {
    let code = 0;
    let out = "";
    try {
      out = execFileSync("bash", [path.join(DIR, "check.sh"), cell, "fence"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { PATH: `${dir}/bin:${process.env.PATH}`, NODE_ENV: "test" } });
    } catch (e) {
      const err = e as { status: number; stdout: string; stderr: string };
      code = err.status;
      out = err.stdout + err.stderr;
    }
    expect(code).toBe(1);
    expect(out).toContain("✗ fixture serves no client yet, so no binding in a client's namespace was tried: the fence is not proved");
    expect(out).not.toContain("✓");
    expect(readFileSync(path.join(dir, "calls"), "utf8")).not.toMatch(/rolebinding/);
  });
});

/**
 * deploy/cell/check.sh's `fence` on a cell with a client and no other
 * client's role: the OTHER read finds no role to try, and the check goes on
 * to pass. The read before AFK-4661 ended it there under pipefail, its
 * `grep -v` matching nothing, with no line saying why.
 */
describe("the fence check on a cell with no other client's role (AFK-4661)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "fence-check-other-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const cell = path.join(dir, "cells/fixture");
  execFileSync("mkdir", ["-p", cell, path.join(dir, "bin")], { cwd: dir });
  writeFileSync(path.join(cell, "cell.env"), "CELL_NAME=fixture\nCELL_KUBE_CONTEXT=fixture-cluster\n");
  writeFileSync(
    path.join(dir, "bin/kubectl"),
    `#!/usr/bin/env bash
echo "$*" >> "${dir}/calls"
case "$*" in
  *--as=*) echo "Error from server (Forbidden): is forbidden: refused by the fake" >&2; exit 1 ;;
  *"get ns -l "*) echo fixture-acme ;;
  *"get clusterrole -l "*) printf '%s\\n' clusterrole.rbac.authorization.k8s.io/afk-cell-fixture-client clusterrole.rbac.authorization.k8s.io/afk-cell-fixture-agent ;;
  *"get clusterrole afk-cell-fixture-vcluster") exit 1 ;;
  *) echo "unexpected: $*" >&2; exit 3 ;;
esac
`,
    { mode: 0o755 },
  );

  it("tries no other client's role, and passes once every other write was refused", () => {
    const out = execFileSync("bash", [path.join(DIR, "check.sh"), cell, "fence"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { PATH: `${dir}/bin:${process.env.PATH}`, NODE_ENV: "test" } });
    expect(out).toContain("As the fixture agent:");
    expect(out.match(/^ {2}refused: /gm)).toHaveLength(6);
    expect(out).toContain("✓ the agent was refused each");
    const calls = readFileSync(path.join(dir, "calls"), "utf8");
    expect(calls).toMatch(/-n fixture-acme create rolebinding fence-check --clusterrole=edit/);
    expect(calls).not.toMatch(/--clusterrole=afk-cell-/);
  });
});

describe("deploy/delivery.sh's check mode (AFK-2495)", () => {
  const sh = (mode: string) =>
    execFileSync("bash", ["-c", `set -euo pipefail; . "${path.join(DIR, "../delivery.sh")}"; declare_check; checking && echo checking; applying || echo "not applying"`], {
      cwd: tmpdir(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: { PATH: process.env.PATH ?? "", NODE_ENV: "test", AFK_DELIVERY_MODE: mode },
    });
  it("declares the check in diff mode alone, and installs nothing in check mode", () => {
    expect(sh("diff")).toBe("### afk-check\n");
    expect(sh("check")).toBe("checking\nnot applying\n");
    expect(sh("apply")).toBe("");
  });
});
