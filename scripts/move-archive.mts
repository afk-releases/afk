/**
 * An installation's move archive (AFK-2636, `src/lib/move-archive.ts`), the
 * command its pods run: seed/move-archive.mjs in the hub image. Nothing here
 * is run by hand; `deploy/hub/export.sh` and `deploy/hub/import.sh` drive it.
 *
 *   pack                 the export Job's step (deploy/hub/chart/templates/export.yaml):
 *                        signs in to OpenBao as role `export`, reads its signing key and
 *                        (on a static seal) the seal's key, snapshots it, and seals
 *                        pg/, openbao/, secrets/ and the hub's home into one archive,
 *                        gzipped, less the server's one-shot calls' CLI logs
 *   unpack               the import pod's: the archive key's private half on stdin;
 *                        verifies, checks every entry, then extracts into --stage
 *   signing-key          beside the server, for export.sh --new-keys: {addr, token} on
 *                        stdin; writes a new signing pair's private half to OpenBao
 *                        and prints only its public half
 *   bao-restore          the import pod's: {addr, token} on stdin; force-restores
 *                        --snapshot into OpenBao
 *
 * stdout carries only public halves and manifests' summaries, never a key,
 * a token or a byte of what an archive holds.
 */
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import path from "node:path";
import { PassThrough } from "node:stream";
import { parseArgs } from "node:util";

const HELP = `usage: move-archive pack | unpack --in <file> --stage <dir> --signing-key <public half> | signing-key | bao-restore --snapshot <file>

pack:        in the export Job, from its environment: seals the hub into AFK_EXPORT_OUT
unpack:      in the import pod: reads the archive key's private half from stdin
signing-key: beside the server: reads {addr, token} from stdin, prints the new public half
bao-restore: in the import pod: reads {addr, token} from stdin, force-restores the snapshot`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    help: { type: "boolean", short: "h" },
    in: { type: "string" },
    stage: { type: "string" },
    "signing-key": { type: "string" },
    snapshot: { type: "string" },
  },
});
const [command] = positionals;
if (values.help || !["pack", "unpack", "signing-key", "bao-restore"].includes(command ?? "")) {
  console.log(HELP);
  process.exit(values.help ? 0 : 2);
}

const archive = await import("../src/lib/move-archive");
// A KV mount of their own, which afk's server's policy (afk/) never reaches.
const SIGNING = "export/data/signing";
const SEAL = "export/data/seal";

function fail(why: string): never {
  console.error(`move-archive: ✗ ${why}`);
  process.exit(1);
}

async function stdin(): Promise<string> {
  const parts: Buffer[] = [];
  for await (const c of process.stdin) parts.push(c as Buffer);
  return Buffer.concat(parts).toString("utf8").trim();
}

interface Bao {
  addr: string;
  token?: string;
  ca?: Buffer;
}

/** One call to OpenBao: its JSON, null on a 404 where `ok404`, or the raw body with `raw`. */
function bao(b: Bao, method: string, p: string, o: { body?: unknown; raw?: boolean; ok404?: boolean; file?: string } = {}): Promise<any> {
  return new Promise((resolve, reject) => {
    const url = new URL(`/v1/${p}`, b.addr);
    const request = url.protocol === "http:" ? httpRequest : httpsRequest;
    const req = request(
      url,
      { method, ca: b.ca, headers: { ...(b.token ? { "X-Vault-Token": b.token } : {}), ...(o.file ? { "Content-Length": statSync(o.file).size } : {}) }, timeout: 600_000 },
      (res) => {
        const parts: Buffer[] = [];
        // A cut answer raises no error on the request (AFK-8646): a short snapshot never reads as whole.
        res.on("error", (e) => reject(new Error(`OpenBao ${method} ${p}: the answer broke off (${e.message})`)));
        res.on("data", (c: Buffer) => parts.push(c));
        res.on("end", () => {
          const data = Buffer.concat(parts);
          const code = res.statusCode ?? 0;
          if (code === 404 && o.ok404) return resolve(null);
          // A path and a status alone: an error body can echo what was sent.
          if (code >= 300) return reject(new Error(`OpenBao ${method} ${p}: HTTP ${code}`));
          resolve(o.raw ? data : data.length ? JSON.parse(data.toString("utf8")) : {});
        });
      },
    );
    // Node only emits the timeout, so a silent OpenBao would hold the call without this.
    req.on("timeout", () => req.destroy(new Error(`OpenBao ${method} ${p}: no answer within 10 minutes`)));
    req.on("error", reject);
    if (o.file) {
      createReadStream(o.file).pipe(req);
    } else req.end(o.body === undefined ? undefined : JSON.stringify(o.body));
  });
}

