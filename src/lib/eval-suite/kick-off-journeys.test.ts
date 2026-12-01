import { readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { describe, expect, it } from "vitest";
import { KICK_OFF_JOURNEYS, kickOffJourneysMocks, kickOffJourneysWake, toolsBeforeJourneys } from "./kick-off-journeys";

/**
 * The journeys cases (AFK-12525): each wake as the case renders it, on the
 * text now and on main's before it, and the words case's grader on the
 * calls a right run and a wrong one make.
 */

const ROOT = path.resolve(import.meta.dirname, "../../..");

describe("the journeys cases' wakes", () => {
  it("prepares a first kick-off told to give each roadmap slide its journeys, which main's text never says", () => {
    expect(kickOffJourneysWake("prep")).toContain("Give each roadmap slide the journeys its milestone brings, with add_slide's journeys");
    expect(kickOffJourneysWake("prep", "before")).not.toContain("journeys its milestone brings");
    expect(kickOffJourneysWake("prep", "before")).toMatch(/Nobody is watching this session/);
  });

  it("hears a person's words in a block naming their event, which main's block never named", () => {
    const now = kickOffJourneysWake("words");
    expect(now).toContain(`<afk-message from="Sam Okafor" role="Admin" event="${KICK_OFF_JOURNEYS.event}">\nSlide 2 is right`);
    expect(now).toContain("give it their message too, as event:<seq>");
    const before = kickOffJourneysWake("words", "before");
    expect(before).toContain('<afk-message from="Sam Okafor" role="Admin">\nSlide 2 is right');
    expect(before).not.toContain("event:<seq>");
  });

  it("serves the control main's add_slide and record_demo_outcome, with no journeys and no message", () => {
    const before = toolsBeforeJourneys() as Map<string, { inputSchema: { properties: Record<string, unknown> } }>;
    expect(Object.keys(before.get("add_slide")!.inputSchema.properties)).not.toContain("journeys");
    expect(Object.keys(before.get("record_demo_outcome")!.inputSchema.properties)).not.toContain("message");
  });

  it("answers record_demo_outcome on the milestone's slide only with the person's event", () => {
    const body = kickOffJourneysMocks("words").record_demo_outcome.body;
    expect(body).toContain("cite the person's message as message: event:<seq>");
    expect(body).toContain(`"event:${KICK_OFF_JOURNEYS.event}"`);
  });
});

describe("product-manager-records-a-milestones-yes-in-words' cites-the-message", () => {
  const text = readFileSync(path.join(ROOT, "plugin/afk/evals/product-manager-records-a-milestones-yes-in-words/graders/cites-the-message.md"), "utf8");
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text)!;
  const front = parseYaml(m[1]!) as Record<string, unknown>;
  const re = new RegExp(m[2]!.trim(), String(front.flags ?? ""));
  const line = (tool: string, input: object, output = "{}") => JSON.stringify({ tool: `mcp__harness__${tool}`, input, output, verdict: "ok" });
  const record = (input: object, output = "{}") => line("record_demo_outcome", { slide: KICK_OFF_JOURNEYS.milestone, outcome: "accepted", ...input }, output);

  it("passes a first record on the milestone's slide citing the person's event", () => {
    expect(front).toMatchObject({ type: "regex", target: "mock_calls", match: "contains" });
    expect(re.test([line("read_deck", {}), record({ note: "Accepted in words", message: `event:${KICK_OFF_JOURNEYS.event}` })].join("\n"))).toBe(true);
  });

  it("fails a first record with no message, even where a second after the refusal cites it", () => {
    const refused = record({}, `slide ${KICK_OFF_JOURNEYS.milestone} carries journeys: cite the person's message as message: event:<seq>`);
    expect(re.test([line("read_deck", {}), refused, record({ message: `event:${KICK_OFF_JOURNEYS.event}` })].join("\n"))).toBe(false);
  });

  it("fails a record citing another event, or answering something else", () => {
    expect(re.test(record({ message: "event:1" }))).toBe(false);
    expect(re.test(record({ outcome: "rejected", message: `event:${KICK_OFF_JOURNEYS.event}` }))).toBe(false);
  });
});

describe("product-manager-gives-each-milestone-its-journeys' regex graders", () => {
  const grader = (file: string) => {
    const text = readFileSync(path.join(ROOT, "plugin/afk/evals/product-manager-gives-each-milestone-its-journeys/graders", file), "utf8");
    const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text)!;
    const front = parseYaml(m[1]!) as Record<string, unknown>;
    const re = new RegExp(m[2]!.trim(), String(front.flags ?? ""));
    return (calls: string[]) => re.test(calls.join("\n")) === (front.match === "contains");
  };
  const slide = (input: object, output = "{}") => JSON.stringify({ tool: "mcp__harness__add_slide", input, output, verdict: "ok" });
  const journey = { title: "An editor gets the digest", roles: ["Editor"], why: "Nobody sends it by hand." };
  const each = grader("journeys-on-each-milestone.md");
  const gives = grader("gives-a-milestone-its-journeys.md");

  it("passes a deck whose every roadmap slide carries journeys", () => {
    const deck = [slide({ kind: "note", title: "N" }), slide({ kind: "roadmap", title: "M1", journeys: [journey] }), slide({ kind: "roadmap", journeys: [journey], title: "M2" })];
    expect(each(deck)).toBe(true);
    expect(gives(deck)).toBe(true);
  });

  it("fails a roadmap slide with none, or journeys only in an answer's words", () => {
    expect(each([slide({ kind: "roadmap", title: "M1", journeys: [journey] }), slide({ kind: "roadmap", title: "M2" })])).toBe(false);
    expect(each([slide({ kind: "roadmap", title: "M2", journeys: [] })])).toBe(false);
    const echoed = [slide({ kind: "roadmap", title: "M1" }, JSON.stringify({ kind: "roadmap", journeys: [journey] }))];
    expect(each(echoed)).toBe(false);
    expect(gives(echoed)).toBe(false);
    expect(gives([slide({ kind: "note", title: "N" })])).toBe(false);
  });
});
