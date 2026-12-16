import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * AFK-10066. An unmanaged product reads its code through a client's
 * deploy-key connection: the read-only mirror fetches each repo over SSH
 * with the key and the pinned host key, given to git as mode-600 files that
 * go once the fetch ends; every fetch checks the host and scans the pinned
 * key's type again, and a changed key stops the fetch, the mirror line
 * saying why. No sshd is needed: a stand-in `ssh` on PATH records what git
 * handed it and runs git's upload-pack on a local bare repo.
 */
vi.hoisted(() => {
  const fs = require("node:fs");
  const p = require("node:path");
  process.env.AFK_HOME = fs.mkdtempSync(p.join(require("node:os").tmpdir(), "afk-deploy-key-mirror-"));
  process.env.AFK_SECRETS_DIR = p.join(process.env.AFK_HOME, "secrets");
});

vi.mock("../shell-env", () => ({
  shellEnv: async () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }),
}));

const db = { ...(await import("../store/bound/clients")), ...(await import("../store/bound/products")) };
const { connectClient, connectionChoices, clientConnectionViews, useConnection } = await import("./connect");
const { hostScan } = await import("./deploy-key");
const { mirrorProduct, readMirrorState, mirrorViews } = await import("../mirror");
const { mirrorWords } = await import("../mirror-words");
const { bareRepoPath } = await import("../git-remote");
const { keyOfLine } = await import("../git-hosts");
const { SECRETS_DIR } = await import("../repo-path");

const tag = () => Math.random().toString(36).slice(2, 8);
const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** A deploy key made at run time, never a key in the repo. */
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
  vi.unstubAllEnvs();
});

/**
 * The host: bare repos under a root, and a stand-in `ssh` first on PATH. It
 * writes down its argv, the key file's mode and first line, the
 * known_hosts file and whether its environment holds a key, then runs the
 * command git asked for against the root.
 */
function host() {
  const root = mkdtempSync(path.join(tmpdir(), "afk-ssh-host-"));
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  const record = path.join(root, "record");
  writeFileSync(
    path.join(bin, "ssh"),
    `#!/bin/sh
key=""; kh=""; prev=""
for a in "$@"; do
  [ "$prev" = "-i" ] && key="$a"
  case "$a" in UserKnownHostsFile=*) kh="\${a#UserKnownHostsFile=}";; esac
  prev="$a"
done
{ echo "ARGS $*"; echo "KEYMODE $(stat -c %a "$key")"; echo "KEY $(head -1 "$key")"; echo "KH $(cat "$kh")"; echo "ENVKEYS $(env | grep -c PRIVATE)"; } >> "${record}"
last=""; for a in "$@"; do last="$a"; done
exec sh -c "$(printf '%s' "$last" | sed "s#'/#'${root}/repos/#")"
`,
  );
  chmodSync(path.join(bin, "ssh"), 0o755);
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  const repo = (p: string) => {
    const bare = path.join(root, "repos", `${p}.git`);
    mkdirSync(bare, { recursive: true });
    git(["init", "-q", "--bare", "-b", "main", bare], bare);
    const work = mkdtempSync(path.join(root, "work-"));
    git(["init", "-q", "-b", "main"], work);
    git(["-c", "user.email=a@x.invalid", "-c", "user.name=a", "commit", "-q", "--allow-empty", "-m", "one"], work);
    git(["push", "-q", bare, "main"], work);
    return git(["rev-parse", "HEAD"], work);
  };
  const calls = () => {
    try {
      return readFileSync(record, "utf8");
    } catch {
      return "";
    }
  };
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return { repo, calls };
}

/** A client whose deploy key reaches this machine's port 2222, an Admin at All clients' fixture, with the host key confirmed. */
async function deployKeyClient(pinned = true) {
  const acme = await db.createClient(`Acme ${tag()}`);
  shows(SHOWN);
  const conn = await connectClient(acme.id, { tool: "git", reach: "ssh://git@127.0.0.1:2222", credential: { value: KEY }, lapsesAt: null, ...(pinned ? { hostKey: SHOWN } : {}) }, { personId: null, fixtures: true });
  return { acme, conn };
}

