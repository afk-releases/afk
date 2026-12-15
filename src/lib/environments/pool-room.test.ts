import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Product } from "../domain/products";
import { log } from "../log";
import type { EnvRoomResult, RoomResources } from "../cells/types";
import { judgeRoom, readEnvRoom, sessionReserveOf, withPoolRoom, type RoomReach, type RoomRow } from "./pool-room";
import { NO_RESOURCES, REPLAY_SIDECARS, addResources } from "./room-resources";
import { clearLines, placeOf } from "./room-line";

vi.mock("../store/bound/cells", () => ({
  getCell: async () => null,
}));
vi.mock("../store/bound/environments", () => ({
  listEnvironments: async () => [],
}));
vi.mock("../store/bound/products", () => ({
  listProducts: async () => [],
}));
const declared = vi.hoisted(() => ({ value: null as unknown }));
vi.mock("./declared", () => ({ declaredEnvironment: async () => declared.value }));
vi.mock("./place", () => ({ placeOfClientNow: async () => ({ kind: "none", why: "" }) }));

/**
 * Room on a cell's environments pool (AFK-4379): a copy or a Do's own
 * environment deploys only where its disks fit beside every other
 * environment's, integration's reserved whole, and two asks at once never
 * both take the last room.
 */

const afk = { id: "p-afk", slug: "afk", name: "afk", clientId: "c1", repos: [] } as unknown as Product;

/** Integration holding 6 claims, another cell 1, on nodes of 12 disks. */
function world(opts: { most?: number | null; perNode?: number | null; foreign?: number } = {}) {
  const rows: RoomRow[] = [{ product: afk, row: { name: "integration", state: "deployed", holder: null } }];
  const started: string[] = [];
  let clock = 0;
  const reach: RoomReach = {
    ask: async () =>
      JSON.parse(
        JSON.stringify({
          perNode: opts.perNode === undefined ? 12 : opts.perNode,
          most: opts.most === undefined ? 2 : opts.most,
          nodes: 1,
          foreign: opts.foreign ?? 1,
          namespaces: [{ product: "afk", env: "integration", claims: 6 }],
        }),
      ),
    rows: async () => rows,
    products: async () => [afk],
    cellName: async () => "Dev Squad's cell",
    sleep: async (ms) => {
      clock += ms;
      await new Promise((r) => setImmediate(r));
    },
    now: () => clock,
    throwawayRoom: async () => null,
    sessionsRequest: async () => ({ cpuMillis: 0, memoryBytes: 0, diskBytes: 0 }),
    replayNeed: async () => null,
  };
  const start = (name: string, holder: string) => async () => {
    await new Promise((r) => setTimeout(r, 5));
    rows.push({ product: afk, row: { name: name as RoomRow["row"]["name"], state: "deploying", holder } });
    started.push(name);
    return name;
  };
  return { rows, started, reach, start };
}

beforeEach(() => clearLines());

