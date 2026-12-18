import { describe, expect, it, vi } from "vitest";

/**
 * AFK-13709: a proof's steps on staging's fixture board bind an unmanaged
 * fixture product to a connection its client already holds, at a place
 * inside its reach, and change or stop only a use they added.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-product-connections-route-"));
});

vi.mock("@/lib/shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("@/lib/store/bound/clients")), ...(await import("@/lib/store/bound/products")), ...(await import("@/lib/store/bound/connections")) };
const { connectClient, useConnection } = await import("@/lib/connections/connect");
const { PERSON_HEADER, STEPS_DRIVER } = await import("@/lib/sign-in");
const { PRESSED_BY_HEADER } = await import("@/lib/proof-session");
const { SIGHT_HEADER } = await import("@/lib/access");
const { deleteSetting, setSetting } = await import("@/lib/store/bound/settings");
const { SEED_STAMP_KEY } = await import("@/lib/hub-seed-keep");
const { listSettingWrites } = await import("@/lib/store/bound/people");
const { GET, POST } = await import("./route");
const one = await import("./[connectionId]/route");

const tag = () => Math.random().toString(36).slice(2, 8);
// Steps carrying their session's ref press as Proof session, and the proxy hands on the ref.
const steps = { [PERSON_HEADER]: "person:proof-session", [PRESSED_BY_HEADER]: "AFK-1" };
const at = (id: string) => ({ params: Promise.resolve({ id }) });
const atUse = (id: string, connectionId: string) => ({ params: Promise.resolve({ id, connectionId }) });
const post = (id: string, body: Record<string, unknown>, headers: Record<string, string> = steps) =>
  POST(new Request("http://afk.test/c", { method: "POST", headers, body: JSON.stringify(body) }), at(id));
const patch = (id: string, useId: string, body: Record<string, unknown>) =>
  one.PATCH(new Request("http://afk.test/c", { method: "PATCH", headers: steps, body: JSON.stringify(body) }), atUse(id, useId));
const stop = (id: string, useId: string) => one.DELETE(new Request("http://afk.test/c", { method: "DELETE", headers: steps }), atUse(id, useId));
const errorOf = async (res: Response) => [res.status, ((await res.json()) as { error: string }).error];

/** A fixture client with a Jira connection on its site, and an unmanaged product of its. */
async function fixture() {
  const client = await db.createClient(`Acme ${tag()}`);
  const jira = await connectClient(client.id, { tool: "jira", reach: "acme.atlassian.net", credential: { value: "service: afk-acme" }, lapsesAt: "2027-02-03" }, { personId: null });
  const product = (await db.getProduct((await db.createProduct(`Payments ${tag()}`, { managed: false, clientId: client.id })).id))!;
  return { client, jira, product };
}

const addedByOf = async (res: Response) => ((await res.json()) as { connections: { id: string; addedBy?: string }[] }).connections.map((c) => c.addedBy ?? null);
const get = (id: string, headers: Record<string, string>) => GET(new Request("http://afk.test/c", { headers }), at(id));

const usesOf = async (productId: string) => (await db.listConnections(productId)).map((u) => `${u.kind} ${u.place}`);

