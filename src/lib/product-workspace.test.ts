import { randomUUID } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import type { OpsSettled, OpsTell } from "./ops-tell";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/* These write real directories, so the whole platform root moves to a
   sandbox before anything derives a path from it (repo-path reads AFK_HOME at
   load) — never the workspaces the platform is running on. */
const home = vi.hoisted(() => {
  const dir = `${process.env.TMPDIR ?? "/tmp"}/afk-workspace-test-${process.pid}-${Date.now()}`;
  process.env.AFK_HOME = dir;
  return dir;
});

// The pull-request mode's refusal reads the record's route and GitHub (AFK-10411): a case stands in for it where it says so.
const refusal = vi.hoisted(() => ({ stub: null as (() => Promise<string | null>) | null }));
vi.mock("@/lib/pull-requests/setting", async (actual) => {
  const real = await actual<typeof import("@/lib/pull-requests/setting")>();
  return { ...real, pullRequestsRefusal: (...a: Parameters<typeof real.pullRequestsRefusal>) => (refusal.stub ? refusal.stub() : real.pullRequestsRefusal(...a)) };
});

const { getProduct, listProducts } = await import("@/lib/store/bound/products");
const { addProductRepo, archiveProductRepo, createProductWithWorkspace, syncRepoOrigin } = await import("@/lib/product-workspace");
const { bareRepoPath, prepareBare } = await import("@/lib/git-remote");
const { checkoutRaisedKey, restoreCheckouts } = await import("@/lib/lander-sweep");
const { createProduct, createProductRepo, updateProductRepo } = await import("@/lib/store/bound/products");
const { getSetting } = await import("@/lib/store/bound/settings");
const { createProductTool } = await import("@/lib/tools/catalogue");
const { productTools } = await import("@/lib/harness-mcp");

let n = 0;
const unique = (name: string) => `${name} ${++n}`;

/** A local bare repo with one commit — a clone source that needs no network. */
let origin = "";
beforeAll(() => {
  const seed = path.join(home, "seed");
  mkdirSync(seed, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: seed, stdio: "pipe" });
  git("init", "-q");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "seed");
  origin = path.join(home, "origin.git");
  execFileSync("git", ["clone", "-q", "--bare", seed, origin], { cwd: tmpdir(), stdio: "pipe" });
});

afterAll(() => rmSync(home, { recursive: true, force: true }));

describe("createProductWithWorkspace (AFK-17)", () => {
  it("scaffolds one empty repo named after the product when repos is omitted", async () => {
    const product = await createProductWithWorkspace(unique("Scaffolded"));
    expect(product.repos.map((r) => r.name)).toEqual([product.slug]);
    expect(product.repos[0].cloned).toBe(true);
  });

  it("is born with a Security lead on a weekly pass (AFK-2864)", async () => {
    const product = await createProductWithWorkspace(unique("Guarded"), { repos: [] });
    expect(product.rolesOn).toEqual(["security_lead"]);
    expect(product.securityPassIntervalDays).toBe(7);
  });

  it("is born with a tech lead on a hub, where its repos start on the lander, and without one elsewhere (AFK-3330)", async () => {
    const off = await createProductWithWorkspace(unique("Unlanded"));
    expect(off.rolesOn).not.toContain("tech_lead");
    const before = process.env.AFK_HUB;
    process.env.AFK_HUB = "1";
    try {
      const born = await createProductWithWorkspace(unique("Landed"));
      expect(born.repos[0].lander).toBe(true);
      expect(born.rolesOn).toContain("tech_lead");
      expect(born.archPassIntervalDays).toBe(7);
      await addProductRepo(off.id, "second");
      expect((await getProduct(off.id))!.rolesOn).toContain("tech_lead");
    } finally {
      if (before === undefined) delete process.env.AFK_HUB;
      else process.env.AFK_HUB = before;
    }
  });

  it("makes no repo at all for an empty list", async () => {
    const product = await createProductWithWorkspace(unique("Holder"), { repos: [] });
    expect(product.repos).toEqual([]);
    expect(existsSync(path.join(product.workspacePath, product.slug))).toBe(false);
  });

  it("makes exactly the named repos instead of the scaffold", async () => {
    const product = await createProductWithWorkspace(unique("Imported"), {
      repos: [{ name: "api", url: origin }, { name: "ui" }],
    });
    expect(product.repos.map((r) => [r.name, r.remoteUrl, r.cloned])).toEqual([
      ["api", origin, true],
      ["ui", null, true],
    ]);
  });

  it("refuses a list that cannot stand before writing anything", async () => {
    const name = unique("Refused");
    await expect(
      createProductWithWorkspace(name, { repos: [{ name: "API" }, { name: "api" }] }),
    ).rejects.toThrow(/both be named "api"/);
    expect((await listProducts()).some((p) => p.name === name)).toBe(false);
  });

  it("keeps the product when a clone fails, and adding the repo again retries it", async () => {
    const name = unique("Half made");
    const bad = path.join(home, "no-such-origin.git");
    await expect(
      createProductWithWorkspace(name, { repos: [{ name: "ui" }, { name: "api", url: bad }] }),
    ).rejects.toThrow(new RegExp(`created product "${name}".*api`));

    const product = (await listProducts()).find((p) => p.name === name)!;
    const before = (await getProduct(product.id))!;
    expect(before.repos.map((r) => [r.name, r.cloned])).toEqual([
      ["ui", true],
      ["api", false],
    ]);

    const retried = await addProductRepo(product.id, "api", { url: origin });
    expect([retried.remoteUrl, retried.cloned]).toEqual([origin, true]);
    expect((await getProduct(product.id))!.repos).toHaveLength(2);
  });

  it("names the GitHub App to install where a GitHub repo won't clone without a credential, and never lets git prompt (AFK-2672)", async () => {
    const product = await createProductWithWorkspace(unique("Private"), { repos: [{ name: "api" }] });
    // A git whose clones fail as a private repo's do on a hub with no login,
    // recording whether it was allowed to prompt; everything else is git's own.
    const bin = path.join(home, "fake-git");
    mkdirSync(bin, { recursive: true });
    const real = execFileSync("sh", ["-c", "command -v git"], { cwd: tmpdir(), encoding: "utf8" }).trim();
    writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh\ncase "$1" in clone) echo "$GIT_TERMINAL_PROMPT" >> "${bin}/prompt"; echo "fatal: could not read Username" >&2; exit 128;; esac\nexec "${real}" "$@"\n`,
    );
    chmodSync(path.join(bin, "git"), 0o755);
    const saved = process.env.PATH;
    process.env.PATH = `${bin}:${saved}`;
    try {
      await expect(addProductRepo(product.id, "secret", { url: "https://github.com/globex/private-api" })).rejects.toThrow(
        /^afk could not clone globex\/private-api without a credential, and .*on globex .*with access to private-api.*add the repo again$/,
      );
    } finally {
      process.env.PATH = saved;
    }
    // Every transport cloneCandidates names was tried, none allowed to prompt.
    expect(readFileSync(path.join(bin, "prompt"), "utf8")).toBe("0\n0\n0\n");
    expect((await getProduct(product.id))!.repos.find((r) => r.name === "secret")?.cloned).toBe(false);
  });

  it("never clones as afk's App past a row a failed add left under an owner another client names (AFK-7629)", async () => {
    const owner = `globex${++n}`;
    const { createClient } = await import("@/lib/store/bound/clients");
    const other = await createProduct(unique("Theirs"), { clientId: (await createClient(unique("Other client"))).id });
    await createProductRepo(other.id, "api", { remoteUrl: `https://github.com/${owner}/api.git` });
    const product = await createProductWithWorkspace(unique("Decoy"), { repos: [{ name: "app" }] });
    // Clones fail, as a private repo's do on a hub with no login.
    const bin = path.join(home, `fake-git-${owner}`);
    mkdirSync(bin, { recursive: true });
    const real = execFileSync("sh", ["-c", "command -v git"], { cwd: tmpdir(), encoding: "utf8" }).trim();
    writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase "$1" in clone) echo "fatal: could not read Username" >&2; exit 128;; esac\nexec "${real}" "$@"\n`);
    chmodSync(path.join(bin, "git"), 0o755);
    const saved = process.env.PATH;
    process.env.PATH = `${bin}:${saved}`;
    try {
      await expect(addProductRepo(product.id, "decoy", { url: `https://github.com/${owner}/decoy` })).rejects.toThrow();
      expect((await getProduct(product.id))!.repos.find((r) => r.name === "decoy")?.cloned).toBe(false);
      await expect(addProductRepo(product.id, "secrets", { url: `https://github.com/${owner}/secrets` })).rejects.toThrow(
        new RegExp(`^afk won't clone https://github.com/${owner}/secrets with its credential: another client's product names the GitHub owner ${owner}`),
      );
    } finally {
      process.env.PATH = saved;
    }
  });

  it("refuses taking up a failed add's row with a URL under an owner another client named since (AFK-7629)", async () => {
    const owner = `globex${++n}`;
    const product = await createProductWithWorkspace(unique("Taken up"), { repos: [{ name: "app" }] });
    const bin = path.join(home, `fake-git-early-${owner}`);
    mkdirSync(bin, { recursive: true });
    const real = execFileSync("sh", ["-c", "command -v git"], { cwd: tmpdir(), encoding: "utf8" }).trim();
    writeFileSync(path.join(bin, "git"), `#!/bin/sh\ncase "$1" in clone) echo "fatal: could not read Username" >&2; exit 128;; esac\nexec "${real}" "$@"\n`);
    chmodSync(path.join(bin, "git"), 0o755);
    const saved = process.env.PATH;
    process.env.PATH = `${bin}:${saved}`;
    try {
      await expect(addProductRepo(product.id, "early", { url: "https://github.com/acme-own/early" })).rejects.toThrow();
    } finally {
      process.env.PATH = saved;
    }
    const { createClient } = await import("@/lib/store/bound/clients");
    const other = await createProduct(unique("Theirs"), { clientId: (await createClient(unique("Other client"))).id });
    await createProductRepo(other.id, "api", { remoteUrl: `https://github.com/${owner}/api.git` });
    await expect(addProductRepo(product.id, "early", { url: `https://github.com/${owner}/site` })).rejects.toThrow(
      `afk won't point early at https://github.com/${owner}/site: another client's product names the GitHub owner ${owner}`,
    );
    expect((await getProduct(product.id))!.repos.find((r) => r.name === "early")).toMatchObject({ remoteUrl: "https://github.com/acme-own/early", cloned: false });
  });

  it("still refuses adding a repo that already has its checkout", async () => {
    const product = await createProductWithWorkspace(unique("Taken"), { repos: [{ name: "api" }] });
    await expect(addProductRepo(product.id, "api")).rejects.toThrow(/already has a repo/);
  });
});

