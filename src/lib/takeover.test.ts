import { describe, expect, it, vi } from "vitest";

/**
 * Work in flight, taken over through one list (AFK-2013): every kind a
 * server keeps, on each kind of server, against the store, and the list's
 * own order and isolation. A Mac's leftover check containers are a stand-in,
 * so nothing shells out to Colima.
 */
// The deliveries' takeover moves aside what lies under IMAGES_ROOT/deliveries
// (AFK-4765): a root of this file's own, since the suite's other files share
// the test root and a delivery's checkout in another worker lost its
// directory mid-clone (AFK-5741).
vi.mock("./repo-path", async (actual) => ({
  ...((await actual()) as Record<string, unknown>),
  IMAGES_ROOT: (await import("node:fs")).mkdtempSync((await import("node:path")).join((await import("node:os")).tmpdir(), "afk-takeover-images-")),
}));
vi.mock("./check-place", async (actual) => ({
  ...((await actual()) as Record<string, unknown>),
  placeFor: () => ({ sweepLeftovers: async () => {} }),
}));

const db = { ...(await import("./store/bound/deliveries")), ...(await import("./store/bound/environments")), ...(await import("./store/bound/images")), ...(await import("./store/bound/landings")), ...(await import("./store/bound/products")), ...(await import("./store/bound/release-builds")), ...(await import("./store/bound/tools")) };
const { IN_FLIGHT, keptHere, takeOverInFlight } = await import("./takeover");

/** One record of every kind, each left in flight as a server that stopped leaves it. */
async function leftInFlight() {
  const p = await db.createProduct(`inflight ${Math.random().toString(36).slice(2)}`);
  await db.createProductRepo(p.id, "app");
  await db.startEnvironmentDeploy(p.id, "integration", { namespace: "ns", sha: "a".repeat(40), requestedBy: "main" });
  const call = await db.recordToolCall({ productId: p.id, tool: "migrate", step: "stg", args: {}, command: ["true"], sessionId: null, job: null, state: "running" });
  const image = await db.startImageBuild({ kind: "toolchain", productId: p.id, repoName: "app", name: "toolchain", inputs: "x", sha: "a".repeat(40), repository: `products/${p.slug}/toolchain` });
  const release = await db.startReleaseBuild({ productId: p.id, sha: "a".repeat(40), cellId: "cell-1" });
  const landing = await db.createLanding({ productId: p.id, repoName: "app", sessionId: null, ref: "AFK-2013", branch: "left", headSha: "1" });
  await db.updateLanding(landing.id, { state: "running" });
  const check = await db.startCheckRun({ productId: p.id, repoName: "app", landingId: landing.id, name: "suite", trigger: "land", sha: "1" });
  const evaluated = await db.recordEvaluation({ productId: p.id, target: "gone", version: "v1", changes: [], changeText: "", pins: {}, sessionId: null, job: null });
  await db.updateDelivery(evaluated.id, { state: "running" });
  return {
    states: async () => ({
      environment: (await db.getEnvironment(p.id, "integration"))?.state,
      call: (await db.listToolCalls(p.id)).find((c) => c.id === call.id)?.state,
      image: (await db.getImage(image.id))?.state,
      release: (await db.getReleaseBuild(release.id))?.state,
      landing: (await db.getLanding(landing.id))?.state,
      check: (await db.checkRunsOfLanding(landing.id)).find((c) => c.id === check.id)?.state,
      delivery: (await db.getDelivery(evaluated.id))?.state,
    }),
  };
}

describe("work in flight, taken over through one list (AFK-2013)", () => {
  it("names each kind once, on the servers that keep it", async () => {
    const kinds = await Promise.all(IN_FLIGHT.map(async ({ load }) => await load()));
    const on = Object.fromEntries(kinds.map((k) => [k.name, k.on]));
    expect(on).toEqual({
      "stored cards' accepts": "both",
      "edits untold to live Dos": "both",
      "declared tools' calls": "both",
      "click ops' device-code runs": "hub",
      "environments' deploys": "both",
      "cells' toolchain builds": "hub",
      "release builds": "hub",
      "soaks' load runs and restarts": "hub",
      "lander's landings": "both",
      deliveries: "both",
    });
    expect(kinds.filter((k) => keptHere(k, false)).map((k) => k.name)).not.toContain("release builds");
    // Accepts a previous lifetime held go back first, before any kind starts work that takes one (AFK-2452).
    expect(kinds[0].name).toBe("stored cards' accepts");
    // Those that start work again come last, so nothing they order is marked lost after them.
    expect(kinds.slice(-2).map((k) => k.name)).toEqual(["lander's landings", "deliveries"]);
  });

  it("on the dev server, says every kind it keeps was interrupted, and leaves a hub's toolchain and release builds alone", async () => {
    const w = await leftInFlight();
    const taken = await takeOverInFlight(IN_FLIGHT, false);
    expect(taken.map((t) => t.name)).toEqual(["stored cards' accepts", "edits untold to live Dos", "declared tools' calls", "environments' deploys", "lander's landings", "deliveries"]);
    expect(taken.every((t) => !t.error)).toBe(true);
    expect(await w.states()).toEqual({
      environment: "interrupted",
      call: "interrupted",
      image: "building",
      release: "building",
      landing: "interrupted",
      check: "interrupted",
      delivery: "interrupted",
    });
  });

  it("on a hub, says every kind a hub keeps was interrupted, its cells' toolchains and release builds among them", async () => {
    const w = await leftInFlight();
    const taken = await takeOverInFlight(IN_FLIGHT, true);
    expect(taken.map((t) => t.name)).toEqual(["stored cards' accepts", "edits untold to live Dos", "declared tools' calls", "click ops' device-code runs", "environments' deploys", "cells' toolchain builds", "release builds", "soaks' load runs and restarts", "lander's landings", "deliveries"]);
    expect(await w.states()).toEqual({
      environment: "interrupted",
      call: "interrupted",
      image: "interrupted",
      release: "interrupted",
      landing: "interrupted",
      check: "interrupted",
      delivery: "interrupted",
    });
  });

  it("takes each over in order, and one that fails to load or take over stops none of the rest", async () => {
    const ran: string[] = [];
    const kind = (name: string, on: "dev" | "hub" | "both", fail = false) => ({
      from: name,
      load: async () => ({
        name,
        on,
        takeOver: async () => {
          ran.push(name);
          if (fail) throw new Error(`${name} broke`);
          return { resumed: 1, lost: 2 };
        },
      }),
    });
    const taken = await takeOverInFlight(
      [kind("a", "both"), { from: "b", load: async () => Promise.reject(new Error("no module")) }, kind("c", "hub"), kind("d", "dev", true), kind("e", "both")],
      false,
    );
    expect(ran).toEqual(["a", "d", "e"]);
    expect(taken).toEqual([
      { name: "a", resumed: 1, lost: 2 },
      { name: "b", resumed: 0, lost: 0, error: "no module" },
      { name: "d", resumed: 0, lost: 0, error: "d broke" },
      { name: "e", resumed: 1, lost: 2 },
    ]);
  });
});
