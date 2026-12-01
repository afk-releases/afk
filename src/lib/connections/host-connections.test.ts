import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * AFK-9811. Another host's entries become git connections of their
 * clients, with a `land` use for each repo they named; a deploy key is a
 * git connection over SSH whose host key its Admin confirms; a managed
 * product lands or imports through one of its client's git connections;
 * and an entry no product named waits for an Admin at All clients to give
 * it to a client. Each write keeps AFK-9808's terms.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-host-connections-"));
  // Its own secrets directory, where the move's default entries file is: the suite's shared one outlives a run.
  process.env.AFK_SECRETS_DIR = p.join(process.env.AFK_HOME, "secrets");
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("../store/bound/clients")), ...(await import("../store/bound/products")), ...(await import("../store/bound/connections")), ...(await import("../store/bound/settings")) };
const { planMove, moveHostEntries, MARK, MOVED_BY, UNCLAIMED, movedId, startHostMove, hostEntriesMoved, resetHostMoveForTests } = await import("./host-move");
const { GIT_HOSTS_PATH } = await import("../git-hosts");
const { countStatements } = await import("../store/connection");
const { withRequestNote } = await import("../request-note");
type RequestNote = import("../request-note").RequestNote;
const { disconnectClient, connectClient, changeClientConnection, confirmHostKey, useForLanding, giveToClient, unclaimedViews, clientConnectionViews, hostKeyCheck, connectionViews } = await import("./connect");
const { readConnectionCredential, connectionCredentialRef } = await import("./credential");
const { hostScan } = await import("./deploy-key");
const { readReach } = await import("./place");
const { landing, keyOfLine, hostOf, remoteOf } = await import("../git-hosts");
const { readLandRoutes } = await import("./land-routes");
const { recordRoute } = await import("../git-of-record");
type Product = import("../domain/products").Product;
type GitHostSecret = import("../git-hosts").GitHostSecret;

const tag = () => Math.random().toString(36).slice(2, 8);
const TOKEN = `fixture-${tag()}${tag()}`;
const KEY = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();

/** A host's ed25519 key as ssh-keyscan prints it, made at run time. */
function edLine(host: string): string {
  const raw = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).subarray(-32);
  const str = (b: Buffer) => Buffer.concat([Buffer.from([0, 0, 0, b.length]), b]);
  return `${host} ssh-ed25519 ${Buffer.concat([str(Buffer.from("ssh-ed25519")), str(raw)]).toString("base64")}`;
}
const SHOWN = edLine("127.0.0.1");
const OTHER = edLine("127.0.0.1");

const scanned: unknown[][] = [];
const realScan = hostScan.scan;
function shows(...lines: string[]) {
  hostScan.scan = async (...args) => (scanned.push(args), lines.join("\n"));
}
afterEach(() => {
  hostScan.scan = realScan;
  scanned.length = 0;
});

async function client(name = `Acme ${tag()}`) {
  return db.createClient(name);
}

async function product(clientId: string, repos: [string, string][], opts: { managed?: boolean } = {}) {
  const made = await db.createProduct(`Shop ${tag()}`, { clientId, ...(opts.managed === false ? { managed: false } : {}) });
  for (const [name, remoteUrl] of repos) await db.createProductRepo(made.id, name, { remoteUrl });
  return (await db.getProduct(made.id))!;
}

const entry = (over: Partial<GitHostSecret> = {}): GitHostSecret => ({
  id: `e-${tag()}`,
  host: "git.example.com",
  repos: ["shop/web"],
  credential: { kind: "token", user: "oauth2", token: TOKEN },
  pin: null,
  createdAt: "2026-10-30T00:00:00.000Z",
  ...over,
});

const p = (id: string, clientId: string, repos: [string, string][]) =>
  ({ id, clientId, repos: repos.map(([name, remoteUrl]) => ({ name, remoteUrl })), archivedRepos: [] }) as unknown as Product;

