import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setKubeForTests, type Kube } from "../cells/kube";
import { CA_BUNDLE, INSTALLATION_CA, INSTALLATION_KUBECONFIG } from "../shell-agent-core";
import { ensurePod, NOBODY_WAITS, noRoom, podName, podSpec, ROOM_RETRY_MS, SHELL_KUBECONFIG, sweepEnded } from "./pods";

/**
 * A person's shell pod (AFK-1124): what it is made of is what keeps a
 * person's sign-ins to them, so the spec's guarantees are asserted one by
 * one, and its life (made, remade after an hour idle, swept) against a fake
 * cluster API.
 */

const SELECTOR = { "kubernetes.azure.com/agentpool": "system" };

beforeEach(() => {
  process.env.AFK_SHELL_IMAGE = "zot.example/afk/shell@sha256:aa";
  process.env.AFK_SHELL_NODE_SELECTOR = JSON.stringify(SELECTOR);
});
afterEach(() => {
  delete process.env.AFK_SHELL_IMAGE;
  delete process.env.AFK_SHELL_NODE_SELECTOR;
  delete process.env.AFK_SHELL_IDLE_MS;
  delete process.env.AFK_SHELL_KUBECONFIG;
  delete process.env.AFK_SHELL_PROXY;
  delete process.env.AFK_SHELL_NO_PROXY;
  delete process.env.AFK_SHELL_CA;
  setKubeForTests(null);
});

type Spec = {
  metadata: { name: string; annotations: Record<string, string> };
  spec: {
    automountServiceAccountToken: boolean;
    nodeSelector: Record<string, string>;
    containers: {
      env: { name: string; value: string }[];
      securityContext: Record<string, unknown>;
      ports?: unknown;
      volumeMounts: { name: string; mountPath: string; readOnly?: boolean }[];
      resources: { requests: Record<string, string>; limits: Record<string, string> };
    }[];
    volumes: { name: string; emptyDir?: { medium?: string; sizeLimit?: string }; persistentVolumeClaim?: unknown; configMap?: unknown }[];
  };
};

