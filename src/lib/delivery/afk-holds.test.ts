import { describe, expect, it } from "vitest";
import type { DeliveryChain } from "../domain/delivery-chains";
import type { Product } from "../domain/products";
import type { DeliveryTarget, ReleaseHold } from "../domain/releases";
import type { OpsSchedule } from "../ops-schedule-types";
import { afkHeld, fenceRenderStale, fenceWaitsForHub, fenceWaitsForStaging, promotionHeld, targetHoldOn, unsoakedStep, type AfkHoldWorld } from "./afk-holds";

const product = { id: "p1", slug: "afk", name: "afk", repos: [] } as unknown as Product;
const helm = (name: string, script: string, rung: "staging" | "production", images = false): DeliveryTarget =>
  ({
    name,
    spec: { kind: "helm", repo: "deploy", script, context: "c", credential: null, health: null, place: { installation: "x", rung, group: "afk" }, ...(images ? { images: { repo: "afk", from: { hub: "hub/release.json#commit" } } } : {}) },
  }) as unknown as DeliveryTarget;
const TARGETS = [
  helm("stg-hub", "deploy/hub/install.sh stg-hub", "staging", true),
  helm("hub", "deploy/hub/install.sh hub", "production", true),
  helm("stg-cell-fence", "deploy/cell/install.sh stg", "staging"),
  helm("devsquad-cell-fence", "deploy/cell/install.sh devsquad", "production"),
];
const chain = (name: string, steps: [string, DeliveryChain["spec"]["steps"][number]["gates"]][]): DeliveryChain =>
  ({ name, spec: { artefact: name, steps: steps.map(([target, gates]) => ({ target, gates })) } }) as unknown as DeliveryChain;
const CHAINS = [chain("hub", [["stg-hub", []], ["hub", [{ gate: "soak" }]]]), chain("cell-fences", [["stg-cell-fence", []], ["devsquad-cell-fence", []]])];
const hold = (o: Partial<ReleaseHold> = {}): ReleaseHold => ({ until: { kind: "closes", ref: "AFK-1" }, why: "afk-pg's claims grow first.", setAt: "2026-11-23T15:00:00.000Z", setBy: "s1", targets: ["hub"], ...o });

/** A deploy repo whose release.json moves at c2; stg-hub runs `stgRuns`. */
function world(o: { stgRuns?: string | null; hold?: ReleaseHold | null; chains?: DeliveryChain[] } = {}): AfkHoldWorld {
  const release: Record<string, string> = { c1: '{"commit":"aaa"}', c2: '{"commit":"bbb"}', c3: '{"commit":"bbb"}' };
  const order = ["c1", "c2", "c3"];
  return {
    targetHold: async () => (o.hold ? { hold: o.hold, lifted: null } : null),
    chains: async () => o.chains ?? CHAINS,
    targets: async () => TARGETS,
    releaseTarget: () => "hub",
    runs: async (_p, target) => (target === "stg-hub" ? (o.stgRuns === undefined ? "c1" : o.stgRuns) : "c1"),
    fileAt: async (_p, _repo, sha) => release[sha] ?? null,
    ancestor: async (_p, _repo, a, b) => order.indexOf(a) <= order.indexOf(b),
    deliveredAt: async () => null,
    delivering: async () => false,
    deliveredWhen: async () => null,
    executedBefore: async () => null,
  };
}
const fence = (name: string) => TARGETS.find((t) => t.name === name)!;