describe("the room on a cell's environments pool (AFK-4379)", () => {
  it("reads the agent's answer through its table, dropping what it doesn't know", () => {
    const r = readEnvRoom({ perNode: 12, most: "2", nodes: 1, foreign: -3, namespaces: [{ product: "afk", env: "integration", claims: 6 }, { product: "Bad Slug", env: "integration", claims: 1 }, { product: "afk", env: "prod", claims: 1 }], extra: true });
    expect(r).toEqual({ perNode: 12, most: null, nodes: 1, foreign: 0, namespaces: [{ product: "afk", env: "integration", claims: 6 }] });
    expect(readEnvRoom(null)).toEqual({ perNode: null, most: null, nodes: 0, foreign: 0, namespaces: [] });
  });

  it("keeps when a namespace was made, and drops a time it can't read (AFK-10922)", () => {
    const namespaces = [{ product: "afk", env: "do-copy-0ada684-6b47", claims: 0, createdAt: "2026-11-24T05:20:11Z" }, { product: "afk", env: "do-copy-0ada684-6b48", claims: 0, createdAt: "yesterday" }];
    expect(readEnvRoom({ perNode: 12, most: 2, nodes: 1, foreign: 0, namespaces }).namespaces).toEqual([namespaces[0], { product: "afk", env: "do-copy-0ada684-6b48", claims: 0 }]);
  });

  it("reads every namespace the answer names, past the 500 it once cut at (AFK-8997)", () => {
    const namespaces = Array.from({ length: 600 }, (_, i) => ({ product: `p${i}`, env: "integration", claims: 1 }));
    expect(readEnvRoom({ perNode: 12, most: 2, nodes: 1, foreign: 0, namespaces }).namespaces).toHaveLength(600);
  });

  it("reserves every session the chart's cell.sessionBudget gives, past the 50 it once capped at (AFK-8997)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-reserve-"));
    try {
      mkdirSync(path.join(dir, "chart"));
      writeFileSync(path.join(dir, "chart/values.yaml"), "cell:\n  sessionBudget: 80\n");
      const repo = { name: "app", localPath: dir, cloned: true };
      declared.value = { repo, spec: { kind: "cluster", deploy: { kind: "chart", path: "chart", values: [], set: {} }, overrides: {} } };
      expect(await sessionReserveOf({ repos: [repo] } as unknown as Pick<Product, "repos">, "integration")).toBe(80);
    } finally {
      declared.value = null;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reserves integration with its sessions, and counts a deploying copy at its need until its claims show", () => {
    const rows: RoomRow[] = [
      { product: afk, row: { name: "integration", state: "deployed", holder: null } },
      { product: afk, row: { name: "do-copy-0be3eff-1a09", state: "deploying", holder: "session:s1" } },
      { product: afk, row: { name: "do-copy-93c2a72-2cc6", state: "deploying", holder: "session:s2" } },
    ];
    const j = judgeRoom(
      { perNode: 12, most: 2, nodes: 1, foreign: 1, namespaces: [{ product: "afk", env: "integration", claims: 6 }, { product: "afk", env: "do-copy-0be3eff-1a09", claims: 2 }] },
      rows,
      6,
      () => 6,
      (_slug, env) => (env === "integration" ? 2 : 0),
    );
    expect(j).toMatchObject({ room: 24, need: 6, free: 3 });
    expect(j.held.map((h) => `${h.what}=${h.disks}`)).toEqual([
      "afk's integration=8",
      "do-copy-0be3eff-1a09 of afk (held by session:s1)=6",
      "do-copy-93c2a72-2cc6 of afk (held by session:s2)=6",
      "another cell's environments on the same pool=1",
    ]);
  });

  it("deploys two of three asks at once where room fits two, and refuses the third naming what holds the room", async () => {
    const w = world();
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const info = vi.spyOn(log, "info").mockImplementation(() => {});
    const asks = ["a", "b", "c"].map((n) => withPoolRoom("cell-1", afk, `do-copy-aaaaaaa-000${n}`, `session:${n}`, 30_000, w.start(`do-copy-aaaaaaa-000${n}`, `session:${n}`), w.reach));
    const outcomes = await Promise.allSettled(asks);
    expect(w.started).toHaveLength(2);
    const refused = outcomes.filter((o): o is PromiseRejectedResult => o.status === "rejected");
    expect(refused).toHaveLength(1);
    expect(refused[0].reason.message).toBe(
      "the environments pool in Dev Squad's cell has no room: this needs 6 disks and 5 of its 24 are free (12 a node, 2 nodes at most). Held by afk's integration 6, do-copy-aaaaaaa-000a of afk (held by session:a) 6, do-copy-aaaaaaa-000b of afk (held by session:b) 6, another cell's environments on the same pool 1. You are first in line for its room, and keep that place for 30 minutes: call again now to go on waiting from it, or park on wait_for({ room: true }) to be revived when your turn comes.",
    );
    expect(info.mock.calls.some(([m, line]) => m === "pool-room" && /session:c: afk do-copy-aaaaaaa-000c waits: /.test(String(line)))).toBe(true);
    expect(warn.mock.calls.some(([m, line]) => m === "pool-room" && /session:c: afk do-copy-aaaaaaa-000c refused after 30 s: /.test(String(line)))).toBe(true);
    warn.mockRestore();
    info.mockRestore();
  });

  it("reads integration's session reserve from its chart before judging, and counts it against the room (AFK-14206)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-reserve-"));
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    try {
      mkdirSync(path.join(dir, "chart"));
      writeFileSync(path.join(dir, "chart/values.yaml"), "cell:\n  sessionBudget: 12\n");
      declared.value = { repo: { name: "app", localPath: dir, cloned: true }, spec: { kind: "cluster", deploy: { kind: "chart", path: "chart", values: [], set: {} }, overrides: {} } };
      const w = world();
      const asked = withPoolRoom("cell-1", afk, "do-copy-eeeeeee-0001", "session:e", 0, w.start("do-copy-eeeeeee-0001", "session:e"), w.reach);
      await expect(asked).rejects.toThrow("this needs 6 disks and 5 of its 24 are free (12 a node, 2 nodes at most). Held by afk's integration 18, another cell's environments on the same pool 1.");
      expect(w.started).toEqual([]);
    } finally {
      declared.value = null;
      warn.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("admits a waiting ask once a copy has gone, and says how long it waited", async () => {
    const w = world({ most: 1, foreign: 0 });
    const info = vi.spyOn(log, "info").mockImplementation(() => {});
    w.rows.push({ product: afk, row: { name: "do-copy-bbbbbbb-0001", state: "deploying", holder: "part:replay" } });
    const sleep = w.reach.sleep;
    let naps = 0;
    w.reach.sleep = async (ms) => {
      if (++naps === 2) w.rows.splice(1, 1);
      await sleep(ms);
    };
    await expect(withPoolRoom("cell-1", afk, "do-afk-4379", "do AFK-4379", 60_000, w.start("do-afk-4379", "do"), w.reach)).resolves.toBe("do-afk-4379");
    expect(info.mock.calls.some(([m, line]) => m === "pool-room" && /do AFK-4379: afk do-afk-4379 admitted after 30 s waiting for room/.test(String(line)))).toBe(true);
    info.mockRestore();
  });

  it("deploys unchecked, and logs why, where the cell names no most, reads no limit or can't answer", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    for (const opts of [{ most: null }, { perNode: null }]) {
      const w = world({ ...opts, foreign: 0 });
      for (const n of [1, 2, 3, 4]) await withPoolRoom("cell-1", afk, `do-copy-ccccccc-000${n}`, "part:x", 0, w.start(`do-copy-ccccccc-000${n}`, "part:x"), w.reach);
      expect(w.started).toHaveLength(4);
    }
    expect(warn.mock.calls.filter(([m, line]) => m === "pool-room" && /deploys unchecked/.test(String(line)))).toHaveLength(8);
    const w = world();
    w.reach.ask = async () => {
      throw new Error("no such task: pool-room");
    };
    await withPoolRoom("cell-1", afk, "do-copy-ddddddd-0001", "part:x", 0, w.start("do-copy-ddddddd-0001", "part:x"), w.reach);
    expect(w.started).toEqual(["do-copy-ddddddd-0001"]);
    expect(String(warn.mock.calls.at(-1)?.[1])).toMatch(/couldn't say its environments pool's room: no such task: pool-room/);
    warn.mockRestore();
  });

  it("names each holder with how long it has held its room (AFK-5080)", () => {
    const now = Date.parse("2026-11-16T16:00:00Z");
    const rows: RoomRow[] = [
      { product: afk, row: { name: "do-copy-0be3eff-1a09", state: "deployed", holder: "session:s1", createdAt: "2026-11-16T15:18:00Z" } },
      { product: afk, row: { name: "do-copy-93c2a72-2cc6", state: "deployed", holder: "session:s2", createdAt: null, startedAt: "2026-11-16T13:55:00Z" } },
    ];
    const j = judgeRoom({ perNode: 12, most: 1, nodes: 1, foreign: 0, namespaces: [] }, rows, 6, () => 6, () => 0, now);
    expect(j.held.map((h) => h.what)).toEqual(["do-copy-0be3eff-1a09 of afk (held by session:s1 for 42 min)", "do-copy-93c2a72-2cc6 of afk (held by session:s2 for 2 h 5 min)"]);
  });
});

