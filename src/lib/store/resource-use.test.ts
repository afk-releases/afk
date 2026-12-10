import { describe, expect, it } from "vitest";
import { openConnection, openStore, storeOver } from "./index";
import { TEST_DB } from "./test-store";
import { CODEBASE_PASS_TITLES } from "../domain/sessions";

const at = (m: number) => new Date(Date.parse("2026-10-01T10:00:00.000Z") + m * 60_000).toISOString();
const sample = (m: number, cpuS = 6, rssBytes = 1_000_000) => ({ at: at(m), intervalS: 60, cpuS, rssBytes });

/** A store whose `sized` writes a session's `cell_sized` at a minute of `at`'s: where its life starts, as a kill reads it (AFK-6483). */
function sizingStore() {
  const conn = openConnection(TEST_DB);
  const store = storeOver(conn);
  const sized = async (sessionId: string, m: number) => {
    const { seq } = await store.appendSessionEvent(sessionId, "cell_sized", { memoryBytes: 2 * 1024 ** 3 });
    await conn.db.prepare(`UPDATE session_events SET created_at = ?::timestamptz WHERE seq = ?`).run(at(m), seq);
  };
  return { store, sized };
}

describe("the session resource record (AFK-739)", () => {
  it("registers a run over its samples, then summarises it with its session's job and product", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("Widget");
    const todo = await store.createTodo(product.id, "Build it", { creator: "human" });
    const session = await store.createSession("todo", todo.id, "Do it", "do");
    await store.recordResourceSamples([{ runId: "r1", source: "session", sessionId: session.id, productId: null, samples: [sample(1), sample(2, 30, 3_000_000)] }]);
    await store.recordResourceSamples([{ runId: "r1", source: "session", sessionId: session.id, productId: null, samples: [sample(3)] }]);

    // Live and never summarised: due at once, so a long run reads something.
    const due = await store.resourceRunsDue({ idleBefore: at(0), staleBefore: at(0), limit: 10 });
    expect(due).toEqual([{ runId: "r1", source: "session" }]);
    const samples = await store.resourceSamplesOf("r1", "session");
    expect(samples.map((s) => s.at)).toEqual([at(1), at(2), at(3)]);
    expect(samples[1]).toEqual({ at: at(2), intervalS: 60, cpuS: 30, rssBytes: 3_000_000 });

    await store.saveResourceSummary("r1", "session", {
      startedAt: at(1), endedAt: at(3), liveS: 180, cpuS: 42, peakRssBytes: 3_000_000, p95Cpu: 0.5, peakCpu: 0.5, samples: 3,
    });
    expect(await store.resourceUseOf("r1", "session")).toMatchObject({
      sessionId: session.id, productId: product.id, job: "do", firstAt: at(1), lastAt: at(3),
      summarisedThrough: at(3), liveS: 180, cpuS: 42, peakRssBytes: 3_000_000, p95Cpu: 0.5, peakCpu: 0.5, samples: 3,
    });
    // Summarised through its last sample: due no more, until another comes.
    expect(await store.resourceRunsDue({ idleBefore: at(100), staleBefore: at(100), limit: 10 })).toEqual([]);
    await store.recordResourceSamples([{ runId: "r1", source: "session", sessionId: session.id, productId: null, samples: [sample(4)] }]);
    expect(await store.resourceRunsDue({ idleBefore: at(100), staleBefore: at(0), limit: 10 })).toHaveLength(1);
    // Not yet quiet, and its summary fresh: not due.
    expect(await store.resourceRunsDue({ idleBefore: at(4), staleBefore: at(-100), limit: 10 })).toEqual([]);
  });

  it("keeps each sample's CPU waits beside its CPU, an unread one absent, and a life's sums on its row (AFK-5531)", async () => {
    const store = openStore(TEST_DB);
    await store.recordResourceSamples([
      { runId: "w1", source: "session", sessionId: null, productId: null, samples: [{ ...sample(1), throttledS: 1.25, cpuSomeS: 2, cpuFullS: 0 }, { ...sample(2), throttledS: 0 }, sample(3)] },
    ]);
    expect(await store.resourceSamplesOf("w1", "session")).toEqual([
      { ...sample(1), throttledS: 1.25, cpuSomeS: 2, cpuFullS: 0 },
      { ...sample(2), throttledS: 0 },
      sample(3),
    ]);
    const summary = { startedAt: at(1), endedAt: at(3), liveS: 180, cpuS: 18, peakRssBytes: 1, p95Cpu: 0.1, peakCpu: 0.1, samples: 3 };
    await store.saveResourceSummary("w1", "session", { ...summary, throttledS: 1.25, cpuSomeS: 2, cpuFullS: null });
    expect(await store.resourceUseOf("w1", "session")).toMatchObject({ throttledS: 1.25, cpuSomeS: 2, cpuFullS: null });
    // A summary from a release before the waits writes them as unread.
    await store.saveResourceSummary("w1", "session", summary);
    expect(await store.resourceUseOf("w1", "session")).toMatchObject({ throttledS: null, cpuSomeS: null, cpuFullS: null });
  });

  it("calls a session with no mode at product altitude an exploration", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("Thing");
    const session = await store.createSession("product", product.id, "an exploration");
    await store.recordResourceSamples([{ runId: "e1", source: "session", sessionId: session.id, productId: null, samples: [sample(1)] }]);
    await store.saveResourceSummary("e1", "session", { startedAt: at(1), endedAt: at(1), liveS: 60, cpuS: 6, peakRssBytes: 1, p95Cpu: 0.1, peakCpu: 0.1, samples: 1 });
    expect(await store.resourceUseOf("e1", "session")).toMatchObject({ job: "explore", productId: product.id });
  });

  it("prunes only the samples of runs that ended and are summarised through their last", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("Gadget");
    const summary = { startedAt: at(1), endedAt: at(2), liveS: 120, cpuS: 12, peakRssBytes: 1, p95Cpu: 0.1, peakCpu: 0.1, samples: 2 };
    await store.recordResourceSamples([
      { runId: "old", source: "services", sessionId: null, productId: product.id, samples: [sample(1), sample(2)] },
      { runId: "live", source: "session", sessionId: null, productId: null, samples: [sample(1), sample(2)] },
      { runId: "unsummarised", source: "session", sessionId: null, productId: null, samples: [sample(1), sample(2)] },
    ]);
    await store.saveResourceSummary("old", "services", summary);
    await store.saveResourceSummary("live", "session", summary);
    await store.recordResourceSamples([{ runId: "live", source: "session", sessionId: null, productId: null, samples: [sample(500)] }]);

    expect(await store.pruneResourceSamples(at(1000), 1)).toBe(1);
    expect(await store.pruneResourceSamples(at(1000), 100)).toBe(1);
    expect(await store.pruneResourceSamples(at(1000), 100)).toBe(0);
    expect(await store.resourceSamplesOf("old", "services")).toEqual([]);
    expect(await store.resourceSamplesOf("live", "session")).toHaveLength(3);
    expect(await store.resourceSamplesOf("unsummarised", "session")).toHaveLength(2);
  });

  it("does not nudge the browser when it writes", async () => {
    let nudges = 0;
    const store = openStore(TEST_DB, { onWrite: () => nudges++ });
    nudges = 0;
    await store.recordResourceSamples([{ runId: "q", source: "session", sessionId: null, productId: null, samples: [sample(1)] }]);
    await store.saveResourceSummary("q", "session", { startedAt: at(1), endedAt: at(1), liveS: 60, cpuS: 6, peakRssBytes: 1, p95Cpu: 0.1, peakCpu: 0.1, samples: 1 });
    await store.pruneResourceSamples(at(1000), 10);
    expect(nudges).toBe(0);
  });

  it("keeps a cell pod's highest peaks on its runner life, and each OOM kill on the life it ended (AFK-1291)", async () => {
    const { store, sized } = sizingStore();
    const product = await store.createProduct("Celled");
    const todo = await store.createTodo(product.id, "Run it in a cell", { creator: "human" });
    const session = await store.createSession("todo", todo.id, "Do it", "do");
    const write = (runId: string, m: number) => store.recordResourceSamples([{ runId, source: "session", sessionId: session.id, productId: null, samples: [sample(m)] }]);
    await write("p1", 1);
    await store.recordPodPeaks("p1", { sessionBytes: 2_000_000_000, sidecars: { "svc-db": 300_000_000, "svc-mail": null } });
    // A later reading lower in one (a sidecar that restarted) keeps the higher.
    await store.recordPodPeaks("p1", { sessionBytes: 3_000_000_000, sidecars: { "svc-db": 100_000_000, "svc-mail": null } });
    expect(await store.resourceUseOf("p1", "session")).toMatchObject({
      cgroupPeakBytes: 3_000_000_000,
      sidecarPeaks: { "svc-db": 300_000_000, "svc-mail": null },
      oomKills: null,
    });

    // A kill lands on the life it ended, its newest sizing before it (AFK-6483), once.
    await sized(session.id, 0);
    await sized(session.id, 29);
    await write("p2", 30);
    const kill = { container: "svc-db", at: at(20), limitBytes: 805_306_368, exitCode: 137 };
    // It says what it held (AFK-9965): a container's first, nothing for one held, and a later one of it again.
    expect(await store.recordOomKill(session.id, kill)).toBe("first");
    expect(await store.recordOomKill(session.id, kill)).toBeNull();
    expect((await store.resourceUseOf("p1", "session"))?.oomKills).toEqual([kill]);
    const later = { ...kill, at: at(25) };
    expect(await store.recordOomKill(session.id, later)).toBe("again");
    expect(await store.recordOomKill(session.id, { ...later, container: "svc-mail" })).toBe("first");
    expect((await store.resourceUseOf("p1", "session"))?.oomKills).toEqual([kill, later, { ...later, container: "svc-mail" }]);
    expect((await store.resourceUseOf("p2", "session"))?.oomKills).toBeNull();

    // One before any life reported is a row of its own, which the rollup never takes for a run.
    const lone = await store.createSession("todo", todo.id, "Died young", "do");
    expect(await store.recordOomKill(lone.id, { container: "session", at: at(5), limitBytes: null, exitCode: 137 })).toBe("first");
    expect(await store.resourceUseOf(`oom:${lone.id}:${at(5)}`, "session")).toMatchObject({ sessionId: lone.id, oomKills: [{ container: "session", at: at(5) }] });
    const due = await store.resourceRunsDue({ idleBefore: at(1000), staleBefore: at(1000), limit: 10 });
    expect(due.map((d) => d.runId)).not.toContain(`oom:${lone.id}:${at(5)}`);
  });
});

