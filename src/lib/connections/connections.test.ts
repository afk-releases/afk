import { describe, expect, it, vi } from "vitest";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";

/**
 * An unmanaged product's connections (AFK-2649): the identity check that
 * refuses a person's account by name, the test adapter that plays any
 * tool, the ports and their named refusals, the credential kept on afk's
 * server and out of every session's environment, and the expiry register
 * kept in step.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-connections-"));
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("../store/bound/clients")), ...(await import("../store/bound/connections")), ...(await import("../store/bound/credentials")), ...(await import("../store/bound/expiries")), ...(await import("../store/bound/products")), ...(await import("../store/bound/sessions")), ...(await import("../store/bound/todo-writes")) };
const { checkConnection, readPlace, identityLine, adapterFor, codeHostOf, trackerOf, wikiOf, confidentialFiler } = await import("./check");
const { connect, changeClientConnection, connectClient, disconnectClient, stopUse, useConnection, connectionViews } = await import("./connect");
const { readConnectionCredential, connectionCredentialRef } = await import("./credential");
const { setOpenBaoConfigForTests } = await import("../openbao");
const { SECRETS_DIR } = await import("../repo-path");
const { ConnectionRefused } = await import("./types");
const { CREDENTIAL_JOBS } = await import("../domain/credentials");
const { BY_HUMAN } = await import("../domain/todos");
const { sessionCredentialFiles } = await import("../credential-files");
const { sessionSecretsDir } = await import("../session-secrets");
const { SIGHT_HEADER } = await import("../access");
const { PERSON_HEADER } = await import("../sign-in");

const tag = () => Math.random().toString(36).slice(2, 8);

async function unmanaged() {
  return (await db.getProduct((await db.createProduct(`Payments ${tag()}`, { managed: false })).id))!;
}

const code = (credential: string, place = "harbour-foods/payments-api") =>
  ({ kind: "code" as const, tool: "github" as const, place, public: false, credential: { value: credential }, lapsesAt: null });
const tracker = (credential: string) =>
  ({ kind: "tracker" as const, tool: "jira" as const, place: "harbour-foods.atlassian.net/PAY", public: false, credential: { value: credential }, lapsesAt: "2027-02-03" });

describe("the identity check", () => {
  it("names a person's Atlassian token as theirs, refuses a customer by name, and passes afk's own (AFK-9813)", async () => {
    const sam = await checkConnection({ ...tracker("atlassian: Sam Okafor"), credential: { email: "sam@harbour-foods.example", token: "atlassian: Sam Okafor" } });
    expect(sam.identity).toEqual({ kind: "atlassian", name: "Sam Okafor" });
    expect(identityLine(sam.identity)).toBe("Sam Okafor, an Atlassian user");
    expect(sam.lapsesAt).toBe("2027-02-03T00:00:00.000Z");
    await expect(checkConnection(tracker("customer: Sam Okafor"))).rejects.toThrow(
      "Sam Okafor is a customer of harbour-foods.atlassian.net, not a member, so it can't read the project or space.",
    );
    const found = await checkConnection(tracker("service: afk-payments"));
    expect(found.identity).toEqual({ kind: "service", name: "afk-payments" });
    expect(found.place).toBe("harbour-foods.atlassian.net/PAY");
    // The person's date stands where the tool says none; the tool's wins where it does.
    expect(found.lapsesAt).toBe("2027-02-03T00:00:00.000Z");
    expect((await checkConnection({ ...tracker("service: afk-payments\nlapses: 2027-05-01") })).lapsesAt).toBe("2027-05-01T00:00:00.000Z");
  });

  it("refuses a key the tool refuses, a missing key, and a tool of another kind", async () => {
    await expect(checkConnection(code("refuse: bad credentials"))).rejects.toThrow("GitHub didn't say who this key belongs to: bad credentials");
    await expect(checkConnection(code(""))).rejects.toThrow("Paste the key afk connects with.");
    await expect(checkConnection({ ...code("service: x"), kind: "wiki" })).rejects.toThrow("GitHub is not a wiki.");
  });

  it("plays a tool with its own adapter where no stand-in may play it", async () => {
    vi.stubEnv("VITEST", "");
    vi.stubEnv("AFK_TIER", "");
    try {
      // Jira's own (AFK-2652): the test adapter's lines are no key there.
      expect(adapterFor("jira")?.tracker?.stateOf("Done [done], Won't Do")).toBe("wont_do");
    } finally {
      vi.unstubAllEnvs();
    }
    vi.stubEnv("AFK_TIER", "1");
    vi.stubEnv("VITEST", "");
    try {
      // On the integration tier the test adapter plays it.
      expect(adapterFor("jira")).not.toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reads each tool's place, and code's may name several repos of one owner", () => {
    expect(readPlace("github", "harbour-foods/payments-api, harbour-foods/ledger harbour-foods/ledger")).toBe("harbour-foods/payments-api, harbour-foods/ledger");
    expect(() => readPlace("github", "harbour-foods/a, other/b")).toThrow("Name repos of one owner only");
    expect(() => readPlace("github-issues", "not a repo")).toThrow(ConnectionRefused);
    expect(readPlace("confluence", "https://harbour-foods.atlassian.net/PAY/")).toBe("harbour-foods.atlassian.net/PAY");
    expect(() => readPlace("jira", "")).toThrow("Say where it is");
  });

});

describe("the ports, through the test adapter", () => {
  const ctx = (tool: "github" | "jira" | "confluence", place: string) => ({ tool, place, reach: place.split("/")[0], credential: { value: "service: afk" } });

  it("reads a repo, files, comments and reads back, and keeps afk's own pages", async () => {
    const gh = adapterFor("github")!;
    expect(await codeHostOf(gh).readRepo(ctx("github", "o/r"), "o/r")).toEqual({ url: "stub://github/o/r" });
    const jira = adapterFor("jira")!;
    const place = `site.atlassian.net/P${tag().toUpperCase()}`;
    const since = new Date(Date.now() - 1000).toISOString();
    const filed = await trackerOf(jira).file(ctx("jira", place), { title: "Add a key", body: "Why" });
    expect(filed.key).toBe("TEST-1");
    const secret = await confidentialFiler(jira)(ctx("jira", place), { title: "A flaw", body: "Quietly" });
    await trackerOf(jira).comment(ctx("jira", place), filed.key, "Thanks");
    const moved = await trackerOf(jira).changedSince(ctx("jira", place), since);
    expect(moved.map((m) => m.key)).toEqual([filed.key, secret.key]);
    expect(moved[0].comments.map((c) => c.body)).toEqual(["Thanks"]);
    expect(trackerOf(jira).stateOf("Won't do")).toBe("wont_do");
    const wiki = adapterFor("confluence")!;
    const page = await wikiOf(wiki).putPage(ctx("confluence", place), { parent: "Notes from afk", title: "Payments API as it stands", body: "v1" });
    await wikiOf(wiki).putPage(ctx("confluence", place), { parent: "Notes from afk", title: "Payments API as it stands", body: "v2", id: page.id });
    expect((await wikiOf(wiki).readPage(ctx("confluence", place), page.id)).body).toBe("v2");
    await expect(wikiOf(wiki).putPage(ctx("confluence", place), { parent: "x", title: "y", body: "z", id: "99" })).rejects.toThrow("not one afk made");
  });

  it("refuses a port or capability a tool doesn't have, naming it", () => {
    expect(() => trackerOf(adapterFor("github")!)).toThrow("GitHub can't keep issues, so afk didn't.");
    expect(() => wikiOf(adapterFor("jira")!)).toThrow("Jira can't keep pages, so afk didn't.");
    expect(() => confidentialFiler({ ...adapterFor("jira")!, capabilities: { identity: true, confidential: null, publicTracker: "reads" } })).toThrow(
      "Jira can't file an issue only some people see, so afk didn't.",
    );
  });
});

describe("connecting, changing and disconnecting", () => {
  it("keeps the key on afk's server, the row free of it, and the expiry register in step", async () => {
    const product = await unmanaged();
    const made = await connect(product, tracker("service: afk-payments\nkey-9f2c"));
    expect(made.identityLine).toBe("afk-payments, a service account");
    expect(JSON.stringify(made)).not.toContain("key-9f2c");
    const row = (await db.getConnection(made.connectionId))!;
    expect(row.clientId).toBe(product.clientId);
    expect(row.credentialRef).not.toContain("key-9f2c");
    expect(await readConnectionCredential(row.credentialRef)).toEqual({ value: "service: afk-payments\nkey-9f2c" });
    expect(statSync(row.credentialRef).mode & 0o777).toBe(0o600);
    const entry = (await db.listExpiries(product.id)).find((e) => e.service === "Jira");
    expect(entry).toMatchObject({ whatLapses: "afk's key for its tracker connection", expiresAt: "2027-02-03T00:00:00.000Z" });

    // A replaced key the tool refuses is refused, and the connection keeps what it had.
    await expect(changeClientConnection(product.clientId, made.connectionId, { credential: { value: "customer: Sam Okafor" } }, { personId: null })).rejects.toThrow("Sam Okafor is a customer of");
    expect((await db.getConnection(made.connectionId))!.identity.name).toBe("afk-payments");

    // Changing only the date checks the held key again, and renews the entry; the use moves with it.
    const changed = await changeClientConnection(product.clientId, made.connectionId, { lapsesAt: "2028-01-01" }, { personId: null });
    expect(changed.lapsesAt).toBe("2028-01-01T00:00:00.000Z");
    expect(existsSync(row.credentialRef)).toBe(false);
    expect((await db.listExpiries(product.id)).filter((e) => e.service === "Jira").map((e) => e.expiresAt)).toEqual(["2028-01-01T00:00:00.000Z"]);
    expect((await connectionViews(product.id)).map((v) => [v.id, v.connectionId])).toEqual([[made.id, changed.id]]);

    // Disconnect waits until nothing uses it, and says what does.
    await expect(disconnectClient(product.clientId, changed.id)).rejects.toThrow(`${product.name} files in project PAY through it. Stop that use in the product's Settings before you disconnect this one.`);
    await stopUse(product, made.id);
    expect(await connectionViews(product.id)).toEqual([]);
    expect(existsSync(changed.credentialRef)).toBe(true);
    expect(await disconnectClient(product.clientId, changed.id)).toBe(true);
    expect((await db.listExpiries(product.id)).filter((e) => e.service === "Jira")).toEqual([]);
    expect(existsSync(changed.credentialRef)).toBe(false);
  });

  it("holds the key where only afk's server reaches: the afk mount on a board, never a client's delivery path", () => {
    setOpenBaoConfigForTests({ addr: "https://bao.test", scope: "board", key: "/nowhere.pem" });
    try {
      const ref = connectionCredentialRef("client-1", "c0ffee00-0000-4000-8000-000000000000");
      expect(ref).toBe("openbao:afk/connections/client-1/c0ffee00-0000-4000-8000-000000000000");
      expect(ref).not.toMatch(/^openbao:delivery\//);
    } finally {
      setOpenBaoConfigForTests(undefined);
    }
    expect(connectionCredentialRef("client-1", "abc")).toBe(path.join(SECRETS_DIR, "connections", "client-1", "abc.json"));
  });

  it("leaves one use of a kind when two are made at once", async () => {
    const product = await unmanaged();
    const a = await connectClient(product.clientId, { tool: "jira", reach: "harbour-foods.atlassian.net", credential: { value: "service: afk-a" }, lapsesAt: null }, { personId: null });
    const b = await connectClient(product.clientId, { tool: "jira", reach: "harbour-foods.atlassian.net", credential: { value: "service: afk-b" }, lapsesAt: null }, { personId: null });
    const use = { kind: "tracker" as const, place: "harbour-foods.atlassian.net/PAY", public: false };
    const results = await Promise.allSettled([useConnection(product, a.id, use), useConnection(product, b.id, use)]);
    expect(results.some((r) => r.status === "fulfilled")).toBe(true);
    expect(await db.listConnections(product.id)).toHaveLength(1);
  });

  it("refuses a Change once the connection was disconnected, and puts nothing back", async () => {
    const product = await unmanaged();
    const made = await connect(product, tracker("service: afk-payments"));
    await stopUse(product, made.id);
    // A Disconnect lands between the Change's read and its write.
    const raced = changeClientConnection(product.clientId, made.connectionId, { credential: { value: "service: afk-renewed" } }, { personId: null });
    await db.deleteConnection(made.connectionId);
    await expect(raced).rejects.toThrow("That connection was disconnected or replaced meanwhile, so nothing was changed.");
    expect((await db.listClientConnections(product.clientId)).some((c) => c.id === made.connectionId)).toBe(false);
  });

  it("writes an entry with its date owed where nobody says when the key lapses", async () => {
    const product = await unmanaged();
    await connect(product, { ...tracker("service: afk-payments"), lapsesAt: null });
    expect((await db.listExpiries(product.id)).find((e) => e.service === "Jira")?.expiresAt).toBeNull();
  });

  it("refuses a product afk runs", async () => {
    const ours = await db.createProduct(`Ours ${tag()}`);
    await expect(connect(ours, code("service: afk"))).rejects.toThrow("is a product afk runs");
  });
});

describe("no session's environment holds a connection's key", () => {
  it("hands every job its product's credentials and never a connection's", async () => {
    const product = await unmanaged();
    const secret = `conn-secret-${tag()}`;
    const made = await connect(product, code(`service: afk-reader\n${secret}`));
    const ref = (await db.getConnection(made.connectionId))!.credentialRef;
    // An ordinary credential beside it, so the spawn has something to hand.
    const dir = path.join(process.env.AFK_HOME!, "creds");
    require("node:fs").mkdirSync(dir, { recursive: true });
    require("node:fs").writeFileSync(path.join(dir, "token"), "ordinary\n");
    await db.createCredential({ productId: product.id }, "TEAM_TOKEN", [...CREDENTIAL_JOBS], path.join(dir, "token"));
    const todo = await db.createTodo(product.id, "a todo", BY_HUMAN);
    const sessions = [await db.createSession("todo", todo.id, "do", "do"), await db.createSession("product", product.id, "exploration")];
    for (const session of sessions) {
      const handed = (await db.credentialsForSession(session.id))!;
      expect(handed.credentials.map((c) => c.filePath)).not.toContain(ref);
      const env = await sessionCredentialFiles({ sessionId: session.id, productId: product.id, clientId: product.clientId, productName: product.name, job: handed.job, credentials: handed.credentials });
      expect(Object.keys(env)).toContain("TEAM_TOKEN");
      for (const value of Object.values(env)) {
        expect(value).not.toContain(secret);
        expect(value).not.toBe(ref);
        if (existsSync(value) && statSync(value).isFile()) expect(readFileSync(value, "utf8")).not.toContain(secret);
      }
      // Nothing in the session's own secrets directory holds it either.
      const walk = (d: string): string[] => (existsSync(d) ? readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)])) : []);
      for (const file of walk(sessionSecretsDir(session.id))) expect(readFileSync(file, "utf8")).not.toContain(secret);
      rmSync(sessionSecretsDir(session.id), { recursive: true, force: true });
    }
  });
});

describe("the routes a page calls", () => {
  it("New product checks every use first, making nothing where one is refused, and needs its code", async () => {
    const { POST: create } = await import("@/app/api/products/route");
    const client = await db.createClient(`Example ${tag()}`);
    const post = (name: string, connections: unknown[]) =>
      create(new Request("http://afk.test/api/products", { method: "POST", body: JSON.stringify({ name, clientId: client.id, managed: false, connections }) }));
    const code = await connectClient(client.id, { tool: "github", reach: "example", credential: { value: "app: afk-reader" }, lapsesAt: null }, { personId: null });
    const jira = await connectClient(client.id, { tool: "jira", reach: "example.atlassian.net", credential: { value: "service: afk-fixture" }, lapsesAt: "2027-02-03" }, { personId: null });
    const refusedName = `Refused ${tag()}`;
    const refused = await post(refusedName, [{ connectionId: code.id, kind: "code", place: "other/fixture-api" }]);
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toBe("other/fixture-api isn't under example, which this connection reaches, so afk won't use it there.");
    expect((await db.listProducts()).some((p) => p.name === refusedName)).toBe(false);

    const codeless = await post(`Codeless ${tag()}`, [{ connectionId: jira.id, kind: "tracker", place: "example.atlassian.net/FIX" }]);
    expect(codeless.status).toBe(400);

    // Two uses of one kind are refused, and nothing is made: the second would replace the first.
    const twiceName = `Twice ${tag()}`;
    const twice = await post(twiceName, [
      { connectionId: code.id, kind: "code", place: "example/fixture-api" },
      { connectionId: code.id, kind: "code", place: "example/fixture-web" },
    ]);
    expect(twice.status).toBe(400);
    expect(((await twice.json()) as { error: string }).error).toBe("A product uses one connection of each kind.");
    expect((await db.listProducts()).some((p) => p.name === twiceName)).toBe(false);

    const made = await post(`Made ${tag()}`, [
      { connectionId: code.id, kind: "code", place: "example/fixture-api" },
      { connectionId: jira.id, kind: "tracker", place: "example.atlassian.net/FIX" },
    ]);
    expect(made.status).toBe(201);
    const { product } = (await made.json()) as { product: { id: string } };
    expect((await connectionViews(product.id)).map((c) => `${c.kind} ${c.toolName} ${c.identityLine} through ${c.connectionName}`)).toEqual([
      "code GitHub afk-reader, an app installation through example on GitHub",
      "tracker Jira afk-fixture, a service account through example.atlassian.net on Jira",
    ]);
    expect((await db.listExpiries(product.id)).map((e) => [e.service, e.expiresAt])).toEqual([["Jira", "2027-02-03T00:00:00.000Z"]]);

    const { PATCH } = await import("@/app/api/products/[id]/connections/[connectionId]/route");
    const tracker = (await connectionViews(product.id))[1];
    const changed = await PATCH(
      new Request("http://afk.test/x", { method: "PATCH", body: JSON.stringify({ place: "elsewhere.atlassian.net/FIX" }) }),
      { params: Promise.resolve({ id: product.id, connectionId: tracker.id }) },
    );
    expect(changed.status).toBe(409);
    const { GET } = await import("@/app/api/products/[id]/connections/route");
    // The client's connections to pick from go only to an Admin of the product; a Viewer reads its uses alone.
    const as = (role: "admin" | "viewer") =>
      new Request(`http://afk.test/api/products/${product.id}/connections`, {
        headers: { [SIGHT_HEADER]: JSON.stringify({ all: null, clients: {}, products: { [product.id]: role } }), [PERSON_HEADER]: "person:p-1" },
      });
    const read = async (req: Request) => (await (await GET(req, { params: Promise.resolve({ id: product.id }) })).json()) as { connections: unknown[]; choices: unknown[] };
    const listed = await read(as("admin"));
    expect(JSON.stringify(listed)).not.toMatch(/credentialRef|afk-test-secrets|openbao:/);
    expect(listed.connections).toHaveLength(2);
    expect(listed.choices).toHaveLength(2);
    const viewed = await read(as("viewer"));
    expect(viewed.connections).toHaveLength(2);
    expect(viewed.choices).toEqual([]);
  });
});
