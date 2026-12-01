import { describe, expect, it } from "vitest";
import { Agent, readConfig, type Kube } from "./agent.mts";
import { isWebhookPathReview, readWebhookPath, verifyRefusalLine, WEBHOOK_PATH_MS, WEBHOOK_PATH_POD, webhookPathChange, webhookPathImage, webhookPathNamespace, webhookPathOf, webhookPathPod } from "./webhook-path.mts";

// The agent's read of its webhook path (AFK-10973); the same read against a
// real kube-apiserver is webhook-path.kube.test.ts.

const ZOT = "zot.sp.example.test";
const cfg = { cell: "sp", zotHost: ZOT, releaseKey: "-----BEGIN PUBLIC KEY-----" };
const T0 = Date.parse("2026-11-27T08:00:00.000Z");
const acme = { id: "c-2", slug: "acme" };
const globex = { id: "c-1", slug: "globex" };

// What the API server answers, as the agent's client throws it with its head taken off.
const DENIED = `403 admission webhook "verify.sp.cells.afk.dev-squad.com" denied the request: afk/webhook-path@sha256:${"0".repeat(64)} carries no signature: the cell verifies afk's release signatures (AFK-3764)`;
const UNREACHED = `500 Internal error occurred: failed calling webhook "verify.sp.cells.afk.dev-squad.com": failed to call webhook: Post "https://afk-cell-agent.afk-cell-sp.svc:8443/verify?timeout=15s": context deadline exceeded`;

