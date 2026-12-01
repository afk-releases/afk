import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync } from "node:fs";

/**
 * AFK-9815. A client's read use through the gateway: the entries it renders
 * (`read-entries.ts`), each GitHub host's sources joined into one, the fence
 * read from every product at each orders, and its keys written and dropped
 * (`read-token.ts`). The gateway's own Envoy running these entries is
 * `cell-agent/gateway-read.envoy.test.ts`.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-read-use-"));
});

const { writes } = vi.hoisted(() => ({ writes: vi.fn(async (..._args: unknown[]) => {}) }));
vi.mock("./writer", async (real) => ({ ...(await real<typeof import("./writer")>()), gatewayWritable: () => true, writeForClient: writes }));

const db = {
  ...(await import("../store/bound/clients")),
  ...(await import("../store/bound/products")),
  ...(await import("../store/bound/connections")),
  ...(await import("../store/bound/cells")),
  ...(await import("../store/bound/settings")),
  ...(await import("../store/bound/egress")),
};
const { writeConnectionCredential } = await import("../connections/credential");
const { ciKey } = await import("./allow-list");
const { gatewayOrders } = await import("./orders");
const { joinEntries, joinHosts, longestRegex, READ_REGEX_LIMIT, READ_USE_LIMIT, readEntries, readFence, readListeners, readOverflow, regexSize, searchRegex } = await import("./read-entries");
const { clientReadListeners, readReach, refreshReadTokens } = await import("./read-token");
const { ciCredentialKey, readCredentialKey, recordWritten, writtenCredentials } = await import("./written");
const { BASE_LIST } = await import("./base-list");
const { setReadUse, stopReadUse } = await import("../connections/read-uses");
const { clientConnectionViews, useWords } = await import("../connections/connect");
const { clientCodeReads } = await import("./read-token");
const { codeReadLines } = await import("../code-read-words");

const tag = () => Math.random().toString(36).slice(2, 8);

beforeEach(() => writes.mockClear());
afterEach(() => vi.unstubAllEnvs());

describe("a read use's entries", () => {
  const source = { owner: "acme", origin: "https://github.com", repos: "all" as const, classic: true, git: "g", api: "a" };

  it("keys a git fetch and the owner's reads on GitHub, refuses a push and GraphQL, and holds a classic token's search to its owner", () => {
    const [gh, api] = readEntries(source);
    expect(gh.host).toBe("github.com");
    expect(gh.rules!.filter((r) => r.deny).map((r) => r.path)).toEqual(["^/[aA][cC][mM][eE]/[A-Za-z0-9._-]+(?:\\.git)?/git-receive-pack$", "^/[aA][cC][mM][eE]/[A-Za-z0-9._-]+(?:\\.git)?/info/refs$"]);
    expect(gh.rules!.filter((r) => r.inject).map((r) => [r.methods, r.query ?? null])).toEqual([
      [["GET", "HEAD"], { service: "git-upload-pack" }],
      [["POST"], null],
    ]);
    expect(api.rules!.map((r) => r.path)).toEqual(["^/graphql$", "^/repos/[aA][cC][mM][eE]/[A-Za-z0-9._-]+(?:/.*)?$", "^/(?:orgs|users)/[aA][cC][mM][eE](?:/.*)?$", "^/search/[a-z]+$"]);
    expect(api.rules![0].deny).toBe(true);
    expect(api.rules![3].search).toBe(searchRegex("acme", "all"));
    for (const r of api.rules!.slice(1)) expect(r.inject).toEqual([{ header: "authorization", credential: "a" }]);
  });

  it("matches the gateway's reading of a plain conjunction naming the owner, and never its no-key reading", () => {
    // Anchored as the gateway anchors it; RULE_LUA writes `@!` for two q's, the advanced syntax, a grouping or a boolean word.
    const re = new RegExp(`^@(?:${searchRegex("acme", "all")})$`);
    for (const h of ["@org:acme", "@user:acme repo:acme/app", "@org:acme -repo:acme/old"]) expect(re.test(h), h).toBe(true);
    for (const h of ["@!", "@", "@org:acme org:other", "@-org:acme", "@org:acme repo:other/x"]) expect(re.test(h), h).toBe(false);
  });

  it("reads a fine-grained token's or an App's search for no qualifier, held to one owner already", () => {
    const api = readEntries({ ...source, classic: false })[1];
    expect(api.rules!.at(-1)).toEqual({ methods: ["GET", "HEAD"], path: "^/search/[a-z]+$", inject: [{ header: "authorization", credential: "a" }] });
  });

  it("puts no key in on a fenced repo, and with one fenced, none on the owner's pages or a search", () => {
    const [gh, api] = readEntries({ ...source, classic: false }, ["theirs"]);
    const bare = gh.rules!.filter((r) => r.bare);
    expect(bare.map((r) => [r.methods, r.path])).toEqual([[["GET", "HEAD", "POST"], "^/[aA][cC][mM][eE]/(?:[tT][hH][eE][iI][rR][sS])(?:\\.git)?/(?:info/refs|git-upload-pack)$"]]);
    // A push stays refused ahead of it.
    expect(gh.rules!.findIndex((r) => r.deny)).toBeLessThan(gh.rules!.findIndex((r) => r.bare));
    // The fence's rules come before any that puts the key in.
    expect(gh.rules!.findIndex((r) => r.bare)).toBeLessThan(gh.rules!.findIndex((r) => r.inject));
    expect(api.rules!.map((r) => r.path)).toEqual(["^/graphql$", "^/repos/[aA][cC][mM][eE]/(?:[tT][hH][eE][iI][rR][sS])(?:/.*)?$", "^/repos/[aA][cC][mM][eE]/[A-Za-z0-9._-]+(?:/.*)?$"]);
  });

  it("holds some repos' search to those repos, whatever the token", () => {
    const api = readEntries({ ...source, classic: false, repos: ["app", "lib"] })[1];
    expect(api.rules!.map((r) => r.path)).toEqual(["^/graphql$", "^/repos/[aA][cC][mM][eE]/(?:[aA][pP][pP]|[lL][iI][bB])(?:/.*)?$", "^/search/[a-z]+$"]);
    expect(api.rules!.at(-1)!.search).toBe(searchRegex("acme", ["app", "lib"]));
    // A repo named past what GitHub spells, or every repo fenced, leaves nothing to read.
    expect(readEntries({ ...source, repos: ["a%2Fb"] })).toEqual([]);
    expect(readEntries({ ...source, repos: ["theirs"] }, ["Theirs"])).toEqual([]);
  });

  it("keys a git fetch of each repo on another host, and nothing else there", () => {
    const [e, ...rest] = readEntries({ owner: null, origin: "https://gitlab.acme.dev:8443", repos: ["pay/api", "pay/web"], classic: false, git: "g", api: null }, ["pay/web"]);
    expect(rest).toEqual([]);
    expect(e).toMatchObject({ host: "gitlab.acme.dev", port: 8443, mode: "inspect" });
    expect(e.rules!.map((r) => r.path)).toEqual(["^/(?:[pP][aA][yY]/[aA][pP][iI])(?:\\.git)?/info/refs$", "^/(?:[pP][aA][yY]/[aA][pP][iI])(?:\\.git)?/git-upload-pack$"]);
    expect(readEntries({ owner: null, origin: "https://gitlab.acme.dev", repos: "all", classic: false, git: "g", api: null })).toEqual([]);
  });
});

describe("a read use's regexes, held to what the gateway's Envoy loads (AFK-10348)", () => {
  const long = (n: number, c = "k") => c.repeat(n);
  const source = (owner: string, repos: string[] | "all", classic = true) => ({ owner, origin: "https://github.com", repos, classic, git: "g", api: "a" });

  it("matches a name in either case with ASCII classes alone, never a Kelvin sign", () => {
    const path = readEntries(source("Kit", ["sky"]))[1].rules!.find((r) => r.inject && r.path?.startsWith("^/repos/"))!.path!;
    const re = new RegExp(path);
    for (const p of ["/repos/kit/sky", "/repos/KIT/Sky/pulls"]) expect(re.test(p), p).toBe(true);
    for (const p of ["/repos/\u212Ait/sky", "/repos/kit/\u017Fky"]) expect(re.test(JSON.parse(`"${p}"`)), p).toBe(false);
    expect(path).not.toContain("(?i");
  });

  it("renders GitHub's longest owner with a long repo on either token, and nothing past the limit", () => {
    for (const classic of [true, false]) {
      for (const repos of ["all" as const, [long(100)]]) {
        const out = readEntries(source(long(39), repos, classic));
        expect(out.map((e) => e.host)).toEqual(["github.com", "api.github.com"]);
        expect(longestRegex(out)).toBeLessThanOrEqual(READ_REGEX_LIMIT);
      }
    }
  });
});

describe("a read use's names, split across rules and held to what it may write into the cell's config (AFK-10360)", () => {
  const long = (n: number, c = "k") => c.repeat(n);
  const source = (owner: string, repos: string[] | "all", classic = true) => ({ owner, origin: "https://github.com", repos, classic, git: "g", api: "a" });
  const fence = (n: number, letters = 40) => Array.from({ length: n }, (_, i) => `${i}`.padEnd(letters, "s"));

  it("renders a whole owner beside 200 fenced repos of 40 letters, every fenced repo in a rule with no key ahead of the keyed ones", () => {
    const fenced = fence(200);
    const [gh, api] = readEntries(source(long(39), "all"), fenced);
    expect(longestRegex([gh, api])).toBeLessThanOrEqual(READ_REGEX_LIMIT);
    for (const e of [gh, api]) {
      const bare = e.rules!.filter((r) => r.bare);
      expect(bare.length).toBeGreaterThan(1);
      expect(e.rules!.findLastIndex((r) => r.bare)).toBeLessThan(e.rules!.findIndex((r) => r.inject));
      for (const f of [fenced[0], fenced[199], fenced[199].toUpperCase()]) {
        const path = e.host === "github.com" ? `/${long(39)}/${f}/info/refs` : `/repos/${long(39)}/${f}/pulls`;
        // The first rule a fenced repo's fetch meets, past a push's refusals, puts nothing in.
        expect(e.rules!.find((r) => !r.deny && r.path && new RegExp(r.path).test(path))?.bare, path).toBe(true);
      }
    }
    expect(readOverflow({ owner: long(39), origin: "https://github.com", repos: "all" }, fenced)).toBeNull();
  });

  it("puts no fenced rule on a use naming repos, whose keyed rules name none of them", () => {
    const out = readEntries(source("acme", ["app", "theirs"]), ["Theirs", ...fence(200)]);
    expect(out.flatMap((e) => e.rules!).filter((r) => r.bare)).toEqual([]);
    expect(out.flatMap((e) => e.rules!).some((r) => r.path && new RegExp(r.path).test("/repos/acme/theirs"))).toBe(false);
  });

  it("splits a use's own names across rules under the regex limit, and sends a search no regex can hold with no key", () => {
    const repos = Array.from({ length: 30 }, (_, i) => `${i}${long(99)}`);
    const [gh, api] = readEntries(source(long(39), repos));
    expect(longestRegex([gh, api])).toBeLessThanOrEqual(READ_REGEX_LIMIT);
    expect(gh.rules!.filter((r) => r.inject).length).toBeGreaterThan(2);
    expect(api.rules!.filter((r) => r.inject).length).toBeGreaterThan(1);
    // Every repo named still gets its key, the last as the first.
    for (const r of [repos[0], repos[29]]) expect(api.rules!.some((x) => x.inject && new RegExp(x.path!).test(`/repos/${long(39)}/${r}`)), r).toBe(true);
    expect(searchRegex(long(39), repos).length).toBeGreaterThan(READ_REGEX_LIMIT);
    expect(api.rules!.some((r) => r.path === "^/search/[a-z]+$")).toBe(false);
    // Another host's paths split the same way.
    const paths = Array.from({ length: 30 }, (_, i) => `pay/${i}${long(95)}`);
    const [host] = readEntries({ owner: null, origin: "https://gitlab.acme.dev", repos: paths, classic: false, git: "g", api: null });
    expect(host.rules!.length).toBeGreaterThan(2);
    expect(longestRegex([host])).toBeLessThanOrEqual(READ_REGEX_LIMIT);
  });

  it("renders nothing past what a use may write, its own names or the fence, counted in every listener its client's variants carry it in", () => {
    const many = Array.from({ length: 200 }, (_, i) => `${i}${long(99)}`);
    expect(regexSize(readEntries(source(long(39), many.slice(0, 100))))).toBeLessThanOrEqual(READ_USE_LIMIT);
    expect(readEntries(source(long(39), many))).toEqual([]);
    const over = readOverflow({ owner: long(39), origin: "https://github.com", repos: many })!;
    expect(over).toMatchObject({ by: "names" });
    const fit = (over as { fit: number }).fit;
    expect(fit).toBeGreaterThan(100);
    expect(readEntries(source(long(39), many.slice(0, fit))).length).toBe(2);
    expect(readEntries(source(long(39), many.slice(0, fit + 1)))).toEqual([]);
    // Four listeners hold a quarter as much.
    expect(readEntries(source(long(39), many.slice(0, fit)), [], 4)).toEqual([]);
    expect((readOverflow({ owner: long(39), origin: "https://github.com", repos: many }, [], 4) as { fit: number }).fit).toBeLessThan(fit / 3);
    // A whole owner is never past it by its own names, only by the fence beside it.
    const big = fence(1_000);
    expect(readEntries(source(long(39), "all"), big)).toEqual([]);
    expect(readOverflow({ owner: long(39), origin: "https://github.com", repos: "all" }, big)).toEqual({ by: "fence" });
    expect(readOverflow({ owner: long(39), origin: "https://github.com", repos: "all" }, [], 100)).toBeNull();
    expect(readEntries(source(long(39), "all"), fence(200), 4)).toEqual([]);
  });

  it("counts one pair of listeners every variant shares, and one for each product meeting GitHub through a source of its own", () => {
    const stored = [
      { productId: "p2", host: "GitHub.com" },
      { productId: "p3", host: "registry.npmjs.org" },
      { productId: "p9", host: "api.github.com" },
    ];
    expect(readListeners(["p1", "p2", "p3"], new Set(), [])).toBe(1);
    expect(readListeners(["p1", "p2", "p3"], new Set(["p1"]), stored)).toBe(3);
  });
});

describe("a classic token's search qualifiers", () => {
  const re = (repos: string[] | "all") => new RegExp(`^(?:${searchRegex("acme", repos)})$`);
  it("are let through only where every one names the owner, or a repo in scope, and one at least isn't negated", () => {
    for (const q of ["org:acme", "user:acme", "repo:acme/app", "org:acme -repo:acme/old", "-repo:acme/old org:acme"]) expect(re("all").test(q), q).toBe(true);
    for (const q of ["", "org:other", "org:acme org:other", "-org:acme", "org:acme repo:other/x", "org:acmeco", "repo:acme/app/x", "!"]) expect(re("all").test(q), q).toBe(false);
    expect(re(["app"]).test("repo:acme/app")).toBe(true);
    for (const q of ["org:acme", "repo:acme/lib", "repo:acme/app org:acme"]) expect(re(["app"]).test(q), q).toBe(false);
  });
});

describe("one entry per host", () => {
  it("puts every source's path rules before any source's catch-all, each entry's key on its own rules", () => {
    const ci = { host: "api.github.com", mode: "inspect" as const, rules: [{ methods: ["GET"], path: "^/repos/acme/app/actions(?:/.*)?$" }, { methods: [], bare: true }], inject: [{ header: "authorization", credential: "ci" }] };
    const own = { host: "api.github.com", mode: "inspect" as const, inject: [{ header: "authorization", credential: "own" }] };
    const base = BASE_LIST.find((e) => e.host === "api.github.com")!;
    const joined = joinEntries([ci, own, base])!;
    expect(joined.inject).toBeUndefined();
    expect(joined.rules).toEqual([
      { methods: ["GET"], path: "^/repos/acme/app/actions(?:/.*)?$", inject: [{ header: "authorization", credential: "ci" }] },
      { methods: [], bare: true },
      { methods: [], inject: [{ header: "authorization", credential: "own" }] },
      ...base.rules!,
    ]);
    expect(joinEntries([ci, { ...own, sigv4: { service: "s", region: "r", credential: "k" } }])).toBeNull();
    expect(joinEntries([ci, { host: "api.github.com", mode: "tunnel" }])).toBeNull();
  });

  it("joins a variant's sources for GitHub's hosts, the latest first, then the read use's, then the base list's", () => {
    const ci = { host: "api.github.com", mode: "inspect" as const, rules: [{ methods: ["GET"], path: "^/ci$" }], inject: [{ header: "authorization", credential: "ci" }] };
    const writer = { host: "api.github.com", mode: "inspect" as const, rules: [{ methods: [], path: "^/w$" }], inject: [{ header: "authorization", credential: "w" }] };
    const read = readEntries({ owner: "acme", origin: "https://github.com", repos: "all", classic: false, git: "g", api: "a" });
    const other = { host: "registry.fixture.test", mode: "tunnel" as const };
    const out = joinHosts([other, ci, writer], BASE_LIST, read);
    expect(out.map((e) => e.host)).toEqual(["registry.fixture.test", "api.github.com", "github.com"]);
    const api = out[1];
    expect(api.rules!.slice(0, 3).map((r) => r.path)).toEqual(["^/w$", "^/ci$", "^/graphql$"]);
    expect(api.rules!.at(-1)).toEqual(BASE_LIST.find((e) => e.host === "api.github.com")!.rules!.at(-1));
    // Nothing to join leaves the variant as it was.
    expect(joinHosts([other], BASE_LIST, [])).toEqual([other]);
  });
});

/** A token connection of the client's on `reach`, as a connect writes it. */
async function tokenConnection(clientId: string, reach: string, token = "ghp_fixtureNotARealToken") {
  const id = crypto.randomUUID();
  const credentialRef = await writeConnectionCredential(clientId, id, { user: "", token });
  return (await db.putConnection({ id, clientId, tool: "git", reach, identity: { kind: "user", name: "fixture-user" }, credentialRef, lapsesAt: null }))!.row;
}

