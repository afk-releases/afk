import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Agent, BuildKitTurns, readConfig, turnWaitOf, type BuildTurn, type Kube } from "./agent.mts";

// A cell's BuildKit runs one build at a time, and the rest wait in line
// (AFK-4217): two afk builds in one BuildKit run it out of memory, and an
// OOM fails every build in it.

const mine: BuildTurn = { clientId: "c1", product: "fixture", sha: "4c67b6f0a1b2c3d4", kind: "do-copy-4c67b6f-96da's images" };
const next = (n: number) => new Promise((r) => setTimeout(r, n));

describe("a BuildKit's line of builds", () => {
  it("lets one build at a time take a BuildKit's turn, the next once the first releases it", async () => {
    let now = Date.parse("2026-11-01T14:28:00Z");
    const turns = new BuildKitTurns(30 * 60_000, () => now);
    const first = await turns.take("bk", mine);
    expect(first.waitedMs).toBe(0);
    const told: string[] = [];
    let second: { release: () => void; waitedMs: number } | null = null;
    const asked = turns.take("bk", { ...mine, sha: "2a51e30aaaaaaaaa", kind: "do-afk-2736's images" }, (l) => told.push(l)).then((t) => (second = t));
    await next(5);
    expect(second).toBeNull();
    expect(told).toEqual(["waiting for bk behind do-copy-4c67b6f-96da's images of fixture at 4c67b6f since 14:28 UTC, 1 ahead"]);
    now += 12 * 60_000;
    first.release();
    await asked;
    expect(second!.waitedMs).toBe(12 * 60_000);
    second!.release();
    expect(turns.lines.size).toBe(0);
  });

  it("never holds a build behind one on another BuildKit", async () => {
    const turns = new BuildKitTurns();
    await turns.take("buildkit", mine);
    expect((await turns.take("buildkit-fenced-c1", mine)).waitedMs).toBe(0);
  });

  it("names the build ahead only where it is the asker's own product, and tells each one waiting where it stands as the line moves", async () => {
    const turns = new BuildKitTurns();
    const first = await turns.take("bk", { clientId: "c2", product: "globex", sha: "abcdef0123", kind: "a release's images" });
    const told: Record<string, string[]> = { a: [], b: [] };
    const a = turns.take("bk", mine, (l) => told.a.push(l));
    const b = turns.take("bk", { ...mine, product: "acme" }, (l) => told.b.push(l));
    await next(5);
    expect(told.a).toEqual([expect.stringMatching(/^waiting for bk behind another build since \d\d:\d\d UTC, 1 ahead$/)]);
    expect(told.b).toEqual([expect.stringMatching(/behind another build since .*, 2 ahead$/)]);
    expect(told.a.concat(told.b).join("\n")).not.toMatch(/globex|abcdef0/);
    first.release();
    const got = await a;
    expect(told.b.at(-1)).toMatch(/^waiting for bk behind another build since .*, 1 ahead$/);
    got.release();
    (await b).release();
  });

  it("fails a build that waits past its cap, saying what it waited behind, and leaves the line as it was", async () => {
    const turns = new BuildKitTurns(20);
    const first = await turns.take("bk", mine);
    await expect(turns.take("bk", { ...mine, sha: "2a51e30aaaa" }, () => {}, "the fenced BuildKit")).rejects.toThrow(
      /^gave up waiting for the fenced BuildKit behind do-copy-4c67b6f-96da's images of fixture at 4c67b6f since .*: no turn in 0 minutes, so it built nothing$/,
    );
    expect(turns.lines.get("bk")?.length).toBe(1);
    first.release();
    expect(turns.lines.size).toBe(0);
  });

  describe("an environment's build, which keeps its place while the line moves (AFK-7862)", () => {
    const MIN = 60_000;
    beforeEach(() => void vi.useFakeTimers({ now: Date.parse("2026-11-17T10:00:00Z") }));
    afterEach(() => void vi.useRealTimers());

    it("gets its turn and builds behind a line that moves for longer than every other build's 30-minute wait", async () => {
      const turns = new BuildKitTurns(30 * MIN);
      const first = await turns.take("bk", mine);
      const second = turns.take("bk", { ...mine, sha: "2a51e30aaaa" });
      const told: string[] = [];
      let got: { release: () => void; waitedMs: number } | null = null;
      const asked = turns.take("bk", { ...mine, sha: "3b62f41bbbb", kind: "do-copy-3b62f41-1a2b's images" }, (l) => told.push(l), "the fenced BuildKit", 90 * MIN).then((t) => (got = t));
      expect(told).toEqual(["waiting for the fenced BuildKit behind do-copy-4c67b6f-96da's images of fixture at 4c67b6f since 10:00 UTC, 2 ahead, keeping its place while the line moves"]);
      // Each build ahead holds it 25 minutes: 50 in all, past 30, and never 30 without a move.
      await vi.advanceTimersByTimeAsync(25 * MIN);
      first.release();
      const head = await second;
      expect(told.at(-1)).toBe("waiting for the fenced BuildKit behind do-copy-4c67b6f-96da's images of fixture at 2a51e30 since 10:00 UTC, 1 ahead, keeping its place while the line moves");
      await vi.advanceTimersByTimeAsync(25 * MIN);
      expect(got).toBeNull();
      head.release();
      await asked;
      expect(got!.waitedMs).toBe(50 * MIN);
      got!.release();
      expect(turns.lines.size).toBe(0);
    });

    it("gives up with every build's words once nothing ahead has moved for 30 minutes", async () => {
      const turns = new BuildKitTurns(30 * MIN);
      const first = await turns.take("bk", mine);
      const failed = turns.take("bk", { ...mine, sha: "2a51e30aaaa" }, () => {}, "the fenced BuildKit", 90 * MIN).then(() => null, (e: Error) => e.message);
      await vi.advanceTimersByTimeAsync(30 * MIN);
      expect(await failed).toBe("gave up waiting for the fenced BuildKit behind do-copy-4c67b6f-96da's images of fixture at 4c67b6f since 10:00 UTC, 1 ahead: no turn in 30 minutes, so it built nothing");
      expect(turns.lines.get("bk")?.length).toBe(1);
      first.release();
      expect(turns.lines.size).toBe(0);
    });

    it("gives up at its hub's cap, naming it, however the line moves", async () => {
      const turns = new BuildKitTurns(30 * MIN);
      const ahead = [await turns.take("bk", mine)];
      const waiting = [1, 2, 3, 4].map(() => turns.take("bk", mine, () => {}, "bk", 200 * MIN));
      const failed = turns.take("bk", { ...mine, sha: "5d84a63dddd" }, () => {}, "the fenced BuildKit", 90 * MIN).then(() => null, (e: Error) => e.message);
      // The line moves every 25 minutes, yet the five builds ahead hold it past 90: two are still ahead at 90.
      for (const w of waiting) {
        await vi.advanceTimersByTimeAsync(25 * MIN);
        ahead.shift()!.release();
        ahead.push(await w);
      }
      expect(await failed).toBe("gave up waiting for the fenced BuildKit behind do-copy-4c67b6f-96da's images of fixture at 4c67b6f since 10:00 UTC, 2 ahead: no turn in 90 minutes, the most its hub waits for it, so it built nothing");
      ahead.shift()!.release();
      expect(turns.lines.size).toBe(0);
    });
  });

  it("takes the hub's wait for an environment's build only where it is longer than every build's and within a day (AFK-7862)", () => {
    expect(turnWaitOf({ turnWait: 90 * 60_000 })).toBe(90 * 60_000);
    expect(turnWaitOf({})).toBeUndefined();
    expect(turnWaitOf({ turnWait: 30 * 60_000 })).toBeUndefined();
    expect(turnWaitOf({ turnWait: 25 * 3_600_000 })).toBeUndefined();
    expect(turnWaitOf({ turnWait: 1.5 * 3_600_000 + 0.5 })).toBeUndefined();
    expect(turnWaitOf({ turnWait: "5400000" as never })).toBeUndefined();
  });

  it("lets the next build through when the one holding the turn ends, and a second release changes nothing", async () => {
    const turns = new BuildKitTurns();
    const first = await turns.take("bk", mine);
    const second = turns.take("bk", mine);
    const third = turns.take("bk", mine);
    first.release();
    first.release();
    (await second).release();
    (await third).release();
    expect(turns.lines.size).toBe(0);
  });
});

