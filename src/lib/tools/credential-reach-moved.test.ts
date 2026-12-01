import { describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/** Run once by the next read of a todo: what lands between the tool's read of a row and its write. */
let meanwhile: (() => Promise<unknown>) | null = null;
vi.mock("../store/bound/products", async (original) => {
  const real = await original<typeof import("../store/bound/products")>();
  return {
    ...real,
    getTodo: async (...args: Parameters<typeof real.getTodo>) => {
      const act = meanwhile;
      meanwhile = null;
      await act?.();
      return real.getTodo(...args);
    },
  };
});

const { createCredential, getCredential, lapseTodoCredentials } = await import("@/lib/store/bound/credentials");
const { createProduct } = await import("@/lib/store/bound/products");
const { createSession } = await import("@/lib/store/bound/sessions");
const { createTodo, setTodoState } = await import("@/lib/store/bound/todo-writes");
const { BY_HUMAN, BY_PLATFORM } = await import("@/lib/domain/todos");
const { writeNewCredential } = await import("../credential-files");
const { credentialReachTools } = await import("./credential-reach");

/**
 * AFK-12112: credential_reach writes a row's todos only where the row still
 * names what the call read, so a todo's close landing between the read and
 * the write is never undone, and the ops manager is told to list again.
 */
describe("credential_reach on a row that moves under the call", () => {
  it("refuses a remove, telling the ops manager to list again, where a todo's close lands mid-call", async () => {
    const product = await createProduct(`Moved ${Math.random().toString(36).slice(2)}`);
    const [held, kept, taken] = await Promise.all(["rent the Mac", "move the Mac", "return the Mac"].map((t) => createTodo(product.id, t, BY_HUMAN)));
    const file = writeNewCredential(product.slug, "SCALEWAY_SECRET_KEY", "sk-never-shown-12112", mkdtempSync(path.join(tmpdir(), "afk-moved-")));
    const key = await createCredential({ productId: product.id }, "SCALEWAY_SECRET_KEY", ["do"], file, [held.id, kept.id, taken.id]);
    const ops = await createSession("product", product.id, "Ops manager", "ops_manager");
    const tool = credentialReachTools(product.id, ops.id)[0] as unknown as { run: (args: unknown) => Promise<string> };
    meanwhile = async () => {
      await setTodoState(BY_PLATFORM, held.id, "closed", "done");
      await lapseTodoCredentials(held.id);
    };
    const reaches = { what: "Scaleway project fixture, outside the ladder", delivered_environment: false };
    await expect(tool.run({ action: "remove", variable: "SCALEWAY_SECRET_KEY", todos: [taken.ref], reaches })).rejects.toThrow(
      "SCALEWAY_SECRET_KEY's row changed while this call ran, a todo's close or a person's change, so nothing was changed: `list` again and act on the row as it is now",
    );
    expect(await getCredential(key.id)).toMatchObject({ todos: [kept.id, taken.id], retiredAt: null });
  });
});
