import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync } from "node:fs";

/**
 * AFK-9810. A client's connections and its products' uses of them: the
 * place a use lies in (the connection's owner or host), the fence that
 * keeps another client's repos away from a credential whatever it can read,
 * the expiry register kept per product a connection serves, and the classic
 * GitHub token's line.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-client-connections-"));
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("../store/bound/clients")), ...(await import("../store/bound/products")), ...(await import("../store/bound/expiries")), ...(await import("../store/bound/connections")) };
const { checkClientConnection, checkView, checkUse } = await import("./check");
const { connectClient, changeClientConnection, stopUse, useConnection, clientConnectionViews } = await import("./connect");
const { writeConnectionCredential, readConnectionCredential } = await import("./credential");
const { gitHttps } = await import("./git-https");
const { readReach, refuseOutsideReach } = await import("./place");

const tag = () => Math.random().toString(36).slice(2, 8);

afterEach(() => vi.unstubAllGlobals());

/** A token connection of the client's on `reach`, its credential written as a connect writes it, with no call to a host. */
async function tokenConnection(clientId: string, reach: string) {
  const id = crypto.randomUUID();
  const credentialRef = await writeConnectionCredential(clientId, id, { user: "", token: "fixture-token" });
  return (await db.putConnection({ id, clientId, tool: "git", reach, identity: { kind: "user", name: "fixture-user" }, credentialRef, lapsesAt: null }))!.row;
}

async function unmanaged(clientId: string, name = `Payments ${tag()}`) {
  return (await db.getProduct((await db.createProduct(name, { managed: false, clientId })).id))!;
}

describe("the place a connection reaches", () => {
  it("reads an owner, a host or a site as a person types it", () => {
    expect(readReach("git", "acme")).toBe("https://github.com/acme");
    expect(readReach("git", "https://github.com/acme/")).toBe("https://github.com/acme");
    expect(readReach("git", "https://gitlab.acme.dev")).toBe("https://gitlab.acme.dev");
    expect(() => readReach("git", "https://gitlab.acme.dev/pay")).toThrow("Name the host alone, as https://gitlab.acme.dev");
    expect(() => readReach("git", "http://127.0.0.1:4100")).toThrow("A plain-HTTP fixture on this machine is an Admin at All clients' to add");
    expect(readReach("git", "http://127.0.0.1:4100", true)).toBe("http://127.0.0.1:4100");
    expect(readReach("github", "https://github.com/acme")).toBe("acme");
    expect(readReach("jira", "https://acme.atlassian.net/")).toBe("acme.atlassian.net");
    expect(() => readReach("confluence", "acme.example.com")).toThrow("is not an Atlassian site");
  });

  it("refuses a repo outside the connection's reach in the words table's words", () => {
    expect(() => refuseOutsideReach("git", "https://github.com/acme", "https://github.com/globex/api")).toThrow(
      "https://github.com/globex/api isn't under acme, which this connection reaches, so afk won't use it there.",
    );
    expect(() => refuseOutsideReach("git", "https://gitlab.acme.dev", "https://gitlab.globex.dev/pay/api")).toThrow(
      "https://gitlab.globex.dev/pay/api isn't on gitlab.acme.dev, which this connection reaches, so afk won't use it there.",
    );
    expect(() => refuseOutsideReach("github", "acme", "globex/api")).toThrow("globex/api isn't under acme, which this connection reaches, so afk won't use it there.");
    expect(() => refuseOutsideReach("jira", "acme.atlassian.net", "globex.atlassian.net/PAY")).toThrow("globex.atlassian.net/PAY isn't on acme.atlassian.net");
    expect(() => refuseOutsideReach("git", "https://github.com/acme", "https://github.com/acme/api")).not.toThrow();
  });

  it("refuses a use naming a repo of another owner the token can read, and any read through it there (criterion 6)", async () => {
    const client = await db.createClient(`Acme ${tag()}`);
    const conn = await tokenConnection(client.id, "https://github.com/acme");
    const product = await unmanaged(client.id);
    // The token could read globex's repo; afk never asks it to.
    const fetches = vi.fn();
    vi.stubGlobal("fetch", fetches);
    await expect(useConnection(product, conn.id, { kind: "code", place: "globex/api", public: false })).rejects.toThrow(
      "https://github.com/globex/api isn't under acme, which this connection reaches, so afk won't use it there.",
    );
    await expect(useConnection(product, conn.id, { kind: "code", place: "https://github.com/globex/api", public: false })).rejects.toThrow("isn't under acme");
    expect(await db.listConnections(product.id)).toEqual([]);
    // A use that already named one (a place the move carried over) is read nowhere outside the reach either.
    const ctx = { tool: "git" as const, place: "https://github.com/acme/api, https://github.com/globex/api", reach: conn.reach, credential: await readConnectionCredential(conn.credentialRef), clientId: client.id };
    await expect(gitHttps.code!.readRepo(ctx, "https://github.com/globex/api")).rejects.toThrow("isn't under acme, which this connection reaches");
    expect(fetches).not.toHaveBeenCalled();
  });
});