describe("the cell agent's builds (AFK-4217)", () => {
  const cfg = readConfig({
    CELL_NAME: "fixture",
    CELL_NAMESPACE: "afk-cell-fixture",
    HUB_MACHINES: "https://machines.example.test",
    HUB_JOIN: "https://join.example.test",
    CELL_ZOT_HOST: "zot.fixture.example.test",
    CELL_CLIENT_ROLE: "afk-cell-fixture-client",
  });
  const client = { id: "c1", slug: "c1", name: "C1" };
  const sha = (c: string) => c.repeat(40);
  const ref = (c: string) => `zot.fixture.example.test/products/fixture/env-hub:${sha(c)}`;

  it("builds two environments asked of one BuildKit at once one after the other: the second waits, tells the hub so as its task's progress, then builds", async () => {
    const agent = new Agent(cfg, {} as Kube);
    agent.served.set(client.id, client as never);
    agent.unpackTree = async () => {};
    agent.inBuildKit = (async (_w: unknown, _p: unknown, fn: () => Promise<unknown>) => fn()) as never;
    const progress: { taskId: string; output: string }[] = [];
    agent.call = (async (_o: string, route: string, body: any) => void (route === "/api/cells/agent/progress" && progress.push(body))) as never;
    const running: string[] = [];
    const seen: number[] = [];
    const ends: Record<string, () => void> = {};
    agent.buildctl = (async (_dir: string, _image: unknown, r: string) => {
      running.push(r);
      seen.push(running.length);
      await new Promise<void>((resolve) => (ends[r] = resolve));
      running.splice(running.indexOf(r), 1);
      return { digest: `sha256:${"a".repeat(64)}`, output: `built ${r}` };
    }) as never;
    const image = { name: "hub", dockerfile: "images/hub/Dockerfile", context: ".", target: null, args: {} };
    const ask = (env: string, c: string, taskId: string) => agent.envBuild({ clientId: client.id, product: "fixture", env, sha: sha(c), tree: "t".repeat(20), images: [image] } as never, taskId);
    const copy = ask("do-copy-aaaaaaa-96da", "a", "task-copy");
    await next(5);
    const own = ask("do-afk-2736", "b", "task-own");
    await next(5);
    // The second waits: one build in the BuildKit, and the hub told why.
    expect(running).toEqual([ref("a")]);
    expect(progress).toEqual([{ taskId: "task-own", output: expect.stringMatching(/^waiting for the cell's BuildKit behind do-copy-aaaaaaa-96da's images of fixture at aaaaaaa since \d\d:\d\d UTC, 1 ahead$/) }]);
    ends[ref("a")]();
    expect((await copy).output).not.toMatch(/waiting/);
    await next(5);
    expect(running).toEqual([ref("b")]);
    expect(progress.at(-1)).toEqual({ taskId: "task-own", output: expect.stringMatching(/^the cell's BuildKit's turn came after waiting \d+ s$/) });
    ends[ref("b")]();
    expect((await own).output).toMatch(/▶ waiting for the cell's BuildKit behind/);
    expect(seen).toEqual([1, 1]);
  });

  it("lets the next build through when the one ahead fails", async () => {
    const agent = new Agent(cfg, {} as Kube);
    agent.served.set(client.id, client as never);
    agent.unpackTree = async () => {};
    agent.inBuildKit = (async (_w: unknown, _p: unknown, fn: () => Promise<unknown>) => fn()) as never;
    agent.call = (async () => {}) as never;
    let n = 0;
    agent.buildctl = (async () => {
      if (n++ === 0) {
        await next(10);
        throw new Error("BuildKit was OOMKilled");
      }
      return { digest: `sha256:${"b".repeat(64)}`, output: "built" };
    }) as never;
    const image = { name: "hub", dockerfile: "images/hub/Dockerfile", context: ".", target: null, args: {} };
    const ask = (c: string) => agent.envBuild({ clientId: client.id, product: "fixture", env: "do-afk-1", sha: sha(c), tree: "t".repeat(20), images: [image] } as never, `task-${c}`);
    const [a, b] = await Promise.allSettled([ask("a"), ask("b")]);
    expect(a.status).toBe("rejected");
    expect(b.status).toBe("fulfilled");
  });
});
