import { describe, expect, it, vi } from "vitest";

/**
 * AFK-11556. A client's connections through one installation of one of
 * afk's Apps are one connection: the fold's clock takes two that AFK-9810's
 * move left (one carrying a product's code, one its issues) into the older,
 * with every use, a key bound to the repos of both and a person's name;
 * a connect to a held installation writes into the connection holding it;
 * and two connections that still share a name are told apart in words.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-same-installation-"));
});

const db = { ...(await import("../store/bound/clients")), ...(await import("../store/bound/products")), ...(await import("../store/bound/connections")), ...(await import("../store/bound/people")) };
const { foldSameInstallations, heldInstallation, unionCredential, sameInstallationsClock } = await import("./same-installation");
const { clientConnectionViews, connectionChoices, apartWords } = await import("./connect");
const { writeConnectionCredential, readConnectionCredential } = await import("./credential");

const tag = () => Math.random().toString(36).slice(2, 8);
let installation = 7_000_000 + Math.floor(Math.random() * 1_000_000);

type Tool = "github" | "github-issues" | "github-app" | "git";

/** A connection of the client's as the move or a connect wrote it, its key written beside it, with no call to GitHub. */
async function connection(clientId: string, o: { tool: Tool; reach: string; installationId: number | null; credential: Record<string, string>; name?: string; identity?: string }) {
  const id = crypto.randomUUID();
  const credentialRef = await writeConnectionCredential(clientId, id, o.credential);
  const identity = { kind: o.tool === "git" ? ("user" as const) : ("app" as const), name: o.identity ?? "afk-reader-test[bot]" };
  const row = (await db.putConnection({ id, clientId, tool: o.tool, reach: o.reach, identity, credentialRef, lapsesAt: null, installationId: o.installationId, name: o.name ?? null }))!.row;
  // Rows a moment apart, so oldest-first is the order they were made in.
  await new Promise((r) => setTimeout(r, 5));
  return row;
}

async function use(connectionId: string, productId: string | null, purpose: "mirror" | "tracker" | "read", scope: string) {
  return (await db.putUse({ id: crypto.randomUUID(), connectionId, productId, purpose, scope, public: false }))!.row;
}

async function world() {
  const client = await db.createClient(`Acme ${tag()}`);
  const product = (await db.getProduct((await db.createProduct(`Payments ${tag()}`, { managed: false, clientId: client.id })).id))!;
  const owner = `acme-${tag()}`;
  return { client, product, owner, inst: ++installation };
}

