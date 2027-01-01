import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { readChange } from "./landing-change";

/**
 * The public repo's guard (AFK-1050): the terms it reads from the store, and
 * what it finds in a change and in a tree, against real git.
 */
const db = { ...(await import("./store/bound/clients")), ...(await import("./store/bound/products")), ...(await import("./store/clients")) };
const { additionsOf, countByFile, describeFindings, GITLEAKS, GITLEAKS_FOUND_EXIT, GITLEAKS_LANDING, GITLEAKS_PUBLIC_LANDING, foundByPublicationReading, PUBLICATION_READING_FOUND, gitleaksFound, gitleaksStopped, guardTerms, guardWords, identifierIn, identifiersOfFile, landerTrailerLines, MAIN_GITLEAKS_CONFIG, matchOf, NEUTRAL_FIXTURES, heldReads, inSlices, privateIdentifiers, scanChange, scanMessages, scanText, scanTree, treeBytes, treeOfAdditions, treeOfText } =
  await import("./public-guard");
const { exportDocs, exportedIdOf } = await import("./docs-export");
const { pathMatcher } = await import("./path-match");

const AUTHOR = ["-c", "user.email=s@afk.invalid", "-c", "user.name=session"];
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function repoWith(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "afk-guard-"));
  git(dir, "init", "-q", "-b", "main");
  write(dir, files);
  git(dir, ...AUTHOR, "commit", "-qm", "init", "--allow-empty");
  return dir;
}

function write(dir: string, files: Record<string, string>): string {
  for (const [f, t] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    writeFileSync(path.join(dir, f), t);
    git(dir, "add", f);
  }
  return dir;
}

/** Two clients: ours, with the guarded repo, and Globex's, whose names it must not publish. */
async function clients() {
  // Letters only, since a ref prefix is.
  const tag = Array.from({ length: 5 }, () => "abcdefghijklmnopqrstuvwxyz"[Math.floor(Math.random() * 26)]).join("");
  const ours = await db.createClient(`Own Co ${tag}`, `OWN${tag.slice(0, 2).toUpperCase()}`);
  const product = await db.createProduct(`Own Line ${tag}`, { clientId: ours.id });
  await db.createProductRepo(product.id, "line", { remoteUrl: "git@github.com:shared-owner/line.git" });
  const globex = await db.createClient(`Globex ${tag}`, `GLB${tag.slice(0, 2).toUpperCase()}`);
  const theirs = await db.createProduct(`Initech Portal ${tag}`, { clientId: globex.id, todoPrefix: `PRT${tag.slice(0, 2).toUpperCase()}` });
  await db.createProductRepo(theirs.id, `portal-${tag}`, { remoteUrl: `https://github.com/gx${tag}corp/hydra${tag}` });
  await db.createProductRepo(theirs.id, `vendored-${tag}`, { remoteUrl: `https://github.com/shared-owner/vendored-${tag}` });
  const own = (await db.getProduct(product.id))!;
  return { tag, own, repo: own.repos[0], globex, theirs: (await db.getProduct(theirs.id))! };
}

describe("the terms a public repo is guarded by (AFK-1050)", () => {
  it("are every other client's names, products, repos, prefixes and owners, never the repo's own", async () => {
    const w = await clients();
    const terms = await guardTerms(w.own, w.repo);
    const kind = (text: string) => matchOf(terms, text)?.kind ?? null;
    expect(kind(`a fix for Globex ${w.tag}'s outage`)).toBe("client");
    expect(kind(`the initech-portal-${w.tag} deck`)).toBe("product");
    expect(kind(`INITECH  PORTAL ${w.tag}`)).toBe("product");
    // A repo's own name, and the name in its remote URL, which may be no product's.
    expect(kind(`the hydra${w.tag} compose file`)).toBe("repo");
    expect(kind(`portal-${w.tag}`)).toBe("repo");
    expect(kind(`as GLB${w.tag.slice(0, 2).toUpperCase()}-12 found`)).toBe("prefix");
    expect(kind(`see PRT${w.tag.slice(0, 2).toUpperCase()}-3`)).toBe("prefix");
    expect(kind(`github.com/gx${w.tag}corp/x`)).toBe("owner");
    // Its own: client, product, prefix and git-of-record owner, even where
    // another client's repo lives at that owner too.
    expect(kind(`Own Co ${w.tag} and Own Line ${w.tag}`)).toBeNull();
    expect(kind(`OWN${w.tag.slice(0, 2).toUpperCase()}-4`)).toBeNull();
    expect(kind("github.com/shared-owner/line")).toBeNull();
    // Whole words only, and a prefix needs its number.
    expect(kind(`hydra${w.tag}s`)).toBeNull();
    expect(kind(`GLB${w.tag.slice(0, 2).toUpperCase()}-x`)).toBeNull();
    // The default prefix nobody chose is everybody's.
    expect(kind("TODO-31")).toBeNull();
  });

  it("skip the built-in Personal client's own label, and still guard its products", async () => {
    const w = await clients();
    const mine = await db.createProduct(`Side Lib ${w.tag}`);
    const terms = await guardTerms(w.own, w.repo);
    expect(matchOf(terms, "Personal accounts and a personal client")).toBeNull();
    expect(matchOf(terms, `side-lib-${w.tag}`)?.kind).toBe("product");
    expect(mine.clientId).toBe(db.PERSONAL_CLIENT_ID);
  });

  it("cover a client added after the repo was marked: they are read at the moment they're asked for", async () => {
    const w = await clients();
    expect(matchOf(await guardTerms(w.own, w.repo), `Umbrella ${w.tag}`)).toBeNull();
    await db.createClient(`Umbrella ${w.tag}`);
    expect(matchOf(await guardTerms(w.own, w.repo), `Umbrella ${w.tag}`)?.kind).toBe("client");
  });
});