describe("the move of Another host's entries, as planned", () => {
  it("makes one connection of the client whose products name its repos, with a land use for each product, and the leftover paths for every product", () => {
    const e = entry({ repos: ["shop/web", "shop/api", "shop/later"] });
    const plan = planMove(e, [p("p1", "acme", [["web", "https://git.example.com/shop/web.git"]]), p("p2", "acme", [["api", "https://git.example.com/Shop/API"]])]);
    expect(plan.dropped).toEqual([]);
    expect(plan.moved).toHaveLength(1);
    const [m] = plan.moved;
    expect(m.connection).toMatchObject({ id: movedId(e.id, "acme"), clientId: "acme", tool: "git", reach: "https://git.example.com", identity: { kind: "unnamed", name: "git.example.com" }, hostKey: null });
    expect(m.uses).toEqual([
      { id: movedId(e.id, "acme", "p1"), productId: "p1", purpose: "land", scope: "https://git.example.com/shop/web" },
      { id: movedId(e.id, "acme", "p2"), productId: "p2", purpose: "land", scope: "https://git.example.com/Shop/API" },
      { id: movedId(e.id, "acme", "*"), productId: null, purpose: "land", scope: "https://git.example.com/shop/later" },
    ]);
    // A second plan names the same rows, so a run again writes nothing twice.
    expect(planMove(e, [p("p1", "acme", [["web", "https://git.example.com/shop/web.git"]]), p("p2", "acme", [["api", "https://git.example.com/Shop/API"]])])).toEqual(plan);
  });

  it("splits an entry naming two clients' repos into one connection each, and leaves its other paths to neither (Decided 13)", () => {
    const e = entry({ repos: ["shop/web", "bank/core", "loose/one"] });
    const plan = planMove(e, [p("p1", "acme", [["web", "https://git.example.com/shop/web"]]), p("p9", "globex", [["core", "https://git.example.com/bank/core"]])]);
    expect(plan.moved.map((m) => [m.connection.clientId, m.uses.map((u) => [u.productId, u.scope])])).toEqual([
      ["acme", [["p1", "https://git.example.com/shop/web"]]],
      ["globex", [["p9", "https://git.example.com/bank/core"]]],
    ]);
    expect(plan.dropped).toEqual(["loose/one"]);
  });

  it("makes an entry no product names a connection of no client, with its paths for whoever is given it", () => {
    const plan = planMove(entry({ repos: ["infra/legacy"] }), [p("p1", "acme", [["web", "https://elsewhere.example.com/shop/web"]])]);
    expect(plan.moved).toHaveLength(1);
    expect(plan.moved[0].connection.clientId).toBeNull();
    expect(plan.moved[0].uses).toEqual([expect.objectContaining({ productId: null, purpose: "land", scope: "https://git.example.com/infra/legacy" })]);
  });

  it("moves a deploy key over SSH with its pinned host key, and a token's host with the port its remotes name", () => {
    const pin = edLine("git.example.com");
    const ssh = planMove(entry({ credential: { kind: "deploy-key", privateKey: KEY }, pin }), [p("p1", "acme", [["web", "ssh://git@git.example.com:2222/shop/web.git"]])]);
    expect(ssh.moved[0].connection).toMatchObject({ reach: "ssh://git.example.com:2222", identity: { kind: "key", name: "git.example.com" }, hostKey: pin });
    expect(ssh.moved[0].uses[0].scope).toBe("ssh://git.example.com:2222/shop/web");
    const http = planMove(entry({ host: "127.0.0.1" }), [p("p1", "acme", [["web", "http://127.0.0.1:4100/shop/web"]])]);
    expect(http.moved[0].connection.reach).toBe("http://127.0.0.1:4100");
  });
});

