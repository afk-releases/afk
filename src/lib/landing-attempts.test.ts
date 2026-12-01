import { describe, expect, it } from "vitest";
import { attemptRuns, ownRuns } from "./landing-attempts";

/*
 * AFK-8241: which of a landing's runs are its own, where the lander set an
 * earlier attempt aside on a base that moved (AFK-6351) and checked again.
 */

const run = (id: string, sha: string, extra: { reusedFrom?: string } = {}) => ({ id, sha, ...extra });

describe("a landing's runs split by attempt", () => {
  it("takes a landed one's own runs by the commit its last checks ran on, and the scan of the commit it landed (AFK-10645)", () => {
    // Its checks handed back a commit, so it landed `handed` while its checks carry `checked`, and the lander scanned `handed` for secrets after them.
    const own = [run("a", "checked"), run("kept", "checked", { reusedFrom: "older" }), run("scan", "handed")];
    // An attempt set aside records its own hand-back's commit beside the one its checks ran on, so its scan stays set aside.
    const earlier = [run("b", "first"), run("b-scan", "first-handed")];
    const landing = { result: { checkedOn: { sha: "checked" }, checkedAgain: [{ shas: ["first", "first-handed"], carried: ["ahead"], moved: null }] }, landedSha: "handed" };
    expect(attemptRuns(landing, [...earlier, ...own])).toEqual({ own, before: [{ attempt: landing.result.checkedAgain[0], runs: earlier }] });
    // A landing that never landed has no landed commit to count.
    expect(attemptRuns({ ...landing, landedSha: null }, [...earlier, ...own]).own).toEqual(own.slice(0, 2));
  });

  it("sets apart only the attempts the row records where it didn't land, runs on no recorded attempt first", () => {
    const again = [
      { shas: ["one"], carried: ["x"], moved: null },
      { shas: ["empty"], carried: [], moved: "y" },
      { shas: ["two"], carried: [], moved: "z" },
    ];
    const runs = [run("1", "one"), run("2", "two"), run("3", "lost"), run("4", "now")];
    const { own, before } = attemptRuns({ result: { checkedAgain: again } }, runs);
    expect(own.map((r) => r.id)).toEqual(["3", "4"]);
    // Without checkedOn, a run on no recorded attempt is its own; with it, one on another commit comes first, under no attempt.
    expect(before.map((b) => [b.attempt, b.runs.map((r) => r.id)])).toEqual([
      [again[0], ["1"]],
      [again[2], ["2"]],
    ]);
    const landed = attemptRuns({ result: { checkedOn: { sha: "now" }, checkedAgain: again } }, runs);
    expect(landed.before.map((b) => [b.attempt, b.runs.map((r) => r.id)])).toEqual([
      [null, ["3"]],
      [again[0], ["1"]],
      [again[2], ["2"]],
    ]);
  });

  it("puts a takeover's lost runs under the earlier life it set aside, else as an earlier life's on no attempt (AFK-8733)", () => {
    // `movedAcrossRestart` set the earlier life aside as an attempt, carried and moved, no `why`.
    const life = { shas: ["before"], carried: ["ahead"], moved: "ahead" };
    const lost = run("lost", "before");
    const now = run("now", "after");
    const setAside = attemptRuns({ result: { checkedOn: { sha: "after" }, checkedAgain: [life] } }, [lost, now]);
    expect(setAside).toEqual({ own: [now], before: [{ attempt: life, runs: [lost] }] });
    // Where nothing was set aside, a landed one's lost run on its earlier life's commit is an earlier life's.
    const unrecorded = attemptRuns({ result: { checkedOn: { sha: "after" } } }, [lost, now]);
    expect(unrecorded).toEqual({ own: [now], before: [{ attempt: null, runs: [lost] }] });
  });

  it("gives every run as its own where the row records no attempt", () => {
    const runs = [run("1", "a"), run("2", "b")];
    expect(ownRuns({ result: null }, runs)).toEqual(runs);
    expect(ownRuns({}, runs)).toEqual(runs);
  });
});
