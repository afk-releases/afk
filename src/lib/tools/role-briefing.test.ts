import { describe, expect, it } from "vitest";
import { ROLE_JOBS } from "@/lib/domain/jobs";
import { rolePreamble, roleToolNames } from "@/lib/preambles";
import { ROLE_COPY } from "@/lib/role-copy";
import { ROLE_SURFACE, everySurface } from "./whole-catalogue";

/**
 * AFK-1119: a role's briefing listed `present` for weeks after the tool was
 * retired (AFK-521). Every tool `rolePreamble` names as a role's own is
 * served on that role's surface, with its role on.
 */
describe("a standing role's briefing", () => {
  it("names only tools its role is served", async () => {
    const catalogue = await everySurface();
    for (const job of ROLE_JOBS) {
      const served = new Set(catalogue.filter((t) => t.surface === ROLE_SURFACE[job]).map((t) => t.tool.name));
      const named = roleToolNames(ROLE_COPY[job]);
      expect(named.filter((name) => !served.has(name)), `${job} is told of tools it isn't served`).toEqual([]);
    }
  });

  // AFK-1110: handed its seat's served names, the briefing cannot name another.
  it("drops a tool its seat is not served", () => {
    const role = { ...ROLE_COPY.ops_manager, extraTools: ["read_alerts", "retired_tool"] };
    const text = rolePreamble({ basePreamble: "", role, served: new Set(["answer_questions", "add_todo", "read_alerts"]) });
    expect(text).toContain("Your tools are an exploration's — `answer_questions`, `add_todo`, `read_alerts` — ");
    expect(text).not.toContain("retired_tool");
  });
});