describe("the move, on the store", () => {
  it("marks an entry on this machine a fixture, whose route passes the host check, and one on the open web not (Verify F6)", async () => {
    const acme = await client();
    const loop = await product(acme.id, [["web", "http://127.0.0.1:4100/fixture-move/web"]]);
    const local = await product(acme.id, [["api", "ssh://git@localhost:2299/fixture-move/api.git"]]);
    const open = await product(acme.id, [["site", "https://git.example.com/fixture-move/site"]]);
    const file = path.join(mkdtempSync(path.join(tmpdir(), "afk-move-")), "git-hosts.json");
    const entries = [
      entry({ host: "127.0.0.1", repos: ["fixture-move/web"] }),
      entry({ host: "localhost", repos: ["fixture-move/api"], credential: { kind: "deploy-key", privateKey: KEY }, pin: edLine("localhost") }),
      entry({ host: "git.example.com", repos: ["fixture-move/site"] }),
    ];
    writeFileSync(file, JSON.stringify(entries), { mode: 0o600 });
    expect(planMove(entries[0], [loop]).moved[0].connection.fixture).toBe(true);
    expect(planMove(entries[1], [local]).moved[0].connection.fixture).toBe(true);
    expect(planMove(entries[2], [open]).moved[0].connection.fixture).toBe(false);
    await moveHostEntries(file);
    const { checkRouteHost, remoteOf } = await import("../git-hosts");
    const [webRoute] = landing(await readLandRoutes(loop));
    const [apiRoute] = landing(await readLandRoutes(local));
    const [siteRoute] = landing(await readLandRoutes(open));
    expect([webRoute.fixture, apiRoute.fixture, siteRoute.fixture]).toEqual([true, true, false]);
    // A repo that landed by its loopback entry before the deploy still lands by it after (criterion 4).
    await expect(checkRouteHost(webRoute, remoteOf(loop.repos[0].remoteUrl)!)).resolves.toBeNull();
    await expect(checkRouteHost(apiRoute, remoteOf(local.repos[0].remoteUrl)!)).resolves.toBeNull();
  });

  it("runs the move a look starts outside the look's request and count (Verify F5, Verification standard 2.44)", async () => {
    const acme = await client();
    await product(acme.id, [["web", "https://git.example.com/outside/web"]]);
    const e = entry({ repos: ["outside/web"] });
    mkdirSync(path.dirname(GIT_HOSTS_PATH), { recursive: true });
    writeFileSync(GIT_HOSTS_PATH, JSON.stringify([e]), { mode: 0o600 });
    resetHostMoveForTests();
    const note: RequestNote = { statements: 0, bytes: null, source: "person" };
    const counted = await countStatements(async () => withRequestNote(note, () => startHostMove()));
    await hostEntriesMoved();
    // The move wrote its connection, and none of its statements went to the look that started it.
    expect((await db.listClientConnections(acme.id)).map((c) => c.id)).toContain(movedId(e.id, acme.id));
    expect(counted.statements).toEqual([]);
    expect(note.statements).toBe(0);
  });

  it("writes each client's connection and land uses, keys at each client's path, marks the entry, and moves nothing twice (criteria 2 and 4)", async () => {
    const acme = await client();
    const globex = await client();
    const shop = await product(acme.id, [["web", "https://git.example.com/shop/web.git"]]);
    const bank = await product(globex.id, [["core", "git@git.example.com:bank/core.git"]]);
    const e = entry({ repos: ["shop/web", "bank/core"] });
    const file = path.join(mkdtempSync(path.join(tmpdir(), "afk-move-")), "git-hosts.json");
    writeFileSync(file, JSON.stringify([e]), { mode: 0o600 });
    expect(await moveHostEntries(file)).toBe(1);
    const mine = await db.listClientConnections(acme.id);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ clientId: acme.id, tool: "git", reach: "https://git.example.com", credentialRef: connectionCredentialRef(acme.id, mine[0].id) });
    expect(await readConnectionCredential(mine[0].credentialRef)).toEqual({ user: "oauth2", token: TOKEN });
    expect((await db.listClientConnections(globex.id))[0].credentialRef).toBe(connectionCredentialRef(globex.id, (await db.listClientConnections(globex.id))[0].id));
    expect(JSON.parse((await db.getSetting(MARK))!)).toContain(e.id);
    // The entry stays where it was for a release, and a second run leaves the store as it is.
    expect(existsSync(file)).toBe(true);
    expect(await moveHostEntries(file)).toBe(0);
    expect(await db.listClientConnections(acme.id)).toHaveLength(1);
    // The repo that landed by the entry lands by its use now, with no person's act (criterion 4).
    const routes = landing(await readLandRoutes(shop));
    expect(recordRoute(shop.repos[0], [], [], routes)).toBe("host");
    expect(hostOf(shop.repos[0].remoteUrl, routes)).toMatchObject({ clientName: acme.name, host: "git.example.com", repos: ["shop/web"] });
    // Each client's routes are its own: neither reaches the other's repo.
    expect(hostOf(bank.repos[0].remoteUrl, routes)).toBeNull();
    expect(hostOf(shop.repos[0].remoteUrl, landing(await readLandRoutes(bank)))).toBeNull();
  });
});

