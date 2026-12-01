import { describe, expect, it, vi } from "vitest";
import type { VerifyFinding } from "./domain/chrome-status";
import { askRound, cappedWords, FINDING_CAP, lastRoundWords, nextRound, owedRulings, ROUND_GRACE, roundGone, verdictRefusal, VERIFY_BACKSTOP, type RoundLike } from "./verify-rounds";

/* AFK-2008: a Verify's round rules, stated once for a Do's change, a plan draft and a range. */

const f = (id: string): VerifyFinding => ({ id, kind: "verification", severity: "major", rule: "r", where: "w", why: "y", fix: "x" });
type R = RoundLike & { key: string };
const r = (round: number, state: string, key: string, findings: VerifyFinding[] = [], rulings: R["rulings"] = []): R => ({ round, state, key, findings, rulings });
const sent = (round: number, key = "k1", ids = ["F1"]) => r(round, "sent_back", key, ids.map(f));
const by = (key: string) => (v: R) => v.key === key;

describe("nextRound", () => {
  const ruling = { finding: "F1", ruling: "fine as it is", by: "AFK-1" };
  it.each<[string, R[], Parameters<typeof nextRound>[1], string, ReturnType<typeof nextRound<R>>]>([
    ["opens round 1 on nothing", [], {}, "k1", { kind: "open", round: 1, rulings: [] }],
    ["counts a lapsed round for nothing", [r(1, "lapsed", "k1")], {}, "k1", { kind: "open", round: 1, rulings: [] }],
    ["refuses what already passed as it stands", [r(1, "passed", "k1")], {}, "k1", { kind: "passed", pass: r(1, "passed", "k1") }],
    ["opens a round after a pass on a change since changed", [r(1, "passed", "k0")], {}, "k1", { kind: "open", round: 2, rulings: [] }],
    ["joins a live round", [sent(1), r(2, "running", "k1")], {}, "k1", { kind: "live", round: r(2, "running", "k1") }],
    ["joins a queued round", [r(1, "queued", "k1")], {}, "k1", { kind: "live", round: r(1, "queued", "k1") }],
    ["takes a dispute of the last send-back's finding", [sent(1)], { disputes: [{ finding: "F1", why: "no" }] }, "k1", { kind: "open", round: 2, rulings: [] }],
    ["refuses a dispute naming no finding of the last send-back", [sent(1)], { disputes: [{ finding: "F9", why: "?" }] }, "k1", { kind: "unknown", last: sent(1), ids: ["F1"], unknown: ["F9"] }],
    ["refuses a ruling with no earlier round", [], { rulings: [ruling] }, "k1", { kind: "unknown", last: null, ids: [], unknown: ["F1"] }],
    ["opens a plain round after a pass and two send-backs: the cap counts send-backs", [r(1, "passed", "k0"), sent(2), sent(3)], {}, "k1", { kind: "open", round: 4, rulings: [] }],
    ["holds a round for a ruling on a finding sent back three times, fixed or not", [sent(1), sent(2), sent(3, "k1", ["F1", "F2"])], {}, "k1", { kind: "capped", unruled: [f("F1")], backstop: false }],
    ["asks no ruling on a finding sent back fewer times (AFK-1754)", [sent(1), sent(2), sent(3, "k1", ["F1", "F2"])], { rulings: [ruling] }, "k1", { kind: "open", round: 4, rulings: [ruling] }],
    ["opens a plain round after three send-backs of different findings", [sent(1, "k1", ["F1"]), sent(2, "k1", ["F2"]), sent(3, "k1", ["F3"])], {}, "k1", { kind: "open", round: 4, rulings: [] }],
    ["counts a finding's send-backs since the last pass only", [sent(1), sent(2), r(3, "passed", "k0"), sent(4)], {}, "k1", { kind: "open", round: 5, rulings: [] }],
    [
      "holds a round past the backstop for a ruling on every finding still standing",
      [1, 2, 3, 4, 5, 6].map((n) => sent(n, "k1", [`F${n}`, "F0"].slice(0, n === 6 ? 2 : 1))),
      {},
      "k1",
      { kind: "capped", unruled: [f("F6"), f("F0")], backstop: true },
    ],
    ["opens a round past the cap with every finding ruled", [sent(1), sent(2), sent(3)], { rulings: [ruling] }, "k1", { kind: "open", round: 4, rulings: [ruling] }],
    [
      "carries a ruling from an earlier round forward",
      [sent(1), sent(2), { ...sent(3), rulings: [ruling] }],
      {},
      "k1",
      { kind: "open", round: 4, rulings: [ruling] },
    ],
  ])("%s", (_, rounds, ask, key, want) => {
    expect(nextRound(rounds, ask, by(key))).toEqual(want);
  });

  it("caps at the constants every kind reads", () => {
    expect(FINDING_CAP).toBe(3);
    expect(VERIFY_BACKSTOP).toBe(6);
  });
});

