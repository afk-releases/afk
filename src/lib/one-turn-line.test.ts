import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKFILL_RANK, CLI_PEAK_BYTES, lineCeiling, lineDeps, lineLoad, ONE_TURN_RANK, takePlace, UNREAD_AT_ONCE } from "./one-turn-line";
import { CLONE_BYTES, UPLOAD_PACKS_AT_ONCE } from "./git-remote-types";
import { MEMORY_ALERT_PCT } from "./cgroup-memory";

/** afk's one-turn line (AFK-8989): every one-turn CLI on the server, let in by the container's memory. */

const GiB = 2 ** 30;
const tick = () => new Promise((r) => setTimeout(r, 0));
const read = lineDeps.memory;

/** A container of `max` whose working set reads `bytes`. */
const container = (max: number | null, bytes = 2 * GiB) => {
  lineDeps.memory = async () => ({ bytes, max });
};

afterEach(() => {
  lineDeps.memory = read;
  vi.useRealTimers();
});

describe("afk's one-turn line", () => {
  it("lets in as many as the container's alert line, less the git remote's slots full of clones, holds at each CLI's peak", async () => {
    // An 8 GiB leader at 2 GiB: its alert line less six clones leaves room for this many Claude Code CLIs.
    container(8 * GiB);
    const room = lineCeiling(8 * GiB) - 2 * GiB;
    expect(lineCeiling(8 * GiB)).toBe((8 * GiB * MEMORY_ALERT_PCT) / 100 - UPLOAD_PACKS_AT_ONCE * CLONE_BYTES);
    const fit = Math.floor(room / CLI_PEAK_BYTES.claude);
    const held = await Promise.all(Array.from({ length: fit }, () => takePlace("claude", 2)));
    let next = false;
    const waiting = takePlace("claude", 2).then((release) => ((next = true), release));
    await tick();
    expect(next).toBe(false);
    expect(lineLoad()).toEqual({ running: fit, waiting: 1 });
    // Past the room it waits, never fails, and goes in once a place frees.
    held[0]!();
    (await waiting)!();
    expect(next).toBe(true);
    for (const release of held.slice(1)) release!();
    expect(lineLoad()).toEqual({ running: 0, waiting: 0 });
  });

  it("counts a Kiro call at its own, larger peak", async () => {
    container(8 * GiB);
    const room = lineCeiling(8 * GiB) - 2 * GiB;
    const held = await Promise.all(Array.from({ length: Math.floor(room / CLI_PEAK_BYTES.kiro) }, () => takePlace("kiro", 2)));
    let next = false;
    const waiting = takePlace("kiro", 2).then((release) => ((next = true), release));
    await tick();
    expect(next).toBe(false);
    held[0]!();
    (await waiting)!();
    for (const release of held.slice(1)) release!();
  });

  it("always runs one, however full the container", async () => {
    container(4 * GiB, 4 * GiB);
    const one = await takePlace("kiro", 0);
    let two = false;
    const next = takePlace("claude", 0).then((release) => ((two = true), release));
    await tick();
    expect(two).toBe(false);
    one!();
    (await next)!();
    expect(two).toBe(true);
  });

  it(`runs ${UNREAD_AT_ONCE} at once where the container's limit can't be read`, async () => {
    lineDeps.memory = async () => null;
    const held = await Promise.all(Array.from({ length: UNREAD_AT_ONCE }, () => takePlace("claude", 0)));
    let next = false;
    const waiting = takePlace("claude", 0).then((release) => ((next = true), release));
    await tick();
    expect(next).toBe(false);
    held[0]!();
    (await waiting)!();
    held[1]!();
  });

  it("lets a call a session waits on go first, then verdicts, then a todo's readings, then the boot's backfills", async () => {
    lineDeps.memory = async () => null;
    const held = await Promise.all(Array.from({ length: UNREAD_AT_ONCE }, () => takePlace("claude", 0)));
    const order: string[] = [];
    const wait = (rank: number, name: string) => takePlace("claude", rank).then((release) => (order.push(name), release));
    const backfill = wait(BACKFILL_RANK, "backfill");
    const todo = wait(ONE_TURN_RANK["todo-kind"], "todo-kind");
    const rest = wait(ONE_TURN_RANK["rest-verdict"], "rest-verdict");
    const subject = wait(ONE_TURN_RANK["subject-form"], "subject-form");
    const question = wait(ONE_TURN_RANK["question-kind"], "question-kind");
    await tick();
    expect(order).toEqual([]);
    held[0]!();
    (await subject)!();
    (await question)!();
    (await rest)!();
    (await todo)!();
    held[1]!();
    (await backfill)!();
    expect(order).toEqual(["subject-form", "question-kind", "rest-verdict", "todo-kind", "backfill"]);
  });

  it("gives up a place a call's timeout passed first, and lets the next in", async () => {
    lineDeps.memory = async () => null;
    const held = await Promise.all(Array.from({ length: UNREAD_AT_ONCE }, () => takePlace("claude", 0)));
    expect(await takePlace("claude", 0, 20)).toBeNull();
    expect(lineLoad()).toEqual({ running: UNREAD_AT_ONCE, waiting: 0 });
    for (const release of held) release!();
  });

  it("reads the container again while a call waits, since git's children end without telling it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    let bytes = 8 * GiB;
    lineDeps.memory = async () => ({ bytes, max: 8 * GiB });
    const one = await takePlace("claude", 0);
    let two = false;
    const next = takePlace("claude", 0).then((release) => ((two = true), release));
    await vi.advanceTimersByTimeAsync(0);
    expect(two).toBe(false);
    bytes = 2 * GiB;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(two).toBe(true);
    (await next)!();
    one!();
  });

  it("is one line however many bundles load it: a place taken through one copy holds a call from another", async () => {
    vi.resetModules();
    const one = await import("./one-turn-line");
    vi.resetModules();
    const two = await import("./one-turn-line");
    expect(one.takePlace).not.toBe(two.takePlace);
    one.lineDeps.memory = async () => null;
    two.lineDeps.memory = async () => null;
    const held = await Promise.all(Array.from({ length: UNREAD_AT_ONCE }, () => one.takePlace("claude", 0)));
    let ran = false;
    const other = two.takePlace("claude", 0).then((release) => ((ran = true), release));
    await tick();
    expect(ran).toBe(false);
    held[0]!();
    (await other)!();
    expect(ran).toBe(true);
    held[1]!();
  });
});
