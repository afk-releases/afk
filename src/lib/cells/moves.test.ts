import { describe, expect, it, vi } from "vitest";

/**
 * A session moved (AFK-2624), off-cluster: what it asks for after its pod
 * goes, what its transcript says, and how a cell's word of a pod's end is
 * recorded and made a move.
 */

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const db = vi.hoisted(() => ({
  moved: new Map<string, number>(),
  peak: null as number | null,
  events: [] as { session: string; type: string; payload: unknown }[],
  kills: [] as { session: string; kill: unknown }[],
  repriced: [] as { sessions: string[]; preemptions: unknown }[],
}));

vi.mock("../store/bound/kill-switch", () => ({ latestKillSwitchAct: async () => null }));
vi.mock("../store/bound/cells", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/cells")>()),
  clientsOfCell: async () => [{ id: "cl1", slug: "personal" }],
  getCell: async () => ({ id: "c1", name: "local" }),
}));
vi.mock("../store/bound/clients", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/clients")>()),
  getClient: async (id: string) => ({ id, name: "Personal", cellId: "c1" }),
}));
vi.mock("../store/bound/products", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/products")>()),
  getTodo: async () => null,
  // A Do's product (AFK-6479), with a toolchain whose service is carved out of its size.
  getProduct: async (id: string) => (id === "p1" ? { id: "p1", clientId: "cl1", slug: "shop", repos: [] } : null),
  listProductRepos: async () => [],
  listProducts: async () => [],
}));
vi.mock("../store/bound/resource-use", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/resource-use")>()),
  // Held as the store holds it (AFK-9965): once each container and moment, `first` for a container's first on the session.
  recordOomKill: async (session: string, kill: { container: string; at: string }) => {
    const mine = db.kills.filter((k) => k.session === session).map((k) => k.kill as { container: string; at: string });
    if (mine.some((k) => k.container === kill.container && k.at === kill.at)) return null;
    db.kills.push({ session, kill });
    return mine.some((k) => k.container === kill.container) ? "again" : "first";
  },
  sessionCgroupPeak: async () => db.peak,
  sessionUseReading: async () => ({ lives: 0, memoryBytes: null, cores: null }),
}));
const cache = { name: "cache", image: "redis:7", build: null, command: null, entrypoint: null, env: {}, ports: [6379], aliases: [], health: null, user: null, workingDir: null, files: [], scratch: [], memoryBytes: 512 * 1024 ** 2 };
const shop = vi.hoisted(() => ({ toolchain: null as unknown }));
vi.mock("./toolchains", async (orig) => ({
  ...(await orig<typeof import("./toolchains")>()),
  cellToolchain: async () => shop.toolchain,
  cellBuilderImage: () => null,
}));
vi.mock("../store/bound/sessions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/sessions")>()),
  getSession: async (id: string) => (id.startsWith("do-") ? { id, altitude: "product", attachId: "p1", job: "do", createdAt: new Date().toISOString() } : id.startsWith("stranger") ? { id, altitude: "client", attachId: "cl-other", job: "explore", createdAt: new Date().toISOString() } : { id, altitude: "client", attachId: "cl1", job: "explore", createdAt: new Date().toISOString() }),
  appendSessionEvent: async (session: string, type: string, payload: unknown) => void db.events.push({ session, type, payload }),
  sessionMovedBytes: async (id: string) => db.moved.get(id) ?? null,
  setSessionMovedBytes: async (id: string, bytes: number) => void db.moved.set(id, bytes),
}));
vi.mock("../store/bound/gateway-log", () => ({
  repricePreempted: async (sessions: string[], preemptions: unknown) => (db.repriced.push({ sessions, preemptions }), 0),
}));
vi.mock("../runner-link", () => ({ liveLink: () => undefined, prepareRunner: vi.fn() }));
vi.mock("../gateway/revocations", () => ({ revokeGatewayTokens: async () => {}, evalEndsWithSession: async () => {} }));
vi.mock("./ask", () => ({ askCell: vi.fn() }));
vi.mock("./joining", () => ({ cellInPool: async () => null }));

const { evictionCause, forMemory, moveReason, movedLine, podEndPayload, raisedBytes, MOVE_STEP_BYTES } = await import("./moves");
const { largestHeld, moveDiskFull, movePressured, noteCellCluster, onPodEnd, recordCellOomKills, recordPodEnds, reportSessions, SESSION_SIZES } = await import("./sessions");
const { sidecarsFor } = await import("./toolchains");
type PodMove = import("./sessions").PodMove;
type CellPodEnd = import("./types").CellPodEnd;
const { podEnds, sessionReport } = await import("./session-report");
const { liveSessions } = await import("../live-sessions");
type LiveSessionFace = import("../live-session-face").LiveSessionFace;