describe("owedRulings and cappedWords (AFK-1754)", () => {
  it("owes a ruling only on the finding that repeated, below the backstop", () => {
    expect(owedRulings([sent(1, "k1", ["F1", "F2"]), sent(2, "k1", ["F1"]), sent(3, "k1", ["F1", "F3"])]).map((x) => x.id)).toEqual(["F1"]);
    expect(owedRulings([sent(1, "k1", ["F1"]), sent(2, "k1", ["F2"])])).toEqual([]);
  });

  it("says which finding repeated, or the backstop with the findings per round", () => {
    expect(cappedWords({ unruled: [f("F2")], backstop: false }, "your Verify", "this change")).toBe(
      "your Verify has sent F2 back 3 times under the same id, so its fix was rejected twice: another round needs a ruling on it, and only on it.",
    );
    const six = [1, 2, 3, 4, 5, 6].map((n) => sent(n, "k1", [`F${n}`]));
    expect(cappedWords({ unruled: [f("F6")], backstop: true }, "your plan Verify", '"Tap to pay"', six)).toBe(
      'your plan Verify has sent "Tap to pay" back 6 times (round 1: F1; round 2: F2; round 3: F3; round 4: F4; round 5: F5; round 6: F6), which is the backstop: another round needs a ruling on every finding still standing, asking whether to keep going, and F6 has none.',
    );
  });
});

describe("verdictRefusal", () => {
  const words = { sendBack: "send the change back", aSendBack: "a send-back" };
  it.each<[string, Parameters<typeof verdictRefusal>[0], string | null]>([
    ["takes a plain pass", { verdict: "pass", findings: [] }, null],
    ["takes a send-back with findings", { verdict: "send_back", findings: [{ id: "F1" }, { id: "F2" }] }, null],
    ["refuses a pass with findings", { verdict: "pass", findings: [{ id: "F1" }] }, "a pass carries no findings: send the change back with them, or pass it and put minor notes in `minor_notes`"],
    ["refuses a send-back with none", { verdict: "send_back", findings: [] }, "a send-back needs at least one finding"],
    ["refuses duplicate ids", { verdict: "send_back", findings: [{ id: "F1" }, { id: "F1" }] }, "two findings share an id: number each one once"],
  ])("%s", (_, verdict, want) => {
    expect(verdictRefusal(verdict, words)).toBe(want);
  });
});

