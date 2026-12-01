import { describe, expect, it } from "vitest";
import { installationRoleDoc } from "./sessions";

/*
 * AFK-4411, AFK-12716. An installation's export keeps each role's own
 * policy and leaves its working notes and the Roadmap out; the park check
 * reads the same decider.
 */

describe("a role's document in an installation's export", () => {
  it("keeps the documents ROLE_DOCS names, whatever their case", () => {
    expect(installationRoleDoc("ops_manager", "Ops policy")).toBe(true);
    expect(installationRoleDoc("tech_lead", "quality register")).toBe(true);
  });

  it("leaves out working notes, the Roadmap and an unknown role", () => {
    expect(installationRoleDoc("ops_manager", "Ops lessons: consent")).toBe(false);
    expect(installationRoleDoc("product_manager", "Roadmap")).toBe(false);
    expect(installationRoleDoc("nobody", "Ops policy")).toBe(false);
  });
});