describe("what a moved session asks for", () => {
  it("is the most it was seen holding, a quarter more, in whole steps", () => {
    expect(raisedBytes(2 * GiB, { oomLimitBytes: 2 * GiB, peakBytes: 140 * MiB }, null)).toBe(2.5 * GiB);
    expect(raisedBytes(2 * GiB, { peakBytes: 3 * GiB }, null)).toBe(3.75 * GiB);
    expect(raisedBytes(1536 * MiB, {}, null) % MOVE_STEP_BYTES).toBe(0);
    expect(raisedBytes(1536 * MiB, {}, null)).toBe(2 * GiB);
  });

  it("stops at the most a node holds, unless it was already seen holding that much", () => {
    expect(raisedBytes(7 * GiB, { oomLimitBytes: 7 * GiB }, 8 * GiB)).toBe(8 * GiB);
    expect(raisedBytes(8 * GiB, { oomLimitBytes: 8 * GiB }, 8 * GiB)).toBe(10 * GiB);
  });

  it("reads a kill at the limit a cap off whole MiB set, as a pod writes it, as at the cap (AFK-10742)", () => {
    // The kind copy's room, 6977644544 bytes, which the pod's limit writes as 6654Mi.
    const cap = 6977644544;
    // It had the cap, so its raise is a quarter more than that, past every node.
    expect(raisedBytes(cap, { oomLimitBytes: 6654 * MiB, peakBytes: 6654 * MiB }, cap)).toBe(8448 * MiB);
    expect(raisedBytes(4608 * MiB, { oomLimitBytes: 6653 * MiB }, cap)).toBe(cap);
  });

  it("is said on the transcript's moved line, or why no node holds it", () => {
    expect(movedLine("evicted", "The node was low on resource: memory. …", 3.2 * GiB)).toBe("moved: evicted for memory · back asking 3.2 GiB · the command that was running was lost");
    expect(movedLine("oom_killed", null, 10 * GiB, "more than local's whole budget")).toBe("moved: OOM-killed at its limit · asks 10.0 GiB, and more than local's whole budget");
    // Whatever preempted it, a conversation, a Verify or a landing's checks, the line names none (AFK-6498): pod_ended records it (AFK-14624).
    expect(movedLine("preempted", null, 2.3 * GiB)).toBe("moved: preempted for higher-priority work · back asking 2.3 GiB · the command that was running was lost");
  });

  it("records a pod end's kubelet words in pod_ended where it has them (AFK-4213)", () => {
    const end = { key: "u1/evicted", session: "s", reason: "evicted" as const, at: "2026-10-28T05:00:00.000Z", limitBytes: null };
    expect(podEndPayload({ ...end, message: "the node was low on resource: ephemeral-storage." })).toEqual({ reason: "evicted", at: end.at, message: "the node was low on resource: ephemeral-storage." });
    expect(podEndPayload({ ...end, message: null })).toEqual({ reason: "evicted", at: end.at });
  });
});

