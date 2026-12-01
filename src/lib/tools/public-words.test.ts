/**
 * What afk tells agents a repo marked `public` is (AFK-6883, plan *afk stays
 * private* Part 3): its code reaches people outside its client, published or
 * installed by other organisations, never that it "is published".
 */
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { landTools, secretsAnswer } from "./land";
import { GITLEAKS_FOUND_EXIT } from "../public-guard";
import { repoTools } from "./repos";
import type { Channels, Seat } from "../session-channels";

describe("a public repo's words in the tool descriptions (AFK-6883)", () => {
  it("has update_repo say a public repo's code reaches people outside its client", () => {
    const t = repoTools({ productId: "p" } as Seat, {} as Channels).find((x) => x.name === "update_repo")!;
    expect(t.description).toContain("public (AFK-1050), for a repo whose code reaches people outside its client, published or installed by other organisations:");
    const field = (t.schema as Record<string, z.ZodTypeAny>).public;
    expect(field.description).toBe("Whether the repo's code reaches people outside its client, so landings on it are guarded — see above");
    expect(t.description).not.toContain("a repo that is published");
  });

  it("has scan_public say what would keep a repo's code from reaching people outside its client", () => {
    const t = landTools({ productId: "p", sessionId: "s" }).find((x) => x.name === "scan_public")!;
    expect(t.description).toMatch(/^Check one of this product's repos for what would keep its code from reaching people outside its client: /);
    expect(t.description).not.toContain("being published");
  });

  it("has scan_public say in words where gitleaks stopped at its memory limit, and nothing where it passed or found a secret (AFK-8998)", () => {
    const killed = { state: "failed" as const, output: "Killed", exitCode: 137, killed: "it was killed at its memory limit of 1g" };
    expect(secretsAnswer(killed)).toEqual({ secrets: killed, secrets_stopped: "gitleaks couldn't finish, as it was killed at its memory limit of 1g, and a retry meets the same limit" });
    expect(secretsAnswer({ state: "passed", output: "" })).not.toHaveProperty("secrets_stopped");
    expect(secretsAnswer({ state: "failed", output: "leak", exitCode: GITLEAKS_FOUND_EXIT })).not.toHaveProperty("secrets_stopped");
  });
});
