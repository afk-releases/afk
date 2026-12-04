import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync } from "node:crypto";

/**
 * afk's reader App on GitHub (AFK-2650), against a GitHub fake: the
 * callback's checks of the state and of what the installing person
 * reaches, each connection bound to its client's installation, tokens
 * minted only for it and scoped to the connection's repos, and the code
 * host and tracker adapters on it.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-github-reader-"));
  // The reader App's record is written here: a directory of this file's own, since the suite's files share the default.
  process.env.AFK_SECRETS_DIR = p.join(process.env.AFK_HOME, "secrets");
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("../store/bound/clients")), ...(await import("../store/bound/connections")), ...(await import("../store/bound/expiries")), ...(await import("../store/bound/github-bindings")), ...(await import("../store/bound/products")) };
const { setGitHubFetchForTests, writeReaderApp, readerManifest, GITHUB_API } = await import("./github-reader");
const { startBinding, completeBinding, BindingRefused } = await import("./github-binding");
const { checkConnection, adapterFor, githubInstalls, codeHostOf, trackerOf } = await import("./check");
const { connect, connectClient, changeClientConnection, changeUse, disconnectClient, stopUse, useConnection } = await import("./connect");
const { readConnectionCredential } = await import("./credential");
const { githubCode, githubIssues } = await import("./github");

const OWNER = "harbour-foods";
const BOT = "afk-reader-test[bot]";
const PERSON_TOKEN = "gho_person";

/**
 * The installations of the fake: one on harbour-foods, new for each test
 * since a claim outlives it, and 22 on another owner nobody here reaches.
 */
const INSTALLS: Record<number, { owner: string; repos: string[] }> = { 22: { owner: "elsewhere", repos: ["their-api"] } };
let INST = 100;

interface Fake {
  /** What the person who installs it can reach: installations, and the repos of each. */
  person: { installs: number[]; repos: Record<number, string[]> };
  calls: { method: string; path: string; auth: string | null; body: unknown }[];
  tokens: Map<string, { installation: number; repos: string[]; permissions: Record<string, string> }>;
  issues: { number: number; title: string; body: string; labels: string[]; state: string; state_reason: string | null; updated_at: string; user: { login: string } }[];
  comments: { issue_url: string; body: string; created_at: string; user: { login: string } }[];
  revoked: string[];
}

let fake: Fake;
let clock = Date.parse("2026-11-03T09:00:00Z");
const tick = () => new Date((clock += 1000)).toISOString();

function reset() {
  INST += 1;
  INSTALLS[INST] = { owner: OWNER, repos: [...Array.from({ length: 100 }, (_, i) => `r${i}`), "payments-api", "secret-api"] };
  fake = {
    person: { installs: [INST], repos: { [INST]: [...Array.from({ length: 100 }, (_, i) => `${OWNER}/r${i}`), `${OWNER}/payments-api`] } },
    calls: [],
    tokens: new Map(),
    issues: [],
    comments: [],
    revoked: [],
  };
}

const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

function page<T>(items: T[], url: URL): T[] {
  const per = Number(url.searchParams.get("per_page") ?? 30);
  const n = Number(url.searchParams.get("page") ?? 1);
  return items.slice((n - 1) * per, n * per);
}