describe("the dry run that reads a cell's webhook path (AFK-10973)", () => {
  it("names only an afk image no release signed, as a restricted pod in the first client's workloads namespace", () => {
    expect(webhookPathNamespace(cfg, [acme, globex])).toBe("sp-globex");
    expect(webhookPathNamespace(cfg, [])).toBeNull();
    const pod = webhookPathPod(cfg, "sp-globex") as any;
    expect(pod.metadata).toMatchObject({ name: WEBHOOK_PATH_POD, namespace: "sp-globex" });
    expect(pod.spec.containers.map((c: any) => c.image)).toEqual([`${ZOT}/afk/webhook-path@sha256:${"0".repeat(64)}`]);
    expect(webhookPathImage(cfg)).toBe(pod.spec.containers[0].image);
    expect(pod.spec.securityContext).toMatchObject({ runAsNonRoot: true, seccompProfile: { type: "RuntimeDefault" } });
    expect(pod.spec.containers[0].securityContext).toMatchObject({ allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } });
  });

  it("reads the verify webhook's refusal as answered, a failed call as unanswered, a let-in as admitted, and anything else as unread", () => {
    expect(webhookPathOf(cfg, "sp-globex", T0, DENIED)).toEqual({ verdict: "answered", namespace: "sp-globex", at: "2026-11-27T08:00:00.000Z", message: DENIED });
    expect(webhookPathOf(cfg, "sp-globex", T0, DENIED + "x".repeat(300)).message).toBe(`${(DENIED + "x".repeat(300)).slice(0, 299)}…`);
    expect(webhookPathOf(cfg, "sp-globex", T0, UNREACHED)).toMatchObject({ verdict: "unanswered" });
    // The placing webhook's failure stops pod starts as well.
    expect(webhookPathOf(cfg, "sp-globex", T0, 'Internal error occurred: failed calling webhook "place.sp.cells.afk.dev-squad.com": connection refused')).toMatchObject({ verdict: "unanswered" });
    expect(webhookPathOf(cfg, "sp-globex", T0, null)).toEqual({ verdict: "admitted", namespace: "sp-globex", at: "2026-11-27T08:00:00.000Z", message: null });
    // Another cell's verify, or something refusing before the webhooks, says nothing of this path.
    expect(webhookPathOf(cfg, "sp-globex", T0, DENIED.replace("verify.sp.", "verify.dev."))).toMatchObject({ verdict: "unread" });
    expect(webhookPathOf(cfg, "sp-globex", T0, '403 pods "afk-webhook-path" is forbidden: violates PodSecurity "restricted:latest"')).toMatchObject({ verdict: "unread" });
  });

  it("sends a server-side dry run, and reads nothing where the cell verifies no releases or serves no client", async () => {
    const sent: string[] = [];
    const create = async (p: string) => {
      sent.push(p);
      throw new Error(`POST ${p}: ${DENIED}`);
    };
    expect(await readWebhookPath(cfg, [globex], create, T0)).toMatchObject({ verdict: "answered", message: expect.stringMatching(/^403 admission webhook/) });
    expect(sent).toEqual(["/api/v1/namespaces/sp-globex/pods?dryRun=All&fieldManager=afk-cell-agent"]);
    expect(await readWebhookPath({ ...cfg, releaseKey: null }, [globex], create, T0)).toBeNull();
    expect(await readWebhookPath(cfg, [], create, T0)).toBeNull();
    expect(sent).toHaveLength(1);
  });

  it("knows its own dry run's review, which the verify webhook refuses without a line in the log", () => {
    expect(isWebhookPathReview({ request: { dryRun: true, name: WEBHOOK_PATH_POD } })).toBe(true);
    expect(isWebhookPathReview({ request: { dryRun: false, name: WEBHOOK_PATH_POD } })).toBe(false);
    expect(isWebhookPathReview({ request: { dryRun: true, name: "s-a1" } })).toBe(false);
    const refused = { response: { allowed: false, status: { message: "afk/runner@sha256:1 carries no signature" } } };
    expect(verifyRefusalLine({ request: { namespace: "sp-acme-sessions", name: "s-a1" } }, refused)).toBe("refused a pod in sp-acme-sessions: afk/runner@sha256:1 carries no signature");
    expect(verifyRefusalLine({ request: { namespace: "sp-globex", dryRun: true, name: WEBHOOK_PATH_POD } }, refused)).toBeNull();
    expect(verifyRefusalLine({ request: { namespace: "sp-acme-sessions" } }, { response: { allowed: true } })).toBeNull();
  });

  it("logs a verdict only where it changed, warning unless it is answered or not read", () => {
    const answered = webhookPathOf(cfg, "sp-globex", T0, DENIED);
    const unanswered = webhookPathOf(cfg, "sp-globex", T0, UNREACHED);
    expect(webhookPathChange(answered, { ...answered, at: "later" })).toBeNull();
    expect(webhookPathChange(answered, unanswered)).toEqual({ line: `webhook path: unanswered (${UNREACHED})`, level: "warn" });
    expect(webhookPathChange(unanswered, answered)).toMatchObject({ level: "info" });
    expect(webhookPathChange(answered, null)).toEqual({ line: "webhook path: not read: the cell holds no release key, or serves no client yet", level: "info" });
    expect(webhookPathChange(null, null)).toBeNull();
    // The first read says its verdict whatever it is, so the agent's log shows the watch from its start.
    expect(webhookPathChange(undefined, answered)).toMatchObject({ line: expect.stringMatching(/^webhook path: answered \(403 admission webhook/), level: "info" });
    expect(webhookPathChange(undefined, null)).toEqual({ line: "webhook path: not read: the cell holds no release key, or serves no client yet", level: "info" });
  });
});