describe("the fence (criterion 7)", () => {
  it("keeps each client's connection off a repo the other client's product names, under one shared owner", async () => {
    const first = await db.createClient(`Acme ${tag()}`);
    const second = await db.createClient(`Globex ${tag()}`);
    const owner = `shared-${tag()}`;
    // The first client named the owner first, with a checkout.
    const a = await db.createProduct(`A ${tag()}`, { clientId: first.id });
    const repoA = await db.createProductRepo(a.id, "a", { remoteUrl: `https://github.com/${owner}/a.git` });
    mkdirSync(repoA.localPath, { recursive: true });
    const b = await db.createProduct(`B ${tag()}`, { clientId: second.id });
    await db.createProductRepo(b.id, "b", { remoteUrl: `https://github.com/${owner}/b.git` });

    const firstConn = await tokenConnection(first.id, `https://github.com/${owner}`);
    const secondConn = await tokenConnection(second.id, `https://github.com/${owner}`);
    const firstProduct = await unmanaged(first.id);
    const secondProduct = await unmanaged(second.id);
    const use = (place: string) => ({ kind: "code" as const, place, public: false });

    // The first client's connection never reaches the repo the second client's product names.
    await expect(useConnection(firstProduct, firstConn.id, use(`${owner}/b`))).rejects.toThrow(
      `Another client's product names https://github.com/${owner}/b, and afk reads and writes one client's repos only for that client.`,
    );
    // Nor the second client's the first's; and the second came later to the owner, so its connection reaches none of the owner's repos.
    await expect(useConnection(secondProduct, secondConn.id, use(`${owner}/a`))).rejects.toThrow(`Another client's product names https://github.com/${owner}/a,`);
    for (const repo of [`${owner}/b`, `${owner}/c`]) {
      await expect(useConnection(secondProduct, secondConn.id, use(repo))).rejects.toThrow(
        `Another client's product names the GitHub owner ${owner}, and afk reads and writes one client's repos only for that client.`,
      );
    }
    // Nor does a read through it, whatever its use names.
    const ctx = { tool: "git" as const, place: `https://github.com/${owner}/b`, reach: secondConn.reach, credential: { token: "x" }, clientId: second.id };
    await expect(gitHttps.code!.readRepo(ctx, `https://github.com/${owner}/b`)).rejects.toThrow(`names the GitHub owner ${owner}`);
    // And the check that stores nothing refuses the same.
    await expect(checkUse(secondConn, { token: "x" }, use(`${owner}/c`))).rejects.toThrow(`names the GitHub owner ${owner}`);
  });
});

