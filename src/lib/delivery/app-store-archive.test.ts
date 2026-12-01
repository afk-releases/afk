import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Product } from "../domain/products";
import type { AppStoreTargetSpec, DeliveryTarget } from "../domain/releases";
import type { MacJob } from "../mac-service/types";

/**
 * A TestFlight delivery's archive on afk's Mac service (AFK-8886): its
 * bound counts from when a Mac takes its job, a job no Mac took ends the
 * delivery interrupted, and a job still live as the step ends is stopped.
 * The Mac service is stubbed as a timeline on a fake clock: the job is
 * queued from submission, taken at `takeAt` and ends at `endAt` (minutes),
 * and a wait on it moves the clock to what it waits for or to its timeout,
 * whichever comes first. coordinator.test.ts holds the service's side.
 */

const MIN = 60_000;
const T0 = Date.parse("2026-11-22T10:00:00.000Z");
let line: { takeAt: number | null; endAt: number | null; ends: Partial<MacJob> } = { takeAt: null, endAt: null, ends: {} };
const stops: string[] = [];

/** The job as it stands at `at`. */
function jobAt(at: number): MacJob {
  const { takeAt, endAt, ends } = line;
  const took = takeAt !== null && at >= T0 + takeAt * MIN;
  const base = { id: "job-1", kind: "build", log: null, error: null, result: null, createdAt: new Date(T0).toISOString(), startedAt: took ? new Date(T0 + takeAt! * MIN).toISOString() : null };
  if (took && endAt !== null && at >= T0 + endAt * MIN) return { ...base, ...ends } as MacJob;
  return { ...base, state: took ? "running" : "queued" } as MacJob;
}

vi.mock("../mac-service/coordinator", () => ({
  submit: async () => jobAt(Date.now()),
  awaitJob: async (_id: string, done: (j: MacJob) => boolean, ms: number) => {
    const until = Date.now() + ms;
    const changes = [line.takeAt, line.endAt].filter((m): m is number => m !== null).map((m) => T0 + m * MIN);
    for (const at of [Date.now(), ...changes.filter((c) => c > Date.now() && c <= until)]) {
      vi.setSystemTime(at);
      if (done(jobAt(at))) return jobAt(at);
    }
    vi.setSystemTime(until);
    return jobAt(until);
  },
  stopJob: async (id: string) => void stops.push(id),
}));

const { appStoreTarget, ARCHIVE_MS, ARCHIVE_ROOM_MS } = await import("./app-store");
const { NeverRan } = await import("./types");

const spec = { kind: "app-store", bundleId: "com.example.till", repo: "till", project: "ios/Shop.xcodeproj", workspace: null, scheme: "Shop", configuration: "Release", identity: "/nowhere/id.json", apiKey: "/nowhere/key.json", upload: false, steps: [] } as unknown as AppStoreTargetSpec;
const ctx = {
  product: { id: "p", name: "Till", slug: "till", repos: [{ name: "till" }] } as unknown as Product,
  target: { id: "t", productId: "p", name: "testflight", spec, createdAt: "", updatedAt: "" } as DeliveryTarget,
  version: "a".repeat(40),
  prior: null,
  work: "/tmp",
  log: () => {},
};
const judged = { items: [], pins: { app: "6700000001", buildNumber: "199" } };
const execute = () => appStoreTarget.execute(ctx, judged);
const VALIDATED = { state: "done", result: { validated: true } } as const;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: T0 });
  stops.length = 0;
});
afterEach(() => vi.useRealTimers());

describe("a TestFlight archive's bound, and its job's end (AFK-8886)", () => {
  it("delivers an archive that waited longer than its own bound in the line, then ran within it", async () => {
    expect(ARCHIVE_MS).toBe(60 * MIN);
    line = { takeAt: 70, endAt: 120, ends: VALIDATED };
    await expect(execute()).resolves.toBeUndefined();
    expect(stops).toEqual([]);
  });

  it("stops a job still running an hour after a Mac took it, however long it queued first", async () => {
    line = { takeAt: 70, endAt: 135, ends: VALIDATED };
    await expect(execute()).rejects.toThrow(`it was still running ${ARCHIVE_MS / MIN} minutes after a Mac took it`);
    expect(Date.now()).toBe(T0 + 130 * MIN);
    expect(stops).toEqual(["job-1"]);
  });

  it("ends a job no Mac took within its bound in the line as nothing having run, so the delivery is interrupted, and stops it", async () => {
    line = { takeAt: 95, endAt: 100, ends: VALIDATED };
    const out = execute();
    await expect(out).rejects.toBeInstanceOf(NeverRan);
    await expect(out).rejects.toThrow(`no Mac took the archive job job-1 within ${ARCHIVE_ROOM_MS / MIN} minutes, so nothing ran; deliver again`);
    expect(Date.now()).toBe(T0 + ARCHIVE_ROOM_MS);
    expect(stops).toEqual(["job-1"]);
  });

  it("stops nothing once the job has ended, however it ended, and reads a failed run as failed", async () => {
    line = { takeAt: 5, endAt: 20, ends: { state: "failed", error: "xcodebuild exited 65" } };
    const out = execute();
    await expect(out).rejects.toThrow("the archive job job-1 did not finish: xcodebuild exited 65");
    await expect(out).rejects.not.toBeInstanceOf(NeverRan);
    expect(stops).toEqual([]);
  });
});
