import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { connect } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  Agent,
  checkPod,
  placementFor,
  placementPatch,
  placementReview,
  poolArchitectures,
  readConfig,
  REVIEW_HOLD_FACTOR,
  REVIEW_KEEP_ALIVE_MS,
  REVIEW_MAX_BYTES,
  REVIEW_TIMEOUT_MS,
  reviewHeldBytes,
  sessionSandbox,
  warmPool,
  type CheckArgs,
  type Kube,
  type SessionArgs,
} from "./agent.mts";
import { stampStandIn } from "./chart-image.fixture";
import { helmTemplate } from "../src/lib/delivery/helm-template.fixture";

// A cell's steady client pool, and placing its clients' pods where the
// cluster serves no MutatingAdmissionPolicy (AFK-1290).

const env = {
  CELL_NAME: "sp",
  CELL_NAMESPACE: "afk-cell-sp",
  HUB_MACHINES: "https://machines.example.test",
  HUB_JOIN: "https://join.example.test",
  CELL_ZOT_HOST: "zot.sp.example.test",
  CELL_CLIENT_ROLE: "afk-cell-sp-client",
  CELL_NODE_SELECTOR: JSON.stringify({ "afk.dev-squad.com/cell": "sp" }),
  CELL_TOLERATION: JSON.stringify({ key: "afk.dev-squad.com/cell", value: "sp" }),
  CELL_SESSIONS: JSON.stringify({ memory: "12Gi", reserve: "4Gi" }),
};
const steadyEnv = {
  ...env,
  CELL_STEADY_NODE_SELECTOR: JSON.stringify({ "afk.dev-squad.com/pool": "steady" }),
  CELL_STEADY_TOLERATION: JSON.stringify({ key: "afk.dev-squad.com/steady", value: "sp" }),
};
const plain = readConfig(env);
const steady = readConfig(steadyEnv);
const client = { id: "c1", slug: "acme", name: "A client" };
const ns = (purpose: string) => ({ "afk.dev-squad.com/cell": "sp", "afk.dev-squad.com/client": "c1", "afk.dev-squad.com/purpose": purpose });

const POOL = { key: "afk.dev-squad.com/cell", operator: "Equal", value: "sp", effect: "NoSchedule" };
const STEADY = { key: "afk.dev-squad.com/steady", operator: "Equal", value: "sp", effect: "NoSchedule" };

/** A pod spec with the patch applied, as the API server would. */
function patched(spec: Record<string, any>, ops: Record<string, any>[]): Record<string, any> {
  const pod = structuredClone({ spec });
  for (const op of ops) {
    expect(op.op).toBe("add");
    const parts = (op.path as string).split("/").slice(1).map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
    let at: any = pod;
    for (const p of parts.slice(0, -1)) at = at[p];
    const last = parts[parts.length - 1];
    if (last === "-") at.push(op.value);
    else at[last] = op.value;
  }
  return pod.spec;
}