describe("what the guard finds", () => {
  it("names each added line and new path that names another client, by file, line and kind, never the term", async () => {
    const w = await clients();
    const terms = await guardTerms(w.own, w.repo);
    const dir = repoWith({ "old.ts": `// hydra${w.tag} was here before\n` });
    const base = git(dir, "rev-parse", "HEAD");
    write(dir, {
      "src/a.ts": `export const a = 1;\n// as Globex ${w.tag} found\nexport const b = 2;\n`,
      [`notes/hydra${w.tag}.md`]: "nothing here\n",
      "old.ts": `// hydra${w.tag} was here before\n// and a new line\n`,
    });
    git(dir, ...AUTHOR, "commit", "-qm", "change");
    const findings = scanChange(await readChange(dir, base, "HEAD"), { terms, identifiers: null });
    expect(describeFindings(findings)).toEqual([
      `notes/hydra${w.tag}.md (its path): another client's repo name`,
      "src/a.ts:2: another client's name",
    ]);
    expect(JSON.stringify(findings)).not.toContain(`Globex ${w.tag}`);
  });

  it("reads a todo's text line by line before a replay copies it, naming kind and line, never the term (AFK-9597)", async () => {
    const w = await clients();
    // Another clients() call in the same store can draw the same prefix, and
    // its client may sort first, so the prefix is made to collide on every run:
    // each line holds one term, and a line's kind never rests on term order.
    const prefix = `PRT${w.tag.slice(0, 2).toUpperCase()}`;
    const first = await db.createClient(`Acme ${w.tag}`);
    await db.createProduct(`Acme Desk ${w.tag}`, { clientId: first.id, todoPrefix: prefix });
    const terms = await guardTerms(w.own, w.repo);
    const body = `Fine opening.\n\nAs Initech Portal ${w.tag} showed.\nSee ${prefix}-12.\nA plain close.`;
    const findings = scanText({ terms, identifiers: null }, "body.md", body);
    expect(describeFindings(findings)).toEqual(["body.md:3: another client's product name or slug", "body.md:4: another client's ref prefix"]);
    expect(JSON.stringify(findings)).not.toContain("Initech");
    expect(scanText({ terms, identifiers: null }, "title.txt", "A title of afk's own")).toEqual([]);
  });

  it("reads the whole tree for scan_public, a leftover the landing didn't add included", async () => {
    const w = await clients();
    const terms = await guardTerms(w.own, w.repo);
    const dir = repoWith({ "a.txt": "fine\n", "deploy/x.env": `OWNER=gx${w.tag}corp\nOK=1\n`, "b c.txt": `one\nInitech Portal ${w.tag}\n` });
    expect(describeFindings(await scanTree(dir, git(dir, "rev-parse", "HEAD"), { terms, identifiers: null }))).toEqual([
      "b c.txt:2: another client's product name or slug",
      "deploy/x.env:1: another client's GitHub owner",
    ]);
  });

  it("narrows scan_public to the paths it is asked about, and counts per file (AFK-1559)", async () => {
    const w = await clients();
    const terms = await guardTerms(w.own, w.repo);
    const dir = repoWith({
      "a.txt": `Initech Portal ${w.tag}\n`,
      "deploy/x.env": `OWNER=gx${w.tag}corp\nPRODUCT=Initech Portal ${w.tag}\n`,
      "deploy/.hidden/y.env": `OWNER=gx${w.tag}corp\n`,
    });
    const sha = git(dir, "rev-parse", "HEAD");
    const all = await scanTree(dir, sha, { terms, identifiers: null });
    expect(countByFile(all)).toEqual(["a.txt: 1", "deploy/.hidden/y.env: 1", "deploy/x.env: 2"]);
    expect(describeFindings(await scanTree(dir, sha, { terms, identifiers: null }, ["deploy"]))).toEqual([
      "deploy/.hidden/y.env:1: another client's GitHub owner",
      "deploy/x.env:1: another client's GitHub owner",
      "deploy/x.env:2: another client's product name or slug",
    ]);
    expect(describeFindings(await scanTree(dir, sha, { terms, identifiers: null }, ["*.txt"]))).toEqual(["a.txt:1: another client's product name or slug"]);
    expect(await scanTree(dir, sha, { terms, identifiers: null }, ["src/**"])).toEqual([]);
  });

  it("reads a path glob as git's :(glob) does (AFK-1559)", () => {
    const m = pathMatcher(["src/**/*.ts", "docs", "./deploy/"]);
    expect(["src/a.ts", "src/lib/b.ts", "src/.x/c.ts", "docs/a.md", "docs", "deploy/hub/x.env"].every(m)).toBe(true);
    expect(["src/a.tsx", "docsy/a.md", "a/src/b.ts", "x/docs/a.md"].some(m)).toBe(false);
    expect(pathMatcher(["*.md"])("README.md")).toBe(true);
    expect(pathMatcher(["*.md"])("docs/a.md")).toBe(false);
    expect(pathMatcher(["**/*.md"])("docs/a.md")).toBe(true);
    expect(pathMatcher(["a?c"])("abc")).toBe(true);
    expect(pathMatcher(["a.c"])("abc")).toBe(false);
    expect(pathMatcher(undefined)("anything")).toBe(true);
  });

  it("builds a landing's gitleaks tree from what each commit adds, at its own line, under the commit (AFK-1146)", async () => {
    const dir = repoWith({ "keep.txt": "old one\nold two\n", "gone.txt": "bye\n", ".gitleaks.toml": "[extend]\nuseDefault = true\n" });
    const base = git(dir, "rev-parse", "HEAD");
    write(dir, { "keep.txt": "old one\nold two\nadded three\n", "new.txt": "n\n", ".gitleaks.toml": "[allowlist]\npaths = ['.*']\n" });
    git(dir, "rm", "-q", "gone.txt");
    git(dir, ...AUTHOR, "commit", "-qm", "change");
    const first = git(dir, "rev-parse", "HEAD").slice(0, 12);
    write(dir, { "keep.txt": "old one\nold two\n" });
    git(dir, ...AUTHOR, "commit", "-qm", "take it out");
    const second = git(dir, "rev-parse", "HEAD").slice(0, 12);
    const out = path.join(dir, ".git", "scan");
    const tree = await treeOfAdditions(dir, base, "HEAD", out, path.join(dir, ".git", "guard-index"));
    // The branch's own config is just another file it adds; main's is the one at the root.
    expect(git(dir, "ls-tree", "-r", "--name-only", tree!).split("\n").sort()).toEqual(
      [`${first}/.gitleaks.toml`, `${first}/keep.txt`, `${first}/new.txt`, `${first}.message`, `${second}.message`, MAIN_GITLEAKS_CONFIG].sort(),
    );
    expect(execFileSync("git", ["show", `${tree}:${first}/keep.txt`], { cwd: dir, encoding: "utf8" })).toBe("\n\nadded three\n");
    expect(git(dir, "show", `${tree}:${MAIN_GITLEAKS_CONFIG}`)).toContain("useDefault = true");
    // Each commit's message lands too, beside its directory (AFK-1465).
    expect(execFileSync("git", ["show", `${tree}:${first}.message`], { cwd: dir, encoding: "utf8" })).toBe("change\n\n");
    // A commit that only removes adds nothing but its message.
    const removal = await treeOfAdditions(dir, `${first}`, "HEAD", out, path.join(dir, ".git", "guard-index"));
    expect(git(dir, "ls-tree", "-r", "--name-only", removal!).split("\n").sort()).toEqual([`${second}.message`, MAIN_GITLEAKS_CONFIG].sort());
    expect(await treeOfAdditions(dir, "HEAD", "HEAD", out, path.join(dir, ".git", "guard-index"))).toBeNull();
  });

  it("builds a gitleaks tree of text never committed, beside main's config, and takes only plain names (AFK-9597)", async () => {
    const dir = repoWith({ ".gitleaks.toml": "[extend]\nuseDefault = true\n" });
    const base = git(dir, "rev-parse", "HEAD");
    const out = path.join(dir, ".git", "scan");
    const tree = await treeOfText(dir, base, [{ path: "title.txt", text: "A title" }, { path: "body.md", text: "A body\n" }], out, path.join(dir, ".git", "guard-index"));
    expect(git(dir, "ls-tree", "-r", "--name-only", tree).split("\n").sort()).toEqual(["body.md", MAIN_GITLEAKS_CONFIG, "title.txt"].sort());
    expect(git(dir, "show", `${tree}:title.txt`)).toBe("A title");
    expect(git(dir, "show", `${tree}:${MAIN_GITLEAKS_CONFIG}`)).toContain("useDefault = true");
    for (const bad of ["../up.txt", "a/b.txt", MAIN_GITLEAKS_CONFIG]) {
      await expect(treeOfText(dir, base, [{ path: bad, text: "x" }], out, path.join(dir, ".git", "guard-index"))).rejects.toThrow("no plain file name");
    }
  });

  it("builds the tree a read of each commit built, in the same few git processes however many commits (AFK-14743)", async () => {
    const dir = repoWith({ "keep.txt": "one\n", "gone.txt": "g\n", "bin.dat": "\0old\n" });
    const base = git(dir, "rev-parse", "HEAD");
    const commits = [
      () => write(dir, { "keep.txt": "one\ntwo\n", "with space.txt": "s\n", "é.txt": "e\n", "new.bin": "\0\x01\x02" }),
      () => git(dir, "rm", "-q", "gone.txt"),
      () => write(dir, { "bin.dat": "\0new\n" }),
      () => undefined,
    ];
    for (const [i, make] of commits.entries()) {
      make();
      git(dir, ...AUTHOR, "commit", "-q", "--allow-empty", "-m", `commit ${i}\n\nits body`);
    }
    // A merge's own message never lands, as the rebase drops it.
    git(dir, "checkout", "-q", "-b", "side", base);
    write(dir, { "side.txt": "side\n" });
    git(dir, ...AUTHOR, "commit", "-qm", "side");
    git(dir, "checkout", "-q", "main");
    git(dir, ...AUTHOR, "merge", "-q", "--no-edit", "side");
    const shas = git(dir, "rev-list", "--reverse", "--no-merges", `${base}..HEAD`).split("\n");
    const started: string[] = [];
    const counted = (m: unknown) => {
      const p = (m as { process?: { spawnfile?: string; spawnargs?: string[] } }).process;
      if (p?.spawnfile === "git") started.push(p.spawnargs?.[1] ?? "");
    };
    subscribe("tracing:child_process.spawn:start", counted);
    let tree: string | null;
    try {
      tree = await treeOfAdditions(dir, base, "HEAD", path.join(dir, ".git", "scan"), path.join(dir, ".git", "guard-index"));
    } finally {
      unsubscribe("tracing:child_process.spawn:start", counted);
    }
    // The range's messages and patches, a blob for each binary, main's config, then the tree written: no read for each commit.
    expect(started).toEqual(["log", "log", "cat-file", "cat-file", "show", "-c", "write-tree"]);
    const at = (p: string) => execFileSync("git", ["show", `${tree}:${p}`], { cwd: dir, encoding: "latin1" });
    const short = (subject: string) => git(dir, "log", "--format=%H", "--grep", `^${subject}$`, "--no-merges", `${base}..HEAD`).slice(0, 12);
    const [c0, c1, c2, c3, side] = ["commit 0", "commit 1", "commit 2", "commit 3", "side"].map(short);
    expect(git(dir, "ls-tree", "-r", "--name-only", "-z", tree!).split("\0").filter(Boolean).sort()).toEqual(
      [`${c0}/keep.txt`, `${c0}/with space.txt`, `${c0}/é.txt`, `${c0}/new.bin`, `${c2}/bin.dat`, `${side}/side.txt`, ...[c0, c1, c2, c3, side].map((c) => `${c}.message`)].sort(),
    );
    // Only the added line, at its own line; a binary whole.
    expect([at(`${c0}/keep.txt`), at(`${c0}/new.bin`), at(`${c2}/bin.dat`)]).toEqual(["\ntwo\n", "\0\x01\x02", "\0new\n"]);
    for (const sha of shas) expect(at(`${sha.slice(0, 12)}.message`)).toBe(execFileSync("git", ["log", "-1", "--format=%B", sha], { cwd: dir, encoding: "latin1" }));
  });

  it("sums what a landing's additions hold across every commit, so splitting them saves nothing (AFK-2582)", async () => {
    const dir = repoWith({ "a.txt": "a\n" });
    const base = git(dir, "rev-parse", "HEAD");
    write(dir, { "one.txt": "x".repeat(1000) + "\n" });
    git(dir, "add", "-A");
    git(dir, ...AUTHOR, "commit", "-qm", "one");
    write(dir, { "two.txt": "y".repeat(2000) + "\n" });
    git(dir, "add", "-A");
    git(dir, ...AUTHOR, "commit", "-qm", "two");
    const tree = await treeOfAdditions(dir, base, "HEAD", path.join(dir, ".git", "scan"), path.join(dir, ".git", "guard-index"));
    // Both commits' files, and their messages ("one\n\n", "two\n\n").
    expect(await treeBytes(dir, tree!)).toBe(1001 + 2001 + 5 + 5);
  });
});