describe("the fold of connections sharing an installation", () => {
  it("folds a product's code and issues connections through the reader App into the older, with every use and both binds' repos", async () => {
    const { client, product, owner, inst } = await world();
    const code = await connection(client.id, { tool: "github", reach: owner, installationId: inst, credential: { installationId: String(inst), owner, repos: `${owner}/api` } });
    const issues = await connection(client.id, { tool: "github-issues", reach: owner, installationId: inst, name: "Acme's issues", credential: { installationId: String(inst), owner, repos: `${owner}/api, ${owner}/web` } });
    const reads = await use(code.id, product.id, "mirror", `${owner}/api`);
    const files = await use(issues.id, product.id, "tracker", `${owner}/api`);

    expect(await foldSameInstallations()).toBeGreaterThanOrEqual(1);

    const rows = await db.listClientConnections(client.id);
    expect(rows).toHaveLength(1);
    const [one] = rows;
    expect(one).toMatchObject({ tool: "github", reach: owner, installationId: inst, name: "Acme's issues", identity: code.identity, checkedAt: code.checkedAt });
    expect(await readConnectionCredential(one.credentialRef)).toEqual({ installationId: String(inst), owner, repos: `${owner}/api, ${owner}/web` });
    // Both uses go through it now, as they were.
    const uses = (await db.listUses(client.id)).map((u) => ({ id: u.id, connectionId: u.connectionId, purpose: u.purpose, productId: u.productId }));
    expect(uses.sort((a, b) => a.purpose.localeCompare(b.purpose))).toEqual([
      { id: reads.id, connectionId: one.id, purpose: "mirror", productId: product.id },
      { id: files.id, connectionId: one.id, purpose: "tracker", productId: product.id },
    ]);
    // The keys the folded rows held are gone.
    await expect(readConnectionCredential(code.credentialRef)).rejects.toThrow("can't be read");
    await expect(readConnectionCredential(issues.credentialRef)).rejects.toThrow("can't be read");
    // The Connections card shows one row, holding both uses.
    const [view] = await clientConnectionViews(client.id);
    expect(view.uses.map((u) => u.words).sort()).toEqual(["files in api", "reads api"]);
    expect(view.kinds).toEqual(["code", "tracker"]);

    // The record names the rows before and after, and the repos the union added to each, never a key.
    const record = (await db.listSettingWrites(500)).find((w) => w.what === "client.connection.fold" && w.scope === `client:${client.id}`);
    expect(record?.person).toBeNull();
    expect(record?.value).toEqual({
      by: "afk",
      connection: one.id,
      before: [
        { id: code.id, tool: "github", reach: owner, name: null, installationId: inst, reposAdded: [`${owner}/web`] },
        { id: issues.id, tool: "github-issues", reach: owner, name: "Acme's issues", installationId: inst, reposAdded: [] },
      ],
      after: { id: one.id, tool: "github", reach: owner, name: "Acme's issues", installationId: inst, reposAdded: [] },
    });
    expect(JSON.stringify(record?.value)).not.toContain("credential");

    // Done once: the next tick folds nothing of this client's.
    await sameInstallationsClock.tick(new Date());
    expect((await db.listClientConnections(client.id)).map((r) => r.id)).toEqual([one.id]);
  });

  it("folds two connections to one installation of afk's GitHub App, and leaves apart what shares no installation", async () => {
    const { client, owner, inst } = await world();
    const other = await world();
    const app = { installationId: String(inst), owner };
    const first = await connection(client.id, { tool: "github-app", reach: owner, installationId: inst, credential: app, identity: "afk-app-test" });
    await connection(client.id, { tool: "github-app", reach: owner, installationId: inst, credential: app, identity: "afk-app-test" });
    // The reader App's installation on the same owner is another App's, and two tokens to one owner are two credentials.
    const reader = await connection(client.id, { tool: "github", reach: owner, installationId: ++installation, credential: { installationId: String(installation), owner, repos: `${owner}/api` } });
    const tokenA = await connection(client.id, { tool: "git", reach: `https://github.com/${owner}`, installationId: null, credential: { user: "", token: "fixture-a" }, identity: "fixture-a" });
    const tokenB = await connection(client.id, { tool: "git", reach: `https://github.com/${owner}`, installationId: null, credential: { user: "", token: "fixture-b" }, identity: "fixture-b" });
    // Another client's connection to an installation of the same id is never this client's to fold.
    const elsewhere = await connection(other.client.id, { tool: "github-app", reach: owner, installationId: inst, credential: app, identity: "afk-app-test" });

    await foldSameInstallations();

    // The folded row is written anew, as a Check writes one, so it lists last.
    const rows = await db.listClientConnections(client.id);
    expect(rows.map((r) => r.tool)).toEqual(["github", "git", "git", "github-app"]);
    expect(rows.slice(0, 3).map((r) => r.id)).toEqual([reader.id, tokenA.id, tokenB.id]);
    expect(rows[3]).toMatchObject({ installationId: inst, identity: first.identity, checkedAt: first.checkedAt });
    expect(await readConnectionCredential(rows[3].credentialRef)).toEqual(app);
    expect((await db.listClientConnections(other.client.id)).map((r) => r.id)).toEqual([elsewhere.id]);
  });

  it("leaves apart two connections to one installation that people named differently, telling them apart by their names", async () => {
    const { client, owner, inst } = await world();
    const key = { installationId: String(inst), owner, repos: `${owner}/api` };
    const a = await connection(client.id, { tool: "github", reach: owner, installationId: inst, credential: key, name: "Acme's code" });
    const b = await connection(client.id, { tool: "github", reach: owner, installationId: inst, credential: key, name: "Acme's issues" });
    await foldSameInstallations();
    expect((await db.listClientConnections(client.id)).map((r) => r.id)).toEqual([a.id, b.id]);
    expect(await readConnectionCredential(a.credentialRef)).toEqual(key);
    expect((await db.listSettingWrites(500)).some((w) => w.what === "client.connection.fold" && w.scope === `client:${client.id}`)).toBe(false);
  });

  it("absorbs only the same client's connections to the written installation", async () => {
    const { client, owner, inst } = await world();
    const keep = await connection(client.id, { tool: "github", reach: owner, installationId: inst, credential: { installationId: String(inst), owner, repos: `${owner}/api` } });
    const stranger = await connection(client.id, { tool: "github", reach: owner, installationId: ++installation, credential: { installationId: String(installation), owner, repos: `${owner}/api` } });
    const id = crypto.randomUUID();
    const credentialRef = await writeConnectionCredential(client.id, id, { installationId: String(inst), owner, repos: `${owner}/api` });
    const put = await db.putConnection({ id, clientId: client.id, tool: "github", reach: owner, identity: keep.identity, credentialRef, lapsesAt: null, installationId: inst }, keep.id, [stranger.id]);
    expect(put?.absorbed).toEqual([]);
    expect((await db.listClientConnections(client.id)).map((r) => r.id).sort()).toEqual([id, stranger.id].sort());
  });
});

