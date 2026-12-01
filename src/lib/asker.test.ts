import { describe, expect, it } from "vitest";
import { asksAsRole, roleJobsOf, sameAsker, sameRole } from "./asker";

describe("who asks as one (AFK-2784)", () => {
  it("joins a role's sessions, and a pass to the role it runs as", () => {
    expect(sameAsker({ sessionId: "a", job: "ops_manager" }, { sessionId: "b", job: "ops_manager" })).toBe(true);
    expect(sameAsker({ sessionId: "a", job: "architecture" }, { sessionId: "b", job: "tech_lead" })).toBe(true);
    expect(sameRole("ux", "ux_manager")).toBe(true);
    expect(sameRole("ops_manager", "tech_lead")).toBe(false);
  });

  it("keeps a Do, an exploration and a person to themselves", () => {
    expect(sameAsker({ sessionId: "a", job: "do" }, { sessionId: "b", job: "do" })).toBe(false);
    expect(sameAsker({ sessionId: "a", job: "explore" }, { sessionId: "b", job: "explore" })).toBe(false);
    expect(sameAsker({ sessionId: "a", job: "do" }, { sessionId: "a", job: "do" })).toBe(true);
    expect(sameAsker({ sessionId: null, job: null }, { sessionId: null, job: null })).toBe(false);
    expect(asksAsRole("do")).toBe(false);
  });

  it("names the jobs a store read keeps to: the role's and its pass's", () => {
    expect(roleJobsOf("tech_lead").sort()).toEqual(["architecture", "tech_lead"]);
    expect(roleJobsOf("architecture").sort()).toEqual(["architecture", "tech_lead"]);
    expect(roleJobsOf("ops_manager")).toEqual(["ops_manager"]);
    expect(roleJobsOf("do")).toEqual([]);
    expect(roleJobsOf(null)).toEqual([]);
  });
});