describe("roundGone", () => {
  const now = Date.parse("2026-10-23T12:00:00Z");
  const at = (msAgo: number) => new Date(now - msAgo).toISOString();
  const H = 3_600_000;
  it.each<[string, keyof typeof ROUND_GRACE, Parameters<typeof roundGone>[0], Parameters<typeof roundGone>[1], boolean]>([
    ["a change's round with no session yet is the sweep's to start", "change", { sessionId: null, createdAt: at(7 * H) }, null, false],
    ["a plan's round with no session a minute on never started", "plan", { sessionId: null, createdAt: at(61_000) }, null, true],
    ["a plan's round with no session inside its minute waits", "plan", { sessionId: null, createdAt: at(30_000) }, null, false],
    ["a live session never lapses", "range", { sessionId: "s", createdAt: at(9 * H), startedAt: at(9 * H) }, { live: true, status: "running" }, false],
    ["a row that ended lapses at once", "change", { sessionId: "s", createdAt: at(60_000) }, { live: false, status: "ended" }, true],
    ["a row that errored lapses at once", "plan", { sessionId: "s", createdAt: at(60_000) }, { live: false, status: "error" }, true],
    ["an errored row its revive is still bringing back waits (AFK-3979)", "change", { sessionId: "s", createdAt: at(60_000) }, { live: false, status: "error", reviving: true }, false],
    ["and waits past its grace while the revive tries", "change", { sessionId: "s", createdAt: at(8 * H), startedAt: at(7 * H) }, { live: false, status: "error", reviving: true }, false],
    ["no row lapses at once", "range", { sessionId: "s", createdAt: at(60_000) }, { live: false, status: null }, true],
    ["a row still claiming to run waits out its grace", "change", { sessionId: "s", createdAt: at(7 * H), startedAt: at(H) }, { live: false, status: "running" }, false],
    ["and lapses past it, timed from its start", "change", { sessionId: "s", createdAt: at(8 * H), startedAt: at(7 * H) }, { live: false, status: "running" }, true],
  ])("%s", (_, kind, round, session, want) => {
    expect(roundGone(round, session, ROUND_GRACE[kind], now)).toBe(want);
  });
});

describe("askRound, every kind's ask (AFK-2558)", () => {
  const ask = { finding: "F1", question: "F1: is it fine as it is?" };
  const ruled = { finding: "F1", ruling: "fine as it is", by: "AFK-1", question: ask.question };

  it("checks the ids the asker named before resolving any ruling", async () => {
    const resolve = vi.fn(async () => [ruled]);
    expect(await askRound([sent(1)], { rulings: [{ finding: "F9", question: "F9?" }] }, by("k1"), resolve)).toMatchObject({ kind: "unknown", unknown: ["F9"] });
    expect(await askRound([r(1, "passed", "k1")], { rulings: [ask] }, by("k1"), resolve)).toMatchObject({ kind: "passed" });
    expect(resolve).not.toHaveBeenCalled();
  });

  it("opens the round with the rulings its kind's resolver came to, and hands back why one can't be", async () => {
    expect(await askRound([sent(1), sent(2), sent(3)], { rulings: [ask] }, by("k1"), async () => [ruled])).toEqual({ kind: "open", round: 4, rulings: [ruled] });
    expect(await askRound([sent(1), sent(2), sent(3)], { rulings: [ask] }, by("k1"), async () => "no answer is recorded")).toBe("no answer is recorded");
    expect(await askRound([sent(1), sent(2), sent(3)], {}, by("k1"), async () => [])).toEqual({ kind: "capped", unruled: [f("F1")], backstop: false });
  });
});

describe("lastRoundWords, where the last round stands (AFK-2558)", () => {
  const change = { name: "Verify", subject: "the branch", passedOn: (p: R) => ` on a different change (${p.key})` };
  const plan = { name: "plan Verify", subject: "the draft", liveTail: ", and its verdict will reach you as a message" };
  it.each<[string, R[], typeof change | typeof plan, string]>([
    ["none", [], change, "no Verify has read it"],
    ["a pass on something else", [r(1, "passed", "k0")], change, "its Verify passed round 1 on a different change (k0), and the branch has changed since"],
    ["a plan's pass", [r(1, "passed", "k0")], plan, "its plan Verify passed round 1, and the draft has changed since"],
    ["a send-back", [sent(2)], plan, "its plan Verify sent round 2 back"],
    ["a lapse", [r(1, "lapsed", "k1")], change, "round 1 ended without a verdict"],
    ["a live round", [r(1, "running", "k1")], plan, "round 1 is under way, and its verdict will reach you as a message"],
  ])("%s", (_, rounds, words, want) => {
    expect(lastRoundWords(rounds, words)).toBe(want);
  });
});