async function github(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  const method = init?.method ?? "GET";
  const auth = (init?.headers as Record<string, string> | undefined)?.authorization ?? null;
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  fake.calls.push({ method, path: url.pathname, auth, body });
  const p = url.pathname;
  if (url.host === "github.com" && p === "/login/oauth/access_token") {
    return body.code === "good-code" ? json(200, { access_token: PERSON_TOKEN }) : json(200, { error: "bad_verification_code" });
  }
  if (p.startsWith("/applications/") && method === "DELETE") {
    fake.revoked.push(body.access_token);
    return new Response(null, { status: 204 });
  }
  if (p === "/user/installations") {
    if (auth !== `Bearer ${PERSON_TOKEN}`) return json(401, { message: "Bad credentials" });
    const installations = fake.person.installs.map((id) => ({ id, account: { login: INSTALLS[id].owner } }));
    return json(200, { total_count: installations.length, installations: page(installations, url) });
  }
  const m = /^\/user\/installations\/(\d+)\/repositories$/.exec(p);
  if (m) {
    if (auth !== `Bearer ${PERSON_TOKEN}`) return json(401, { message: "Bad credentials" });
    const repos = (fake.person.repos[Number(m[1])] ?? []).map((full_name) => ({ full_name }));
    return json(200, { total_count: repos.length, repositories: page(repos, url) });
  }
  const t = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(p);
  if (t) {
    if (!auth?.startsWith("Bearer ey")) return json(401, { message: "A JSON web token could not be decoded" });
    const inst = INSTALLS[Number(t[1])];
    if (!inst) return json(404, { message: "Not Found" });
    if (!(body.repositories as string[]).every((r) => inst.repos.includes(r))) return json(422, { message: "There is at least one repository that does not exist or is not accessible" });
    const token = `ghs_${fake.tokens.size + 1}`;
    fake.tokens.set(token, { installation: Number(t[1]), repos: body.repositories, permissions: body.permissions });
    return json(201, { token, expires_at: new Date(clock + 3_600_000).toISOString() });
  }
  const held = auth?.startsWith("token ") ? fake.tokens.get(auth.slice(6)) : undefined;
  if (!held) return json(401, { message: "Bad credentials" });
  if (p === "/graphql") return json(200, { data: { viewer: { login: BOT } } });
  const r = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(p);
  if (!r || r[1] !== INSTALLS[held.installation].owner || !held.repos.includes(r[2])) return json(404, { message: "Not Found" });
  const rest = r[3] ?? "";
  if (rest === "") return json(200, { full_name: `${r[1]}/${r[2]}`, private: true });
  if (held.permissions.issues !== "write") return json(403, { message: "Resource not accessible by integration" });
  if (rest === "/issues" && method === "POST") {
    const issue = { number: fake.issues.length + 1, title: body.title, body: body.body, labels: body.labels ?? [], state: "open", state_reason: null, updated_at: tick(), user: { login: BOT } };
    fake.issues.push(issue);
    return json(201, { ...issue, html_url: `https://github.com/${r[1]}/${r[2]}/issues/${issue.number}` });
  }
  if (rest === "/issues" && method === "GET") {
    const since = url.searchParams.get("since") ?? "";
    const state = url.searchParams.get("state") ?? "open";
    const label = url.searchParams.get("labels");
    return json(200, page(fake.issues.filter((i) => i.updated_at >= since && (state === "all" || i.state === state) && (!label || i.labels.includes(label))), url));
  }
  if (rest === "/issues/comments") {
    const since = url.searchParams.get("since") ?? "";
    return json(200, page(fake.comments.filter((c) => c.created_at >= since), url));
  }
  const c = /^\/issues\/(\d+)\/comments$/.exec(rest);
  if (c && method === "POST") {
    const issue = fake.issues.find((i) => i.number === Number(c[1]))!;
    const at = tick();
    fake.comments.push({ issue_url: `${GITHUB_API}/repos/${r[1]}/${r[2]}/issues/${issue.number}`, body: body.body, created_at: at, user: { login: BOT } });
    issue.updated_at = at;
    return json(201, {});
  }
  const e = /^\/issues\/(\d+)$/.exec(rest);
  if (e && method === "PATCH") {
    const issue = fake.issues.find((i) => i.number === Number(e[1]))!;
    Object.assign(issue, { state: body.state, state_reason: body.state_reason, updated_at: tick() });
    return json(200, issue);
  }
  return json(404, { message: `the fake has no ${method} ${p}` });
}

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
await writeReaderApp({
  appId: 7,
  slug: "afk-reader-test",
  name: "afk-reader-test",
  htmlUrl: "https://github.com/apps/afk-reader-test",
  clientId: "Iv1.reader",
  clientSecret: "reader-secret",
  owner: "laurence79",
  pem: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
  createdAt: new Date(0).toISOString(),
});
setGitHubFetchForTests(github as typeof fetch);
afterAll(() => setGitHubFetchForTests(null));
beforeEach(reset);

const tag = () => Math.random().toString(36).slice(2, 8);

async function clientWithProduct() {
  const client = await db.createClient(`Harbour ${tag()}`);
  const product = (await db.getProduct((await db.createProduct(`Payments ${tag()}`, { managed: false, clientId: client.id })).id))!;
  return { client, product };
}

/** One press of Install, then GitHub's callback with the person's code. */
async function installed(clientId: string, personId: string | null, place: string, code = "good-code", installationId: string | null = String(INST)) {
  const start = await startBinding({ clientId, personId, place });
  await completeBinding({ state: start.state, code, installationId, personId });
  return start.state;
}

