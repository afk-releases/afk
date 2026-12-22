import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newSigningPair, publicLine, signingKeyRefusal } from "../src/lib/move-archive";

// seed/move-archive.mjs's pack and unpack (AFK-2636), run as their pods run
// them, against a stand-in OpenBao holding a throwaway signing key.

const SCRIPT = path.join(__dirname, "move-archive.mts");
/** tsx by its own path, so the script and its tar run outside the repo (AFK-14727). */
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const archivePrivate = (privateKey.export({ format: "der", type: "pkcs8" }) as Buffer).toString("base64");
const archivePublic = publicLine(publicKey);
const signing = newSigningPair();
const SEAL_KEY = "a".repeat(64);

let server: Server;
let addr = "";
const seen: string[] = [];
const kv: Record<string, unknown> = {
  "/v1/export/data/signing": { data: { data: { private: signing.privateLine, public: signing.publicLine } } },
  "/v1/export/data/seal": { data: { data: { key: SEAL_KEY } } },
};
beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.url === "/v1/auth/kubernetes/login") {
        const { role, jwt } = JSON.parse(body);
        if (role !== "export" || jwt !== "a-projected-token") return res.writeHead(403).end();
        return res.end(JSON.stringify({ auth: { client_token: "s.export" } }));
      }
      if (req.headers["x-vault-token"] === "s.root" && req.url === "/v1/export/data/signing") {
        if (req.method === "POST") {
          kv[req.url] = { data: { data: JSON.parse(body).data } };
          return res.end("{}");
        }
        const held = kv[req.url];
        return held ? res.end(JSON.stringify(held)) : res.writeHead(404).end();
      }
      if (req.headers["x-vault-token"] !== "s.export") return res.writeHead(403).end();
      if (req.url === "/v1/sys/storage/raft/snapshot") return res.end("RAFT-SNAPSHOT");
      if (req.url === "/v1/auth/token/revoke-self") return res.writeHead(204).end();
      const hit = kv[req.url ?? ""];
      if (hit) return res.end(JSON.stringify(hit));
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  addr = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

const dirs: string[] = [];
const scratch = () => {
  const d = mkdtempSync(path.join(tmpdir(), "move-pack-"));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 3 });
});

function run(args: string[], env: Record<string, string>, input = ""): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ["--import", TSX, SCRIPT, ...args], { cwd: tmpdir(), env: { NODE_ENV: "test", PATH: process.env.PATH ?? "", COPYFILE_DISABLE: "1", ...env } });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => resolve({ code: code ?? 1, out, err }));
    p.stdin.end(input);
  });
}

function pod(o: { archiveKey?: string; signingKey?: string } = {}) {
  const root = scratch();
  const stage = path.join(root, "work/stage");
  mkdirSync(path.join(stage, "pg"), { recursive: true });
  writeFileSync(path.join(stage, "pg/store.dump"), "PGDMP-the-board");
  mkdirSync(path.join(root, "data/products/acme.git"), { recursive: true });
  writeFileSync(path.join(root, "data/products/acme.git/HEAD"), "ref: refs/heads/main\n");
  // The server's home: its one-shot calls' CLI logs, which stay out, beside what stays in (AFK-13539).
  const projects = path.join(root, "data/home/.claude/projects");
  mkdirSync(path.join(projects, "-data-home/memory"), { recursive: true });
  mkdirSync(path.join(projects, "-data-home/0f3e/subagents"), { recursive: true });
  mkdirSync(path.join(projects, "-data-afk-products-acme"), { recursive: true });
  writeFileSync(path.join(projects, "-data-home/0f3e.jsonl"), "ONE-TURN-LOG");
  writeFileSync(path.join(projects, "-data-home/0f3e/subagents/agent-1.jsonl"), "ONE-TURN-SUBAGENT");
  writeFileSync(path.join(projects, "-data-home/memory/MEMORY.md"), "# memory");
  writeFileSync(path.join(projects, "-data-afk-products-acme/1a2b.jsonl"), "A-SESSION-LOG");
  mkdirSync(path.join(root, "data/secrets"), { recursive: true });
  writeFileSync(path.join(root, "data/secrets/lander-signing-key"), "LANDER-KEY");
  mkdirSync(path.join(root, "secrets/afk-hub-claude-accounts"), { recursive: true });
  writeFileSync(path.join(root, "secrets/afk-hub-claude-accounts/fixture.token"), "ACCOUNT-TOKEN");
  writeFileSync(path.join(root, "token"), "a-projected-token");
  const out = path.join(root, "out");
  const env = {
    AFK_EXPORT_ARCHIVE_KEY: o.archiveKey ?? archivePublic,
    AFK_EXPORT_SIGNING_KEY: o.signingKey ?? signing.publicLine,
    AFK_EXPORT_HUB: "fixture",
    AFK_EXPORT_SEAL: "static",
    AFK_EXPORT_SCHEMA: "public",
    AFK_EXPORT_OUT: out,
    AFK_EXPORT_STAGE: stage,
    AFK_EXPORT_HOME: path.join(root, "data"),
    AFK_EXPORT_SECRETS_DIR: path.join(root, "secrets"),
    BAO_ADDR: addr,
    BAO_JWT_FILE: path.join(root, "token"),
  };
  return { root, out, env };
}

