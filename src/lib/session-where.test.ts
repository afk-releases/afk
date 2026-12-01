import { describe, expect, it } from "vitest";
import { createClient } from "@/lib/store/bound/clients";
import { createProduct } from "@/lib/store/bound/products";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { BY_HUMAN } from "@/lib/domain/todos";
import { hrefForSession, hrefsForSessions, whereFor } from "@/lib/session-where";

/**
 * How a session link is spelled — the one place that knows, now that the bell
 * renders what the server hands it (TODO-104).
 *
 * The assertions parse the result rather than string-matching it, because the
 * bug this file exists for produced a URL that *looked* right: joining
 * `?session=` onto a todo's page, which already carries `?tab=todos&todo=`,
 * put the second "?" inside the todo ref. `URLSearchParams` is the only reader
 * whose opinion counts, so it is the one asked.
 */
let n = 0;

async function productWithTodo() {
  // A fresh name each time: product names are unique, and the whole file
  // shares one store.
  const product = await createProduct(`afk-${++n}`, { ask: "A code production line" });
  const todo = await createTodo(product.id, "Mobile session navigation issue", BY_HUMAN);
  return { product, todo };
}

/** The params a browser would actually read off the link. */
function paramsOf(href: string): URLSearchParams {
  return new URL(href, "http://localhost").searchParams;
}

describe("hrefForSession", () => {
  // AFK-831: a todo's session is a page of its own, not a pane beside its
  // todo, so a ⌘-click opens it alone. Its place is still its todo's.
  it("lands a todo's session on its own page, its place still its todo", async () => {
    const { todo } = await productWithTodo();
    const session = await createSession("todo", todo.ref, "Do the todo");

    const href = (await hrefForSession(session))!;
    expect(href).toBe(`/sessions/${session.id}`);
    expect((await hrefsForSessions([session])).get(session.id)).toBe(href);

    // The bell's "which thing" is its todo, on its own page (AFK-833).
    const where = await whereFor(session);
    expect(where.href).toBe(`/todos/${todo.ref}`);
  });

  /* AFK-323: both rungs land on the one Explorations screen — since AFK-829
     at the attachment's own scope, so the link moves the switcher to it. The
     name the bell shows is still the attachment's, because "which session is
     this" is answered by where it belongs. */
  it("lands a product session on Explorations at its product's scope, named", async () => {
    const { product } = await productWithTodo();
    const session = await createSession("product", product.id, "Grill the ask");

    const href = (await hrefForSession(session))!;
    const params = paramsOf(href);
    expect(new URL(href, "http://localhost").pathname).toBe(`/p/${product.slug}/explorations`);
    expect(params.get("session")).toBe(session.id);
    expect((await whereFor(session)).title).toBe(product.name);
    expect((await hrefsForSessions([session])).get(session.id)).toBe(href);
  });

  // AFK-381, AFK-701, AFK-832: a standing role's session is not an
  // exploration; it lands on its manager's own page at the product's scope,
  // where it opens in place.
  it("lands each role's session on its manager's page", async () => {
    const { product } = await productWithTodo();
    for (const [job, tab] of [
      ["product_manager", "product-manager"],
      ["ux_manager", "ux-manager"],
      ["tech_lead", "tech-lead"],
      ["ops_manager", "ops-manager"],
    ] as const) {
      const session = await createSession("product", product.id, "A wake", job);
      const href = (await hrefForSession(session))!;
      const params = paramsOf(href);
      expect(new URL(href, "http://localhost").pathname).toBe(`/p/${product.slug}/${tab}`);
      expect(params.get("session")).toBe(session.id);
      expect((await hrefsForSessions([session])).get(session.id)).toBe(href);
    }
  });

  it("lands a client session on Explorations at its client's scope", async () => {
    const client = await createClient(`Client ${++n}`);
    const session = await createSession("client", client.id, "Capture our engagement notes");

    const href = (await hrefForSession(session))!;
    const params = paramsOf(href);
    expect(new URL(href, "http://localhost").pathname).toBe(`/c/${client.slug}/explorations`);
    expect(params.get("session")).toBe(session.id);
    expect((await whereFor(session)).title).toBe(client.name);
    expect((await hrefsForSessions([session])).get(session.id)).toBe(href);
  });

  it("has nowhere to land when the attachment has no page", async () => {
    const { todo } = await productWithTodo();
    const session = await createSession("todo", todo.ref, "Do the todo");
    // Deleted or unresolvable attachments read "unknown" and lead nowhere;
    // the bell lists them unclickable rather than landing you somewhere else.
    const orphan = { ...session, attachId: "no-such-todo" };

    expect((await whereFor(orphan)).title).toBe("unknown");
    expect(await hrefForSession(orphan)).toBeNull();
    expect((await hrefsForSessions([orphan])).get(orphan.id)).toBeNull();
  });
});
