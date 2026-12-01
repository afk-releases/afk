import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The export's watch is one per process (AFK-10245, Verification standard
 * 2.15). Next loads `hub-backups.ts` once per bundle: the clocks' copy reads
 * the CronJob, and the Inbox's route reads the alert from its own copy.
 * Loading it twice under `vi.resetModules` makes those two copies; both see
 * the one reading, and the Inbox is nudged once as the alert comes, whichever
 * copy read it. Its own file, because it resets the module registry.
 */
const nudges = vi.hoisted(() => ({ n: 0 }));
vi.mock("./live", () => ({ nudge: () => void nudges.n++ }));

const g = globalThis as unknown as { __afkHubBackups?: unknown; __afkHubExportAlerting?: unknown };
afterEach(() => {
  delete g.__afkHubBackups;
  delete g.__afkHubExportAlerting;
  nudges.n = 0;
  vi.resetModules();
});

const NOW = new Date("2026-11-07T09:00:00.000Z");
const stale = async () => ({ cronJob: { createdAt: "2026-10-01T00:00:00.000Z", lastScheduleTime: null, lastSuccessfulTime: "2026-11-05T17:00:00.000Z" } });
const noFetch = (async () => {
  throw new Error("the reader was asked");
}) as unknown as typeof fetch;

async function twoCopies() {
  vi.resetModules();
  const sweep = await import("./hub-backups");
  vi.resetModules();
  const inbox = await import("./hub-backups");
  expect(inbox.hubExportAlert).not.toBe(sweep.hubExportAlert);
  return { sweep, inbox };
}

describe("the export's watch, across bundles", () => {
  it("shows the alert the clocks' copy read in the Inbox's copy, and nudges the Inbox once as it comes", async () => {
    const { sweep, inbox } = await twoCopies();
    await sweep.readHubBackups(undefined, ["export"], NOW, noFetch, stale);
    expect(nudges.n).toBe(1);
    expect(inbox.hubExportAlert(undefined, NOW)?.key).toBe("alert:hub-export");
    await inbox.readHubBackups(undefined, ["export"], NOW, noFetch, stale);
    expect(nudges.n).toBe(1);
  });
});