describe("a proof's steps on a fixture product's connections", () => {
  it("bind a tracker use of the client's own connection, marked as the steps', and change and stop it", async () => {
    await setSetting(SEED_STAMP_KEY, "seeded");
    const { jira, product } = await fixture();
    const made = await post(product.id, { connectionId: jira.id, kind: "tracker", place: "acme.atlassian.net/PAY" });
    expect(made.status).toBe(201);
    const use = ((await made.json()) as { connection: { id: string } }).connection;
    expect(await usesOf(product.id)).toEqual(["tracker acme.atlassian.net/PAY"]);
    // The write records the session whose steps pressed it.
    expect((await listSettingWrites(5)).find((w) => w.scope === `product:${product.id}`)).toMatchObject({ what: "product.connection.use", value: { use: use.id, pressedBy: "AFK-1" } });

    expect((await patch(product.id, use.id, { place: "acme.atlassian.net/OPS" })).status).toBe(200);
    expect(await usesOf(product.id)).toEqual(["tracker acme.atlassian.net/OPS"]);
    // A use of the steps' own is replaced by another of the same kind.
    expect((await post(product.id, { connectionId: jira.id, kind: "tracker", place: "acme.atlassian.net/PAY" })).status).toBe(201);
    const [again] = await db.listConnections(product.id);
    expect((await stop(product.id, again.id)).status).toBe(200);
    expect(await usesOf(product.id)).toEqual([]);
  });

  it("send addedBy only to the steps whose ref added the use, matched whole (AFK-13874)", async () => {
    await setSetting(SEED_STAMP_KEY, "seeded");
    const { client, jira, product } = await fixture();
    const made = await post(product.id, { connectionId: jira.id, kind: "tracker", place: "acme.atlassian.net/PAY" });
    // The write's own answer carries no addedBy: the view is everyone's.
    expect(await addedByOf(made)).toEqual([null]);
    // A person's wiki use beside it is sent with none.
    const wiki = await connectClient(client.id, { tool: "confluence", reach: "acme.atlassian.net", credential: { value: "service: afk-acme" }, lapsesAt: "2027-02-03" }, { personId: null });
    await useConnection(product, wiki.id, { kind: "wiki", place: "acme.atlassian.net/DOCS", public: false });
    expect(await addedByOf(await get(product.id, steps))).toEqual(["a proof's steps · AFK-1", null]);
    // Another session's steps, whose ref the first's is a prefix of, a person and a proof's read-only driver are sent none.
    for (const headers of [{ ...steps, [PRESSED_BY_HEADER]: "AFK-12" }, {}, { [PERSON_HEADER]: "driver:stg.afk.example.com" }] as Record<string, string>[]) {
      expect([headers, await addedByOf(await get(product.id, headers))]).toEqual([headers, [null, null]]);
    }
    // A use another session's steps added is never the first's, though its ref starts with the first's.
    const later = (await db.getProduct((await db.createProduct(`Ledger ${tag()}`, { managed: false, clientId: client.id })).id))!;
    const theirs = { ...steps, [PRESSED_BY_HEADER]: "AFK-12" };
    expect((await post(later.id, { connectionId: jira.id, kind: "tracker", place: "acme.atlassian.net/PAY" }, theirs)).status).toBe(201);
    expect([await addedByOf(await get(later.id, steps)), await addedByOf(await get(later.id, theirs))]).toEqual([[null], ["a proof's steps · AFK-12"]]);
    // The tag a person's read leaves is of the answer without addedBy, so the steps read past it.
    const etag = (await get(later.id, {})).headers.get("etag");
    expect(etag).toBeTruthy();
    const again = await get(later.id, { ...theirs, "if-none-match": etag! });
    expect([again.status, await addedByOf(again)]).toEqual([200, ["a proof's steps · AFK-12"]]);
  });

  it("never replace, change or stop a person's use", async () => {
    await setSetting(SEED_STAMP_KEY, "seeded");
    const { jira, product } = await fixture();
    const person = await useConnection(product, jira.id, { kind: "tracker", place: "acme.atlassian.net/PAY", public: false });
    expect(await errorOf(await post(product.id, { connectionId: jira.id, kind: "tracker", place: "acme.atlassian.net/OPS" }))).toEqual([409, expect.stringContaining("is a person's")]);
    expect(await errorOf(await patch(product.id, person.id, { place: "acme.atlassian.net/OPS" }))).toEqual([409, expect.stringContaining("is a person's")]);
    expect(await errorOf(await stop(product.id, person.id))).toEqual([403, expect.stringContaining("a person's use is a person's to stop")]);
    expect(await usesOf(product.id)).toEqual(["tracker acme.atlassian.net/PAY"]);
  });

  it("refuse another client's connection, a place outside the connection's reach, a landing, import or delivery use, and a managed product", async () => {
    await setSetting(SEED_STAMP_KEY, "seeded");
    const { client, jira, product } = await fixture();
    const other = await fixture();
    expect((await post(product.id, { connectionId: other.jira.id, kind: "tracker", place: "acme.atlassian.net/PAY" })).status).toBe(409);
    expect((await post(product.id, { connectionId: jira.id, kind: "tracker", place: "globex.atlassian.net/PAY" })).status).toBe(409);
    for (const body of [{ connectionId: jira.id, purpose: "land", repos: ["acme/api"] }, { connectionId: jira.id, purpose: "import", repos: ["acme/api"] }, { connectionId: jira.id, purpose: "land", kind: "tracker", place: "acme.atlassian.net/PAY" }, { connectionId: jira.id, kind: "deliver", place: "acme-web" }]) {
      expect(await errorOf(await post(product.id, body))).toEqual([403, expect.stringContaining("never a landing, import or delivery use")]);
    }
    const managed = (await db.getProduct((await db.createProduct(`Managed ${tag()}`, { clientId: client.id })).id))!;
    expect(await errorOf(await post(managed.id, { connectionId: jira.id, kind: "tracker", place: "acme.atlassian.net/PAY" }))).toEqual([403, expect.stringContaining("a product afk runs")]);
    expect(await usesOf(product.id)).toEqual([]);
    expect(await usesOf(managed.id)).toEqual([]);
  });

  it("refuse steps whose token carries no session's ref, and every board without the fixture seed's stamp", async () => {
    await setSetting(SEED_STAMP_KEY, "seeded");
    const { jira, product } = await fixture();
    const body = { connectionId: jira.id, kind: "tracker", place: "acme.atlassian.net/PAY" };
    expect(await errorOf(await post(product.id, body, { [PERSON_HEADER]: `${STEPS_DRIVER}stg.afk.example.com` }))).toEqual([403, expect.stringContaining("session's ref")]);
    await deleteSetting(SEED_STAMP_KEY);
    expect(await errorOf(await post(product.id, body))).toEqual([403, expect.stringContaining("fixture seed's stamp")]);
    expect(await usesOf(product.id)).toEqual([]);
    // A person's use is made as before, on any board.
    expect((await post(product.id, body, {})).status).toBe(201);
    expect(await usesOf(product.id)).toEqual(["tracker acme.atlassian.net/PAY"]);
  });
});

