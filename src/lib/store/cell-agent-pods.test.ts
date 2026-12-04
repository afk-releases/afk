import { describe, expect, it } from "vitest";
import { connection } from "./bound/connection";
import { keepCellAgentPod, pruneCellAgentPods } from "./bound/cell-agent-pods";
import type { CellAgentPodRow } from "./cell-agent-pods";

const T0 = Date.parse("2026-12-04T09:00:00.000Z");
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const at = (ms: number) => new Date(ms).toISOString();

/** A fresh pod's record, heard at `heard`. */
const row = (cellId: string, heard: number, over: Partial<CellAgentPodRow> = {}): CellAgentPodRow => ({
  cellId,
  pod: "afk-cell-agent-7c9f-x2",
  startedAt: at(T0 - DAY),
  restarts: 0,
  lastReason: null,
  lastExitCode: null,
  lastStartedAt: null,
  lastFinishedAt: null,
  heardAt: at(heard),
  ...over,
});

/** An OOM kill of the instance before, `ago` before T0. */
const oom = (ago: number): Partial<CellAgentPodRow> => ({ lastReason: "OOMKilled", lastExitCode: 137, lastStartedAt: at(T0 - ago - MIN), lastFinishedAt: at(T0 - ago) });

const rowsOf = async (cellId: string) =>
  (await connection.db
    .prepare("SELECT pod, restarts, last_reason AS reason, heard_at AS heard FROM cell_agent_pods WHERE cell_id = ? ORDER BY heard_at, seq")
    .all(cellId)) as { pod: string; restarts: number; reason: string | null; heard: string }[];

/**
 * The Runbook's read over one cell and a window (AFK-12928): the record in
 * force at the window's start, and every record heard inside it.
 */
const WINDOW_READ = `
  (SELECT pod, restarts, last_reason AS reason, heard_at AS heard, seq FROM cell_agent_pods
    WHERE cell_id = ? AND heard_at <= ?::timestamptz ORDER BY heard_at DESC, seq DESC LIMIT 1)
  UNION ALL
  (SELECT pod, restarts, last_reason AS reason, heard_at AS heard, seq FROM cell_agent_pods
    WHERE cell_id = ? AND heard_at > ?::timestamptz AND heard_at <= ?::timestamptz)
  ORDER BY heard, seq`;
const windowOf = async (cellId: string, from: number, to: number) =>
  ((await connection.db.prepare(WINDOW_READ).all(cellId, at(from), cellId, at(from), at(to))) as { pod: string; restarts: number; reason: string | null }[]).map((r) => ({
    pod: r.pod,
    restarts: Number(r.restarts),
    reason: r.reason,
  }));

describe("each cell agent's pod record, kept in the store (AFK-12928)", () => {
  it("writes a record only where its pod, restart count or last end changed from the cell's newest", async () => {
    const c = "cell-kept-a";
    expect(await keepCellAgentPod(row(c, T0))).toBe(true);
    // The same fresh pod, its last end null both times: nothing.
    expect(await keepCellAgentPod(row(c, T0 + MIN))).toBe(false);
    // A restart: count and last end move.
    expect(await keepCellAgentPod(row(c, T0 + 2 * MIN, { restarts: 1, ...oom(-MIN) }))).toBe(true);
    expect(await keepCellAgentPod(row(c, T0 + 3 * MIN, { restarts: 1, ...oom(-MIN) }))).toBe(false);
    // Only the last end's finish moves: written.
    expect(await keepCellAgentPod(row(c, T0 + 4 * MIN, { restarts: 1, ...oom(-MIN), lastFinishedAt: at(T0 + 90_000) }))).toBe(true);
    // A self-upgrade's fresh pod, its count back at 0.
    expect(await keepCellAgentPod(row(c, T0 + 5 * MIN, { pod: "afk-cell-agent-8d1e-k4", startedAt: at(T0 + 5 * MIN) }))).toBe(true);
    // Another cell's newest says nothing of this one's.
    expect(await keepCellAgentPod(row("cell-kept-b", T0 + 6 * MIN))).toBe(true);
    expect((await rowsOf(c)).map((r) => [r.pod, Number(r.restarts), r.reason])).toEqual([
      ["afk-cell-agent-7c9f-x2", 0, null],
      ["afk-cell-agent-7c9f-x2", 1, "OOMKilled"],
      ["afk-cell-agent-7c9f-x2", 1, "OOMKilled"],
      ["afk-cell-agent-8d1e-k4", 0, null],
    ]);
  });

  it("prunes a row only once a newer row of its cell is past the cutoff, so a stable pod's only row stays", async () => {
    const stable = "cell-prune-stable";
    const busy = "cell-prune-busy";
    await keepCellAgentPod(row(stable, T0 - 8 * DAY));
    await keepCellAgentPod(row(busy, T0 - 9 * DAY));
    await keepCellAgentPod(row(busy, T0 - 8 * DAY, { restarts: 1, ...oom(8 * DAY) }));
    await keepCellAgentPod(row(busy, T0 - 2 * DAY, { restarts: 2, ...oom(2 * DAY) }));
    expect(await pruneCellAgentPods(at(T0 - 7 * DAY))).toBe(1);
    expect((await rowsOf(stable)).map((r) => Number(r.restarts))).toEqual([0]);
    // The 9-day row went; the 8-day one stays, in force until 2 days ago.
    expect((await rowsOf(busy)).map((r) => Number(r.restarts))).toEqual([1, 2]);
  });

  it("reads one cell over a window as every pod its agent ran in and each restart, across a hub install and the pod's replacement", async () => {
    const c = "cell-window";
    const delivery = T0;
    // A pod stable since two days before; a restart 3 hours before the delivery.
    await keepCellAgentPod(row(c, delivery - 2 * DAY));
    await keepCellAgentPod(row(c, delivery - 3 * 60 * MIN, { restarts: 1, ...oom(3 * 60 * MIN) }));
    // The delivery's self-upgrade replaces the pod, and its agent loops.
    await keepCellAgentPod(row(c, delivery + 5 * MIN, { pod: "afk-cell-agent-8d1e-k4", startedAt: at(delivery + 4 * MIN) }));
    await keepCellAgentPod(row(c, delivery + 12 * MIN, { pod: "afk-cell-agent-8d1e-k4", restarts: 1, ...oom(-10 * MIN) }));
    await keepCellAgentPod(row(c, delivery + 20 * MIN, { pod: "afk-cell-agent-8d1e-k4", restarts: 2, ...oom(-18 * MIN) }));
    // The 24 hours before the delivery: the old pod in force at their start, then its restart.
    expect(await windowOf(c, delivery - DAY, delivery)).toEqual([
      { pod: "afk-cell-agent-7c9f-x2", restarts: 0, reason: null },
      { pod: "afk-cell-agent-7c9f-x2", restarts: 1, reason: "OOMKilled" },
    ]);
    // Since the delivery: the old pod in force at it, then the new pod and each of its restarts.
    expect(await windowOf(c, delivery, delivery + 60 * MIN)).toEqual([
      { pod: "afk-cell-agent-7c9f-x2", restarts: 1, reason: "OOMKilled" },
      { pod: "afk-cell-agent-8d1e-k4", restarts: 0, reason: null },
      { pod: "afk-cell-agent-8d1e-k4", restarts: 1, reason: "OOMKilled" },
      { pod: "afk-cell-agent-8d1e-k4", restarts: 2, reason: "OOMKilled" },
    ]);
  });
});