describe("the expiry register, per product served (criterion 9)", () => {
  it("keeps one entry on each product a lapsing connection serves, every product while nothing uses it, and renews them all", async () => {
    const client = await db.createClient(`Acme ${tag()}`);
    const one = await unmanaged(client.id);
    const two = await unmanaged(client.id);
    const entries = async (productId: string) =>
      (await db.listExpiries(productId)).filter((e) => e.service === "Jira").map((e) => [e.whatLapses, e.expiresAt]);
    const conn = await connectClient(client.id, { tool: "jira", reach: "acme.atlassian.net", credential: { value: "service: afk-acme" }, lapsesAt: "2027-02-03" }, { personId: null });
    const owed = [["afk's key for its tracker connection", "2027-02-03T00:00:00.000Z"]];
    expect(await entries(one.id)).toEqual(owed);
    expect(await entries(two.id)).toEqual(owed);

    const used = await useConnection(one, conn.id, { kind: "tracker", place: "acme.atlassian.net/PAY", public: false });
    expect(await entries(one.id)).toEqual(owed);
    expect(await entries(two.id)).toEqual([]);

    const renewed = await changeClientConnection(client.id, conn.id, { lapsesAt: "2028-01-01" }, { personId: null });
    expect(await entries(one.id)).toEqual([["afk's key for its tracker connection", "2028-01-01T00:00:00.000Z"]]);
    expect((await clientConnectionViews(client.id)).map((v) => [v.id, v.uses.map((u) => `${u.productName} ${u.words}`)])).toEqual([[renewed.id, [`${one.name} files in project PAY`]]]);

    await stopUse(one, used.id);
    expect(await entries(one.id)).toEqual([["afk's key for its tracker connection", "2028-01-01T00:00:00.000Z"]]);
    expect(await entries(two.id)).toEqual([["afk's key for its tracker connection", "2028-01-01T00:00:00.000Z"]]);
  });
});

describe("a classic GitHub token (criterion 10)", () => {
  it("names whose it is, and says afk holds it to the connection's owner", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      calls.push(url);
      if (url.endsWith("/user")) return new Response(JSON.stringify({ login: "fixture-user" }), { status: 200, headers: { "x-oauth-scopes": "repo, read:org" } });
      return new Response("{}", { status: 200 });
    });
    const found = await checkClientConnection({ tool: "git", reach: "acme", credential: { token: "ghp_fixture" }, lapsesAt: null }, { clientId: "c", personId: null, consume: false });
    expect(calls).toEqual(["https://api.github.com/user", "https://api.github.com/users/acme"]);
    expect(checkView(found)).toMatchObject({
      place: "https://github.com/acme",
      identityLine: "fixture-user, a GitHub user",
      classicLine: "A classic token reaches every organization fixture-user belongs to. afk uses it only on acme, and a session reading through it reaches only acme's repos.",
    });
    // A fine-grained token reaches one owner, and gets no such line.
    const fine = await checkClientConnection({ tool: "git", reach: "acme", credential: { token: "github_pat_fixture" }, lapsesAt: null }, { clientId: "c", personId: null, consume: false });
    expect(checkView(fine)).not.toHaveProperty("classicLine");
    // An owner the token can't see is refused.
    vi.stubGlobal("fetch", async (url: string) => (url.endsWith("/user") ? new Response(JSON.stringify({ login: "fixture-user" }), { status: 200 }) : new Response("{}", { status: 404 })));
    await expect(checkClientConnection({ tool: "git", reach: "acme", credential: { token: "github_pat_fixture" }, lapsesAt: null }, { clientId: "c", personId: null, consume: false })).rejects.toThrow(
      "GitHub has no owner acme the token can see.",
    );
  });
});

describe("a person's Atlassian API token (AFK-9813)", () => {
  it("connects at a client, named as theirs beside A person's API token, with a product's wiki use on it", async () => {
    const client = await db.createClient(`Acme ${tag()}`);
    const credential = { email: "sam@acme.example", token: "atlassian: Sam Okafor" };
    const checked = await checkClientConnection({ tool: "confluence", reach: "acme.atlassian.net", credential, lapsesAt: "2027-03-12" });
    expect(checkView(checked)).toMatchObject({ identity: { kind: "atlassian", name: "Sam Okafor" }, identityLine: "Sam Okafor, an Atlassian user", lapsesAt: "2027-03-12" });
    const made = await connectClient(client.id, { tool: "confluence", reach: "acme.atlassian.net", credential, lapsesAt: "2027-03-12" }, { personId: null });
    expect(made.identity).toEqual({ kind: "atlassian", name: "Sam Okafor" });
    const product = await unmanaged(client.id);
    const use = await useConnection(product, made.id, { kind: "wiki", place: "acme.atlassian.net/PAY", public: false });
    expect(use).toMatchObject({ signIn: "A person's API token", identityLine: "Sam Okafor, an Atlassian user", lapsesAt: "2027-03-12" });
    const [view] = await clientConnectionViews(client.id);
    expect(view).toMatchObject({ signIn: "A person's API token", identityLine: "Sam Okafor, an Atlassian user", lapsesAt: "2027-03-12" });
    expect(view.uses.map((u) => u.words)).toEqual(["writes pages in space PAY"]);
    expect(JSON.stringify(view)).not.toContain("sam@acme.example");
  });
});

