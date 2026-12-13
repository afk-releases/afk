import { gzipSync } from "node:zlib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { evalCasesRefusal } from "../eval-cases";
import { byCommandRun } from "../eval-suite/by-command";
import { evalArgs, evalCommand, evalSetup, evalSize, EVAL_TOP_CONCURRENCY } from "./evals";

// A Do's own eval, in a pod on its cell's eval pool (AFK-4320).

describe("run_eval's pod", () => {
  it("passes the wrapper only the arguments it takes, the ceiling always", () => {
    expect(evalArgs({ case: "do-todo-*", runs: 2, concurrency: 3, max_cost_usd: 3 })).toEqual(["--case", "do-todo-*", "--runs", "2", "-j", "3", "--max-cost-usd", "3"]);
    expect(evalArgs({ max_cost_usd: 2 })).toEqual(["--max-cost-usd", "2"]);
    // The arm, only where named: unnamed, the wrapper's own with-without stands (AFK-5359).
    expect(evalArgs({ ablation: "none", max_cost_usd: 2 })).toEqual(["--ablation", "none", "--max-cost-usd", "2"]);
    expect(evalArgs({ ablation: "with-without", max_cost_usd: 2 })).toEqual(["--ablation", "with-without", "--max-cost-usd", "2"]);
    for (const bad of ["x; rm -rf /", "$(id)", "a b", "`id`"]) expect(() => evalArgs({ case: bad, max_cost_usd: 1 })).toThrow(/glob/);
  });

  it("hands the wrapper the by-command tag the eval-cases refusal names for a twin-only case, and no tag for the rest (AFK-14004)", () => {
    const refusal = evalCasesRefusal(["twin-only", "plain"], "a", ["twin-only"]);
    const call = (c: string) => {
      const m = new RegExp(`- ${c}: \`run_eval\\(\\{ branch: "a", case: "${c}", (?:tag: "([^"]+)", )?max_cost_usd`).exec(refusal);
      if (!m) throw new Error(`no call for ${c} in ${refusal}`);
      return evalArgs({ case: c, tag: m[1], max_cost_usd: 1 });
    };
    expect(call("twin-only")).toEqual(["--case", "twin-only", "--tag", "by-command", "--max-cost-usd", "1"]);
    expect(byCommandRun(call("twin-only"))).toBe(true);
    expect(byCommandRun(call("plain"))).toBe(false);
  });

  it("quotes every argument and writes its results where its report is read from, saying the pod's memory peak", () => {
    const cmd = evalCommand(["--case", "it's", "--max-cost-usd", "2"]);
    expect(cmd).toContain(`corepack pnpm exec tsx scripts/eval.ts '--case' 'it'\\''s' '--max-cost-usd' '2' '--output-dir' '.afk-eval/results'`);
    expect(cmd).toContain("/sys/fs/cgroup/memory.peak");
    expect(cmd.split("\n").at(-1)).toBe("exit $code");
    // The eval's tools before the image's own.
    expect(cmd).toContain("export PATH=/work/.afk-eval/root/usr/bin:/work/.afk-eval/cli/node_modules/.bin:$PATH");
  });

  it("installs the repo's setup first, then bubblewrap's tools without root and the CLI the Agent SDK names", () => {
    const setup = evalSetup(["corepack pnpm install --frozen-lockfile"]).split("\n");
    expect(setup[0]).toBe("set -e");
    expect(setup[1]).toBe("corepack pnpm install --frozen-lockfile");
    expect(setup.join("\n")).toContain("download bubblewrap ripgrep socat libwrap0");
    expect(setup.join("\n")).not.toMatch(/apt-get [^\n]*install|sudo/);
    expect(setup.join("\n")).toContain("claudeCodeVersion");
    expect(setup.join("\n")).toContain('"@anthropic-ai/claude-code@$v"');
  });

  // Whether that fits an eval node, every container counted, is eval-room.test.ts's (AFK-10847).
  it("sizes the pod by its concurrency, a CPU a child up to the top", () => {
    expect(evalSize(1)).toEqual({ memoryBytes: 4 * 1024 ** 3, cpuMillis: 1000 });
    expect(evalSize(3)).toEqual({ memoryBytes: 7 * 1024 ** 3, cpuMillis: 3000 });
    expect(EVAL_TOP_CONCURRENCY).toBe(3);
  });
});