describe("the agent reads its webhook path every few minutes, and says a change at once (AFK-10973)", () => {
  const env = { CELL_NAME: "sp", CELL_NAMESPACE: "afk-cell-sp", HUB_MACHINES: "https://machines.example.test", HUB_JOIN: "https://join.example.test", CELL_ZOT_HOST: ZOT, CELL_CLIENT_ROLE: "afk-cell-sp-client", CELL_RELEASE_KEY: "-----BEGIN PUBLIC KEY-----" };

  it("reads again only once WEBHOOK_PATH_MS has passed, and a changed verdict makes its hello due", async () => {
    let answer = DENIED;
    let creates = 0;
    const kube = {
      create: async (p: string) => {
        creates++;
        throw new Error(`POST ${p}: ${answer}`);
      },
    } as unknown as Kube;
    const agent = new Agent(readConfig(env), kube);
    agent.served.set(globex.id, globex as never);
    await agent.readWebhookPathIfDue(T0);
    expect(agent.webhookPath).toMatchObject({ verdict: "answered" });
    expect(agent.webhookPathChanged()).toBe(true);
    agent.webhookPathSaid = "answered";
    answer = UNREACHED;
    await agent.readWebhookPathIfDue(T0 + WEBHOOK_PATH_MS - 1);
    expect(creates).toBe(1);
    expect(agent.webhookPathChanged()).toBe(false);
    await agent.readWebhookPathIfDue(T0 + WEBHOOK_PATH_MS);
    expect(creates).toBe(2);
    expect(agent.webhookPath).toMatchObject({ verdict: "unanswered" });
    expect(agent.webhookPathChanged()).toBe(true);
  });

  it("says the verdict at its hello, which is due at once on a change and not again once said", async () => {
    const kube = { create: async (p: string) => Promise.reject(new Error(`POST ${p}: ${UNREACHED}`)) } as unknown as Kube;
    const agent = new Agent(readConfig(env), kube);
    agent.served.set(globex.id, globex as never);
    const calls: [string, any][] = [];
    agent.call = async (_o: string, route: string, body: any) => (calls.push([route, body]), {}) as never;
    agent.nodeArchitectures = async () => ["arm64"];
    agent.readCluster = async () => null as never;
    agent.registryDisk = async () => null as never;
    agent.ownPod = async () => ({ pod: "p", startedAt: new Date(T0).toISOString(), restarts: null, lastEnd: null, limitBytes: null });
    agent.helloAt = T0;
    expect(agent.helloDue(T0 + 1)).toBe(false);
    await agent.readWebhookPathIfDue(T0);
    expect(agent.helloDue(T0 + 1)).toBe(true);
    await agent.hello();
    expect(calls.at(-1)).toEqual(["/api/cells/agent/hello", expect.objectContaining({ webhookPath: expect.objectContaining({ verdict: "unanswered", namespace: "sp-globex" }) })]);
    expect(agent.webhookPathSaid).toBe("unanswered");
    expect(agent.helloDue(T0 + 1)).toBe(false);
  });

  it("starts no second dry run while one still runs", async () => {
    let creates = 0;
    let answer!: () => void;
    const kube = { create: () => (creates++, new Promise((_r, reject) => (answer = () => reject(new Error(UNREACHED))))) } as unknown as Kube;
    const agent = new Agent(readConfig(env), kube);
    agent.served.set(globex.id, globex as never);
    const first = agent.readWebhookPathIfDue(T0);
    // A read due while the first still runs is that one's.
    expect(agent.readWebhookPathIfDue(T0 + WEBHOOK_PATH_MS)).toBe(first);
    expect(creates).toBe(1);
    answer();
    await first;
    expect(agent.webhookPath).toMatchObject({ verdict: "unanswered" });
  });

  it("runs beside the round, which says its hello and polls while the dry run still waits on the API server", async () => {
    let creates = 0;
    let answer!: () => void;
    const kube = { create: () => (creates++, new Promise((_r, reject) => (answer = () => reject(new Error(UNREACHED))))) } as unknown as Kube;
    const agent = new Agent(readConfig(env), kube);
    agent.served.set(globex.id, globex as never);
    const routes: string[] = [];
    agent.renewIfDue = async () => {};
    agent.hello = (async () => (routes.push("hello"), { clients: [] })) as never;
    agent.call = (async (_o: string, route: string) => (routes.push(route), {})) as never;
    agent.apply = async () => {};
    agent.syncWildcard = async () => {};
    agent.rewatchCheckPods = async () => {};
    agent.sweepCheckPods = async () => {};
    agent.sweepBuildPods = async () => {};
    agent.idleBuildKit = async () => {};
    agent.sessionReport = (async () => null) as never;
    agent.sendPodEnds = async () => {};
    agent.markOrders = () => null;
    await agent.round();
    expect(creates).toBe(1);
    expect(agent.webhookPathReading).not.toBeNull();
    expect(routes).toEqual(["hello", "/api/cells/agent/poll"]);
    const reading = agent.webhookPathReading!;
    answer();
    await reading;
    expect(agent.webhookPath).toMatchObject({ verdict: "unanswered" });
    expect(agent.helloDue()).toBe(true);
  });

  it("logs what the read throws past the dry run, and leaves the next read free", async () => {
    const agent = new Agent(readConfig(env), {} as Kube);
    agent.served = { values: () => { throw new Error("served unreadable"); } } as never;
    await expect(agent.readWebhookPathIfDue(T0)).resolves.toBeUndefined();
    expect(agent.webhookPathReading).toBeNull();
  });
});
