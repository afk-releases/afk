import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Git over HTTPS (AFK-9786): a code connection to any git host with a token.
 * Its place is repo URLs on one host, plain HTTP only to this machine and
 * only for an Admin at All clients; Check reads each repo with the token
 * and names whose it is, never refusing a person's; the host is checked at
 * every check and fetch; the token reaches git through a mode-600 file
 * alone; the mirror fetches with it and says when the host refuses it; and
 * the expiry register names the token, never its owner.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-git-https-"));
  // A hub with no proxy, whatever the pod running the suite has: host-check.test.ts covers the proxied one.
  for (const name of ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]) delete process.env[name];
});

// Each host's addresses, as a test sets them: DNS stands in.
const dns = vi.hoisted(() => ({ answer: null as null | ((host: string) => string[]), hang: false }));
vi.mock("node:dns/promises", async (orig) => {
  const real = await orig<typeof import("node:dns/promises")>();
  return {
    ...real,
    lookup: async (host: string, opts: object) =>
      dns.hang ? new Promise(() => {}) : dns.answer ? dns.answer(host).map((address) => ({ address, family: address.includes(":") ? 6 : 4 })) : real.lookup(host, opts),
  };
});
/** Every host resolves to `addresses`, or, given null, through DNS again. */
const resolveTo = (addresses: string[] | null) => void (dns.answer = addresses && (() => addresses));

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("../store/bound/clients")), ...(await import("../store/bound/products")), ...(await import("../store/bound/expiries")), ...(await import("../store/bound/connections")) };
const { checkConnection } = await import("./check");
const { connect, changeClientConnection } = await import("./connect");
const { gitHttps, readGitPlace, checkGitHost, githubLapse, scrubGit, GIT_CHECK_BOUND } = await import("./git-https");
const { mirrorProduct, readMirrorState, mirrorViews } = await import("../mirror");
const { mirrorWords } = await import("../mirror-words");
const { gitServer } = await import("../git-host-testing");
const { bareRepoPath } = await import("../git-remote");

const TOKEN = "fixture-token";
const tag = () => Math.random().toString(36).slice(2, 8);
const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const root = mkdtempSync(path.join(tmpdir(), "afk-git-https-host-"));
let server: Awaited<ReturnType<typeof gitServer>>;

