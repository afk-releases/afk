import { describe, expect, it, vi } from "vitest";
import type { DeliveryChainSpec } from "../domain/delivery-chains";
import type { DeliveryTarget, DeliveryTargetSpec, HelmTargetSpec, TargetPlace, TerraformTargetSpec } from "../domain/releases";

/**
 * A chain can't skip staging (AFK-5506): where the group of its first
 * production step has a staging place, a staging step of the same kind, in
 * that group, comes earlier in the chain. A group with no staging place asks
 * nothing.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-chain-staging-"));
});

const { chainProblem, stagingProblem } = await import("./chain");

const helm = (script: string): HelmTargetSpec => ({ kind: "helm", repo: "deploy", script, context: "acme", credential: null, health: null });
const tf = (workspace: string): TerraformTargetSpec => ({ kind: "terraform", api: "stub://tfc", organization: "acme", workspace, repo: "deploy", directory: "tf", credential: "/nowhere", config: null, health: null });
const at = (installation: string, rung: TargetPlace["rung"], group = "acme"): TargetPlace => ({ installation, rung, group });
const target = (name: string, spec: DeliveryTargetSpec, place?: TargetPlace): DeliveryTarget => ({ id: name, productId: "p", name, spec: place ? { ...spec, place } : spec, createdAt: "", updatedAt: "" });
const chain = (...steps: string[]): DeliveryChainSpec => ({ artefact: "acme", steps: steps.map((s) => ({ target: s, gates: [] })) });

const LIVE = at("Acme's live", "production");
const STAGING = at("Acme's staging", "staging");

describe("a chain's staging step", () => {
  it("is asked of nothing where the group has no staging place, as on a product before its staging", () => {
    const targets = [target("hub", helm("hub.sh"), LIVE), target("rehearsal", helm("hub.sh"), at("A rehearsal", null)), target("plain", tf("plain"))];
    expect(chainProblem("hub", chain("hub"), targets, [])).toBeNull();
    expect(chainProblem("plain", chain("plain"), targets, [])).toBeNull();
    // A staging place in another group asks nothing of this one.
    expect(chainProblem("hub", chain("hub"), [...targets, target("other-stg", helm("hub.sh"), at("Other's staging", "staging", "other"))], [])).toBeNull();
  });

  it("refuses a first production step with no staging step before it, naming the step and the staging place that fits", () => {
    const targets = [target("stg-hub", helm("hub.sh"), STAGING), target("hub", helm("hub.sh"), LIVE), target("hub-infra", tf("hub"), LIVE)];
    expect(chainProblem("hub", chain("hub"), targets, [])).toBe(
      "hub is the chain's first production step, and group acme has a staging place, so a helm staging step of group acme comes before it: put stg-hub earlier in the chain",
    );
    // A staging step after production is no staging step before it.
    expect(chainProblem("hub", chain("hub", "stg-hub"), targets, [])).toMatch(/^hub is the chain's first production step/);
    // No staging target of the step's kind: it says to declare one.
    expect(chainProblem("infra", chain("hub-infra"), targets, [])).toBe(
      "hub-infra is the chain's first production step, and group acme has a staging place, so a terraform staging step of group acme comes before it: the group has no terraform target on staging yet, so declare one (set_target) first",
    );
  });

  it("refuses a staging step of another kind or another group in place of its own", () => {
    const targets = [target("stg-infra", tf("stg"), STAGING), target("other-stg", helm("hub.sh"), at("Other's staging", "staging", "other")), target("hub", helm("hub.sh"), LIVE)];
    expect(stagingProblem(chain("stg-infra", "hub"), targets)).toMatch(/a helm staging step of group acme comes before it/);
    expect(stagingProblem(chain("other-stg", "hub"), targets)).toMatch(/a helm staging step of group acme comes before it/);
  });

  it("passes a staging step of the same kind and group before the first production step, and reads only the first", () => {
    const targets = [
      target("stg-hub", helm("hub.sh"), STAGING),
      target("hub", helm("hub.sh"), LIVE),
      target("globex-cell", helm("cell.sh"), at("Another cell", "production")),
      target("released", helm("publish.sh"), at("For other installations", "released")),
    ];
    expect(chainProblem("hub", chain("stg-hub", "hub", "globex-cell", "released"), targets, [])).toBeNull();
    // A chain with no production step asks nothing.
    expect(stagingProblem(chain("stg-hub"), targets)).toBeNull();
  });
});
