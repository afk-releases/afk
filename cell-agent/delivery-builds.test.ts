import { describe, expect, it, vi } from "vitest";
import {
  Agent,
  deliveryBuildDigests,
  deliveryBuildPod,
  deliveryBuildSecret,
  deliveryBuildSecretManifests,
  deliveryRepository,
  pushForwardable,
  readConfig,
  DELIVERY_BUILD_MARK,
  type DeliveryBuildArgs,
  type Kube,
} from "./agent.mts";

/**
 * A delivery's images built in its client's cell (AFK-1195), off-cluster:
 * the build's pod in the delivery namespace, its one credential, what it may
 * push, and the agent's run of it against a stand-in cluster.
 */

const cfg = readConfig({
  CELL_NAME: "fixture",
  CELL_NAMESPACE: "afk-cell-fixture",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.fixture.example.test",
  CELL_CLIENT_ROLE: "afk-cell-fixture-client",
  CELL_BUILDCTL_IMAGE: "docker.io/moby/buildkit:v0.35.2-rootless@sha256:0d706fe3ed5604c894881c3c2b15a15f786f90520c3e40d3954b93c03db52585",
  CELL_NODE_SELECTOR: JSON.stringify({ "afk.dev-squad.com/cell": "fixture" }),
});
const client = { id: "c1", slug: "personal", name: "Personal" };
const sha = "0123456789abcdef0123456789abcdef01234567";
const prev = `sha256:${"a".repeat(64)}`;
const args: DeliveryBuildArgs = {
  clientId: "c1",
  product: "fixture",
  target: "stg",
  sha,
  tree: "abcdefghijklmnop1234",
  platform: "linux/amd64",
  images: [
    { name: "web", dockerfile: "Dockerfile", context: ".", target: null, args: { GREETING: "a b; $(rm -rf /)" }, previous: { previous: prev } },
    { name: "auth", dockerfile: "auth/Dockerfile", context: "auth", target: "theme", args: {} },
  ],
};

/**
 * `work` run on a fake clock, stepped a second at a time until it settles:
 * the stand-in cluster answers at once, so the agent's sleeps between its
 * reads are all the time these cases would take on a real one (AFK-3620).
 */
async function onFakeClock<T>(work: () => Promise<T>): Promise<T> {
  vi.useFakeTimers();
  try {
    let settled = false;
    const done = work().finally(() => (settled = true));
    done.catch(() => {});
    for (let s = 0; !settled; s++) {
      if (s > 3600) throw new Error("still running after an hour on the fake clock");
      await vi.advanceTimersByTimeAsync(1_000);
    }
    return await done;
  } finally {
    vi.useRealTimers();
  }
}