const codeRow = (state: string, place = `${OWNER}/payments-api`) =>
  ({ kind: "code" as const, tool: "github" as const, place, public: false, credential: { binding: state }, lapsesAt: null });
const issuesRow = (state: string, place = `${OWNER}/payments-api`) =>
  ({ kind: "tracker" as const, tool: "github-issues" as const, place, public: false, credential: { binding: state }, lapsesAt: null });

describe("the reader App", () => {
  it("is the adapter GitHub rows use once afk has it, and its manifest asks only to read code and keep issues", () => {
    expect(githubInstalls()).toBe(true);
    expect(adapterFor("github")).toBe(githubCode);
    expect(adapterFor("github-issues")).toBe(githubIssues);
    const manifest = readerManifest("https://afk.example");
    expect(manifest.default_permissions).toEqual({ contents: "read", issues: "write", metadata: "read" });
    expect(manifest.request_oauth_on_install).toBe(true);
    expect(manifest).not.toHaveProperty("hook_attributes");
    expect(manifest.callback_urls).toEqual(["https://afk.example/api/connections/github/callback"]);
  });
});

describe("GitHub's callback", () => {
  it("refuses a state afk didn't issue, and one used already", async () => {
    await expect(completeBinding({ state: "made-up", code: "good-code", installationId: String(INST), personId: "p1" })).rejects.toBeInstanceOf(BindingRefused);
    const { client } = await clientWithProduct();
    const state = await installed(client.id, "p1", `${OWNER}/payments-api`);
    await expect(completeBinding({ state, code: "good-code", installationId: String(INST), personId: "p1" })).rejects.toThrow("it has been used");
    // Nothing was asked of GitHub for the made-up state.
    expect(fake.calls.filter((c) => c.path === "/login/oauth/access_token")).toHaveLength(1);
  });

  it("refuses a state issued to someone else", async () => {
    const { client } = await clientWithProduct();
    const start = await startBinding({ clientId: client.id, personId: "p1", place: `${OWNER}/payments-api` });
    await expect(completeBinding({ state: start.state, code: "good-code", installationId: String(INST), personId: "p2" })).rejects.toThrow("started by someone else");
  });

  it("refuses an installation the authorising person can't reach, whatever id the URL names", async () => {
    const { client } = await clientWithProduct();
    const start = await startBinding({ clientId: client.id, personId: "p1", place: `${OWNER}/payments-api` });
    await expect(completeBinding({ state: start.state, code: "good-code", installationId: "22", personId: "p1" })).rejects.toThrow("You can't reach that installation");
    fake.person.installs = [];
    const again = await startBinding({ clientId: client.id, personId: "p1", place: `${OWNER}/payments-api` });
    await expect(completeBinding({ state: again.state, code: "good-code", installationId: null, personId: "p1" })).rejects.toThrow(`isn't installed on ${OWNER}`);
  });

  it("uses the person's token for its checks alone, revokes it, and keeps it nowhere", async () => {
    const { client } = await clientWithProduct();
    const state = await installed(client.id, "p1", `${OWNER}/payments-api`);
    expect(fake.revoked).toEqual([PERSON_TOKEN]);
    const used = fake.calls.filter((c) => c.auth === `Bearer ${PERSON_TOKEN}`).map((c) => `${c.method} ${c.path}`);
    expect(new Set(used)).toEqual(new Set(["GET /user/installations", `GET /user/installations/${INST}/repositories`]));
    const binding = await db.getGitHubBinding(state);
    expect(JSON.stringify(binding)).not.toContain(PERSON_TOKEN);
    // Every page was read: payments-api is on the second.
    expect(binding?.repos).toContain(`${OWNER}/payments-api`);
    expect(fake.calls.filter((c) => c.path === `/user/installations/${INST}/repositories`)).toHaveLength(2);
  });
});

