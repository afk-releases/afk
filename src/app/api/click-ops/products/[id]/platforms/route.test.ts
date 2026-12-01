import { describe, expect, it } from "vitest";
import { SIGHT_HEADER } from "@/lib/access";
import { PERSON_HEADER } from "@/lib/sign-in";
import { createClient } from "@/lib/store/bound/clients";
import { createProduct } from "@/lib/store/bound/products";
import { putDeclaredPlatform } from "@/lib/store/bound/click-op-platforms";
import type { ClickOpPlatformsView } from "@/lib/domain/click-op-platforms";
import { GET } from "./route";

/**
 * AFK-12454: a client's declaration approved on a sibling product names that
 * product and the session that proposed there only to a reader who sees it;
 * the platform and its hosts show to every reader of the product.
 */
const tag = () => Math.random().toString(36).slice(2, 8);

async function read(productId: string, headers: Record<string, string> = {}): Promise<{ text: string; view: ClickOpPlatformsView }> {
  const res = await GET(new Request(`http://afk.test/api/click-ops/products/${productId}/platforms`, { headers }), { params: Promise.resolve({ id: productId }) });
  expect(res.status).toBe(200);
  const text = await res.text();
  return { text, view: JSON.parse(text) as ClickOpPlatformsView };
}

describe("GET /api/click-ops/products/[id]/platforms", () => {
  it("names a sibling's approver and proposing session only to a reader who sees the sibling", async () => {
    const client = await createClient(`Fixture ${tag()}`);
    const acme = await createProduct(`Acme ${tag()}`, { clientId: client.id });
    const globex = await createProduct(`Globex ${tag()}`, { clientId: client.id });
    await putDeclaredPlatform({
      name: "boxoffice",
      at: { scope: "client", id: client.id },
      signIn: "https://boxoffice.test/sign-in",
      account: { url: "https://boxoffice.test/account", read: { kind: "text", selector: "[data-account]" } },
      signOut: { url: "https://boxoffice.test/sign-out" },
      hosts: [{ host: "boxoffice.test", kind: "own" }],
      why: "Acting on boxoffice",
      proposedBy: "GLX-7",
      approvedByProductId: globex.id,
    });
    const sight = (products: string[]) => ({
      [SIGHT_HEADER]: JSON.stringify({ all: null, clients: {}, products: Object.fromEntries(products.map((id) => [id, "viewer"])) }),
      [PERSON_HEADER]: "person:tom",
    });

    const acmeOnly = await read(acme.id, sight([acme.id]));
    expect(acmeOnly.text).not.toContain(globex.name);
    expect(acmeOnly.text).not.toContain(globex.id);
    expect(acmeOnly.text).not.toContain("GLX-7");
    expect(acmeOnly.view.client!.platforms).toEqual([
      expect.objectContaining({ name: "boxoffice", hosts: [{ host: "boxoffice.test", kind: "own" }], proposedBy: null, approverId: null, approvedBy: null, approvedAt: expect.any(String) }),
    ]);

    const both = await read(acme.id, sight([acme.id, globex.id]));
    expect(both.view.client!.platforms[0]).toMatchObject({ proposedBy: "GLX-7", approverId: globex.id, approvedBy: globex.name });
  });
});