describe("a shell pod's spec", () => {
  const spec = () => podSpec("person-1", "zot.example/afk/shell@sha256:aa") as unknown as Spec;

  it("holds no service-account token and listens on nothing", () => {
    expect(spec().spec.automountServiceAccountToken).toBe(false);
    expect(spec().spec.containers[0].ports).toBeUndefined();
  });

  it("keeps everything but Terraform's provider cache in memory, and nothing it held outlives it", () => {
    for (const v of spec().spec.volumes) {
      expect(v.persistentVolumeClaim).toBeUndefined();
      if (v.name !== "providers") expect(v.emptyDir?.medium).toBe("Memory");
    }
    expect(spec().spec.containers[0].securityContext.readOnlyRootFilesystem).toBe(true);
  });

  it("gives Terraform a provider cache on the node's disk, inside the container's ephemeral-storage limit (AFK-4619)", () => {
    const s = spec().spec;
    const c = s.containers[0];
    expect(s.volumes).toContainEqual({ name: "providers", emptyDir: { sizeLimit: "1Gi" } });
    expect(c.volumeMounts).toContainEqual({ name: "providers", mountPath: "/var/cache/terraform" });
    expect(c.env).toContainEqual({ name: "TF_PLUGIN_CACHE_DIR", value: "/var/cache/terraform" });
    // The kubelet evicts the pod before its writes pass the limit, which is no lower than the volume's.
    expect(c.resources.requests["ephemeral-storage"]).toBe("64Mi");
    expect(c.resources.limits["ephemeral-storage"]).toBe("1152Mi");
    // Home, /tmp (the work directory, state and saved plan) and the socket stay memory.
    for (const name of ["home", "tmp", "run"]) expect(s.volumes.find((v) => v.name === name)?.emptyDir?.medium).toBe("Memory");
  });

  it("runs on the node the hub names, and refuses to be made without one", () => {
    expect(spec().spec.nodeSelector).toEqual(SELECTOR);
    delete process.env.AFK_SHELL_NODE_SELECTOR;
    expect(() => spec()).toThrow(/names no node/);
  });

  it("tells its agent the hour, or what the hub sets instead", () => {
    const idle = (s: Spec) => s.spec.containers[0].env.find((e) => e.name === "AFK_SHELL_IDLE_MS")?.value;
    expect(idle(spec())).toBe("3600000");
    process.env.AFK_SHELL_IDLE_MS = "60000";
    expect(idle(spec())).toBe("60000");
  });

  it("mounts the installation's contexts read-only, and reads the agent's copy after the person's own kubeconfig, where the hub names them (AFK-4805)", () => {
    process.env.AFK_SHELL_KUBECONFIG = "afk-shell-kubeconfig";
    const s = spec().spec;
    expect(s.volumes).toContainEqual({ name: "kubeconfig", configMap: { name: "afk-shell-kubeconfig", items: [{ key: "kubeconfig", path: "kubeconfig" }] } });
    expect(s.containers[0].volumeMounts).toContainEqual({ name: "kubeconfig", mountPath: "/etc/afk-shell", readOnly: true });
    // Where the agent copies it from.
    expect(INSTALLATION_KUBECONFIG).toBe("/etc/afk-shell/kubeconfig");
    const kubeconfig = s.containers[0].env.find((e) => e.name === "KUBECONFIG")?.value;
    expect(kubeconfig).toBe(SHELL_KUBECONFIG);
    // Both in home: kubectl locks every file in the chain, and the mount is read-only.
    expect(kubeconfig?.split(":")).toEqual(["/home/afk/.kube/config", "/home/afk/.kube/afk-installation"]);
    // Everything it writes is still memory, but the provider cache.
    for (const v of s.volumes.filter((v) => !v.configMap && v.name !== "providers")) expect(v.emptyDir?.medium).toBe("Memory");
  });

  it("is as before where the hub names no contexts", () => {
    const s = spec().spec;
    expect(s.volumes.map((v) => v.name)).toEqual(["home", "tmp", "run", "providers"]);
    expect(s.containers[0].volumeMounts.map((m) => m.name)).toEqual(["home", "tmp", "run", "providers"]);
    expect(s.containers[0].env.map((e) => e.name)).not.toContain("KUBECONFIG");
  });

  it("goes out through the installation's proxy, in both cases of each variable, where the hub names one (AFK-8593)", () => {
    process.env.AFK_SHELL_PROXY = "http://10.20.0.5:3128";
    process.env.AFK_SHELL_NO_PROXY = "localhost,127.0.0.1,.corp.example";
    const env = Object.fromEntries(spec().spec.containers[0].env.map((e) => [e.name, e.value]));
    for (const name of ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"]) expect(env[name]).toBe("http://10.20.0.5:3128");
    for (const name of ["NO_PROXY", "no_proxy"]) expect(env[name]).toBe("localhost,127.0.0.1,.corp.example");
  });

  it("refuses a proxy carrying a user or password, which no shell pod's environment holds (AFK-8593)", () => {
    process.env.AFK_SHELL_PROXY = "http://someone:hunter2@10.20.0.5:3128";
    expect(() => spec()).toThrow(/user or password/);
    process.env.AFK_SHELL_PROXY = "someone:hunter2@10.20.0.5:3128";
    expect(() => spec()).toThrow(/user or password/);
  });

  it("mounts the installation's CA read-only and points every tool at the agent's bundle in memory, where the hub names one (AFK-8593)", () => {
    process.env.AFK_SHELL_CA = "afk-shell-ca";
    const s = spec().spec;
    expect(s.volumes).toContainEqual({ name: "ca", configMap: { name: "afk-shell-ca", items: [{ key: "ca.crt", path: "ca.crt" }] } });
    expect(s.containers[0].volumeMounts).toContainEqual({ name: "ca", mountPath: "/etc/afk-shell-ca", readOnly: true });
    // The CA's is the only volume added, and the root filesystem stays read-only.
    expect(s.volumes.map((v) => v.name)).toEqual(["home", "tmp", "run", "providers", "ca"]);
    expect(s.containers[0].securityContext.readOnlyRootFilesystem).toBe(true);
    // Where the agent reads it and writes the bundle: /tmp, a memory volume.
    expect(INSTALLATION_CA).toBe("/etc/afk-shell-ca/ca.crt");
    expect(CA_BUNDLE.startsWith("/tmp/")).toBe(true);
    const env = Object.fromEntries(s.containers[0].env.map((e) => [e.name, e.value]));
    for (const name of ["SSL_CERT_FILE", "GIT_SSL_CAINFO", "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE", "AWS_CA_BUNDLE"]) expect(env[name]).toBe(CA_BUNDLE);
    expect(env.NODE_EXTRA_CA_CERTS).toBe(INSTALLATION_CA);
    // A CA with no proxy, as on a network that re-signs TLS (AFK-3817).
    expect(env.HTTPS_PROXY).toBeUndefined();
  });

  it("names no proxy and no CA where the hub names neither", () => {
    const names = spec().spec.containers[0].env.map((e) => e.name);
    for (const name of ["HTTPS_PROXY", "https_proxy", "NO_PROXY", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE"]) expect(names).not.toContain(name);
  });

  /* Keyed by the person's id, which is stable across sign-ins (ADR 0075), and named by a hash of it. */
  it("is one per person, named for no one", () => {
    expect(podName("person-1")).toBe(podName("person-1"));
    expect(podName("person-1")).not.toBe(podName("person-2"));
    expect(podName("person-1")).toMatch(/^shell-[0-9a-f]{16}$/);
    expect(spec().metadata.annotations["afk.dev/person"]).toBe("person-1");
  });
});

/** A cluster API holding pods by path, where a created pod is ready at once. */
function fakeKube(pods: Map<string, Record<string, unknown>>): Kube & { created: string[]; removed: string[] } {
  const created: string[] = [];
  const removed: string[] = [];
  return {
    created,
    removed,
    async get(path) {
      if (path.includes("?labelSelector")) return { items: [...pods.values()] };
      return pods.get(path) ?? null;
    },
    async create(path, body) {
      const pod = body as { metadata: { name: string } };
      created.push(pod.metadata.name);
      pods.set(`${path}/${pod.metadata.name}`, {
        ...pod,
        status: { phase: "Running", containerStatuses: [{ ready: true }] },
      });
      return pod as unknown as Record<string, unknown>;
    },
    async remove(path) {
      removed.push(path);
      pods.delete(path);
    },
  };
}

const PATH = `/api/v1/namespaces/afk-shells/pods/${podName("person-1")}`;
const ENDED_IDLE = {
  metadata: { name: podName("person-1"), annotations: { "afk.dev/person": "person-1" } },
  status: { phase: "Succeeded", containerStatuses: [{ state: { terminated: { message: "idle" } } }] },
};

describe("a shell pod's life", () => {
  it("is made on the person's first open", async () => {
    const kube = fakeKube(new Map());
    setKubeForTests(kube);
    await ensurePod("person-1", () => {});
    expect(kube.created).toEqual([podName("person-1")]);
  });

  /* An hour idle ended it: the drawer says so, and the next open is a fresh pod with nothing signed in. */
  it("is remade fresh after an hour idle, saying it went for idleness", async () => {
    const kube = fakeKube(new Map([[PATH, ENDED_IDLE]]));
    setKubeForTests(kube);
    const ended: boolean[] = [];
    await ensurePod("person-1", (idle) => ended.push(idle));
    expect(ended).toEqual([true]);
    expect(kube.removed).toEqual([PATH]);
    expect(kube.created).toEqual([podName("person-1")]);
  });

  it("is swept once it has ended, whoever is looking", async () => {
    const kube = fakeKube(new Map([[PATH, ENDED_IDLE]]));
    setKubeForTests(kube);
    const seen: [string, boolean][] = [];
    expect(await sweepEnded((person, idle) => seen.push([person, idle]))).toBe(1);
    expect(seen).toEqual([["person-1", true]]);
    expect(kube.removed).toEqual([PATH]);
  });

  /* AFK-8997: the quota on the node's disk is the only count of pods, and an 8th person waits for room rather than being refused. */
  it("waits for room while the quota refuses it, asking again every ten seconds, and is made once another pod ends", async () => {
    vi.useFakeTimers();
    try {
      const pods = new Map<string, Record<string, unknown>>();
      const kube = fakeKube(pods);
      let full = true;
      const tries: number[] = [];
      const make = kube.create.bind(kube);
      kube.create = async (path, body) => {
        tries.push(Date.now());
        if (full) throw new Error(`POST ${path}: the cluster's API answered 403 pods "x" is forbidden: exceeded quota: shells, requested: limits.ephemeral-storage=1152Mi, used: limits.ephemeral-storage=8064Mi, limited: limits.ephemeral-storage=8Gi`);
        return make(path, body);
      };
      setKubeForTests(kube);
      const room: boolean[] = [];
      let done = false;
      const made = ensurePod("person-1", () => {}, (waiting) => room.push(waiting)).then(() => (done = true));
      await vi.advanceTimersByTimeAsync(3 * ROOM_RETRY_MS);
      expect(tries).toHaveLength(4);
      expect(room).toEqual([true]);
      expect(done).toBe(false);
      full = false;
      await vi.advanceTimersByTimeAsync(ROOM_RETRY_MS);
      await made;
      expect(room).toEqual([true, false]);
      expect(kube.created).toEqual([podName("person-1")]);
    } finally {
      vi.useRealTimers();
    }
  });

  /* AFK-9955: a wait nobody waits on any more ends before its next ask, so room coming makes no pod. */
  it("stops waiting for room, making no pod, once nobody wants it", async () => {
    vi.useFakeTimers();
    try {
      const kube = fakeKube(new Map());
      let full = true;
      const tries: number[] = [];
      const make = kube.create.bind(kube);
      kube.create = async (path, body) => {
        tries.push(Date.now());
        if (full) throw new Error(`POST ${path}: the cluster's API answered 403 pods "x" is forbidden: exceeded quota: shells`);
        return make(path, body);
      };
      setKubeForTests(kube);
      let wanted = true;
      const made = ensurePod("person-1", () => {}, () => {}, () => wanted).then(() => null, (e: Error) => e.message);
      await vi.advanceTimersByTimeAsync(2 * ROOM_RETRY_MS);
      expect(tries).toHaveLength(3);
      wanted = false;
      full = false;
      await vi.advanceTimersByTimeAsync(ROOM_RETRY_MS);
      expect(await made).toBe(NOBODY_WAITS);
      expect(tries).toHaveLength(3);
      expect(kube.created).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads only the quota's refusal as no room, and fails on anything else", async () => {
    expect(noRoom(new Error('POST /p: the cluster\'s API answered 403 pods "x" is forbidden: exceeded quota: shells'))).toBe(true);
    expect(noRoom(new Error("POST /p: the cluster's API answered 403 pods is forbidden: User cannot create"))).toBe(false);
    const kube = fakeKube(new Map());
    kube.create = async () => {
      throw new Error("POST /p: the cluster's API answered 500 etcd timeout");
    };
    setKubeForTests(kube);
    const room: boolean[] = [];
    await expect(ensurePod("person-1", () => {}, (w) => room.push(w))).rejects.toThrow(/500 etcd/);
    expect(room).toEqual([]);
  });

  it("refuses where the hub has no shell image", async () => {
    delete process.env.AFK_SHELL_IMAGE;
    setKubeForTests(fakeKube(new Map()));
    await expect(ensurePod("person-1", () => {})).rejects.toThrow(/no image for terminals/);
  });
});
