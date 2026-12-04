import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  checkPin,
  dropHosts,
  HostKeyRefused,
  fetchRecordFromHost,
  hostOf,
  keyOfLine,
  pushMainToHost,
  readHosts,
  remoteOf,
  routesOf,
  scopeUrlOf,
  scrubHost,
  sshCommand,
  unreachable,
  type HostRoute,
  type Keyscan,
} from "./git-hosts";
import { recordRoute, type Installation } from "./git-of-record";
import { landingLine } from "./context";
import { REF_PREFIX, resetAfkOwnForTests, setOpenBaoConfigForTests, setOpenBaoFetchForTests } from "./openbao";
import { SECRETS_DIR } from "./repo-path";
import { gitServer as serve } from "./git-host-testing";

const gitServer = (root: string, opts: { user?: string; readOnly?: boolean } = {}) => serve(root, TOKEN, opts);

const dirs: string[] = [];
const tmp = (name: string) => {
  const d = mkdtempSync(path.join(tmpdir(), `afk-git-hosts-${name}-`));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** A token no host issues: a neutral fixture, never a real one's shape. */
const TOKEN = `fixture-${randomBytes(12).toString("hex")}`;

/** A deploy key made at run time, never a key in the repo. */
const deployKey = () => generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();

/** A land route through a token connection, its credential stood in rather than read from the store. */
const tokenEntry = (over: Partial<HostRoute> = {}): HostRoute => ({
  id: "h1",
  connectionId: "k1",
  clientId: "c1",
  clientName: "Acme",
  name: "127.0.0.1",
  purpose: "land",
  productId: "p1",
  host: "127.0.0.1",
  repos: ["acme/x"],
  kind: "token",
  credentialRef: "unused",
  credential: { kind: "token", user: null, token: TOKEN },
  pin: null,
  // A fixture on this machine, as only an Admin at All clients makes one.
  fixture: true,
  ...over,
});

/** A host's ed25519 key as ssh-keyscan prints it, made at run time. */
function edLine(): string {
  const raw = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).subarray(-32);
  const str = (b: Buffer) => Buffer.concat([Buffer.from([0, 0, 0, b.length]), b]);
  return `git.example.com ssh-ed25519 ${Buffer.concat([str(Buffer.from("ssh-ed25519")), str(raw)]).toString("base64")}`;
}
const ED_LINE = edLine();
const ED_OTHER = edLine();
const RSA_LINE = "git.example.com ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQC7";

/** A land route through a deploy key's connection, pinned to ED_LINE. */
const sshEntry = (over: Partial<HostRoute> = {}): HostRoute => ({
  id: "h2",
  connectionId: "k2",
  clientId: "c1",
  clientName: "Acme",
  name: "git.example.com",
  purpose: "land",
  productId: "p1",
  host: "git.example.com",
  repos: ["group/app"],
  kind: "deploy-key",
  credentialRef: "unused",
  credential: { kind: "deploy-key", privateKey: deployKey() },
  pin: ED_LINE,
  ...over,
});

/** A host's bare repo and afk's checkout holding the same main. */
function world() {
  const root = tmp("host");
  const bare = path.join(root, "acme", "x.git");
  mkdirSync(path.dirname(bare), { recursive: true });
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare], { cwd: tmpdir() });
  const checkout = tmp("checkout");
  git(checkout, "init", "-q", "-b", "main");
  git(checkout, "config", "user.email", "afk@afk.invalid");
  git(checkout, "config", "user.name", "afk");
  writeFileSync(path.join(checkout, "a.txt"), "a\n");
  git(checkout, "add", ".");
  git(checkout, "commit", "-qm", "A");
  git(checkout, "push", "-q", bare, "main:main");
  const commit = (file: string) => {
    writeFileSync(path.join(checkout, file), `${file}\n`);
    git(checkout, "add", ".");
    git(checkout, "commit", "-qm", file);
    return git(checkout, "rev-parse", "HEAD");
  };
  return { root, bare, checkout, commit };
}

