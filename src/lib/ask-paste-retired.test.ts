import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createCredential, credentialsForSession, getCredential, lapseTodoCredentials, listCredentials } from "@/lib/store/bound/credentials";
import { listSettingWrites } from "@/lib/store/bound/people";
import { createProduct, getProduct } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import type { AskKeyPaste } from "@/lib/domain/credentials";
import { writeNewCredential } from "./credential-files";
import { credentialOnCard } from "./ask-check-sweep";
import { PasteRefused, storeKey } from "./ask-paste";

/**
 * AFK-11740: a retired row (AFK-11139) reaches no session, so it meets no
 * Do's credential wait and no ask's check, and a key saved into a slot only
 * it matches revives it rather than landing where nothing reads it.
 */

// Products share the test client, so each board's variable is its own.
async function board() {
  const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
  const name = `REHEARSAL_KEY_${tag}`;
  const product = (await getProduct((await createProduct(`Retired ${tag}`)).id))!;
  const todo = await createTodo(product.id, "Stand the rehearsal up", BY_HUMAN);
  const other = await createTodo(product.id, "Take the rehearsal down", BY_HUMAN);
  const dir = mkdtempSync(path.join(tmpdir(), "afk-retired-"));
  const file = writeNewCredential(product.slug, name, "sk-old-11740", dir);
  const row = await createCredential({ productId: product.id }, name, ["do"], file, [todo.id]);
  // The row's last open todo closed: it is retired, keeping its todos, jobs and key.
  await lapseTodoCredentials(todo.id);
  expect((await getCredential(row.id))!.retiredAt).not.toBeNull();
  const slot = (todos: string[]): AskKeyPaste => ({ name, scope: "product", jobs: ["do"], todos });
  const check = { kind: "credential", scope: "product", name } as const;
  const handed = async (todoId: string) =>
    (await credentialsForSession((await createSession("todo", todoId, "Do", "do")).id))?.credentials.map((c) => c.envVar);
  return { product, todo, other, dir, file, row, slot, check, name, handed };
}

describe("a retired credential row", () => {
  it("meets no Do's credential wait on the todo it names", async () => {
    const w = await board();
    expect(await credentialOnCard({ productId: w.product.id, id: w.todo.id }, w.check)).toEqual({ passed: false });
  });

  it("meets no ask's check under a slot it matches exactly", async () => {
    const w = await board();
    const ask = {
      productId: w.product.id,
      hold: "ask" as const,
      askSteps: [{ text: "Paste the key here.", paste: w.slot([w.todo.ref]) }],
      holdAction: null,
      createdAt: new Date(Date.now() - 60 * 60_000).toISOString(),
    };
    expect(await credentialOnCard(ask, w.check)).toEqual({ passed: false });
  });

  it("is revived by a pasted key into a slot only it matches: the key replaced, the row live, recorded naming the paster", async () => {
    const w = await board();
    const person = { id: "person-11740", name: "Pat" };
    await storeKey(w.product, w.slot([w.todo.ref]), "sk-new-11740", { dir: w.dir, by: { person } });
    const after = (await getCredential(w.row.id))!;
    expect(after.retiredAt).toBeNull();
    expect(after).toMatchObject({ jobs: ["do"], todos: [w.todo.id] });
    expect((await listCredentials(w.product.id)).map((c) => c.id)).toEqual([w.row.id]);
    expect(readFileSync(w.file, "utf8")).toBe("sk-new-11740");
    expect(await w.handed(w.todo.id)).toEqual([w.name]);
    expect(await credentialOnCard({ productId: w.product.id, id: w.todo.id }, w.check)).toEqual({ passed: true });
    const [write] = (await listSettingWrites(500)).filter((x) => x.scope === `product:${w.product.id}`);
    expect(write).toMatchObject({ what: "product.credential.update" });
    expect(write.person).toMatchObject({ id: person.id });
    expect(write.value).toEqual({ id: w.row.id, envVar: w.name, action: "revived by paste" });
  });

  it("is revived by a key a click op kept from a page, recorded as the driving session's", async () => {
    const w = await board();
    await storeKey(w.product, w.slot([w.todo.ref]), "sk-kept-11740", { dir: w.dir, by: { person: null, session: "driver-11740" } });
    expect((await getCredential(w.row.id))!.retiredAt).toBeNull();
    const [write] = (await listSettingWrites(500)).filter((x) => x.scope === `product:${w.product.id}`);
    expect(write.person).toBeNull();
    expect(write.value).toEqual({ id: w.row.id, envVar: w.name, action: "revived by keep_from_page", by: { session: "driver-11740" } });
  });

  it("doesn't refuse a slot for another todo: the key goes on a row of its own, and the retired row stays retired", async () => {
    const w = await board();
    await storeKey(w.product, w.slot([w.other.ref]), "sk-other-11740", { dir: w.dir, by: { person: null } });
    const rows = await listCredentials(w.product.id);
    expect(rows).toHaveLength(2);
    const added = rows.find((c) => c.id !== w.row.id)!;
    expect(added).toMatchObject({ envVar: w.name, jobs: ["do"], todos: [w.other.id], retiredAt: null });
    expect((await getCredential(w.row.id))!.retiredAt).not.toBeNull();
    expect(readFileSync(w.file, "utf8")).toBe("sk-old-11740");
  });

  it("refuses the paste, naming the row, where it can't be revived", async () => {
    const w = await board();
    const client = writeNewCredential("client", w.name, "sk-client", w.dir);
    // The client's row gives every Do the variable, so the retired row can't take its reach back.
    await createCredential({ clientId: w.product.clientId }, w.name, ["do"], client);
    const refused = storeKey(w.product, w.slot([w.todo.ref]), "sk-new-11740", { dir: w.dir, by: { person: null } });
    await expect(refused).rejects.toBeInstanceOf(PasteRefused);
    await expect(refused).rejects.toThrow(`${w.name} has a retired row on this product's Credentials card that couldn't be revived`);
    expect((await getCredential(w.row.id))!.retiredAt).not.toBeNull();
  });
});
