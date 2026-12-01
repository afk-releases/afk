import { describe, expect, it } from "vitest";
import { shareEqual } from "./share-equal";

describe("shareEqual", () => {
  it("hands back the previous payload when nothing changed", () => {
    const prev = { rows: [{ id: "a", tags: ["x"] }, { id: "b", tags: [] }], n: 2 };
    const next = JSON.parse(JSON.stringify(prev));
    expect(shareEqual(prev, next)).toBe(prev);
  });

  it("keeps every unchanged row and replaces only the changed one", () => {
    const prev = { rows: [{ id: "a", title: "one" }, { id: "b", title: "two" }] };
    const next = { rows: [{ id: "a", title: "one" }, { id: "b", title: "TWO" }] };
    const shared = shareEqual(prev, next);
    expect(shared).not.toBe(prev);
    expect(shared.rows[0]).toBe(prev.rows[0]);
    expect(shared.rows[1]).toEqual(next.rows[1]);
  });

  it("matches a moved row by its id, so a reorder keeps every row", () => {
    const a = { id: "a", n: 1 };
    const b = { id: "b", n: 2 };
    const c = { id: "c", n: 3 };
    const shared = shareEqual([a, b, c], [{ id: "c", n: 3 }, { id: "a", n: 1 }, { id: "b", n: 2 }]);
    expect(shared[0]).toBe(c);
    expect(shared[1]).toBe(a);
    expect(shared[2]).toBe(b);
  });

  it("matches a Backlog row by the todo it carries", () => {
    const x = { todo: { id: "x", title: "X" }, product: { name: "P" } };
    const y = { todo: { id: "y", title: "Y" }, product: { name: "P" } };
    const shared = shareEqual([x, y], JSON.parse(JSON.stringify([y, x])) as (typeof x)[]);
    expect(shared[0]).toBe(y);
    expect(shared[1]).toBe(x);
  });

  it("falls back to position for rows with no id", () => {
    const shared = shareEqual([{ n: 1 }, { n: 2 }], [{ n: 1 }, { n: 3 }]);
    expect(shared[0]).toEqual({ n: 1 });
    expect(shared[1]).toEqual({ n: 3 });
  });

  it("notices keys added, keys removed and arrays that grow or shrink", () => {
    const prev = { a: 1, list: [1, 2] };
    expect(shareEqual(prev, { a: 1, list: [1, 2], b: 2 } as typeof prev)).not.toBe(prev);
    expect(shareEqual(prev, { list: [1, 2] } as unknown as typeof prev)).not.toBe(prev);
    const grown = shareEqual(prev, { a: 1, list: [1, 2, 3] });
    expect(grown).not.toBe(prev);
    expect(grown.list).toEqual([1, 2, 3]);
    expect(shareEqual(prev, { a: 1, list: [1] }).list).toEqual([1]);
  });

  it("treats null and primitives by value", () => {
    expect(shareEqual<unknown>(null, null)).toBe(null);
    expect(shareEqual<unknown>({ a: null }, { a: 0 })).toEqual({ a: 0 });
    expect(shareEqual<unknown>("x", "y")).toBe("y");
  });
});