async function readUse(connectionId: string, scope: string) {
  return (await db.putUse({ id: crypto.randomUUID(), connectionId, productId: null, purpose: "read", scope, public: false }))!.row;
}

/** A cell whose agent says what its gateway takes. */
async function cellSaying(said: Record<string, boolean>) {
  const cell = await db.addCell(`cell-${tag()}`, "Test cell");
  await db.reportCell(cell.id, {
    name: "Test cell",
    provider: null,
    cluster: null,
    poolType: null,
    sessionBudget: 2,
    chartVersion: null,
    agentVersion: null,
    architectures: [],
    environments: null,
    gatewayConfig: { bytes: 1, largest: "lds.yaml", largestBytes: 1, at: new Date().toISOString(), ...said },
  } as never);
  return cell;
}

describe("a client's read use in its cell's orders", () => {
  it("writes the use's keys, and every session of the client but research, evals and unreviewed code meets them", async () => {
    const cell = await cellSaying({ ruleKeys: true });
    const client = await db.createClient(`Acme ${tag()}`);
    await db.updateClient(client.id, { cellId: cell.id });
    const product = await db.createProduct(`Pay ${tag()}`, { clientId: client.id });
    const owner = `acme-${tag()}`;
    const conn = await tokenConnection(client.id, `https://github.com/${owner}`);
    const use = await readUse(conn.id, "*");
    await refreshReadTokens({ clientId: client.id });
    const written = await writtenCredentials();
    const gitKey = readCredentialKey(client.id, conn.id, "git");
    const apiKey = readCredentialKey(client.id, conn.id, "api");
    expect(written[gitKey]).toMatchObject({ client: client.id, read: { use: use.id, owner, repos: "all", classic: true, host: "git" } });
    expect(written[apiKey]).toMatchObject({ read: { host: "api" } });
    const values = writes.mock.calls.flatMap((c) => c[1] as { key: string; data: { value: string } }[]).map((w) => [w.key, w.data.value]);
    expect(values).toContainEqual([gitKey, `Basic ${Buffer.from("x-access-token:ghp_fixtureNotARealToken").toString("base64")}`]);
    expect(values).toContainEqual([apiKey, "Bearer ghp_fixtureNotARealToken"]);

    const orders = await gatewayOrders(cell.id);
    const mine = orders.clients.find((c) => c.id === client.id)!;
    expect(orders.credentials.filter((c) => c.client === client.id).map((c) => c.key)).toEqual(expect.arrayContaining([gitKey, apiKey]));
    const variant = (id: string, job?: string) => mine.products.find((p) => p.id === id && p.job === job && !p.session)!;
    const keysOn = (entries: { host: string; rules?: { inject?: { credential: string }[] }[] }[], host: string) =>
      [...new Set(entries.filter((e) => e.host === host).flatMap((e) => (e.rules ?? []).flatMap((r) => (r.inject ?? []).map((i) => i.credential))))];
    // The product's own sessions and the client's own, one entry for each GitHub host.
    for (const v of [variant(product.id), variant(`client-${client.id}`)]) {
      expect(v.entries.filter((e) => e.host === "api.github.com")).toHaveLength(1);
      expect(keysOn(v.entries, "github.com")).toEqual([gitKey]);
      expect(keysOn(v.entries, "api.github.com")).toEqual([apiKey]);
    }
    // Research holds no client data, an eval nothing of the product's, and a check runs code nobody reviewed.
    expect(keysOn(variant(product.id, "research").entries, "api.github.com")).toEqual([]);
    expect(keysOn(variant(product.id, "eval").entries, "api.github.com")).toEqual([]);
    expect(keysOn(variant(product.id, "check").entries, "api.github.com")).toEqual([]);

    // A cell whose agent takes no key by rule meets none of it.
    const older = await cellSaying({});
    await db.updateClient(client.id, { cellId: older.id });
    const old = await gatewayOrders(older.id);
    expect(old.credentials.map((c) => c.key)).not.toContain(gitKey);
    expect(keysOn(old.clients.find((c) => c.id === client.id)!.products.find((p) => p.id === product.id && !p.job)!.entries, "github.com")).toEqual([]);
  });

  it("joins Reading CI's rule with the read use's on api.github.com, each key on its own paths", async () => {
    const cell = await cellSaying({ ruleKeys: true });
    const client = await db.createClient(`Acme ${tag()}`);
    await db.updateClient(client.id, { cellId: cell.id });
    const product = await db.createProduct(`Pay ${tag()}`, { clientId: client.id });
    const owner = `acme-${tag()}`;
    await readUse((await tokenConnection(client.id, `https://github.com/${owner}`)).id, "*");
    await refreshReadTokens({ clientId: client.id });
    await db.setSetting(ciKey(product.id), "on");
    await recordWritten(ciCredentialKey(client.id, product.id), { client: client.id, remoteKey: "ci", property: "value", product: product.id, ci: [`${owner}/app`] });
    const v = (await gatewayOrders(cell.id)).clients.find((c) => c.id === client.id)!.products.find((p) => p.id === product.id && !p.job && !p.session)!;
    const api = v.entries.filter((e) => e.host === "api.github.com");
    expect(api).toHaveLength(1);
    const keyed = api[0].rules!.filter((r) => r.inject).map((r) => [r.path, r.inject![0].credential]);
    expect(keyed[0]).toEqual([expect.stringContaining("/actions"), ciCredentialKey(client.id, product.id)]);
    expect(keyed.slice(1).every(([, k]) => k !== ciCredentialKey(client.id, product.id))).toBe(true);
  });

  it("fences a repo another client's product names under the owner, and the whole owner where that client came first, as the products stand at each orders", async () => {
    const cell = await cellSaying({ ruleKeys: true });
    const ours = await db.createClient(`Acme ${tag()}`);
    const theirs = await db.createClient(`Globex ${tag()}`);
    await db.updateClient(ours.id, { cellId: cell.id });
    const owner = `shared-${tag()}`;
    // Ours named the owner first, with a checkout.
    const a = await db.createProduct(`A ${tag()}`, { clientId: ours.id });
    const repoA = await db.createProductRepo(a.id, "a", { remoteUrl: `https://github.com/${owner}/a.git` });
    mkdirSync(`${repoA.localPath}/.git`, { recursive: true });
    await readUse((await tokenConnection(ours.id, `https://github.com/${owner}`)).id, "*");
    await refreshReadTokens({ clientId: ours.id });
    const apiRules = async () => (await gatewayOrders(cell.id)).clients.find((c) => c.id === ours.id)!.products.find((p) => p.id === a.id && !p.job && !p.session)!.entries.find((e) => e.host === "api.github.com")!.rules!;
    expect((await apiRules()).some((r) => r.path === "^/search/[a-z]+$")).toBe(true);

    // Another client's product names a repo there: from the next orders, no key on it, and no search with one.
    const b = await db.createProduct(`B ${tag()}`, { clientId: theirs.id });
    await db.createProductRepo(b.id, "b", { remoteUrl: `https://github.com/${owner}/b.git` });
    const fenced = await apiRules();
    expect(fenced.find((r) => r.bare && r.path?.includes("(?:[bB])"))).toBeTruthy();
    expect(fenced.some((r) => r.path === "^/search/[a-z]+$")).toBe(false);

    // Where the other client came first, nothing of the owner is read with the key at all.
    expect(readFence(theirs.id, { owner, origin: "https://github.com" }, await db.listProducts())).toEqual({ whole: true, repos: ["a"] });
    expect(readFence(ours.id, { owner, origin: "https://github.com" }, await db.listProducts())).toEqual({ whole: false, repos: ["b"] });
  });

  it("saves a whole owner beside a fence past the bound, and says on the client's Connections what each use that renders nothing reaches now, and why (AFK-10360)", async () => {
    const cell = await cellSaying({ ruleKeys: true });
    const ours = await db.createClient(`Acme ${tag()}`);
    const theirs = await db.createClient(`Globex ${tag()}`);
    await db.updateClient(ours.id, { cellId: cell.id });
    const owner = `shared-${tag()}`;
    const a = await db.createProduct(`A ${tag()}`, { clientId: ours.id });
    const repoA = await db.createProductRepo(a.id, "a", { remoteUrl: `https://github.com/${owner}/a.git` });
    mkdirSync(`${repoA.localPath}/.git`, { recursive: true });
    const conn = await tokenConnection(ours.id, `https://github.com/${owner}`);
    // 300 repos of 90 letters under the owner, another client's: past what one use may write beside every repo.
    const b = await db.createProduct(`B ${tag()}`, { clientId: theirs.id });
    for (let i = 0; i < 300; i++) await db.createProductRepo(b.id, `b${i}`, { remoteUrl: `https://github.com/${owner}/${`${i}`.padEnd(90, "x")}.git` });
    const { use } = await setReadUse(ours.id, conn.id, { repos: "*" });
    await refreshReadTokens({ clientId: ours.id });
    const row = async (id: string) => (await clientConnectionViews(ours.id)).flatMap((c) => c.uses).find((u) => u.id === id)!.words;
    expect(await row(use.id)).toBe(`reads nothing now: the gateway can't hold the rules that keep out the 300 repos other clients' products name under ${owner} beside every repo. Name the repos it reads instead`);
    const api = (await gatewayOrders(cell.id)).clients.find((c) => c.id === ours.id)!.products.find((p) => p.id === a.id && !p.job && !p.session)!.entries.find((e) => e.host === "api.github.com");
    expect(api?.rules?.some((r) => r.inject?.some((i) => i.credential === readCredentialKey(ours.id, conn.id, "api")))).toBeFalsy();
    expect(await clientCodeReads(ours.id)).toEqual([]);
    // Named instead, its repos carry no fence, and it reads them.
    const named = await setReadUse(ours.id, conn.id, { repos: `${owner}/a` });
    expect(await row(named.use.id)).toBe("reads a");

    // Every repo a use names fenced, or the whole owner another client named first.
    const other = `other-${tag()}`;
    const repoO = await db.createProductRepo(a.id, "o", { remoteUrl: `https://github.com/${other}/o.git` });
    mkdirSync(`${repoO.localPath}/.git`, { recursive: true });
    await db.createProductRepo(b.id, "g", { remoteUrl: `https://github.com/${other}/g.git` });
    const onOther = await readUse((await tokenConnection(ours.id, `https://github.com/${other}`)).id, `https://github.com/${other}/g`);
    expect(await row(onOther.id)).toBe("reads nothing now: other clients' products name every repo it reads");
    const third = `third-${tag()}`;
    await db.createProductRepo(b.id, "h", { remoteUrl: `https://github.com/${third}/h.git` });
    const onThird = await readUse((await tokenConnection(ours.id, `https://github.com/${third}`)).id, "*");
    expect(await row(onThird.id)).toBe(`reads nothing now: another client's product named the GitHub owner ${third} first`);
  }, 60_000);

  it("counts the client's listeners from its products' Reading CI and their allow-lists' GitHub hosts, and no other client's (AFK-10360)", async () => {
    const ours = await db.createClient(`Acme ${tag()}`);
    const [a, b, c] = [await db.createProduct(`A ${tag()}`, { clientId: ours.id }), await db.createProduct(`B ${tag()}`, { clientId: ours.id }), await db.createProduct(`C ${tag()}`, { clientId: ours.id })];
    expect(await clientReadListeners(ours.id)).toBe(1);
    await db.setSetting(ciKey(a.id), "on");
    await db.putEgressEntry(b.id, "API.GitHub.com", 443, { mode: "inspect" }, "its own", "x");
    await db.putEgressEntry(c.id, "registry.npmjs.org", 443, { mode: "inspect" }, "not GitHub", "x");
    const theirs = await db.createProduct(`G ${tag()}`, { clientId: (await db.createClient(`Globex ${tag()}`)).id });
    await db.putEgressEntry(theirs.id, "github.com", 443, { mode: "inspect" }, "another client's", "x");
    expect(await clientReadListeners(ours.id)).toBe(3);
  });

  it("writes a use gone, or one moved off a host, empty and forgets it", async () => {
    const client = await db.createClient(`Acme ${tag()}`);
    const conn = await tokenConnection(client.id, `https://github.com/acme-${tag()}`);
    const use = await readUse(conn.id, "*");
    await refreshReadTokens({ clientId: client.id });
    const gitKey = readCredentialKey(client.id, conn.id, "git");
    expect((await writtenCredentials())[gitKey]).toBeTruthy();
    await db.deleteUse(use.id);
    writes.mockClear();
    await refreshReadTokens({ clientId: client.id });
    expect((await writtenCredentials())[gitKey]).toBeUndefined();
    expect(writes.mock.calls.flatMap((c) => c[1] as { key: string; data: { value: string } }[]).find((w) => w.key === gitKey)?.data.value).toBe("");
  });

  it("reads a use's scope as the gateway's reach: a whole owner, some repos, or repos on another host", () => {
    expect(readReach({ tool: "git", reach: "https://github.com/acme" }, "*")).toEqual({ owner: "acme", origin: "https://github.com", repos: "all" });
    expect(readReach({ tool: "git", reach: "https://github.com/acme" }, "https://github.com/acme/app, https://github.com/acme/lib.git")).toEqual({ owner: "acme", origin: "https://github.com", repos: ["app", "lib"] });
    expect(readReach({ tool: "github", reach: "acme" }, "acme/app")).toEqual({ owner: "acme", origin: "https://github.com", repos: ["app"] });
    expect(readReach({ tool: "git", reach: "https://gitlab.acme.dev" }, "https://gitlab.acme.dev/pay/api.git")).toEqual({ owner: null, origin: "https://gitlab.acme.dev", repos: ["pay/api"] });
    expect(readReach({ tool: "git", reach: "https://gitlab.acme.dev" }, "*")).toBeNull();
    expect(readReach({ tool: "confluence", reach: "acme.atlassian.net" }, "PAY")).toBeNull();
  });
});