describe("a remote, and the entry that names it", () => {
  it("reads HTTPS, SSH and scp-like remotes, with ports and deep paths", () => {
    expect(remoteOf("https://gitlab.example.com/group/sub/app.git")).toEqual({ transport: "https", host: "gitlab.example.com", port: null, path: "group/sub/app" });
    expect(remoteOf("git@Git.Example.com:group/app.git")).toEqual({ transport: "ssh", host: "git.example.com", port: null, path: "group/app" });
    expect(remoteOf("ssh://git@git.example.com:2222/group/app.git")).toEqual({ transport: "ssh", host: "git.example.com", port: 2222, path: "group/app" });
    expect(remoteOf("https://dev.azure.com/org/project/_git/app")?.path).toBe("org/project/_git/app");
    expect(remoteOf("/a/local/path")).toBeNull();
    expect(remoteOf(null)).toBeNull();
  });

  it("finds the entry naming a repo, by host and path, and no other", () => {
    const e = sshEntry();
    expect(hostOf("git@git.example.com:group/app.git", [e])?.id).toBe("h2");
    expect(hostOf("https://git.example.com/Group/App", [e])?.id).toBe("h2");
    expect(hostOf("git@git.example.com:group/other.git", [e])).toBeNull();
    expect(hostOf("git@elsewhere.example.com:group/app.git", [e])).toBeNull();
  });

  it("routes the App first, then an entry naming the repo, then the repo's own remote; a held push stays held", () => {
    const installs: Installation[] = [{ id: 1, owner: "acme", selection: "all", repos: ["x"] }];
    const hosts = [sshEntry(), tokenEntry({ host: "github.com", repos: ["acme/x", "acme/y"] })];
    const lands = [{ installationId: 1, owner: "acme", repos: ["x", "y"] }];
    expect(recordRoute({ remoteUrl: "https://github.com/acme/x", autoPush: true }, installs, lands, hosts)).toBe("app-main");
    // No land use of the App names it: an entry naming it lands it (GitHub without the App).
    expect(recordRoute({ remoteUrl: "https://github.com/acme/x", autoPush: true }, installs, [], hosts)).toBe("host");
    // A land use names it, but the installation doesn't reach it.
    expect(recordRoute({ remoteUrl: "https://github.com/acme/y", autoPush: true }, installs, lands, hosts)).toBe("host");
    expect(recordRoute({ remoteUrl: "git@git.example.com:group/app.git", autoPush: true }, [], [], hosts)).toBe("host");
    expect(recordRoute({ remoteUrl: "git@git.example.com:group/app.git", autoPush: false }, [], [], hosts)).toBe("own");
    expect(recordRoute({ remoteUrl: "git@git.example.com:group/nobody.git", autoPush: true }, [], [], hosts)).toBe("own");
  });

  it("reaches a token only over HTTPS (HTTP only on loopback), and a deploy key only over SSH once pinned", () => {
    expect(unreachable(tokenEntry(), remoteOf("https://127.0.0.1/acme/x")!)).toBeNull();
    expect(unreachable(tokenEntry(), remoteOf("http://127.0.0.1:9/acme/x")!)).toBeNull();
    expect(unreachable(tokenEntry({ host: "git.example.com" }), remoteOf("http://git.example.com/acme/x")!)).toMatch(/over HTTPS or SSH only, and this remote is plain HTTP/);
    expect(unreachable(tokenEntry(), remoteOf("git@127.0.0.1:acme/x")!)).toMatch(/a token reaches .* only over HTTPS/);
    expect(unreachable(sshEntry(), remoteOf("https://git.example.com/group/app")!)).toMatch(/a deploy key reaches .* only over SSH/);
    expect(unreachable(sshEntry({ pin: null }), remoteOf("git@git.example.com:group/app")!)).toBe(
      "git.example.com's key isn't pinned yet: Check the connection in Acme's Settings › Connections, and confirm the key it shows",
    );
    expect(unreachable(sshEntry(), remoteOf("git@git.example.com:group/app")!)).toBeNull();
  });

  it("the landing line for a repo pushed to another host names push_main and the connection, never git push", () => {
    expect(landingLine({ autoPush: true }, "host", { clientName: "Acme", name: "gitlab.acme.dev" })).toMatch(
      /then push_main: afk pushes this repo's main on its host through Acme's connection gitlab\.acme\.dev, so `git push origin main` is refused/,
    );
  });

  it("reads a land use's scope as the routes a repo lands by, on its connection's host alone", () => {
    const connection = {
      id: "k9",
      clientId: "c1",
      tool: "git" as const,
      reach: "ssh://git.example.com:2222",
      name: null,
      identity: { kind: "key" as const, name: "git.example.com" },
      credentialRef: "ref",
      lapsesAt: null,
      installationId: null,
      hostKey: ED_LINE,
      fixture: false,
      checkedAt: "2026-11-24T00:00:00.000Z",
      createdAt: "2026-11-24T00:00:00.000Z",
    };
    const routes = routesOf(
      [{ useId: "u1", purpose: "land", productId: "p1", scope: "ssh://git.example.com:2222/group/app, https://elsewhere.example.com/group/x", connection }],
      "Acme",
      () => "git.example.com",
    );
    expect(routes).toEqual([
      expect.objectContaining({ id: "u1", connectionId: "k9", clientName: "Acme", host: "git.example.com", repos: ["group/app"], kind: "deploy-key", pin: ED_LINE, credentialRef: "ref", fixture: false }),
    ]);
    expect(hostOf("git@git.example.com:group/app.git", routes)?.id).toBe("u1");
    expect(scopeUrlOf("git@Git.Example.com:group/app.git")).toBe("ssh://git.example.com/group/app");
    expect(scopeUrlOf("https://git.example.com:8443/group/app.git")).toBe("https://git.example.com:8443/group/app");
  });
});

