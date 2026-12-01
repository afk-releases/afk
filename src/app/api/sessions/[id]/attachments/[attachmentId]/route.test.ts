import { describe, expect, it } from "vitest";
import { createProduct } from "@/lib/store/bound/products";
import { addSessionAttachment, createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { STORED_FILE_CSP } from "@/lib/stored-file-headers";
import { GET } from "./route";

async function served(name: string, mediaType: string) {
  const product = await createProduct(`Attach ${Math.random().toString(36).slice(2)}`);
  const todo = await createTodo(product.id, "work", BY_HUMAN);
  const session = await createSession("todo", todo.id, "Do", "do");
  const ref = await addSessionAttachment(session.id, { name, mediaType, bytes: Buffer.from("<svg onload=alert(1)/>") });
  return GET(new Request(`http://x/api/sessions/${session.id}/attachments/${ref.id}`), {
    params: Promise.resolve({ id: session.id, attachmentId: ref.id }),
  });
}

/** A message's attachment never runs as script on the board's origin (AFK-843). */
describe("GET /api/sessions/[id]/attachments/[attachmentId]", () => {
  it("hands an SVG over as a download, sandboxed and unsniffed", async () => {
    const res = await served("x.svg", "image/svg+xml");
    expect(res.headers.get("content-disposition")).toBe(`attachment; filename="x.svg"`);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe(STORED_FILE_CSP);
  });

  it("keeps a screenshot inline", async () => {
    const res = await served("shot.png", "image/png");
    expect(res.headers.get("content-disposition")).toBe(`inline; filename="shot.png"`);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe(STORED_FILE_CSP);
  });
});