describe("binding a connection", () => {
  it("keeps every repo GitHub listed for the person, and acts as the App", async () => {
    const { product } = await clientWithProduct();
    const state = await installed(product.clientId, "p1", `${OWNER}/payments-api`);
    const made = await connect(product, codeRow(state), undefined, undefined, "p1");
    expect(made.identity).toEqual({ kind: "app", name: BOT });
    const row = await db.getConnection(made.connectionId);
    expect(row?.installationId).toBe(INST);
    expect(row?.reach).toBe(OWNER);
    // What afk keeps is the installation and every repo the person reached in it (AFK-9810), never one they didn't.
    expect(await readConnectionCredential(row!.credentialRef)).toEqual({ installationId: String(INST), owner: OWNER, repos: fake.person.repos[INST].join(", ") });
    // An installation never lapses, so nothing waits in the expiry register.
    expect(await db.listExpiries(product.id)).toEqual([]);
    // The identity token was scoped to the repo and to reading code.
    expect([...fake.tokens.values()].at(-1)).toEqual({ installation: INST, repos: ["payments-api"], permissions: { contents: "read", metadata: "read" } });
  });

  it("refuses a repo inside the installation that the person can't reach", async () => {
    const { product } = await clientWithProduct();
    const state = await installed(product.clientId, "p1", `${OWNER}/payments-api`);
    await expect(connect(product, codeRow(state, `${OWNER}/payments-api, ${OWNER}/secret-api`), undefined, undefined, "p1")).rejects.toThrow(
      `${OWNER}/secret-api is not a repo you can reach in afk's reader App's installation on ${OWNER}`,
    );
  });

  it("refuses a repo outside the connection's installation", async () => {
    const { product } = await clientWithProduct();
    const state = await installed(product.clientId, "p1", `${OWNER}/payments-api`);
    // A place across owners is refused before anything reaches GitHub.
    await expect(checkConnection(codeRow(state, `${OWNER}/payments-api, elsewhere/their-api`), { clientId: product.clientId, personId: "p1", consume: false })).rejects.toThrow(
      "Name repos of one owner only",
    );
    const made = await connect(product, codeRow(state), undefined, undefined, "p1");
    const row = (await db.getConnection(made.connectionId))!;
    const ctx = { tool: "github" as const, place: made.place, reach: row.reach, credential: await readConnectionCredential(row.credentialRef), clientId: product.clientId };
    const minted = fake.tokens.size;
    await expect(codeHostOf(githubCode).readRepo(ctx, "elsewhere/their-api")).rejects.toThrow("outside this connection's installation");
    await expect(codeHostOf(githubCode).readRepo(ctx, `${OWNER}/secret-api`)).rejects.toThrow("outside this connection");
    expect(fake.tokens.size).toBe(minted);
    const read = await codeHostOf(githubCode).readRepo(ctx, `${OWNER}/payments-api`);
    expect(read.url).toBe(`https://github.com/${OWNER}/payments-api.git`);
    expect(read.header).toMatch(/^Authorization: Basic /);
  });

  it("refuses a second client's connection naming a bound installation", async () => {
    const first = await clientWithProduct();
    await connect(first.product, codeRow(await installed(first.product.clientId, "p1", `${OWNER}/payments-api`)), undefined, undefined, "p1");
    const second = await clientWithProduct();
    const state = await installed(second.product.clientId, "p9", `${OWNER}/payments-api`);
    await expect(checkConnection(codeRow(state), { clientId: second.product.clientId, personId: "p9", consume: false })).rejects.toThrow("bound to another client");
    await expect(connect(second.product, codeRow(state), undefined, undefined, "p9")).rejects.toThrow("bound to another client");
    // The first client's other products may use it.
    const sibling = (await db.getProduct((await db.createProduct(`Loyalty ${tag()}`, { managed: false, clientId: first.product.clientId })).id))!;
    await expect(connect(sibling, codeRow(await installed(sibling.clientId, "p1", `${OWNER}/r3`), `${OWNER}/r3`), undefined, undefined, "p1")).resolves.toMatchObject({ place: `${OWNER}/r3` });
  });

  it("lets only the person who installed it consume the binding, once", async () => {
    const { product } = await clientWithProduct();
    const state = await installed(product.clientId, "p1", `${OWNER}/payments-api`);
    // A check reads it and leaves it; New product's add checks again and takes it.
    await checkConnection(codeRow(state), { clientId: product.clientId, personId: "p1", consume: false });
    await expect(connect(product, codeRow(state), undefined, undefined, "p2")).rejects.toThrow("isn't installed from this row yet");
    await connect(product, codeRow(state), undefined, undefined, "p1");
    await expect(connect(product, issuesRow(state), undefined, undefined, "p1")).rejects.toThrow("isn't installed from this row yet");
  });

  it("sends a repo added later, and an installation freed by Disconnect, through the checked flow again", async () => {
    const { product } = await clientWithProduct();
    const made = await connect(product, codeRow(await installed(product.clientId, "p1", `${OWNER}/payments-api`)), undefined, undefined, "p1");
    // A repo GitHub didn't list for the person is outside the connection, whatever the installation holds.
    await expect(changeUse(product, made.id, { place: `${OWNER}/payments-api, ${OWNER}/secret-api` })).rejects.toThrow(`${OWNER}/secret-api is outside this connection`);
    fake.person.repos[INST].push(`${OWNER}/secret-api`);
    const state = await installed(product.clientId, "p1", OWNER);
    await changeClientConnection(product.clientId, made.connectionId, { credential: { binding: state } }, { personId: "p1" });
    const changed = await changeUse(product, made.id, { place: `${OWNER}/payments-api, ${OWNER}/secret-api` });
    expect(changed.place).toBe(`${OWNER}/payments-api, ${OWNER}/secret-api`);
    expect(changed.id).toBe(made.id);

    expect(await db.githubInstallationClient(INST)).toBe(product.clientId);
    await expect(disconnectClient(product.clientId, changed.connectionId)).rejects.toThrow(/reads payments-api and secret-api through it/);
    await stopUse(product, changed.id);
    await disconnectClient(product.clientId, changed.connectionId);
    expect(await db.githubInstallationClient(INST)).toBeNull();
    // Freed, another client binds it, and only through its own install: a request naming the installation binds nothing.
    const other = await clientWithProduct();
    const named = { ...codeRow("x"), credential: { installationId: String(INST), owner: OWNER, repos: `${OWNER}/payments-api` } };
    await expect(connect(other.product, named, undefined, undefined, "p9")).rejects.toThrow("Install afk's reader App from this row");
    await expect(connect(other.product, codeRow(await installed(other.product.clientId, "p9", `${OWNER}/payments-api`)), undefined, undefined, "p9")).resolves.toMatchObject({ place: `${OWNER}/payments-api` });
  });
});

