import { describe, expect, it } from "vitest";
import { isLostTask, mailbox } from "./mailbox";

type Command = { type: "task"; taskId: string; action: string } | { type: "note"; text: string };

let n = 0;
const fresh = () =>
  mailbox<Command>(`test-${n++}`, {
    couldNot: "the peer said it could not",
    timedOut: (action, ms) => `no answer to ${action} in ${ms} ms`,
  });

describe("a dial-out mailbox (AFK-1095)", () => {
  it("answers a task only from the peer it was asked of", async () => {
    const box = fresh();
    const asked = box.ask("a", "copy", 1_000, (taskId) => ({ type: "task", taskId, action: "copy" }));
    const [task] = await box.poll("a", 0);
    expect(task).toMatchObject({ type: "task", action: "copy" });
    const taskId = (task as { taskId: string }).taskId;
    expect(box.answer("b", taskId, { ok: true, result: { from: "b" } })).toBe("not-yours");
    expect(box.answer("a", taskId, { ok: true, result: { from: "a" } })).toBe("taken");
    expect(await asked).toEqual({ from: "a" });
    expect(box.answer("a", taskId, { ok: true })).toBe("unknown");
  });

  it("hands what a peer says of a task it still runs to the asker, from that peer only, until it answers (AFK-2288)", async () => {
    const box = fresh();
    const said: unknown[] = [];
    const asked = box.ask("a", "check", 1_000, (taskId) => ({ type: "task", taskId, action: "check" }), (r) => said.push(r));
    const [task] = await box.poll("a", 0);
    const taskId = (task as { taskId: string }).taskId;
    expect(box.progress("b", taskId, { output: "theirs" })).toBe("not-yours");
    expect(box.progress("a", taskId, { output: "first" })).toBe("taken");
    expect(box.progress("a", taskId, { output: "first\nsecond" })).toBe("taken");
    expect(said).toEqual([{ output: "first" }, { output: "first\nsecond" }]);
    box.answer("a", taskId, { ok: true, result: { done: true } });
    expect(await asked).toEqual({ done: true });
    expect(box.progress("a", taskId, { output: "late" })).toBe("unknown");
    expect(said).toHaveLength(2);
  });

  it("fails a task the peer couldn't do, or didn't answer in time", async () => {
    const box = fresh();
    const refused = box.ask("a", "copy", 1_000, (taskId) => ({ type: "task", taskId, action: "copy" }));
    const [task] = await box.poll("a", 0);
    box.answer("a", (task as { taskId: string }).taskId, { ok: false });
    await expect(refused).rejects.toThrow("the peer said it could not");
    await expect(box.ask("a", "digest", 5, (taskId) => ({ type: "task", taskId, action: "digest" }))).rejects.toThrow("no answer to digest in 5 ms");
  });

  it("holds a poll until it is told something, puts what `more` adds first, and hands each command over once", async () => {
    const box = fresh();
    const polling = box.poll("a", 5_000, async () => []);
    await new Promise((r) => setTimeout(r, 0));
    expect(box.polling()).toEqual(["a"]);
    box.tell("a", { type: "note", text: "hello" });
    expect(await polling).toEqual([{ type: "note", text: "hello" }]);
    expect(box.polling()).toEqual([]);
    box.tell("a", { type: "note", text: "second" });
    expect(await box.poll("a", 0, async () => [{ type: "note", text: "first" }])).toEqual([
      { type: "note", text: "first" },
      { type: "note", text: "second" },
    ]);
    expect(await box.poll("a", 0)).toEqual([]);
  });

  it("fails what a peer held and no longer holds, and nothing it wasn't handed yet", async () => {
    const box = fresh();
    const handed = box.ask("a", "check", 1_000, (taskId) => ({ type: "task", taskId, action: "check" }));
    const [check] = await box.poll("a", 0);
    expect(box.lost("a", new Set([(check as { taskId: string }).taskId]), () => "held")).toEqual({ failed: [], again: [] });
    const queued = box.ask("a", "copy", 1_000, (taskId) => ({ type: "task", taskId, action: "copy" }));
    const other = box.ask("b", "check", 1_000, (taskId) => ({ type: "task", taskId, action: "check" }));
    const [otherCheck] = await box.poll("b", 0);
    box.lost("b", new Set([(otherCheck as { taskId: string }).taskId]), () => "held");
    expect(box.lost("a", new Set(), (action) => `lost the ${action}`).failed.map((t) => t.action)).toEqual(["check"]);
    await expect(handed).rejects.toThrow("lost the check");
    // Lost, not failed: the work it carried says interrupted (AFK-2013).
    expect(isLostTask(await handed.catch((e: unknown) => e))).toBe(true);
    const [task] = await box.poll("a", 0);
    box.answer("a", (task as { taskId: string }).taskId, { ok: true });
    await expect(queued).resolves.toEqual({});
    expect(await box.poll("b", 0)).toEqual([]);
    box.lost("b", new Set(), () => "gone");
    await expect(other).rejects.toThrow("gone");
  });
});

