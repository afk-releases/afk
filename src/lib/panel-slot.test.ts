import { describe, expect, it } from "vitest";
import { cardSlot, type CardSlotInput } from "./panel-slot";
import type { GrillView } from "./grill";
import type { StoredCard } from "./domain/cards";
import { COMMAND_TOOL, QUESTIONS_TOOL } from "./transcript";

const permission = (toolName: string, requestId = `r-${toolName}`) => ({
  kind: "permission" as const,
  requestId,
  toolName,
  input: {},
});
const asking = permission(QUESTIONS_TOOL);
const command = permission(COMMAND_TOOL);
const bash = permission("Bash");

const grill = (routedTo?: string): GrillView => ({
  current: { question: "Which?", options: [{ label: "A" }, { label: "B" }] },
  upcoming: [],
  settled: [],
  estimate: 0,
  ...(routedTo ? { routedTo } : {}),
});

const card = (id: string, extra: Partial<StoredCard> = {}): StoredCard => ({
  id,
  question: `Question ${id}?`,
  header: null,
  multiSelect: false,
  options: [{ label: "Yes" }, { label: "No" }],
  forwardedBy: null,
  why: null,
  canvasUrl: null,
  design: null,
  hasImage: false,
  hand: null,
  ...extra,
});
const storedCommand = card("c1", {
  command: { title: "Run it", why: "because", command: "echo hi", productId: "p1", ref: null },
});
const storedProposal = card("p1", { card: { tool: "mcp__harness__delivery", proposal: { kind: "delivery" } } });

const none: CardSlotInput = { pending: null, grill: null, stored: [], queued: null };
const slot = (over: Partial<CardSlotInput>) => cardSlot({ ...none, ...over });

/**
 * One decider of a panel's bottom (AFK-1108): every kind, the order between
 * them, and the flags the panel reads off it.
 */
describe("the card slot", () => {
  it.each([
    // kind, input, id, ownsBottom, holdsEscape
    ["none", {}, null, false, false],
    ["grill", { pending: asking, grill: grill() }, "grill", true, true],
    ["grill", { grill: grill() }, "grill", true, true],
    ["grill", { pending: asking, grill: grill("AFK-1") }, "grill-routed", true, true],
    ["permission", { pending: bash }, "r-Bash", true, true],
    ["command", { pending: command }, `r-${COMMAND_TOOL}`, true, true],
    ["stored-question", { stored: [card("q1")] }, "stored:q1", true, false],
    ["stored-command", { stored: [storedCommand] }, "stored:c1", true, false],
    ["stored-proposal", { stored: [storedProposal] }, "stored:p1", true, false],
    ["queued", { queued: "queued for a slot" }, null, false, false],
  ] as const)("%s from %j", (kind, input, id, ownsBottom, holdsEscape) => {
    const s = slot(input as Partial<CardSlotInput>);
    expect(s.kind).toBe(kind);
    expect(s.id).toBe(id);
    expect(s.ownsBottom).toBe(ownsBottom);
    expect(s.holdsEscape).toBe(holdsEscape);
    expect(s.parked).toBe(holdsEscape);
    expect(s.aside).toBeNull();
  });

  it("puts a live permission card ahead of a held grill tail, which can't reach the session while it waits", () => {
    expect(slot({ pending: bash, grill: grill() }).kind).toBe("permission");
    expect(slot({ pending: command, grill: grill() }).kind).toBe("command");
  });

  it("draws no stored card, and no queued line, while a live card is up", () => {
    const stored = [card("q1")];
    const queued = "queued for a slot";
    for (const live of [{ pending: bash }, { pending: command }, { grill: grill() }, { pending: asking, grill: grill() }]) {
      const s = slot({ ...live, stored, queued });
      expect(s.kind).not.toMatch(/^stored|queued/);
    }
  });

  it("ranks the stored head by what it is, and puts the queued line behind any stored card", () => {
    expect(slot({ stored: [storedCommand, card("q1")], queued: "q" }).kind).toBe("stored-command");
    expect(slot({ stored: [storedProposal, card("q1")], queued: "q" }).kind).toBe("stored-proposal");
    expect(slot({ stored: [card("q1"), storedCommand], queued: "q" }).kind).toBe("stored-question");
  });

  it("still draws a stored card while an ask_questions call has no grill to draw", () => {
    const s = slot({ pending: asking, stored: [card("q1")] });
    expect(s.kind).toBe("stored-question");
    // The session is parked on that call all the same.
    expect(s.holdsEscape).toBe(true);
  });

  it("counts a stored question's batch, and leaves the commands and proposals behind it out", () => {
    const batch = (at: number) => ({ id: "b1", at, of: 3, settled: [] });
    const s = slot({
      stored: [
        card("q1", { batch: batch(1), forwardedBy: "AFK-9", why: "yours" }),
        card("q2", { batch: batch(2) }),
        { ...storedCommand, batch: batch(3) },
        card("q3", { batch: { id: "b2", at: 1, of: 1, settled: [] } }),
      ],
    });
    if (s.kind !== "stored-question") throw new Error(s.kind);
    expect(s.grill.current.question).toBe("Question q1?");
    expect(s.grill.upcoming.map((q) => q.question)).toEqual(["Question q2?"]);
    expect(s.grill.forwarded).toEqual({ by: "AFK-9", why: "yours" });
  });

  it("steps a routed live question aside for the stored card, wherever the panel is (AFK-1283, AFK-1564)", () => {
    const routed = grill("AFK-1");
    const s = slot({ pending: asking, grill: routed, stored: [card("q1")] });
    expect(s.kind).toBe("stored-question");
    expect(s.id).toBe("stored:q1");
    expect(s.aside).toBe(routed);
    expect(s.holdsEscape).toBe(true);
  });

  it("keeps the live question in the slot when it is the user's own, or with nothing stored", () => {
    expect(slot({ pending: asking, grill: grill(), stored: [card("q1")] }).kind).toBe("grill");
    const s = slot({ pending: asking, grill: grill("AFK-1") });
    expect(s.kind).toBe("grill");
    expect(s.aside).toBeNull();
  });
});