describe("a connect to an installation the client holds (AFK-11556)", () => {
  it("writes into the connection holding it, keeping its uses and binding it to the repos of both", async () => {
    const { client, product } = await clientWithProduct();
    const first = await connectClient(client.id, { tool: "github", reach: OWNER, credential: { binding: await installed(client.id, "p1", OWNER) }, lapsesAt: null }, { personId: "p1" });
    expect(first.folded).toBeUndefined();
    const reads = await useConnection(product, first.id, { kind: "code", place: `${OWNER}/payments-api`, public: false });
    // Another person, reaching other repos of the installation, connects it again.
    fake.person.repos[INST] = [`${OWNER}/secret-api`];
    const again = await connectClient(client.id, { tool: "github", reach: OWNER, credential: { binding: await installed(client.id, "p2", OWNER) }, lapsesAt: null }, { personId: "p2" });

    const rows = await db.listClientConnections(client.id);
    expect(rows.map((r) => r.id)).toEqual([again.id]);
    expect(rows[0]).toMatchObject({ tool: "github", installationId: INST });
    const repos = (await readConnectionCredential(rows[0].credentialRef)).repos.split(", ");
    expect(repos[0]).toBe(`${OWNER}/secret-api`);
    expect(repos).toContain(`${OWNER}/payments-api`);
    // The use moved with it, by its id, and reads as it did.
    expect((await db.listUses(client.id)).map((u) => [u.id, u.connectionId])).toEqual([[reads.id, again.id]]);
    expect(again.folded).toEqual({ before: [{ id: first.id, tool: "github", reach: OWNER, name: null, installationId: INST, reposAdded: [`${OWNER}/secret-api`] }] });
    await expect(readConnectionCredential(first.credentialRef)).rejects.toThrow("can't be read");
    expect(await db.githubInstallationClient(INST)).toBe(client.id);
  });
});

