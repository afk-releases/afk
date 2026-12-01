// First, so a module's own `promisify(execFile)` is of the counted one.
import "./outside-count";
import { describe, expect, it } from "vitest";
import { createProduct, markReadinessChecked } from "./store/bound/products";
import { placeRow } from "./store/bound/roadmap";
import { createTodo } from "./store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "./domain/todos";
import { todoKey } from "./order";
import { nudgeTick, tick } from "./ready-sweep";
import { withRequestNote, type RequestNote } from "./request-note";
import { measure } from "./statement-budget";

const latch = globalThis as unknown as { __afkReadyTicking?: { ticking: boolean } };

/** Until the tick a call set going has ended. */
async function tickEnded() {
  await new Promise((r) => setTimeout(r, 0));
  for (let i = 0; i < 1000 && latch.__afkReadyTicking?.ticking; i++) await new Promise((r) => setTimeout(r, 5));
}

/** A request that sets the sweep going one way or the other and waits for it to end: what its note and its count saw. */
async function requestThat(start: () => void): Promise<{ note: RequestNote; counted: number }> {
  const note: RequestNote = { statements: 0, bytes: null };
  const m = await withRequestNote(note, () =>
    measure(async () => {
      start();
      await tickEnded();
    }),
  );
  return { note, counted: m.count };
}

/**
 * A request that nudges the sweep and doesn't wait on it (AFK-3676) pays
 * nothing of the tick in its count or its route timings' note (AFK-1806),
 * where a bare `void tick()` in its place paid all of it.
 */
describe("nudgeTick", () => {
  it("runs the tick outside the request's note and count, which a bare tick lands in", async () => {
    const p = await createProduct("Nudged");
    const t = await createTodo(p.id, "Queued", BY_HUMAN);
    await markReadinessChecked([t.id]);
    await placeRow(BY_PLATFORM, p.id, todoKey(t.id));
    await tick();

    const bare = await requestThat(() => void tick());
    expect(bare.counted, "a bare tick's statements are the request's").toBeGreaterThan(0);
    expect(bare.note.statements).toBeGreaterThan(0);

    const nudged = await requestThat(() => nudgeTick());
    expect(nudged.counted, "the nudged tick ran, outside the count").toBe(0);
    expect(nudged.note.statements).toBe(0);
  });
});