/** A bare repo on the fixture host at `group/name`, with one commit on main. */
function hostRepo(name: string): string {
  const work = mkdtempSync(path.join(tmpdir(), "afk-git-https-work-"));
  git(["init", "-q", "-b", "main", work], work);
  git(["-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "one"], work);
  const bare = path.join(root, `${name}.git`);
  mkdirSync(path.dirname(bare), { recursive: true });
  git(["clone", "-q", "--bare", work, bare], work);
  return git(["rev-parse", "HEAD"], work);
}

beforeAll(async () => {
  hostRepo("acme/payments-api");
  hostRepo("acme/ledger");
  server = await gitServer(root, TOKEN, { user: "oauth2", readOnly: true });
});
afterAll(() => server.close());
afterEach(() => {
  resolveTo(null);
  vi.unstubAllGlobals();
});

const input = (place: string, credential: Record<string, string> = { user: "oauth2", token: TOKEN }) =>
  ({ kind: "code" as const, tool: "git" as const, place, public: false, credential, lapsesAt: null });

describe("a Git over HTTPS place", () => {
  it("takes repo URLs on one host, tidied, and refuses each other shape in the words of the table", () => {
    expect(readGitPlace("https://gitlab.acme.dev/pay/api/, https://gitlab.acme.dev/pay/ledger.git", false)).toBe(
      "https://gitlab.acme.dev/pay/api, https://gitlab.acme.dev/pay/ledger.git",
    );
    expect(() => readGitPlace("http://gitlab.acme.dev/pay/api", false)).toThrow(
      "afk sends a credential over HTTPS or SSH only. A plain-HTTP fixture on this machine is an Admin at All clients' to add.",
    );
    expect(() => readGitPlace("acme/payments-api", false)).toThrow("afk sends a token over HTTPS only, or plain HTTP to this machine: acme/payments-api is neither.");
    expect(() => readGitPlace("https://gitlab.acme.dev/pay/api https://github.com/acme/api", false)).toThrow(
      "A code connection reaches one host: https://github.com/acme/api is on github.com, not gitlab.acme.dev.",
    );
    expect(() => readGitPlace("https://gitlab.acme.dev/", false)).toThrow("https://gitlab.acme.dev/ names a host but no repo: give its path, as https://gitlab.acme.dev/group/repo.");
    expect(() => readGitPlace(`https://oauth2:${TOKEN}@gitlab.acme.dev/pay/api`, false)).toThrow(
      "Give the token in its own field: https://gitlab.acme.dev/pay/api carries a user name or password.",
    );
  });

  it("takes plain HTTP to this machine only where an Admin at All clients names it", () => {
    expect(() => readGitPlace("http://127.0.0.1:9/acme/api.git", false)).toThrow(
      "afk sends a credential over HTTPS or SSH only. A plain-HTTP fixture on this machine is an Admin at All clients' to add.",
    );
    expect(readGitPlace("http://127.0.0.1:9/acme/api.git", true)).toBe("http://127.0.0.1:9/acme/api.git");
  });
});

describe("the host's addresses", () => {
  it("refuses a host that resolves to a loopback, private, link-local or cluster address, or to nothing, and pins one on the open web", async () => {
    const url = (host: string) => ({ url: `https://${host}/a/b`, transport: "https" as const, host, port: null });
    for (const inside of ["127.0.0.1", "10.0.0.4", "192.168.1.2", "169.254.169.254", "100.64.0.1", "::1", "fd00::1"]) {
      resolveTo([inside]);
      await expect(checkGitHost(url("git.acme.dev"))).rejects.toThrow(
        "afk sends a credential only to a host on the open web: git.acme.dev resolves to a loopback, private, link-local or cluster address.",
      );
    }
    resolveTo([]);
    await expect(checkGitHost(url("nowhere.acme.dev"))).rejects.toThrow("nowhere.acme.dev doesn't resolve, so afk can't reach it.");
    resolveTo(["140.82.121.3", "2606:50c0:8000::153"]);
    expect(await checkGitHost(url("github.com"))).toBe("github.com:443:140.82.121.3,[2606:50c0:8000::153]");
    expect(await checkGitHost({ ...url("10.1.2.3"), host: "10.1.2.3" }).catch((e: Error) => e.message)).toMatch(/resolves to a loopback, private/);
  });

  it("checks the host again at every fetch, and reads with redirects off and the address pinned", async () => {
    const ctx = { tool: "git" as const, place: "https://git.acme.dev/pay/api", reach: "https://git.acme.dev", credential: { user: "oauth2", token: TOKEN }, clientId: "c" };
    resolveTo(["8.8.4.4"]);
    const read = await gitHttps.code!.readRepo(ctx, "https://git.acme.dev/pay/api");
    expect(read.url).toBe("https://git.acme.dev/pay/api");
    expect(read.header).toBe(`Authorization: Basic ${Buffer.from(`oauth2:${TOKEN}`).toString("base64")}`);
    expect(read.config).toEqual(["http.followRedirects=false", "http.curloptResolve=git.acme.dev:443:8.8.4.4"]);
    // The name now resolves inside: the next fetch is refused before git runs.
    resolveTo(["10.0.0.9"]);
    await expect(gitHttps.code!.readRepo(ctx, "https://git.acme.dev/pay/api")).rejects.toThrow("resolves to a loopback, private");
    await expect(gitHttps.code!.readRepo(ctx, "https://git.acme.dev/pay/other")).rejects.toThrow("is outside this connection");
  });
});

describe("behind the installation's proxy (AFK-9972)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("reads a host the server can't resolve through the proxy, pins nothing, and still refuses one named inside", async () => {
    vi.stubEnv("HTTPS_PROXY", "http://127.0.0.1:9");
    vi.stubEnv("NO_PROXY", "localhost,127.0.0.1,.svc,.cluster.local");
    resolveTo([]);
    const ctx = { tool: "git" as const, place: "https://git.acme.dev/pay/api", reach: "https://git.acme.dev", credential: { user: "oauth2", token: TOKEN }, clientId: "c" };
    const read = await gitHttps.code!.readRepo(ctx, "https://git.acme.dev/pay/api");
    expect(read.config).toEqual(["http.followRedirects=false"]);
    const inside = { ...ctx, place: "https://10.0.0.9/pay/api", reach: "https://10.0.0.9" };
    await expect(gitHttps.code!.readRepo(inside, "https://10.0.0.9/pay/api")).rejects.toThrow("10.0.0.9 resolves to a loopback, private");
    resolveTo(["10.0.0.9"]);
    await expect(gitHttps.code!.readRepo(ctx, "https://git.acme.dev/pay/api")).rejects.toThrow("git.acme.dev resolves to a loopback, private");
  });

  it("names the proxy where the proxy is why the Check can't read the repo", async () => {
    const proxy = createServer((socket) => socket.once("data", () => socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")));
    await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
    const port = (proxy.address() as AddressInfo).port;
    try {
      vi.stubEnv("HTTPS_PROXY", `http://127.0.0.1:${port}`);
      vi.stubEnv("https_proxy", `http://127.0.0.1:${port}`);
      vi.stubEnv("NO_PROXY", "localhost");
      resolveTo([]);
      const ctx = { tool: "git" as const, place: "https://git.acme.dev/pay/api", reach: "https://git.acme.dev", credential: { user: "oauth2", token: TOKEN }, clientId: "c" };
      await expect(gitHttps.whoAmI(ctx)).rejects.toThrow(
        new RegExp(`^afk reaches git\\.acme\\.dev through the installation's proxy at 127\\.0\\.0\\.1:${port}, which didn't let it through: .*403`),
      );
    } finally {
      proxy.close();
    }
  });
});

describe("the client fence (AFK-7629)", () => {
  it("never reads with the token a repo another client's product names, nor a GitHub owner another client named first", async () => {
    const other = await db.createClient(`Globex ${tag()}`);
    const theirs = await db.createProduct(`Theirs ${tag()}`, { clientId: other.id });
    await db.createProductRepo(theirs.id, "api", { remoteUrl: "https://git.globex.dev/pay/api.git" });
    await db.createProductRepo(theirs.id, "site", { remoteUrl: "https://github.com/globex/site.git" });
    const mine = await db.createClient(`Acme ${tag()}`);
    resolveTo(["8.8.4.4"]);
    const read = (place: string) => gitHttps.code!.readRepo({ tool: "git", place, reach: new URL(place).origin + (place.includes("github.com") ? "/globex" : ""), credential: { token: TOKEN }, clientId: mine.id }, place);
    await expect(read("https://git.globex.dev/pay/api")).rejects.toThrow(
      "Another client's product names https://git.globex.dev/pay/api, and afk reads and writes one client's repos only for that client.",
    );
    await expect(read("https://github.com/globex/secrets")).rejects.toThrow(
      "Another client's product names the GitHub owner globex, and afk reads and writes one client's repos only for that client.",
    );
    expect((await read("https://git.globex.dev/pay/other")).url).toBe("https://git.globex.dev/pay/other");
    // Its own client reads it.
    expect((await gitHttps.code!.readRepo({ tool: "git", place: "https://git.globex.dev/pay/api", reach: "https://git.globex.dev", credential: { token: TOKEN }, clientId: other.id }, "https://git.globex.dev/pay/api")).url).toBe(
      "https://git.globex.dev/pay/api",
    );
  });
});

describe("Check", () => {
  it("reads each named repo with the token, and names a token the host doesn't name as such", async () => {
    const place = `${server.url("acme/payments-api")}, ${server.url("acme/ledger")}`;
    const found = await checkConnection(input(place), { clientId: "c", personId: null, consume: false, fixtures: true });
    expect(found.identity).toEqual({ kind: "unnamed", name: "127.0.0.1" });
    expect(found.lapses).toBe(true);
    expect(found.lapsesAt).toBeNull();
  });

  it("refuses by name a repo the token can't read, with git's words and never the token", async () => {
    await expect(
      checkConnection(input(server.url("acme/payments-api"), { user: "oauth2", token: "wrong-token" }), { clientId: "c", personId: null, consume: false, fixtures: true }),
    ).rejects.toThrow(new RegExp(`^The token can't read ${server.url("acme/payments-api").replace(/[.]/g, "\\.")}: 127\\.0\\.0\\.1 said .*(Authentication failed|could not read Username)`));
    await expect(checkConnection(input(server.url("acme/missing")), { clientId: "c", personId: null, consume: false, fixtures: true })).rejects.toThrow(
      /^The token can't read .*acme\/missing\.git: 127\.0\.0\.1 said /,
    );
    await expect(checkConnection(input(server.url("acme/ledger"), { user: "oauth2", token: "" }), { clientId: "c", personId: null, consume: false, fixtures: true })).rejects.toThrow(
      "Paste the token.",
    );
    expect(scrubGit(`fatal: x ${TOKEN} Authorization: Basic abc`, TOKEN)).toBe("fatal: x [token] Authorization: [credential]");
  });

  it("names a person's GitHub login and when GitHub says the token lapses, and never refuses it", async () => {
    vi.doMock("../git-upstream", async (orig) => ({ ...(await orig<typeof import("../git-upstream")>()), gitUpstream: async () => "ref: refs/heads/main\tHEAD" }));
    vi.resetModules();
    const fresh = await import("./git-https");
    resolveTo(["140.82.121.3"]);
    const calls: { url: string; auth: string }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ url, auth: (init.headers as Record<string, string>).authorization });
      return new Response(JSON.stringify({ login: "laurence79", type: "User" }), {
        status: 200,
        headers: { "github-authentication-token-expiration": "2027-02-03 00:00:00 UTC" },
      });
    });
    try {
      const ctx = { tool: "git" as const, place: "https://github.com/acme/payments-api", reach: "https://github.com/acme", credential: { user: "", token: "gh-fixture" }, clientId: "c" };
      expect(await fresh.gitHttps.whoAmI(ctx)).toEqual({ kind: "user", name: "laurence79", lapsesAt: "2027-02-03T00:00:00.000Z" });
      expect(calls).toEqual([{ url: "https://api.github.com/user", auth: "token gh-fixture" }]);
      vi.stubGlobal("fetch", async () => new Response("{}", { status: 401 }));
      await expect(fresh.gitHttps.whoAmI(ctx)).rejects.toThrow("GitHub refused the token: it may have lapsed or been revoked.");
      vi.stubGlobal("fetch", async () => new Response("{}", { status: 403 }));
      expect(await fresh.gitHttps.whoAmI(ctx)).toEqual({ kind: "unnamed", name: "github.com" });
      // GitHub never answers: the Check refuses within its deadline.
      vi.stubGlobal("fetch", () => new Promise(() => {}));
      fresh.GIT_CHECK_BOUND.ms = 1_000;
      const started = Date.now();
      await expect(fresh.gitHttps.whoAmI(ctx)).rejects.toThrow("api.github.com didn't answer within 1 s, so afk stopped waiting.");
      expect(Date.now() - started).toBeLessThan(3_000);
    } finally {
      vi.doUnmock("../git-upstream");
      vi.resetModules();
    }
  });

  it("answers within one deadline across every repo, refusing in words where a host or git never answers (Verification standard 2.33)", async () => {
    const bound = GIT_CHECK_BOUND.ms;
    GIT_CHECK_BOUND.ms = 1_000;
    const connecting = { clientId: "c", personId: null, consume: false };
    const place = "https://git.acme.dev/pay/api, https://git.acme.dev/pay/ledger, https://git.acme.dev/pay/web";
    // git never ends: each repo's read would hang past the door's cut.
    const bin = mkdtempSync(path.join(tmpdir(), "afk-git-https-hang-"));
    writeFileSync(path.join(bin, "git"), "#!/bin/sh\nexec sleep 30\n");
    chmodSync(path.join(bin, "git"), 0o755);
    const saved = process.env.PATH;
    try {
      resolveTo(["8.8.4.4"]);
      process.env.PATH = `${bin}:${saved}`;
      let started = Date.now();
      await expect(checkConnection(input(place), connecting)).rejects.toThrow("git.acme.dev didn't answer within 1 s, so afk stopped waiting.");
      expect(Date.now() - started).toBeLessThan(3_000);
      process.env.PATH = saved;
      // The host's lookup never ends.
      dns.hang = true;
      started = Date.now();
      await expect(checkConnection(input(place), connecting)).rejects.toThrow("git.acme.dev didn't answer within 1 s, so afk stopped waiting.");
      expect(Date.now() - started).toBeLessThan(3_000);
    } finally {
      process.env.PATH = saved;
      dns.hang = false;
      GIT_CHECK_BOUND.ms = bound;
    }
  });

  it("reads GitHub's lapse header", () => {
    expect(githubLapse("2027-02-03 00:00:00 UTC")).toBe("2027-02-03T00:00:00.000Z");
    expect(githubLapse("2027-02-03 10:00:00 +0100")).toBe("2027-02-03T09:00:00.000Z");
    expect(githubLapse(null)).toBeNull();
    expect(githubLapse("never")).toBeNull();
  });
});