describe("GitHub Issues", () => {
  it("files as the App, comments, reads it back, and reads not planned as won't do", async () => {
    const { product } = await clientWithProduct();
    const made = await connect(product, issuesRow(await installed(product.clientId, "p1", `${OWNER}/payments-api`)), undefined, undefined, "p1");
    expect(made.identity.name).toBe(BOT);
    // Its visibility is read from GitHub.
    expect(made.public).toBe(false);
    const row = (await db.getConnection(made.connectionId))!;
    const ctx = { tool: "github-issues" as const, place: made.place, reach: row.reach, credential: await readConnectionCredential(row.credentialRef), clientId: product.clientId };
    const tracker = trackerOf(githubIssues);
    const since = new Date(clock).toISOString();
    const filed = await tracker.file(ctx, { title: "POST /payments: add an idempotency key", body: "What changes…", fields: { labels: "afk" } });
    expect(filed).toEqual({ key: "1", url: `https://github.com/${OWNER}/payments-api/issues/1` });
    expect(fake.issues[0].labels).toEqual(["afk"]);
    await tracker.comment(ctx, filed.key, "afk reads every reply here.");
    // A person's issue in the same repo is not afk's.
    fake.issues.push({ number: 2, title: "theirs", body: "", labels: [], state: "open", state_reason: null, updated_at: tick(), user: { login: "dana" } });
    await tracker.close!(ctx, filed.key, "wont_do");
    expect(fake.issues[0]).toMatchObject({ state: "closed", state_reason: "not_planned" });
    const changes = await tracker.changedSince(ctx, since);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ key: "1", raw: "not_planned", state: "wont_do" });
    expect(changes[0].comments.map((c) => [c.author, c.body])).toEqual([[BOT, "afk reads every reply here."]]);
    // Named by its number, as one afk filed under another account is, it is read beside afk's own, and so is its stop label (AFK-12404).
    expect((await tracker.changedSince(ctx, since, ["2"])).map((c) => c.key)).toEqual(["1", "2"]);
    fake.issues[1].labels = ["afk-pause"];
    expect(await tracker.pausedBy!(ctx, "afk-pause")).toBeNull();
    expect(await tracker.pausedBy!(ctx, "afk-pause", ["2"])).toBe("2");
    // Asked of those numbers alone, as at a repo a use pointed at before, afk's own other issues there are left out (AFK-12462).
    fake.issues.push({ number: 3, title: "ours, later", body: "", labels: ["afk-pause"], state: "open", state_reason: null, updated_at: tick(), user: { login: BOT } });
    expect((await tracker.changedSince(ctx, since, ["2"])).map((c) => c.key)).toEqual(["1", "2", "3"]);
    expect((await tracker.changedSince(ctx, since, ["2"], true)).map((c) => c.key)).toEqual(["2"]);
    fake.issues[1].labels = [];
    expect(await tracker.pausedBy!(ctx, "afk-pause", ["2"])).toBe("3");
    expect(await tracker.pausedBy!(ctx, "afk-pause", ["2"], true)).toBeNull();
    expect(tracker.stateOf("completed")).toBe("done");
    expect(tracker.stateOf("open")).toBe("open");
    expect(tracker.stateOf("duplicate")).toBe("wont_do");
    // Every token it used could only keep issues on that repo.
    for (const [, t] of fake.tokens) if (t.permissions.issues) expect(t).toEqual({ installation: INST, repos: ["payments-api"], permissions: { issues: "write", metadata: "read" } });
    // GitHub has no restricted issues, and no confidential filer is offered.
    expect(githubIssues.capabilities.confidential).toBeNull();
    expect(tracker.fileConfidentially).toBeUndefined();
  });
});

describe("a read past fifty pages (AFK-8984)", () => {
  it("reads every page of afk's issues GitHub gives, past the 5,000 it once stopped at", async () => {
    const { product } = await clientWithProduct();
    const made = await connect(product, issuesRow(await installed(product.clientId, "p1", `${OWNER}/payments-api`)), undefined, undefined, "p1");
    const row = (await db.getConnection(made.connectionId))!;
    const ctx = { tool: "github-issues" as const, place: made.place, reach: row.reach, credential: await readConnectionCredential(row.credentialRef), clientId: product.clientId };
    const since = new Date(clock).toISOString();
    const at = tick();
    for (let n = 1; n <= 5_050; n++) fake.issues.push({ number: n, title: `t${n}`, body: "", labels: [], state: "open", state_reason: null, updated_at: at, user: { login: BOT } });
    const changes = await trackerOf(githubIssues).changedSince(ctx, since);
    expect(changes).toHaveLength(5_050);
    expect(changes.some((c) => c.key === "5050")).toBe(true);
  });
});