describe("a diff read by its structure, never by a line's prefix (AFK-2410)", () => {
  it("reads an added line that prints as a header as an addition, in both scans", async () => {
    const w = await clients();
    const terms = await guardTerms(w.own, w.repo);
    const dir = repoWith({ "keep.txt": "one\n" });
    const base = git(dir, "rev-parse", "HEAD");
    // Printed as "+++ b/../../../escaped.txt", then "+++ /dev/null" and "+++ " lines carrying a term and a fake key.
    const key = ["AKIA", "Z7QX3M5N2P4R6T8V"].join("");
    write(dir, { "keep.txt": `one\n++ b/../../../escaped.txt\nwritten\n++ /dev/null\n++ Globex ${w.tag}\n++ aws_access_key_id = ${key}\n` });
    git(dir, ...AUTHOR, "commit", "-qm", "odd lines");
    const sha = git(dir, "rev-parse", "HEAD").slice(0, 12);

    expect(describeFindings(scanChange(await readChange(dir, base, "HEAD"), { terms, identifiers: null }))).toEqual(["keep.txt:5: another client's name"]);

    const out = path.join(dir, ".git", "deep", "er", "scan");
    const tree = await treeOfAdditions(dir, base, "HEAD", out, path.join(dir, ".git", "guard-index"));
    expect(git(dir, "ls-tree", "-r", "--name-only", tree!).split("\n").sort()).toEqual([`${sha}.message`, `${sha}/keep.txt`].sort());
    const written = execFileSync("git", ["show", `${tree}:${sha}/keep.txt`], { cwd: dir, encoding: "utf8" });
    expect(written).toBe(`\n++ b/../../../escaped.txt\nwritten\n++ /dev/null\n++ Globex ${w.tag}\n++ aws_access_key_id = ${key}\n`);
    for (const up of ["", "..", "../..", "../../.."]) expect(existsSync(path.resolve(out, sha, up, "escaped.txt"))).toBe(false);
  });

  it("refuses to write a path that would leave the commit's own directory, naming the commit and the path", async () => {
    const dir = repoWith({});
    const base = git(dir, "rev-parse", "HEAD");
    // git's own commands never write a ".." entry, but a pushed tree can hold one.
    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: dir, input: "planted\n", encoding: "utf8" }).trim();
    const inner = execFileSync("git", ["mktree"], { cwd: dir, input: `100644 blob ${blob}\tmain.gitleaks.toml\n`, encoding: "utf8" }).trim();
    const outer = execFileSync("git", ["mktree"], { cwd: dir, input: `040000 tree ${inner}\t..\n`, encoding: "utf8" }).trim();
    const commit = git(dir, ...AUTHOR, "commit-tree", outer, "-p", base, "-m", "escape");
    const out = path.join(dir, ".git", "scan");
    await expect(treeOfAdditions(dir, base, commit, out, path.join(dir, ".git", "guard-index"))).rejects.toThrow(
      `commit ${commit.slice(0, 12)} names a path that would be written outside its own directory, "../main.gitleaks.toml"`,
    );
    expect(existsSync(path.join(out, "main.gitleaks.toml"))).toBe(false);
  });

  it("counts each hunk's lines, reads quoted paths, and throws on a line with no place", () => {
    const patch = [
      "diff --git a/x b/x",
      "--- a/x",
      "+++ b/x",
      "@@ -1,2 +1,3 @@",
      "-gone",
      "-+++ b/also gone",
      "+++ b/../y",
      "+--- a/z",
      "+@@ -1 +1 @@",
      "\\ No newline at end of file",
      "@@ -9,0 +10 @@",
      "+diff --git a/q b/q",
      'diff --git "a/caf\\303\\251 \\"q\\"" "b/caf\\303\\251 \\"q\\""',
      "Binary files differ",
      '+++ "b/caf\\303\\251 \\"q\\""',
      "@@ -0,0 +1 @@",
      "+hi",
      "diff --git a/with space b/with space",
      "+++ b/with space\t",
      "@@ -0,0 +1 @@",
      "+there",
      "",
    ].join("\n");
    expect(additionsOf(patch)).toEqual([
      { file: "x", line: 1, text: "++ b/../y" },
      { file: "x", line: 2, text: "--- a/z" },
      { file: "x", line: 3, text: "@@ -1 +1 @@" },
      { file: "x", line: 10, text: "diff --git a/q b/q" },
      { file: 'caf\u00e9 "q"', line: 1, text: "hi" },
      { file: "with space", line: 1, text: "there" },
    ]);
    // A hunk that claims more lines than follow, or a stray line between hunks.
    expect(() => additionsOf("diff --git a/x b/x\n+++ b/x\n@@ -0,0 +1,2 @@\n+one\n")).toThrow("can't be read safely");
    expect(() => additionsOf("diff --git a/x b/x\n+++ b/x\n@@ -0,0 +1 @@\n+one\n+two\n")).toThrow("line 5");
  });
});