/**
 * AFK-14488: on a managed fixture product the steps set and stop a
 * `publish` use alone, through a Confluence connection the same client
 * holds on the fixture Atlassian site the chart names.
 */
describe("a proof's steps on a managed fixture product's publish use", () => {
  /** A fixture client with Confluence connections on the fixture site and off it, a Jira one on it, and a managed product of its. */
  async function managed() {
    await setSetting(SEED_STAMP_KEY, "seeded");
    process.env.AFK_FIXTURE_ATLASSIAN_SITE = "Acme.atlassian.net";
    const client = await db.createClient(`Acme ${tag()}`);
    const key = { credential: { value: "service: afk-acme" }, lapsesAt: "2027-02-03" };
    const wiki = await connectClient(client.id, { tool: "confluence", reach: "acme.atlassian.net", ...key }, { personId: null });
    const off = await connectClient(client.id, { tool: "confluence", reach: "globex.atlassian.net", ...key }, { personId: null });
    const jira = await connectClient(client.id, { tool: "jira", reach: "acme.atlassian.net", ...key }, { personId: null });
    const product = (await db.getProduct((await db.createProduct(`Shop ${tag()}`, { clientId: client.id })).id))!;
    return { client, wiki, off, jira, product };
  }
  const publishOf = async (productId: string) => (await db.publishUseOf(productId))?.use ?? null;

  it("set it through the fixture site's Confluence connection, marked as the steps', recorded with the session's ref, and stop it", async () => {
    const { wiki, product } = await managed();
    const made = await post(product.id, { purpose: "publish", connectionId: wiki.id });
    expect(made.status).toBe(201);
    const use = (await publishOf(product.id))!;
    expect(use).toMatchObject({ connectionId: wiki.id, purpose: "publish", scope: "acme.atlassian.net" });
    expect(await db.listUseIdsAddedBy(product.id, "a proof's steps · AFK-1")).toEqual([use.id]);
    expect((await listSettingWrites(5)).find((w) => w.scope === `product:${product.id}`)).toMatchObject({
      what: "product.connection.use",
      value: { purpose: "publish", before: null, after: { use: use.id, connection: wiki.id }, pressedBy: "AFK-1" },
    });
    // A use of the steps' own is replaced by their next.
    expect((await post(product.id, { purpose: "publish", connectionId: wiki.id })).status).toBe(201);
    const again = (await publishOf(product.id))!;
    expect((await listSettingWrites(5)).find((w) => w.scope === `product:${product.id}`)).toMatchObject({ value: { before: { use: use.id }, pressedBy: "AFK-1" } });
    expect((await stop(product.id, again.id)).status).toBe(200);
    expect(await publishOf(product.id)).toBeNull();
    expect((await listSettingWrites(5)).find((w) => w.scope === `product:${product.id}`)).toMatchObject({ what: "product.connection.stop", value: { use: again.id, pressedBy: "AFK-1" } });
  });

  it("never replace or stop a person's publish use", async () => {
    const { client, wiki, product } = await managed();
    const admin = { [PERSON_HEADER]: "person:jo", [SIGHT_HEADER]: JSON.stringify({ all: null, clients: { [client.id]: "admin" }, products: {} }) };
    expect((await post(product.id, { purpose: "publish", connectionId: wiki.id }, admin)).status).toBe(201);
    const person = (await publishOf(product.id))!;
    expect(await errorOf(await post(product.id, { purpose: "publish", connectionId: wiki.id }))).toEqual([409, expect.stringContaining("publish use is a person's")]);
    expect(await errorOf(await stop(product.id, person.id))).toEqual([403, expect.stringContaining("a person's use is a person's to stop")]);
    expect(await publishOf(product.id)).toMatchObject({ id: person.id });
    expect(await db.listUseIdsAddedBy(product.id, "a proof's steps · AFK-1")).toEqual([]);
  });

  it("refuse a connection off the fixture site, one the client doesn't hold, one that isn't Confluence, and any while the board names no site", async () => {
    const { wiki, off, jira, product } = await managed();
    const other = await managed();
    expect(await errorOf(await post(product.id, { purpose: "publish", connectionId: off.id }))).toEqual([409, expect.stringContaining("isn't on acme.atlassian.net, the fixture Atlassian site")]);
    expect(await errorOf(await post(product.id, { purpose: "publish", connectionId: other.wiki.id }))).toEqual([409, "No such connection on this client."]);
    expect(await errorOf(await post(product.id, { purpose: "publish", connectionId: jira.id }))).toEqual([409, expect.stringContaining("isn't a Confluence connection")]);
    for (const site of ["", undefined]) {
      if (site === undefined) delete process.env.AFK_FIXTURE_ATLASSIAN_SITE;
      else process.env.AFK_FIXTURE_ATLASSIAN_SITE = site;
      expect(await errorOf(await post(product.id, { purpose: "publish", connectionId: wiki.id }))).toEqual([403, expect.stringContaining("names its fixture Atlassian site")]);
    }
    // A real board names none, whatever its environment says.
    process.env.AFK_FIXTURE_ATLASSIAN_SITE = "acme.atlassian.net";
    process.env.AFK_REAL_BOARD = "true";
    try {
      expect(await errorOf(await post(product.id, { purpose: "publish", connectionId: wiki.id }))).toEqual([403, expect.stringContaining("names its fixture Atlassian site")]);
    } finally {
      delete process.env.AFK_REAL_BOARD;
    }
    expect(await publishOf(product.id)).toBeNull();
  });

  it("refuse an unmanaged product, any other use on a managed one, and every board without the fixture seed's stamp", async () => {
    const { client, wiki, product } = await managed();
    const unmanaged = (await db.getProduct((await db.createProduct(`Payments ${tag()}`, { managed: false, clientId: client.id })).id))!;
    expect(await errorOf(await post(unmanaged.id, { purpose: "publish", connectionId: wiki.id }))).toEqual([409, expect.stringContaining("afk publishes only a managed product's artefacts")]);
    expect(await errorOf(await post(product.id, { connectionId: wiki.id, kind: "wiki", place: "acme.atlassian.net/DOCS" }))).toEqual([403, expect.stringContaining("a product afk runs")]);
    await deleteSetting(SEED_STAMP_KEY);
    expect(await errorOf(await post(product.id, { purpose: "publish", connectionId: wiki.id }))).toEqual([403, expect.stringContaining("fixture seed's stamp")]);
    expect([await publishOf(product.id), await usesOf(unmanaged.id)]).toEqual([null, []]);
  });
});