describe("a deploy key (AFK-9811)", () => {
  it("reads its host over SSH as a person types it", () => {
    expect(readReach("git", "git@Git.Acme.dev")).toBe("ssh://git.acme.dev");
    expect(readReach("git", "ssh://git@git.acme.dev:2222")).toBe("ssh://git.acme.dev:2222");
    expect(() => readReach("git", "ssh://git.acme.dev/group/app")).toThrow("Name the host alone, as ssh://git.acme.dev");
  });

  it("shows the host's key at Check, pins only the key its Admin confirmed, and refuses one a fresh scan no longer shows (criterion 1)", async () => {
    const acme = await client();
    shows(SHOWN);
    const made = await connectClient(acme.id, { tool: "git", reach: "ssh://127.0.0.1:2222", credential: { value: KEY }, lapsesAt: null }, { personId: null, fixtures: true });
    expect(made).toMatchObject({ reach: "ssh://127.0.0.1:2222", identity: { kind: "key", name: "127.0.0.1:2222" }, hostKey: null, lapsesAt: null, fixture: true });
    expect(await readConnectionCredential(made.credentialRef)).toEqual({ privateKey: KEY.trim() + "\n" });
    // Not trusted yet: Check shows the key.
    const checked = await changeClientConnection(acme.id, made.id, {}, { personId: null, fixtures: true });
    expect(hostKeyCheck(checked, (checked as { hostKeys?: [] }).hostKeys ?? [])).toEqual({ keys: [expect.objectContaining({ fingerprint: keyOfLine(SHOWN)!.fingerprint })], pinned: "none" });
    expect(scanned.at(-1)).toEqual(["127.0.0.1", 2222, undefined, null]);
    // A key the host no longer shows is never pinned.
    await expect(confirmHostKey(acme.id, checked.id, OTHER)).rejects.toThrow("127.0.0.1 no longer shows the key");
    const pinned = await confirmHostKey(acme.id, checked.id, SHOWN);
    expect(keyOfLine(pinned.hostKey!)!.fingerprint).toBe(keyOfLine(SHOWN)!.fingerprint);
    // Changed: the host shows another key now.
    shows(OTHER);
    const again = await changeClientConnection(acme.id, pinned.id, {}, { personId: null, fixtures: true });
    expect(again.hostKey).toBe(pinned.hostKey);
    expect(hostKeyCheck(again, (again as { hostKeys?: [] }).hostKeys ?? []).pinned).toBe("changed");
    const [view] = await clientConnectionViews(acme.id);
    expect(view).toMatchObject({ signIn: "A deploy key", deployKey: true, lands: true, kinds: ["code"], hostKey: { type: "ssh-ed25519", fingerprint: keyOfLine(SHOWN)!.fingerprint } });
    // Custody (AFK-9808's term 5): no view carries the key.
    expect(JSON.stringify(await clientConnectionViews(acme.id))).not.toContain("PRIVATE KEY");
  });

  it("pins the key confirmed in the dialog at Connect, held to a fresh scan", async () => {
    const acme = await client();
    shows(SHOWN);
    const made = await connectClient(acme.id, { tool: "git", reach: "git@127.0.0.1", credential: { value: KEY }, lapsesAt: null, hostKey: SHOWN }, { personId: null, fixtures: true });
    expect(keyOfLine(made.hostKey!)!.fingerprint).toBe(keyOfLine(SHOWN)!.fingerprint);
    await expect(connectClient(acme.id, { tool: "git", reach: "git@127.0.0.1", credential: { value: KEY }, lapsesAt: null, hostKey: OTHER }, { personId: null, fixtures: true })).rejects.toThrow(
      "no longer shows the key",
    );
  });

  it("refuses what isn't a deploy key, and a key with a passphrase", async () => {
    const acme = await client();
    await expect(connectClient(acme.id, { tool: "git", reach: "git@127.0.0.1", credential: { value: "nope" }, lapsesAt: null }, { personId: null, fixtures: true })).rejects.toThrow(
      "Paste the deploy key's private key, in OpenSSH or PEM form.",
    );
    await expect(
      connectClient(acme.id, { tool: "git", reach: "git@127.0.0.1", credential: { value: "-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nx\n-----END RSA PRIVATE KEY-----" }, lapsesAt: null }, { personId: null, fixtures: true }),
    ).rejects.toThrow("That key has a passphrase");
  });
});

