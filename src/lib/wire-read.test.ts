import { describe, expect, it } from "vitest";
import { readFields, type Fields } from "./wire-read";

interface Said {
  name: string;
  size?: number;
}

describe("a wire reader's table (AFK-2014)", () => {
  it("reads each key its type declares, leaving out what a reader answers undefined", () => {
    const TABLE = { name: (v) => String(v ?? ""), size: (v) => (typeof v === "number" ? v : undefined) } satisfies Fields<Said>;
    expect(readFields(TABLE, { name: "a", size: 2, extra: "dropped" })).toEqual({ name: "a", size: 2 });
    expect(readFields(TABLE, { name: "a" })).toEqual({ name: "a" });
    expect(readFields(TABLE, null)).toEqual({ name: "" });
  });

  it("won't typecheck with a key its type declares left unread, or one it doesn't declare", () => {
    // @ts-expect-error `size` has no reader
    const missing = { name: String } satisfies Fields<Said>;
    // @ts-expect-error `extra` isn't declared
    const stray = { name: String, size: Number, extra: String } satisfies Fields<Said>;
    expect([missing, stray]).toHaveLength(2);
  });
});
