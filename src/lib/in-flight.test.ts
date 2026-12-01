import { describe, expect, it } from "vitest";
import { turnsInFlight } from "./in-flight";

describe("turnsInFlight", () => {
  it("lists the sessions mid-turn and leaves idle, ended and errored ones out", () => {
    const at = "2026-10-13T22:00:00.000Z";
    const live = (["starting", "running", "awaiting_permission", "retrying", "compacting", "idle", "ended", "error"] as const).map(
      (status, i) => ({ id: `s${i}`, status, statusSince: at, known: i === 1 ? { job: "do" } : null }),
    );
    expect(turnsInFlight(live)).toEqual([
      { id: "s0", status: "starting", since: at, job: null },
      { id: "s1", status: "running", since: at, job: "do" },
      { id: "s2", status: "awaiting_permission", since: at, job: null },
      { id: "s3", status: "retrying", since: at, job: null },
      { id: "s4", status: "compacting", since: at, job: null },
    ]);
  });
});
