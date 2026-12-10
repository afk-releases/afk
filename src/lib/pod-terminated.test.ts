import { afterEach, describe, expect, it, vi } from "vitest";
import { setKubeForTests, type Kube } from "./cells/kube";
import { makeRules } from "./redaction";
import { HOLDER } from "./leader-holder";
import { hubServerReadings, linesRedacted, takeSample, UNCLEAN_GROUP_KEY, writeServerReadings } from "./server-readings";
import { uncleanServerEnds, writeServerReading } from "./store/bound/server-readings";
import { keptLines, LAST_LINES, LAST_LINES_BYTES, LINE_CHARS, readPreviousEnd, terminatedOf, type PreviousEndDeps } from "./pod-terminated";

/**
 * Why a hub server's previous container ended (AFK-6322): its
 * lastState.terminated and its last lines, read from its own pod by the
 * process after it, kept on its row, and shown once the pod is gone.
 */

const SECRET = "fixture-pod-secret-value-0001";
const FINISHED = "2026-11-10T11:03:30Z";

/** A pod's object as the cluster's API answers it: the server's container restarted after an OOM kill, beside a sidecar. */
const podObject = (over: Record<string, unknown> = {}) => ({
  metadata: { name: "afk-hub-x" },
  spec: { containers: [{ name: "afk", env: [{ name: "AFK_DB_PASSWORD_FILE", value: "/run/secrets/db" }] }] },
  status: {
    containerStatuses: [
      { name: "sidecar", lastState: { terminated: { exitCode: 2, reason: "Error", finishedAt: "2026-11-10T10:00:00Z" } } },
      { name: "afk", restartCount: 1, lastState: { terminated: { exitCode: 137, reason: "OOMKilled", signal: 9, finishedAt: FINISHED, startedAt: "2026-11-09T21:49:00Z", containerID: "containerd://abc", ...over } } },
    ],
  },
});

const g = globalThis as unknown as { __afkServerReadings?: unknown };
afterEach(() => {
  setKubeForTests(null);
  delete g.__afkServerReadings;
  vi.unstubAllEnvs();
});

describe("the previous container's exit", () => {
  it("reads the server container's lastState.terminated and nothing else of the pod", () => {
    expect(terminatedOf(podObject())).toEqual({ exitCode: 137, reason: "OOMKilled", signal: 9, finishedAt: "2026-11-10T11:03:30.000Z" });
  });

  it("reads nothing where the container never ended, or the pod is gone", () => {
    expect(terminatedOf(null)).toBeNull();
    expect(terminatedOf({ status: { containerStatuses: [{ name: "afk", lastState: {} }] } })).toBeNull();
    expect(terminatedOf({ status: {} })).toBeNull();
  });

  it("drops a field that is not what Kubernetes writes there, and cuts a reason to one line", () => {
    const t = terminatedOf(podObject({ exitCode: "137", signal: 1.5, finishedAt: "yesterday", reason: `Oom\n${"x".repeat(300)}` }));
    expect(t).toEqual({ exitCode: null, reason: `Oom ${"x".repeat(116)}`, signal: null, finishedAt: null });
  });
});

