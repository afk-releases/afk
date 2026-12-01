import { describe, expect, it } from "vitest";
import { clauseNotes, clauseNotesRefusal, foldMinorNotes } from "./minor-notes";
import type { PolicyDoc } from "./policy-titles";

/**
 * Which minor notes name a rule that sends a change back however small
 * (AFK-10568): the clause read from each statement, the rule a note names
 * read by `headingsCited`.
 */

const STANDARD: PolicyDoc = {
  id: "vs",
  title: "Verification standard",
  roleJob: "tech_lead",
  content: [
    "# Verification standard",
    "",
    "## What a Verify reads every change for",
    "",
    "### 2.2 A test that would fail without it",
    "",
    "> Each behaviour a change adds has a test that fails without it, or the change goes back, however small the missing case.",
    "",
    "### 2.3 Names are plain",
    "",
    "> A name says what it holds.",
    "",
    "### 2.21 Logs name their place",
    "",
    "> A log line names where it was written.",
    "",
    "## Pages",
    "",
    "Applies to: `src/app/**`",
    "",
    "### 5.1 A page's timing",
    "",
    "> A new statement on a page is timed however small.",
  ].join("\n"),
};

/** A shaped policy whose rules aren't numbered, and none carries the clause. */
const UX: PolicyDoc = {
  id: "ux",
  title: "UX standard",
  roleJob: "ux_manager",
  content: ["# UX standard", "", "Applies to: `src/components/**`", "", "## Principles", "", "### A title is a headline", "", "> A title reads as a headline."].join("\n"),
};

const named = (rule: string | undefined, policies = [STANDARD, UX]) => clauseNotes([{ rule, note: "a gap" }], policies).flatMap((c) => c.rules.map((r) => r.heading));

describe("the notes a change Verify's pass is refused on", () => {
  it("names a rule whose statement says however small, cited with its policy", () => {
    expect(named("Verification standard 2.2")).toEqual(["2.2 A test that would fail without it"]);
  });

  it("reads a bare number as citing each policy, so it can't slip past", () => {
    expect(named("2.2")).toEqual(["2.2 A test that would fail without it"]);
  });

  it("reads a rule in a part as well as the core", () => {
    expect(named("Verification standard 5.1")).toEqual(["5.1 A page's timing"]);
  });

  it("names a rule by its quoted heading", () => {
    expect(named('Verification standard, "A test that would fail without it"')).toEqual(["2.2 A test that would fail without it"]);
  });

  it("lets through a note naming a rule without the clause, another rule's number, another policy or no rule", () => {
    expect(named("Verification standard 2.3")).toEqual([]);
    expect(named("2.21")).toEqual([]);
    expect(named("UX standard, A title is a headline")).toEqual([]);
    expect(named(undefined)).toEqual([]);
  });

  it("reads the clause from the statement, so a rule that drops it no longer refuses", () => {
    const dropped = { ...STANDARD, content: STANDARD.content.replace(", however small the missing case", "") };
    expect(named("2.2", [dropped])).toEqual([]);
  });

  it("says to send the change back with the note as a finding", () => {
    const words = clauseNotesRefusal(clauseNotes([{ rule: "2.2", note: "a gap" }], [STANDARD]));
    expect(words).toContain('"2.2" (Verification standard 2.2 A test that would fail without it) names a rule whose statement sends a change back however small');
    expect(words).toContain("Send the change back with that note as a finding");
  });
});

describe("the note a round records", () => {
  it("keeps what was weighed first, then a line for each minor note", () => {
    expect(foldMinorNotes("Weighed the diff.", [{ rule: "2.3", note: "a name" }, { note: "a typo" }])).toBe("Weighed the diff.\n\nMinor note (2.3): a name\nMinor note: a typo");
  });

  it("is the weighed text alone where there are no minor notes", () => {
    expect(foldMinorNotes("Weighed.", [])).toBe("Weighed.");
    expect(foldMinorNotes(undefined, undefined)).toBeUndefined();
    expect(foldMinorNotes(undefined, [{ note: "a typo" }])).toBe("Minor note: a typo");
  });
});