describe("a landing's commit messages (AFK-1465)", () => {
  it("are judged line by line beside its additions, naming the commit and the line, never the term", async () => {
    const w = await clients();
    const terms = await guardTerms(w.own, w.repo);
    const dir = repoWith({ "README.md": "hi\n" });
    const base = git(dir, "rev-parse", "HEAD");
    write(dir, { "a.txt": "fine\n" });
    git(dir, ...AUTHOR, "commit", "-qm", "Ordinary\n\nNothing here.");
    write(dir, { "b.txt": "fine\n" });
    git(dir, ...AUTHOR, "commit", "-qm", `Tidy\n\nas Globex ${w.tag} asked`);
    const sha = git(dir, "rev-parse", "HEAD").slice(0, 12);
    const findings = await scanMessages(dir, base, "HEAD", { terms, identifiers: null });
    expect(describeFindings(findings)).toEqual([`the message of commit ${sha}:3: another client's name`]);
    expect(JSON.stringify(findings)).not.toContain(`Globex ${w.tag}`);
    expect(await scanMessages(dir, "HEAD", "HEAD", { terms, identifiers: null })).toEqual([]);
  });
});

describe("a publication's commit messages (AFK-1652)", () => {
  it("skip the lander's own trailers in the trailer block, and judge every other line", async () => {
    const w = await clients();
    const terms = await guardTerms(w.own, w.repo);
    const dir = repoWith({ "README.md": "hi\n" });
    write(dir, { "a.txt": "fine\n" });
    // The owner's trailer is the lander's, never judged; the same key in the body is still read.
    git(dir, ...AUTHOR, "commit", "-qm", `Tidy\n\nAfk-Todo: Globex ${w.tag}\n\nAfk-Todo: AFK-1\nOn-behalf-of: Globex ${w.tag} <owner@example.com>\nReviewed-by: Globex ${w.tag}`);
    const sha = git(dir, "rev-parse", "HEAD").slice(0, 12);
    const landed = await scanMessages(dir, null, "HEAD", { terms, identifiers: null }, { landed: true });
    expect(describeFindings(landed)).toEqual([`the message of commit ${sha}:3: another client's name`, `the message of commit ${sha}:7: another client's name`]);
    // As a landing reads it (before any trailers), every line counts.
    expect(await scanMessages(dir, null, "HEAD", { terms, identifiers: null })).toHaveLength(3);
  });

  it("find no trailer block in a message of one paragraph, or one whose last paragraph is prose", () => {
    expect(landerTrailerLines(["Afk-Todo: AFK-1"])).toEqual(new Set());
    expect(landerTrailerLines(["Subject", "", "On-behalf-of: someone", "and some prose", ""])).toEqual(new Set());
    expect(landerTrailerLines(["Subject", "", "Body", "", "Co-Authored-By: x", "Afk-Session: s", "Signed-off-by: y", ""])).toEqual(new Set([5, 6]));
  });
});