describe("the previous container's last lines", () => {
  const rules = makeRules([[SECRET, "a fixture secret"]]);

  it("redacts each line's secrets and masks its people, as read_hub_log does", () => {
    const lines = keptLines(`2026-11-10T11:03:29Z connecting with ${SECRET}\n2026-11-10T11:03:30Z jo@acme.example signed in as Jo Fixture\n`, rules, ["Jo Fixture"]);
    expect(lines).toHaveLength(2);
    expect(lines.join("\n")).not.toContain(SECRET);
    expect(lines[0]).toMatch(/^2026-11-10T11:03:29Z connecting with \[redacted/);
    expect(lines[1]).toBe("2026-11-10T11:03:30Z [person] signed in as [person]");
  });

  it(`keeps the newest ${LAST_LINES} lines within ${LAST_LINES_BYTES} bytes, each cut to ${LINE_CHARS} characters`, () => {
    const many = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n");
    expect(keptLines(many, rules, [])).toEqual(Array.from({ length: 20 }, (_, i) => `line ${i + 10}`));
    const long = Array.from({ length: 10 }, (_, i) => `${i}${"y".repeat(2_000)}`).join("\n");
    const kept = keptLines(long, rules, []);
    expect(kept.every((l) => l.length === LINE_CHARS)).toBe(true);
    expect(kept.map((l) => l[0])).toEqual(["6", "7", "8", "9"]);
    expect(kept.reduce((n, l) => n + Buffer.byteLength(l) + 1, 0)).toBeLessThanOrEqual(LAST_LINES_BYTES);
  });

  it("keeps no line without the people to mask, and still reads the exit", async () => {
    const warned: string[] = [];
    const deps: PreviousEndDeps = {
      pod: async () => podObject(),
      previousLog: async () => "2026-11-10T11:03:30Z jo@acme.example",
      rules: async () => rules,
      people: async () => Promise.reject(new Error("the store didn't answer")),
      warn: (what) => warned.push(what),
    };
    expect(await readPreviousEnd("afk-hub-x", deps)).toEqual({ terminated: expect.objectContaining({ exitCode: 137 }), lastLines: null });
    expect(warned).toEqual(["the previous container's last lines could not be read"]);
  });

  it("keeps the lines where the pod can't be read", async () => {
    const deps: PreviousEndDeps = {
      pod: async () => Promise.reject(new Error("the cluster's API answered 403")),
      previousLog: async () => "2026-11-10T11:03:30Z FATAL ERROR: Reached heap limit",
      rules: async () => rules,
      people: async () => [],
      warn: () => {},
    };
    expect(await readPreviousEnd("afk-hub-x", deps)).toEqual({ terminated: null, lastLines: ["2026-11-10T11:03:30Z FATAL ERROR: Reached heap limit"] });
  });
});

describe("a restarted hub server's row, through a stand-in kube API", () => {
  it("records the previous container's exit and last lines, and the unclean-end group shows them once the pod is gone", async () => {
    const pod = `afk-hub-${Math.random().toString(36).slice(2, 8)}`;
    const asked: string[] = [];
    const standIn: Kube = {
      get: async (path) => (asked.push(`GET ${path}`), path.endsWith(`/pods/${pod}`) ? podObject() : null),
      create: async () => ({}),
      remove: async () => {},
      text: async (path) => {
        asked.push(`LOG ${path}`);
        return path.includes("previous=true") ? `2026-11-10T11:03:29Z [afk] stall: the thread held 2.1 s\n2026-11-10T11:03:30Z FATAL ERROR: Reached heap limit for jo@acme.example\n` : "";
      },
    };
    setKubeForTests(standIn);
    vi.stubEnv("KUBERNETES_SERVICE_HOST", "10.0.0.1");
    vi.stubEnv("POD_NAME", pod);
    vi.stubEnv("AFK_CELLS_CERT_NAMESPACE", "afk");

    // The process before this one in the pod wrote its readings and never its stop mark.
    const H = "2026-11-10T11:00:00.000Z";
    await writeServerReading({
      hour: H, holder: `${pod}/1/before`, role: "leader", pod, version: "test", started: "2026-11-09T21:49:00.000Z", readAt: "2026-11-10T11:03:11.000Z",
      rssBytes: 2.34e9, rssPeak: 2.34e9, heapBytes: 1e9, heapPeak: 1.33e9, heapLimit: 2.35e9, cgBytes: 3.11e9, cgPeak: 3.11e9, cgMax: 8.6e9,
      gitChildren: 0, gitChildrenPeak: 0, leaseFailures: 0, leaseFailedAt: null, leaseError: null,
    });

    takeSample({ rss: 1e9, heap: 5e8, heapLimit: 2e9, cg: null });
    const now = new Date("2026-11-10T11:04:37.000Z");
    await writeServerReadings(now, { role: "standby" });
    expect(asked).toEqual([`GET /api/v1/namespaces/afk/pods/${pod}`, expect.stringMatching(new RegExp(`^LOG /api/v1/namespaces/afk/pods/${pod}/log\\?container=afk&.*previous=true`))]);

    // The pod is replaced: the stand-in knows it no more, and nothing reads it again.
    setKubeForTests({ ...standIn, get: async () => null, text: async () => Promise.reject(new Error("answered 404 pods not found")) });
    const rows = (await uncleanServerEnds(H)).filter((r) => r.holder === HOLDER);
    expect(rows).toHaveLength(1);
    expect(rows[0].unclean).toMatchObject({
      holder: `${pod}/1/before`,
      terminated: { exitCode: 137, reason: "OOMKilled", signal: 9, finishedAt: "2026-11-10T11:03:30.000Z" },
      lastLines: ["2026-11-10T11:03:29Z [afk] stall: the thread held 2.1 s", "2026-11-10T11:03:30Z FATAL ERROR: Reached heap limit for [person]"],
    });

    const group = hubServerReadings([], linesRedacted(rows, makeRules([])), [], now, now.getTime()).find((r) => r.groupKey === UNCLEAN_GROUP_KEY)!;
    expect(group.bad).toBe(true);
    expect(group.label).toBe(`The hub's leader in pod ${pod} ended with no stop mark after 2026-11-10 11:03 UTC (exit 137, signal 9, OOMKilled, at 2026-11-10 11:03:30 UTC)`);
    expect((group.details as { ended: unknown[] }).ended[0]).toMatchObject({
      terminated: { exitCode: 137, reason: "OOMKilled", signal: 9, finishedAt: "2026-11-10T11:03:30.000Z" },
      lastLines: ["2026-11-10T11:03:29Z [afk] stall: the thread held 2.1 s", "2026-11-10T11:03:30Z FATAL ERROR: Reached heap limit for [person]"],
    });
  });

  it("reads the lines again under afk's rules as they are now", () => {
    const row = { unclean: { lastLines: [`late ${SECRET}`] } } as unknown as Parameters<typeof linesRedacted>[0][number];
    const [again] = linesRedacted([row], makeRules([[SECRET, "a fixture secret"]]));
    expect(again.unclean!.lastLines![0]).not.toContain(SECRET);
  });

  it("reads nothing from a pod where the server runs outside one", async () => {
    let read = false;
    setKubeForTests({ get: async () => ((read = true), null), create: async () => ({}), remove: async () => {} });
    vi.stubEnv("KUBERNETES_SERVICE_HOST", "");
    const pod = `dev-${Math.random().toString(36).slice(2, 8)}`;
    vi.stubEnv("POD_NAME", pod);
    await writeServerReading({
      hour: "2026-11-10T11:00:00.000Z", holder: `${pod}/1/before`, role: "leader", pod, version: "test", started: "2026-11-10T10:00:00.000Z", readAt: "2026-11-10T11:00:00.000Z",
      rssBytes: 1, rssPeak: 1, heapBytes: 1, heapPeak: 1, heapLimit: 1, cgBytes: null, cgPeak: null, cgMax: null, gitChildren: 0, gitChildrenPeak: 0, leaseFailures: 0, leaseFailedAt: null, leaseError: null,
    });
    takeSample({ rss: 1e9, heap: 5e8, heapLimit: 2e9, cg: null });
    await writeServerReadings(new Date("2026-11-10T11:05:00.000Z"), { role: "leader" });
    expect(read).toBe(false);
  });
});
