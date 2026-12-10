// AFK-13479. Whether a person's Accept of an amendment covers a set_tool
// call, on the Security standard's Card answers terms (AFK-13484), read
// through a world the test owns.

import { describe, expect, it } from "vitest";
import type { AfkToolSpec } from "./domain/declared-tools";
import type { PolicyAmendment } from "./domain/policy-amendments";
import { licensingAmendment, sectionStands, TOOL_ACCEPT_MS, type LicenceCall, type LicenceWorld } from "./tool-licence";

const NOW = Date.parse("2026-12-10T12:00:00.000Z");
const SPEC: AfkToolSpec = { afk: "rollout-restart", description: "Restarts stg's api", config: { workloads: ["deployment/api"] }, steps: [] };
const WRITTEN = "# Ops policy\n\n## Runbook\n\nThe ops manager may restart stg's api.\n\n## Spend\n\nNone.\n";

function amendment(over: Partial<PolicyAmendment> = {}): PolicyAmendment {
  return {
    id: "a1",
    productId: "p1",
    trustTodoId: "t1",
    sessionId: "filer",
    oldString: "Nothing.",
    newString: "The ops manager may restart stg's api.",
    replaceAll: false,
    relationships: [],
    outcome: "accepted",
    note: null,
    createdAt: "2026-12-09T10:00:00.000Z",
    handedAt: null,
    answeredAt: "2026-12-09T12:00:00.000Z",
    answeredBy: { id: "person-1", name: "Laurence Hartgill" },
    toldAt: null,
    document: "ops_manager",
    creates: false,
    rewrites: null,
    wrote: 4,
    notice: null,
    with: [],
    decision: null,
    answeredWith: [],
    tool: { name: "restart-api", spec: SPEC },
    toolSpent: null,
    ...over,
  };
}

/** One part of the world changed, typed as the world types it. */
const over = (w: Partial<LicenceWorld>): Partial<LicenceWorld> => w;

const call = (c: Partial<LicenceCall> = {}): LicenceCall => ({ productId: "p1", name: "restart-api", spec: SPEC, sessionId: "ops", job: "ops_manager", ...c });

/** A world holding one candidate, its texts unchanged, no write since, nobody a fixture, and specs read as given. */
function world(a: PolicyAmendment, changed: Partial<LicenceWorld> = {}): LicenceWorld {
  return {
    candidates: async () => [a],
    fixture: async () => false,
    texts: async () => ({ written: WRITTEN, now: WRITTEN }),
    writtenSince: async () => false,
    parse: (spec) => spec as AfkToolSpec,
    now: () => NOW,
    ...changed,
  };
}

describe("licensingAmendment", () => {
  it("licenses the ops manager's call, and the filer's, where every term holds", async () => {
    const a = amendment();
    expect(await licensingAmendment(call(), world(a))).toBe(a);
    expect(await licensingAmendment(call({ sessionId: "filer", job: "do" }), world(a))).toBe(a);
  });

  it.each([
    ["a Do that didn't file it", call({ sessionId: "other", job: "do" }), {}, {}],
    ["another name", call({ name: "restart-web" }), {}, {}],
    ["another spec", call({ spec: { ...SPEC, description: "Restarts it" } }), {}, {}],
    ["no person's Accept", call(), { answeredBy: null }, {}],
    ["an Accept that wrote nothing", call(), { wrote: null }, {}],
    ["an amendment not accepted", call(), { outcome: "rejected" as const }, {}],
    ["an Accept 14 days old", call(), { answeredAt: new Date(NOW - TOOL_ACCEPT_MS).toISOString() }, {}],
    ["a stored spec that doesn't parse", call(), {}, over({ parse: () => null })],
    ["a fixture identity's Accept", call(), {}, over({ fixture: async () => true })],
    ["a declaration written since", call(), {}, over({ writtenSince: async () => true })],
    ["a document that can't be read", call(), {}, over({ texts: async () => null })],
    ["the section changed since", call(), {}, over({ texts: async () => ({ written: WRITTEN, now: WRITTEN.replace("restart stg's api.", "restart stg's api, once.") }) })],
  ] as const)("licenses nothing for %s", async (_, c, a, w) => {
    expect(await licensingAmendment(c, world(amendment(a), w))).toBeNull();
  });

  it("reads a candidate past an older one that fails, newest first", async () => {
    const stale = amendment({ id: "a0", answeredBy: null });
    const good = amendment({ id: "a2" });
    expect((await licensingAmendment(call(), world(good, { candidates: async () => [stale, good] })))?.id).toBe("a2");
  });

  it("matches specs whose keys come in another order", async () => {
    const reordered = { steps: [], config: { workloads: ["deployment/api"] }, description: "Restarts stg's api", afk: "rollout-restart" } as AfkToolSpec;
    expect(await licensingAmendment(call({ spec: reordered }), world(amendment()))).not.toBeNull();
  });
});

describe("sectionStands", () => {
  const edit = { newString: "The ops manager may restart stg's api.", creates: false, rewrites: null };

  it("holds while the section reads as written, whatever another section does", () => {
    expect(sectionStands(WRITTEN, WRITTEN.replace("None.", "Ten pounds."), edit)).toBe(true);
    expect(sectionStands(WRITTEN, WRITTEN.replace("restart stg's api.", "restart it."), edit)).toBe(false);
  });

  it("reads the whole document for a rewrite, a first draft, or text with no heading above it", () => {
    const moved = WRITTEN.replace("None.", "Ten pounds.");
    expect(sectionStands(WRITTEN, moved, { ...edit, rewrites: 3 })).toBe(false);
    expect(sectionStands(WRITTEN, moved, { ...edit, creates: true })).toBe(false);
    expect(sectionStands(WRITTEN, moved, { ...edit, newString: "# Ops policy" })).toBe(false);
    expect(sectionStands(WRITTEN, WRITTEN, { ...edit, rewrites: 3 })).toBe(true);
  });

  it("fails where the heading is gone", () => {
    expect(sectionStands(WRITTEN, WRITTEN.replace("## Runbook", "## Acts"), edit)).toBe(false);
  });
});