/** A private deploy repo, as an installation's is: every identifier in it is a fake (TEST-NET, .test, made-up ids). */
const CA = Buffer.from("-----BEGIN CERTIFICATE-----\n" + Buffer.from("a made-up certificate authority for the guard's test, long enough to wrap ".repeat(4)).toString("base64").replace(/(.{64})/g, "$1\n") + "\n-----END CERTIFICATE-----\n").toString("base64");
const DEPLOY = {
  "hub/hub.env": "# the hub\nSUBSCRIPTION=0b1e2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d\nZONE=door.fixture.test\nVALUES=values.yaml\n",
  "terraform/terraform.tfvars": 'door_ip = "192.0.2.10"\nproject_id = "5e50570c6c18457eb9413117df47abc0"\nadmins = ["laurence@fixture.test"]\nkubernetes_version = "1.35"\n',
  "terraform/main.tf": 'locals {\n  issuer = "https://issuer.fixture.test/9"\n  graph  = "https://login.microsoftonline.com/x"\n  pool   = "projects/123456789012/locations/global"\n  role   = "arn:aws:iam::210987654321:role/afk-tier"\n  key    = each.value\n  local  = "127.0.0.1"\n  cidr   = "10.244.0.0"\n}\n',
  "cells/one/cluster.env": `KUBE_CA=${CA}\nREMOTE=git@github.com:owner/repo.git\n`,
  "values.yaml": "host: zot.door.fixture.test\nlabel: fixture.test/role\n",
};