describe("AFK-9808's terms on a client's git connections", () => {
  it("term 4: refuses a host inside, over SSH or HTTPS, and plain HTTP from a client's Admin, in the words table's words (criterion 7)", async () => {
    const acme = await client();
    shows(SHOWN);
    // As on a hub that sets no proxy: the session's own pod may.
    for (const name of ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]) vi.stubEnv(name, "");
    onTestFinished(() => void vi.unstubAllEnvs());
    for (const reach of ["ssh://10.0.0.4", "git@169.254.169.254", "https://10.1.2.3"]) {
      await expect(connectClient(acme.id, { tool: "git", reach, credential: { value: reach.startsWith("https") ? TOKEN : KEY }, lapsesAt: null }, { personId: null }), reach).rejects.toThrow(
        /^afk sends a credential only to a host on the open web: [\d.]+ resolves to a loopback, private, link-local or cluster address\.$/,
      );
    }
    await expect(connectClient(acme.id, { tool: "git", reach: "http://127.0.0.1:4100", credential: { value: TOKEN }, lapsesAt: null }, { personId: null })).rejects.toThrow(
      "afk sends a credential over HTTPS or SSH only. A plain-HTTP fixture on this machine is an Admin at All clients' to add.",
    );
    // A loopback fixture stays an Admin at All clients' to add.
    await expect(connectClient(acme.id, { tool: "git", reach: "http://127.0.0.1:4100", credential: { value: TOKEN }, lapsesAt: null }, { personId: null, fixtures: true })).resolves.toBeTruthy();
  });

  it("term 4 at every connect: an SSH host is checked again before git dials it, and a proxied hub's refusal says SSH doesn't go through the proxy", async () => {
    const { checkRouteHost, remoteOf } = await import("../git-hosts");
    for (const name of ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]) vi.stubEnv(name, "");
    await expect(checkRouteHost({ kind: "deploy-key" }, remoteOf("git@10.0.0.4:shop/web.git")!)).rejects.toThrow("10.0.0.4 resolves to a loopback");
    vi.stubEnv("HTTPS_PROXY", "http://proxy.acme.example:3128");
    try {
      await expect(checkRouteHost({ kind: "deploy-key" }, remoteOf("git@10.0.0.4:shop/web.git")!)).rejects.toThrow(
        "SSH doesn't go through the installation's proxy, so the hub must reach 10.0.0.4 itself; a token over HTTPS does go through it.",
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("term 4: a client's Admin is refused this machine over SSH at save, and only a fixture's route skips the check at connect (Verify F1)", async () => {
    const acme = await client();
    shows(SHOWN);
    for (const name of ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]) vi.stubEnv(name, "");
    onTestFinished(() => void vi.unstubAllEnvs());
    for (const reach of ["git@127.0.0.1", "ssh://localhost:22", "ssh://git@[::1]:2222"]) {
      await expect(connectClient(acme.id, { tool: "git", reach, credential: { value: KEY }, lapsesAt: null }, { personId: null }), reach).rejects.toThrow(
        /^afk sends a credential only to a host on the open web: .+ resolves to a loopback, private, link-local or cluster address\.$/,
      );
    }
    expect(scanned).toEqual([]);
    // An Admin at All clients' fixture is marked so, and stays one at a Check a client's Admin presses.
    const fixture = await connectClient(acme.id, { tool: "git", reach: "git@127.0.0.1", credential: { value: KEY }, lapsesAt: null }, { personId: null, fixtures: true });
    expect(fixture.fixture).toBe(true);
    expect((await changeClientConnection(acme.id, fixture.id, {}, { personId: null })).fixture).toBe(true);
    // At connect: a loopback host is refused on any route not marked a fixture, whatever wrote it.
    const { checkRouteHost, remoteOf } = await import("../git-hosts");
    for (const url of ["git@127.0.0.1:shop/web.git", "ssh://localhost/shop/web.git", "https://127.0.0.1/shop/web.git"]) {
      const kind = url.startsWith("https") ? ("token" as const) : ("deploy-key" as const);
      await expect(checkRouteHost({ kind }, remoteOf(url)!), url).rejects.toThrow("resolves to a loopback, private, link-local or cluster address");
      await expect(checkRouteHost({ kind, fixture: true }, remoteOf(url)!), url).resolves.toBeNull();
    }
  });

  it("terms 1, 2 and 7: a land use links only the product's own repo on its client's connection's host, outside the fence", async () => {
    const acme = await client();
    const globex = await client();
    shows(SHOWN);
    const conn = await connectClient(acme.id, { tool: "git", reach: "git@127.0.0.1", credential: { value: KEY }, lapsesAt: null, hostKey: SHOWN }, { personId: null, fixtures: true });
    const theirs = await connectClient(globex.id, { tool: "git", reach: "git@127.0.0.1", credential: { value: KEY }, lapsesAt: null }, { personId: null, fixtures: true });
    const shop = await product(acme.id, [
      ["web", "git@127.0.0.1:shop/web.git"],
      ["site", "https://github.com/acme/site"],
      ["shared", `git@127.0.0.1:shared/${tag()}.git`],
    ]);
    // Term 1: another client's connection is refused without naming whose it is.
    await expect(useForLanding(shop, theirs.id, "land", ["web"])).rejects.toThrow("No such connection on this client.");
    // Term 2: only the product's own repo, on the connection's host.
    await expect(useForLanding(shop, conn.id, "land", ["nope"])).rejects.toThrow(`${shop.name} has no repo nope.`);
    await expect(useForLanding(shop, conn.id, "land", ["site"])).rejects.toThrow("site's remote isn't on 127.0.0.1, which this connection reaches");
    // Term 7: a repo another client's product names is fenced.
    await product(globex.id, [["shared", shop.repos.find((r) => r.name === "shared")!.remoteUrl!]]);
    await expect(useForLanding(shop, conn.id, "land", ["shared"])).rejects.toThrow("Another client's product names");
    const used = await useForLanding(shop, conn.id, "land", ["web"]);
    expect(used).toMatchObject({ purpose: "land", act: "lands on shop/web", signIn: "A deploy key", place: "ssh://127.0.0.1/shop/web" });
    await expect(useForLanding(shop, conn.id, "land", ["web"])).rejects.toThrow(`${shop.name} already lands ssh://127.0.0.1/shop/web through a connection`);
    const imported = await useForLanding(shop, conn.id, "import", ["web"]);
    expect(imported.act).toBe("imports shop/web");
    // The land use is the route; an import alone isn't.
    const routes = await readLandRoutes(shop);
    expect(routes.map((r) => r.purpose).sort()).toEqual(["import", "land"]);
    expect(recordRoute({ remoteUrl: "git@127.0.0.1:shop/web.git", autoPush: true }, [], [], landing(routes))).toBe("host");
    expect((await connectionViews(shop.id)).map((v) => v.act)).toEqual(["lands on shop/web", "imports shop/web"]);
    // A product another team runs never lands.
    await expect(useForLanding(await product(acme.id, [], { managed: false }), conn.id, "land", ["web"])).rejects.toThrow("afk never lands into it");
  });
});

describe("the move's entries, deleted once a later build runs (AFK-10067)", () => {
  const holds = (file: string) => (existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as GitHostSecret[]).map((e) => e.id).sort() : []);

  it("keeps an entry while the build that moved it runs, deletes it at another's first run, and keeps one no client has been given until it is given (criteria 2 to 4)", async () => {
    const acme = await client();
    const shop = await product(acme.id, [["web", `https://git.example.com/later/${tag()}`]]);
    const named = entry({ repos: [remoteOf(shop.repos[0].remoteUrl)!.path] });
    const unclaimed = entry({ repos: [`nobody/${tag()}`] });
    const file = path.join(mkdtempSync(path.join(tmpdir(), "afk-move-")), "git-hosts.json");
    writeFileSync(file, JSON.stringify([named, unclaimed]), { mode: 0o600 });
    expect(await moveHostEntries(file, "build-1")).toBe(2);
    expect(JSON.parse((await db.getSetting(MOVED_BY))!)).toMatchObject({ [named.id]: "build-1", [unclaimed.id]: "build-1" });
    // The build that moved them runs again, as a restart does: both stay, so a rollback still lands by them.
    expect(await moveHostEntries(file, "build-1")).toBe(0);
    expect(holds(file)).toEqual([named.id, unclaimed.id].sort());
    // The next build deletes the one a client holds, and its repo lands through its use with no person's act.
    expect(await moveHostEntries(file, "build-2")).toBe(0);
    expect(holds(file)).toEqual([unclaimed.id]);
    expect(recordRoute(shop.repos[0], [], [], landing(await readLandRoutes(shop)))).toBe("host");
    // The one under No client's yet stays until it is given, and goes at the next build's run after.
    expect(await moveHostEntries(file, "build-3")).toBe(0);
    expect(holds(file)).toEqual([unclaimed.id]);
    await giveToClient(movedId(unclaimed.id, UNCLAIMED), acme.id);
    expect(await moveHostEntries(file, "build-3")).toBe(0);
    expect(existsSync(file)).toBe(false);
    // Nothing moves again once the entries are gone.
    expect(await db.listClientConnections(acme.id)).toHaveLength(2);
  });

  it("reads an entry marked before builds were named as an earlier build's, and deletes it", async () => {
    const acme = await client();
    await product(acme.id, [["web", "https://git.example.com/marked/web"]]);
    const e = entry({ repos: ["marked/web"] });
    const file = path.join(mkdtempSync(path.join(tmpdir(), "afk-move-")), "git-hosts.json");
    writeFileSync(file, JSON.stringify([e]), { mode: 0o600 });
    const marked = JSON.parse((await db.getSetting(MARK)) ?? "[]") as string[];
    await db.setSetting(MARK, JSON.stringify([...marked, e.id].sort()));
    expect(await moveHostEntries(file, "build-1")).toBe(0);
    expect(existsSync(file)).toBe(false);
  });
});