/**
 * An agent that restarts while its poll is held (AFK-1794): the dead
 * instance's poll is never read, so a command handed to it is lost. A hello
 * or a newer poll ends it, handed nothing; a task it took before either is
 * failed by the next poll's list of what the agent holds.
 */
describe.each([
  { peer: "a cell", lost: (action: string) => `the cell's agent restarted before it ran this ${action}, and lost it` },
  { peer: "a Mac", lost: (action: string) => `the Mac's agent restarted before it ran this ${action}, and lost it` },
])("$peer whose agent restarts with a poll held (AFK-1794)", ({ lost }) => {
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const task = (taskId: string): Command => ({ type: "task", taskId, action: "session" });

  it.each([
    { between: "a hello", restart: (box: ReturnType<typeof fresh>) => box.hello("a") },
    { between: "nothing but the new agent's poll", restart: (_box: ReturnType<typeof fresh>) => {} },
  ])("hands nothing to the dead poll, and the task to the new agent, with $between between them", async ({ restart }) => {
    const box = fresh();
    const dead = box.poll("a", 5_000);
    await tick();
    restart(box);
    const live = box.poll("a", 5_000);
    expect(await dead).toEqual([]);
    await tick();
    const asked = box.ask("a", "session", 1_000, task);
    const [handed] = await live;
    expect(handed).toMatchObject({ type: "task", action: "session" });
    expect(box.answer("a", (handed as { taskId: string }).taskId, { ok: true, result: { ran: true } })).toBe("taken");
    expect(await asked).toEqual({ ran: true });
    expect(box.polling()).toEqual([]);
  });

  it("hands the new agent a task the dead poll took before the hello, ahead of what was queued since (AFK-4589)", async () => {
    const box = fresh();
    const dead = box.poll("a", 5_000);
    await tick();
    const asked = box.ask("a", "session", 1_000, task);
    const [took] = await dead;
    box.hello("a");
    const kept = box.ask("a", "copy", 1_000, (taskId) => ({ type: "task", taskId, action: "copy" }));
    // The new agent's first poll holds nothing: the session it never saw goes again, first, and nothing fails.
    const judged = box.lost("a", new Set(), lost);
    expect(judged.failed).toEqual([]);
    expect(judged.again.map((t) => t.action)).toEqual(["session"]);
    const [session, copy] = await box.poll("a", 0);
    expect(session).toEqual(took);
    expect(copy).toMatchObject({ action: "copy" });
    // A task the agent holds as it polls is left to finish.
    const holding = new Set([session, copy].map((c) => (c as { taskId: string }).taskId));
    expect(box.lost("a", holding, lost)).toEqual({ failed: [], again: [] });
    box.answer("a", (copy as { taskId: string }).taskId, { ok: true });
    await expect(kept).resolves.toEqual({});
    // Held once and gone now, the session was lost to a restart.
    expect(box.lost("a", new Set(), lost).failed.map((t) => t.action)).toEqual(["session"]);
    await expect(asked).rejects.toThrow(lost("session"));
  });

  it("hands a task again each time its answer is lost, until it is held or its time runs out (AFK-4589)", async () => {
    const box = fresh();
    const asked = box.ask("a", "session", 50, task);
    const [first] = await box.poll("a", 0);
    expect(box.lost("a", new Set(), lost).again).toHaveLength(1);
    expect(await box.poll("a", 0)).toEqual([first]);
    expect(box.lost("a", new Set(), lost).again).toHaveLength(1);
    // Its first ask's timeout still stands, whatever the hands since, and its queued command goes nowhere.
    await expect(asked).rejects.toThrow("no answer to session in 50 ms");
    expect(box.lost("a", new Set(), lost)).toEqual({ failed: [], again: [] });
    expect(await box.poll("a", 0)).toEqual([]);
  });

  it("never hands the command of a task already answered or timed out (AFK-4589)", async () => {
    const box = fresh();
    const answered = box.ask("a", "session", 1_000, task);
    const [first] = await box.poll("a", 0);
    box.lost("a", new Set(), lost);
    // The first hand's answer comes late, after the command went back in the queue: nothing runs it again.
    box.answer("a", (first as { taskId: string }).taskId, { ok: true, result: { late: true } });
    expect(await answered).toEqual({ late: true });
    const timedOut = box.ask("a", "copy", 10, (taskId) => ({ type: "task", taskId, action: "copy" }));
    await expect(timedOut).rejects.toThrow("no answer to copy in 10 ms");
    box.tell("a", { type: "note", text: "kept" });
    expect(await box.poll("a", 0)).toEqual([{ type: "note", text: "kept" }]);
  });
});