describe("a lapse a person typed (AFK-10616)", () => {
  it("keeps a typed date as midnight UTC marked typed, sends it to a page as the date alone, and keeps it typed through Check", async () => {
    const client = await db.createClient(`Acme ${tag()}`);
    const product = await unmanaged(client.id);
    const credential = { email: "sam@acme.example", token: "atlassian: Sam Okafor" };
    const made = await connectClient(client.id, { tool: "confluence", reach: "acme.atlassian.net", credential, lapsesAt: "2027-03-12" }, { personId: null });
    // The store keeps the instant the expiry register reads, and that a person typed it.
    expect(made).toMatchObject({ lapsesAt: "2027-03-12T00:00:00.000Z", lapseTyped: true });
    expect(await db.getConnection(made.id)).toMatchObject({ lapsesAt: "2027-03-12T00:00:00.000Z", lapseTyped: true });
    expect((await db.listExpiries(product.id)).filter((e) => e.service === "Confluence").map((e) => e.expiresAt)).toEqual(["2027-03-12T00:00:00.000Z"]);
    // Check, with no new date, asks the held key again and keeps the date typed.
    const checked = await changeClientConnection(client.id, made.id, {}, { personId: null });
    expect(checked).toMatchObject({ lapsesAt: "2027-03-12T00:00:00.000Z", lapseTyped: true });
    expect((await clientConnectionViews(client.id))[0].lapsesAt).toBe("2027-03-12");
    // A new date typed in the dialog is typed too.
    const renewed = await changeClientConnection(client.id, checked.id, { lapsesAt: "2028-01-01" }, { personId: null });
    expect(renewed).toMatchObject({ lapsesAt: "2028-01-01T00:00:00.000Z", lapseTyped: true });
    expect((await clientConnectionViews(client.id))[0].lapsesAt).toBe("2028-01-01");
  });

  it("keeps a provider's lapse as an instant, at midnight UTC too, and a date-time a caller sends as one", async () => {
    // GitHub's expiry header names midnight UTC, which only the row's mark tells apart from a typed date.
    vi.stubGlobal("fetch", async (url: string) =>
      url.endsWith("/user")
        ? new Response(JSON.stringify({ login: "fixture-user" }), { status: 200, headers: { "github-authentication-token-expiration": "2027-02-03 00:00:00 UTC" } })
        : new Response("{}", { status: 200 }),
    );
    const github = await checkClientConnection({ tool: "git", reach: "acme", credential: { token: "github_pat_fixture" }, lapsesAt: "2027-09-09" }, { clientId: "c", personId: null, consume: false });
    expect(github.lapsesAt).toBe("2027-02-03T00:00:00.000Z");
    expect(github.lapseTyped).toBeUndefined();
    expect(checkView(github).lapsesAt).toBe("2027-02-03T00:00:00.000Z");
    const client = await db.createClient(`Acme ${tag()}`);
    const credential = { email: "sam@acme.example", token: "atlassian: Sam Okafor" };
    const instant = await connectClient(client.id, { tool: "confluence", reach: "acme.atlassian.net", credential, lapsesAt: "2027-03-12T15:00:00Z" }, { personId: null });
    expect(instant).toMatchObject({ lapsesAt: "2027-03-12T15:00:00.000Z", lapseTyped: false });
    expect((await clientConnectionViews(client.id))[0].lapsesAt).toBe("2027-03-12T15:00:00.000Z");
  });
});
