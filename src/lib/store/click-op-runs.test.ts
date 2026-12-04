import { describe, expect, it } from "vitest";
import { openConnection, openStore, storeOver } from "./index";
import { TEST_DB } from "./test-store";
import { BY_HUMAN } from "../domain/todos";

/**
 * A click op's driver runs (AFK-10220): kept apart from the click op's own
 * column, one live at a time, each write only from the states it may leave,
 * and each line in the order it was added.
 */
async function board() {
  const store = openStore(TEST_DB);
  const product = await store.createProduct("shop");
  const todo = await store.createTodo(product.id, "Make the fixture App", BY_HUMAN);
  return { store, product, todo };
}

const sam = { id: "p-sam", name: "Sam" };

describe("click op runs (AFK-10220)", () => {
  it("starts one run at a time, and another once the first has ended", async () => {
    const { store, todo } = await board();
    const first = await store.startClickOpRun(todo.id, sam);
    expect(first).toMatchObject({ todoId: todo.id, state: "starting", approver: sam, sessionId: null, presses: [] });
    expect(await store.startClickOpRun(todo.id, sam)).toBeNull();
    await store.updateClickOpRun(first!.id, { state: "away", ended: true });
    const second = await store.startClickOpRun(todo.id, { id: null, name: "Jo" });
    expect(second?.id).not.toBe(first!.id);
    expect((await store.listClickOpRuns(todo.id)).map((r) => r.id)).toEqual([second!.id, first!.id]);
  });

  it("finds a run by its session, written once", async () => {
    const { store, product, todo } = await board();
    const run = await store.startClickOpRun(todo.id, sam);
    const session = await store.createSession("product", product.id, "driver");
    const other = await store.createSession("product", product.id, "other");
    await store.setClickOpRunSession(run!.id, session.id);
    await store.setClickOpRunSession(run!.id, other.id);
    expect((await store.clickOpRunOfSession(session.id))?.id).toBe(run!.id);
    expect(await store.clickOpRunOfSession(other.id)).toBeNull();
  });

  it("writes a patch only from the states it may leave, so an ended run stays ended", async () => {
    const { store, todo } = await board();
    const run = (await store.startClickOpRun(todo.id, sam))!;
    const until = "2026-11-26T09:35:00.000Z";
    expect(await store.updateClickOpRun(run.id, { state: "signing_in", signInUntil: until })).toMatchObject({ state: "signing_in", signInUntil: until });
    const stopped = await store.updateClickOpRun(run.id, { state: "stopped", stopped: "you", stoppedBy: { id: "p-sam", name: "Sam" }, signedOut: true, ended: true });
    expect(stopped).toMatchObject({ state: "stopped", stopped: "you", stoppedBy: { id: "p-sam", name: "Sam" }, signedOut: true });
    expect(stopped?.endedAt).not.toBeNull();
    // The driver's own finish, arriving after the Stop, writes nothing.
    expect(await store.updateClickOpRun(run.id, { state: "done", result: "done" })).toBeNull();
    expect((await store.getClickOpRun(run.id))?.state).toBe("stopped");
  });

  it("keeps the time a run first ended where a later write ends it again (AFK-12264)", async () => {
    const conn = openConnection(TEST_DB);
    const store = storeOver(conn);
    const todo = await store.createTodo((await store.createProduct("shop")).id, "Make the fixture App", BY_HUMAN);
    const run = (await store.startClickOpRun(todo.id, sam))!;
    await store.updateClickOpRun(run.id, { state: "stopped", stopped: "you", stoppedBy: sam, ended: true });
    await conn.db.prepare("UPDATE click_op_runs SET ended_at = ? WHERE id = ?").run("2026-11-29T20:12:00.000Z", run.id);
    expect(await store.updateClickOpRun(run.id, { signedOut: true, ended: true }, ["stopped"])).toMatchObject({ signedOut: true, endedAt: "2026-11-29T20:12:00.000Z" });
  });

  it("keeps a device-code run's output, null until written, and an ended run's as it ended (AFK-10227)", async () => {
    const { store, todo } = await board();
    const run = (await store.startClickOpRun(todo.id, sam))!;
    expect(run.output).toBeNull();
    expect(await store.updateClickOpRun(run.id, { state: "doing", output: "one" })).toMatchObject({ output: "one" });
    await store.updateClickOpRun(run.id, { state: "done", output: "one\ntwo", ended: true });
    expect(await store.updateClickOpRun(run.id, { output: "late" })).toBeNull();
    expect((await store.getClickOpRun(run.id))?.output).toBe("one\ntwo");
  });

  it("keeps each line in order, with its still once kept", async () => {
    const { store, todo } = await board();
    const run = (await store.startClickOpRun(todo.id, sam))!;
    await store.addClickOpPress(run.id, { kind: "signed_in", line: "You signed in as fixture-admin" });
    const press = await store.addClickOpPress(run.id, { kind: "press", tool: "browser_click", line: "Pressed Save" });
    await store.setClickOpPressStill(press.id, "asset-1");
    const read = await store.getClickOpRun(run.id);
    expect(read?.presses.map((p) => [p.kind, p.line, p.tool, p.assetId])).toEqual([
      ["signed_in", "You signed in as fixture-admin", null, null],
      ["press", "Pressed Save", "browser_click", "asset-1"],
    ]);
  });

  it("leaves the click op's own column alone", async () => {
    const { store, todo } = await board();
    const before = await store.getTodo(todo.id);
    const run = (await store.startClickOpRun(todo.id, sam))!;
    await store.updateClickOpRun(run.id, { state: "doing", accountFound: "fixture-admin" });
    expect((await store.getTodo(todo.id))?.clickOp).toEqual(before?.clickOp);
  });
});