describe("a product's job, as its recent lives held it together (AFK-2625)", () => {
  const GiB = 1024 ** 3;
  const reading = (store: ReturnType<typeof openStore>, productId: string, lives = 50) =>
    store.sessionUseReading({ productId, job: "do", since: at(-10_000), lives, windowS: 600 });

  /** A runner life of `session` from minute `from` to `to`, sampled each minute at `bytes`, summarised. */
  async function life(store: ReturnType<typeof openStore>, sessionId: string, runId: string, from: number, to: number, bytes: number, cpuS = 30) {
    const samples = [];
    for (let m = from; m <= to; m++) samples.push({ at: at(m), intervalS: 60, cpuS, rssBytes: bytes });
    await store.recordResourceSamples([{ runId, source: "session", sessionId, productId: null, samples }]);
    await store.saveResourceSummary(runId, "session", {
      startedAt: at(from), endedAt: at(to), liveS: (to - from + 1) * 60, cpuS: cpuS * samples.length, peakRssBytes: bytes, p95Cpu: cpuS / 60, peakCpu: cpuS / 60, samples: samples.length,
    });
  }

  it("reads each window's use over how many ran, from the recent lives only, so it moves up and down", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("Learner");
    const todo = await store.createTodo(product.id, "Build it", { creator: "human" });
    const session = await store.createSession("todo", todo.id, "Do it", "do");
    // Ten lives two by two, one window each: 1 GiB and 3 GiB together read 2 GiB a session.
    for (let k = 0; k < 5; k++) {
      await life(store, session.id, `a${k}`, k * 10, k * 10 + 8, 1 * GiB);
      await life(store, session.id, `b${k}`, k * 10 + 1, k * 10 + 9, 3 * GiB);
    }
    expect(await reading(store, product.id)).toEqual({ lives: 10, memoryBytes: 2 * GiB, cores: 0.5 });
    // Ten heavier lives later: the last ten alone read them.
    for (let k = 5; k < 15; k++) await life(store, session.id, `h${k}`, k * 10, k * 10 + 9, 6 * GiB, 60);
    expect(await reading(store, product.id, 10)).toEqual({ lives: 10, memoryBytes: 6 * GiB, cores: 1 });
    // Ten lighter ones after them, and it comes down.
    for (let k = 15; k < 25; k++) await life(store, session.id, `l${k}`, k * 10, k * 10 + 9, GiB / 2, 15);
    expect(await reading(store, product.id, 10)).toEqual({ lives: 10, memoryBytes: GiB / 2, cores: 0.25 });
    // Its p95 over all of them is a heavy window's.
    expect((await reading(store, product.id)).memoryBytes).toBe(6 * GiB);
    // A cell that sizes at what sessions typically use (AFK-13695) reads its own percentile:
    // over ten light windows, five of the first and ten heavy ones, the median is a first one's.
    expect(await store.sessionUseReading({ productId: product.id, job: "do", since: at(-10_000), lives: 50, windowS: 600, percentile: 50 })).toEqual({ lives: 30, memoryBytes: 2 * GiB, cores: 0.5 });
  });

  it("reads a pod's working set where a sample has it, its cgroup where it hasn't (AFK-11422)", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const product = await store.createProduct("Cached");
    const todo = await store.createTodo(product.id, "Build it", { creator: "human" });
    const session = await store.createSession("todo", todo.id, "Do it", "do");
    // A life from before reads its cgroup, page cache and all: 5 GiB.
    await store.recordResourceSamples([
      { runId: "old", source: "session", sessionId: session.id, productId: null, samples: [{ at: at(1), intervalS: 60, cpuS: 6, rssBytes: 2 * GiB, cgroupBytes: 5 * GiB }] },
    ]);
    await store.saveResourceSummary("old", "session", { startedAt: at(1), endedAt: at(1), liveS: 60, cpuS: 6, peakRssBytes: 2 * GiB, p95Cpu: 0.1, peakCpu: 0.1, samples: 1 });
    expect(await reading(store, product.id)).toMatchObject({ lives: 1, memoryBytes: 5 * GiB });
    // A fresh one in the same window holds a working set of 4 GiB, 2.5 of it unreclaimable: the window reads (5 + 4) / 2.
    const fresh = { at: at(2), intervalS: 60, cpuS: 6, rssBytes: 2 * GiB, cgroupBytes: 5 * GiB, workingSetBytes: 4 * GiB, unreclaimableBytes: 2.5 * GiB };
    await store.recordResourceSamples([{ runId: "new", source: "session", sessionId: session.id, productId: null, samples: [fresh] }]);
    await store.saveResourceSummary("new", "session", { startedAt: at(2), endedAt: at(2), liveS: 60, cpuS: 6, peakRssBytes: 2 * GiB, p95Cpu: 0.1, peakCpu: 0.1, samples: 1 });
    expect(await reading(store, product.id)).toMatchObject({ lives: 2, memoryBytes: 4.5 * GiB });
    // The fresh life alone reads its working set.
    expect((await reading(store, product.id, 1)).memoryBytes).toBe(4 * GiB);
    // Both figures are kept as written.
    const [row] = (await conn.db.prepare(`SELECT working_set_bytes::float8 AS ws, unreclaimable_bytes::float8 AS held FROM resource_samples WHERE run_id = 'new'`).all()) as { ws: number; held: number }[];
    expect(row).toEqual({ ws: 4 * GiB, held: 2.5 * GiB });
  });

  it("reads a pod's cgroup over its tree, adds its sidecars' peaks, and counts a life with no samples at its peak, raised to an OOM kill", async () => {
    const { store, sized } = sizingStore();
    const product = await store.createProduct("Celled");
    const todo = await store.createTodo(product.id, "Build it", { creator: "human" });
    const session = await store.createSession("todo", todo.id, "Do it", "do");
    await store.recordResourceSamples([
      { runId: "pod", source: "session", sessionId: session.id, productId: null, samples: [{ at: at(1), intervalS: 60, cpuS: 6, rssBytes: GiB, cgroupBytes: 2 * GiB }] },
    ]);
    await store.saveResourceSummary("pod", "session", { startedAt: at(1), endedAt: at(1), liveS: 60, cpuS: 6, peakRssBytes: GiB, p95Cpu: 0.1, peakCpu: 0.1, samples: 1 });
    await store.recordPodPeaks("pod", { sessionBytes: 2 * GiB, sidecars: { "svc-db": GiB / 2, "svc-cache": null } });
    expect(await reading(store, product.id)).toMatchObject({ lives: 1, memoryBytes: 2.5 * GiB });

    // A life whose samples are gone, killed at 4 GiB: its peak in each window it spanned.
    await sized(session.id, 19);
    await store.recordResourceSamples([{ runId: "gone", source: "session", sessionId: session.id, productId: null, samples: [sample(20), sample(35)] }]);
    await store.saveResourceSummary("gone", "session", { startedAt: at(20), endedAt: at(35), liveS: 960, cpuS: 12, peakRssBytes: 1_000_000, p95Cpu: 0.2, peakCpu: 0.2, samples: 2 });
    await store.recordPodPeaks("gone", { sessionBytes: GiB, sidecars: {} });
    await store.recordOomKill(session.id, { container: "session", at: at(30), limitBytes: 4 * GiB, exitCode: 137 });
    await store.pruneResourceSamples(at(1_000), 500);
    expect(await store.resourceSamplesOf("gone", "session")).toEqual([]);
    const r = await reading(store, product.id);
    expect(r.lives).toBe(2);
    // Windows 0 (the pod, its samples pruned too: 2 GiB peak + 0.5 sidecar) and 2–3 (the killed one, at 4 GiB).
    expect(r.memoryBytes).toBe(4 * GiB);
    // Its windows (2 and 3) read 4 GiB each, the pod's 2.5: the p95's nearest rank of three is the top.
    expect((await store.sessionUseReading({ productId: product.id, job: "do", since: at(-10_000), lives: 1, windowS: 600 })).memoryBytes).toBe(4 * GiB);
  });

  it("holds a kill under Kubernetes placement on the life it ended, whichever of its pod's end and the OOM poll says it first, and reads it at its limit (AFK-6483)", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("Placed");
    const todo = await store.createTodo(product.id, "Build it", { creator: "human" });
    const session = await store.createSession("todo", todo.id, "Do it", "do");
    const iso = (ms: number) => new Date(ms).toISOString();
    // An earlier life, sampled and summarised, before this one was sized.
    const now = Date.now();
    await store.recordResourceSamples([{ runId: "before", source: "session", sessionId: session.id, productId: null, samples: [{ at: iso(now - 3_600_000), intervalS: 60, cpuS: 6, rssBytes: GiB }] }]);
    const sized = await store.appendSessionEvent(session.id, "cell_sized", { memoryBytes: 2 * GiB });
    const start = new Date(sized.createdAt).toISOString();
    // Killed 9 s in, before its first report: the pod's end alone says so.
    const kill = { container: "session", at: iso(Date.parse(start) + 9_000), limitBytes: 14 * GiB, exitCode: null };
    expect(await store.recordOomKill(session.id, kill)).toBe("first");
    const own = `oom:${session.id}:${start}`;
    expect(await store.resourceUseOf(own, "session")).toMatchObject({
      sessionId: session.id, productId: product.id, job: "do", startedAt: start, endedAt: kill.at, liveS: 9, oomKills: [kill],
    });
    expect((await store.resourceUseOf("before", "session"))?.oomKills).toBeNull();
    // The rollup never takes it for a run.
    expect((await store.resourceRunsDue({ idleBefore: iso(now + 3_600_000), staleBefore: iso(now + 3_600_000), limit: 10 })).map((d) => d.runId)).not.toContain(own);
    const read = () => store.sessionUseReading({ productId: product.id, job: "do", since: iso(now - 86_400_000), lives: 50, windowS: 600 });
    expect(await read()).toMatchObject({ lives: 1, memoryBytes: 14 * GiB });
    // The OOM poll finds it too: held once, and read the same.
    expect(await store.recordOomKill(session.id, { ...kill, exitCode: 137 })).toBeNull();
    expect((await store.resourceUseOf(own, "session"))?.oomKills).toEqual([kill]);
    expect(await read()).toMatchObject({ lives: 1, memoryBytes: 14 * GiB });

    // Another session's life that reported, killed after its last report: on
    // its samples' row, poll first, then its pod's end, and read in its own window.
    const other = await store.createSession("todo", todo.id, "Do it again", "do");
    const t0 = Date.parse((await store.appendSessionEvent(other.id, "cell_sized", { memoryBytes: 2 * GiB })).createdAt);
    const samples = [1, 2, 3].map((m) => ({ at: iso(t0 + m * 60_000), intervalS: 60, cpuS: 6, rssBytes: GiB }));
    await store.recordResourceSamples([{ runId: "sampled", source: "session", sessionId: other.id, productId: null, samples }]);
    await store.saveResourceSummary("sampled", "session", { startedAt: samples[0].at, endedAt: samples[2].at, liveS: 180, cpuS: 18, peakRssBytes: GiB, p95Cpu: 0.1, peakCpu: 0.1, samples: 3 });
    const late = { container: "session", at: iso(t0 + 25 * 60_000), limitBytes: 6 * GiB, exitCode: 137 };
    expect(await store.recordOomKill(other.id, late)).toBe("first");
    expect(await store.recordOomKill(other.id, { ...late, exitCode: null })).toBeNull();
    expect((await store.resourceUseOf("sampled", "session"))?.oomKills).toEqual([late]);
    expect(await store.resourceUseOf(`oom:${other.id}:${new Date(t0).toISOString()}`, "session")).toBeNull();
    const lone = await store.sessionUseReading({ productId: product.id, job: "do", since: iso(now - 86_400_000), lives: 1, windowS: 600 });
    expect(lone).toMatchObject({ lives: 1, memoryBytes: 6 * GiB });
  });

  it("leaves out the lives whose sessions' titles it is told to, a tech lead's codebase passes (AFK-4571)", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("Led");
    const wake = await store.createSession("product", product.id, "Tech lead · 11 Nov 2026", "tech_lead");
    const pass = await store.createSession("product", product.id, "Codebase pass · 11 Nov 2026", "tech_lead");
    for (let k = 0; k < 10; k++) await life(store, wake.id, `w${k}`, k * 10, k * 10 + 9, GiB / 2);
    // The pass at a Do's size, alone in its windows.
    for (let k = 10; k < 13; k++) await life(store, pass.id, `p${k}`, k * 10, k * 10 + 9, 4 * GiB);
    const read = (exceptTitles?: readonly string[]) =>
      store.sessionUseReading({ productId: product.id, job: "tech_lead", since: at(-10_000), lives: 50, windowS: 600, ...(exceptTitles ? { exceptTitles } : {}) });
    expect(await read()).toMatchObject({ lives: 13, memoryBytes: 4 * GiB });
    expect(await read(CODEBASE_PASS_TITLES)).toMatchObject({ lives: 10, memoryBytes: GiB / 2 });
  });

  it("holds nothing for a product with no lives", async () => {
    const store = openStore(TEST_DB);
    const product = await store.createProduct("Newcomer");
    expect(await reading(store, product.id)).toEqual({ lives: 0, memoryBytes: null, cores: null });
  });
});
