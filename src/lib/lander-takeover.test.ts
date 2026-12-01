import { describe, expect, it, vi } from "vitest";

/**
 * The lander's takeover on a hub (AFK-4042), against the test store: a
 * landing in flight whose checks run in a cell is resumed, and what becomes
 * of its runs turns on whether the cell's agent said, at its hello, that it
 * adopts. The cell's agent is stood in for; the landings' reruns fail at
 * once, since the product has no repo, which is all a takeover needs.
 */

const cell = vi.hoisted(() => ({ asks: [] as { action: string; name: string }[], untaken: 0 }));
vi.stubEnv("AFK_CHECK_STOP_RETRY_MS", "10");
vi.mock("./cells/coordinator", async (actual) => ({
  ...((await actual()) as Record<string, unknown>),
  askCell: async (_cellId: string, task: { action: string; args: { name: string } }) => {
    if (task.action === "check-stop" && cell.untaken-- > 0) throw new Error("the cell's agent didn't answer within 60 s");
    cell.asks.push({ action: task.action, name: task.args.name });
    return { removed: true };
  },
  checkInCell: async (_cellId: string, args: { name: string }) => {
    cell.asks.push({ action: "check", name: args.name });
    throw new Error("no check runs in this test");
  },
}));
vi.mock("./check-place", async (actual) => {
  const real = (await actual()) as Record<string, unknown>;
  return { ...real, placeFor: () => ({ where: "cell", sweepLeftovers: async () => {} }) };
});

const until = async (ok: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 400 && !(await ok()); i++) await new Promise((r) => setTimeout(r, 10));
};

async function world(adopts: boolean) {
  const db = { ...(await import("./store/bound/cells")), ...(await import("./store/bound/clients")), ...(await import("./store/bound/landings")), ...(await import("./store/bound/products")) };
  const tag = Math.random().toString(36).slice(2, 8);
  const c = await db.addCell(`cell-${tag}`, "Test cell");
  await db.reportCell(c.id, { name: "Test cell", provider: null, cluster: null, poolType: null, sessionBudget: 1, chartVersion: null, agentVersion: null, architectures: [], environments: null, ...(adopts ? { adoptsChecks: true } : {}) });
  const client = await db.createClient(`Client ${tag}`);
  await db.updateClient(client.id, { cellId: c.id });
  const product = await db.createProduct(`p-${tag}`, { clientId: client.id });
  const landing = await db.createLanding({ productId: product.id, repoName: "gone", sessionId: null, ref: "P-1", branch: "a", headSha: "1", request: { todoRef: "P-1" } });
  await db.updateLanding(landing.id, { state: "running", step: "checking" });
  const suite = await db.startCheckRun({ productId: product.id, repoName: "gone", landingId: landing.id, name: "suite", trigger: "land", sha: "1", place: "cell" });
  const scan = await db.startCheckRun({ productId: product.id, repoName: "gone", landingId: null, name: "trivy", trigger: "schedule", sha: "1", place: "cell" });
  const pods = (id: string) => [`afk-check-${id.slice(0, 8).toLowerCase()}`, `afk-check-${id.slice(0, 8).toLowerCase()}-retry`];
  return { db, cellId: c.id, landing, suite, scan, pods, state: async (id: string) => (await db.checkRunsOfLanding(landing.id)).find((r) => r.id === id)?.state };
}

describe("the lander's takeover of a landing whose checks run in a cell (AFK-4042)", () => {
  it("takes the floor where the cell's hello didn't say it adopts: no adopt asked, every run interrupted, each pod stopped, a stop asked again until taken", async () => {
    const w = await world(false);
    expect((await w.db.getCell(w.cellId))?.adoptsChecks).toBe(false);
    cell.asks.length = 0;
    cell.untaken = 1;
    const { takeOverLandings } = await import("./lander");
    await takeOverLandings();
    expect(await w.state(w.suite.id)).toBe("interrupted");
    const stopped = () => cell.asks.filter((a) => a.action === "check-stop").map((a) => a.name);
    const want = [...w.pods(w.suite.id), ...w.pods(w.scan.id)];
    await until(() => want.every((p) => stopped().includes(p)));
    expect(stopped()).toEqual(expect.arrayContaining(want));
    // The one stop its cell didn't take was asked again, and taken.
    expect(cell.untaken).toBeLessThan(0);
    expect(cell.asks.some((a) => a.action === "check")).toBe(false);
  });

  it("leaves a resumed landing's run running for its rerun where the cell adopts, and stops the rest", async () => {
    const w = await world(true);
    expect((await w.db.getCell(w.cellId))?.adoptsChecks).toBe(true);
    cell.asks.length = 0;
    cell.untaken = 0;
    const { takeOverLandings } = await import("./lander");
    await takeOverLandings();
    // Left for the rerun to join: still running, and its pod not stopped at the takeover.
    expect(await w.state(w.suite.id)).toBe("running");
    const stopped = () => cell.asks.filter((a) => a.action === "check-stop").map((a) => a.name);
    await until(() => w.pods(w.scan.id).every((p) => stopped().includes(p)));
    expect(stopped()).toEqual(expect.arrayContaining(w.pods(w.scan.id)));
    // Its rerun fails before any check, here, so it never joins it: its pod goes, and its row ends.
    await until(async () => (await w.state(w.suite.id)) === "interrupted");
    expect(await w.state(w.suite.id)).toBe("interrupted");
    await until(() => w.pods(w.suite.id).every((p) => stopped().includes(p)));
    expect(stopped()).toEqual(expect.arrayContaining(w.pods(w.suite.id)));
  });
});
