import { describe, expect, it } from "vitest";
import { heldFileNames, heldLine, heldNote, namesSaid } from "./held-line";

/** A held message's words (AFK-13833): the UX manager's line beneath the bubble, and the agent's note. */
describe("a held message's words (AFK-13833)", () => {
  it("names every file but an image block, as a list reads", () => {
    const files = [
      { name: "report.pdf", mediaType: "application/pdf" },
      { name: "shot.png", mediaType: "image/png" },
      { name: "diagram.svg", mediaType: "image/svg+xml" },
      { name: "notes.txt", mediaType: "" },
    ];
    expect(heldFileNames(files)).toEqual(["report.pdf", "diagram.svg", "notes.txt"]);
    expect(namesSaid(["report.pdf"])).toBe("report.pdf");
    expect(namesSaid(["a.pdf", "b.txt"])).toBe("a.pdf and b.txt");
    expect(namesSaid(["a.pdf", "b.txt", "c.md"])).toBe("a.pdf, b.txt and c.md");
  });

  it("says each state as the plan's part A table words it", () => {
    const names = ["report.pdf"];
    expect(heldLine({ state: "waiting" }, names)).toBe("Waiting for the agent's turn to end to send report.pdf.");
    expect(heldLine({ state: "sent", how: "turn" }, names)).toBe("Sent report.pdf when the turn ended.");
    expect(heldLine({ state: "sent", how: "start" }, names)).toBe("Sent report.pdf.");
    expect(heldLine({ state: "carried" }, names)).toBe("report.pdf will go when the session starts again.");
    expect(heldLine({ state: "refused", reason: "the session has no conversation to resume" }, names)).toBe(
      "report.pdf couldn't be sent: the session has no conversation to resume.",
    );
  });

  it("tells the agent when it was written and when it went, in UTC", () => {
    expect(heldNote("2026-12-11T15:32:41.000Z", "turn")).toBe("(written at 15:32 UTC, sent when your turn ended)");
    expect(heldNote("2026-12-11T15:32:41.000Z", "start")).toBe("(written at 15:32 UTC, sent as this session started)");
  });
});