describe("move-archive pack and unpack (AFK-2636)", () => {
  it.each([
    ["no archive key", { archiveKey: "" }],
    ["no signing key", { signingKey: "" }],
  ])("refuses an export with %s, before reaching OpenBao or writing", async (_what, keys) => {
    const { out, env } = pod(keys);
    const before = seen.length;
    const r = await run(["pack"], env);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/export.archiveKey and export.signingKey must both be set/);
    expect(seen.length).toBe(before);
    expect(() => readdirSync(out)).toThrow();
  });

  it("refuses where OpenBao's signing key isn't the values' public half", async () => {
    const { out, env } = pod({ signingKey: newSigningPair().publicLine });
    const r = await run(["pack"], env);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/isn't the one export.signingKey names/);
    expect(() => readdirSync(out)).toThrow();
  });

  it("seals the store, OpenBao, the Secrets and the home volume, and unpacks them whole", async () => {
    const { root, out, env } = pod();
    const packed = await run(["pack"], env);
    expect(packed.err).toBe("");
    expect(packed.code).toBe(0);
    const summary = JSON.parse(packed.out);
    expect(summary).toMatchObject({ hub: "fixture", seal: "static", secrets: ["afk-hub-claude-accounts"], pruned: [] });
    const file = path.join(out, summary.archive);
    expect(readdirSync(out)).toEqual([summary.archive]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    // Nothing clear, in the file or on stdout.
    const bytes = readFileSync(file);
    for (const clear of ["PGDMP-the-board", "LANDER-KEY", "ACCOUNT-TOKEN", "RAFT-SNAPSHOT", SEAL_KEY]) {
      expect(bytes.includes(Buffer.from(clear))).toBe(false);
      expect(packed.out).not.toContain(clear);
    }
    expect(packed.out).not.toContain(signing.privateLine);
    // The staged OpenBao and Secrets are gone; the dump is its step's to keep.
    expect(readdirSync(path.join(root, "work/stage"))).toEqual(["pg"]);
    expect(seen).toContain("POST /v1/auth/token/revoke-self");

    const stage = path.join(root, "import/stage");
    const unpacked = await run(["unpack", "--in", file, "--stage", stage, "--signing-key", signing.publicLine], {}, archivePrivate);
    expect(unpacked.err).toBe("");
    expect(unpacked.code).toBe(0);
    expect(JSON.parse(unpacked.out)).toMatchObject({ hub: "fixture", seal: "static", schema: "public", secrets: ["afk-hub-claude-accounts"] });
    expect(unpacked.out).not.toContain(archivePrivate);
    const read = (p: string) => readFileSync(path.join(stage, p), "utf8");
    expect(read("pg/store.dump")).toBe("PGDMP-the-board");
    expect(read("openbao/raft.snap")).toBe("RAFT-SNAPSHOT");
    expect(read("openbao/seal.key")).toBe(SEAL_KEY);
    expect(read("secrets/afk-hub-claude-accounts/fixture.token")).toBe("ACCOUNT-TOKEN");
    expect(read("home/products/acme.git/HEAD")).toBe("ref: refs/heads/main\n");
    expect(read("home/secrets/lander-signing-key")).toBe("LANDER-KEY");
  });

  it("leaves the server's one-shot calls' CLI logs out, keeping their folder's memory and other folders' logs (AFK-13539)", async () => {
    const { root, out, env } = pod();
    const packed = await run(["pack"], env);
    const stage = path.join(root, "import/stage");
    const unpacked = await run(["unpack", "--in", path.join(out, JSON.parse(packed.out).archive), "--stage", stage, "--signing-key", signing.publicLine], {}, archivePrivate);
    expect(unpacked.code).toBe(0);
    const projects = path.join(stage, "home/home/.claude/projects");
    expect(existsSync(path.join(projects, "-data-home/0f3e.jsonl"))).toBe(false);
    expect(existsSync(path.join(projects, "-data-home/0f3e/subagents/agent-1.jsonl"))).toBe(false);
    expect(readFileSync(path.join(projects, "-data-home/memory/MEMORY.md"), "utf8")).toBe("# memory");
    expect(readFileSync(path.join(projects, "-data-afk-products-acme/1a2b.jsonl"), "utf8")).toBe("A-SESSION-LOG");
  });

  it("refuses an archive signed by another hub, removing the stage it was given", async () => {
    const { out, env } = pod();
    const packed = await run(["pack"], env);
    const file = path.join(out, JSON.parse(packed.out).archive);
    const stage = path.join(scratch(), "stage");
    const r = await run(["unpack", "--in", file, "--stage", stage, "--signing-key", newSigningPair().publicLine], {}, archivePrivate);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/refused, and nothing was written: .*another hub signed it/);
    expect(() => readdirSync(stage)).toThrow();
  });
});

