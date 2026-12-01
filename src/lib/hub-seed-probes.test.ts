import { describe, expect, it } from "vitest";
import { addFixtureProbes, fixtureProbeLines } from "./hub-seed-probes";
import { parseOpsSchedule } from "./ops-schedule";
import { openStore } from "./store";
import { TEST_DB } from "./store/test-store";
import { OPS_POLICY_TITLE } from "./domain/sessions";

describe("Fixture's probes on a hub's fixture board (AFK-4639)", () => {
  it("reads each line in a form the policy accepts", () => {
    const parsed = parseOpsSchedule("```ops-schedule\n" + fixtureProbeLines("integration.example.com").join("\n") + "\n```")!;
    expect(parsed.errors).toEqual([]);
    expect(parsed.schedule.probes.map((p) => p.probe?.kind ?? "get")).toEqual(["get", "http", "tcp", "grpc"]);
  });

  it("adds them once to an accepted policy, keeping it accepted, and leaves one that names a probe", async () => {
    const store = openStore(TEST_DB);
    const slug = `fixture`;
    const fixture = (await store.listProducts("active")).find((p) => p.slug === slug) ?? (await store.createProduct("Fixture"));
    expect(fixture.slug).toBe(slug);
    const before = await store.opsPolicyFor(fixture.id);
    const policy = before
      ? (await store.getDoc(before.id))!
      : await store.createDoc({ productId: fixture.id, roleJob: "ops_manager" }, OPS_POLICY_TITLE, "# Ops policy\n\n```ops-schedule\ndeliver: stg by do\n```\n");
    if (before) await store.updateDoc(policy.id, { content: "# Ops policy\n\n```ops-schedule\ndeliver: stg by do\n```\n" });
    await store.setDocAccepted(policy.id, true);

    expect(await addFixtureProbes(store, "integration.example.com")).toContain("every form");
    const doc = (await store.getDoc(policy.id))!;
    expect(doc.acceptedAt).not.toBeNull();
    const parsed = parseOpsSchedule(doc.content)!;
    expect(parsed.errors).toEqual([]);
    expect(parsed.schedule.deliveries.map((d) => d.target)).toEqual(["stg"]);
    expect(parsed.schedule.probes.map((p) => p.url)).toEqual([
      "http://afk-hub:2350/api/version",
      "HEAD http://afk-hub:2350/api/version 403",
      "tcp://afk-integration-pg:5432",
      "grpcs://integration.example.com:443",
    ]);
    expect(await addFixtureProbes(store, "integration.example.com")).toContain("already names");
    expect((await store.getDoc(policy.id))!.content).toBe(doc.content);
  });
});
