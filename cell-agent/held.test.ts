import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { describe, expect, it, onTestFinished } from "vitest";
import { HELD_MARK as HUB_HELD_MARK, HELD_MEMORY_BYTES as HUB_HELD_MEMORY_BYTES } from "../src/lib/cells/checks.ts";
import { Agent, ENV_DOOR_PATH, readConfig, type Kube } from "./agent.mts";
import { checkPod, clientManifests, HELD_LABEL, HELD_MARK, HELD_MEMORY_BYTES, heldArgs, heldPort, TASK_LABEL, type CheckArgs } from "./templates.mts";
import { CLIENT, pooledEnv } from "./pooled-cell.fixture.ts";

/**
 * A Mac check's held pod (AFK-3650): its services as a check pod's sidecars
 * beside a container that only holds it open, a policy that lets only the
 * agent in, and the agent's pipe from one declared port back to the hub.
 */

const given: CheckArgs = {
  clientId: CLIENT.id,
  name: "afk-check-abcdef12",
  image: "",
  run: "",
  setup: null,
  setupImage: "",
  env: { NEVER: "run" },
  memoryBytes: HUB_HELD_MEMORY_BYTES,
  cpuMillis: 50,
  setupMemoryBytes: HUB_HELD_MEMORY_BYTES,
  setupCpuMillis: null,
  timeoutMs: 600_000,
  services: [
    { name: "web", image: "nginx:1", command: null, env: {}, ports: [8080], files: [], aliases: [], health: "wget -qO- 127.0.0.1:8080", memoryBytes: 256 * 1024 ** 2, cpuMillis: null },
  ],
  tree: "t".repeat(24),
  repos: [{ name: "other", tree: "r".repeat(24) }],
  gateway: { token: "afkgw1.abc", id: "gw-1" },
  handsBack: true,
  report: "junit.xml",
  hold: true,
};

async function listening(server: { listen: (port: number, host: string) => unknown; close: () => unknown; address: () => unknown }): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server as never, "listening");
  onTestFinished(() => void server.close());
  return (server.address() as AddressInfo).port;
}

