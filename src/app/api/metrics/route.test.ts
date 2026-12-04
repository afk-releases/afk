import { afterEach, describe, expect, it } from "vitest";
import { withRequestNote, type RequestNote } from "@/lib/request-note";
import { slowLookLine } from "@/lib/route-timings";
import { forgetMetricsKept } from "@/lib/metrics-kept";

const { GET } = await import("./route");

afterEach(() => forgetMetricsKept());

const SECTIONS = ["without you", "flow", "speed", "unit cost", "verify", "code health", "asks"];

/* AFK-12250: a look names each section and each live read it made, so a slow look's line on the hub says which one held it. */
describe("GET /api/metrics's parts (AFK-12250)", () => {
  it("times each section as a part, and each live read under the section that asked it, and a slow look's line names them", async () => {
    const note: RequestNote = { statements: 0, bytes: null, id: "req-metrics" };
    const res = await withRequestNote(note, () => GET(new Request("http://x/api/metrics")));
    expect(res.status).toBe(200);
    const names = [...(note.parts?.keys() ?? [])];
    expect(names.filter((n) => SECTIONS.includes(n))).toEqual(SECTIONS);
    for (const name of SECTIONS) expect(note.parts!.get(name)!.ms, name).toBeGreaterThanOrEqual(0);
    // The live reads, each under its section: the hour now running's Do ends, and Speed's running week and hour.
    expect(names).toEqual(expect.arrayContaining(["firstDoAt", "without you/doEndsSince", "speed/landingWindows", "speed/checkRunWindows"]));
    // A read sends its statement on its own part, never on its section's.
    expect(note.parts!.get("speed/landingWindows")!.statements).toBeGreaterThanOrEqual(1);
    expect(note.parts!.get("speed")!.statements).toBe(0);
    const line = slowLookLine({
      method: "GET",
      route: "/api/metrics",
      id: note.id,
      ms: 1_234,
      status: 200,
      split: { wait: 0, turn: 0, query: 900, other: 334 },
      stages: { proxy: 0, keys: 0, kept: 0, render: 1_234, answer: 0, held: 300 },
      statements: note.statements,
      parts: note.parts,
    });
    expect(line).toMatch(/; parts: firstDoAt [\d,]+ ms \(\d+ statements?, /);
    expect(line).toMatch(/, speed [\d,]+ ms \(0 statements, [\d,]+ ms in flight, \d+ behind\)/);
    expect(line).toMatch(/, speed\/checkRunWindows [\d,]+ ms \(\d+ statements?, [\d,]+ ms in flight, \d+ behind\)/);
  });
});
