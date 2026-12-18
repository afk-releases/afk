import { describe, expect, it, vi } from "vitest";

/**
 * AFK-14487: a managed product's `publish` use, the one connection its
 * artefacts are published through. Only the client's Admin or an Admin at
 * All clients sets, changes or stops it, a Confluence connection of the
 * client alone, and the settings-write record holds it before and after.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-product-publish-use-"));
});

vi.mock("@/lib/shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("@/lib/store/bound/clients")), ...(await import("@/lib/store/bound/products")), ...(await import("@/lib/store/bound/connections")) };
const { clientConnectionViews, connectClient } = await import("@/lib/connections/connect");
const { PERSON_HEADER } = await import("@/lib/sign-in");
const { SIGHT_HEADER } = await import("@/lib/access");
const { listSettingWrites } = await import("@/lib/store/bound/people");
const { GET, POST } = await import("./route");
const one = await import("./[connectionId]/route");

const tag = () => Math.random().toString(36).slice(2, 8);
const at = (id: string) => ({ params: Promise.resolve({ id }) });
const atUse = (id: string, connectionId: string) => ({ params: Promise.resolve({ id, connectionId }) });

/** A person whose roles the proxy names: an Admin at All clients where none are given. */
const person = (sight?: { clients?: Record<string, string>; products?: Record<string, string> }): Record<string, string> => ({
  [PERSON_HEADER]: "person:jo",
  ...(sight ? { [SIGHT_HEADER]: JSON.stringify({ all: null, clients: sight.clients ?? {}, products: sight.products ?? {} }) } : {}),
});
const post = (id: string, body: Record<string, unknown>, headers: Record<string, string>) => POST(new Request("http://afk.test/c", { method: "POST", headers, body: JSON.stringify(body) }), at(id));
const stop = (id: string, useId: string, headers: Record<string, string>) => one.DELETE(new Request("http://afk.test/c", { method: "DELETE", headers }), atUse(id, useId));
const errorOf = async (res: Response) => [res.status, ((await res.json()) as { error: string }).error];

/** A client with two Confluence connections and a Jira one, and a managed product of its. */
async function fixture() {
  const client = await db.createClient(`Acme ${tag()}`);
  const key = { credential: { value: "service: afk-acme" }, lapsesAt: "2027-02-03" };
  const wiki = await connectClient(client.id, { tool: "confluence", reach: "acme.atlassian.net", ...key }, { personId: null });
  const other = await connectClient(client.id, { tool: "confluence", reach: "globex.atlassian.net", ...key }, { personId: null });
  const jira = await connectClient(client.id, { tool: "jira", reach: "acme.atlassian.net", ...key }, { personId: null });
  const product = (await db.getProduct((await db.createProduct(`Shop ${tag()}`, { clientId: client.id })).id))!;
  return { client, wiki, other, jira, product };
}

const publishOf = async (productId: string) => (await db.publishUseOf(productId))?.use ?? null;
const writesOf = async (productId: string) => (await listSettingWrites(50)).filter((w) => w.scope === `product:${productId}` && (w.value as { purpose?: string }).purpose === "publish");

describe("a managed product's publish use (AFK-14487)", () => {
  it("is set by the client's Admin on a Confluence connection of the client, named alone, and recorded before and after", async () => {
    const { client, wiki, other, product } = await fixture();
    const admin = person({ clients: { [client.id]: "admin" } });
    const made = await post(product.id, { purpose: "publish", connectionId: wiki.id }, admin);
    expect(made.status).toBe(201);
    const use = (await publishOf(product.id))!;
    expect(use).toMatchObject({ connectionId: wiki.id, purpose: "publish", scope: "acme.atlassian.net" });
    const view = ((await made.json()) as { connections: { purpose: string; act: string }[] }).connections.find((c) => c.purpose === "publish");
    expect(view?.act).toBe("publishes artefacts to acme.atlassian.net");
    // The client's Settings word it on the connection's row apart from a wiki or read use, and keep it from Disconnect.
    const row = (await clientConnectionViews(client.id)).find((c) => c.id === wiki.id)!;
    expect(row.uses.map((u) => `${u.productName} ${u.words}`)).toEqual([`${product.name} publishes artefacts here`]);
    expect(row.inUse).toBe(`${product.name} publishes artefacts through it. Stop that use in the product's Settings before you disconnect this one.`);

    // Changed to another connection: one use still, the record holding both.
    expect((await post(product.id, { purpose: "publish", connectionId: other.id }, admin)).status).toBe(201);
    const now = (await publishOf(product.id))!;
    expect(now).toMatchObject({ connectionId: other.id, scope: "globex.atlassian.net" });
    const [changed, first] = await writesOf(product.id);
    expect(first.value).toMatchObject({ before: null, after: { connection: wiki.id, place: "acme.atlassian.net" } });
    expect(changed.value).toMatchObject({ before: { use: use.id, connection: wiki.id, place: "acme.atlassian.net" }, after: { connection: other.id, place: "globex.atlassian.net" } });

    // An Admin at All clients stops it, recorded with what stood before.
    expect((await stop(product.id, now.id, person())).status).toBe(200);
    expect(await publishOf(product.id)).toBeNull();
    expect((await listSettingWrites(5)).find((w) => w.scope === `product:${product.id}`)).toMatchObject({ what: "product.connection.stop", value: { before: { purpose: "publish", place: "globex.atlassian.net" } } });
  });

  it("refuses an Admin of the product alone, at the set and at the stop", async () => {
    const { client, wiki, product } = await fixture();
    const productAdmin = person({ clients: { [client.id]: "member" }, products: { [product.id]: "admin" } });
    expect(await errorOf(await post(product.id, { purpose: "publish", connectionId: wiki.id }, productAdmin))).toEqual([403, expect.stringMatching(/Only an Admin of the client, or an Admin at All clients/)]);
    expect(await publishOf(product.id)).toBeNull();
    expect((await post(product.id, { purpose: "publish", connectionId: wiki.id }, person())).status).toBe(201);
    const use = (await publishOf(product.id))!;
    expect(await errorOf(await stop(product.id, use.id, productAdmin))).toEqual([403, expect.stringMatching(/Only an Admin of the client/)]);
    expect(await publishOf(product.id)).not.toBeNull();
  });

  it("refuses a connection that isn't Confluence, one of another client's, and a product another team runs", async () => {
    const { jira, product } = await fixture();
    const elsewhere = await fixture();
    expect(await errorOf(await post(product.id, { purpose: "publish", connectionId: jira.id }, person()))).toEqual([409, expect.stringMatching(/isn't a Confluence connection/)]);
    expect(await errorOf(await post(product.id, { purpose: "publish", connectionId: elsewhere.wiki.id }, person()))).toEqual([409, "No such connection on this client."]);
    const theirs = (await db.getProduct((await db.createProduct(`Theirs ${tag()}`, { managed: false, clientId: elsewhere.client.id })).id))!;
    expect(await errorOf(await post(theirs.id, { purpose: "publish", connectionId: elsewhere.wiki.id }, person()))).toEqual([409, expect.stringMatching(/afk publishes only a managed product's artefacts/)]);
    expect(await publishOf(product.id)).toBeNull();
  });

  it("offers a managed product's Admin the client's Confluence connections to pick from", async () => {
    const { wiki, jira, product } = await fixture();
    const read = (await (await GET(new Request("http://afk.test/c", { headers: person() }), at(product.id))).json()) as { choices: { id: string }[] };
    expect(read.choices.map((c) => c.id)).toEqual(expect.arrayContaining([wiki.id]));
    expect(read.choices.map((c) => c.id)).not.toContain(jira.id);
  });
});