async function unmanaged(clientId: string) {
  const made = await db.createProduct(`Loyalty ${tag()}`, { clientId, managed: false });
  return (await db.getProduct(made.id))!;
}

const mirrorFiles = () => {
  try {
    return readdirSync(path.join(SECRETS_DIR, "mirror"));
  } catch {
    return [];
  }
};

describe("a deploy key reading an unmanaged product's code (AFK-10066)", () => {
  it("is offered for code in Where it lives and + Use a connection, and never Read by every session… (criteria 1 and 5)", async () => {
    const { acme, conn } = await deployKeyClient();
    const [choice] = await connectionChoices(acme.id);
    expect(choice).toMatchObject({ id: conn.id, signIn: "A deploy key", kinds: ["code"], lands: true });
    const [view] = await clientConnectionViews(acme.id);
    expect(view.kinds).toEqual(["code"]);
  });

  it("writes a code use only once its repos are read with the key, kept as ssh:// URLs with git as the user where none is typed (criterion 1)", async () => {
    const h = host();
    h.repo("loyalty/points-service");
    h.repo("loyalty/ledger");
    const { acme, conn } = await deployKeyClient();
    const product = await unmanaged(acme.id);
    const use = await useConnection(product, conn.id, { kind: "code", place: "loyalty/points-service, ssh://deploy@127.0.0.1:2222/loyalty/ledger", public: false }, undefined, true);
    expect(use).toMatchObject({ kind: "code", tool: "git", toolName: "Git over SSH", signIn: "A deploy key", place: "ssh://git@127.0.0.1:2222/loyalty/points-service, ssh://deploy@127.0.0.1:2222/loyalty/ledger" });
    expect(use.act).toBe("reads loyalty/points-service and loyalty/ledger");
    // The use's check dialled each repo through the stand-in ssh, with the pin alone trusted.
    expect(h.calls()).toContain("-p 2222");
    expect(h.calls()).toContain("git@127.0.0.1");
    expect(h.calls()).toContain("deploy@127.0.0.1");
    expect(mirrorFiles()).toEqual([]);
    // A repo on another host, or over HTTPS, is refused.
    await expect(useConnection(product, conn.id, { kind: "code", place: "git@git.example.com:loyalty/x", public: false }, undefined, true)).rejects.toThrow(/isn't on 127.0.0.1:2222, which this connection reaches/);
    await expect(useConnection(product, conn.id, { kind: "code", place: "https://127.0.0.1:2222/loyalty/x", public: false }, undefined, true)).rejects.toThrow();
  });

  it("refuses a code use while the host key isn't confirmed, in the words that send a person to confirm it", async () => {
    host();
    const { acme, conn } = await deployKeyClient(false);
    const product = await unmanaged(acme.id);
    await expect(useConnection(product, conn.id, { kind: "code", place: "loyalty/points-service", public: false }, undefined, true)).rejects.toThrow(
      `127.0.0.1's key isn't pinned yet: Check the connection in ${acme.name}'s Settings › Connections, and confirm the key it shows`,
    );
  });

  it("fetches each named repo over SSH with the key and the pin as mode-600 files, never argv or the environment, gone once the fetch ends (criteria 2 and 3)", async () => {
    const h = host();
    const sha = h.repo("loyalty/points-service");
    const { acme, conn } = await deployKeyClient();
    const product = await unmanaged(acme.id);
    await useConnection(product, conn.id, { kind: "code", place: "loyalty/points-service", public: false }, undefined, true);
    scanned.length = 0;
    const before = h.calls().length;

    const [state] = await mirrorProduct((await db.getProduct(product.id))!);
    expect(state).toMatchObject({ error: null, upstream: "ssh://git@127.0.0.1:2222/loyalty/points-service" });
    expect(git(["rev-parse", "refs/heads/main"], bareRepoPath(product.slug, "points-service"))).toBe(sha);
    const [line] = (await mirrorViews(product, "ssh://git@127.0.0.1:2222/loyalty/points-service")).map(mirrorWords);
    expect(line).toMatchObject({ text: expect.stringMatching(/^points-service: fetched /), trouble: false });

    const fetched = h.calls().slice(before);
    expect(fetched).toMatch(/KEYMODE 600/);
    expect(fetched).toMatch(/KEY -----BEGIN PRIVATE KEY-----/);
    // The pin alone, named by the host, is the only host ssh trusts.
    const pin = SHOWN.split(" ");
    expect(fetched).toContain(`KH 127.0.0.1 ${pin[1]} ${pin[2]}`);
    expect(fetched).toContain("StrictHostKeyChecking=yes");
    expect(fetched).toContain("HostKeyAlgorithms=ssh-ed25519");
    expect(fetched).toContain("ENVKEYS 0");
    for (const l of fetched.split("\n").filter((l) => l.startsWith("ARGS"))) expect(l).not.toContain("PRIVATE KEY");
    expect(mirrorFiles()).toEqual([]);
    // Every fetch scanned the pinned key's type again, at the address checked (criterion 4).
    expect(scanned.length).toBeGreaterThan(0);
    expect(scanned.every(([h2, port, types]) => h2 === "127.0.0.1" && port === 2222 && types === "ssh-ed25519")).toBe(true);
  });

  it("stops a fetch when the host's key changed, without dialling it, and the mirror line says why (criterion 4)", async () => {
    const h = host();
    h.repo("loyalty/points-service");
    const { acme, conn } = await deployKeyClient();
    const product = await unmanaged(acme.id);
    await useConnection(product, conn.id, { kind: "code", place: "loyalty/points-service", public: false }, undefined, true);
    shows(OTHER);
    const before = h.calls().length;

    const [state] = await mirrorProduct((await db.getProduct(product.id))!);
    const shown = keyOfLine(OTHER)!.fingerprint;
    const pinned = keyOfLine(SHOWN)!.fingerprint;
    expect(state).toMatchObject({ fetchedAt: null, hostKey: true });
    expect(state.error).toBe(
      `Host key changed: 127.0.0.1 shows ed25519 ${shown}, and afk pinned ed25519 ${pinned}. Nothing is fetched until the new key is confirmed in ${acme.name}'s Settings › Connections, so check it with 127.0.0.1's administrator first.`,
    );
    expect(h.calls().length).toBe(before);
    expect((await readMirrorState(product.slug, "points-service"))?.hostKey).toBe(true);
    const [line] = (await mirrorViews(product, "ssh://git@127.0.0.1:2222/loyalty/points-service")).map(mirrorWords);
    expect(line).toEqual({ text: `points-service: ${state.error}`, trouble: true });
  });

  it("holds every fetch to the host check: a deploy key's host this machine is refused unless an Admin at All clients made it a fixture, and a proxied hub says SSH doesn't use the proxy", async () => {
    const { checkUse } = await import("./check");
    const { acme, conn } = await deployKeyClient();
    const credential = { privateKey: KEY };
    // The same connection, not marked a fixture: its loopback host is refused before git dials it.
    await expect(checkUse({ ...conn, fixture: false }, credential, { kind: "code", place: "loyalty/points-service", public: false }, true)).rejects.toThrow(
      "resolves to a loopback, private, link-local or cluster address",
    );
    vi.stubEnv("HTTPS_PROXY", "http://proxy.acme.example:3128");
    await expect(
      checkUse({ ...conn, reach: "ssh://10.0.0.4", fixture: false, clientId: acme.id }, credential, { kind: "code", place: "loyalty/points-service", public: false }),
    ).rejects.toThrow("SSH doesn't go through the installation's proxy, so the hub must reach 10.0.0.4 itself; a token over HTTPS does go through it.");
  });
});