const env = (name: string, dflt?: string) => {
  const v = process.env[name] ?? dflt;
  if (v === undefined || v === "") fail(`${name} isn't set`);
  return v;
};

async function pack(): Promise<void> {
  const archiveKey = process.env.AFK_EXPORT_ARCHIVE_KEY ?? "";
  const signingPublic = process.env.AFK_EXPORT_SIGNING_KEY ?? "";
  // An unattended export needs both public halves, and never a private one the Admin holds.
  if (!archiveKey || !signingPublic) fail("refused: export.archiveKey and export.signingKey must both be set, from export.sh --new-keys");
  const hub = env("AFK_EXPORT_HUB");
  const sealKind = env("AFK_EXPORT_SEAL", "static");
  if (sealKind !== "static" && sealKind !== "kms") fail(`AFK_EXPORT_SEAL is static or kms, not ${sealKind}`);
  const schema = env("AFK_EXPORT_SCHEMA");
  const out = env("AFK_EXPORT_OUT");
  const keep = Number(process.env.AFK_EXPORT_KEEP ?? "7");
  const hold = Number(process.env.AFK_EXPORT_HOLD ?? "0");
  const stage = env("AFK_EXPORT_STAGE", "/work/stage");
  const home = env("AFK_EXPORT_HOME", "/data");
  const secretsDir = process.env.AFK_EXPORT_SECRETS_DIR ?? "/secrets";
  const b: Bao = {
    addr: env("BAO_ADDR", "https://openbao.openbao.svc.cluster.local:8200"),
    ca: process.env.BAO_CACERT ? readFileSync(process.env.BAO_CACERT) : undefined,
  };
  if (!existsSync(path.join(stage, "pg", "store.dump"))) fail("the store's dump isn't there: its step didn't run");

  const jwt = readFileSync(env("BAO_JWT_FILE", "/var/run/secrets/openbao/token"), "utf8").trim();
  const login = await bao(b, "POST", "auth/kubernetes/login", { body: { role: env("BAO_ROLE", "export"), jwt } });
  b.token = login.auth.client_token;
  try {
    const signing = await bao(b, "GET", SIGNING, { ok404: true });
    if (!signing?.data?.data?.private) fail("refused: OpenBao holds no signing key (export/signing): run export.sh --new-keys");
    const refusal = archive.signingKeyRefusal(signing.data.data.private, signingPublic);
    if (refusal) fail(`refused: ${refusal}`);
    mkdirSync(path.join(stage, "openbao"), { recursive: true, mode: 0o700 });
    if (sealKind === "static") {
      const sealKey = await bao(b, "GET", SEAL, { ok404: true });
      if (!sealKey?.data?.data?.key) fail("refused: OpenBao holds no copy of its static seal's key (export/seal): run export.sh --new-keys");
      writeFileSync(path.join(stage, "openbao", "seal.key"), sealKey.data.data.key, { mode: 0o600 });
    }
    writeFileSync(path.join(stage, "openbao", "raft.snap"), await bao(b, "GET", "sys/storage/raft/snapshot", { raw: true }), { mode: 0o600 });

    // The hub's own Secrets, each mounted at <secretsDir>/<name>: their keys' files, not the mount's ..data links.
    const carried: string[] = [];
    if (existsSync(secretsDir)) {
      for (const name of readdirSync(secretsDir)) {
        const from = path.join(secretsDir, name);
        const keys = readdirSync(from).filter((k) => !k.startsWith(".."));
        if (!keys.length) continue;
        mkdirSync(path.join(stage, "secrets", name), { recursive: true, mode: 0o700 });
        for (const k of keys) copyFileSync(path.join(from, k), path.join(stage, "secrets", name, k));
        carried.push(name);
      }
    }
    mkdirSync(path.join(stage, "secrets"), { recursive: true, mode: 0o700 });

    // The staged roots, then the home volume as home/: only names starting
    // `.` are renamed, which the staged roots' never do, and symlinks' targets
    // are left as they are. GNU tar's --transform in the image, bsdtar's -s
    // elsewhere, which takes it only before the first name.
    const gnu = await new Promise<boolean>((resolve) => {
      const v = spawn("tar", ["--version"], { stdio: ["ignore", "pipe", "ignore"] });
      let text = "";
      v.stdout.on("data", (d: Buffer) => (text += d.toString()));
      v.on("close", () => resolve(text.includes("GNU")));
      v.on("error", () => resolve(false));
    });
    // The server's one-shot calls' CLI logs stay out (AFK-13539): the chart's HOME, on the volume it mounts at /data.
    const logs = archive.oneTurnLogs(process.env.AFK_EXPORT_SERVER_HOME ?? "/data/home", process.env.AFK_EXPORT_SERVER_MOUNT ?? "/data");
    const tar = spawn(
      "tar",
      ["-c", "-f", "-", "--format=pax", ...(logs ? ["--exclude", logs] : []), ...(gnu ? ["--transform", "s,^\\.,home,S"] : ["-s", ",^\\.,home,S"]), "-C", stage, "pg", "openbao", "secrets", "-C", home, "."],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    // Piped at once: on Node 24.22 a child's stdout nobody reads before it exits loses its data.
    const payload = tar.stdout.pipe(new PassThrough({ highWaterMark: 1 << 20 }));
    let err = "";
    tar.stderr.on("data", (d: Buffer) => (err += d.toString()));
    const exited = new Promise<number>((resolve) => tar.on("close", (code) => resolve(code ?? 1)));
    const name = archive.archiveName(hub, new Date());
    mkdirSync(out, { recursive: true });
    const file = path.join(out, name);
    const w = archive.partialWriter(file);
    const manifest = await archive.seal(payload, w.out, {
      archiveKey,
      signingKey: signing.data.data.private,
      hub,
      seal: sealKind,
      schema,
      secrets: carried,
    });
    // 1 is GNU tar's "a file changed as it was read": the home volume is live, and the store's dump came first.
    const code = await exited;
    if (code !== 0 && code !== 1) {
      rmSync(`${file}.partial`, { force: true });
      fail(`tar couldn't read what it seals (exit ${code}): ${err.trim().split("\n").slice(-3).join("; ").slice(0, 300)}`);
    }
    w.done();
    chmodSync(file, 0o600);
    const gone = archive.prune(out, hub, keep);
    console.log(JSON.stringify({ archive: name, bytes: statSync(file).size, hub, createdAt: manifest.createdAt, seal: manifest.seal, secrets: carried, pruned: gone }));

    if (hold > 0) {
      // export.sh fetches it, then marks it fetched; the staged copy goes either way.
      const deadline = Date.now() + hold * 1000;
      while (Date.now() < deadline && !existsSync(`${file}.fetched`)) await new Promise((r) => setTimeout(r, 2000));
      rmSync(file, { force: true });
      rmSync(`${file}.fetched`, { force: true });
    }
  } finally {
    rmSync(path.join(stage, "openbao"), { recursive: true, force: true });
    rmSync(path.join(stage, "secrets"), { recursive: true, force: true });
    await bao(b, "POST", "auth/token/revoke-self").catch(() => {});
  }
}

async function unpack(): Promise<void> {
  const file = values.in ?? fail("--in names the archive");
  const stage = values.stage ?? fail("--stage names where it goes");
  const signingPublic = values["signing-key"] ?? fail("--signing-key is the exporting hub's public half");
  const archivePrivate = await stdin();
  if (!archivePrivate) fail("the archive key's private half comes on stdin");
  mkdirSync(stage, { recursive: true, mode: 0o700 });
  if (readdirSync(stage).length) fail(`${stage} isn't empty`);
  try {
    const { manifest, entries } = await archive.unpack(file, { signingPublic, archivePrivate, stage });
    console.log(JSON.stringify({ hub: manifest.hub, createdAt: manifest.createdAt, seal: manifest.seal, schema: manifest.schema, secrets: manifest.secrets, entries }));
  } catch (e) {
    rmSync(stage, { recursive: true, force: true });
    fail(`refused, and nothing was written: ${(e as Error).message}`);
  }
}

async function signingKey(): Promise<void> {
  const b = JSON.parse(await stdin()) as { addr: string; token: string; ca?: string };
  const conn: Bao = { addr: b.addr, token: b.token, ca: b.ca ? readFileSync(b.ca) : undefined };
  if (await bao(conn, "GET", SIGNING, { ok404: true })) fail("OpenBao already holds a signing key (export/signing): nothing was made");
  const pair = archive.newSigningPair();
  await bao(conn, "POST", SIGNING, { body: { data: { private: pair.privateLine, public: pair.publicLine } } });
  console.log(pair.publicLine);
}

async function baoRestore(): Promise<void> {
  const snapshot = values.snapshot ?? fail("--snapshot names the raft snapshot");
  const b = JSON.parse(await stdin()) as { addr: string; token: string; ca?: string };
  await bao({ addr: b.addr, token: b.token, ca: b.ca ? readFileSync(b.ca) : undefined }, "POST", "sys/storage/raft/snapshot-force", { file: snapshot, raw: true });
  console.log("restored");
}

try {
  if (command === "pack") await pack();
  else if (command === "unpack") await unpack();
  else if (command === "signing-key") await signingKey();
  else await baoRestore();
} catch (e) {
  fail((e as Error).message);
}
