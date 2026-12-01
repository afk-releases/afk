import { describe, expect, it } from "vitest";
import { arrive, hereNow, onHere } from "./here-now";

describe("here now, per person (AFK-1038)", () => {
  it("counts a person once across tabs, until their last one closes, and tells listeners", () => {
    const heard: string[][] = [];
    const stop = onHere("s1", (here) => heard.push(here.map((p) => p.name)));
    const sam = { id: "sam", name: "Sam Okafor" };
    const a = arrive("s1", sam);
    const b = arrive("s1", sam);
    const c = arrive("s1", { id: "aq", name: "Avery Quinn" });
    expect(hereNow("s1").map((p) => p.id)).toEqual(["sam", "aq"]);
    a();
    a();
    expect(hereNow("s1").map((p) => p.id)).toEqual(["sam", "aq"]);
    b();
    c();
    expect(hereNow("s1")).toEqual([]);
    expect(heard).toEqual([["Sam Okafor"], ["Sam Okafor", "Avery Quinn"], ["Avery Quinn"], []]);
    stop();
  });

  it("counts nobody for a request no person made", () => {
    arrive("s2", null)();
    expect(hereNow("s2")).toEqual([]);
  });
});

/** AFK-1593: Explorations' rows carry who is here, so a change must tell the memoised list to read again. */
describe("a change to who is here", () => {
  it("bumps the memo's memory version, and a second tab of the same person does not", async () => {
    const { memoryVersion } = await import("./live");
    const { arrive } = await import("./here-now");
    const id = `memo-${Math.random()}`;
    const before = memoryVersion();
    const leave = arrive(id, { id: "p1", name: "Sam Okafor" });
    expect(memoryVersion()).toBe(before + 1);
    const again = arrive(id, { id: "p1", name: "Sam Okafor" });
    expect(memoryVersion()).toBe(before + 1);
    again();
    leave();
    expect(memoryVersion()).toBe(before + 2);
  });
});