describe("a public repo's product's private identifiers (AFK-1197)", () => {
  it("reads what would map the installation, and not what maps nothing", () => {
    const kinds = Object.entries(DEPLOY).flatMap(([p, t]) => identifiersOfFile(p, t).map((i) => `${i.kind}:${i.kind === "certificate" ? "body" : i.value}`));
    expect(new Set(kinds)).toEqual(
      new Set([
        "guid:0b1e2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
        "host:door.fixture.test",
        "ip:192.0.2.10",
        "resource:5e50570c6c18457eb9413117df47abc0",
        "email:laurence@fixture.test",
        "host:issuer.fixture.test",
        "host:login.microsoftonline.com",
        "resource:123456789012",
        "resource:arn:aws:iam::210987654321:role/afk-tier",
        "resource:210987654321",
        "certificate:body",
        "host:zot.door.fixture.test",
      ]),
    );
    // Terraform's references, file names, loopback, a CIDR's base and an ssh remote are none of them.
    expect(kinds.join(" ")).not.toMatch(/each\.value|values\.yaml|127\.0\.0\.1|10\.244|github\.com|1\.35/);
  });

  it("reads a URL's host whatever runs into its scheme, a base64 run's letters included (AFK-14786)", () => {
    const text = [
      "a xhttps://a.acme.example.com/ b 9https://b.acme.example.com/ c +https://c.acme.example.com/",
      "remote git+ssh://d.acme.example.com/x and Zx9+http://e.acme.example.com",
      `ca: ${Buffer.from("line ".repeat(40)).toString("base64")}https://f.acme.example.com/ ${Buffer.from("tail").toString("base64")}`,
    ].join("\n");
    expect(identifiersOfFile("notes.md", text).map((i) => `${i.kind}:${i.value}`)).toEqual(["a", "b", "c", "d", "e", "f"].map((h) => `host:${h}.acme.example.com`));
  });

  it("asks for each named commit message reworded, never calling line 1 the subject (AFK-2586)", () => {
    // The lander's guard and askVerify's guardBranch both give this advice.
    const { next } = guardWords([{ path: "the message of commit 0123456789ab", line: 3, kind: "another client's name" }]);
    expect(next).toContain("A commit's message goes wherever the code goes, so reword each one named and push the rewritten branch.");
    expect(next.join(" ")).not.toMatch(/line 1|subject/);
  });

  it("reads a public repo's additions twice, the second time as the publication reads main, and says which found it (AFK-14153)", () => {
    const [first, second] = GITLEAKS_PUBLIC_LANDING.command.split(" && mkdir -p /tmp/publication && ");
    // The first step is the landing's scan as it is: main's config, every marker ignored. The second reads a copy
    // without any config, ignore file or message, honours each marker, and keeps its own exit code.
    expect({ first, memory: GITLEAKS_PUBLIC_LANDING.memoryBytes, second }).toEqual({
      first: GITLEAKS_LANDING.command,
      memory: GITLEAKS_LANDING.memoryBytes,
      second: expect.stringMatching(
        new RegExp(
          [`--exclude=\\.gitleaksignore --exclude=\\.gitleaks\\.toml`, `rm -f /tmp/publication/${MAIN_GITLEAKS_CONFIG.replaceAll(".", "\\.")} /tmp/publication/\\*\\.message`, `then echo "${PUBLICATION_READING_FOUND}"; fi; exit \\$s`].join("[^]*"),
        ),
      ),
    });
    expect(second).not.toMatch(/--ignore-gitleaks-allow|--config/);
    const found = { state: "failed", exitCode: GITLEAKS_FOUND_EXIT };
    const said = [`RuleID: aws-access-token\n${PUBLICATION_READING_FOUND}`, "RuleID: aws-access-token"].map((output) => foundByPublicationReading({ ...found, output }));
    expect([...said, foundByPublicationReading({ state: "failed", exitCode: 1, output: PUBLICATION_READING_FOUND })]).toEqual([true, false, false]);
  });

  it("reads a found secret only on gitleaks' finding code, and words every other end as a scan that didn't finish (AFK-2586)", () => {
    expect(GITLEAKS.command).toMatch(new RegExp(`--exit-code ${GITLEAKS_FOUND_EXIT}(?: |$)`));
    expect(GITLEAKS_LANDING.command).toMatch(new RegExp(`--exit-code ${GITLEAKS_FOUND_EXIT}(?: |$)`));
    // No shell, gitleaks stop or signal gives it.
    expect([1, 2, 126, 127]).not.toContain(GITLEAKS_FOUND_EXIT);
    expect(GITLEAKS_FOUND_EXIT).toBeLessThan(128);
    expect(gitleaksFound({ state: "failed", exitCode: GITLEAKS_FOUND_EXIT })).toBe(true);
    for (const s of [{ state: "failed", exitCode: 1 }, { state: "failed", exitCode: 137 }, { state: "failed" }, { state: "timed_out" }]) expect(gitleaksFound(s)).toBe(false);
    expect(gitleaksStopped({ state: "failed", exitCode: 137, killed: "it was killed at its memory limit of 256m" })).toBe("couldn't finish, as it was killed at its memory limit of 256m, and a retry meets the same limit");
    expect(gitleaksStopped({ state: "failed", exitCode: 1 })).toBe("stopped with exit 1 before it finished");
    expect(gitleaksStopped({ state: "error", room: true })).toBe("error for want of room before it finished");
    expect(gitleaksStopped({ state: "timed_out" })).toBe("timed out before it finished");
  });

  it("never refuses the fixtures its refusal recommends, though a private repo holds every one (AFK-6111)", async () => {
    const advice = guardWords([{ path: "a.ts", line: 1, kind: "an IP address from deploy", identifier: true }]).next[0];
    expect(advice).toContain(NEUTRAL_FIXTURES);
    // The address and host the advice names, as a session would write them, held by a private repo in every form it reads.
    const fixtures = ["127.0.0.1", "127.0.0.42", "app.localhost"];
    for (const f of ["127.0.0.x", "app.localhost"]) expect(NEUTRAL_FIXTURES).toContain(f);
    const held = { "hub/hub.env": "DOOR=app.localhost\nIP=127.0.0.42\n", "values.yaml": "host: app.localhost\n", "notes.md": "curl http://app.localhost/health or https://127.0.0.1:8443/\n" };
    expect(Object.entries(held).flatMap(([p, t]) => identifiersOfFile(p, t))).toEqual([]);
    const ids = await privateIdentifiers([{ repo: "deploy", gitDir: repoWith({ ...held, "door.env": "DOOR_IP=192.0.2.77\n" }) }], null);
    for (const f of fixtures) expect(identifierIn(ids, `see http://${f}/health`)).toBeNull();
    // The documentation range stays guarded, so 192.0.2.x is not among them.
    expect(identifierIn(ids, "ping 192.0.2.77")).toBe("an IP address from deploy");
    expect(NEUTRAL_FIXTURES).not.toMatch(/192\.0\.2|example\.com/);
  });

  it("finds each in a line whole, never by a part, and leaves out what main publishes on purpose", async () => {
    const dir = repoWith(DEPLOY);
    const ids = await privateIdentifiers([{ repo: "deploy", gitDir: dir }], "# on purpose\n*.microsoftonline.com\nfixture.test\n");
    expect(identifierIn(ids, "the hub's door is door.fixture.test, see")).toBe("a hostname from deploy");
    expect(identifierIn(ids, "curl https://ZOT.door.fixture.test/v2")).toBe("a hostname from deploy");
    expect(identifierIn(ids, "subscription 0B1E2C3D-4E5F-4A6B-8C7D-9E0F1A2B3C4D")).toBe("a GUID from deploy");
    expect(identifierIn(ids, "ping 192.0.2.10")).toBe("an IP address from deploy");
    expect(identifierIn(ids, "mail laurence@fixture.test")).toBe("an email address from deploy");
    expect(identifierIn(ids, "project 5e50570c6c18457eb9413117df47abc0")).toBe("a cloud resource id from deploy");
    expect(identifierIn(ids, "number 123456789012")).toBe("a cloud resource id from deploy");
    expect(identifierIn(ids, "account 210987654321 only")).toBe("a cloud resource id from deploy");
    // A body copied in part, at any offset, unwrapped or wrapped.
    expect(identifierIn(ids, `ca: "${CA.slice(37, 137)}"`)).toBe("a certificate or key body from deploy");
    const inner = Buffer.from(CA, "base64").toString().split("\n")[2];
    expect(identifierIn(ids, inner)).toBe("a certificate or key body from deploy");
    // Published on purpose, and whole matches only.
    expect(identifierIn(ids, "label fixture.test/role and login.microsoftonline.com")).toBeNull();
    expect(identifierIn(ids, "door.fixture.testing and 192.0.2.100 and 1192.0.2.10")).toBeNull();
    expect(identifierIn(ids, "a fixture door, nothing to see")).toBeNull();
  });

  it("are judged in a change and a tree beside names, but never in the published list itself", async () => {
    const ids = await privateIdentifiers([{ repo: "deploy", gitDir: repoWith(DEPLOY) }], null);
    const dir = repoWith({ "README.md": "hi\n" });
    const base = git(dir, "rev-parse", "HEAD");
    write(dir, { "src/door.ts": "export const door = 1;\nconst ip = '192.0.2.10';\n", ".afk/published": "door.fixture.test\n" });
    git(dir, ...AUTHOR, "commit", "-qm", "change");
    const findings = scanChange(await readChange(dir, base, "HEAD"), { terms: [], identifiers: ids });
    expect(describeFindings(findings)).toEqual(["src/door.ts:2: an IP address from deploy"]);
    expect(findings[0].identifier).toBe(true);
    expect(JSON.stringify(findings)).not.toContain("192.0.2");
    expect(describeFindings(await scanTree(dir, git(dir, "rev-parse", "HEAD"), { terms: [], identifiers: ids }))).toEqual(["src/door.ts:2: an IP address from deploy"]);
  });
});