describe("a cell's steady pool (AFK-1290)", () => {
  it("reads the chart's steady pool and environments' pool, and none where it names neither", () => {
    expect(plain.steady).toBeNull();
    expect(plain.environmentsPool).toBeNull();
    expect(steady.steady).toEqual({ nodeSelector: { "afk.dev-squad.com/pool": "steady" }, toleration: { key: "afk.dev-squad.com/steady", value: "sp" } });
    // A self-upgrade from old values names an empty selector and a null toleration.
    expect(readConfig({ ...env, CELL_STEADY_NODE_SELECTOR: "{}", CELL_STEADY_TOLERATION: "null", CELL_ENV_POOL: "null" }).steady).toBeNull();
    expect(readConfig({ ...env, CELL_ENV_POOL: JSON.stringify({ key: "afk.dev-squad.com/environments", value: "sp", spot: true }) }).environmentsPool).toEqual({
      nodeSelector: {},
      toleration: { key: "afk.dev-squad.com/environments", value: "sp", spot: true },
    });
  });

  it("puts environments on the steady pool, the environments' own before it, and every other client pod on the cell's pool", () => {
    expect(placementFor(steady, ns("environment"))).toEqual(steady.steady);
    expect(placementFor(plain, ns("environment"))?.toleration).toEqual({ key: "afk.dev-squad.com/cell", value: "sp" });
    const envPool = readConfig({ ...steadyEnv, CELL_ENV_POOL: JSON.stringify({ key: "afk.dev-squad.com/environments", value: "sp" }) });
    expect(placementFor(envPool, ns("environment"))?.toleration?.key).toBe("afk.dev-squad.com/environments");
    for (const purpose of ["workloads", "delivery", "checks", "sessions", "builds"]) expect(placementFor(steady, ns(purpose))?.toleration?.key).toBe("afk.dev-squad.com/cell");
    // Never outside the cell's clients' namespaces: the cell's own, another cell's, the hub's.
    expect(placementFor(steady, { "afk.dev-squad.com/cell": "sp" })).toBeNull();
    expect(placementFor(steady, { ...ns("environment"), "afk.dev-squad.com/cell": "devsquad" })).toBeNull();
    expect(placementFor(steady, {})).toBeNull();
  });

  it("places an environment's pod, made by a chart, CNPG or a virtual cluster, on the steady pool", () => {
    const bare = patched({ containers: [{ name: "pg" }] }, placementPatch(steady, { spec: { containers: [{ name: "pg" }] } }, ns("environment")));
    expect(bare.tolerations).toEqual([STEADY]);
    expect(bare.nodeSelector).toEqual({ "afk.dev-squad.com/pool": "steady" });
    // Its own tolerations and selector stay; only what it lacks is added.
    const own = { containers: [], tolerations: [{ key: "x", operator: "Exists" }], nodeSelector: { "kubernetes.io/arch": "amd64" } };
    const kept = patched(own, placementPatch(steady, { spec: own }, ns("environment")));
    expect(kept.tolerations).toEqual([{ key: "x", operator: "Exists" }, STEADY]);
    expect(kept.nodeSelector).toEqual({ "kubernetes.io/arch": "amd64", "afk.dev-squad.com/pool": "steady" });
  });

  it("builds the selector from the taint's key and value where the pool names no labels, as the policy does", () => {
    const p = patched({ containers: [] }, placementPatch(plain, { spec: { containers: [] } }, ns("workloads")));
    expect(p).toMatchObject({ tolerations: [POOL], nodeSelector: { "afk.dev-squad.com/cell": "sp" } });
  });

  it("leaves a pod already placed on one of the cell's pools, and never overrides a key the pod names (a RuntimeClass's)", () => {
    expect(placementPatch(steady, { spec: { tolerations: [POOL] } }, ns("environment"))).toEqual([]);
    expect(placementPatch(steady, { spec: { tolerations: [STEADY] } }, ns("sessions"))).toEqual([]);
    const kata = { containers: [], nodeSelector: { "afk.dev-squad.com/cell": "kata" } };
    expect(patched(kata, placementPatch(plain, { spec: kata }, ns("checks"))).nodeSelector).toEqual({ "afk.dev-squad.com/cell": "kata" });
  });

  it("adds AKS's Spot toleration for a Spot environments' pool", () => {
    const spot = readConfig({ ...env, CELL_ENV_POOL: JSON.stringify({ key: "afk.dev-squad.com/environments", value: "sp", spot: true }) });
    const p = patched({ containers: [] }, placementPatch(spot, { spec: { containers: [] } }, ns("environment")));
    expect(p.tolerations.map((t: { key: string }) => t.key)).toEqual(["afk.dev-squad.com/environments", "kubernetes.azure.com/scalesetpriority"]);
  });

  it("answers an AdmissionReview by its uid, patching only a pod's create", () => {
    const review = (kind: string, operation = "CREATE") => ({ request: { uid: "u-1", kind: { group: "", version: "v1", kind }, operation, namespace: "acme-acme-shop-integration", object: { spec: { containers: [] } } } });
    const r = placementReview(steady, review("Pod"), ns("environment")) as any;
    expect(r).toMatchObject({ apiVersion: "admission.k8s.io/v1", kind: "AdmissionReview", response: { uid: "u-1", allowed: true, patchType: "JSONPatch" } });
    expect(JSON.parse(Buffer.from(r.response.patch, "base64").toString())[0].value).toEqual([STEADY]);
    expect((placementReview(steady, review("Service"), ns("environment")) as any).response).toEqual({ uid: "u-1", allowed: true });
    expect((placementReview(steady, review("Pod", "UPDATE"), ns("environment")) as any).response).toEqual({ uid: "u-1", allowed: true });
    expect((placementReview(steady, review("Pod"), {}) as any).response).toEqual({ uid: "u-1", allowed: true });
  });

  const order = {
    clientId: "c1",
    pool: "warm-conversation",
    replicas: 1,
    runnerImage: "afk/runner:abc",
    toolchain: { image: "afk/default:abc", uid: 1000, gid: 1000, path: "/usr/bin" },
    resources: { requests: { memory: "1536Mi" }, limits: { memory: "1536Mi" } },
    memoryBytes: 1536 * 1024 ** 2,
  };
  const session = "0b9183c8-a8e0-4fcf-9f8e-f561d5eebb99";
  const args: SessionArgs = {
    clientId: "c1",
    session,
    name: `s-${session}`.slice(0, 42),
    job: "do",
    product: "shop",
    runnerImage: "afk/runner:abc",
    toolchain: { image: "afk/default:abc", uid: 1000, gid: 1000, path: "/usr/bin" },
    resources: { requests: { memory: "6Gi" }, limits: { memory: "6Gi" } },
    memoryBytes: 6 * 1024 ** 3,
    ticket: "afkboot.abcdefghijklmnopqrstuvwxyz012345",
  };

  it("puts warm pods on the steady pool, and cold sessions and checks on the cell's pool", () => {
    const warm = warmPool(steady, client, order).template.spec.podTemplate.spec;
    expect(warm).toMatchObject({ nodeSelector: { "afk.dev-squad.com/pool": "steady" }, tolerations: [STEADY] });
    const cold = sessionSandbox(steady, client, args).spec.podTemplate.spec;
    expect(cold).toMatchObject({ nodeSelector: { "afk.dev-squad.com/cell": "sp" }, tolerations: [POOL] });
    const check = checkPod(steady, client, { clientId: "c1", name: "afk-check-0a1b2c3d", image: "alpine:3", run: "true", setup: null, setupImage: "alpine:3", env: {}, memoryBytes: 1 << 29, cpuMillis: 500, setupMemoryBytes: 0, setupCpuMillis: null, timeoutMs: 60_000, services: [], tree: "t".repeat(32), repos: [] } as unknown as CheckArgs);
    expect(check.spec).toMatchObject({ nodeSelector: { "afk.dev-squad.com/cell": "sp" }, tolerations: [POOL] });
  });

  it("keeps a warm pod on the cell's pool where no steady pool is named", () => {
    expect(warmPool(plain, client, order).template.spec.podTemplate.spec).toMatchObject({ nodeSelector: { "afk.dev-squad.com/cell": "sp" }, tolerations: [POOL] });
  });

  it("builds for the steady pool's nodes as well as the cell's pool's", () => {
    const node = (labels: Record<string, string>, architecture: string) => ({ metadata: { labels }, status: { nodeInfo: { architecture } } });
    const nodes = [node({}, "arm64"), node({ "afk.dev-squad.com/cell": "sp" }, "amd64"), node({ "afk.dev-squad.com/pool": "steady" }, "arm64")];
    expect(poolArchitectures(nodes, plain)).toEqual(["amd64"]);
    expect(poolArchitectures(nodes, steady)).toEqual(["amd64", "arm64"]);
    // The cell's pool at zero: its steady pool's nodes still say what to build for.
    expect(poolArchitectures([nodes[0], nodes[2]], steady)).toEqual(["arm64"]);
  });

  it("serves the webhook over TLS where the fence's certificate is mounted, reading each namespace's labels", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-place-"));
    try {
      execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-keyout", path.join(dir, "tls.key"), "-out", path.join(dir, "tls.crt")], { stdio: "ignore" });
      const reads: string[] = [];
      const kube = {
        get: async (p: string) => {
          reads.push(p);
          return { metadata: { labels: ns("environment") } };
        },
      } as unknown as Kube;
      const agent = new Agent(steady, kube);
      expect(agent.admissionWebhook(path.join(dir, "missing"), 0)).toBeNull();
      const server = agent.admissionWebhook(dir, 0)!;
      await new Promise((r) => server.once("listening", r));
      const port = (server.address() as { port: number }).port;
      const post = (url: string, body: unknown) =>
        new Promise<{ status: number; body: any }>((resolve, reject) => {
          const req = request(`https://127.0.0.1:${port}${url}`, { method: "POST", rejectUnauthorized: false, headers: { "content-type": "application/json" } }, (res) => {
            let text = "";
            res.on("data", (c) => (text += c));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text.startsWith("{") ? JSON.parse(text) : text }));
          });
          req.on("error", reject);
          req.end(JSON.stringify(body));
        });
      const review = { apiVersion: "admission.k8s.io/v1", kind: "AdmissionReview", request: { uid: "u-2", kind: { group: "", version: "v1", kind: "Pod" }, operation: "CREATE", namespace: "acme-acme-shop-integration", object: { spec: { containers: [] } } } };
      const a = await post("/place", review);
      expect(a.status).toBe(200);
      expect(a.body.response).toMatchObject({ uid: "u-2", allowed: true, patchType: "JSONPatch" });
      await post("/place", review);
      expect(reads).toEqual(["/api/v1/namespaces/acme-acme-shop-integration", "/apis/scheduling.k8s.io/v1/priorityclasses/afk-cell-sp-standing"]);
      expect((await post("/other", review)).status).toBe(404);
      // A review past the 4 MiB the agent once cut at is read whole and answered, never a parse error (AFK-8997).
      const large = { ...review, request: { ...review.request, uid: "u-3", object: { metadata: { annotations: { big: "x".repeat(5 << 20) } }, spec: { containers: [] } } } };
      const b = await post("/place", large);
      expect(b.status).toBe(200);
      expect(b.body.response).toMatchObject({ uid: "u-3", allowed: true });
      // Past REVIEW_MAX_BYTES a body is refused before more of it is read (AFK-9955): sent in parts with no length, and
      // with a length, each reads the 413 rather than a reset, the agent having read no more than the bound and a part.
      const sockets: import("node:net").Socket[] = [];
      server.on("secureConnection", (s) => sockets.push(s));
      const past = (length: boolean) =>
        new Promise<{ status: number; text: string; read: number }>((resolve, reject) => {
          const before = sockets.length;
          const size = REVIEW_MAX_BYTES + (1 << 20);
          const part = Buffer.alloc(64 << 10, "x");
          const req = request(
            `https://127.0.0.1:${port}/place`,
            { method: "POST", rejectUnauthorized: false, headers: { "content-type": "application/json", ...(length ? { "content-length": String(size) } : {}) } },
            (res) => {
              let text = "";
              res.on("data", (c) => (text += c));
              res.on("end", () => resolve({ status: res.statusCode ?? 0, text, read: sockets.slice(before).reduce((n, s) => n + s.bytesRead, 0) }));
              res.on("error", () => resolve({ status: res.statusCode ?? 0, text, read: sockets.slice(before).reduce((n, s) => n + s.bytesRead, 0) }));
            },
          );
          let answered = false;
          req.on("response", () => (answered = true));
          // Writes past the refusal fail once the agent drops the socket; only an error before any answer fails the test.
          req.on("error", (e) => (answered ? undefined : reject(e)));
          let sent = 0;
          const more = () => {
            while (sent < size) {
              sent += part.length;
              if (!req.write(part)) return void req.once("drain", more);
            }
            req.end();
          };
          more();
        });
      for (let i = 0; i < 20; i++) {
        for (const length of [false, true]) {
          const c = await past(length);
          expect(c.status).toBe(413);
          expect(c.text).toBe("a review is at most 8 MiB\n");
          expect(c.read).toBeLessThan(REVIEW_MAX_BYTES + (1 << 20));
          if (length) expect(c.read).toBeLessThan(1 << 20);
        }
      }
      // A review the API server could send still reads whole after them.
      expect((await post("/place", large)).status).toBe(200);
      server.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// How many reviews the webhooks hold at once, and for how long (AFK-10612): whatever reaches the port, the agent's memory
// for reviews stays under its budget, and a review sent slowly is ended once the API server has given up on it.
describe("the webhooks' budget and timeouts (AFK-10612)", () => {
  // A review whose object carries `[{},{},…]`, the shape whose parse holds the most per byte, to just under `size`.
  const crafted = (size: number) => {
    const head = '{"apiVersion":"admission.k8s.io/v1","kind":"AdmissionReview","request":{"uid":"u-9","kind":{"group":"","version":"v1","kind":"Pod"},"operation":"CREATE","namespace":"acme-acme-shop-integration","object":{"spec":{"containers":[]},"x":[';
    const tail = "{}]}}}";
    return Buffer.from(head + "{},".repeat(Math.floor((size - head.length - tail.length) / 3)) + tail);
  };
  const serve = async (opts: { timeoutMs?: number; keepAliveMs?: number } = {}) => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-place-"));
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-keyout", path.join(dir, "tls.key"), "-out", path.join(dir, "tls.crt")], { stdio: "ignore" });
    const kube = { get: async () => ({ metadata: { labels: ns("environment") } }) } as unknown as Kube;
    const agent = new Agent(steady, kube);
    const server = agent.admissionWebhook(dir, 0, opts)!;
    await new Promise((r) => server.once("listening", r));
    const port = (server.address() as { port: number }).port;
    // A POST whose body the caller writes when it likes: `send` writes it whole, and `done` is the answer.
    const open = (length: number) => {
      let answered = false;
      let req!: ReturnType<typeof request>;
      const done = new Promise<{ status: number; text: string }>((resolve, reject) => {
        req = request(`https://127.0.0.1:${port}/place`, { method: "POST", rejectUnauthorized: false, headers: { "content-type": "application/json", "content-length": String(length) } }, (res) => {
          answered = true;
          let text = "";
          res.on("data", (c) => (text += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
          res.on("error", () => resolve({ status: res.statusCode ?? 0, text }));
        });
        // Writes past a refusal fail once the agent drops the socket; only an error before any answer fails the test.
        req.on("error", (e) => (answered ? undefined : reject(e)));
      });
      req.flushHeaders();
      return { req, done };
    };
    const post = async (body: Buffer) => {
      const { req, done } = open(body.length);
      req.end(body);
      return done;
    };
    const drained = async () => {
      for (let i = 0; i < 100 && agent.reviewsHeld !== 0; i++) await new Promise((r) => setTimeout(r, 50));
      return agent.reviewsHeld;
    };
    const close = () => {
      server.closeAllConnections();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    };
    return { agent, server, port, open, post, drained, close };
  };
  const pod = Buffer.from(JSON.stringify({ apiVersion: "admission.k8s.io/v1", kind: "AdmissionReview", request: { uid: "u-1", kind: { group: "", version: "v1", kind: "Pod" }, operation: "CREATE", namespace: "acme-acme-shop-integration", object: { spec: { containers: [] } } } }));

  it("holds a quarter of the agent's memory limit, never less than one review at the per-body bound", () => {
    expect(reviewHeldBytes(1024 ** 3)).toBe(256 << 20);
    expect(reviewHeldBytes(null)).toBe(256 << 20);
    expect(reviewHeldBytes(4 * 1024 ** 3)).toBe(1024 ** 3);
    expect(reviewHeldBytes(256 << 20)).toBe(REVIEW_MAX_BYTES * REVIEW_HOLD_FACTOR);
    // At the chart's 1Gi one review at the bound fits, and two don't.
    expect(REVIEW_MAX_BYTES * REVIEW_HOLD_FACTOR).toBeLessThanOrEqual(reviewHeldBytes(null));
    expect(2 * REVIEW_MAX_BYTES * REVIEW_HOLD_FACTOR).toBeGreaterThan(reviewHeldBytes(null));
  });

  it("reserves more per byte than the worst body held while it is read, copied and parsed", () => {
    // Measured in a node of its own, with --expose-gc: the agent's chunks, their copy whole, the string and the
    // parse, all held at once, for each shape whose parse holds the most per byte.
    const script = `
      const size = ${REVIEW_MAX_BYTES - 1024};
      for (const shape of ["{}", "[]", "0", '""']) {
        const body = Buffer.from("[" + (shape + ",").repeat(Math.floor((size - 2) / (shape.length + 1)) - 1) + shape + "]");
        gc();
        const at = process.memoryUsage();
        const chunks = [];
        for (let i = 0; i < body.length; i += 65536) chunks.push(Buffer.from(body.subarray(i, i + 65536)));
        const whole = Buffer.concat(chunks);
        const text = whole.toString("utf8");
        const parsed = JSON.parse(text);
        const now = process.memoryUsage();
        console.log(shape, ((now.heapUsed + now.external - at.heapUsed - at.external) / body.length).toFixed(2), parsed.length > 0 && chunks.length > 0 && text.length > 0);
      }`;
    const out = execFileSync(process.execPath, ["--expose-gc", "-e", script], { encoding: "utf8" });
    const factors = out.trim().split("\n").map((l) => Number(l.split(" ")[1]));
    expect(factors).toHaveLength(4);
    // `[{},…]` is the worst, and still under the factor each review reserves.
    expect(Math.max(...factors)).toBeGreaterThan(10);
    for (const f of factors) expect(f).toBeLessThan(REVIEW_HOLD_FACTOR);
  });

  it("refuses a review past the budget before reading it, holds no more than the budget, and gives it all back", async () => {
    const { agent, open, post, drained, close } = await serve();
    try {
      const body = crafted(REVIEW_MAX_BYTES - 1024);
      expect(body.length).toBeLessThanOrEqual(REVIEW_MAX_BYTES);
      // Three of the worst at the per-body bound at once: one fits the budget, and the others are refused on their
      // headers alone, before any of their bodies is sent.
      const flood = [open(body.length), open(body.length), open(body.length)];
      const refused: { status: number; text: string }[] = [];
      await new Promise<void>((resolve) => flood.forEach((f) => f.done.then((a) => (refused.push(a), refused.length === 2 && resolve()))));
      expect(refused.map((a) => a.status)).toEqual([503, 503]);
      expect(refused[0].text).toBe("the cell agent is reading as many reviews as it holds at once\n");
      expect(agent.reviewsHeld).toBe(body.length * REVIEW_HOLD_FACTOR);
      expect(agent.reviewsHeld).toBeLessThanOrEqual(reviewHeldBytes(null));
      for (const f of flood) f.req.end(body);
      const answers = await Promise.all(flood.map((f) => f.done));
      expect(answers.map((a) => a.status).sort()).toEqual([200, 503, 503]);
      // Every reservation is given back, and a pod's review is answered after the flood.
      expect(await drained()).toBe(0);
      expect((await post(pod)).status).toBe(200);
      expect(await drained()).toBe(0);
    } finally {
      close();
    }
  }, 60_000);

  it("ends a review sent too slowly, and a handshake never finished, and gives its reservation back", async () => {
    expect(REVIEW_TIMEOUT_MS).toBe(15_000);
    const { agent, port, open, post, drained, close } = await serve({ timeoutMs: 1_000 });
    try {
      // A trickle: a byte every 100 ms of a body that would take minutes.
      const at = Date.now();
      const { req, done } = open(1 << 20);
      const drip = setInterval(() => req.write("x"), 100);
      const answer = await done.finally(() => clearInterval(drip));
      expect(answer.status).toBe(408);
      expect(Date.now() - at).toBeLessThan(5_000);
      expect(await drained()).toBe(0);
      // A connection that never starts its TLS handshake is dropped too.
      const shut = Date.now();
      await new Promise<void>((resolve) => {
        const s = connect(port, "127.0.0.1");
        s.on("error", () => undefined);
        s.on("close", () => resolve());
      });
      expect(Date.now() - shut).toBeLessThan(5_000);
      expect(agent.reviewsHeld).toBe(0);
      expect((await post(pod)).status).toBe(200);
    } finally {
      close();
    }
  }, 30_000);
});

// The API server pools its connections to a webhook and closes one idle at 90 s, client-go's transport's
// IdleConnTimeout, so the agent keeps one longer and the API server closes first (AFK-12583).
describe("the webhooks' idle connections (AFK-12583)", () => {
  const pod = JSON.stringify({ apiVersion: "admission.k8s.io/v1", kind: "AdmissionReview", request: { uid: "u-1", kind: { group: "", version: "v1", kind: "Pod" }, operation: "CREATE", namespace: "acme-acme-shop-integration", object: { spec: { containers: [] } } } });
  const review = `POST /place HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(pod)}\r\n\r\n${pod}`;
  const serve = async (opts: { timeoutMs?: number; keepAliveMs?: number }) => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-place-"));
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-keyout", path.join(dir, "tls.key"), "-out", path.join(dir, "tls.crt")], { stdio: "ignore" });
    const kube = { get: async () => ({ metadata: { labels: ns("environment") } }) } as unknown as Kube;
    const server = new Agent(steady, kube).admissionWebhook(dir, 0, opts)!;
    await new Promise((r) => server.once("listening", r));
    // One connection held as the API server's pool holds it: a review is written down it whether or not the agent
    // has closed it, and `answers` counts what came back on it.
    const socket = tlsConnect({ port: (server.address() as { port: number }).port, host: "127.0.0.1", rejectUnauthorized: false });
    let read = "";
    socket.on("data", (c: Buffer) => (read += c.toString("utf8")));
    socket.on("error", () => undefined);
    const answers = () => read.split("HTTP/1.1 200 OK").length - 1;
    const answered = async (n: number) => {
      for (let i = 0; i < 100 && answers() < n; i++) await new Promise((r) => setTimeout(r, 20));
      return answers();
    };
    await new Promise((r) => socket.once("secureConnect", r));
    const close = () => {
      socket.destroy();
      server.closeAllConnections();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    };
    return { server, socket, answers, answered, close };
  };

  it("leaves a review sent down a connection the agent closed idle unanswered, the EOF the API server reads", async () => {
    const { socket, answers, answered, close } = await serve({ keepAliveMs: 200 });
    try {
      socket.write(review);
      expect(await answered(1)).toBe(1);
      // The agent closes the idle connection; the next review goes down it as the pool sends it, and nothing answers.
      await new Promise<void>((resolve) => socket.once("end", () => resolve()));
      try {
        socket.write(review);
      } catch {
        // A write the closed socket refuses is the same EOF.
      }
      if (!socket.destroyed) await new Promise((r) => socket.once("close", r));
      expect(answers()).toBe(1);
    } finally {
      close();
    }
  });

  it("keeps an idle connection past the API server's 90 s, and past the reviews' own timeouts", async () => {
    expect(REVIEW_KEEP_ALIVE_MS).toBeGreaterThan(90_000);
    const { server, socket, answers, answered, close } = await serve({ timeoutMs: 500 });
    try {
      expect(server.keepAliveTimeout).toBe(REVIEW_KEEP_ALIVE_MS);
      socket.write(review);
      expect(await answered(1)).toBe(1);
      // Idle past the handshake, headers and request timeouts: those time a review, not the wait between two.
      await new Promise((r) => setTimeout(r, 1_200));
      expect(socket.readableEnded).toBe(false);
      socket.write(review);
      expect(await answered(2)).toBe(2);
      expect(answers()).toBe(2);
    } finally {
      close();
    }
  });
});

// The chart, rendered both ways: where helm is on the machine (not in the lander's container).
const helm = (() => {
  try {
    execFileSync("helm", ["version", "--short"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!helm)("the cell chart's placement (AFK-1290)", () => {
  const render = (values: string, part: "fence" | "cell") => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-chart-"));
    try {
      cpSync(path.join(__dirname, "../deploy/cell/chart"), path.join(dir, "c"), { recursive: true });
      // The agent's image as a release stamps it: a chart naming none renders no agent (AFK-7337).
      stampStandIn(path.join(dir, "c"));
      writeFileSync(path.join(dir, "v.yaml"), values);
      return helmTemplate(["template", "f", path.join(dir, "c"), "-n", "afk-cell-sp", "-f", path.join(dir, "v.yaml"), "--set", `part=${part}`]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const base = `name: sp
hub: { machines: https://m.example.test, join: https://j.example.test }
zot: { hostname: zot.sp.example.test }
sessions: { memory: 12Gi }
environments: { domain: sp.example.test, ingress: nginx, nginxPods: { namespace: ingress-nginx, labels: { app: nginx } } }
`;
  const steadyValues = `steadyPool: { nodeSelector: { afk.dev-squad.com/pool: steady }, toleration: { key: afk.dev-squad.com/steady, value: sp } }\n`;

  it("renders the webhook, its certificate and the agent's port where placeByPolicy is false, and no policy", () => {
    const values = `${base}pool: { nodeSelector: { afk.dev-squad.com/cell: sp }, toleration: { key: afk.dev-squad.com/cell, value: sp }, placeByPolicy: false }\n${steadyValues}`;
    const fence = render(values, "fence");
    expect(fence).toContain("kind: MutatingWebhookConfiguration");
    expect(fence).toContain("service: { name: afk-cell-agent, namespace: afk-cell-sp, path: /place, port: 8443 }");
    expect(fence).toMatch(/- \{ key: afk\.dev-squad\.com\/client, operator: Exists \}\n {4}rules:/);
    expect(fence).toContain("name: afk-cell-placement-tls");
    expect(fence).not.toMatch(/^kind: MutatingAdmissionPolicy$/m);
    const cell = render(values, "cell");
    expect(cell).toContain("{ name: CELL_STEADY_TOLERATION, value: \"{\\\"key\\\":\\\"afk.dev-squad.com/steady\\\",\\\"value\\\":\\\"sp\\\"}\" }");
    expect(cell).toContain("- { name: place, port: 8443, targetPort: place }");
    expect(cell).toContain("- ports: [{ port: 8443 }]");
  });

  it("lets only network.webhookSources and the agent's own pods reach 8443 where a cell names them (AFK-10612)", () => {
    const values = `${base}pool: { nodeSelector: { afk.dev-squad.com/cell: sp }, toleration: { key: afk.dev-squad.com/cell, value: sp }, placeByPolicy: false }\n`;
    // The API server's sources, and a probe's from a board's own namespace where one probes the port from outside the cell.
    const sources = `network:\n  webhookSources:\n    - ipBlock: { cidr: 10.41.0.0/28 }\n    - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: kube-system } }\n      podSelector: { matchLabels: { app: konnectivity-agent } }\n    - namespaceSelector: { matchLabels: { kubernetes.io/metadata.name: afk } }\n`;
    const policy = (cell: string) => cell.split("\n---\n").find((d) => /^ {2}name: afk-cell-agent$/m.test(d) && d.includes("kind: NetworkPolicy"))!;
    const named = policy(render(values + sources, "cell"));
    expect(named).not.toContain("- ports: [{ port: 8443 }]");
    const rule = (parse(named).spec.ingress as { from?: unknown[]; ports: { port: number }[] }[]).filter((r) => r.ports.some((p) => p.port === 8443));
    expect(rule).toEqual([
      {
        from: [
          { ipBlock: { cidr: "10.41.0.0/28" } },
          { namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "kube-system" } }, podSelector: { matchLabels: { app: "konnectivity-agent" } } },
          { namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": "afk" } } },
          { podSelector: { matchLabels: { app: "afk-cell-agent" } } },
        ],
        ports: [{ port: 8443 }],
      },
    ]);
    // Named nowhere, the port stays open to any source, as before.
    expect(policy(render(values, "cell"))).toContain("    - ports: [{ port: 8443 }]");
  });

  it("lets the node's own address reach 8443 alone, by Cilium's host entity in the fence, where network.webhookFromNode is set (AFK-13695)", () => {
    const values = `${base}pool: { nodeSelector: { afk.dev-squad.com/cell: sp }, toleration: { key: afk.dev-squad.com/cell, value: sp }, placeByPolicy: false }\n`;
    const docs = (out: string) => out.split("\n---\n").map((d) => parse(d)).filter(Boolean);
    const webhookRules = (cell: string) =>
      (docs(cell).find((d) => d.kind === "NetworkPolicy" && d.metadata.name === "afk-cell-agent").spec.ingress as { from?: unknown[]; ports: { port: number }[] }[]).filter((r) => r.ports.some((p) => p.port === 8443));
    const cilium = (out: string) => docs(out).filter((d) => d.kind === "CiliumNetworkPolicy");
    const fromNode = `${values}network: { webhookFromNode: true }\n`;
    // The agent's own pods by the NetworkPolicy in the cell's release, and the node by the fence's own policy, on the one port.
    expect(webhookRules(render(fromNode, "cell"))).toEqual([{ from: [{ podSelector: { matchLabels: { app: "afk-cell-agent" } } }], ports: [{ port: 8443 }] }]);
    expect(cilium(render(fromNode, "fence")).find((d) => d.metadata.name === "afk-cell-agent-webhooks")).toEqual(
      expect.objectContaining({
        spec: { endpointSelector: { matchLabels: { app: "afk-cell-agent" } }, ingress: [{ fromEntities: ["host"], toPorts: [{ ports: [{ port: "8443", protocol: "TCP" }] }] }] },
      }),
    );
    // Never in the cell's own release, which the agent upgrades itself with a Role that reaches no cilium.io.
    expect(cilium(render(fromNode, "cell"))).toEqual([]);
    // Beside named sources, both stand.
    const both = `${values}network: { webhookFromNode: true, webhookSources: [{ ipBlock: { cidr: 10.41.0.0/28 } }] }\n`;
    expect(webhookRules(render(both, "cell"))[0].from).toEqual([{ ipBlock: { cidr: "10.41.0.0/28" } }, { podSelector: { matchLabels: { app: "afk-cell-agent" } } }]);
    expect(cilium(render(both, "fence")).map((d) => d.metadata.name)).toEqual(["afk-cell-agent-webhooks", "afk-cell-api-server"]);
    // Unset, no Cilium policy, and the port as before; where no webhook renders, nothing reaches for the port.
    expect(cilium(render(values, "fence"))).toEqual([]);
    expect(webhookRules(render(values, "cell"))).toEqual([{ ports: [{ port: 8443 }] }]);
    expect(cilium(render(`${base}network: { webhookFromNode: true }\n`, "fence")).map((d) => d.metadata.name)).toEqual(["afk-cell-api-server"]);
  });

  it("lets the agent, and the gateway where sessionsKube is on, reach the node's own API server on 6443 alone, by Cilium's kube-apiserver entity, where network.webhookFromNode is set (AFK-15215)", () => {
    const docs = (out: string) => out.split("\n---\n").map((d) => parse(d)).filter(Boolean);
    const apiServer = (out: string) => docs(out).filter((d) => d.kind === "CiliumNetworkPolicy" && d.metadata.name === "afk-cell-api-server");
    const egress = [{ toEntities: ["kube-apiserver"], toPorts: [{ ports: [{ port: "6443", protocol: "TCP" }] }] }];
    // placeByPolicy left true and no release key, so no webhook renders: the agent still needs its way to the API server to join.
    const fromNode = `${base}network: { webhookFromNode: true }\n`;
    const fence = render(fromNode, "fence");
    expect(docs(fence).filter((d) => d.kind === "CiliumNetworkPolicy" && d.metadata.name === "afk-cell-agent-webhooks")).toEqual([]);
    expect(apiServer(fence).map((d) => d.spec)).toEqual([
      { endpointSelector: { matchExpressions: [{ key: "app", operator: "In", values: ["afk-cell-agent"] }] }, egress },
    ]);
    // The gateway beside it only where it carries sessions' kubectl to the cluster's API host.
    const kube = render(`${fromNode}sessionsKube: { enabled: true }\n`, "fence");
    expect(apiServer(kube).map((d) => d.spec)).toEqual([
      { endpointSelector: { matchExpressions: [{ key: "app", operator: "In", values: ["afk-cell-agent", "afk-gateway"] }] }, egress },
    ]);
    // Never in the cell's own release, whose agent reaches no cilium.io.
    expect(apiServer(render(fromNode, "cell"))).toEqual([]);
    // No pod gains the host entity going out, and no ipBlock changes, in either release, with the flag on or off.
    const all = (values: string) => [...docs(render(values, "fence")), ...docs(render(values, "cell"))];
    const egressOf = (d: any) => (d.kind === "CiliumNetworkPolicy" ? d.spec.egress ?? [] : d.kind === "NetworkPolicy" ? d.spec.egress ?? [] : []);
    for (const values of [fromNode, `${fromNode}sessionsKube: { enabled: true }\n`]) {
      expect(JSON.stringify(all(values).flatMap(egressOf))).not.toContain('"host"');
    }
    const ipBlocks = (values: string) => JSON.stringify(all(values).flatMap(egressOf)).match(/"ipBlock":\{[^}]*\}/g);
    expect(ipBlocks(fromNode)).toEqual(ipBlocks(base));
    // Unset, the fence and the cell render exactly as without this change: no such policy.
    expect(apiServer(render(`${base}sessionsKube: { enabled: true }\n`, "fence"))).toEqual([]);
  });

  it("renders in the cell's own release only kinds of the API groups its agent's Role reaches, since the agent upgrades that release itself (AFK-13695)", () => {
    // Every value that renders more of the cell part on: a gateway, webhooks narrowed to the node, a steady pool.
    const values = `${base}pool: { nodeSelector: { afk.dev-squad.com/cell: sp }, toleration: { key: afk.dev-squad.com/cell, value: sp }, placeByPolicy: false }\nnetwork: { webhookFromNode: true, webhookSources: [{ ipBlock: { cidr: 10.41.0.0/28 } }] }\n${steadyValues}`;
    const docs = render(values, "cell").split("\n---\n").map((d) => parse(d)).filter(Boolean) as { apiVersion: string; kind: string; metadata: { name: string; namespace?: string }; rules?: { apiGroups: string[] }[] }[];
    const role = docs.find((d) => d.kind === "Role" && d.metadata.name === "afk-cell-agent")!;
    const reached = new Set(role.rules!.flatMap((r) => r.apiGroups));
    const groupOf = (apiVersion: string) => (apiVersion.includes("/") ? apiVersion.split("/")[0] : "");
    expect(docs.map((d) => groupOf(d.apiVersion)).filter((g) => !reached.has(g))).toEqual([]);
  });

  it("puts environments on the steady pool by policy where placeByPolicy holds, and leaves warm pods placed there alone", () => {
    const fence = render(`${base}pool: { nodeSelector: { afk.dev-squad.com/cell: sp }, toleration: { key: afk.dev-squad.com/cell, value: sp } }\n${steadyValues}`, "fence");
    expect(fence).not.toContain("kind: MutatingWebhookConfiguration");
    expect(fence).toContain("name: afk-cell-sp-steady-pool");
    expect(fence).toContain('[JSONPatch{op: "add", path: "/spec/nodeSelector", value: { "afk.dev-squad.com/pool": "steady" }}]');
    expect(fence).toContain('t.key in ["afk.dev-squad.com/cell","afk.dev-squad.com/steady"]');
    expect(fence).toMatch(/name: afk-cell-sp-pool[\s\S]*operator: NotIn, values: \[environment\]/);
  });

  it("renders as before where no steady pool is named", () => {
    const fence = render(`${base}pool: { nodeSelector: { afk.dev-squad.com/cell: sp }, toleration: { key: afk.dev-squad.com/cell, value: sp } }\n`, "fence");
    expect(fence).toContain("name: afk-cell-sp-pool");
    expect(fence).not.toContain("steady-pool");
    expect(fence).not.toContain("NotIn, values: [environment]");
    expect(render(`${base}pool: { nodeSelector: { afk.dev-squad.com/cell: sp }, toleration: { key: afk.dev-squad.com/cell, value: sp } }\n`, "cell")).not.toContain("- ports: [{ port: 8443 }]");
  });
});
