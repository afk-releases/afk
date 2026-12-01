// AFK-12463: the words a value and its source read in, which the Models card
// and a job_dial click op's pane share.

import { describe, expect, it } from "vitest";
import { dialRow, dialSourceTail, JOB_WHO } from "./model-dial-words";

const ALL = { level: "all", name: "All clients", base: false } as const;
const ROLE = { level: "role", name: "a role's own", base: false } as const;
const OWN_BASE = { level: "product", name: "Shop", base: true } as const;

describe("a dial's value and its source", () => {
  it("reads with a dot in a row, and in a sentence with a role's default taking its comma", () => {
    expect(dialRow("Max", ALL, "product")).toBe("Max · from All clients");
    expect(dialRow("Fable", ROLE, "product")).toBe("Fable · a role's default");
    expect(dialRow("High", null, "product")).toBe("High");
    expect(`Max${dialSourceTail(ALL, "product")}`).toBe("Max from All clients");
    expect(`Fable${dialSourceTail(ROLE, "product")}`).toBe("Fable, a role's default");
    expect(`Opus${dialSourceTail(OWN_BASE, "product")}`).toBe("Opus from base");
    expect(dialSourceTail(OWN_BASE, "client")).toBe(" from Shop");
  });

  it("names each job as afk writes it, capitals kept", () => {
    expect([JOB_WHO.ux_manager, JOB_WHO.security_lead, JOB_WHO.do, JOB_WHO.architecture]).toEqual(["the UX manager", "the Security lead", "every Do", "every codebase pass"]);
  });
});