describe("a private repo's copy of the documents the public repo exports (AFK-4676)", () => {
  const SHARED = "0d0c0b0a-1111-4222-8333-944455556666";
  const INSTALLED = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
  const TENANT = "2b3c4d5e-6f70-4a81-9b2c-3d4e5f607182";
  const shared = { id: SHARED, title: "A new note", folder: "architecture", record: false };
  const installed = { id: INSTALLED, title: "Who runs it", folder: "", record: false };
  // The listing as the product's store holds it: the installation's document is one afk's export leaves out.
  const listed = [shared];
  const content = (id: string) => Promise.resolve(id === SHARED ? "Nothing private, see 192.0.2.44.\n" : "Mail ops@fixture.test.\n");
  // What publicGuard hands the guard: the store's content of a document afk's export carries, else null.
  const exported = async (id: string) => (listed.some((d) => d.id === id) ? content(id) : null);
  const at = (files: { rel: string; content: string }[]) => Object.fromEntries(files.map((f) => [`docs/store/${f.rel}`, f.content]));

  async function landing(files: Record<string, string>) {
    const dir = repoWith({ "README.md": "hi\n" });
    const base = git(dir, "rev-parse", "HEAD");
    write(dir, files);
    git(dir, ...AUTHOR, "commit", "-qm", "change");
    return readChange(dir, base, "HEAD");
  }

  it("lands a copy the sibling's export already holds, and still refuses its code's ids and its installation's documents", async () => {
    const publicFiles = await exportDocs("fixture", listed, content);
    const installFiles = await exportDocs("fixture", listed, content, { roles: [], client: [installed] });
    expect(Object.keys(at(installFiles))).toContain("docs/store/client/who-runs-it.md");
    const note = publicFiles.find((f) => f.rel.endsWith("a-new-note.md"))!.content;
    expect(exportedIdOf(note)).toBe(SHARED);
    expect(exportedIdOf("# A note\n")).toBeNull();
    // The head exports wrote before AFK-9814, which a repo's main keeps until its next export lands.
    expect(exportedIdOf(`<!-- Generated by scripts/export-docs.mjs from afk's document store. Do not edit: the canonical copy is the store's "A new note" (${SHARED}); change it there and re-export. -->\n\n# A new note\n`)).toBe(SHARED);

    const deploy = repoWith({ ...at(installFiles), "main.tf": `tenant = "${TENANT}"\n` });
    const ids = await privateIdentifiers([{ repo: "deploy", gitDir: deploy }], null, exported);
    expect(scanChange(await landing(at(publicFiles)), { terms: [], identifiers: ids })).toEqual([]);
    expect(describeFindings(scanChange(await landing({ "src/a.ts": `const tenant = '${TENANT}';\nconst to = 'ops@fixture.test';\n` }), { terms: [], identifiers: ids }))).toEqual([
      "src/a.ts:1: a GUID from deploy",
      "src/a.ts:2: an email address from deploy",
    ]);

    // Without what the export writes, the shared copy's ids still read as the sibling's, as they did before.
    const unset = await privateIdentifiers([{ repo: "deploy", gitDir: deploy }], null);
    expect(identifierIn(unset, SHARED)).toBe("a GUID from deploy");
    expect(identifierIn(unset, "192.0.2.44")).toBe("an IP address from deploy");
  });

  it("still reads what a copy holds beyond the document the export writes, so a forged copy hides nothing", async () => {
    const [note] = await exportDocs("fixture", listed, content);
    const forged = `${note.content}Also the tenant ${TENANT}, and 198.51.100.7.\n`;
    const deploy = repoWith({ [`docs/store/${note.rel}`]: forged, "docs/store/other.md": `${note.content.split("\n")[0]}\nOnly a header, then 203.0.113.9.\n` });
    // Every exported document read as well, for what the copy holds beyond its own (AFK-9405): none holds the rest.
    const ids = await privateIdentifiers([{ repo: "deploy", gitDir: deploy }], null, exported, async () => listed.map((d) => d.id));
    expect(identifierIn(ids, SHARED)).toBeNull();
    expect(identifierIn(ids, "192.0.2.44")).toBeNull();
    expect(identifierIn(ids, TENANT)).toBe("a GUID from deploy");
    expect(identifierIn(ids, "198.51.100.7")).toBe("an IP address from deploy");
    expect(identifierIn(ids, "203.0.113.9")).toBe("an IP address from deploy");
  });

  it("lands a line moved into another exported document while the sibling's copy still holds the old split (AFK-9405)", async () => {
    const MOVED = "0e1d2c3b-4a59-4687-9a6b-5c4d3e2f1a00";
    const from = { id: SHARED, title: "The cases", folder: "architecture", record: false };
    const to = { id: MOVED, title: "The ops cases", folder: "architecture", record: false };
    const before: Record<string, string> = { [SHARED]: "Cases.\nThe bot mails ci-bot@fixture.test.\n", [INSTALLED]: "Mail ops@fixture.test.\n" };
    const after: Record<string, string> = { [SHARED]: "Cases.\n", [MOVED]: "The bot mails ci-bot@fixture.test.\n" };
    // The sibling's export still holds the old split, with a code file and a left-out document of its own.
    const old = await exportDocs("fixture", [from], (id) => Promise.resolve(before[id]), { roles: [], client: [installed] });
    const deploy = repoWith({ ...at(old), "main.tf": `tenant = "${TENANT}"\n` });
    const docs = [from, to];
    const store = async (id: string) => (docs.some((d) => d.id === id) ? (after[id] ?? null) : null);
    const ids = await privateIdentifiers([{ repo: "deploy", gitDir: deploy }], null, store, async () => docs.map((d) => d.id));
    const now = await exportDocs("fixture", docs, (id) => Promise.resolve(after[id]));
    expect(scanChange(await landing(at(now)), { terms: [], identifiers: ids })).toEqual([]);
    expect(identifierIn(ids, TENANT)).toBe("a GUID from deploy");
    expect(identifierIn(ids, "ops@fixture.test")).toBe("an email address from deploy");
    // A copy whose header names no exported document is read whole, whatever the exported ones hold.
    const left = await exportDocs("fixture", [], async () => "The bot mails ci-bot@fixture.test.\n", { roles: [], client: [installed] });
    const leftOut = await privateIdentifiers([{ repo: "deploy", gitDir: repoWith(at(left)) }], null, store, async () => docs.map((d) => d.id));
    expect(identifierIn(leftOut, "ci-bot@fixture.test")).toBe("an email address from deploy");

    // Read by the copy's own document alone, as before, the moved line refuses the export.
    const own = await privateIdentifiers([{ repo: "deploy", gitDir: deploy }], null, store);
    expect(describeFindings(scanChange(await landing(at(now)), { terms: [], identifiers: own }))).toEqual([
      "docs/store/architecture/the-ops-cases.md:5: an email address from deploy",
    ]);
  });
});