// The tool's gate (AFK-4320, Verification standard 2.2): who may start an eval pod, and which cell takes one.
const world = vi.hoisted(() => ({
  session: { id: "s1", altitude: "todo", job: "do" } as Record<string, unknown> | null,
  scope: { productId: "p1", ref: "AFK-1" } as Record<string, unknown> | null,
  place: { kind: "cell", cellId: "cell1" } as Record<string, unknown>,
  evals: "kata-vm-isolation" as string | null,
  // Whether the hub holds a report from the cell (AFK-7349).
  reported: true,
  offered: [] as string[],
  minted: [] as Record<string, unknown>[],
  asked: [] as Record<string, unknown>[],
  // The session's runner link now (AFK-7673), and a run the test ends by hand.
  link: { died: false } as { died: boolean } | undefined,
  gate: null as Promise<void> | null,
  issued: [] as [string, number][],
  ended: [] as [string, number][],
  // Where the cell says the pod stands before the run ends (AFK-10847), and how long a call waits.
  rooms: [] as string[],
  hold: null as number | null,
  // The report the cell hands back, and the events written on the session (AFK-12226).
  report: { missing: "none" } as Record<string, unknown>,
  events: [] as [string, string, unknown][],
}));
vi.mock("../call-via", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../call-via")>()),
  commandHold: (ms: number) => world.hold ?? ms,
}));
vi.mock("../store/bound/cells", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/cells")>()),
  getCell: async () => ({ id: "cell1", gatewayConfig: { accountSlots: true } }),
}));
vi.mock("../store/bound/products", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/products")>()),
  getTodo: async () => null,
  getProduct: async () => ({ id: "p1", clientId: "c1", slug: "afk", name: "afk", repos: [{ name: "afk", localPath: "/nowhere" }] }),
}));
vi.mock("../store/bound/sessions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/sessions")>()),
  getSession: async () => world.session,
  sessionSpawnAccount: async () => "acct-1",
  appendSessionEvent: async (session: string, type: string, payload: unknown) => void world.events.push([session, type, payload]),
}));
vi.mock("../eval-spend", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../eval-spend")>()),
  recordEvalSpend: async () => ({ spend: {} }),
}));
vi.mock("../push-scope", () => ({ sessionPushScope: async () => world.scope }));
vi.mock("../environments/place", () => ({ placeOfClientNow: async () => world.place }));
vi.mock("../cells/sessions", () => ({ cellEvals: () => world.evals, cellRunsSessions: () => world.reported }));
vi.mock("../environments/deploy", () => ({ gitDirOf: () => "/nowhere.git", resolveSha: async () => "a".repeat(40) }));
vi.mock("node:child_process", () => ({
  execFile: (_c: string, _a: string[], _o: unknown, cb: (e: null, r: { stdout: string; stderr: string }) => void) => cb(null, { stdout: "image: node:24\nsetup:\n  - corepack pnpm install\nchecks:\n  t:\n    run: \"true\"\n", stderr: "" }),
}));
vi.mock("../cells/checks", async (actual) => ({
  ...((await actual()) as object),
  offerTree: (_cell: string, _dir: string, sha: string) => (world.offered.push(sha), "t".repeat(32)),
  withdrawTree: () => {},
}));
vi.mock("../gateway/token", async (actual) => ({
  ...((await actual()) as object),
  evalGateway: (o: Record<string, unknown>) => (world.minted.push(o), { id: o.sessionId, token: ["afkgw2", "s1", "c1", "p1", "eval", "acct-1", "1", "2", "ab"].join(".") }),
}));
vi.mock("../cells/coordinator", () => ({
  checkInCell: async (_cell: string, args: Record<string, unknown>, _ms: number, _out: unknown, onPod?: (room: string) => void) => {
    world.asked.push(args);
    for (const room of world.rooms) onPod?.(room);
    if (world.gate) await world.gate;
    return { setup: { code: 0, reason: null, output: "" }, check: { code: 0, reason: null, output: "scores" }, error: null, report: world.report };
  },
}));
vi.mock("../runner-link", () => ({ liveLink: () => world.link }));
vi.mock("../gateway/revocations", () => ({
  evalTokenIssued: (session: string, iat: number) => void world.issued.push([session, iat]),
  evalEnded: async (session: string, iat: number) => void world.ended.push([session, iat]),
}));