describe("the line for room in a cell (AFK-5080)", () => {
  /** A cell with room for one copy beside integration, held now by a part's copy. */
  function full() {
    const w = world({ most: 1, foreign: 0 });
    w.rows.push({ product: afk, row: { name: "do-copy-bbbbbbb-0001", state: "deploying", holder: "part:replay" } });
    const naps: (() => void)[] = [];
    w.reach.sleep = () => new Promise<void>((r) => naps.push(r));
    const nap = async () => {
      while (!naps.length) await new Promise((r) => setImmediate(r));
      naps.shift()!();
      await new Promise((r) => setTimeout(r, 20));
    };
    return { w, nap };
  }

  it("gives room that frees to the ask that waited, not to one that came after", async () => {
    const { w, nap } = full();
    const info = vi.spyOn(log, "info").mockImplementation(() => {});
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const first = withPoolRoom("cell-1", afk, "do-copy-aaaaaaa-0001", "session:a", 60_000, w.start("do-copy-aaaaaaa-0001", "session:a"), w.reach);
    while (!info.mock.calls.some(([, line]) => /session:a: .* waits: /.test(String(line)))) await new Promise((r) => setImmediate(r));
    // The part's copy goes; a fresh ask arrives before the waiting one looks again, and finds the room spoken for.
    w.rows.splice(1, 1);
    await expect(withPoolRoom("cell-1", afk, "do-copy-ccccccc-0001", "session:c", 0, w.start("do-copy-ccccccc-0001", "session:c"), w.reach)).rejects.toThrow(
      "1 ask waits ahead of this one for 6 disks. You are second in line for its room, and keep that place for 30 minutes: call again now to go on waiting from it, or park on wait_for({ room: true }) to be revived when your turn comes.",
    );
    expect(w.started).toEqual([]);
    await nap();
    await expect(first).resolves.toBe("do-copy-aaaaaaa-0001");
    expect(w.started).toEqual(["do-copy-aaaaaaa-0001"]);
    info.mockRestore();
    warn.mockRestore();
  });

  it("keeps a refused ask's place, which gives way to a call behind it until its holder calls again (AFK-10768)", async () => {
    const { w } = full();
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const ask = (who: string) => withPoolRoom("cell-1", afk, `do-copy-ddddddd-000${who}`, `session:${who}`, 0, w.start(`do-copy-ddddddd-000${who}`, `session:${who}`), w.reach);
    await expect(ask("a")).rejects.toThrow(/You are first in line/);
    // a isn't calling, so b waits behind nobody, though a asked first.
    await expect(ask("b")).rejects.toThrow(/\(12 a node, 1 nodes at most\)\. Held by [^.]*\. You are first in line/);
    // Room for one while a is away: b is let in, and a keeps its first ask.
    w.rows.splice(1, 1);
    await expect(ask("b")).resolves.toBe("do-copy-ddddddd-000b");
    expect(placeOf("cell-1", "session:a", w.reach.now())).toEqual({ need: 6, since: 0 });
    warn.mockRestore();
  });
});