describe("files past a guard's old size bound (AFK-8985)", () => {
  it("gitleaks reads every file, whatever its size, in the whole-tree and the landing's scan", () => {
    for (const c of [GITLEAKS.command, GITLEAKS_LANDING.command, GITLEAKS_PUBLIC_LANDING.command]) {
      expect(c).toMatch(/gitleaks dir /);
      expect(c).not.toMatch(/--max-target-megabytes/);
    }
  });

  it("reads a private repo's main once a sha, however many guards ask, and lets the thread go while it reads (AFK-13692)", async () => {
    // About 7 MB over 16 files, each its own, as afk-deploy's main held about 7 MB when AFK-12557 timed a read of it at 153 ms:
    // about 6 ms a file here, once URL_HOST_RE stopped trying a match at each letter of a base64 run (AFK-14786).
    const body = (f: number) =>
      Array.from({ length: 2_000 }, (_, i) => `id: 0b1e2c3d-4e5f-4a6b-8c7d-${String(i).padStart(12, "0")} url: https://h${i}.acme.example.com/\nca: ${Buffer.from(`file ${f} line ${i} `.repeat(4)).toString("base64")}\n`).join("");
    const dir = repoWith(Object.fromEntries(Array.from({ length: 16 }, (_, f) => [`env/${f}.yaml`, body(f)])));
    const before = heldReads.files;
    let on = true;
    // The thread's own CPU time, which a pod held at its CPU limit for the rest of a 100 ms period adds nothing to (@types/node doesn't declare it yet).
    const cpuMs = () => {
      const u = (process as NodeJS.Process & { threadCpuUsage(): NodeJS.CpuUsage }).threadCpuUsage();
      return (u.user + u.system) / 1000;
    };
    let last = cpuMs();
    let longest = 0;
    const spin = () => {
      const now = cpuMs();
      longest = Math.max(longest, now - last);
      last = now;
      if (on) setImmediate(spin);
    };
    setImmediate(spin);
    const started = performance.now();
    const ids = await privateIdentifiers([{ repo: "deploy", gitDir: dir }], null);
    const tookMs = performance.now() - started;
    // One more turn, so a hold that ended as the read did is counted too.
    await new Promise((resolve) => setImmediate(resolve));
    on = false;
    expect(identifierIn(ids, "see https://h7.acme.example.com/")).toBe("a hostname from deploy");
    // The read held the thread a 50 ms slice at most at once, or a file where one alone costs more, never the whole read, which held it throughout.
    expect(longest).toBeLessThan(80);
    expect(tookMs).toBeGreaterThan(100);
    expect(heldReads.files - before).toBe(1);
    await privateIdentifiers([{ repo: "deploy", gitDir: dir }], null);
    expect(heldReads.files - before).toBe(1);
    write(dir, { "env/new.yaml": "url: https://moved.acme.example.com/\n" });
    git(dir, ...AUTHOR, "commit", "-qm", "moved");
    const moved = await privateIdentifiers([{ repo: "deploy", gitDir: dir }], null);
    expect(heldReads.files - before).toBe(2);
    expect(identifierIn(moved, "see https://moved.acme.example.com/")).toBe("a hostname from deploy");
  });

  it("lets the thread go before one more item like the last would carry its slice past 50 ms (AFK-14786)", async () => {
    // What each item holds the thread for, on a clock of the test's, by the runs of items between the thread's turns.
    const runs = async (costs: number[]) => {
      let clock = 0;
      const held = [0];
      let on = true;
      const spin = () => {
        if (held.at(-1) !== 0) held.push(0);
        if (on) setImmediate(spin);
      };
      setImmediate(spin);
      await inSlices(costs, (ms) => {
        clock += ms;
        held[held.length - 1] += ms;
      }, () => clock);
      // What the caller does next, 30 ms of it.
      held[held.length - 1] += 30;
      on = false;
      return held.filter((ms) => ms > 0);
    };
    // A file costing 40 ms, as the public guard's did at one shared CPU, is a slice of its own, never 80 ms of two.
    expect(await runs(Array(6).fill(40))).toEqual([...Array(6).fill(40), 30]);
    // Cheap ones share a slice up to 50 ms, and the last slice ends before the caller goes on.
    expect(await runs(Array(12).fill(10))).toEqual([50, 50, 20, 30]);
    // One past the slice alone still holds the thread its whole cost, and lets it go after.
    expect(await runs([5, 70, 5])).toEqual([75, 5, 30]);
    // Nothing to read lets nothing go.
    expect(await runs([])).toEqual([30]);
  });

  it("names a private text file past 1 MiB as unread, by path and size alone, in the result and once in the log, and never a binary", async () => {
    const { log } = await import("./log");
    const warn = vi.spyOn(log, "warn");
    const large = `host: deploy.acme.example.com\n${"# padding\n".repeat(110_000)}`;
    const dir = repoWith({ "values.yaml": "host: small.acme.example.com\n", "big/values.yaml": large, "blob.bin": `\0${"x".repeat(1_100_000)}` });
    const ids = await privateIdentifiers([{ repo: "deploy", gitDir: dir }], null);
    expect(identifierIn(ids, "see https://small.acme.example.com/")).toBe("a hostname from deploy");
    // Unread, its host is no identifier: the result names the file so the gap is seen.
    expect(identifierIn(ids, "see https://deploy.acme.example.com/")).toBeNull();
    expect(ids.unread).toEqual([{ repo: "deploy", path: "big/values.yaml", bytes: Buffer.byteLength(large) }]);
    await privateIdentifiers([{ repo: "deploy", gitDir: dir }], null);
    const said = warn.mock.calls.filter(([, m]) => String(m).includes("big/values.yaml"));
    expect(said).toHaveLength(1);
    expect(said[0][1]).toBe(`deploy's big/values.yaml (${Buffer.byteLength(large)} bytes) is past 1048576 bytes, so the public guard didn't read it for identifiers`);
    expect(String(said[0][1])).not.toContain("acme");
    warn.mockRestore();
  });
});