describe("a cell's report", () => {
  const base = { budget: { memoryBytes: 8 * GiB, reserveBytes: 1.5 * GiB }, server: "http://x", sandboxes: [] };

  it("keeps its placement only where it is kubernetes", () => {
    expect(sessionReport({ ...base, placement: "kubernetes" })?.placement).toBe("kubernetes");
    expect(sessionReport({ ...base, placement: "admission" })?.placement).toBeUndefined();
    expect(sessionReport(base)?.placement).toBeUndefined();
  });

  it("reads only whole pod ends", () => {
    const end = { key: "u1/evicted", session: "0b9183c8-a8e0-4fcf-9f8e-f561d5eebb99", reason: "evicted", at: "2026-10-28T05:00:00Z", limitBytes: 2 * GiB };
    expect(podEnds({ ends: [end, { ...end, reason: "exploded" }, { ...end, session: "nope" }, "x"] })).toEqual({ ends: [{ ...end, at: "2026-10-28T05:00:00.000Z", message: null }] });
    expect(podEnds(null)).toEqual({ ends: [] });
  });

  it("reads what an eviction was for from the kubelet's words, and with none takes it as memory (AFK-4728)", () => {
    const tmp = 'Usage of EmptyDir volume "tmp" exceeds the limit "4Gi".';
    const memory = "The node was low on resource: memory. Threshold quantity: 100Mi, available: 80Mi. Container session was using 3Gi, request is 2Gi, has larger consumption of memory.";
    const storage = "The node was low on resource: ephemeral-storage. Threshold quantity: 1Gi, available: 900Mi. Container session was using 5Gi, request is 0, has larger consumption of ephemeral-storage.";
    const pids = "The node was low on resource: pids.";
    expect([tmp, memory, storage, pids, null].map(evictionCause)).toEqual(["tmp", "memory", "other", "other", "unknown"]);
    expect([tmp, memory, storage, pids, null].map((m) => forMemory("evicted", m))).toEqual([false, true, false, false, true]);
    expect(forMemory("oom_killed", null)).toBe(true);
    expect(forMemory("preempted", memory)).toBe(false);
    expect(moveReason("evicted", tmp)).toBe(`evicted: ${tmp}`);
    expect(moveReason("evicted", storage)).toBe(`evicted: ${storage}`);
    expect(moveReason("evicted", memory)).toBe("evicted for memory");
    expect(moveReason("evicted", null)).toBe("evicted");
    expect(moveReason("oom_killed", null)).toBe("OOM-killed at its limit");
  });

  it("reads a sessions.local disk's eviction as a cap of its own, keeping the size it had (AFK-9717)", () => {
    const disk = 'Usage of EmptyDir volume "disk" exceeds the limit "16Gi".';
    expect(evictionCause(disk)).toBe("disk");
    expect(forMemory("evicted", disk)).toBe(false);
    expect(moveReason("evicted", disk)).toBe(`evicted: ${disk}`);
  });

  it("reads a pod end's preemptor field by field: absent from an agent before it, null where none was read (AFK-14624)", () => {
    const end = { key: "u1/preempted", session: "0b9183c8-a8e0-4fcf-9f8e-f561d5eebb99", reason: "preempted", at: "2026-10-28T05:00:00Z", limitBytes: null };
    const read = (preemptor: unknown) => podEnds({ ends: [{ ...end, preemptor }] }).ends[0];
    expect(podEnds({ ends: [end] }).ends[0]).not.toHaveProperty("preemptor");
    expect(read(null).preemptor).toBeNull();
    expect(read("a check").preemptor).toBeNull();
    expect(read({ kind: "session", session: end.session, class: "conversation", job: "do", namespace: "fixture-acme-sessions" }).preemptor).toEqual({ kind: "session", session: end.session, class: "conversation" });
    expect(read({ kind: "check", run: "0a1b2c3d", class: "landing" }).preemptor).toEqual({ kind: "check", run: "0a1b2c3d", class: "landing" });
    expect(read({ kind: "rocket", run: "acme-run", session: "acme", class: "Not A Class" }).preemptor).toEqual({ kind: "other", class: null });
  });

  it("reads an end's kubelet words as one line of at most 300 characters, and as unknown where absent (AFK-4213)", () => {
    const end = { key: "u1/evicted", session: "0b9183c8-a8e0-4fcf-9f8e-f561d5eebb99", reason: "evicted", at: "2026-10-28T05:00:00Z", limitBytes: null };
    const read = (message: unknown) => podEnds({ ends: [{ ...end, message }] }).ends[0].message;
    // An agent behind the hub sends none.
    expect(podEnds({ ends: [end] }).ends[0].message).toBeNull();
    expect(read("")).toBeNull();
    expect(read("  \n ")).toBeNull();
    expect(read(42)).toBeNull();
    expect(read('Usage of EmptyDir volume "tmp" exceeds the limit "4Gi". ')).toBe('Usage of EmptyDir volume "tmp" exceeds the limit "4Gi".');
    expect(read("The node was low on resource: memory.\nContainer session was using 9Gi,\u0007 which exceeds its request.")).toBe("The node was low on resource: memory. Container session was using 9Gi, which exceeds its request.");
    const long = read("x".repeat(1000))!;
    expect(long).toHaveLength(300);
    expect(long.endsWith("…")).toBe(true);
  });
});

