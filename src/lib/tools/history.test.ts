import { afterEach, describe, expect, it } from "vitest";
import type { HistoryConnection } from "@/lib/history/query";
import { withRequestNote, type RequestNote } from "@/lib/request-note";
import { createClient } from "@/lib/store/bound/clients";
import { recordHistoryQuery } from "@/lib/store/bound/history";
import { createProduct } from "@/lib/store/bound/products";
import { afkReadsOf } from "@/lib/store/bound/reach";
import { createSession } from "@/lib/store/bound/sessions";
import { historyTools, type HistoryDeps } from "./history";
import type { TextTool } from "../harness-tool";

const platformSlug = process.env.AFK_HISTORY_PLATFORM;
let n = 0;

afterEach(() => {
  if (platformSlug === undefined) delete process.env.AFK_HISTORY_PLATFORM;
  else process.env.AFK_HISTORY_PLATFORM = platformSlug;
});

/** A replica that answers every query with one row. */
const replica: HistoryConnection = {
  readOnly: (fn) =>
    fn({
      exec: async () => {},
      cursor: async function* () {
        yield [{ j: JSON.stringify({ one: 1 }), n: 9 }];
      },
    }),
};

/** product afk's session, and `others` clients besides afk's own. */
async function aBoard(others: number) {
  const devs = await createClient(`Devs ${(n += 1)}`);
  const elsewhere = [];
  for (let i = 0; i < others; i++) elsewhere.push(await createClient(`Other ${n}.${i}`));
  const platform = await createProduct(`Platform ${n}`, { clientId: devs.id });
  process.env.AFK_HISTORY_PLATFORM = platform.slug;
  const session = await createSession("product", platform.id, "afk's exploration");
  return { devs, elsewhere, platform, session };
}

describe("query_history's record and board-wide log (AFK-5991)", () => {
  it.each([1, 3, 6])(
    "writes its record and every other client's log in two statements, with %i other clients, and each log lists the call",
    async (others) => {
      const b = await aBoard(others);
      const note: RequestNote = { statements: 0, bytes: null, source: "line" };
      let before = -1;
      const deps: HistoryDeps = {
        target: () => Promise.resolve({ connection: replica }),
        record: async (row) => {
          before = note.statements;
          await recordHistoryQuery(row);
        },
      };
      const [tool] = historyTools({ productId: b.platform.id, sessionId: b.session.id }, deps);
      const sql = `SELECT ${n} AS one`;
      const got = await withRequestNote(note, () => (tool as TextTool).run({ sql } as never));
      expect(JSON.parse(got).rows).toEqual([[1]]);
      expect(before).toBeGreaterThanOrEqual(0);
      expect(note.statements - before).toBe(2);
      for (const client of b.elsewhere) {
        expect((await afkReadsOf(client.id)).map((r) => [r.kind, r.what, r.detail])).toEqual([
          ["history", "Queried history, which can read every client", sql],
        ]);
      }
      expect(await afkReadsOf(b.devs.id)).toEqual([]);
    },
  );
});
