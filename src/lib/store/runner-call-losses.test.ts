import { describe, expect, it } from "vitest";
import { openPgDb, type PgDb } from "./connection";
import { pgliteDriver } from "./driver";
import { makeIdentity } from "./identity";
import { runPgMigrations } from "./migrations";
import { scanGuard } from "./scan-guard";
import { makeSessions } from "./sessions";

/**
 * A tool call's starts and losses (AFK-11490): each start names the server
 * running the call, and a start that finds another server's name on a call
 * with no result counts that server's loss, unless it handed the call over.
 */

function open(): PgDb {
  return openPgDb(() => pgliteDriver(undefined, { pooled: true }), { migrate: runPgMigrations, guard: scanGuard });
}

describe("a tool call's starts", () => {
  it("counts a loss for each server that held the call when the next one started it", async () => {
    const db = open();
    const sessions = makeSessions(db, makeIdentity(db));
    expect(await sessions.startRunnerCall("s", "c", "hub-a")).toEqual({ result: null, lost: 0 });
    expect(await sessions.startRunnerCall("s", "c", "hub-b")).toEqual({ result: null, lost: 1 });
    expect(await sessions.startRunnerCall("s", "c", "hub-c")).toEqual({ result: null, lost: 2 });
  });

  it("counts no loss where the server before handed the call over, started it again itself, or holds no lease", async () => {
    const db = open();
    const sessions = makeSessions(db, makeIdentity(db));
    await sessions.startRunnerCall("s", "c", "hub-a");
    expect(await sessions.handOverRunnerCalls("hub-a")).toBe(1);
    expect(await sessions.startRunnerCall("s", "c", "hub-b")).toEqual({ result: null, lost: 0 });
    expect(await sessions.handOverRunnerCalls("hub-b")).toBe(1);
    expect(await sessions.startRunnerCall("s", "c", "hub-c")).toEqual({ result: null, lost: 0 });
    expect(await sessions.startRunnerCall("s", "c", "hub-c")).toEqual({ result: null, lost: 0 });
    // A server with no lease names nobody, and nobody's start is a loss.
    expect(await sessions.startRunnerCall("s", "m", null)).toEqual({ result: null, lost: 0 });
    expect(await sessions.startRunnerCall("s", "m", null)).toEqual({ result: null, lost: 0 });
  });

  it("reads an ended call's result and leaves its row as it is, as the release before reads a start's row as no result", async () => {
    const db = open();
    const sessions = makeSessions(db, makeIdentity(db));
    await sessions.startRunnerCall("s", "c", "hub-a");
    // The release before reads `result` alone: a started call is no kept result.
    expect(await sessions.runnerCallResult("s", "c")).toBeNull();
    await sessions.saveRunnerCall("s", "c", '{"ok":1}');
    expect(await sessions.startRunnerCall("s", "c", "hub-b")).toEqual({ result: '{"ok":1}', lost: 0 });
    // A handover leaves an ended call alone.
    expect(await sessions.handOverRunnerCalls("hub-a")).toBe(0);
    expect(await sessions.runnerCallResult("s", "c")).toBe('{"ok":1}');
  });
});