const { evalTools } = await import("./evals");
const runEval = (a: Record<string, unknown>) => (evalTools({ productId: "p1", sessionId: "s1" })[0].run as (x: Record<string, unknown>) => Promise<string>)(a);

describe("run_eval's gate", () => {
  beforeEach(() => {
    Object.assign(world, { session: { id: "s1", altitude: "todo", job: "do" }, scope: { productId: "p1", ref: "AFK-1" }, place: { kind: "cell", cellId: "cell1" }, evals: "kata-vm-isolation", reported: true, offered: [], minted: [], asked: [], link: { died: false }, gate: null, issued: [], ended: [], rooms: [], hold: null });
  });
  const nothingStarted = () => {
    expect(world.offered).toEqual([]);
    expect(world.minted).toEqual([]);
    expect(world.asked).toEqual([]);
  };

  it("takes a Do's run on a cell that reports an eval pool to the cell as an eval, on the session's own account", async () => {
    const r = JSON.parse(await runEval({ branch: "evals", max_cost_usd: 2, case: "do-todo-loose-end" }));
    expect(r.state).toBe("passed");
    expect(world.offered).toEqual(["a".repeat(40)]);
    expect(world.minted).toEqual([expect.objectContaining({ sessionId: "s1", clientId: "c1", productId: "p1", account: "acct-1" })]);
    expect(world.asked).toEqual([expect.objectContaining({ eval: true, name: expect.stringMatching(/^afk-eval-[a-z0-9]{12}$/), report: ".afk-eval/results/aggregate-result.json" })]);
  });

  it("refuses a session that isn't a Do, a Chat on a todo included, before anything is offered or minted", async () => {
    world.session = { id: "s1", altitude: "todo", job: "chat" };
    await expect(runEval({ branch: "evals", max_cost_usd: 2 })).rejects.toThrow(/only a Do/);
    world.session = { id: "s1", altitude: "product", job: "explore" };
    await expect(runEval({ branch: "evals", max_cost_usd: 2 })).rejects.toThrow(/only a Do/);
    world.session = { id: "s1", altitude: "todo", job: "do" };
    world.scope = null;
    await expect(runEval({ branch: "evals", max_cost_usd: 2 })).rejects.toThrow(/only a Do/);
    nothingStarted();
  });

  it("refuses a cell that names no eval pool, and a client no cell serves, before anything is offered or minted", async () => {
    world.evals = null;
    await expect(runEval({ branch: "evals", max_cost_usd: 2 })).rejects.toThrow(/names no eval pool/);
    world.evals = "kata-vm-isolation";
    world.place = { kind: "mac" };
    await expect(runEval({ branch: "evals", max_cost_usd: 2 })).rejects.toThrow(/served by no cell/);
    nothingStarted();
  });

  it("refuses a cell the hub has heard nothing from since it started as a wait, not as a missing pool (AFK-7349)", async () => {
    world.reported = false;
    world.evals = null;
    await expect(runEval({ branch: "evals", max_cost_usd: 2 })).rejects.toThrow(/heard nothing from this product's cell since it started.*try again in a minute/);
    nothingStarted();
  });
});

/*
 * AFK-7672: an eval's token is revoked under the eval's own key, at the run's
 * end, stamped at the second it was issued, so the session's next run's
 * token, issued after, is never refused by it.
 */
describe("run_eval's token", () => {
  beforeEach(() => {
    Object.assign(world, { session: { id: "s1", altitude: "todo", job: "do" }, scope: { productId: "p1", ref: "AFK-1" }, place: { kind: "cell", cellId: "cell1" }, evals: "kata-vm-isolation", reported: true, offered: [], minted: [], asked: [], link: { died: false }, gate: null, issued: [], ended: [], rooms: [], hold: null });
  });

  it("is noted live at its issue, and revoked at that same second once the run ends", async () => {
    const before = Math.floor(Date.now() / 1000);
    expect(JSON.parse(await runEval({ branch: "evals", max_cost_usd: 2 })).state).toBe("passed");
    const now = (world.minted[0] as { now: number }).now;
    expect(Math.floor(now / 1000)).toBeGreaterThanOrEqual(before);
    expect(world.issued).toEqual([["s1", Math.floor(now / 1000)]]);
    expect(world.ended).toEqual([["s1", Math.floor(now / 1000)]]);
  });
});

/*
 * AFK-7673: a run that ends while its Do is away, its call cut by a
 * preemption, is handed back to the Do's next call before a new run starts.
 * The hub still hands the result to the cut call, which reaches nobody, so
 * only a call of the session's life now counts as having read it.
 */
describe("an eval run its Do never read", () => {
  beforeEach(() => {
    Object.assign(world, { session: { id: "s1", altitude: "todo", job: "do" }, scope: { productId: "p1", ref: "AFK-1" }, place: { kind: "cell", cellId: "cell1" }, evals: "kata-vm-isolation", reported: true, offered: [], minted: [], asked: [], link: { died: false }, gate: null, issued: [], ended: [], rooms: [], hold: null });
  });

  it("comes back to the next branch call, from the Do's next life, before any new run starts", async () => {
    let end!: () => void;
    world.gate = new Promise<void>((r) => (end = r));
    const earlier = world.link!;
    const cut = runEval({ branch: "evals", max_cost_usd: 2 });
    await vi.waitFor(() => expect(world.asked).toHaveLength(1));
    // The Do is preempted mid-call: its link dies, and a revive brings a new one.
    earlier.died = true;
    world.link = { died: false };
    end();
    // The hub hands the result to the cut call, which nobody reads.
    const handed = JSON.parse(await cut);
    expect(handed.state).toBe("passed");
    world.gate = null;
    const next = JSON.parse(await runEval({ branch: "evals", max_cost_usd: 2 }));
    expect(next).toMatchObject({ state: "passed", run: expect.stringMatching(/^[a-z0-9]{12}$/), unread: expect.stringContaining("no new run started") });
    expect(world.asked).toHaveLength(1);
    // Once read, the next call starts a run of its own.
    const fresh = JSON.parse(await runEval({ branch: "evals", max_cost_usd: 2 }));
    expect(fresh.unread).toBeUndefined();
    expect(world.asked).toHaveLength(2);
  });

  it("counts as read once a call of the Do's life now has had it, so the next call starts a new run", async () => {
    expect(JSON.parse(await runEval({ branch: "evals", max_cost_usd: 2 })).state).toBe("passed");
    const again = JSON.parse(await runEval({ branch: "evals", max_cost_usd: 2 }));
    expect(again.unread).toBeUndefined();
    expect(world.asked).toHaveLength(2);
  });
});

/*
 * AFK-10847: until the eval prints, a `running` answer says where its pod
 * stands, in the words a landing's check pod gives (`podNote`), and its tail
 * carries the same line.
 */
describe("a run whose pod waits", () => {
  beforeEach(() => {
    Object.assign(world, { session: { id: "s1", altitude: "todo", job: "do" }, scope: { productId: "p1", ref: "AFK-1" }, place: { kind: "cell", cellId: "cell1" }, evals: "kata-vm-isolation", reported: true, offered: [], minted: [], asked: [], link: { died: false }, gate: null, issued: [], ended: [], rooms: [], hold: 50 });
  });

  it("says it waits for room no node of the pool can make, and since when, in its answer and its tail", async () => {
    let end!: () => void;
    world.gate = new Promise<void>((r) => (end = r));
    world.rooms = ["node", "room"];
    const before = Date.now();
    const r = JSON.parse(await runEval({ branch: "evals", max_cost_usd: 2, concurrency: 3 }));
    expect(r.state).toBe("running");
    expect(r.pod).toMatch(/^\[afk\] the pod waits for room no node of the cell's pool can make \(since (\S+)\)$/);
    expect(Date.parse(/since (\S+)\)/.exec(r.pod)![1])).toBeGreaterThanOrEqual(before - 1000);
    expect(r.tail).toBe(r.pod);
    // A later call still says it, from the same moment, while the room word holds.
    const again = JSON.parse(await runEval({ run: r.run }));
    expect(again.pod).toBe(r.pod);
    end();
    expect(JSON.parse(await runEval({ run: r.run })).state).toBe("passed");
  });

  it("says nothing of its pod once the run ends", async () => {
    world.rooms = ["node", "placed"];
    const r = JSON.parse(await runEval({ branch: "evals", max_cost_usd: 2 }));
    expect(r.state).toBe("passed");
    expect(r.pod).toBeUndefined();
    expect(r.tail).toBe("scores");
  });

  it("refuses a concurrency past the top before anything is offered or minted, naming the top", async () => {
    await expect(runEval({ branch: "evals", max_cost_usd: 2, concurrency: 4 })).rejects.toThrow(
      "concurrency 4 is more than an eval node's room holds, so its pod would wait for room no node can make and never start: 3 is the most, so call again with concurrency 3 or fewer",
    );
    expect(world.offered).toEqual([]);
    expect(world.minted).toEqual([]);
    expect(world.asked).toEqual([]);
    expect(JSON.parse(await runEval({ branch: "evals", max_cost_usd: 2, concurrency: EVAL_TOP_CONCURRENCY })).state).toBe("passed");
  });
});

/*
 * AFK-12226: a run that ends with a report is recorded on its session, with
 * the commit it ran and each case the report holds at the digest
 * `scripts/eval.ts` wrote, for the eval-cases gate before a Verify round.
 */
describe("an ended run's record", () => {
  beforeEach(() => {
    Object.assign(world, { session: { id: "s1", altitude: "todo", job: "do" }, scope: { productId: "p1", ref: "AFK-1" }, place: { kind: "cell", cellId: "cell1" }, evals: "kata-vm-isolation", reported: true, offered: [], minted: [], asked: [], link: { died: false }, gate: null, issued: [], ended: [], rooms: [], hold: null, report: { missing: "none" }, events: [] });
  });
  const handed = (report: unknown) => ({ gzip: gzipSync(Buffer.from(JSON.stringify(report))).toString("base64") });

  it("records the commit and each case at its digest, a case the report holds with none as null", async () => {
    world.report = handed({ costUsd: 1, startedAt: new Date().toISOString(), cases: [{ name: "ops-files" }, { name: "do-lands" }], afkCaseDigests: { "ops-files": "d-ops" } });
    const r = JSON.parse(await runEval({ branch: "evals", max_cost_usd: 2, case: "ops-files" }));
    expect(world.events).toEqual([["s1", "eval_ended", { run: expect.stringMatching(/^[a-z0-9]{12}$/), repo: "afk", commit: "a".repeat(40), state: "passed", cases: { "ops-files": "d-ops", "do-lands": null } }]]);
    expect(r.state).toBe("passed");
  });

  it("records nothing for a run with no report, or a report that holds no case", async () => {
    expect(JSON.parse(await runEval({ branch: "evals", max_cost_usd: 2 })).state).toBe("passed");
    world.report = handed({ costUsd: 0, startedAt: new Date().toISOString(), cases: [] });
    expect(JSON.parse(await runEval({ branch: "evals", max_cost_usd: 2 })).state).toBe("passed");
    expect(world.events).toEqual([]);
  });
});