describe("a Git over HTTPS connection", () => {
  async function unmanaged() {
    return (await db.getProduct((await db.createProduct(`Payments ${tag()}`, { managed: false })).id))!;
  }

  it("refuses plain HTTP to this machine from anyone but an Admin at All clients, at connect and at a change", async () => {
    const product = await unmanaged();
    await expect(connect(product, input(server.url("acme/payments-api")))).rejects.toThrow("A plain-HTTP fixture on this machine is an Admin at All clients' to add");
    const made = await connect(product, input(server.url("acme/payments-api")), undefined, undefined, null, false, true);
    await expect(changeClientConnection(product.clientId, made.connectionId, { credential: { user: "oauth2", token: TOKEN } }, { personId: null })).rejects.toThrow("A plain-HTTP fixture on this machine is an Admin at All clients' to add");
  });

  it("keeps the token in a mode-600 file, names it on its row and in the expiry register, and the mirror fetches with it", async () => {
    const product = await unmanaged();
    const made = await connect(product, { ...input(server.url("acme/payments-api")), lapsesAt: "2027-03-01" }, undefined, undefined, null, false, true);
    expect(made.toolName).toBe("Git over HTTPS");
    expect(made.identity).toEqual({ kind: "unnamed", name: "127.0.0.1" });
    expect(made.identityLine).toBe("A token 127.0.0.1 doesn't name");
    // The use's view names its mirror, read off the thread (AFK-14252), before any fetch.
    expect(made.mirrors?.map((m) => [m.name, m.fetchedAt])).toEqual([["payments-api", null]]);
    const row = (await db.listConnections(product.id))[0];
    expect(statSync(row.credentialRef).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(row.credentialRef, "utf8"))).toEqual({ user: "oauth2", token: TOKEN });
    expect((await db.listExpiries(product.id)).map((e) => [e.service, e.whatLapses, e.expiresAt])).toEqual([
      ["Git over HTTPS", "the token for its code host connection", "2027-03-01T00:00:00.000Z"],
    ]);

    // git gets the token through the header file alone: never its argv, its environment or a URL.
    const bin = mkdtempSync(path.join(tmpdir(), "afk-git-https-bin-"));
    const seen = path.join(bin, "seen");
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8", cwd: bin }).trim();
    writeFileSync(path.join(bin, "git"), `#!/bin/sh\n{ printf '%s\\n' "$@"; env; } >> "${seen}"\nexec "${real}" "$@"\n`);
    chmodSync(path.join(bin, "git"), 0o755);
    const saved = process.env.PATH;
    process.env.PATH = `${bin}:${saved}`;
    try {
      const [state] = await mirrorProduct(product);
      expect(state.error).toBeNull();
      expect(state.fetchedAt).not.toBeNull();
    } finally {
      process.env.PATH = saved;
    }
    const logged = readFileSync(seen, "utf8");
    expect(logged).toContain("fetch");
    expect(logged).not.toContain(TOKEN);
    expect(logged).not.toContain(Buffer.from(`oauth2:${TOKEN}`).toString("base64"));
    expect(git(["rev-parse", "refs/heads/main"], bareRepoPath(product.slug, "payments-api"))).toMatch(/^[0-9a-f]{40}$/);
    const [view] = await mirrorViews(product, made.place);
    expect(mirrorWords(view)).toMatchObject({ trouble: false, text: expect.stringMatching(/^payments-api: fetched /) });
  });

  it("says the host refused the token, and where to renew it", async () => {
    const product = await unmanaged();
    const made = await connect(product, input(server.url("acme/ledger")), undefined, undefined, null, false, true);
    const row = (await db.getConnection(made.connectionId))!;
    // The token is revoked on the host: afk's copy no longer reads.
    writeFileSync(row.credentialRef, JSON.stringify({ user: "oauth2", token: "revoked" }), { mode: 0o600 });
    const [state] = await mirrorProduct(product);
    expect(state.refused).toBe(true);
    expect((await readMirrorState(product.slug, "ledger"))?.refused).toBe(true);
    const [view] = await mirrorViews(product, made.place);
    expect(mirrorWords(view)).toEqual({
      text: `ledger: 127.0.0.1:${new URL(server.url("x")).port} refused the token, which may have lapsed or been revoked: renew it in Settings › Connections`,
      trouble: true,
    });
  });
});
