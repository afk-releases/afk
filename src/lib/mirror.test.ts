import { describe, expect, it, vi, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";

/**
 * An unmanaged product's repos, mirrored read-only (AFK-2651): the sweep
 * makes a repo row for each repo the code connection names and fetches it
 * into a bare repo on afk's remote, as the connection's identity; a commit
 * upstream reaches the mirror at the next sweep; the bound stops a fetch;
 * and one fetch per mirror runs at a time.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-mirror-"));
});

vi.mock("./shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("./store/bound/clients")), ...(await import("./store/bound/products")), ...(await import("./store/bound/docs")) };
const { connect } = await import("./connections/connect");
const { playRepo, resetTestConnections } = await import("./connections/test-adapter");
const { fetchMirror, mirrorProduct, mirrorSpecs, mirrorForRead, readMirrorState, mirrorViews, mirrorFetched, mirrorRetryGapMs, mirrorFetchBoundKey, giveUpMirrorMarks } = await import("./mirror");
const { sweepMirrors } = await import("./mirror-sweep");
const { mirrorWords } = await import("./mirror-words");
const { bareRepoPath } = await import("./git-remote");

const tag = () => Math.random().toString(36).slice(2, 8);
const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** A repo the code host plays, with one commit on `trunk` and a tag. */
function upstream(): { dir: string; commit: (msg: string) => string } {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-mirror-upstream-"));
  git(["init", "-q", "-b", "trunk", dir], dir);
  const commit = (msg: string) => {
    git(["-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", msg], dir);
    return git(["rev-parse", "HEAD"], dir);
  };
  commit("one");
  git(["tag", "v1"], dir);
  return { dir, commit };
}

async function unmanagedWith(place: string) {
  const product = await db.createProduct(`Payments ${tag()}`, { managed: false });
  await connect((await db.getProduct(product.id))!, { kind: "code", tool: "github", place, public: false, credential: { value: "app: afk-reader" }, lapsesAt: null });
  return (await db.getProduct(product.id))!;
}

afterEach(() => {
  resetTestConnections();
  delete process.env.AFK_MIRROR_BOUND_BYTES;
});

describe("mirrorSpecs", () => {
  it("names each mirror by its repo, and by owner and repo where two would share a name", () => {
    expect(mirrorSpecs("harbour/payments-api, harbour/web")).toEqual([
      { name: "payments-api", upstream: "harbour/payments-api" },
      { name: "web", upstream: "harbour/web" },
    ]);
    expect(mirrorSpecs("harbour/web other/web").map((s) => s.name)).toEqual(["harbour-web", "other-web"]);
  });
});

describe("the mirror sweep", () => {
  it("makes a repo row with no checkout, fetches every branch and tag, follows the default branch, and brings a new commit at the next sweep", async () => {
    const up = upstream();
    const repo = `harbour-${tag()}/payments-api`;
    playRepo("github", repo, up.dir);
    const product = await unmanagedWith(repo);

    const [first] = await mirrorProduct(product);
    expect(first.error).toBeNull();
    const row = (await db.getProduct(product.id))!.repos.find((r) => r.name === "payments-api")!;
    expect(row).toBeDefined();
    expect(row.lander).toBe(false);
    expect(row.cloned).toBe(false);
    const bare = bareRepoPath(product.slug, "payments-api");
    expect(git(["symbolic-ref", "HEAD"], bare)).toBe("refs/heads/trunk");
    expect(git(["rev-parse", "v1"], bare)).toBe(git(["rev-parse", "v1"], up.dir));
    expect(git(["config", "http.receivepack"], bare)).toBe("false");
    expect(await mirrorFetched(product, "payments-api")).toBe(true);

    const next = up.commit("two");
    await sweepMirrors(async () => [(await db.getProduct(product.id))!]);
    expect(git(["rev-parse", "refs/heads/trunk"], bare)).toBe(next);
    // A second sweep makes no second row.
    expect((await db.getProduct(product.id))!.repos.filter((r) => r.name === "payments-api")).toHaveLength(1);
    expect(mirrorWords((await mirrorViews(product, repo))[0]).text).toMatch(/^payments-api: fetched /);
  });

  it("leaves a managed product alone", async () => {
    const product = (await db.getProduct((await db.createProduct(`Shop ${tag()}`)).id))!;
    expect(await mirrorProduct(product)).toEqual([]);
  });

  it("fetches nothing the code host says is past the bound, and drops a fetch that grows past it", async () => {
    process.env.AFK_MIRROR_BOUND_BYTES = "100";
    const up = upstream();
    const said = `harbour-${tag()}/big`;
    playRepo("github", said, up.dir, 10_000);
    const product = await unmanagedWith(said);
    const [state] = await mirrorProduct(product);
    expect(state).toMatchObject({ over: true, bytes: 10_000, fetchedAt: null });
    expect(existsSync(bareRepoPath(product.slug, "big"))).toBe(false);
    expect(mirrorWords((await mirrorViews(product, said))[0])).toEqual({ text: "big: past afk's 0.0 GiB bound for a mirror at 0.0 GiB, so afk stopped fetching it", trouble: true });
    expect(await mirrorForRead(product, "big", 1000)).toMatch(/afk stopped mirroring .*big: it is past afk's/);

    const grows = `harbour-${tag()}/grows`;
    playRepo("github", grows, up.dir);
    const other = await unmanagedWith(grows);
    const [grown] = await mirrorProduct(other);
    expect(grown.over).toBe(true);
    expect(existsSync(bareRepoPath(other.slug, "grows"))).toBe(false);
    // Past the bound, it is fetched no more, until the bound is raised.
    expect((await mirrorProduct(other))[0].triedAt).toBe(grown.triedAt);
    delete process.env.AFK_MIRROR_BOUND_BYTES;
    expect((await mirrorProduct(other))[0]).toMatchObject({ over: false, error: null });
  });

  it("says why a fetch failed, and a read of a mirror never fetched answers with it", async () => {
    const repo = `harbour-${tag()}/gone`;
    const product = await unmanagedWith(repo);
    const [state] = await mirrorProduct(product);
    expect(state.error).toBeTruthy();
    expect((await readMirrorState(product.slug, "gone"))?.error).toBe(state.error);
    expect(await mirrorForRead(product, "gone", 5000)).toMatch(/^afk couldn't mirror .*gone yet: /);
    // A failed fetch is tried again only after its gap, which doubles with each failure in a row.
    expect((await mirrorProduct(product))[0].triedAt).toBe(state.triedAt);
    expect(state.failures).toBe(1);
    expect([1, 2, 3, 10].map(mirrorRetryGapMs)).toEqual([300_000, 600_000, 1_200_000, 21_600_000]);
  });

  it("runs one fetch per mirror at a time", async () => {
    const up = upstream();
    const repo = `harbour-${tag()}/once`;
    playRepo("github", repo, up.dir);
    const product = await unmanagedWith(repo);
    const [spec] = mirrorSpecs(repo);
    let reads = 0;
    const source = {
      ctx: { tool: "github" as const, place: repo, reach: repo.split("/")[0], credential: {} },
      code: { readRepo: async () => (reads++, { url: up.dir }) },
    };
    const [a, b] = [fetchMirror(product, spec, source), fetchMirror(product, spec, source)];
    expect(a).toBe(b);
    await a;
    expect(reads).toBe(1);
  });
});

describe("what a session reading a mirror is told", () => {
  it("lists each mirror in the unmanaged product's briefing, and marks it on a sibling's, as untrusted text", async () => {
    const { assembleProductContext, MIRROR_UNTRUSTED } = await import("./context");
    const up = upstream();
    const repo = `harbour-${tag()}/ledger`;
    playRepo("github", repo, up.dir);
    const client = await db.createClient(`Harbour ${tag()}`);
    const made = await db.createProduct(`Ledger ${tag()}`, { managed: false, clientId: client.id });
    await connect((await db.getProduct(made.id))!, { kind: "code", tool: "github", place: repo, public: false, credential: { value: "app: afk-reader" }, lapsesAt: null });
    await mirrorProduct((await db.getProduct(made.id))!);
    const own = await assembleProductContext(made.id);
    expect(own).toContain("## Repo `ledger` (a read-only mirror)");
    expect(own).toContain(`Mirror of ${repo} on GitHub`);
    expect(own).toContain(MIRROR_UNTRUSTED);
    expect(own).not.toContain("Landing: through");
    // Its roles are pointed at the Working agreement every filing is held to (AFK-2659).
    expect(own).toContain("### Working agreement\nNone drafted yet, so afk writes nothing in the tools its team keeps.");
    const agreement = await db.createDoc({ productId: made.id, roleJob: "ops_manager" }, "Working agreement", "## Terms\n");
    await db.setDocAccepted(agreement.id, true);
    expect(await assembleProductContext(made.id)).toContain(`The ops manager's (doc_id: ${agreement.id}), accepted: its terms and sections`);
    const sibling = await db.createProduct(`Shop ${tag()}`, { clientId: client.id });
    const theirs = await assembleProductContext(sibling.id);
    expect(theirs).toMatch(/Ledger .* \(unmanaged: another team runs it; its repos are read-only mirrors on afk's remote, under \/git\/ledger-/);
    expect(theirs).toContain(MIRROR_UNTRUSTED);
  });
});

describe("a fetch's own bound", () => {
  it("fails inside its memory bound with git's reason, and backs off", async () => {
    const up = upstream();
    const repo = `harbour-${tag()}/tight`;
    playRepo("github", repo, up.dir);
    const product = await unmanagedWith(repo);
    process.env.AFK_MIRROR_FETCH_MEMORY_KB = "4096";
    try {
      const [state] = await mirrorProduct(product);
      expect(state.error).toMatch(/memory bound|fatal|error/i);
      expect(state.error).not.toMatch(/^Command failed/);
      expect(state.failures).toBe(1);
      expect(state.fetchedAt).toBeNull();
    } finally {
      delete process.env.AFK_MIRROR_FETCH_MEMORY_KB;
    }
  });

  it("holds a mirror whose fetch left its mark, until the fetch's bound changes", async () => {
    const up = upstream();
    const repo = `harbour-${tag()}/killed`;
    playRepo("github", repo, up.dir);
    const product = await unmanagedWith(repo);
    // A fetch whose server died: its mark names a pid that is gone.
    const mark = path.join(path.dirname(bareRepoPath(product.slug, "killed")), "killed.mirror.fetching");
    mkdirSync(path.dirname(mark), { recursive: true });
    writeFileSync(mark, JSON.stringify({ host: hostname(), pid: 2 ** 22 + 1, at: new Date().toISOString() }));
    const [held] = await mirrorProduct(product);
    expect(held.held).toBe(mirrorFetchBoundKey());
    expect(existsSync(mark)).toBe(false);
    expect((await mirrorProduct(product))[0].triedAt).toBe(held.triedAt);
    expect(mirrorWords((await mirrorViews(product, repo))[0]).trouble).toBe(true);
    expect(await mirrorForRead(product, "killed", 1000)).toMatch(/a fetch ended with afk's server mid-way/);
    // A mark another live server holds is left to it.
    writeFileSync(mark, JSON.stringify({ host: `${hostname()}-other`, pid: 1, at: new Date().toISOString() }));
    process.env.AFK_MIRROR_FETCH_MEMORY_KB = String(2 * 1024 * 1024);
    try {
      expect((await mirrorProduct(product))[0].fetchedAt).toBeNull();
      rmSync(mark);
      // A changed bound fetches it again.
      expect((await mirrorProduct(product))[0]).toMatchObject({ error: null, over: false });
      expect(await mirrorFetched(product, "killed")).toBe(true);
    } finally {
      delete process.env.AFK_MIRROR_FETCH_MEMORY_KB;
    }
  });
});

describe("what reads a mirror as any repo", () => {
  it("scans a fetched mirror's main for vulnerabilities, and not one never fetched", async () => {
    const { productSources } = await import("./vuln-monitor-sweep");
    const up = upstream();
    const owner = `harbour-${tag()}`;
    playRepo("github", `${owner}/scanned`, up.dir);
    const product = await unmanagedWith(`${owner}/scanned ${owner}/unfetched`);
    await mirrorProduct(product);
    const sources = (await productSources((await db.getProduct(product.id))!)).map((s) => s.source);
    expect(sources).toContain("repo:scanned");
    expect(sources).not.toContain("repo:unfetched");
  });

  it("counts no mirror as an uncloned repo on the product index, where a managed product's still alarms", async () => {
    const { productAlarm } = await import("./domain/products");
    const row = (managed: boolean) =>
      ({ managed, repos: [{ name: "api", cloned: false }] }) as unknown as Parameters<typeof productAlarm>[0];
    expect(productAlarm(row(false))).toBeNull();
    expect(productAlarm(row(true))).toBe("1 repo not cloned");
  });
});

describe("a clean stop", () => {
  it("gives up the marks of the fetches under way, so the next server fetches rather than holds", async () => {
    const up = upstream();
    const repo = `harbour-${tag()}/stopped`;
    playRepo("github", repo, up.dir);
    const product = await unmanagedWith(repo);
    const [spec] = mirrorSpecs(repo);
    const mark = path.join(path.dirname(bareRepoPath(product.slug, "stopped")), "stopped.mirror.fetching");
    // The fetch waits on its code host until the stop has run (AFK-14252: the mark is written off the thread, before the host is asked).
    let answer!: () => void;
    const asked = new Promise<void>((resolve) => (answer = resolve));
    let reading!: () => void;
    const read = new Promise<void>((resolve) => (reading = resolve));
    const source = { ctx: { tool: "github" as const, place: repo, reach: repo.split("/")[0], credential: {} }, code: { readRepo: async () => (reading(), await asked, { url: up.dir }) } };
    const under = fetchMirror(product, spec, source);
    await read;
    expect(existsSync(mark)).toBe(true);
    // What the server's exit runs, mid-fetch.
    giveUpMirrorMarks();
    expect(existsSync(mark)).toBe(false);
    answer();
    await under;
    up.commit("after the stop");
    const [next] = await mirrorProduct(product);
    expect(next.held).toBeUndefined();
    expect(next).toMatchObject({ error: null, over: false });
  });
});
