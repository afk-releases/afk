import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createCredential, credentialsForProductJob, getCredential, lapseTodoCredentials } from "@/lib/store/bound/credentials";
import { createProduct } from "@/lib/store/bound/products";
import { createTodo, setTodoState } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN, BY_PLATFORM } from "@/lib/domain/todos";
import { writeNewCredential } from "@/lib/credential-files";
import { DELETE, PATCH } from "./route";

/**
 * AFK-11139: a row retired at its last open todo's close keeps its key, so a
 * person's Change reach re-aims it at new work and revives it, Replace file
 * rewrites it, and Remove takes it and its key away.
 */
describe("PATCH and DELETE on a retired credential", () => {
  it("revives it on a change of reach, rewrites its key, and removes it", async () => {
    const product = await createProduct(`Retired ${Math.random().toString(36).slice(2)}`);
    const todo = await createTodo(product.id, "the work it was for", BY_HUMAN);
    const next = await createTodo(product.id, "new work", BY_HUMAN);
    const file = writeNewCredential(product.slug, "REHEARSAL_KEY", "sk-never-shown-11139", mkdtempSync(path.join(tmpdir(), "afk-retired-")));
    const key = await createCredential({ productId: product.id }, "REHEARSAL_KEY", ["do"], file, [todo.id]);
    await setTodoState(BY_PLATFORM, todo.id, "closed", "done");
    await lapseTodoCredentials(todo.id);
    expect((await getCredential(key.id))!.retiredAt).not.toBeNull();
    const url = `http://afk/api/products/${product.id}/credentials/${key.id}`;
    const params = { params: Promise.resolve({ id: product.id, credentialId: key.id }) };
    const patch = (body: unknown) => PATCH(new Request(url, { method: "PATCH", body: JSON.stringify(body) }), params);

    const res = await patch({ todos: [next.ref] });
    expect(res.status).toBe(200);
    expect((await res.json()).credentials).toEqual([expect.objectContaining({ id: key.id, todos: [next.ref], retiredAt: null, retired: false })]);
    expect((await credentialsForProductJob(product.id, "do", next.id)).map((c) => c.id)).toEqual([key.id]);

    expect((await patch({ content: "sk-another-fake" })).status).toBe(200);
    expect(readFileSync(file, "utf8")).toBe("sk-another-fake");

    expect((await DELETE(new Request(url, { method: "DELETE" }), params)).status).toBe(200);
    expect(await getCredential(key.id)).toBeNull();
    expect(existsSync(file)).toBe(false);
  });
});