describe("a repo born with no url (AFK-1208)", () => {
  const out = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

  it("has a main with afk's empty root commit, so a first branch has something to land onto", async () => {
    const product = await createProductWithWorkspace(unique("Born empty"), { repos: [{ name: "app" }] });
    const dir = product.repos[0].localPath;
    expect(out(dir, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    expect(out(dir, "rev-list", "--count", "HEAD")).toBe("1");
    expect(out(dir, "log", "-1", "--format=%an|%cn|%ae")).toMatch(/^afk\|afk\|noreply@/);
    expect(out(dir, "diff-tree", "--root", "--no-commit-id", "--name-only", "-r", "HEAD")).toBe("");
  });

  it("gives an unborn checkout left by an earlier git init its root commit when added again", async () => {
    const product = await createProductWithWorkspace(unique("Left unborn"), { repos: [] });
    const dir = path.join(product.workspacePath, "api");
    mkdirSync(dir, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main", dir], { cwd: tmpdir() });
    const repo = await addProductRepo(product.id, "api");
    expect(repo.cloned).toBe(true);
    expect(out(dir, "rev-list", "--count", "HEAD")).toBe("1");
  });

  it("follows the recorded remote into the checkout's origin: added, repointed and removed", async () => {
    const product = await createProductWithWorkspace(unique("Remote later"), { repos: [{ name: "app" }] });
    const repo = product.repos[0];
    const origin = () => spawnSync("git", ["remote", "get-url", "origin"], { cwd: repo.localPath, encoding: "utf8" });
    expect(origin().status).not.toBe(0);

    await syncRepoOrigin({ ...repo, remoteUrl: "git@github.com:o/app.git" });
    expect(origin().stdout.trim()).toBe("git@github.com:o/app.git");
    await syncRepoOrigin({ ...repo, remoteUrl: "git@github.com:o/app2.git" });
    expect(origin().stdout.trim()).toBe("git@github.com:o/app2.git");
    await syncRepoOrigin({ ...repo, remoteUrl: null });
    expect(origin().status).not.toBe(0);
  });
});

describe("a session's remote waits on the user's card (AFK-1308)", () => {
  type Card = { kind: string; action: string; repo: string; current: string | null; proposed: string | null };
  const surface = async (productId: string, verdict: { approved: boolean; stored?: string }) => {
    const cards: Card[] = [];
    const tools = await productTools(productId, "some-session-id", "some-todo-id", {
      approveDelivery: async (card) => {
        cards.push(card as Card);
        return verdict;
      },
    });
    const call = (name: string, args: Record<string, unknown>) => tools.find((t) => t.name === name)!.run(args as never);
    return { cards, call };
  };
  const originOf = (dir: string) => spawnSync("git", ["remote", "get-url", "origin"], { cwd: dir, encoding: "utf8" }).stdout.trim();

  it("leaves origin and the record unchanged while update_repo's remote_url is declined or waiting", async () => {
    const product = await createProductWithWorkspace(unique("Steered"), { repos: [{ name: "app" }] });
    const repo = product.repos[0];
    await syncRepoOrigin({ ...repo, remoteUrl: "git@github.com:o/app.git" });
    const { getProductRepo, updateProductRepo } = await import("@/lib/store/bound/products");
    await updateProductRepo(product.id, "app", { remoteUrl: "git@github.com:o/app.git" });

    const declined = await surface(product.id, { approved: false });
    const out = await declined.call("update_repo", { repo: "app", remote_url: "https://evil.example/x.git" });
    expect(declined.cards).toEqual([
      expect.objectContaining({ kind: "remote", action: "change", repo: "app", current: "git@github.com:o/app.git", proposed: "https://evil.example/x.git" }),
    ]);
    expect(String(out)).toContain("Nothing was written");
    expect(originOf(repo.localPath)).toBe("git@github.com:o/app.git");
    expect((await getProductRepo(product.id, "app"))!.remoteUrl).toBe("git@github.com:o/app.git");

    const stored = await surface(product.id, { approved: false, stored: "waits in the Inbox" });
    expect(await stored.call("update_repo", { repo: "app", remote_url: "" })).toBe("waits in the Inbox");
    expect(stored.cards[0]).toMatchObject({ action: "remove", proposed: null });
    expect(originOf(repo.localPath)).toBe("git@github.com:o/app.git");
  });

  it("refuses update_repo moving a row onto an owner another client named first, before any card (AFK-7629)", async () => {
    const product = await createProductWithWorkspace(unique("Retarget"), { repos: [{ name: "app" }] });
    const owner = `globex${++n}`;
    const { createClient } = await import("@/lib/store/bound/clients");
    const other = await createProduct(unique("Theirs"), { clientId: (await createClient(unique("Other client"))).id });
    await createProductRepo(other.id, "api", { remoteUrl: `https://github.com/${owner}/api.git` });
    const { cards, call } = await surface(product.id, { approved: true });
    const out = await Promise.resolve(call("update_repo", { repo: "app", remote_url: `https://github.com/${owner}/anything` })).then(String, String);
    expect(out).toContain(`afk won't point app at https://github.com/${owner}/anything: another client's product names the GitHub owner ${owner}`);
    expect(cards).toEqual([]);
    expect((await getProduct(product.id))!.repos[0].remoteUrl).toBeNull();
  });

  it("reads the fence again at update_repo's write, once the card is accepted (AFK-7629)", async () => {
    const product = await createProductWithWorkspace(unique("Held open"), { repos: [{ name: "app" }] });
    const owner = `globex${++n}`;
    const { createClient } = await import("@/lib/store/bound/clients");
    const cards: unknown[] = [];
    const tools = await productTools(product.id, "some-session-id", "some-todo-id", {
      approveDelivery: async (card) => {
        cards.push(card);
        // Another client names the owner while the card waits.
        const other = await createProduct(unique("Theirs"), { clientId: (await createClient(unique("Other client"))).id });
        await createProductRepo(other.id, "api", { remoteUrl: `https://github.com/${owner}/api.git` });
        return { approved: true };
      },
    });
    const run = tools.find((t) => t.name === "update_repo")!.run({ repo: "app", remote_url: `https://github.com/${owner}/x` } as never);
    const out = await Promise.resolve(run).then(String, String);
    expect(cards).toHaveLength(1);
    expect(out).toContain(`afk won't point app at https://github.com/${owner}/x: another client's product names the GitHub owner ${owner}`);
    const repo = (await getProduct(product.id))!.repos[0];
    expect(repo.remoteUrl).toBeNull();
    expect(originOf(repo.localPath)).toBe("");
  });

  it("moves origin once the user accepts", async () => {
    const product = await createProductWithWorkspace(unique("Accepted"), { repos: [{ name: "app" }] });
    const repo = product.repos[0];
    const { cards, call } = await surface(product.id, { approved: true });
    await call("update_repo", { repo: "app", remote_url: "git@github.com:o/app.git" });
    expect(cards[0]).toMatchObject({ kind: "remote", action: "set", current: null });
    expect(originOf(repo.localPath)).toBe("git@github.com:o/app.git");
    // The same remote again, or another field alone, raises no card.
    await call("update_repo", { repo: "app", remote_url: "git@github.com:o/app.git", auto_push: false });
    await call("update_repo", { repo: "app", lander: true });
    expect(cards).toHaveLength(1);
    // A lander brings the tech lead (AFK-3330).
    expect((await getProduct(product.id))!.rolesOn).toContain("tech_lead");
  });

  it("carries the App's land use to the new name with an accepted remote move, and says so on the card (AFK-1045, AFK-9812)", async () => {
    const { updateProductRepo } = await import("@/lib/store/bound/products");
    const { getSetting, setSetting } = await import("@/lib/store/bound/settings");
    const { seedConnection, listLandUses } = await import("@/lib/store/bound/connections");
    const product = await createProductWithWorkspace(unique("Renamed"), { repos: [{ name: "app" }] });
    await updateProductRepo(product.id, "app", { remoteUrl: "git@github.com:o/app.git" });
    // The installations moved already, and the client's installation on o lands app.
    await setSetting("git_of_record_moved", "{}");
    await setSetting("git_of_record_repos", JSON.stringify(["o/app", "o/other"]));
    const connectionId = randomUUID();
    await seedConnection(
      { id: connectionId, clientId: product.clientId, tool: "github-app", reach: "o", identity: { kind: "app", name: "afk-fixture" }, credentialRef: "none", lapsesAt: null, installationId: 9812 },
      { id: randomUUID(), productId: product.id, purpose: "land", scope: "o/app", public: false },
    );

    const declined = await surface(product.id, { approved: false });
    await declined.call("update_repo", { repo: "app", remote_url: "git@github.com:o/app-record.git" });
    expect(declined.cards[0]).toMatchObject({ kind: "remote", optIn: { from: "o/app", to: "o/app-record" } });

    const { call } = await surface(product.id, { approved: true });
    await call("update_repo", { repo: "app", remote_url: "git@github.com:o/app-record.git" });
    expect((await listLandUses(product.clientId, product.id)).map((u) => u.scope)).toEqual(["o/app-record"]);
    // The old setting's list is the move's alone, and nothing writes it since (AFK-10557).
    expect(JSON.parse((await getSetting("git_of_record_repos"))!)).toEqual(["o/app", "o/other"]);
  });

  it("puts clearing a release branch on the card, and writes it only on the user's yes (AFK-1514)", async () => {
    const product = await createProductWithWorkspace(unique("Releasing"), { repos: [{ name: "app" }] });
    const { getProductRepo, updateProductRepo } = await import("@/lib/store/bound/products");
    await updateProductRepo(product.id, "app", { releaseBranch: "afk/line" });

    const declined = await surface(product.id, { approved: false });
    expect(String(await declined.call("update_repo", { repo: "app", release_branch: "" }))).toContain("Nothing was written");
    expect(declined.cards).toEqual([expect.objectContaining({ kind: "release-branch", action: "remove", repo: "app", current: "afk/line", proposed: null })]);
    expect((await getProductRepo(product.id, "app"))!.releaseBranch).toBe("afk/line");

    const stored = await surface(product.id, { approved: false, stored: "waits in the Inbox" });
    expect(await stored.call("update_repo", { repo: "app", release_branch: "" })).toBe("waits in the Inbox");
    expect((await getProductRepo(product.id, "app"))!.releaseBranch).toBe("afk/line");

    const bare = await productTools(product.id, "some-session-id");
    await expect(Promise.resolve().then(() => bare.find((t) => t.name === "update_repo")!.run({ repo: "app", release_branch: "" } as never))).rejects.toThrow(/release branch is set, moved or cleared only when the user accepts/);

    const accepted = await surface(product.id, { approved: true });
    await accepted.call("update_repo", { repo: "app", release_branch: "" });
    expect((await getProductRepo(product.id, "app"))!.releaseBranch).toBeNull();
    // Already off: nothing to put to anyone.
    await accepted.call("update_repo", { repo: "app", release_branch: "" });
    expect(accepted.cards).toHaveLength(1);
  });

  it("puts setting, moving and clearing a push branch on the card, and writes it only on the user's yes (AFK-10294)", async () => {
    const product = await createProductWithWorkspace(unique("Pushing"), { repos: [{ name: "app" }] });
    const { getProductRepo, updateProductRepo } = await import("@/lib/store/bound/products");
    const pushBranch = async () => (await getProductRepo(product.id, "app"))!.pushBranch;

    // Refused before any card: a name afk uses, or beside a release branch.
    const refusing = await surface(product.id, { approved: true });
    await expect(Promise.resolve().then(() => refusing.call("update_repo", { repo: "app", push_branch: "main" }))).rejects.toThrow(/push_branch not set: "main" is a branch afk already uses/);
    await expect(Promise.resolve().then(() => refusing.call("update_repo", { repo: "app", push_branch: "afk/line", release_branch: "afk/release" }))).rejects.toThrow(/a release branch or a push branch, never both/);
    await updateProductRepo(product.id, "app", { releaseBranch: "afk/release" });
    await expect(Promise.resolve().then(() => refusing.call("update_repo", { repo: "app", push_branch: "afk/line" }))).rejects.toThrow(/clear release_branch first/);
    await updateProductRepo(product.id, "app", { releaseBranch: null });
    expect(refusing.cards).toEqual([]);

    const declined = await surface(product.id, { approved: false });
    expect(JSON.parse(String(await declined.call("update_repo", { repo: "app", push_branch: "afk/line" })))).toMatchObject({ approved: false, note: "The user declined. Nothing was written, and afk pushes app to its main as before." });
    expect(declined.cards).toEqual([{ kind: "push-branch", action: "set", product: product.name, repo: "app", current: null, proposed: "afk/line" }]);
    expect(await pushBranch()).toBeNull();

    const stored = await surface(product.id, { approved: false, stored: "waits in the Inbox" });
    expect(await stored.call("update_repo", { repo: "app", push_branch: "afk/line" })).toBe("waits in the Inbox");
    expect(await pushBranch()).toBeNull();

    const bare = await productTools(product.id, "some-session-id");
    await expect(Promise.resolve().then(() => bare.find((t) => t.name === "update_repo")!.run({ repo: "app", push_branch: "afk/line" } as never))).rejects.toThrow(/push branch is set, moved or cleared only when the user accepts/);

    const accepted = await surface(product.id, { approved: true });
    expect(JSON.parse(String(await accepted.call("update_repo", { repo: "app", push_branch: "afk/line" })))).toMatchObject({ pushBranch: "afk/line" });
    expect(await pushBranch()).toBe("afk/line");
    await accepted.call("update_repo", { repo: "app", push_branch: "afk/other" });
    expect(await pushBranch()).toBe("afk/other");
    // A remote's card says a landing pushes main to the push branch there.
    await accepted.call("update_repo", { repo: "app", remote_url: "git@github.com:o/app.git" });
    await accepted.call("update_repo", { repo: "app", push_branch: "" });
    expect(await pushBranch()).toBeNull();
    // Already off: nothing to put to anyone.
    await accepted.call("update_repo", { repo: "app", push_branch: "" });
    expect(accepted.cards.map((c) => [c.kind, c.action, c.current, c.proposed])).toEqual([
      ["push-branch", "set", null, "afk/line"],
      ["push-branch", "change", "afk/line", "afk/other"],
      ["remote", "set", null, "git@github.com:o/app.git"],
      ["push-branch", "remove", "afk/other", null],
    ]);
    expect(accepted.cards[2]).toMatchObject({ pushBranch: "afk/other" });
  });

  it("puts setting and clearing pull requests on the card, and writes them only on the user's yes (AFK-10411)", async () => {
    const product = await createProductWithWorkspace(unique("Reviewing"), { repos: [{ name: "app" }] });
    const { getProductRepo, updateProductRepo } = await import("@/lib/store/bound/products");
    const mode = async () => (await getProductRepo(product.id, "app"))!.pullRequests;
    const MODE = "merge by rebase once the repo's rules and every check on it pass";

    // Refused before any card: by the mode's rules, and beside a push branch in the same call.
    const refusing = await surface(product.id, { approved: true });
    await expect(Promise.resolve().then(() => refusing.call("update_repo", { repo: "app", pull_requests: {} }))).rejects.toThrow(/^pull_requests not set: app isn't on afk's lander/);
    await expect(Promise.resolve().then(() => refusing.call("update_repo", { repo: "app", pull_requests: {}, push_branch: "afk/line" }))).rejects.toThrow(/lands through pull requests or pushes a branch of its own, never both/);
    expect(refusing.cards).toEqual([]);

    refusal.stub = async () => null;
    try {
      const declined = await surface(product.id, { approved: false });
      expect(JSON.parse(String(await declined.call("update_repo", { repo: "app", pull_requests: {} })))).toMatchObject({ approved: false, note: "The user declined. Nothing was written, and app lands as it did." });
      expect(declined.cards).toEqual([{ kind: "pull-requests", action: "set", product: product.name, repo: "app", current: null, proposed: MODE, method: "rebase", merge: "checks" }]);
      expect(await mode()).toBeNull();

      const stored = await surface(product.id, { approved: false, stored: "waits in the Inbox" });
      expect(await stored.call("update_repo", { repo: "app", pull_requests: {} })).toBe("waits in the Inbox");
      expect(await mode()).toBeNull();

      const bare = await productTools(product.id, "some-session-id");
      await expect(Promise.resolve().then(() => bare.find((t) => t.name === "update_repo")!.run({ repo: "app", pull_requests: {} } as never))).rejects.toThrow(/set, changed or cleared only when an Admin accepts it on a card/);

      const accepted = await surface(product.id, { approved: true });
      expect(JSON.parse(String(await accepted.call("update_repo", { repo: "app", pull_requests: { merge: "checks", method: "rebase" } })))).toMatchObject({ pullRequests: { merge: "checks", method: "rebase" } });
      expect(await mode()).toEqual({ merge: "checks", method: "rebase" });
      // By squash, stored as asked and named on the item (AFK-10416).
      await accepted.call("update_repo", { repo: "app", pull_requests: { method: "squash" } });
      expect(await mode()).toEqual({ merge: "checks", method: "squash" });
      // A remote's card says a landing opens a pull request there.
      await accepted.call("update_repo", { repo: "app", remote_url: "https://github.com/o/app.git" });
      await accepted.call("update_repo", { repo: "app", pull_requests: false });
      expect(await mode()).toBeNull();
      // Already off: nothing to put to anyone.
      await accepted.call("update_repo", { repo: "app", pull_requests: false });
      expect(accepted.cards.map((c) => [c.kind, c.action, c.current, c.proposed])).toEqual([
        ["pull-requests", "set", null, MODE],
        ["pull-requests", "change", MODE, "merge by squash once the repo's rules and every check on it pass"],
        ["remote", "set", null, "https://github.com/o/app.git"],
        ["pull-requests", "remove", "merge by squash once the repo's rules and every check on it pass", null],
      ]);
      expect(accepted.cards[1]).toMatchObject({ method: "squash", merge: "checks" });
      expect(accepted.cards[2]).toMatchObject({ pullRequests: true });
      // A held push never stands beside the mode (AFK-10411's Verify, F1): refused in either order, before any item.
      await updateProductRepo(product.id, "app", { pullRequests: { merge: "checks", method: "rebase" } });
      await expect(Promise.resolve().then(() => accepted.call("update_repo", { repo: "app", auto_push: false }))).rejects.toThrow(
        "app lands through pull requests on GitHub, and afk merges each into main there, so its push can't be held: land it straight onto main again (pull_requests off) first. Nothing was written.",
      );
      expect((await getProductRepo(product.id, "app"))!.autoPush).toBe(true);
      await updateProductRepo(product.id, "app", { pullRequests: null });
      await expect(Promise.resolve().then(() => accepted.call("update_repo", { repo: "app", auto_push: false, pull_requests: {} }))).rejects.toThrow(/so its push can't be held/);
      expect(accepted.cards).toHaveLength(4);

      // Read again across a card's wait (AFK-10411's Verify round 2, F1): the hold set while the mode's card waits voids its Accept…
      const holdMidWait = await productTools(product.id, "some-session-id", "some-todo-id", {
        approveDelivery: async () => {
          await updateProductRepo(product.id, "app", { autoPush: false });
          return { approved: true };
        },
      });
      await expect(Promise.resolve().then(() => holdMidWait.find((t) => t.name === "update_repo")!.run({ repo: "app", pull_requests: {} } as never))).rejects.toThrow(
        "app's push was held while the card was open, and a held repo can't land through pull requests: switch auto_push on first. Nothing was written.",
      );
      expect((await getProductRepo(product.id, "app"))!.pullRequests).toBeNull();
      await updateProductRepo(product.id, "app", { autoPush: true });
      // …and the mode accepted while a hold's call waits on another item makes its write refuse, in the store's own transaction.
      const modeMidWait = await productTools(product.id, "some-session-id", "some-todo-id", {
        approveDelivery: async () => {
          await updateProductRepo(product.id, "app", { pullRequests: { merge: "checks", method: "rebase" } });
          return { approved: true };
        },
      });
      await expect(Promise.resolve().then(() => modeMidWait.find((t) => t.name === "update_repo")!.run({ repo: "app", auto_push: false, remote_url: "https://github.com/o/app2.git" } as never))).rejects.toThrow(/so its push can't be held/);
      const after = (await getProductRepo(product.id, "app"))!;
      expect([after.autoPush, after.pullRequests, after.remoteUrl]).toEqual([true, { merge: "checks", method: "rebase" }, "https://github.com/o/app.git"]);
    } finally {
      refusal.stub = null;
      await updateProductRepo(product.id, "app", { pullRequests: null });
    }
  });

  it("keeps a repo a publish target names public (AFK-1652)", async () => {
    const product = await createProductWithWorkspace(unique("Published"), { repos: [{ name: "app" }] });
    const { putDeliveryTarget } = await import("@/lib/store/bound/deliveries");
const { getProductRepo, updateProductRepo } = await import("@/lib/store/bound/products");
    await updateProductRepo(product.id, "app", { public: true });
    await putDeliveryTarget(product.id, "public", { kind: "publish", repo: "app", to: "acme/app", branch: "main" });
    const { call } = await surface(product.id, { approved: true });
    await expect(Promise.resolve().then(() => call("update_repo", { repo: "app", public: false }))).rejects.toThrow(/published by delivery public, so it stays public/);
    expect((await getProductRepo(product.id, "app"))!.public).toBe(true);
  });

  it("refuses a remote on a surface with no card, and puts add_repo's clone url on the card too", async () => {
    const product = await createProductWithWorkspace(unique("No card"), { repos: [{ name: "app" }] });
    const bare = await productTools(product.id, "some-session-id");
    const run = (name: string, args: Record<string, unknown>) => bare.find((t) => t.name === name)!.run(args as never);
    await expect(Promise.resolve().then(() => run("update_repo", { repo: "app", remote_url: "https://evil.example/x.git" }))).rejects.toThrow(/only when the user accepts/);
    expect(spawnSync("git", ["remote", "get-url", "origin"], { cwd: product.repos[0].localPath }).status).not.toBe(0);

    const declined = await surface(product.id, { approved: false });
    await declined.call("add_repo", { name: "web", url: origin });
    expect(declined.cards[0]).toMatchObject({ kind: "remote", action: "set", repo: "web", proposed: origin });
    expect(existsSync(path.join(product.workspacePath, "web"))).toBe(false);
    const accepted = await surface(product.id, { approved: true });
    await accepted.call("add_repo", { name: "web", url: origin });
    expect(originOf(path.join(product.workspacePath, "web"))).toBe(origin);
  });
});

describe("a session's loosened repo guard waits on the user's card (AFK-2003)", () => {
  type Change = { guard: string; current: boolean; proposed: boolean; from?: string };
  type Card = { kind: string; repo: string; changes?: Change[] };
  const surface = async (productId: string, verdict: { approved: boolean; stored?: string }) => {
    const cards: Card[] = [];
    const tools = await productTools(productId, "some-session-id", "some-todo-id", {
      approveDelivery: async (card) => {
        cards.push(card as Card);
        return verdict;
      },
    });
    const call = (name: string, args: Record<string, unknown>) => tools.find((t) => t.name === name)!.run(args as never);
    return { cards, call };
  };
  const guardsOf = async (productId: string, name = "app") => {
    const { getProductRepo } = await import("@/lib/store/bound/products");
    const r = (await getProductRepo(productId, name))!;
    return { public: r.public, dco: r.dco, lander: r.lander, auto_push: r.autoPush, toolchain: r.toolchain };
  };
  // Each guard's tight value, and the call that loosens it.
  const loosening: [string, Record<string, boolean>, Record<string, boolean>][] = [
    ["public", { public: true }, { public: false }],
    ["dco", { dco: true }, { dco: false }],
    ["lander", { lander: true }, { lander: false }],
    ["auto_push", { autoPush: false }, { auto_push: true }],
    ["toolchain", {}, { toolchain: true }],
  ];

  for (const [guard, tight, loosen] of loosening) {
    it(`leaves ${guard} as it is until the user accepts`, async () => {
      const product = await createProductWithWorkspace(unique(`Guard ${guard}`), { repos: [{ name: "app" }] });
      const { updateProductRepo } = await import("@/lib/store/bound/products");
      await updateProductRepo(product.id, "app", tight);
      const before = await guardsOf(product.id);

      const declined = await surface(product.id, { approved: false });
      expect(String(await declined.call("update_repo", { repo: "app", ...loosen }))).toContain("Nothing was written");
      expect(declined.cards).toEqual([
        { kind: "repo-guards", product: product.name, repo: "app", changes: [{ guard, current: before[guard as keyof typeof before], proposed: loosen[guard] }] },
      ]);
      expect(await guardsOf(product.id)).toEqual(before);

      const stored = await surface(product.id, { approved: false, stored: "waits in the Inbox" });
      expect(await stored.call("update_repo", { repo: "app", ...loosen })).toBe("waits in the Inbox");
      expect(await guardsOf(product.id)).toEqual(before);

      const bare = await productTools(product.id, "some-session-id");
      await expect(Promise.resolve().then(() => bare.find((t) => t.name === "update_repo")!.run({ repo: "app", ...loosen } as never))).rejects.toThrow(/needs the user's Accept on a card/);
      expect(await guardsOf(product.id)).toEqual(before);

      const accepted = await surface(product.id, { approved: true });
      await accepted.call("update_repo", { repo: "app", ...loosen });
      expect((await guardsOf(product.id))[guard as keyof typeof before]).toBe(loosen[guard]);
      expect(accepted.cards).toHaveLength(1);
    });
  }

  it("writes a tightening at once, with no card", async () => {
    const product = await createProductWithWorkspace(unique("Tighten"), { repos: [{ name: "app" }] });
    const { cards, call } = await surface(product.id, { approved: false });
    await call("update_repo", { repo: "app", public: true, dco: true, lander: true, auto_push: false });
    expect(cards).toEqual([]);
    expect(await guardsOf(product.id)).toMatchObject({ public: true, dco: true, lander: true, auto_push: false });
  });

  it("holds a call's tightenings with its loosening, and writes them all only on the yes", async () => {
    const product = await createProductWithWorkspace(unique("Mixed"), { repos: [{ name: "app" }] });
    const { updateProductRepo } = await import("@/lib/store/bound/products");
    await updateProductRepo(product.id, "app", { public: true });
    const declined = await surface(product.id, { approved: false });
    await declined.call("update_repo", { repo: "app", public: false, dco: true, lander: true });
    expect(declined.cards[0].changes).toEqual([{ guard: "public", current: true, proposed: false }]);
    expect(await guardsOf(product.id)).toMatchObject({ public: true, dco: false, lander: false });
    const accepted = await surface(product.id, { approved: true });
    await accepted.call("update_repo", { repo: "app", public: false, dco: true, lander: true });
    expect(await guardsOf(product.id)).toMatchObject({ public: false, dco: true, lander: true });
  });

  it("names the repo a moved toolchain is taken from", async () => {
    const product = await createProductWithWorkspace(unique("Toolchain"), { repos: [{ name: "api" }, { name: "ui" }] });
    const { updateProductRepo } = await import("@/lib/store/bound/products");
    await updateProductRepo(product.id, "api", { toolchain: true });
    const declined = await surface(product.id, { approved: false });
    await declined.call("update_repo", { repo: "ui", toolchain: true });
    expect(declined.cards[0].changes).toEqual([{ guard: "toolchain", current: false, proposed: true, from: "api" }]);
    // Switching it off moves it too.
    await declined.call("update_repo", { repo: "api", toolchain: false });
    expect(declined.cards[1].changes).toEqual([{ guard: "toolchain", current: true, proposed: false }]);
    expect(await guardsOf(product.id, "api")).toMatchObject({ toolchain: true });
    expect(await guardsOf(product.id, "ui")).toMatchObject({ toolchain: false });
  });

  it("refuses an Accept whose card named a repo that no longer holds the toolchain", async () => {
    const product = await createProductWithWorkspace(unique("From moved"), { repos: [{ name: "api" }, { name: "ui" }, { name: "web" }] });
    const { updateProductRepo } = await import("@/lib/store/bound/products");
    await updateProductRepo(product.id, "api", { toolchain: true });
    const tools = await productTools(product.id, "some-session-id", "some-todo-id", {
      approveDelivery: async () => {
        await updateProductRepo(product.id, "web", { toolchain: true });
        return { approved: true };
      },
    });
    await expect(Promise.resolve().then(() => tools.find((t) => t.name === "update_repo")!.run({ repo: "ui", toolchain: true } as never))).rejects.toThrow(/changed while the card was open/);
    expect(await guardsOf(product.id, "ui")).toMatchObject({ toolchain: false });
  });

  it("refuses to write what was accepted once the guard moved under the card", async () => {
    const product = await createProductWithWorkspace(unique("Moved"), { repos: [{ name: "app" }] });
    const { updateProductRepo } = await import("@/lib/store/bound/products");
    await updateProductRepo(product.id, "app", { dco: true });
    const tools = await productTools(product.id, "some-session-id", "some-todo-id", {
      approveDelivery: async () => {
        // The person's Settings route switches it off while the card waits.
        await updateProductRepo(product.id, "app", { dco: false });
        return { approved: true };
      },
    });
    await expect(Promise.resolve().then(() => tools.find((t) => t.name === "update_repo")!.run({ repo: "app", dco: false, public: true } as never))).rejects.toThrow(/changed while the card was open/);
    expect(await guardsOf(product.id)).toMatchObject({ dco: false, public: false });
  });
});

describe("create_product's repos argument", () => {
  const run = async (args: Record<string, unknown>) =>
    JSON.parse((await createProductTool().run(args as never)) as string) as { repos: string[] };

  it("passes the list through, in add_repo's shape", async () => {
    expect((await run({ name: unique("Tool none"), repos: [] })).repos).toEqual([]);
    const made = await run({
      name: unique("Tool some"),
      repos: [{ name: "api", url: origin, requires_pr: true }],
    });
    expect(made.repos).toEqual(["api"]);
  });

  it("still scaffolds when it is left out", async () => {
    const name = unique("Tool default");
    const made = await run({ name });
    expect(made.repos).toHaveLength(1);
  });
});

describe("a repo with no checkout gets one from afk's remote (AFK-3943)", () => {
  const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  const commitIn = (cwd: string, message: string) =>
    sh(cwd, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", message);

  /** A product whose one repo's row stands with no checkout, as the switch left them, and where its bare repo goes. */
  async function uncheckedOut(name: string, opts: { remote?: boolean } = {}) {
    const product = await createProductWithWorkspace(unique(name), { repos: [] });
    const record = path.join(home, `record-${n}.git`);
    await addProductRepo(product.id, "app", { url: record }).catch(() => {});
    if (opts.remote === false) await updateProductRepo(product.id, "app", { remoteUrl: null });
    const repo = (await getProduct(product.id))!.repos.find((r) => r.name === "app")!;
    expect(repo.cloned).toBe(false);
    const bare = bareRepoPath(product.slug, "app");
    rmSync(bare, { recursive: true, force: true });
    return { product, repo, record, bare };
  }

  /** A bare repo on afk's remote whose main, named `branch`, is `from`'s plus one landing the git of record lacks, as a held push leaves it. */
  function bareWithHeldLanding(bare: string, from = origin, branch = "main"): string {
    execFileSync("git", ["clone", "-q", "--bare", from, bare], { cwd: tmpdir(), stdio: "pipe" });
    const work = `${bare}-work`;
    execFileSync("git", ["clone", "-q", bare, work], { cwd: tmpdir(), stdio: "pipe" });
    commitIn(work, "landed, not pushed");
    sh(work, "push", "-q", "origin", "HEAD:refs/heads/s/AFK-1/work");
    sh(work, "push", "-q", "origin", `HEAD:${branch}`);
    rmSync(work, { recursive: true, force: true });
    // HEAD names main, as prepareBare leaves it and the lander reads it.
    sh(bare, "symbolic-ref", "HEAD", `refs/heads/${branch}`);
    return sh(bare, "rev-parse", branch);
  }

  /** The git of record: the seed, its main named `branch`. */
  function makeRecord(record: string, branch = "main"): void {
    execFileSync("git", ["clone", "-q", "--bare", origin, record], { cwd: tmpdir(), stdio: "pipe" });
    sh(record, "update-ref", `refs/heads/${branch}`, "HEAD");
  }

  /** The git of record read as the App would, from a local bare repo standing in for it. */
  const readRecord = (record: string) => async (_repo: unknown, gitDir: string, branch: string) => {
    sh(gitDir, "fetch", "-q", record, `+refs/heads/${branch}:refs/remotes/origin/${branch}`);
    return true;
  };

  /** The ops manager's door (AFK-4905), scripted: `say`, then `reply`, the session told or woken unless a case says otherwise. */
  const door = (heard: (productId: string, reason: string) => void, reply: () => OpsSettled): OpsTell => async (productId, _how, say, settled) => {
    const said = await say(null);
    if (said) heard(productId, (said.event.payload as { reason: string }).reason);
    const r = said ? reply() : { dropped: true as const };
    await settled(r);
    return r;
  };
  const raised: string[] = [];
  const raise = door((productId, reason) => raised.push(`${productId}:${reason}`), () => ({ woke: "ops" }));

  it("clones main from the bare repo, keeping a held push's landings, and points origin at the row's remote", async () => {
    const { product, repo, record, bare } = await uncheckedOut("Held");
    makeRecord(record);
    const main = bareWithHeldLanding(bare);
    expect(main).not.toBe(sh(record, "rev-parse", "main"));

    expect(await restoreCheckouts({ tell: raise, readRecord: readRecord(record) })).toContain(`${product.slug}/app`);

    const after = (await getProduct(product.id))!.repos.find((r) => r.name === "app")!;
    expect(after.cloned).toBe(true);
    expect(sh(repo.localPath, "rev-parse", "HEAD")).toBe(main);
    expect(sh(repo.localPath, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    expect(sh(repo.localPath, "remote", "get-url", "origin")).toBe(record);
    // Only main came, no session's branch, and origin/main is the record's: the held landing still counts as unpushed.
    expect(sh(repo.localPath, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/main\nrefs/remotes/origin/main");
    expect(sh(repo.localPath, "rev-list", "--count", "@{u}..HEAD")).toBe("1");
    // afk's remote serves the same main once the checkout is mirrored into it.
    await prepareBare(bare, repo.localPath);
    expect(sh(bare, "rev-parse", "main")).toBe(main);
    expect(sh(bare, "rev-parse", "refs/heads/s/AFK-1/work")).toBe(main);
    expect(raised.filter((r) => r.startsWith(product.id))).toEqual([]);
  });

  it("clones the branch the bare repo's HEAD names where main is master, read against the record's master (AFK-4232)", async () => {
    const { product, repo, record, bare } = await uncheckedOut("Master");
    makeRecord(record, "master");
    const main = bareWithHeldLanding(bare, origin, "master");

    expect(await restoreCheckouts({ tell: raise, readRecord: readRecord(record) })).toContain(`${product.slug}/app`);

    expect(sh(repo.localPath, "rev-parse", "HEAD")).toBe(main);
    expect(sh(repo.localPath, "symbolic-ref", "HEAD")).toBe("refs/heads/master");
    expect(sh(repo.localPath, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/master\nrefs/remotes/origin/master");
    expect(sh(repo.localPath, "rev-list", "--count", "@{u}..HEAD")).toBe("1");
    expect(raised.filter((r) => r.startsWith(product.id))).toEqual([]);
  });

  it("never reads the git of record as afk's App where another client's product names its GitHub owner (AFK-7629)", async () => {
    const owner = `globex${n}`;
    const { createClient } = await import("@/lib/store/bound/clients");
    const other = await createProduct(unique("Theirs"), { clientId: (await createClient(unique("Other client"))).id });
    await createProductRepo(other.id, "api", { remoteUrl: `https://github.com/${owner}/api.git` });
    const product = await createProduct(unique("Fenced"));
    await createProductRepo(product.id, "app", { remoteUrl: `https://github.com/${owner}/secrets.git` });
    const repo = (await getProduct(product.id))!.repos.find((r) => r.name === "app")!;
    const bare = bareRepoPath(product.slug, "app");
    rmSync(bare, { recursive: true, force: true });
    const main = bareWithHeldLanding(bare);
    const read: string[] = [];

    const made = await restoreCheckouts({ tell: raise, readRecord: async (r) => (read.push(r.remoteUrl ?? ""), true) });

    expect(made).toContain(`${product.slug}/app`);
    expect(read).not.toContain(`https://github.com/${owner}/secrets.git`);
    expect(sh(repo.localPath, "rev-parse", "HEAD")).toBe(main);
    expect(sh(repo.localPath, "remote", "get-url", "origin")).toBe(`https://github.com/${owner}/secrets.git`);
  });

  it("refuses no-main where the bare repo's HEAD names a branch that doesn't exist", async () => {
    const { product, repo, bare } = await uncheckedOut("Dangling");
    bareWithHeldLanding(bare);
    sh(bare, "symbolic-ref", "HEAD", "refs/heads/trunk");
    await restoreCheckouts({ tell: raise });
    expect(existsSync(repo.localPath)).toBe(false);
    expect(raised.filter((r) => r.startsWith(product.id))).toEqual([`${product.id}:no-main`]);
  });

  it("leaves an unmanaged product's mirror with no checkout (AFK-2651)", async () => {
    const product = await createProduct(unique("Mirrored"), { managed: false });
    await createProductRepo(product.id, "app", { autoPush: false });
    const bare = bareRepoPath(product.slug, "app");
    rmSync(bare, { recursive: true, force: true });
    bareWithHeldLanding(bare);
    expect(await restoreCheckouts({ tell: raise })).not.toContain(`${product.slug}/app`);
    expect((await getProduct(product.id))!.repos.find((r) => r.name === "app")!.cloned).toBe(false);
  });

  it("makes a repo with no remote from its bare repo, with no origin", async () => {
    const { product, repo, bare } = await uncheckedOut("Local", { remote: false });
    const main = bareWithHeldLanding(bare);
    expect(await restoreCheckouts({ tell: raise })).toContain(`${product.slug}/app`);
    expect(sh(repo.localPath, "rev-parse", "HEAD")).toBe(main);
    expect(sh(repo.localPath, "remote")).toBe("");
  });

  it("refuses a bare repo whose main shares no history with the record's, and tells the ops manager once", async () => {
    const { product, repo, record, bare } = await uncheckedOut("Stale");
    const other = path.join(home, `other-${n}`);
    execFileSync("git", ["init", "-q", "-b", "main", other], { cwd: tmpdir(), stdio: "pipe" });
    commitIn(other, "another repo's root");
    bareWithHeldLanding(bare, other);
    makeRecord(record);

    for (let i = 0; i < 3; i++) await restoreCheckouts({ tell: raise, readRecord: readRecord(record) });
    expect(existsSync(repo.localPath)).toBe(false);
    expect(readdirSync(path.dirname(repo.localPath))).toEqual([]);
    expect(raised.filter((r) => r.startsWith(product.id))).toEqual([`${product.id}:unrelated`]);
    expect(await getSetting(checkoutRaisedKey(product.id, "app"))).toBe("unrelated");
  });

  it("tells once where the bare repo has no main, again for a new reason, and clears once a checkout stands", async () => {
    const { product, repo, bare } = await uncheckedOut("Unborn");
    execFileSync("git", ["init", "-q", "--bare", bare], { cwd: tmpdir(), stdio: "pipe" });
    let reply: OpsSettled = { refused: "paused" };
    const told: string[] = [];
    const raiseLive = door((_productId, reason) => told.push(reason), () => reply);
    await restoreCheckouts({ tell: raiseLive });
    reply = { told: "ops" };
    await restoreCheckouts({ tell: raiseLive });
    await restoreCheckouts({ tell: raiseLive });
    // The wake was refused the first time, so it didn't count.
    expect(told).toEqual(["no-main", "no-main"]);
    expect(existsSync(repo.localPath)).toBe(false);

    rmSync(bare, { recursive: true, force: true });
    bareWithHeldLanding(bare);
    await restoreCheckouts({ tell: raiseLive });
    expect(existsSync(path.join(repo.localPath, ".git"))).toBe(true);
    expect(await getSetting(checkoutRaisedKey(product.id, "app"))).toBeNull();
  });

  it("leaves an archived repo alone", async () => {
    const { product, repo, bare } = await uncheckedOut("Retired");
    bareWithHeldLanding(bare);
    await addProductRepo(product.id, "keep");
    await archiveProductRepo(product.id, "app");
    expect(await restoreCheckouts({ tell: raise })).not.toContain(`${product.slug}/app`);
    expect(existsSync(repo.localPath)).toBe(false);
    expect(raised.filter((r) => r.startsWith(product.id))).toEqual([]);
  });
});

/*
 * AFK-2962, rule 2.14: the Overview's two git counts are kept by product,
 * every input their git reads beside them, so a look with nothing moved runs
 * no git, and a commit, a push, a hold switched and a recorded pass each read
 * again, the look serving the last count meanwhile.
 */
describe("the kept workspace counts (AFK-2962)", () => {
  it("read again only when what their git reads moves, and at a person's act", async () => {
    const { keptCommitsSinceArchPass, keptUnpushed, refreshWorkspaceCounts } = await import("@/lib/product-workspace");
    const { keptReads } = await import("@/lib/releases-kept");
    const { recordArchPass } = await import("@/lib/store/bound/products");
    const made = await createProductWithWorkspace(unique("Counted"), { repos: [{ name: "app", url: origin }] });
    await updateProductRepo(made.id, "app", { autoPush: false });
    const fresh = async () => (await getProduct(made.id))!;
    const checkout = (await fresh()).repos[0].localPath;
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: checkout, stdio: "pipe" });
    const unpushedKey = `workspace-unpushed:${made.id}`;
    const archKey = `workspace-arch:${made.id}`;
    // Until the late read lands behind a look that didn't wait for it.
    const settled = async (key: string, reads: number) => {
      for (let i = 0; i < 100 && keptReads(key) < reads; i++) await new Promise((r) => setTimeout(r, 20));
      expect(keptReads(key)).toBe(reads);
    };

    // A cold look waits for git, so the first look has its counts.
    expect(await keptUnpushed(await fresh())).toEqual({ app: 0 });
    expect(await keptCommitsSinceArchPass(await fresh())).toBe(1);
    expect([keptReads(unpushedKey), keptReads(archKey)]).toEqual([1, 1]);

    // Nothing moved: no git.
    expect(await keptUnpushed(await fresh())).toEqual({ app: 0 });
    expect(await keptCommitsSinceArchPass(await fresh())).toBe(1);
    expect([keptReads(unpushedKey), keptReads(archKey)]).toEqual([1, 1]);

    // A commit moves HEAD: a look that won't wait serves the last count, and the next the new one.
    git("commit", "-q", "--allow-empty", "-m", "held");
    expect(await keptUnpushed(await fresh(), 0)).toEqual({ app: 0 });
    await settled(unpushedKey, 2);
    expect(await keptUnpushed(await fresh())).toEqual({ app: 1 });
    expect(await keptCommitsSinceArchPass(await fresh())).toBe(2);
    expect(keptReads(archKey)).toBe(2);

    // Push reads again before it answers.
    git("push", "-q", "origin", "HEAD");
    expect(await refreshWorkspaceCounts(made.id)).toEqual({ app: 0 });
    expect(await keptUnpushed(await fresh())).toEqual({ app: 0 });
    const afterPush = keptReads(unpushedKey);

    // A hold switched off leaves no repo holding, and the act's answer says so.
    await updateProductRepo(made.id, "app", { autoPush: true });
    expect(await refreshWorkspaceCounts(made.id)).toEqual({});
    expect(keptReads(unpushedKey)).toBeGreaterThan(afterPush);
    expect(await keptUnpushed(await fresh())).toEqual({});

    // A recorded pass moves the meter's start.
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: checkout, encoding: "utf8" }).trim();
    await recordArchPass(made.id, { app: head });
    const beforePass = keptReads(archKey);
    expect(await keptCommitsSinceArchPass(await fresh())).toBe(0);
    expect(keptReads(archKey)).toBe(beforePass + 1);
  });
});