describe("what keeps afk off a step its gates would let go (AFK-9442)", () => {
  it("reads the role's target hold on the targets it names, while it stands", () => {
    expect(targetHoldOn({ hold: hold(), lifted: null }, "hub")).toBe("the ops manager holds hub until AFK-1 closes: afk-pg's claims grow first.");
    expect(targetHoldOn({ hold: hold(), lifted: null }, "hub-bundle")).toBeNull();
    expect(targetHoldOn({ hold: hold(), lifted: { as: "closed", at: "2026-11-23T16:00:00.000Z" }, landedOnAfk: [] }, "hub")).toBeNull();
    expect(targetHoldOn({ hold: hold({ targets: undefined }), lifted: null }, "hub")).toBeNull();
  });

  it("holds staging's fence at a commit moving staging's hub release until stg-hub has delivered it", async () => {
    expect(await fenceWaitsForHub(product, fence("stg-cell-fence"), "c2", world())).toBe(
      "c2 moves the release stg-hub runs (hub/release.json#commit), so stg-cell-fence goes at it only once stg-hub has delivered it: a fence renders the chart of the hub it follows",
    );
    // Delivered at that commit, or one past it, the fence goes.
    expect(await fenceWaitsForHub(product, fence("stg-cell-fence"), "c2", world({ stgRuns: "c3" }))).toBeNull();
    // A commit that leaves the release alone needs no wait.
    expect(await fenceWaitsForHub(product, fence("stg-cell-fence"), "c1", world({ stgRuns: "c1" }))).toBeNull();
  });

  it("holds a production fence on the production hub, and never a target that isn't a fence", async () => {
    expect(await fenceWaitsForHub(product, fence("devsquad-cell-fence"), "c2", world())).toMatch(/^c2 moves the release hub runs/);
    expect(await fenceWaitsForHub(product, fence("hub"), "c2", world())).toBeNull();
  });

  it("keeps afk off a step whose step before has a soak: line of its own once the step names no soak", () => {
    const schedule = { soaks: [{ target: "stg-hub" }] } as unknown as OpsSchedule;
    expect(unsoakedStep(CHAINS, schedule, "hub")).toBeNull();
    const unsoaked = [chain("hub", [["stg-hub", []], ["hub", [{ gate: "range" }]]])];
    expect(unsoakedStep(unsoaked, schedule, "hub")).toBe("the Ops policy gives stg-hub a soak: line of its own and hub's hub step names no soak gate, so afk promotes hub only once the step names it again");
    expect(unsoakedStep(unsoaked, { soaks: [] } as unknown as OpsSchedule, "hub")).toBeNull();
    expect(unsoakedStep(unsoaked, schedule, "stg-hub")).toBeNull();
  });

  it("reads every hold for afk, and only the hold and the fence's wait for every asker's Promote", async () => {
    const schedule = { soaks: [{ target: "stg-hub" }] } as unknown as OpsSchedule;
    const unsoaked = [chain("hub", [["stg-hub", []], ["hub", []]]), CHAINS[1]];
    expect(await afkHeld(product, "hub", "c1", schedule, world({ chains: unsoaked }))).toMatch(/names no soak gate/);
    expect(await promotionHeld(product, fence("hub"), "c1", world({ chains: unsoaked }))).toBeNull();
    expect(await promotionHeld(product, fence("hub"), "c1", world({ hold: hold() }))).toMatch(/^the ops manager holds hub/);
    expect(await afkHeld(product, "hub", "c1", schedule, world())).toBeNull();
  });

  describe("a production fence waits for staging's render of the chart its hub names (AFK-11285)", () => {
    // afk-deploy as the c49d46f case had it: d1 names afk-cell 0.3.377 on both hubs; d2, a prepare, names 0.3.382.
    const values: Record<string, string> = { d1: "cells:\n  chart:\n    version: 0.3.377\n", d2: "cells:\n  chart:\n    version: 0.3.382\n" };
    const out = (chart: string) => `deploy/cell/install.sh stg from afk at aaa, which afk.commit names\nthe fence and the cell at afk-cell ${chart}, which the hub names (sha256:abc)\n`;
    const c49 = "c49d46fc717faa339b2b15135f479834de4dd822";
    function chartWorld(o: { stgRuns: string; hubRuns: string; rendered?: string | null; delivering?: string; hubEnv?: string }): AfkHoldWorld {
      return {
        ...world(),
        runs: async (_p, target) => (target === "stg-hub" ? o.stgRuns : target === "hub" ? o.hubRuns : null),
        // Staging's hub keeps its values beside its hub.env, as afk-deploy's stg-hub/ does; a hub.env may name another file.
        // Where a hub.env names another values file, the default one is a decoy naming a chart nobody runs.
        fileAt: async (_p, _repo, sha, file) => {
          const files: Record<string, string | null> = { "hub/hub.env": o.hubEnv ?? null, "stg-hub/hub.env": o.hubEnv ?? null, "stg-hub/values.yaml": values[sha] ?? null, "hub/hub-values.yaml": values[sha] ?? null };
          files["hub/values.yaml"] = o.hubEnv ? "cells:\n  chart:\n    version: 9.9.9\n" : (values[sha] ?? null);
          return files[file] ?? null;
        },
        deliveredAt: async (_p, target, version) => (target === "stg-cell-fence" && version === c49 && o.rendered !== undefined ? { version, output: o.rendered === null ? "the fence applied" : out(o.rendered) } : null),
        delivering: async (_p, target) => target === o.delivering,
      };
    }

    it("holds Dev Squad's step at c49d46f once the press moves the hub to a chart staging never rendered it under", async () => {
      // Before the press: both hubs name 0.3.377, and staging rendered c49d46f under it, so the step may go.
      expect(await fenceWaitsForStaging(product, fence("devsquad-cell-fence"), c49, chartWorld({ stgRuns: "d1", hubRuns: "d1", rendered: "0.3.377" }))).toBeNull();
      // After it: the hub names 0.3.382, and the production step waits, by every asker's Promote and afk's own.
      const after = chartWorld({ stgRuns: "d2", hubRuns: "d2", rendered: "0.3.377" });
      const why = "stg-cell-fence rendered c49d46f under afk-cell 0.3.377, and hub names afk-cell 0.3.382, so devsquad-cell-fence goes only at a version stg-cell-fence has delivered under afk-cell 0.3.382";
      expect(await fenceWaitsForStaging(product, fence("devsquad-cell-fence"), c49, after)).toBe(why);
      expect(await promotionHeld(product, fence("devsquad-cell-fence"), c49, after)).toBe(why);
      expect(await afkHeld(product, "devsquad-cell-fence", c49, null, after)).toBe(why);
      // Staging delivered it again under the new chart: the step goes.
      expect(await fenceWaitsForStaging(product, fence("devsquad-cell-fence"), c49, chartWorld({ stgRuns: "d2", hubRuns: "d2", rendered: "0.3.382" }))).toBeNull();
    });

    it("holds while staging's output names no chart, and while a delivery to the production hub runs", async () => {
      expect(await fenceWaitsForStaging(product, fence("devsquad-cell-fence"), c49, chartWorld({ stgRuns: "d1", hubRuns: "d1", rendered: null }))).toMatch(/^stg-cell-fence rendered c49d46f under a chart its output doesn't name, and hub names afk-cell 0\.3\.377/);
      expect(await fenceWaitsForStaging(product, fence("devsquad-cell-fence"), c49, chartWorld({ stgRuns: "d1", hubRuns: "d1", rendered: "0.3.377", delivering: "hub" }))).toBe(
        "a delivery to hub runs, which moves the afk-cell chart a fence renders, so devsquad-cell-fence goes at c49d46f once it has ended",
      );
    });

    it("reads staging's round that went and installed nothing as the chart its hub named when it ended, or the render before it (AFK-14209)", async () => {
      const installed = `nothing changes, so nothing is installed\ndeploy/cell/install.sh stg at c49d46f: nothing left to change\n✓ stg-cell-fence runs c49d46f`;
      const round = (hubEnded: string, o: { changes?: [] } = {}): AfkHoldWorld => ({
        ...chartWorld({ stgRuns: "d2", hubRuns: "d2" }),
        deliveredAt: async (_p, _target, version) => ({ version, output: o.changes ? "✓ stg-cell-fence runs c49d46f" : installed, finishedAt: "2026-12-15T20:23:44.000Z", ...o }),
        deliveredWhen: async () => hubEnded,
        executedBefore: async () => ({ output: out("0.3.377") }),
      });
      // Ended after the hubs moved to 0.3.382: it read the fence under that chart and found nothing to change, so the production step goes.
      expect(await fenceWaitsForStaging(product, fence("devsquad-cell-fence"), c49, round("2026-12-15T20:00:00.000Z"))).toBeNull();
      expect(await fenceRenderStale(product, fence("stg-cell-fence"), { version: c49, output: installed, finishedAt: "2026-12-15T20:23:44.000Z" }, round("2026-12-15T20:00:00.000Z"))).toBeNull();
      // Its empty change set says so where its output kept only its tail.
      expect(await fenceWaitsForStaging(product, fence("devsquad-cell-fence"), c49, round("2026-12-15T20:00:00.000Z", { changes: [] }))).toBeNull();
      // Ended before they moved: it stands on the render before it, 0.3.377, and the step waits.
      expect(await fenceWaitsForStaging(product, fence("devsquad-cell-fence"), c49, round("2026-12-15T21:00:00.000Z"))).toMatch(/^stg-cell-fence rendered c49d46f under afk-cell 0\.3\.377, and hub names afk-cell 0\.3\.382/);
    });

    it("reads the values file a hub's hub.env names, and never holds staging's own fence or a target that isn't a fence", async () => {
      const named = chartWorld({ stgRuns: "d1", hubRuns: "d1", rendered: "0.3.377", hubEnv: 'AFK_HUB_VALUES="hub-values.yaml"\n' });
      expect(await fenceWaitsForStaging(product, fence("devsquad-cell-fence"), c49, named)).toBeNull();
      const both = chartWorld({ stgRuns: "d2", hubRuns: "d2", rendered: "0.3.377" });
      expect(await fenceWaitsForStaging(product, fence("stg-cell-fence"), c49, both)).toBeNull();
      expect(await fenceWaitsForStaging(product, fence("hub"), c49, both)).toBeNull();
    });

    it("reads staging's candidate stale once its own hub names another chart, and not while that hub's delivery runs", async () => {
      const candidate = { version: c49, output: out("0.3.377") };
      expect(await fenceRenderStale(product, fence("stg-cell-fence"), candidate, chartWorld({ stgRuns: "d1", hubRuns: "d1" }))).toBeNull();
      expect(await fenceRenderStale(product, fence("stg-cell-fence"), candidate, chartWorld({ stgRuns: "d2", hubRuns: "d1" }))).toBe("stg-cell-fence's candidate c49d46f rendered afk-cell 0.3.377, and stg-hub names afk-cell 0.3.382 now");
      expect(await fenceRenderStale(product, fence("stg-cell-fence"), candidate, chartWorld({ stgRuns: "d2", hubRuns: "d1", delivering: "stg-hub" }))).toBeNull();
      expect(await fenceRenderStale(product, fence("stg-cell-fence"), { version: c49, output: "the fence applied" }, chartWorld({ stgRuns: "d1", hubRuns: "d1" }))).toMatch(/rendered a chart its output doesn't name/);
      expect(await fenceRenderStale(product, fence("devsquad-cell-fence"), candidate, chartWorld({ stgRuns: "d2", hubRuns: "d2" }))).toBeNull();
    });
  });
});
