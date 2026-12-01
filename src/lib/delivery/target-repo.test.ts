import { describe, expect, it } from "vitest";
import type { KubernetesTargetSpec, TerraformJobTargetSpec } from "../domain/releases";
import { targetRepo } from "./target-repo";

describe("targetRepo (AFK-2827)", () => {
  it("reads a kubernetes target's repo from its pointer, not its images' repo", () => {
    const spec = {
      kind: "kubernetes",
      pointer: { repo: "deploy", branch: "stg" },
      sync: { by: "afk", context: "colima", namespace: "stg", credential: null },
      registry: null,
      config: null,
      migrations: null,
      health: null,
      images: { repo: "app", from: { web: "values/stg.yaml#web.tag" } },
      platform: "linux/arm64",
    } satisfies KubernetesTargetSpec;
    expect(targetRepo({ spec })).toBe("deploy");
  });

  it("reads any other target's repo from its own spec, not its source's", () => {
    const spec: TerraformJobTargetSpec = { kind: "terraform-job", repo: "infra", directory: "terraform", context: "colima", namespace: "afk-hub", credential: null, health: null, source: { repo: "app", pin: "app.commit" } };
    expect(targetRepo({ spec })).toBe("infra");
  });
});