describe("No client's yet, and Give to a client… (criterion 3)", () => {
  it("lists a moved entry no product named, and gives it to a client with its key and its use", async () => {
    const e = entry({ repos: [`infra/${tag()}`] });
    const file = path.join(mkdtempSync(path.join(tmpdir(), "afk-move-")), "git-hosts.json");
    writeFileSync(file, JSON.stringify([e]), { mode: 0o600 });
    await moveHostEntries(file);
    const id = movedId(e.id, UNCLAIMED);
    const [view] = (await unclaimedViews()).filter((v) => v.id === id);
    expect(view).toMatchObject({ clientId: null, name: "git.example.com", signIn: "A token", uses: [expect.objectContaining({ productId: null, words: `lands on ${e.repos[0]}` })] });
    const before = (await db.getUnclaimed(id))!.credentialRef;
    expect(before).toBe(connectionCredentialRef(UNCLAIMED, id));
    const acme = await client();
    const given = await giveToClient(id, acme.id);
    expect(given).toMatchObject({ clientId: acme.id, credentialRef: connectionCredentialRef(acme.id, id) });
    expect(await readConnectionCredential(given.credentialRef)).toEqual({ user: "oauth2", token: TOKEN });
    await expect(readConnectionCredential(before)).rejects.toThrow("can't be read");
    expect((await unclaimedViews()).some((v) => v.id === id)).toBe(false);
    // Its use goes with it: a product of the client's that names the repo lands through it.
    const shop = await product(acme.id, [["legacy", `https://git.example.com/${e.repos[0]}`]]);
    expect(recordRoute(shop.repos[0], [], [], landing(await readLandRoutes(shop)))).toBe("host");
    await expect(giveToClient(id, acme.id)).rejects.toThrow("That connection is a client's already, or gone.");
    // Its use for every product is the connection's own: Disconnect takes it too, where no product's use holds the connection.
    expect(await disconnectClient(acme.id, id)).toBe(true);
    expect(landing(await readLandRoutes(shop))).toEqual([]);
  });
});
