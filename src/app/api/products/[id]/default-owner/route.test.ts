import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAccount, defaultAccount, setAccountHolder, setAccountShare } from "@/lib/store/bound/accounts";
import { createClient } from "@/lib/store/bound/clients";
import { createProduct, getProduct, getTodo } from "@/lib/store/bound/products";
import { listSettingWrites } from "@/lib/store/bound/people";
import { grantRole } from "@/lib/store/bound/roles";
import { createSession } from "@/lib/store/bound/sessions";
import { createTodo } from "@/lib/store/bound/todo-writes";
import { API_ROUTES } from "@/lib/route-manifest";
import { PERSON_HEADER } from "@/lib/sign-in";
import { signInOnHub } from "@/lib/hub-sign-in";
import { GET, PUT } from "./route";

/*
 * A product's default owner's route (AFK-13838): an Admin of the product's
 * alone, as the Security lead's term asks (AFK-13817), naming only someone
 * who steers there; it counts what a pick would move, moves it, and records
 * who chose whom.
 */

const g = globalThis as unknown as { __afkSignIns?: Map<string, unknown> };
let iss = "";

beforeEach(() => {
  g.__afkSignIns?.clear();
  iss = `https://idp-${Math.random().toString(36).slice(2)}.example`;
  vi.stubEnv("AFK_HUB", "1");
  vi.stubEnv("AFK_OIDC_ISSUER", iss);
  vi.stubEnv("AFK_HUB_ADMINS", JSON.stringify([{ subject: "ada" }]));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

async function board() {
  const product = await createProduct(`Default ${Math.random().toString(36).slice(2)}`);
  const signIn = async (subject: string, name: string) => {
    const p = await signInOnHub({ issuer: iss, subject, name, email: null, groups: [] });
    return { id: p.id, name: p.name };
  };
  const [ada, sam, tom] = await Promise.all([signIn("ada", "Ada Okafor"), signIn("sam", "Sam Okafor"), signIn("tom", "Tom Reed")]);
  await grantRole({ personId: sam.id, scope: { kind: "product", id: product.id }, role: "member", by: ada });
  await grantRole({ personId: tom.id, scope: { kind: "product", id: product.id }, role: "viewer", by: ada });
  return { product, ada, sam, tom };
}

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const put = (id: string, body: unknown, by: string) =>
  PUT(new Request(`http://afk/api/products/${id}/default-owner`, { method: "PUT", headers: { [PERSON_HEADER]: `person:${by}` }, body: JSON.stringify(body) }), ctx(id));
const get = (id: string) => GET(new Request(`http://afk/api/products/${id}/default-owner`), ctx(id));

describe("PUT and GET /api/products/[id]/default-owner (AFK-13838)", () => {
  it("is an Admin of the product's, both ways", () => {
    expect(API_ROUTES["/api/products/[id]/default-owner"]).toEqual({
      GET: { need: "admin", where: { at: "product", param: "id" }, rows: "scope" },
      PUT: { need: "admin", where: { at: "product", param: "id" } },
    });
  });

  it("counts what a pick would move, moves it, and records who chose whom", async () => {
    const { product, ada, sam } = await board();
    const role = await createSession("product", product.id, "Tech lead", "tech_lead");
    const finding = await createTodo(product.id, "Finding", { creator: "agent", sessionId: role.id });
    expect(await (await get(product.id)).json()).toEqual({ owner: null, unowned: { todos: 1, sessions: 1 } });

    const res = await put(product.id, { personId: sam.id }, ada.id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ owner: sam, moved: { todos: 1, sessions: 1 } });
    expect((await getProduct(product.id))?.defaultOwner).toEqual(sam);
    expect((await getTodo(finding.id))?.owner).toEqual(sam);
    expect(await (await get(product.id)).json()).toEqual({ owner: sam, unowned: { todos: 0, sessions: 0 } });
    const written = (await listSettingWrites()).find((w) => w.what === "product.default_owner" && w.scope === `product:${product.id}`);
    expect(written).toMatchObject({ person: { id: ada.id }, value: { personId: sam.id } });
  });

  it("says how many live sessions would wait where the product's subscription doesn't serve the person picked (AFK-1053)", async () => {
    const tag = Math.random().toString(36).slice(2);
    const client = await createClient(`Held ${tag}`);
    const product = await createProduct(`Held ${tag}`, { clientId: client.id });
    const ada = { id: (await signInOnHub({ issuer: iss, subject: "ada", name: "Ada Okafor", email: null, groups: [] })).id, name: "Ada Okafor" };
    const sam = { id: (await signInOnHub({ issuer: iss, subject: "sam", name: "Sam Okafor", email: null, groups: [] })).id, name: "Sam Okafor" };
    await grantRole({ personId: sam.id, scope: { kind: "product", id: product.id }, role: "member", by: ada });
    const seat = await createAccount(`Seat ${tag}`, `/tokens/seat-${tag}`, { provider: "kiro", providerSettings: { region: "eu-central-1" } });
    await setAccountShare(seat.id, client.id, 1);
    await setAccountHolder(seat.id, ada);
    // The store's own default subscription, below every client's pool, is Ada's too.
    await setAccountHolder((await defaultAccount()).id, ada);
    // A live role session, and a live Do on a finding nobody owns: both would move to Sam.
    const role = await createSession("product", product.id, "Tech lead", "tech_lead");
    const finding = await createTodo(product.id, "Finding", { creator: "agent", sessionId: role.id });
    await createSession("todo", finding.id, "Do", "do");
    const picked = async (id: string) =>
      (await (await GET(new Request(`http://afk/api/products/${product.id}/default-owner?personId=${id}`), ctx(product.id))).json()) as { held?: unknown };
    expect((await picked(sam.id)).held).toEqual({ sessions: 2, why: expect.stringMatching(/ is Ada Okafor's subscription, and Sam Okafor owns this work$/) });
    expect((await picked(ada.id)).held).toBeNull();
    // Without a pick it says nothing of accounts.
    expect("held" in ((await (await get(product.id)).json()) as object)).toBe(false);
  });

  it("refuses a person who can't steer there, and one nobody knows, writing nothing", async () => {
    const { product, ada, tom } = await board();
    const viewer = await put(product.id, { personId: tom.id }, ada.id);
    expect(viewer.status).toBe(400);
    expect((await viewer.json()).error).toBe(`Tom Reed can only read ${product.name}`);
    expect((await put(product.id, { personId: "nobody-known" }, ada.id)).status).toBe(400);
    expect((await put(product.id, { who: "?" }, ada.id)).status).toBe(400);
    expect((await getProduct(product.id))?.defaultOwner).toBeNull();
  });

  it("answers 404 for a product that isn't there", async () => {
    const { ada } = await board();
    expect((await get("no-such-product")).status).toBe(404);
    expect((await put("no-such-product", { personId: null }, ada.id)).status).toBe(404);
  });
});