describe("the routes", () => {
  it("send a page nothing of what afk keeps, and the callback's refusal as a line", async () => {
    const { product } = await clientWithProduct();
    const state = await installed(product.clientId, null, `${OWNER}/payments-api`);
    const { POST: check } = await import("@/app/api/clients/[id]/connections/check/route");
    const res = await check(new Request("http://afk/x", { method: "POST", body: JSON.stringify({ tool: "github", reach: OWNER, credential: JSON.stringify({ binding: state }) }) }), {
      params: Promise.resolve({ id: product.clientId }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ identityLine: `${BOT}, an app installation` });
    expect(text).not.toContain("installationId");
    // A check leaves the binding for the write.
    expect(await db.getGitHubBinding(state)).not.toBeNull();
    const { GET: callback } = await import("@/app/api/connections/github/callback/route");
    const refused = await callback(new Request("http://afk/api/connections/github/callback?state=nope&code=good-code&installation_id=1"));
    expect(refused.status).toBe(400);
    expect(await refused.text()).toMatch(/didn't come from an Install button in afk/);
  });

  it("answer a person GitHub's own pages send back with no state that GitHub kept it, binding nothing, on both Apps' callbacks (AFK-11546)", async () => {
    const reader = (await import("@/app/api/connections/github/callback/route")).GET;
    const landing = (await import("@/app/api/connections/github-app/callback/route")).GET;
    const confirm = "⋯ › Install on more repos › It’s installed: confirm on GitHub on the client's connection";
    const cases: [typeof reader, string, RegExp][] = [
      [reader, "update", new RegExp(`^GitHub kept your change to the installation of afk's reader App\\. afk binds nothing from this page: .*${confirm}`)],
      [landing, "update", new RegExp(`^GitHub kept your change to the installation of afk's GitHub App\\. afk binds nothing from this page: .*${confirm}`)],
      [reader, "install", /^GitHub kept the installation of afk's reader App\. afk binds nothing from this page: .*It’s installed: confirm on GitHub on the client's connection to that owner, or on a new one from \+ Connection\.$/],
      [landing, "install", /^GitHub kept the installation of afk's GitHub App\. afk binds nothing from this page: .*Apps and integrations on All clients' Settings reads Not claimed yet until an Admin gives it to a client there/],
    ];
    for (const [callback, action, words] of cases) {
      const res = await callback(new Request(`http://afk/x?code=good-code&installation_id=${INST}&setup_action=${action}`));
      expect(res.status).toBe(200);
      expect((await res.text()).trim()).toMatch(words);
    }
    // Nothing went to GitHub: no code traded, no installation read.
    expect(fake.calls).toEqual([]);
    // Every other request keeps its refusal: a state afk didn't issue beside either action, or no state and no action.
    for (const callback of [reader, landing]) {
      for (const query of ["state=nope&code=good-code&installation_id=1&setup_action=update", "state=nope&code=c&setup_action=install", "code=good-code&installation_id=1", "installation_id=1&setup_action=request"]) {
        const refused = await callback(new Request(`http://afk/x?${query}`));
        expect(refused.status).toBe(400);
        expect(await refused.text()).toMatch(/didn't come from an Install button in afk/);
      }
    }
  });

  it("start the reader App's binding on an owner, an owner's URL or repos, and refuse anything else in words naming an owner (AFK-11560)", async () => {
    const { client } = await clientWithProduct();
    const { POST: install } = await import("@/app/api/clients/[id]/connections/github/route");
    const press = (place: string) =>
      install(new Request("http://afk/x", { method: "POST", body: JSON.stringify({ tool: "github", place }) }), { params: Promise.resolve({ id: client.id }) });
    for (const place of [OWNER, `https://github.com/${OWNER}/`, `${OWNER}/payments-api`]) {
      const res = await press(place);
      expect(res.status).toBe(200);
      const start = (await res.json()) as { state: string; owner: string; installUrl: string };
      expect(start.owner).toBe(OWNER);
      expect(start.installUrl).toContain(`state=${start.state}`);
      expect((await db.getGitHubBinding(start.state))?.owner).toBe(OWNER);
    }
    for (const [place, words] of [["harbour foods!", /is not a GitHub owner: name the organization or user/], [`${OWNER}/payments api!`, /is not a repo: name each as owner\/repo/]] as const) {
      const res = await press(place);
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toMatch(words);
    }
  });
});