describe("a delivery's build pod", () => {
  it("runs in the client's delivery namespace, building each image for the target's platform through the push forwarder, with no token of the cluster's and no delivery JWT", () => {
    const pod = deliveryBuildPod(cfg, client, args, "afk-delivery-abc123", "afk-delivery-abc123", cfg.buildctlImage);
    expect(pod.metadata.namespace).toBe("fixture-personal-delivery");
    expect(pod.metadata.labels).toMatchObject({ "afk.dev-squad.com/task": "delivery-build", "afk.dev-squad.com/product": "fixture" });
    expect(pod.spec.automountServiceAccountToken).toBe(false);
    expect(pod.spec.nodeSelector).toEqual({ "afk.dev-squad.com/cell": "fixture" });
    // Its only Secret is the build's push sign-in: never the client's openbao-jwt.
    expect(pod.spec.volumes.filter((v: any) => v.secret).map((v: any) => v.secret.secretName)).toEqual(["afk-delivery-abc123"]);
    expect(JSON.stringify(pod)).not.toContain("openbao-jwt");
    const [tree, web, auth] = pod.spec.initContainers;
    expect(tree.command.join(" ")).toContain("http://afk-cell-agent.afk-cell-fixture.svc:8082/trees/abcdefghijklmnop1234");
    expect(web.command).toEqual(["buildctl"]);
    expect(web.args).toContain("platform=linux/amd64");
    expect(web.args).toContain(`type=image,name=afk-cell-agent.afk-cell-fixture.svc:8084/products/fixture/delivery-stg/web:${sha},push=true,oci-mediatypes=true`);
    expect(web.args).toContain(`context:previous=docker-image://afk-cell-agent.afk-cell-fixture.svc:8084/products/fixture/delivery-stg/web@${prev}`);
    // A build arg reaches buildctl as one argv entry, never through a shell.
    expect(web.args).toContain("build-arg:GREETING=a b; $(rm -rf /)");
    expect(auth.args).toEqual(expect.arrayContaining(["context=/work/auth", "dockerfile=/work/auth", "filename=Dockerfile", "target=theme"]));
    expect(auth.args.join(" ")).not.toContain("context:previous");
    expect(pod.spec.containers[0].name).toBe("report");
  });

  it("is refused a path out of the tree, another platform, a bad build arg or previous, and a non-commit", () => {
    const pod = (a: Partial<DeliveryBuildArgs>) => () => deliveryBuildPod(cfg, client, { ...args, ...a }, "afk-delivery-abc123", "afk-delivery-abc123", cfg.buildctlImage);
    expect(pod({ images: [{ ...args.images[1], dockerfile: "../../etc/Dockerfile" }] })).toThrow(/not a path in the tree/);
    expect(pod({ images: [{ ...args.images[1], context: "/etc" }] })).toThrow(/not a path in the tree/);
    // The hub never sends one, but the agent still refuses it.
    expect(pod({ platform: "linux/riscv64" as DeliveryBuildArgs["platform"] })).toThrow(/not a platform/);
    expect(pod({ images: [{ ...args.images[1], args: { "A=B": "1" } }] })).toThrow(/not a build arg/);
    expect(pod({ images: [{ ...args.images[1], previous: { previous: "latest" } }] })).toThrow(/previous image by digest/);
    expect(pod({ sha: "main" })).toThrow(/not a commit/);
    expect(pod({ images: [] })).toThrow(/one to ten/);
    expect(() => deliveryRepository("fixture", "../prd")).toThrow(/target's name/);
  });

  it("signs in to the push forwarder alone, from a Secret in the delivery namespace", () => {
    const s = deliveryBuildSecret(cfg, client, "afk-delivery-abc123", "tok-1234567890");
    expect(s.metadata.namespace).toBe("fixture-personal-delivery");
    expect(Object.keys(JSON.parse(s.stringData["config.json"]).auths)).toEqual(["afk-cell-agent.afk-cell-fixture.svc:8084"]);
  });

  it("may push only under its target's delivery repository: never an environment's image, nor another target's", () => {
    const scope = deliveryRepository("fixture", "stg");
    expect(pushForwardable("PUT", `/v2/${scope}/web/manifests/${sha}`, scope)).not.toBeNull();
    expect(pushForwardable("GET", `/v2/${scope}/web/blobs/${prev}`, scope)).not.toBeNull();
    expect(pushForwardable("PUT", `/v2/products/fixture/env-web/manifests/${sha}`, scope)).toBeNull();
    expect(pushForwardable("PUT", `/v2/products/fixture/delivery-prd/web/manifests/${sha}`, scope)).toBeNull();
  });

  it("reads each image's digest from its report", () => {
    const log = [`${DELIVERY_BUILD_MARK}web {"containerimage.digest":"${prev}"}`, `${DELIVERY_BUILD_MARK}auth {"containerimage.dig`, "noise"].join("\n");
    expect(deliveryBuildDigests(log)).toEqual({ web: prev });
  });
});

describe("the agent's delivery build", () => {
  it("runs the pod with a token scoped to the target, answers each digest and whether it was emulated, and removes the pod and its sign-in", async () => {
    const made: string[] = [];
    const removed: string[] = [];
    let scopeWhileBuilding: string[] = [];
    const digest = `sha256:${"b".repeat(64)}`;
    // eslint-disable-next-line prefer-const
    let agent: Agent;
    const kube = {
      list: async (p: string) => (p === "/api/v1/nodes" ? [{ status: { nodeInfo: { architecture: "arm64" } } }] : []),
      patch: async () => ({}),
      create: async (p: string, body: any) => {
        made.push(`${p}/${body.metadata.name}`);
        if (p.endsWith("/pods")) scopeWhileBuilding = [...agent.pushTokens.values()];
        return body;
      },
      get: async (p: string) => (p.includes("/deployments/buildkit") ? { status: { readyReplicas: 1 } } : { status: { phase: "Succeeded" } }),
      text: async (p: string) => (p.includes("container=report") ? `${DELIVERY_BUILD_MARK}web {"containerimage.digest":"${digest}"}\n${DELIVERY_BUILD_MARK}auth {"containerimage.digest":"${prev}"}\n` : "built\n"),
      remove: async (p: string) => {
        removed.push(p);
      },
    } as unknown as Kube;
    agent = new Agent(cfg, kube);
    agent.served.set("c1", client);
    const r = (await onFakeClock(() => agent.deliveryBuild(args))) as any;
    expect(r.images.web).toEqual({ ref: `zot.fixture.example.test/products/fixture/delivery-stg/web@${digest}`, repository: "zot.fixture.example.test/products/fixture/delivery-stg/web", digest });
    expect(r.images.auth.digest).toBe(prev);
    expect(r).toMatchObject({ native: "linux/arm64", emulated: true });
    expect(made.map((m) => m.split("/").slice(-2).join("/"))).toEqual([expect.stringMatching(/^secrets\/afk-delivery-/), expect.stringMatching(/^pods\/afk-delivery-/)]);
    expect(scopeWhileBuilding).toEqual(["products/fixture/delivery-stg"]);
    expect(agent.pushTokens.size).toBe(0);
    expect(removed).toHaveLength(2);
  }, 20_000);

  it("refuses a client this cell doesn't serve", async () => {
    const agent = new Agent(cfg, {} as Kube);
    await expect(agent.deliveryBuild(args)).rejects.toThrow(/does not serve/);
  });
});

describe("a delivery build's secrets (AFK-1168)", () => {
  const key = "afk/clients/c1/signing";
  const signed: DeliveryBuildArgs = { ...args, images: [{ ...args.images[0], secrets: [{ id: "bundle_signing_key", key, property: "value" }] }, args.images[1]] };

  it("syncs exactly the named key into a Secret made for the build, through a store of its own on the namespace's delivery identity", () => {
    const [store, es] = deliveryBuildSecretManifests(cfg, client, signed, "afk-delivery-abc123");
    expect(store.path).toBe("/apis/external-secrets.io/v1/namespaces/fixture-personal-delivery/secretstores");
    expect(store.body.spec.provider.vault).toMatchObject({ path: "delivery", auth: { jwt: { role: "delivery", secretRef: { name: "openbao-jwt" } } } });
    expect(es.body.metadata.labels["afk.dev-squad.com/task"]).toBe("delivery-build");
    expect(es.body.spec.target).toMatchObject({ name: "afk-delivery-abc123-secrets", creationPolicy: "Owner", deletionPolicy: "Delete" });
    expect(es.body.spec.data).toEqual([{ secretKey: "s0-0", remoteRef: { key, property: "value" } }]);
    expect(deliveryBuildSecretManifests(cfg, client, args, "afk-delivery-abc123")).toEqual([]);
  });

  it("mounts it into that image's build alone, as BuildKit's --secret, and never the delivery identity", () => {
    const pod = deliveryBuildPod(cfg, client, signed, "afk-delivery-abc123", "afk-delivery-abc123", cfg.buildctlImage);
    const [, web, auth] = pod.spec.initContainers;
    expect(web.args.join(" ")).toContain("--secret id=bundle_signing_key,src=/secrets/bundle_signing_key");
    expect(web.volumeMounts).toContainEqual({ name: "secrets-0", mountPath: "/secrets", readOnly: true });
    expect(auth.args.join(" ")).not.toContain("--secret");
    expect(auth.volumeMounts.map((m: any) => m.name)).not.toContain("secrets-0");
    expect(pod.spec.containers[0].volumeMounts.map((m: any) => m.name)).not.toContain("secrets-0");
    expect(pod.spec.volumes).toContainEqual({ name: "secrets-0", secret: { secretName: "afk-delivery-abc123-secrets", defaultMode: 0o440, items: [{ key: "s0-0", path: "bundle_signing_key" }] } });
    expect(JSON.stringify(pod)).not.toContain("openbao-jwt");
  });

  it("is refused another client's secret, a path out of its own, and a bad id", () => {
    const one = (x: { id: string; key: string; property: string }) => () => deliveryBuildSecretManifests(cfg, client, { ...args, images: [{ ...args.images[0], secrets: [x] }] }, "afk-delivery-abc123");
    expect(one({ id: "k", key: "afk/clients/c2/signing", property: "value" })).toThrow(/this client's delivery secrets/);
    expect(one({ id: "k", key: "afk/clients/c1/../c2/signing", property: "value" })).toThrow(/this client's delivery secrets/);
    expect(one({ id: "k", key: "afk/environments/c1/x", property: "value" })).toThrow(/this client's delivery secrets/); // gitleaks:allow (an OpenBao path and a BuildKit id, not a secret)
    expect(one({ id: "a,src=/etc/passwd", key, property: "value" })).toThrow(/BuildKit secret id/);
  });

  it("waits for the sync before the pod, and removes the store, the ExternalSecret and the synced Secret with it", async () => {
    const made: string[] = [];
    const removed: string[] = [];
    const digest = `sha256:${"b".repeat(64)}`;
    const kube = {
      list: async (p: string) => (p === "/api/v1/nodes" ? [{ status: { nodeInfo: { architecture: "amd64" } } }] : []),
      patch: async () => ({}),
      create: async (p: string, body: any) => {
        made.push(`${p.split("/").at(-1)}/${body.metadata.name}`);
        return body;
      },
      get: async (p: string) =>
        p.includes("/deployments/buildkit") ? { status: { readyReplicas: 1 } } : p.endsWith("-secrets") ? { data: { "s0-0": "eA==" } } : { status: { phase: "Succeeded" } },
      text: async (p: string) => (p.includes("container=report") ? `${DELIVERY_BUILD_MARK}web {"containerimage.digest":"${digest}"}\n${DELIVERY_BUILD_MARK}auth {"containerimage.digest":"${prev}"}\n` : "built\n"),
      remove: async (p: string) => {
        removed.push(p);
      },
    } as unknown as Kube;
    const agent = new Agent(cfg, kube);
    agent.served.set("c1", client);
    await onFakeClock(() => agent.deliveryBuild(signed));
    expect(made.map((m) => m.split("/")[0])).toEqual(["secrets", "secretstores", "externalsecrets", "pods"]);
    expect(removed.map((p) => p.split("/").slice(-2).join("/"))).toEqual(
      expect.arrayContaining([expect.stringMatching(/^externalsecrets\/afk-delivery-/), expect.stringMatching(/^secretstores\/afk-delivery-/), expect.stringMatching(/^secrets\/afk-delivery-.*-secrets$/)]),
    );
    expect(agent.building.size).toBe(0);
  }, 20_000);
});

describe("the agent's read of a target registry (AFK-1195)", () => {
  /** A cluster whose one Job ends as `ends`, and whose containers log `logs`. */
  function cluster(ends: "succeeded" | "failed", logs: Record<string, string>) {
    const jobs: any[] = [];
    const kube = {
      create: async (_p: string, body: any) => {
        jobs.push(body);
        return body;
      },
      get: async () => ({ status: { [ends]: 1 } }),
      list: async () => [{ metadata: { name: "pod-1" } }],
      text: async (p: string) => logs[/container=([a-z-]+)/.exec(p)?.[1] ?? ""] ?? "",
    } as unknown as Kube;
    const agent = new Agent(cfg, kube);
    agent.served.set("c1", client);
    agent.logOf = async (_ns: string, _pod: string, c: string) => logs[c] ?? "";
    return { agent, jobs };
  }
  const ref = "registry.fixture-target.svc:5000/delivered/cellproof/web:stg";

  it("reads it as a Job in the client's delivery namespace, under its delivery identity, signed in only for that registry", async () => {
    const digest = `sha256:${"c".repeat(64)}`;
    const { agent, jobs } = cluster("succeeded", { digest: `{"mediaType":"application/vnd.oci.image.manifest.v1+json","digest":"${digest}","size":1}` });
    expect(await onFakeClock(() => agent.digest({ clientId: "c1", ref, credential: "openbao:delivery/board/clients/c1/target-registry" }))).toEqual({ digest });
    const job = jobs[0];
    expect(job.metadata.namespace).toBe("fixture-personal-delivery");
    expect(job.metadata.labels["afk.dev-squad.com/task"]).toBe("digest");
    const spec = job.spec.template.spec;
    expect(spec.automountServiceAccountToken).toBe(false);
    expect(Object.fromEntries(spec.initContainers[0].env.map((e: any) => [e.name, e.value]))).toMatchObject({ CRED: "board/clients/c1/target-registry", HOST: "registry.fixture-target.svc:5000" });
    expect(spec.containers[0].args).toEqual(["manifest", "fetch", "--descriptor", "--registry-config", "/work/config.json", "--plain-http", ref]);
  });

  it("answers null where the tag names nothing, and fails where the sign-in was refused, whatever status it names", async () => {
    const { agent: unknown } = cluster("failed", { digest: "Error: failed to fetch: manifest unknown: not found" });
    expect(await onFakeClock(() => unknown.digest({ clientId: "c1", ref, credential: null }))).toEqual({ digest: null });
    const { agent: refused } = cluster("failed", { "sign-in": "OpenBao refused the target's sign-in: 404" });
    await expect(onFakeClock(() => refused.digest({ clientId: "c1", ref, credential: "x" }))).rejects.toThrow(/reading .* failed/);
  });

  it("refuses something that isn't a registry's tag, and a client it doesn't serve", async () => {
    const { agent } = cluster("succeeded", {});
    await expect(agent.digest({ clientId: "c1", ref: "registry.x/a@sha256:00", credential: null })).rejects.toThrow(/not a registry's tag/);
    await expect(agent.digest({ clientId: "c2", ref, credential: null })).rejects.toThrow(/does not serve/);
  });
});