describe("the room by request, where a copy holds no disk (AFK-8179)", () => {
  const GiB = 1024 ** 3;
  const MiB = 1024 ** 2;
  /** A copy's pods as afk's chart asks (`throwaway.room`), and two E4ps_v6 nodes as Dev Squad's cell read them on 18 Nov 2026. */
  const copy: RoomResources = { cpuMillis: 725, memoryBytes: 1984 * MiB, diskBytes: 4 * GiB };
  const node: RoomResources = { cpuMillis: 3860, memoryBytes: 27516272 * 1024, diskBytes: 58901232748 };
  /** Integration's slim cell's two sessions, as its chart sizes a fixture Do. */
  const sessions: RoomResources = { cpuMillis: 2 * 250, memoryBytes: 2 * 2 * GiB, diskBytes: 0 };
  const replay: RoomResources = { cpuMillis: 2500 + REPLAY_SIDECARS.cpuMillis, memoryBytes: 8 * GiB + REPLAY_SIDECARS.memoryBytes, diskBytes: 0 };

  /** Integration's pods and every disk on the pool taken; `copies` copies of afk already up; replays run here unless `replays` is false. */
  function world(copies: number, opts: { replays?: boolean; requests?: boolean; replaying?: RoomResources } = {}) {
    const rows: RoomRow[] = [{ product: afk, row: { name: "integration", state: "deployed", holder: null } }];
    const namespaces = [{ product: "afk", env: "integration", claims: 5, requests: { cpuMillis: 725, memoryBytes: 1984 * MiB, diskBytes: 1 * GiB } }];
    for (let i = 0; i < copies; i++) {
      const name = `do-copy-eeeeeee-000${i}` as const;
      rows.push({ product: afk, row: { name, state: "deployed", holder: `session:up${i}` } });
      namespaces.push({ product: "afk", env: name, claims: 0, requests: copy });
    }
    const started: string[] = [];
    const reach: RoomReach = {
      ask: async () => ({
        perNode: 12,
        most: 2,
        nodes: 2,
        foreign: 19,
        namespaces,
        ...(opts.requests === false
          ? {}
          : {
              requests: {
                node,
                others: addResources({ cpuMillis: 500, memoryBytes: 700 * MiB, diskBytes: 0 }, opts.replaying ?? NO_RESOURCES),
                replays: opts.replays ?? true,
                ...(opts.replaying ? { replaying: opts.replaying } : {}),
              },
            }),
      }),
      rows: async () => rows,
      products: async () => [afk],
      cellName: async () => "Dev Squad's cell",
      sleep: async () => {},
      now: () => 0,
      throwawayRoom: async () => copy,
      sessionsRequest: async (_p, env) => (env === "integration" ? sessions : { cpuMillis: 0, memoryBytes: 0, diskBytes: 0 }),
      replayNeed: async () => replay,
    };
    const start = (name: `do-${string}`) => async () => {
      rows.push({ product: afk, row: { name, state: "deploying", holder: "session:new" } });
      started.push(name);
      return name;
    };
    return { reach, start, started };
  }

  const reserveOf = (_slug: string, env: string) => (env === "integration" ? 2 : 0);

  it("reads the agent's requests through its table", () => {
    const r = readEnvRoom({
      perNode: 12,
      most: 2,
      nodes: 1,
      foreign: 0,
      namespaces: [{ product: "afk", env: "integration", claims: 5, requests: { cpuMillis: 725, memoryBytes: 10, diskBytes: -1 } }],
      requests: { node: { cpuMillis: 3860, memoryBytes: 1, diskBytes: 2 }, others: { cpuMillis: 500 }, replays: true },
    });
    expect(r.namespaces).toEqual([{ product: "afk", env: "integration", claims: 5, requests: { cpuMillis: 725, memoryBytes: 10, diskBytes: 0 } }]);
    expect(r.requests).toEqual({ node: { cpuMillis: 3860, memoryBytes: 1, diskBytes: 2 }, others: { cpuMillis: 500, memoryBytes: 0, diskBytes: 0 }, replays: true });
  });

  it("lets a copy in though no disk is free, since it holds none", async () => {
    const w = world(0);
    await expect(withPoolRoom("cell-1", afk, "do-copy-fffffff-0001", "session:a", 0, w.start("do-copy-fffffff-0001"), w.reach)).resolves.toBe("do-copy-fffffff-0001");
  });

  it("reserves integration's pods and its sessions, the others on its nodes, and one replay, and counts a deploying copy at its need", () => {
    const rows: RoomRow[] = [
      { product: afk, row: { name: "integration", state: "deployed", holder: null } },
      { product: afk, row: { name: "do-copy-0be3eff-1a09", state: "deploying", holder: "session:s1" } },
    ];
    const j = judgeRoom(
      {
        perNode: 12,
        most: 2,
        nodes: 2,
        foreign: 0,
        namespaces: [
          { product: "afk", env: "integration", claims: 5, requests: { cpuMillis: 725, memoryBytes: 1984 * MiB, diskBytes: GiB } },
          { product: "afk", env: "do-copy-0be3eff-1a09", claims: 0, requests: { cpuMillis: 100, memoryBytes: 0, diskBytes: 0 } },
        ],
        requests: { node, others: { cpuMillis: 500, memoryBytes: 0, diskBytes: 0 }, replays: true },
      },
      rows,
      0,
      () => 0,
      reserveOf,
      0,
      { need: copy, needOf: () => copy, sessionsOf: (_slug, env) => (env === "integration" ? sessions : { cpuMillis: 0, memoryBytes: 0, diskBytes: 0 }), replay },
    );
    expect(j.need).toBe(0);
    expect(j.requests!.held.map((h) => `${h.what}=${h.holds.cpuMillis}`)).toEqual([
      "afk's integration=1225",
      "do-copy-0be3eff-1a09 of afk (held by session:s1)=725",
      "the system's pods and journey replays on its nodes=500",
      "one journey replay held back=3060",
    ]);
    expect(j.requests!.room).toEqual({ cpuMillis: 7720, memoryBytes: 2 * 27516272 * 1024, diskBytes: 2 * (58901232748 - 15e9) });
    expect(j.requests!.free.cpuMillis).toBe(7720 - 1225 - 725 - 500 - 3060);
    expect(j.requests!.free.memoryBytes).toBe(2 * 27516272 * 1024 - (1984 * MiB + 4 * GiB) - 1984 * MiB - 8 * GiB - REPLAY_SIDECARS.memoryBytes);
  });

  it("fits four copies beside the replay held back, and keeps a fifth waiting in line, naming the CPU and what holds it", async () => {
    const w = world(4);
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const refused = withPoolRoom("cell-1", afk, "do-copy-fffffff-0005", "session:e", 0, w.start("do-copy-fffffff-0005"), w.reach);
    await expect(refused).rejects.toThrow(
      "the environments pool in Dev Squad's cell has no room: this needs 0.72 CPUs, and 0.04 CPUs of its 7.72 CPUs are free (3.86 CPUs a node, 2 nodes at most). Held by one journey replay held back 3.06 CPUs, afk's integration 1.23 CPUs, do-copy-eeeeeee-0000 of afk (held by session:up0) 0.72 CPUs, do-copy-eeeeeee-0001 of afk (held by session:up1) 0.72 CPUs, do-copy-eeeeeee-0002 of afk (held by session:up2) 0.72 CPUs, do-copy-eeeeeee-0003 of afk (held by session:up3) 0.72 CPUs, the system's pods and journey replays on its nodes 0.50 CPUs.",
    );
    await expect(refused).rejects.toThrow(/You are first in line for its room/);
    expect(w.started).toEqual([]);
    warn.mockRestore();
  });

  it("lets the fifth in where the cell runs no replays on the pool", async () => {
    const w = world(4, { replays: false });
    await expect(withPoolRoom("cell-1", afk, "do-copy-fffffff-0005", "session:e", 0, w.start("do-copy-fffffff-0005"), w.reach)).resolves.toBe("do-copy-fffffff-0005");
  });

  it("reads what replays running hold through its table (AFK-9160)", () => {
    const r = readEnvRoom({ perNode: 12, most: 2, nodes: 1, foreign: 0, namespaces: [], requests: { node, others: { cpuMillis: 3050 }, replays: true, replaying: { cpuMillis: 2550, memoryBytes: 8 * GiB } } });
    expect(r.requests?.replaying).toEqual({ cpuMillis: 2550, memoryBytes: 8 * GiB, diskBytes: 0 });
  });

  it("counts a replay running toward the room held back for one, so a fourth copy fits beside it (AFK-9160)", async () => {
    const w = world(3, { replaying: replay });
    await expect(withPoolRoom("cell-1", afk, "do-copy-fffffff-0004", "session:d", 0, w.start("do-copy-fffffff-0004"), w.reach)).resolves.toBe("do-copy-fffffff-0004");
    const j = judgeRoom(
      { ...((await w.reach.ask("cell-1")) as EnvRoomResult), perNode: 12, most: 2 },
      [],
      0,
      () => 0,
      reserveOf,
      0,
      { need: copy, needOf: () => copy, sessionsOf: () => NO_RESOURCES, replay },
    );
    expect(j.requests!.held.map((h) => h.what)).not.toContain("one journey replay held back");
    expect(j.requests!.held.find((h) => h.what === "the system's pods and journey replays on its nodes")?.holds.cpuMillis).toBe(500 + replay.cpuMillis);
  });

  it("holds back only what the replay's need exceeds a smaller one running, and says so (AFK-9160)", async () => {
    const w = world(4, { replaying: { cpuMillis: 1000, memoryBytes: 2 * GiB, diskBytes: 0 } });
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const refused = withPoolRoom("cell-1", afk, "do-copy-fffffff-0005", "session:e", 0, w.start("do-copy-fffffff-0005"), w.reach);
    await expect(refused).rejects.toThrow(/Held by one journey replay held back, less what replays running hold 2\.06 CPUs, the system's pods and journey replays on its nodes 1\.50 CPUs/);
    warn.mockRestore();
  });

  it("judges by disks alone, as before, where the cell's agent reads no requests", async () => {
    const w = world(0, { requests: false });
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    await expect(withPoolRoom("cell-1", afk, "do-copy-fffffff-0001", "session:a", 0, w.start("do-copy-fffffff-0001"), w.reach)).rejects.toThrow(/this needs 5 disks and 0 of its 24 are free/);
    warn.mockRestore();
  });
});