describe("a Mac check's held pod (AFK-3650)", () => {
  const cfg = readConfig(pooledEnv());

  it("runs the agent's own holder and the services, and nothing the hub named", () => {
    expect(HELD_MARK).toBe(HUB_HELD_MARK);
    expect(HELD_MEMORY_BYTES).toBe(HUB_HELD_MEMORY_BYTES);
    const a = heldArgs(cfg, { ...given, image: "evil:latest", run: "curl evil" });
    expect(a).toMatchObject({ image: cfg.nodeImage, setup: null, env: {}, repos: [], memoryBytes: HELD_MEMORY_BYTES, hold: true });
    expect(a.run).toBe(`echo "${HELD_MARK}"; exec sleep 900`);
    expect(a.handsBack).toBeUndefined();
    expect(a.report).toBeUndefined();
    const recorded = heldArgs(cfg, { ...given, kit: "k".repeat(24), record: "r".repeat(24), compose: { image: "afk/runner:1", test: { file: "a", name: "b" } } });
    expect([recorded.kit, recorded.record, recorded.compose]).toEqual([undefined, undefined, undefined]);

    const pod = checkPod(cfg, CLIENT, a, { net: { resolver: "10.0.0.53", gateway: "10.0.0.9" } as never, gatewayCa: null });
    expect(pod.metadata.labels).toMatchObject({ [HELD_LABEL]: "true", [TASK_LABEL]: "check" });
    const svc = pod.spec.initContainers.find((c: { name: string }) => c.name === "svc-web");
    expect(svc).toMatchObject({ restartPolicy: "Always", ports: [{ containerPort: 8080, protocol: "TCP" }] });
    expect(pod.spec.initContainers.map((c: { name: string }) => c.name)).toEqual(["tree", "forwarder", "svc-web"]);
    expect(pod.spec.containers.map((c: { name: string }) => c.name)).toEqual(["check"]);
    // Sleeping stops short of the pod's own deadline.
    expect(pod.spec.activeDeadlineSeconds).toBeGreaterThan(900);
    // A check's pod is never held.
    expect(checkPod(cfg, CLIENT, { ...given, hold: undefined, image: "alpine:3", run: "true", handsBack: undefined, report: undefined }, { net: { resolver: "10.0.0.53" } as never, gatewayCa: null }).metadata.labels[HELD_LABEL]).toBeUndefined();
  });

  it("lets only the agent into a held pod of the checks namespace", () => {
    const m = clientManifests(cfg, CLIENT, "checks").find((x) => x.body.metadata.name === "afk-cell-held");
    expect(m?.body.spec).toEqual({
      podSelector: { matchLabels: { [HELD_LABEL]: "true" } },
      policyTypes: ["Ingress"],
      ingress: [{ from: [{ namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": cfg.namespace } }, podSelector: { matchLabels: { app: "afk-cell-agent" } } }] }],
    });
    expect(clientManifests(cfg, CLIENT, "sessions").some((x) => x.body.metadata.name === "afk-cell-held")).toBe(false);
  });

  it("pipes only a port one of the held pod's services declares, where it has an address", () => {
    const pod = { metadata: { labels: { [HELD_LABEL]: "true" } }, spec: { initContainers: [{ name: "tree" }, { name: "svc-web", ports: [{ containerPort: 8080 }] }] }, status: { podIP: "10.1.2.3" } };
    expect(heldPort(pod, 8080)).toEqual({ ip: "10.1.2.3", port: 8080 });
    expect(heldPort(pod, 22)).toBe("the held pod's services declare no port 22");
    expect(heldPort(pod, "8080")).toBe("no port to pipe");
    expect(heldPort({ ...pod, status: {} }, 8080)).toBe("the held pod has no address yet");
    expect(heldPort({ ...pod, metadata: { labels: {} } }, 8080)).toBe("no such held pod");
    expect(heldPort(null, 8080)).toBe("no such held pod");
  });

  it("connects to the held pod's service and dials it back to the hub, and refuses a pod it isn't holding", async () => {
    // The service, at the address the pod's status names.
    const svcPort = await listening(createServer((s) => s.on("data", (d) => s.write(String(d).toUpperCase()))));
    // The hub's side port: it answers the upgrade and speaks through it.
    const seen: string[] = [];
    let hubEnd: import("node:stream").Duplex | null = null;
    const hub = createHttpServer();
    hub.on("upgrade", (req, socket) => {
      seen.push(`${req.url} ${req.headers.authorization}`);
      socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
      hubEnd = socket;
    });
    const hubPort = await listening(hub);
    const pods = new Map<string, Record<string, unknown>>();
    const kube = { get: async (p: string) => pods.get(p) ?? null } as unknown as Kube;
    const agent = new Agent(readConfig({ ...pooledEnv(), HUB_MACHINES: `http://127.0.0.1:${hubPort}` }), kube);
    agent.served.set(CLIENT.id, CLIENT);
    agent.https = {} as never;
    agent.identity = { cellId: "cell-1", token: "afkcell.t", key: "", certificate: "" };
    const ns = "fixture-personal-checks";
    pods.set(`/api/v1/namespaces/${ns}/pods/${given.name}`, {
      metadata: { labels: { [HELD_LABEL]: "true" } },
      spec: { initContainers: [{ name: "svc-web", ports: [{ containerPort: svcPort }] }] },
      status: { podIP: "127.0.0.1" },
    });
    const ask = { clientId: CLIENT.id, name: given.name, port: svcPort, stream: "s".repeat(24) };
    await expect(agent.checkService(ask)).rejects.toThrow("this agent holds no such pod");
    agent.checking.add(`${ns}/${given.name}`);
    await expect(agent.checkService({ ...ask, port: 22 })).rejects.toThrow("the held pod's services declare no port 22");
    await expect(agent.checkService({ ...ask, stream: "../x" })).rejects.toThrow(/no stream/);
    await expect(agent.checkService({ ...ask, name: "kube-apiserver" })).rejects.toThrow(/not a check pod's name/);
    await expect(agent.checkService({ ...ask, clientId: "another" })).rejects.toThrow();

    expect(await agent.checkService(ask)).toEqual({ piped: `${given.name}:${svcPort}` });
    expect(seen).toEqual([`/ws${ENV_DOOR_PATH}/${"s".repeat(24)} Bearer afkcell.t`]);
    const end = hubEnd as unknown as import("node:stream").Duplex;
    end.write("hello");
    expect(String((await once(end, "data"))[0])).toBe("HELLO");
    end.destroy();
  });
});