describe("a pod's end, heard by the hub", () => {
  const heard: [string, PodMove | null][] = [];
  const heardEnds: CellPodEnd[] = [];
  onPodEnd(async (end, move) => {
    heard.push([end.reason, move]);
    heardEnds.push(end);
  });
  const end = (session: string, reason: "evicted" | "preempted" | "oom_killed", key = `${session}/${reason}`) => ({ key, session, reason, at: new Date().toISOString(), limitBytes: 2 * GiB, message: null });
  const reported = () => reportSessions("c1", { budget: { memoryBytes: 8 * GiB, reserveBytes: 1.5 * GiB }, server: "http://x", sandboxes: [] });

  it("is fresh while it is new, so an OOM kill moves its session, and stale once it is old, moving nothing (AFK-3978)", async () => {
    heard.length = 0;
    await reported();
    await recordPodEnds("c1", [end("s-e", "oom_killed")]);
    await recordPodEnds("c1", [{ ...end("s-f", "oom_killed"), at: new Date(Date.now() - 60 * 60_000).toISOString() }]);
    expect(heard.map(([r, m]) => [r, m === null])).toEqual([
      ["oom_killed", false],
      ["oom_killed", true],
    ]);
    expect(db.moved.has("s-f")).toBe(false);
  });

  // A new leader hears a cell's pod ends before its first report (AFK-11053): no node's size is
  // known, so a raise would be uncapped and kept for life; the move keeps the size it had.
  it("moves a fresh end from a cell that hasn't reported to this hub, raising nothing and recording its OOM kill (AFK-11053)", async () => {
    heard.length = 0;
    db.kills.length = 0;
    db.peak = 140 * MiB;
    await recordPodEnds("c-unreported", [{ ...end("s-pre", "oom_killed"), limitBytes: 64 * GiB }, end("s-pre-ev", "evicted")]);
    const conversation = SESSION_SIZES.conversation.memoryBytes;
    expect(heard.map(([r, m]) => [r, m?.asksBytes, m?.never])).toEqual([
      ["oom_killed", conversation, null],
      ["evicted", conversation, null],
    ]);
    expect(heard[0][1]?.line).toBe(movedLine("oom_killed", null, conversation));
    expect(db.moved.has("s-pre")).toBe(false);
    expect(db.moved.has("s-pre-ev")).toBe(false);
    expect(db.kills.map((k) => [k.session, (k.kill as { limitBytes: number }).limitBytes])).toEqual([["s-pre", 64 * GiB]]);
    // Once it has reported, the same end raises what the move asks, as any move does.
    await reported();
    await recordPodEnds("c1", [{ ...end("s-post", "oom_killed"), limitBytes: 2 * GiB }]);
    expect(db.moved.get("s-post")).toBe(2.5 * GiB);
  });

  it("records a preemptor's kind, job, run and class on pod_ended, its session's job in place of its id (AFK-14624)", async () => {
    heardEnds.length = 0;
    await reported();
    const at = (session: string) => ({ ...end(session, "preempted"), key: `${session}/p` });
    await recordPodEnds("c1", [
      { ...at("s-p1"), preemptor: { kind: "session", session: "do-preemptor", class: "conversation" } },
      { ...at("s-p2"), preemptor: { kind: "check", run: "0a1b2c3d", class: "landing" } },
      { ...at("s-p3"), preemptor: null },
      at("s-p4"),
    ]);
    expect(heardEnds.map((e) => podEndPayload(e).preemptor)).toEqual([{ kind: "session", job: "do", class: "conversation" }, { kind: "check", run: "0a1b2c3d", class: "landing" }, null, undefined]);
    // An agent from before sends no preemptor, which pod_ended records as no key rather than as no event.
    expect(podEndPayload(heardEnds[3])).not.toHaveProperty("preemptor");
  });

  it("records an OOM kill on its life from the end alone, as the OOM poll's kills are (AFK-6483)", async () => {
    db.kills.length = 0;
    await reported();
    const stale = { ...end("s-h", "oom_killed"), at: new Date(Date.now() - 60 * 60_000).toISOString() };
    await recordPodEnds("c1", [end("s-i", "oom_killed"), stale, end("s-j", "preempted")]);
    // Heard again, it is recorded once; the poll's word of it goes the same way, which the store holds once.
    await recordPodEnds("c1", [end("s-i", "oom_killed")]);
    await recordCellOomKills("c1", [{ session: "s-i", container: "session", at: "2026-11-10T23:22:52.000Z", limitBytes: 2 * GiB, exitCode: 137 }]);
    expect(db.kills.map((k) => [k.session, (k.kill as { container: string }).container, (k.kill as { limitBytes: number }).limitBytes])).toEqual([
      ["s-i", "session", 2 * GiB],
      ["s-h", "session", 2 * GiB],
      ["s-i", "session", 2 * GiB],
    ]);
    expect((db.kills[1].kill as { at: string }).at).toBe(stale.at);
  });

  it("tells a live session its service's first kill at its memory limit, naming the container and the limit, and nothing for its own container's (AFK-9965)", async () => {
    db.kills.length = 0;
    await reported();
    const told: { text: string; event: { type: string; payload: unknown } }[] = [];
    const live = { id: "s-svc", status: "running", sendPlatformMessage: async (text: string, event: { type: string; payload: unknown }) => void told.push({ text, event }) } as unknown as LiveSessionFace;
    liveSessions.live.set("s-svc", live);
    try {
      const kill = (container: string, at: string) => ({ session: "s-svc", container, at, limitBytes: 768 * MiB, exitCode: 137 });
      await recordCellOomKills("c1", [kill("svc-db", "2026-11-24T10:00:00.000Z")]);
      expect(told).toHaveLength(1);
      expect(told[0].text).toContain("Your pod's service container svc-db, which runs your Compose service db (its name as a container holds it: lowercased, anything but letters, digits and dashes made a dash), stopped: it was killed at its memory limit of 768m.");
      expect(told[0].text).toContain("raise that service's `mem_limit` in the Compose file your toolchain repo's devcontainer.json names, on main");
      expect(told[0].event).toEqual({ type: "sidecar_oom", payload: { line: "its service db (svc-db) stopped: it was killed at its memory limit of 768m, and its pod started it again", container: "svc-db", at: "2026-11-24T10:00:00.000Z", limitBytes: 768 * MiB } });

      // The same kill heard again, its next kill in a crash loop, and the session's own container: recorded, never told.
      await recordCellOomKills("c1", [kill("svc-db", "2026-11-24T10:00:00.000Z"), kill("svc-db", "2026-11-24T10:01:00.000Z"), kill("session", "2026-11-24T10:02:00.000Z")]);
      expect(told).toHaveLength(1);
      expect(db.kills.map((k) => (k.kill as { container: string }).container)).toEqual(["svc-db", "svc-db", "session"]);

      // Another service's first kill is its own.
      await recordCellOomKills("c1", [{ ...kill("svc-mail", "2026-11-24T10:03:00.000Z"), limitBytes: null }]);
      expect(told.map((t) => (t.event.payload as { line: string }).line)).toEqual([
        "its service db (svc-db) stopped: it was killed at its memory limit of 768m, and its pod started it again",
        "its service mail (svc-mail) stopped: it was killed at its memory limit, and its pod started it again",
      ]);
    } finally {
      liveSessions.live.delete("s-svc");
    }

    // A session no runner holds is only recorded.
    await recordCellOomKills("c1", [{ session: "s-gone", container: "svc-db", at: "2026-11-24T11:00:00.000Z", limitBytes: 768 * MiB, exitCode: 137 }]);
    expect(told).toHaveLength(2);
    expect(db.kills.at(-1)?.session).toBe("s-gone");
  });

  it("prices again the calls a preemption cut, and nothing for any other end (AFK-7292)", async () => {
    db.repriced.length = 0;
    await reported();
    const preempted = end("s-rp", "preempted");
    await recordPodEnds("c1", [end("s-rp-oom", "oom_killed"), end("s-rp-evicted", "evicted"), preempted]);
    expect(db.repriced).toEqual([{ sessions: ["s-rp"], preemptions: [{ session: "s-rp", at: preempted.at }] }]);
  });

  it("is a move, raising a move for memory and keeping a preemption's size", async () => {
    heard.length = 0;
    await reported();
    db.peak = 140 * MiB;
    await recordPodEnds("c1", [end("s-b", "oom_killed"), end("s-c", "preempted")]);
    const conversation = SESSION_SIZES.conversation.memoryBytes;
    expect(db.moved.get("s-b")).toBe(2.5 * GiB);
    expect(db.moved.has("s-c")).toBe(false);
    expect(heard.map(([r, m]) => [r, m?.asksBytes, m?.never])).toEqual([
      ["oom_killed", 2.5 * GiB, null],
      ["preempted", conversation, null],
    ]);
  });

  it("raises a move by eviction only where the kubelet's words name memory or none came, and says the words (AFK-4728)", async () => {
    heard.length = 0;
    await reported();
    db.peak = 140 * MiB;
    const tmp = 'Usage of EmptyDir volume "tmp" exceeds the limit "4Gi".';
    const memory = "The node was low on resource: memory. Threshold quantity: 100Mi, available: 80Mi.";
    const conversation = SESSION_SIZES.conversation.memoryBytes;
    await recordPodEnds("c1", [
      { ...end("s-t", "evicted"), message: tmp },
      { ...end("s-m", "evicted"), message: memory },
      end("s-n", "evicted"),
    ]);
    expect(db.moved.has("s-t")).toBe(false);
    expect(db.moved.get("s-m")).toBe(raisedBytes(conversation, { peakBytes: 140 * MiB }, largestHeld("c1", "explore")));
    expect(db.moved.get("s-n")).toBe(db.moved.get("s-m"));
    const raised = (db.moved.get("s-m")! / GiB).toFixed(1);
    expect(heard.map(([, m]) => [m?.message, m?.asksBytes, m?.line])).toEqual([
      [tmp, conversation, `moved: evicted: ${tmp} · back asking ${(conversation / GiB).toFixed(1)} GiB · the command that was running was lost`],
      [memory, db.moved.get("s-m"), `moved: evicted for memory · back asking ${raised} GiB · the command that was running was lost`],
      [null, db.moved.get("s-n"), `moved: evicted · back asking ${raised} GiB · the command that was running was lost`],
    ]);
  });

  it("is taken once, and never moves a session another client's", async () => {
    heard.length = 0;
    await reported();
    expect(await recordPodEnds("c1", [end("s-b", "oom_killed")])).toEqual(["s-b/oom_killed"]);
    expect(await recordPodEnds("c1", [end("stranger-1", "evicted")])).toEqual(["stranger-1/evicted"]);
    expect(heard).toEqual([]);
  });

  it("brings a session grown past the cell back asking all the cell gives, its raise kept (AFK-10860)", async () => {
    heard.length = 0;
    await reported();
    expect(largestHeld("c1", "explore")).toBe(8 * GiB);
    db.moved.set("s-d", 8 * GiB);
    await recordPodEnds("c1", [{ ...end("s-d", "oom_killed"), limitBytes: 8 * GiB }]);
    expect(db.moved.get("s-d")).toBe(10 * GiB);
    expect([heard[0][1]?.asksBytes, heard[0][1]?.never]).toEqual([8 * GiB, null]);
    expect(heard[0][1]?.line).toBe("moved: OOM-killed at its limit · back asking 8.0 GiB · the command that was running was lost");
  });

  describe("against what its node can give it (AFK-6479)", () => {
    const node = (allocGiB: number, daemonGiB?: number) => ({
      name: "n1",
      pool: "burst" as const,
      kubelet: "v1.36.4",
      capacityBytes: (allocGiB + 0.5) * GiB,
      allocatableBytes: allocGiB * GiB,
      ...(daemonGiB === undefined ? {} : { daemonBytes: daemonGiB * GiB }),
      swapBytes: 0,
    });
    const onNode = async (allocGiB: number, daemonGiB?: number) => {
      noteCellCluster("c1", { version: "1.36.4", nodes: [node(allocGiB, daemonGiB)], swap: "none", throttling: false, resize: false, unread: null, at: new Date().toISOString() });
      await reportSessions("c1", { budget: { memoryBytes: 20 * GiB, reserveBytes: 1.5 * GiB }, server: "http://x", sandboxes: [] });
    };
    const lastMove = () => heard[heard.length - 1][1]!;

    it("brings a session OOM-killed at its node-sized limit back asking what the node gives, rather than holding it (AFK-10860)", async () => {
      heard.length = 0;
      db.peak = null;
      await onNode(14, 0.75);
      expect(largestHeld("c1", "explore")).toBe(13.25 * GiB);
      await recordPodEnds("c1", [{ ...end("s-room-oom", "oom_killed"), limitBytes: 13.25 * GiB }]);
      expect(db.moved.get("s-room-oom")).toBe(16.75 * GiB);
      expect([lastMove().asksBytes, lastMove().never]).toEqual([13.25 * GiB, null]);
      expect(lastMove().line).toMatch(/^moved: OOM-killed at its limit · back asking 13\.3 GiB/);
    });

    it("moves a session OOM-killed below that, asking the raised size, as before", async () => {
      heard.length = 0;
      db.peak = null;
      await onNode(14, 0.75);
      await recordPodEnds("c1", [{ ...end("s-room-low", "oom_killed"), limitBytes: 4 * GiB }]);
      expect([lastMove().asksBytes, lastMove().never]).toEqual([5 * GiB, null]);
    });

    it("moves a session evicted for memory up to what the node can give it, and no further", async () => {
      heard.length = 0;
      db.peak = 12 * GiB;
      await onNode(14, 0.75);
      await recordPodEnds("c1", [{ ...end("s-room-evict", "evicted"), message: "The node was low on resource: memory." }]);
      expect([lastMove().asksBytes, lastMove().never]).toEqual([13.25 * GiB, null]);
      expect(db.moved.get("s-room-evict")).toBe(13.25 * GiB);
    });

    it("never fits a move asking a node's whole allocatable where its DaemonSets weren't read, OOM kill and eviction alike", async () => {
      heard.length = 0;
      await onNode(14);
      db.peak = 12 * GiB;
      await recordPodEnds("c1", [{ ...end("s-unread-evict", "evicted"), message: "The node was low on resource: memory." }]);
      expect(lastMove().asksBytes).toBe(14 * GiB);
      expect(lastMove().never).toBe("a explore session needs 14336 MiB, and the largest node of local holds 14336 MiB in all, with nothing beside it");
      db.peak = null;
      await recordPodEnds("c1", [{ ...end("s-unread-oom", "oom_killed"), limitBytes: 14 * GiB }]);
      expect(lastMove().never).toMatch(/more than the largest node of local holds \(14336 MiB\)/);
    });

    it("reads a Do's kill at its container's limit as at its pod's, its sidecars' share added back", async () => {
      heard.length = 0;
      db.peak = null;
      shop.toolchain = { spec: { services: [cache] }, serviceImages: {}, files: null };
      await onNode(14, 0.75);
      // Its container's limit is the node's room less its sidecar's 512 MiB.
      await recordPodEnds("c1", [{ ...end("do-sidecar", "oom_killed"), limitBytes: 12.75 * GiB }]);
      expect(db.moved.get("do-sidecar")).toBe(raisedBytes(13.25 * GiB, { oomLimitBytes: 13.25 * GiB }, null));
      // It comes back at the most a Do may ask there, the node's room less the reserve (AFK-10860).
      expect([lastMove().asksBytes, lastMove().never]).toEqual([11.75 * GiB, null]);
      shop.toolchain = null;
    });

    it("carves a moved Do's sidecars out of its raised size, so its pod asks that and no more", () => {
      const raised = 13.25 * GiB;
      const pod = sidecarsFor({ spec: { services: [cache] }, serviceImages: {}, files: null } as never, raised);
      expect(pod.refused).toBeNull();
      expect(pod.sessionBytes + pod.services.reduce((n, s) => n + s.memoryBytes, 0)).toBe(raised);
    });

  describe("on a one-node cell beside the platform's own parts, which never move (AFK-10742)", () => {
    // The local sample's 16 GiB node: its DaemonSets, and the hub's and the cell's own parts beside them.
    const onSample = async (workloadGiB?: number) => {
      const n = { name: "n1", pool: "burst" as const, kubelet: "v1.37.0", capacityBytes: 16.5 * GiB, allocatableBytes: 16 * GiB, daemonBytes: 0.25 * GiB, ...(workloadGiB === undefined ? {} : { workloadBytes: workloadGiB * GiB }), swapBytes: 0 };
      noteCellCluster("c1", { version: "1.37.0", nodes: [n], swap: "none", throttling: false, resize: false, unread: null, at: new Date().toISOString() });
      await reportSessions("c1", { budget: { memoryBytes: 8.5 * GiB, reserveBytes: 4 * GiB }, server: "http://x", sandboxes: [], placement: "kubernetes" });
    };
    const lastMove = () => heard[heard.length - 1][1]!;

    it("holds a Do to what the node gives it beside them", async () => {
      await onSample(9.75);
      expect(largestHeld("c1", "do")).toBe(6 * GiB);
    });

    it("moves a Do evicted for memory up to that, and asks it less the reserve (AFK-10860)", async () => {
      heard.length = 0;
      db.peak = 5.5 * GiB;
      await onSample(9.75);
      await recordPodEnds("c1", [{ ...end("do-sample-evict", "evicted"), message: "The node was low on resource: memory." }]);
      expect([lastMove().asksBytes, lastMove().never]).toEqual([2 * GiB, null]);
      expect(db.moved.get("do-sample-evict")).toBe(6 * GiB);
    });

    it("moves a Do stalled under memory pressure up to that, and asks it less the reserve (AFK-10860)", async () => {
      heard.length = 0;
      db.peak = 5.5 * GiB;
      await onSample(9.75);
      expect(await movePressured("do-sample-stall", "full at 78% for 10 min")).toBe(true);
      expect([lastMove().asksBytes, lastMove().never]).toEqual([2 * GiB, null]);
      expect(db.moved.get("do-sample-stall")).toBe(6 * GiB);
    });

    it("brings a Do OOM-killed at that back asking what it may, rather than holding it (AFK-10860)", async () => {
      heard.length = 0;
      db.peak = null;
      await onSample(9.75);
      await recordPodEnds("c1", [{ ...end("do-sample-oom", "oom_killed"), limitBytes: 6 * GiB }]);
      expect(db.moved.get("do-sample-oom")).toBe(7.5 * GiB);
      expect([lastMove().asksBytes, lastMove().never]).toEqual([2 * GiB, null]);
    });

    it("holds a Do only where the reserve leaves it nothing (AFK-10860)", async () => {
      heard.length = 0;
      db.peak = null;
      // 6 GiB beside the platform's parts, all of it the reserve.
      noteCellCluster("c1", { version: "1.37.0", nodes: [{ name: "n1", pool: "burst", kubelet: "v1.37.0", capacityBytes: 16.5 * GiB, allocatableBytes: 16 * GiB, daemonBytes: 0.25 * GiB, workloadBytes: 9.75 * GiB, swapBytes: 0 }], swap: "none", throttling: false, resize: false, unread: null, at: new Date().toISOString() });
      await reportSessions("c1", { budget: { memoryBytes: 8.5 * GiB, reserveBytes: 6 * GiB }, server: "http://x", sandboxes: [], placement: "kubernetes" });
      await recordPodEnds("c1", [{ ...end("do-sample-none", "oom_killed"), limitBytes: 6 * GiB }]);
      expect(lastMove().never).toBe("a do session needs 7680 MiB, more than the largest node of local holds (6144 MiB)");
    });

    it("leaves a pool where none of them run as it was", async () => {
      heard.length = 0;
      db.peak = 5.5 * GiB;
      await onSample(0);
      expect(largestHeld("c1", "do")).toBe(15.75 * GiB);
      await recordPodEnds("c1", [{ ...end("do-pool-evict", "evicted"), message: "The node was low on resource: memory." }]);
      expect([lastMove().asksBytes, lastMove().never]).toEqual([7 * GiB, null]);
      db.peak = null;
    });
  });
  });
});

