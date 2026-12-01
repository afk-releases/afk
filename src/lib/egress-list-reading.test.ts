import { describe, expect, it } from "vitest";
import { EGRESS_LIST_STALE_MS, egressListLineIn, judgeEgressList, parseEgressListLine, type EgressListLine } from "./egress-list-reading";

const SEEN = 1_800_000_000;
const line = (state: Partial<NonNullable<EgressListLine["state"]>> | null, unread?: string): EgressListLine => ({
  appliance: "192.0.2.10",
  seen_at: SEEN,
  ...(state ? { state: { read_at: SEEN - 30, tried_at: SEEN - 30, failure: null, names: 52, suffixes: 3, ...state } } : {}),
  ...(unread ? { unread } : {}),
});

describe("the sandbox's egress list as an apply reads it (AFK-9162)", () => {
  it("reads fresh while the list in place is younger than the stated age", () => {
    expect(judgeEgressList(line({}))).toEqual({ stale: false, ageMs: 30_000, words: "the sandbox's egress appliance (192.0.2.10) put its allow-list in place under a minute before this reading, 52 names and 3 suffixes" });
    expect(judgeEgressList(line({ read_at: SEEN - EGRESS_LIST_STALE_MS / 1000 })).stale).toBe(false);
  });

  it("shows a failed try even while the list is fresh", () => {
    const j = judgeEgressList(line({ read_at: SEEN - 120, tried_at: SEEN - 60, failure: { reason: "throttled", status: 429, code: null }, names: null, suffixes: null }));
    expect(j.stale).toBe(false);
    expect(j.words).toBe("the sandbox's egress appliance (192.0.2.10) put its allow-list in place 2 min before this reading; its last try, 1 min before the reading, failed: throttled (429)");
  });

  it("reads stale past the stated age, saying a delivered change hasn't taken effect and why the read failed", () => {
    const j = judgeEgressList(line({ read_at: SEEN - 3 * 3600 - 300, tried_at: SEEN - 20, failure: { reason: "auth", status: 403, code: "AuthorizationFailed" }, names: null, suffixes: null }));
    expect(j).toMatchObject({ stale: true, ageMs: (3 * 3600 + 300) * 1000 });
    expect(j.words).toBe(
      "STALE: the sandbox's egress appliance (192.0.2.10) last put its allow-list in place 3 h 5 min before this reading, so a change delivered to the list since then hasn't taken effect; its last try, under a minute before the reading, failed: auth (403 AuthorizationFailed)",
    );
  });

  it("reads stale where the appliance never put a read list in place", () => {
    const j = judgeEgressList(line({ read_at: null, failure: { reason: "not_found", status: 404, code: "PolicyAssignmentNotFound" } }));
    expect(j).toMatchObject({ stale: true, ageMs: null });
    expect(j.words).toContain("has never put a list it read in place, so it serves the empty list");
    expect(j.words).toContain("failed: not found (404 PolicyAssignmentNotFound)");
  });

  it("judges nothing where the appliance gave no state", () => {
    expect(judgeEgressList(line(null, "no answer from the appliance"))).toEqual({ stale: null, ageMs: null, words: "no reading of the sandbox's egress list: no answer from the appliance at 192.0.2.10" });
  });

  it("takes only a line in the executor's shape", () => {
    expect(egressListLineIn(`afk-throwaway: mode=apply\nAFK-EGRESS-LIST: ${JSON.stringify(line({}))}\n`)).toEqual(line({}));
    expect(egressListLineIn("Apply complete")).toBeNull();
    expect(egressListLineIn(null)).toBeNull();
    for (const bad of ["not json", "[]", JSON.stringify({ ...line({}), appliance: "192.0.2.10; x" }), JSON.stringify(line({ failure: { reason: "auth", status: 403, code: "has spaces /subscriptions/1" } }))]) {
      expect(parseEgressListLine(bad)).toBeNull();
    }
  });
});