describe("Another host's old entries, which only the move reads", () => {
  afterEach(() => {
    setOpenBaoConfigForTests(undefined);
    setOpenBaoFetchForTests(null);
    resetAfkOwnForTests();
  });

  it("off a hub, reads them from their mode-600 file, and nothing where there is none", () => {
    const file = path.join(tmp("file"), "git-hosts.json");
    expect(readHosts(file)).toEqual([]);
    const entry = { id: "e1", host: "git.example.com", repos: ["group/app"], credential: { kind: "token", user: null, token: TOKEN }, pin: null, createdAt: "2026-10-30T00:00:00.000Z" };
    writeFileSync(file, JSON.stringify([entry, { nonsense: true }]), { mode: 0o600 });
    expect(readHosts(file)).toEqual([entry]);
  });

  it("on a hub, reads them from afk's own secrets under afk/app/git-host-", () => {
    const entry = { id: "e2", host: "git.example.com", repos: ["group/app"], credential: { kind: "deploy-key", privateKey: "k" }, pin: ED_LINE, createdAt: "2026-10-30T00:00:00.000Z" };
    setOpenBaoConfigForTests({ addr: "http://bao.test", scope: "board", key: path.join(tmp("bao"), "jwt.pem") });
    resetAfkOwnForTests({ [`afk/app/git-host-${entry.id}`]: { json: JSON.stringify(entry) }, "afk/app/other": { json: "{}" } });
    expect(readHosts()).toEqual([entry]);
    expect(`${REF_PREFIX}afk/app/git-host-${entry.id}`).toMatch(/^openbao:afk\/app\//);
  });

  it("off a hub, deletes the entries named from the file, and the file once it holds none (AFK-10067)", async () => {
    const file = path.join(tmp("drop"), "git-hosts.json");
    const e = (id: string) => ({ id, host: "git.example.com", repos: ["group/app"], credential: { kind: "token", user: null, token: TOKEN }, pin: null, createdAt: "2026-10-30T00:00:00.000Z" });
    expect(await dropHosts(new Set(["e1"]), file)).toBe(0);
    writeFileSync(file, JSON.stringify([e("e1"), e("e2")]), { mode: 0o600 });
    expect(await dropHosts(new Set(["e1", "gone"]), file)).toBe(1);
    expect(readHosts(file)).toEqual([e("e2")]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(await dropHosts(new Set(["e2"]), file)).toBe(1);
    expect(existsSync(file)).toBe(false);
  });

  it("on a hub, deletes the entries named from afk's own secrets, and no other secret (AFK-10067)", async () => {
    const e = (id: string) => ({ id, host: "git.example.com", repos: ["group/app"], credential: { kind: "token", user: null, token: TOKEN }, pin: null, createdAt: "2026-10-30T00:00:00.000Z" });
    const key = path.join(tmp("bao"), "jwt.pem");
    writeFileSync(key, generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }));
    setOpenBaoConfigForTests({ addr: "http://bao.test", scope: "board", key });
    const calls: string[] = [];
    setOpenBaoFetchForTests(async (input, init) => {
      const api = new URL(String(input)).pathname.replace(/^\/v1\//, "");
      if (api.startsWith("auth/")) return new Response(JSON.stringify({ auth: { client_token: "hvs.server", lease_duration: 900 } }), { status: 200 });
      calls.push(`${init?.method ?? "GET"} ${api}`);
      return new Response(null, { status: 204 });
    });
    resetAfkOwnForTests({
      "afk/app/git-host-e1": { json: JSON.stringify(e("e1")) },
      "afk/app/git-host-e2": { json: JSON.stringify(e("e2")) },
      "afk/app/other": { json: JSON.stringify({ id: "e1" }) },
    });
    expect(await dropHosts(new Set(["e1"]))).toBe(1);
    expect(calls).toEqual(["DELETE afk/metadata/app/git-host-e1"]);
    expect(readHosts()).toEqual([e("e2")]);
  });
});

describe("pushing main to another host over HTTPS with a token", { timeout: 30_000 }, () => {
  let w: ReturnType<typeof world>;
  let server: Awaited<ReturnType<typeof gitServer>>;
  beforeAll(async () => {
    w = world();
    server = await gitServer(w.root);
  });
  afterAll(() => server.close());

  const repo = () => ({ name: "x", remoteUrl: server.url("acme/x"), localPath: w.checkout, productId: "p1" });

  it("pushes main fast-forward, says when the host already has it, and leaves no credential file behind", async () => {
    const sha = w.commit("b.txt");
    const before = git(w.bare, "rev-parse", "main");
    const r = await pushMainToHost(repo(), { routes: [tokenEntry()] });
    expect(r).toMatchObject({ branch: "main", pushed: sha, before, upToDate: false });
    expect(git(w.bare, "rev-parse", "main")).toBe(sha);
    expect((await pushMainToHost(repo(), { routes: [tokenEntry()] })).upToDate).toBe(true);
    const left = path.join(SECRETS_DIR, "git-as-host");
    expect(existsSync(left) ? readdirSync(left) : []).toEqual([]);
  });

  it("pushes only main: no tag and no other branch reaches the host", async () => {
    git(w.checkout, "tag", "v1");
    git(w.checkout, "branch", "side");
    w.commit("c.txt");
    await pushMainToHost(repo(), { routes: [tokenEntry()] });
    expect(git(w.bare, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/main");
  });

  it("never forces: a host whose main moved refuses, and its main stays as it was", async () => {
    const other = tmp("other");
    execFileSync("git", ["clone", "-q", w.bare, other], { cwd: tmpdir() });
    writeFileSync(path.join(other, "stray.txt"), "stray\n");
    git(other, "-c", "user.email=s@x.invalid", "-c", "user.name=s", "commit", "-qam", "x", "--allow-empty");
    git(other, "push", "-q", "origin", "HEAD:main");
    const theirs = git(w.bare, "rev-parse", "main");
    w.commit("d.txt");
    await expect(pushMainToHost(repo(), { routes: [tokenEntry()] })).rejects.toThrow(/127\.0\.0\.1 refused acme\/x main → [0-9a-f]{7}: [\s\S]*(rejected|fetch first|non-fast-forward)[\s\S]*never force or follow it/);
    expect(git(w.bare, "rev-parse", "main")).toBe(theirs);
    // Put the world back for the cases after.
    git(w.checkout, "fetch", "-q", w.bare, "main");
    git(w.checkout, "reset", "-q", "--hard", "FETCH_HEAD");
  });

  it("fails a push the host's own rules refuse, in the host's words", async () => {
    const hook = path.join(w.bare, "hooks", "pre-receive");
    writeFileSync(hook, "#!/bin/sh\necho 'main is protected: only afk may push' >&2\nexit 1\n");
    chmodSync(hook, 0o755);
    try {
      const head = git(w.bare, "rev-parse", "main");
      w.commit("e.txt");
      await expect(pushMainToHost(repo(), { routes: [tokenEntry()] })).rejects.toThrow(/refused acme\/x main[\s\S]*main is protected: only afk may push/);
      expect(git(w.bare, "rev-parse", "main")).toBe(head);
    } finally {
      rmSync(hook);
    }
  });

  it("refuses a wrong token, and never prints the token it used", async () => {
    const wrong = tokenEntry({ credential: { kind: "token", user: null, token: `${TOKEN}-wrong` } });
    const err = await pushMainToHost(repo(), { routes: [wrong] }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/Reading 127\.0\.0\.1\/acme\/x failed/);
    expect((err as Error).message).not.toContain(TOKEN);
  });

  it("reads the host's main into the lander's clone, as the guard on stray writes does", async () => {
    const into = "refs/afk/record";
    const sha = await fetchRecordFromHost(repo(), w.checkout, "main", into, { routes: [tokenEntry()] });
    expect(sha).toBe(git(w.bare, "rev-parse", "main"));
    expect(git(w.checkout, "rev-parse", into)).toBe(sha);
    expect(await fetchRecordFromHost(repo(), w.checkout, "nope", into, { routes: [tokenEntry()] })).toBeNull();
  });

  it("refuses a host that resolves inside before git dials it, whatever the token", async () => {
    // A name that resolves to loopback is never a fixture: only a literal loopback host passes, as one an Admin at All clients named.
    const err = await pushMainToHost({ ...repo(), remoteUrl: "https://localhost.localdomain/acme/x" }, { routes: [tokenEntry({ host: "localhost.localdomain" })] }).catch((e: Error) => e);
    expect(String(err)).toMatch(/afk sends a credential only to a host on the open web|doesn't resolve/);
  });
});

describe("the host's key, over SSH", () => {
  const scanning = (lines: string[]): Keyscan & { calls: unknown[][] } => {
    const calls: unknown[][] = [];
    const f = (async (...args: unknown[]) => (calls.push(args), lines.join("\n"))) as Keyscan & { calls: unknown[][] };
    f.calls = calls;
    return f;
  };
  const remote = remoteOf("git@git.example.com:group/app.git")!;

  it("reads a known_hosts line's SHA256 fingerprint as ssh-keygen prints it", () => {
    const dir = tmp("keygen");
    const line = ED_LINE;
    writeFileSync(path.join(dir, "kh"), `${line}\n`);
    const printed = execFileSync("ssh-keygen", ["-l", "-E", "sha256", "-f", path.join(dir, "kh")], { encoding: "utf8", cwd: dir });
    expect(printed).toContain(keyOfLine(line)!.fingerprint);
  });

  it("passes a host whose key still matches its pin, asking only for the pinned type", async () => {
    const scan = scanning([ED_LINE]);
    await expect(checkPin(sshEntry(), remote, scan)).resolves.toBeUndefined();
    expect(scan.calls).toEqual([["git.example.com", null, "ssh-ed25519", null]]);
  });

  it("isn't refused where the host adds a key of another type", async () => {
    await expect(checkPin(sshEntry(), remote, scanning([RSA_LINE, ED_LINE]))).resolves.toBeUndefined();
  });

  it("refuses a host whose key no longer matches its pin, before any push", async () => {
    await expect(checkPin(sshEntry(), remote, scanning([ED_OTHER]))).rejects.toThrow(/key is SHA256:.*not the pinned SHA256:.*refused before any push/);
    await expect(checkPin(sshEntry(), remote, scanning([ED_OTHER]))).rejects.toBeInstanceOf(HostKeyRefused);
    await expect(checkPin(sshEntry(), remote, scanning([]))).rejects.toThrow(/showed no ssh-ed25519 key.*nothing was pushed/);
    // No key shown may be a network blip, so the lander keeps it on its own side and tries again (AFK-10007).
    await expect(checkPin(sshEntry(), remote, scanning([]))).rejects.not.toBeInstanceOf(HostKeyRefused);
    // The push itself stops there: the remote is never dialled.
    const dir = tmp("ssh-push");
    git(dir, "init", "-q", "-b", "main");
    git(dir, "-c", "user.email=a@x.invalid", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "A");
    await expect(
      pushMainToHost({ name: "app", remoteUrl: "git@127.0.0.1:group/app.git", localPath: dir }, { routes: [sshEntry({ host: "127.0.0.1", fixture: true })], scan: scanning([ED_OTHER]) }),
    ).rejects.toThrow(/refused before any push/);
  });

  it("refuses an unpinned host: nothing is trusted on first use", async () => {
    await expect(checkPin(sshEntry({ pin: null }), remote, scanning([ED_LINE]))).rejects.toThrow(/isn't pinned yet/);
    await expect(checkPin(sshEntry({ pin: null }), remote, scanning([ED_LINE]))).rejects.toBeInstanceOf(HostKeyRefused);
  });

  it("runs ssh against the pin alone: strict, no agent, no config, the pinned type only", () => {
    const cmd = sshCommand("/s/k.key", "/s/k.known_hosts", "ssh-ed25519");
    for (const want of [
      "-F /dev/null",
      "-i '/s/k.key'",
      "-o IdentitiesOnly=yes",
      "-o IdentityAgent=none",
      "-o BatchMode=yes",
      "-o StrictHostKeyChecking=yes",
      "-o UserKnownHostsFile='/s/k.known_hosts'",
      "-o GlobalKnownHostsFile=/dev/null",
      "-o UpdateHostKeys=no",
      "-o HostKeyAlgorithms=ssh-ed25519",
    ]) {
      expect(cmd).toContain(want);
    }
    expect(cmd).not.toMatch(/StrictHostKeyChecking=(no|accept-new)/);
    expect(sshCommand("/k", "/kh", "ssh-rsa")).toContain("-o HostKeyAlgorithms=rsa-sha2-512,rsa-sha2-256,ssh-rsa");
    // Pointed at the address the host was checked at, matching the pin by the host's name (AFK-9808's term 4).
    const pinned = sshCommand("/k", "/kh", "ssh-ed25519", { host: "git.example.com", address: "203.0.113.7" });
    expect(pinned).toContain("-o HostKeyAlias='git.example.com'");
    expect(pinned).toContain("-o HostName='203.0.113.7'");
  });
});

describe("what git says", () => {
  it("is scrubbed of a header, a URL's credential, a key and the token itself", () => {
    const e = tokenEntry().credential;
    const said = scrubHost(
      `fatal: Authorization: Basic YWZrOnNlY3JldA== failed\nhttps://afk:${TOKEN}@git.example.com/x\n-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\nplain ${TOKEN}`,
      e,
    );
    expect(said).not.toContain(TOKEN);
    expect(said).not.toContain("YWZrOnNlY3JldA");
    expect(said).not.toContain("abc");
    expect(said).toContain("Authorization: [credential]");
    expect(said).toContain("https://git.example.com/x");
  });
});