describe("a session stalled for memory, moved by the hub (AFK-3602)", () => {
  const heard: [string, PodMove | null, boolean][] = [];
  const reported = () => reportSessions("c1", { budget: { memoryBytes: 8 * GiB, reserveBytes: 1.5 * GiB }, server: "http://x", sandboxes: [] });

  it("is a move for memory, asking the raised size, its line naming the pressure", async () => {
    onPodEnd(async (end, move) => void heard.push([end.reason, move, move !== null]));
    heard.length = 0;
    await reported();
    db.peak = 3 * GiB;
    expect(await movePressured("s-p", "full at 78% for 10 min")).toBe(true);
    expect(db.moved.get("s-p")).toBe(raisedBytes(SESSION_SIZES.conversation.memoryBytes, { peakBytes: 3 * GiB }, largestHeld("c1", "explore")));
    const raised = (db.moved.get("s-p")! / GiB).toFixed(1);
    expect(heard.map(([r, m, fresh]) => [r, m?.asksBytes, m?.line, fresh])).toEqual([
      ["pressure", db.moved.get("s-p"), `moved: stalled under memory pressure, full at 78% for 10 min · back asking ${raised} GiB · the command that was running was lost`, true],
    ]);
    expect(forMemory("pressure", null)).toBe(true);
    expect(moveReason("pressure", null)).toBe("stalled under memory pressure");
  });

  it("moves a session whose own disk filled at the size it had, its line naming what held it (AFK-9717)", async () => {
    onPodEnd(async (end, move) => void heard.push([end.reason, move, move !== null]));
    heard.length = 0;
    await reported();
    expect(await moveDiskFull("s-disk", "it held /tmp 9.0 GiB")).toBe(true);
    expect(db.moved.has("s-disk")).toBe(false);
    const asks = (SESSION_SIZES.conversation.memoryBytes / GiB).toFixed(1);
    expect(heard.map(([r, m, fresh]) => [r, m?.line, fresh])).toEqual([["disk_full", `moved: its own disk filled, it held /tmp 9.0 GiB · back asking ${asks} GiB · the command that was running was lost`, true]]);
    expect(forMemory("disk_full", null)).toBe(false);
  });
});
