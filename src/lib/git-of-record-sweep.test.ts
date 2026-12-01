import { afterEach, describe, expect, it, vi } from "vitest";
import type { GitHubAppSecret } from "./git-of-record";

/** The clock that reads the App's installations off every look (AFK-5336). */

const state = vi.hoisted(() => ({ app: null as GitHubAppSecret | null, readAt: null as number | null, reads: 0 }));
vi.mock("./git-of-record", () => ({
  readAppReady: async () => state.app,
  installationsReadAt: () => state.readAt,
  installations: async (opts: { fresh?: boolean }) => {
    expect(opts.fresh).toBe(true);
    state.reads++;
    return [];
  },
}));

// The move of the installations (AFK-9812) is its own module's, run once before the first reading.
const moved = vi.hoisted(() => ({ calls: 0 }));
vi.mock("./connections/app-move", () => ({ appInstallsMoved: async () => void moved.calls++ }));

const { gitOfRecordClock, GIT_OF_RECORD_READ_MS, GIT_OF_RECORD_RECENT_MS, readInstallationsTick } = await import("./git-of-record-sweep");

afterEach(() => Object.assign(state, { app: null, readAt: null, reads: 0 }));

describe("the git of record reading's clock", () => {
  it("reads at once on the hub's leader, and well inside the five-minute hold after", () => {
    expect(gitOfRecordClock).toMatchObject({ first: "now", on: "hub" });
    expect(GIT_OF_RECORD_READ_MS + GIT_OF_RECORD_RECENT_MS).toBeLessThanOrEqual(5 * 60_000);
  });

  it("reads where the server holds none, or one older than a minute, and skips one that just landed", async () => {
    state.app = { appId: 1 } as GitHubAppSecret;
    const now = 1_000_000_000;
    expect(await readInstallationsTick(now)).toBe("read");
    state.readAt = now - GIT_OF_RECORD_RECENT_MS + 1;
    expect(await readInstallationsTick(now)).toBe("read lately");
    state.readAt = now - 4 * 60_000;
    expect(await readInstallationsTick(now)).toBe("read");
    expect(state.reads).toBe(2);
  });

  it("asks GitHub nothing where there is no App", async () => {
    expect(await readInstallationsTick()).toBe("no App");
    expect(state.reads).toBe(0);
  });
});