describe("Read by every session… on code (AFK-9815)", () => {
  it("sets every repo under the owner, writes the gateway's keys at once, says it on the row, and stops it", async () => {
    const client = await db.createClient(`Acme ${tag()}`);
    const owner = `acme-${tag()}`;
    const conn = await tokenConnection(client.id, `https://github.com/${owner}`);
    writes.mockClear();
    const { use } = await setReadUse(client.id, conn.id, { repos: "*" });
    expect(use).toMatchObject({ purpose: "read", productId: null, scope: "*" });
    expect(useWords("git", conn.reach, "read", "*")).toBe("reads every repo");
    expect(useWords("git", conn.reach, "read", `https://github.com/${owner}/app, https://github.com/${owner}/lib`)).toBe("reads app and lib");
    const gitKey = readCredentialKey(client.id, conn.id, "git");
    expect((await writtenCredentials())[gitKey]?.read?.repos).toBe("all");
    // Some repos in place of every one: the same use, its key written again for them.
    const { use: again, replaced } = await setReadUse(client.id, conn.id, { repos: `${owner}/app, ${owner}/lib` });
    expect(again.id).toBe(use.id);
    expect(replaced?.scope).toBe("*");
    expect(again.scope).toBe(`https://github.com/${owner}/app, https://github.com/${owner}/lib`);
    expect((await writtenCredentials())[gitKey]?.read?.repos).toEqual(["app", "lib"]);
    expect(await stopReadUse(client.id, conn.id)).toMatchObject({ id: use.id });
    expect((await writtenCredentials())[gitKey]).toBeUndefined();
  });

  it("refuses a repo outside the owner, every repo on another host, a second read of one owner, and an owner another client holds first", async () => {
    const client = await db.createClient(`Acme ${tag()}`);
    const owner = `acme-${tag()}`;
    const conn = await tokenConnection(client.id, `https://github.com/${owner}`);
    await expect(setReadUse(client.id, conn.id, { repos: "globex/api" })).rejects.toThrow(`isn't under ${owner}, which this connection reaches`);
    await expect(setReadUse(client.id, conn.id, { repos: "" })).rejects.toThrow("Choose every repo, or name the repos.");
    const host = await tokenConnection(client.id, "https://gitlab.acme.dev");
    await expect(setReadUse(client.id, host.id, { repos: "*" })).rejects.toThrow("every repo is read only under a GitHub owner");
    await setReadUse(client.id, host.id, { repos: "pay/api" });
    await setReadUse(client.id, conn.id, { repos: "*" });
    const second = await tokenConnection(client.id, `https://github.com/${owner}`);
    await db.renameConnection(conn.id, "Acme's reading token");
    await expect(setReadUse(client.id, second.id, { repos: "*" })).rejects.toThrow("Acme's reading token already gives every session of");

    // Another client named a repo under a second owner first, with a checkout: that owner isn't this client's to read whole.
    const other = await db.createClient(`Globex ${tag()}`);
    const shared = `shared-${tag()}`;
    const theirs = await db.createProduct(`G ${tag()}`, { clientId: other.id });
    await db.createProductRepo(theirs.id, "g", { remoteUrl: `https://github.com/${shared}/g.git` });
    const onShared = await tokenConnection(client.id, `https://github.com/${shared}`);
    await expect(setReadUse(client.id, onShared.id, { repos: "*" })).rejects.toThrow(`Another client's product names the GitHub owner ${shared}`);
    // A Confluence connection keeps its own branch, and anything else is refused by name.
    const ssh = (await db.putConnection({ id: crypto.randomUUID(), clientId: client.id, tool: "git", reach: "http://127.0.0.1:4100", identity: { kind: "user", name: "x" }, credentialRef: "x", lapsesAt: null }))!.row;
    await expect(setReadUse(client.id, ssh.id, { repos: "a/b" })).rejects.toThrow("are read by every session");
    // The reader App's repos are read from its key first, and a key afk can't read is refused by name rather than failing the write.
    const app = (await db.putConnection({ id: crypto.randomUUID(), clientId: client.id, tool: "github", reach: owner, identity: { kind: "app", name: "afk-reader" }, credentialRef: "/nowhere/key.json", lapsesAt: null }))!.row;
    await expect(setReadUse(client.id, app.id, { repos: "app" })).rejects.toThrow("afk can't read the key");
  });

  it("refuses repos whose rules the gateway's Envoy couldn't load, saying how many fit (AFK-10348)", async () => {
    const client = await db.createClient(`Acme ${tag()}`);
    const owner = `acme-${tag()}`;
    const conn = await tokenConnection(client.id, `https://github.com/${owner}`);
    const many = Array.from({ length: 200 }, (_, i) => `${owner}/${i}${"k".repeat(99)}`).join(", ");
    await expect(setReadUse(client.id, conn.id, { repos: many })).rejects.toThrow(/The gateway can't hold the rules for these 200 repos, since their names are too long together\. Name at most \d+ of them, or choose every repo under acme-/);
    expect(await setReadUse(client.id, conn.id, { repos: `${owner}/${"k".repeat(100)}` })).toMatchObject({ use: { purpose: "read" } });
  });

  it("tells the briefing what the client's sessions read, only where its cell's gateway takes keys by rule", async () => {
    const cell = await cellSaying({ ruleKeys: true });
    const client = await db.createClient(`Acme ${tag()}`);
    const owner = `acme-${tag()}`;
    await setReadUse(client.id, (await tokenConnection(client.id, `https://github.com/${owner}`)).id, { repos: "*" });
    expect(await clientCodeReads(client.id)).toEqual([]);
    await db.updateClient(client.id, { cellId: cell.id });
    const reads = await clientCodeReads(client.id);
    expect(reads).toEqual([{ owner, host: "github.com", repos: "all", classic: true, fenced: false }]);
    expect(codeReadLines("Acme", reads)[0]).toContain(`every repo under ${owner} on GitHub`);
  });
});
