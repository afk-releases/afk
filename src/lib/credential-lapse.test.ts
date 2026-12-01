import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createCredential, credentialsForSession, getCredential } from "@/lib/store/bound/credentials";
import { listSettingWrites } from "@/lib/store/bound/people";
import { createProduct } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { writeNewCredential } from "./credential-files";
import { toCredentialViews } from "./credential-view";
// Leaves the close hook on `globalThis`, as the server's boot does.
import "./session-manager";

/**
 * AFK-11139: a todo's reach on a key lapses at its close, through the seam
 * every close comes through, and a reopen doesn't bring it back. The last
 * open todo's close retires the row, which reaches nothing and keeps its key
 * until a person removes it or the ops manager retires it.
 */

async function board() {
  const product = await createProduct(`Lapse ${Math.random().toString(36).slice(2)}`);
  const first = await createTodo(product.id, "Stand the rehearsal up", BY_HUMAN);
  const second = await createTodo(product.id, "Take the rehearsal down", BY_HUMAN);
  const file = writeNewCredential(product.slug, "REHEARSAL_KEY", "sk-never-shown-11139", mkdtempSync(path.join(tmpdir(), "afk-lapse-")));
  const key = await createCredential({ productId: product.id }, "REHEARSAL_KEY", ["do"], file, [first.id, second.id]);
  const handed = async (todoId: string) =>
    (await credentialsForSession((await createSession("todo", todoId, "Do", "do")).id))?.credentials.map((c) => c.envVar);
  return { product, first, second, file, key, handed };
}

describe("a todo's reach on a key at its close", () => {
  it("takes the closed todo off the row, and a reopen doesn't put it back (criteria 1 and 2)", async () => {
    const w = await board();
    expect(await w.handed(w.first.id)).toEqual(["REHEARSAL_KEY"]);
    await setTodoState(BY_PLATFORM, w.first.id, "closed", "done");
    expect(await getCredential(w.key.id)).toMatchObject({ todos: [w.second.id], retiredAt: null });

    await setTodoState(BY_PLATFORM, w.first.id, "open", "done", null, null, false);
    expect((await getCredential(w.key.id))!.todos).toEqual([w.second.id]);
    expect(await w.handed(w.first.id)).toEqual([]);
    expect(await w.handed(w.second.id)).toEqual(["REHEARSAL_KEY"]);
    expect(existsSync(w.file)).toBe(true);

    const [write] = (await listSettingWrites(500)).filter((x) => x.scope === `product:${w.product.id}`);
    expect(write).toMatchObject({ person: null, what: "product.credential.update" });
    expect(write.value).toEqual({ id: w.key.id, envVar: "REHEARSAL_KEY", action: "lapsed at close", by: "afk", todo: w.first.ref });
  });

  it("retires the row at its last todo's close: it reaches nothing, keeps its key, and the card reads it retired (criteria 2 and 3)", async () => {
    const w = await board();
    await setTodoState(BY_PLATFORM, w.first.id, "closed", "done");
    await setTodoState(BY_PLATFORM, w.second.id, "closed", "wont_do");
    const row = (await getCredential(w.key.id))!;
    expect(row.todos).toEqual([w.second.id]);
    expect(row.retiredAt).not.toBeNull();
    expect(row.jobs).toEqual(["do"]);
    expect(existsSync(w.file)).toBe(true);

    await setTodoState(BY_PLATFORM, w.second.id, "open", "done", null, null, false);
    expect(await w.handed(w.second.id)).toEqual([]);
    const [view] = await toCredentialViews([(await getCredential(w.key.id))!]);
    expect(view).toMatchObject({ envVar: "REHEARSAL_KEY", todos: [w.second.ref], retired: true });

    const [write] = (await listSettingWrites(500)).filter((x) => x.scope === `product:${w.product.id}`);
    expect(write.value).toMatchObject({ action: "retired at close", by: "afk", todo: w.second.ref });
  });

  it("retires a row whose other todos had already closed, leaving every todo on it", async () => {
    const w = await board();
    // A row naming a todo that closed before AFK-11139, so never lapsed: named after its close.
    const before = await createTodo(w.product.id, "Rehearse the move", BY_HUMAN);
    await setTodoState(BY_PLATFORM, before.id, "closed", "done");
    const row = await createCredential({ productId: w.product.id }, "OLD_KEY", ["do"], w.file + "-old", [before.id, w.second.id]);
    await setTodoState(BY_PLATFORM, w.second.id, "closed", "done");
    expect(await getCredential(row.id)).toMatchObject({ todos: [before.id, w.second.id], retiredAt: expect.any(String) });
  });

  it("leaves a row that never named the todo alone", async () => {
    const w = await board();
    const other = await createTodo(w.product.id, "Unrelated work", BY_HUMAN);
    await setTodoState(BY_PLATFORM, other.id, "closed", "done");
    expect((await getCredential(w.key.id))!.todos).toEqual([w.first.id, w.second.id]);
  });
});
