import { describe, expect, it } from "vitest";
import { addAsset } from "@/lib/store/bound/assets";
import { createProduct } from "@/lib/store/bound/products";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { STORED_FILE_CSP } from "@/lib/stored-file-headers";
import { GET } from "./route";

async function served(name: string, mediaType: string, query = "") {
  const product = await createProduct(`Assets ${Math.random().toString(36).slice(2)}`);
  const todo = await createTodo(product.id, "work", BY_HUMAN);
  const stored = await addAsset({ todoId: todo.id }, { name, mediaType, bytes: Buffer.from("<script>alert(1)</script>") });
  return GET(new Request(`http://x/api/assets/${stored.id}${query}`), { params: Promise.resolve({ id: stored.id }) });
}

/** An attachment never runs as script on the board's origin (AFK-843). */
describe("GET /api/assets/[id]", () => {
  it.each([
    ["page.html", "text/html"],
    ["logo.svg", "image/svg+xml"],
    ["feed.xml", "application/xml"],
    ["app.js", "text/javascript"],
  ])("hands %s over as a download, sandboxed and unsniffed", async (name, type) => {
    const res = await served(name, type);
    expect(res.headers.get("content-disposition")).toBe(`attachment; filename="${name}"`);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe(STORED_FILE_CSP);
  });

  it("keeps plain text inline, sandboxed", async () => {
    const res = await served("notes.txt", "text/plain");
    expect(res.headers.get("content-disposition")).toBe(`inline; filename="notes.txt"`);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe(STORED_FILE_CSP);
  });

  it("keeps a PDF inline, unsniffed and unsandboxed so the browser's viewer opens it", async () => {
    const res = await served("spec.pdf", "application/pdf");
    expect(res.headers.get("content-disposition")).toBe(`inline; filename="spec.pdf"`);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBeNull();
  });

  it("still downloads a PDF on ?download", async () => {
    const res = await served("spec.pdf", "application/pdf", "?download");
    expect(res.headers.get("content-disposition")).toBe(`attachment; filename="spec.pdf"`);
  });
});