describe("a connect to an installation the client holds", () => {
  it("replaces the connection holding it, bound to the repos of both", async () => {
    const { client, owner, inst } = await world();
    const held = await connection(client.id, { tool: "github-issues", reach: owner, installationId: inst, credential: { installationId: String(inst), owner, repos: `${owner}/api` } });
    const checked = {
      place: owner,
      identity: { kind: "app" as const, name: "afk-reader-test[bot]" },
      lapsesAt: null,
      public: false,
      lapses: false,
      bound: { credential: { installationId: String(inst), owner, repos: `${owner}/web` }, installationId: inst },
      bindOwed: false,
    };
    const into = await heldInstallation(client.id, "github", checked);
    expect(into.row?.id).toBe(held.id);
    expect(into.checked.bound?.credential).toEqual({ installationId: String(inst), owner, repos: `${owner}/web, ${owner}/api` });
    expect(into.folded).toEqual({ folded: { before: [{ id: held.id, tool: "github-issues", reach: owner, name: null, installationId: inst, reposAdded: [`${owner}/web`] }] } });
    // Another installation, or a token, writes a connection of its own, as checked.
    const elsewhere = { ...checked, bound: { ...checked.bound, installationId: inst + 1 } };
    expect(await heldInstallation(client.id, "github", elsewhere)).toEqual({ row: undefined, checked: elsewhere, folded: {} });
    expect(await heldInstallation(client.id, "git", checked)).toEqual({ row: undefined, checked, folded: {} });
  });

  it("keeps each repo once, whatever its case, and an App's key as it is", () => {
    expect(unionCredential([{ owner: "acme", repos: "acme/API, acme/web" }, { owner: "acme", repos: "acme/api, acme/docs" }])).toEqual({ owner: "acme", repos: "acme/API, acme/web, acme/docs" });
    expect(unionCredential([{ installationId: "9", owner: "acme" }, { installationId: "9", owner: "acme" }])).toEqual({ installationId: "9", owner: "acme" });
  });
});

describe("connections that share a name", () => {
  const twin = (id: string, identityLine: string, uses: { productName: string | null; purpose: "mirror" | "tracker" | "read"; words: string }[], createdAt = "2026-11-24T16:09:01.000Z") => ({
    id,
    clientId: "c1",
    name: "acme on GitHub",
    identityLine,
    uses,
    createdAt,
  });

  it("are told apart by whose credential each is, else by what each does, else by the day each was made", () => {
    // Two tokens, each a person's.
    expect(apartWords([twin("a", "fixture-a, a GitHub user", []), twin("b", "fixture-b, a GitHub user", [])])).toEqual(
      new Map([
        ["a", { apart: "fixture-a, a GitHub user", apartAt: null }],
        ["b", { apart: "fixture-b, a GitHub user", apartAt: null }],
      ]),
    );
    // One App's identity on both: what each does.
    const bot = "afk-reader-test[bot], a GitHub App";
    expect(
      apartWords([
        twin("a", bot, [{ productName: "Payments", purpose: "mirror", words: "reads api" }]),
        twin("b", bot, [{ productName: "Payments", purpose: "tracker", words: "files in api" }, { productName: null, purpose: "read", words: "reads every repo" }]),
      ]),
    ).toEqual(
      new Map([
        ["a", { apart: "Payments reads api", apartAt: null }],
        ["b", { apart: "Payments files in api, every session reads every repo", apartAt: null }],
      ]),
    );
    // Nothing else between them: when each was made, for the page to word as a day where its reader is.
    expect(apartWords([twin("a", bot, [], "2026-11-24T23:30:00.000Z"), twin("b", bot, [], "2026-11-26T12:00:00.000Z")])).toEqual(
      new Map([
        ["a", { apart: null, apartAt: "2026-11-24T23:30:00.000Z" }],
        ["b", { apart: null, apartAt: "2026-11-26T12:00:00.000Z" }],
      ]),
    );
    // A name of its own needs no words, nor one another client's connection shares.
    expect(apartWords([twin("a", bot, []), { ...twin("b", bot, []), name: "Acme's code" }, { ...twin("c", bot, []), clientId: "c2" }])).toEqual(new Map());
  });

  it("show those words on the client's connections and on a product's choices", async () => {
    const { client, product, owner } = await world();
    const reach = `https://github.com/${owner}`;
    const a = await connection(client.id, { tool: "git", reach, installationId: null, credential: { user: "", token: "fixture-a" }, identity: "fixture-a" });
    const b = await connection(client.id, { tool: "git", reach, installationId: null, credential: { user: "", token: "fixture-b" }, identity: "fixture-b" });
    await use(a.id, product.id, "mirror", `${reach}/api`);
    const views = await clientConnectionViews(client.id);
    expect(views.map((v) => [v.name, v.apart])).toEqual([
      [`${owner} on GitHub`, "fixture-a, a GitHub user"],
      [`${owner} on GitHub`, "fixture-b, a GitHub user"],
    ]);
    expect((await connectionChoices(client.id)).map((c) => [c.id, c.apart])).toEqual([
      [a.id, "fixture-a, a GitHub user"],
      [b.id, "fixture-b, a GitHub user"],
    ]);
    // Renamed, each is its name alone.
    await db.renameConnection(b.id, "Acme's second token");
    expect((await connectionChoices(client.id)).map((c) => [c.apart, c.apartAt])).toEqual([
      [null, null],
      [null, null],
    ]);
    expect((await clientConnectionViews(client.id)).map((v) => [v.apart, v.apartAt])).toEqual([
      [null, null],
      [null, null],
    ]);
  });
});
