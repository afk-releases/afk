import { describe, expect, it } from "vitest";
import { markNote, requestNote, splitTime, withRequestNote, type RequestNote } from "../request-note";
import type { Driver } from "./driver-types";
import { boardDispatcher } from "./driver";
import { countedInFlight } from "./in-flight";

/**
 * A board's driver with no Postgres behind it: each statement is handed out
 * by the board's own dispatcher, as `postgresDriver` hands it, and answers
 * after the milliseconds its text names.
 */
function board(size: number): Driver {
  const lanes = boardDispatcher(size);
  const send = (text: string) =>
    lanes.run(requestNote() ?? markNote(), () => new Promise<void>((resolve) => setTimeout(resolve, Number(text))));
  return {
    channel: "afk_write",
    pool: size,
    query: async (text) => {
      await send(text);
      return { rows: [], count: 0 };
    },
    exec: (text) => send(text),
    explain: async () => null,
    begin: (fn) => lanes.hold(() => fn(board(size)), requestNote() ?? markNote()),
    listen: async () => async () => {},
    close: async () => {},
    answeredAt: () => lanes.answeredAt(),
    bySource: () => lanes.bySource!(),
    marksWait: true,
  };
}

const noteOf = (source: "person" | "line"): RequestNote => ({ source, statements: 0, bytes: null });

describe("a statement's wait, as the dispatcher hands it out (AFK-4277)", () => {
  it("reads a person's statement handed the kept connection as query, and the line's queued behind nine as wait", async () => {
    const d = countedInFlight(board(10));
    // The line fills the nine connections it may take, and queues three more.
    const nine = Array.from({ length: 9 }, () => withRequestNote(noteOf("line"), () => d.query("120", [])));
    const queued = Array.from({ length: 3 }, () => noteOf("line"));
    const behind = queued.map((n) => withRequestNote(n, () => d.query("10", [])));
    const look = noteOf("person");
    const started = performance.now();
    await withRequestNote(look, () => d.query("40", []));
    const ms = performance.now() - started;

    const split = splitTime(look, ms);
    expect(split.wait).toBe(0);
    expect(split.query).toBeGreaterThanOrEqual(35);
    expect(d.bySource!().person).toMatchObject({ sent: 1, waited: 0, waitMs: 0 });

    await Promise.all([...nine, ...behind]);
    for (const n of queued) {
      const s = splitTime(n, 200);
      expect(s.wait).toBeGreaterThanOrEqual(100);
      expect(s.query).toBeGreaterThanOrEqual(5);
    }
    expect(d.bySource!().line).toMatchObject({ sent: 12, waited: 3 });
  });

  it("marks a queued statement's wait on the shared read it is sent in, so a look that joins it reads wait", async () => {
    const { follow, sharedRead } = await import("../request-note");
    const d = countedInFlight(board(1));
    const busy = d.query("80", []);
    const look = noteOf("person");
    await withRequestNote(look, async () => {
      const read = sharedRead(() => d.query("10", []));
      await follow(read.note, read.done);
    });
    await busy;
    expect(splitTime(look, 200).wait).toBeGreaterThanOrEqual(60);
  });

  it("marks a queued transaction's wait, and its statements as query once it has its connection", async () => {
    const d = countedInFlight(board(1));
    const busy = d.query("80", []);
    const tx = noteOf("line");
    await withRequestNote(tx, () => d.begin((t) => t.query("20", [])));
    await busy;
    const s = splitTime(tx, 200);
    expect(s.wait).toBeGreaterThanOrEqual(60);
    expect(s.query).toBeGreaterThanOrEqual(15);
  });
});
