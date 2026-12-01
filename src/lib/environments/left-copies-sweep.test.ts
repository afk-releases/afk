import { describe, expect, it } from "vitest";
import type { Product } from "../domain/products";
import type { EnvRoomNamespace } from "../cells/types";
import { LEFT_AFTER_MS, sweepLeftCopies, type LeftReach } from "./left-copies-sweep";

/** A copy's namespace left in its cell with no row (AFK-10922), and what the clock leaves alone. */

const now = Date.parse("2026-11-29T12:00:00Z");
const ago = (ms: number) => new Date(now - ms).toISOString();
const afk = { id: "p-afk", slug: "afk" } as Product;

function reach(namespaces: EnvRoomNamespace[], rows: string[], opts: { products?: Product[]; room?: () => never } = {}) {
  const taken: string[] = [];
  const r: LeftReach = {
    cells: async () => new Map([["cell-1", opts.products ?? [afk]]]),
    room: async () => (opts.room ? opts.room() : { perNode: 8, most: 2, nodes: 2, foreign: 0, namespaces }),
    rows: async () => rows.map((name) => ({ name })),
    takeDown: async (p, env) => taken.push(`${p.slug} ${env}`),
  };
  return { r, taken };
}

const ns = (env: string, createdAt?: string, product = "afk"): EnvRoomNamespace => ({ product, env, claims: 0, ...(createdAt ? { createdAt } : {}) });

describe("the left copies sweep (AFK-10922)", () => {
  it("takes down a copy's namespace with no row once it is past the most a copy runs", async () => {
    const { r, taken } = reach([ns("do-copy-0ada684-6b47", ago(LEFT_AFTER_MS + 60_000))], []);
    expect(await sweepLeftCopies(now, r)).toBe(1);
    expect(taken).toEqual(["afk do-copy-0ada684-6b47"]);
  });

  it("leaves one that still has its row, however old", async () => {
    const { r, taken } = reach([ns("do-copy-0ada684-6b47", ago(3 * LEFT_AFTER_MS))], ["do-copy-0ada684-6b47"]);
    expect(await sweepLeftCopies(now, r)).toBe(0);
    expect(taken).toEqual([]);
  });

  it("leaves a young one with no row, as a read of no rows would show every copy", async () => {
    const { r, taken } = reach([ns("do-copy-0ada684-6b47", ago(LEFT_AFTER_MS - 60_000))], []);
    expect(await sweepLeftCopies(now, r)).toBe(0);
    expect(taken).toEqual([]);
  });

  it("leaves what isn't a copy, one whose age the agent doesn't say, and another product's", async () => {
    const old = ago(3 * LEFT_AFTER_MS);
    const { r, taken } = reach([ns("integration", old), ns("do-afk-123", old), ns("do-copy-1b2c3d4-0001"), ns("do-copy-1b2c3d4-0002", old, "globex")], []);
    expect(await sweepLeftCopies(now, r)).toBe(0);
    expect(taken).toEqual([]);
  });

  it("goes on past a cell it can't read", async () => {
    const { r, taken } = reach([], [], {
      room: () => {
        throw new Error("the cell's agent didn't answer");
      },
    });
    expect(await sweepLeftCopies(now, r)).toBe(0);
    expect(taken).toEqual([]);
  });
});