describe("move-archive signing-key (AFK-2636)", () => {
  it("puts a new signing pair's private half in OpenBao and prints only its public half, once", async () => {
    const path_ = "/v1/export/data/signing";
    const before = kv[path_];
    delete kv[path_];
    try {
      const r = await run(["signing-key"], {}, JSON.stringify({ addr, token: "s.root" }));
      expect(r.code).toBe(0);
      const held = (kv[path_] as any).data.data;
      expect(r.out.trim()).toBe(held.public);
      expect(r.out).not.toContain(held.private);
      expect(signingKeyRefusal(held.private, r.out.trim())).toBeNull();
      const again = await run(["signing-key"], {}, JSON.stringify({ addr, token: "s.root" }));
      expect(again.code).toBe(1);
      expect(again.err).toMatch(/already holds a signing key/);
      expect((kv[path_] as any).data.data.private).toBe(held.private);
    } finally {
      kv[path_] = before;
    }
  });
});


describe("move-archive's calls to OpenBao (AFK-8646)", () => {
  it("fail at once on an answer cut after its headers", async () => {
    const cutting = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json", "content-length": "64" });
        res.write('{"data":');
        setTimeout(() => res.socket?.destroy(), 50);
      });
    });
    await new Promise<void>((r) => cutting.listen(0, "127.0.0.1", r));
    try {
      const at = Date.now();
      const r = await run(["signing-key"], {}, JSON.stringify({ addr: `http://127.0.0.1:${(cutting.address() as AddressInfo).port}`, token: "s.root" }));
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/OpenBao GET export\/data\/signing: the answer broke off \(aborted\)/);
      expect(Date.now() - at).toBeLessThan(10_000);
    } finally {
      cutting.closeAllConnections();
      cutting.close();
    }
  });
});
