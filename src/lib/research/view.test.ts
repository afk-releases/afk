import { describe, expect, it } from "vitest";
import { researchView, toolHeaderParts, toolInContent } from "../transcript";

/** A research call in the parent's transcript (AFK-1007): a Research row, its answer research output. */

const answered = JSON.stringify({
  research_output: true,
  note: "Research output…",
  status: "answered",
  answer: "It does.",
  sources: [{ url: "https://docs.example.com/a", title: "A" }, { url: "file:///etc/passwd" }],
  fetches: [{ kind: "fetch", target: "https://docs.example.com/a", ok: true }, { kind: "curl", target: "https://x.example", ok: false }, { kind: "curl", target: "https://y.example", ok: null }],
  run: "r1",
});

describe("a research call's row (AFK-1007)", () => {
  it("reads as Research with its question, on either server", () => {
    expect(toolHeaderParts("mcp__harness__research", { question: "Does it?" })).toMatchObject({ title: "Research", secondary: "Does it?" });
    expect(toolHeaderParts("mcp__docs__research", { question: "Does it?" }).title).toBe("Research");
    expect(toolInContent("mcp__harness__research", { question: "Does it?" })).toBe("Does it?");
  });

  it("opens to the answer, its web sources and each fetch", () => {
    expect(researchView("mcp__harness__research", answered)).toEqual({
      status: "answered",
      answer: "It does.",
      sources: [{ url: "https://docs.example.com/a", title: "A" }],
      fetches: [{ kind: "fetch", target: "https://docs.example.com/a", ok: true }, { kind: "curl", target: "https://x.example", ok: false }, { kind: "curl", target: "https://y.example", ok: null }],
      reason: null,
    });
  });

  it("says why a refused one never left, and reads nothing else as research", () => {
    expect(researchView("mcp__harness__research", JSON.stringify({ research_output: true, status: "refused", reason: "too long", run: "r2" }))).toMatchObject({ status: "refused", reason: "too long", answer: null });
    expect(researchView("mcp__harness__research", "not json")).toBeNull();
    expect(researchView("mcp__harness__read_todo", answered)).toBeNull();
    expect(researchView("mcp__harness__research", JSON.stringify({ status: "answered" }))).toBeNull();
  });
});
