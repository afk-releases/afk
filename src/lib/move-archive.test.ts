import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  archiveName,
  checkPayload,
  newSigningPair,
  oneTurnLogs,
  partialWriter,
  prune,
  publicLine,
  seal,
  signingKeyRefusal,
  unpack,
  verifyArchive,
} from "./move-archive";

// The move archive (AFK-2636): what the import refuses, and that a refusal writes nothing.

const dirs: string[] = [];
const scratch = () => {
  const d = mkdtempSync(path.join(tmpdir(), "move-archive-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 3 });
});

// The proof's keys: throwaway pairs, made here and gone with the test.
function archivePair() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { privateLine: (privateKey.export({ format: "der", type: "pkcs8" }) as Buffer).toString("base64"), publicLine: publicLine(publicKey) };
}
const archive = archivePair();
const hub = newSigningPair();

// A tar written by hand, so an entry can be what no tar program writes.
type E = { name: string; type?: string; body?: string; link?: string };
function header(name: string, type: string, size: number, link = ""): Buffer {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, "utf8");
  h.write(type === "5" ? "0000755\0" : "0000644\0", 100);
  h.write("0001750\0", 108);
  h.write("0001750\0", 116);
  h.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  h.write("15000000000\0", 136);
  h.write("        ", 148);
  h.write(type, 156);
  h.write(link, 157, 100, "utf8");
  h.write("ustar\0", 257);
  h.write("00", 263);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return h;
}
function tar(entries: E[]): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    const body = Buffer.from(e.body ?? "");
    if (Buffer.byteLength(e.name) > 100) {
      const long = Buffer.from(`${e.name}\0`);
      parts.push(header("././@LongLink", "L", long.length), long, Buffer.alloc((512 - (long.length % 512)) % 512));
    }
    const carries = ["0", "x", "g"].includes(e.type ?? "0");
    parts.push(header(e.name.slice(0, 100), e.type ?? "0", carries ? body.length : 0, e.link ?? ""));
    if (carries) parts.push(body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

const GOOD: E[] = [
  { name: "pg/", type: "5" },
  { name: "pg/store.dump", body: "PGDMP" },
  { name: "openbao/raft.snap", body: "SNAP" },
  { name: "home/", type: "5" },
  { name: `home/products/acme/${"deep/".repeat(30)}README.md`, body: "# acme" },
  { name: "home/products/acme/latest", type: "2", link: "README.md" },
  // A link to a link, each inside its root, is fine.
  { name: "home/products/current", type: "2", link: "acme" },
  { name: "home/current", type: "2", link: "products/current" },
];
// A pax record, as tar writes one: its length, a space, key=value and a newline.
const record = (key: string, value: string) => {
  const rest = ` ${key}=${value}\n`;
  let len = rest.length + 1;
  while (`${len}${rest}`.length !== len) len++;
  return `${len}${rest}`;
};

async function write(entries: E[] | Buffer, o: { signingKey?: string; archiveKey?: string; format?: "afk-move/1" } = {}) {
  const file = path.join(scratch(), "fixture.afkmove");
  const w = partialWriter(file);
  const manifest = await seal(Readable.from([Buffer.isBuffer(entries) ? entries : tar(entries)]), w.out, {
    archiveKey: o.archiveKey ?? archive.publicLine,
    signingKey: o.signingKey ?? hub.privateLine,
    hub: "fixture",
    seal: "static",
    schema: "public",
    secrets: [],
    ...(o.format ? { format: o.format } : {}),
  });
  w.done();
  return { file, manifest };
}

const unpackInto = (file: string, signingPublic = hub.publicLine, archivePrivate = archive.privateLine) => {
  const stage = scratch();
  return { stage, run: unpack(file, { signingPublic, archivePrivate, stage }) };
};

describe("the move archive (AFK-2636)", () => {
  it("unpacks what it sealed, file for file, and is written mode 600", async () => {
    const { file, manifest } = await write(GOOD);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(manifest).toMatchObject({ format: "afk-move/2", hub: "fixture", cipher: "aes-256-ctr", seal: "static" });
    expect(JSON.stringify(manifest)).not.toContain(archive.privateLine);
    const { stage, run } = unpackInto(file);
    expect((await run).entries).toBe(GOOD.length);
    expect(readFileSync(path.join(stage, "pg/store.dump"), "utf8")).toBe("PGDMP");
    expect(readFileSync(path.join(stage, `home/products/acme/${"deep/".repeat(30)}README.md`), "utf8")).toBe("# acme");
  });

  it("still unpacks an afk-move/1 archive, whose tar isn't gzipped, file for file (AFK-13539)", async () => {
    const { file, manifest } = await write(GOOD, { format: "afk-move/1" });
    expect(manifest.format).toBe("afk-move/1");
    expect(manifest.payloadBytes).toBe(tar(GOOD).length);
    const { stage, run } = unpackInto(file);
    expect((await run).entries).toBe(GOOD.length);
    expect(readFileSync(path.join(stage, "pg/store.dump"), "utf8")).toBe("PGDMP");
    expect(readFileSync(path.join(stage, `home/products/acme/${"deep/".repeat(30)}README.md`), "utf8")).toBe("# acme");
  });

  it("gzips the tar before sealing it: a transcript's repeated lines take a fraction of their size (AFK-13539)", async () => {
    const transcript = '{"type":"assistant","message":{"role":"assistant","content":"a line of a session"}}\n'.repeat(2000);
    const entries = [{ name: "home/afk/cells/transcripts/s1/c1.jsonl", body: transcript }];
    const { file, manifest } = await write(entries);
    expect(manifest.payloadBytes).toBeLessThan(tar(entries).length / 10);
    const { stage, run } = unpackInto(file);
    await run;
    expect(readFileSync(path.join(stage, "home/afk/cells/transcripts/s1/c1.jsonl"), "utf8")).toBe(transcript);
  });

  it("never holds the clear payload: the tar's bytes aren't in the file", async () => {
    const { file } = await write([{ name: "home/secret.txt", body: "the-clear-words-of-a-client" }]);
    expect(readFileSync(file).includes(Buffer.from("the-clear-words-of-a-client"))).toBe(false);
  });

  describe("refuses, writing nothing", () => {
    const refused = async (file: string, why: RegExp, signingPublic?: string, archivePrivate?: string) => {
      const { stage, run } = unpackInto(file, signingPublic, archivePrivate);
      await expect(run).rejects.toThrow(why);
      expect(readdirSync(stage)).toEqual([]);
    };

    it.each<[string, E[]]>([
      ["a ../ entry", [{ name: "home/../../etc/passwd", body: "x" }]],
      ["a ../ entry in a long name", [{ name: `home/${"a/".repeat(60)}../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../../x`, body: "x" }]],
      ["an absolute entry", [{ name: "/etc/passwd", body: "x" }]],
      ["an entry outside every root", [{ name: "etc/passwd", body: "x" }]],
      ["a symlink out of its root", [{ name: "home/escape", type: "2", link: "../../etc" }]],
      ["an absolute symlink", [{ name: "home/escape", type: "2", link: "/etc" }]],
      ["an entry through a symlink", [{ name: "home/inner", type: "2", link: "products" }, { name: "home/inner/x", body: "x" }]],
      ["an entry through a symlink that comes after it", [{ name: "home/later/x", body: "x" }, { name: "home/later", type: "2", link: "products" }]],
      ["a chain of symlinks out of its root", [{ name: "home/l1", type: "2", link: "." }, { name: "home/l3", type: "2", link: "l1/l1/../../etc" }]],
      ["a symlink's .. stepping back from a link", [{ name: "home/l1", type: "2", link: "." }, { name: "home/l2", type: "2", link: "l1/.." }]],
      ["a chain whose link comes after the one through it", [{ name: "home/l3", type: "2", link: "l1/l1/../../etc" }, { name: "home/l1", type: "2", link: "." }]],
      ["a hard link through a symlink", [{ name: "home/l1", type: "2", link: "." }, { name: "home/pw", type: "1", link: "home/l1/products/acme/latest" }]],
      ["a pax sparse name tar would read and this doesn't", [{ name: "./PaxHeaders/x", type: "x", body: record("GNU.sparse.name", "../../etc/passwd") }, { name: "home/x", body: "x" }]],
      ["a global pax path", [{ name: "./PaxHeaders/g", type: "g", body: record("path", "../etc/passwd") }]],
      ["a hard link to another root", [{ name: "home/pw", type: "1", link: "openbao/raft.snap" }]],
      ["a device", [{ name: "home/dev", type: "3" }]],
    ])("%s", async (_what, entries) => {
      const { file } = await write([...GOOD, ...entries]);
      await refused(file, /entry|symlink|hard link|neither|pax/);
    });

    it("a pax size that hides entries inside a file's data", async () => {
      // tar takes the pax size, 0, and reads home/a's 1024 bytes as two more headers: links out of the volume.
      const pax = Buffer.from(record("size", "0"));
      const hidden = Buffer.concat([header("home/evil", "2", 0, "/etc"), header("home/evil2", "2", 0, "../../../tmp")]);
      const raw = Buffer.concat([
        header("home/", "5", 0),
        header("./PaxHeaders/a", "x", pax.length), pax, Buffer.alloc(512 - pax.length),
        header("home/a", "0", hidden.length), hidden,
        Buffer.alloc(1024),
      ]);
      const { file } = await write(raw);
      await refused(file, /symlink|cut short|checksum|entry/);
    });

    it.each<[string, Buffer]>([
      ["a pax size that isn't decimal", Buffer.from(record("size", "0x10"))],
      ["a pax key tar reads and this doesn't", Buffer.from(record("GNU.sparse.size", "4"))],
      ["a pax key nobody listed", Buffer.from(record("SCHILY.realsize", "4"))],
    ])("%s", async (_what, pax) => {
      const raw = Buffer.concat([header("./PaxHeaders/x", "x", pax.length), pax, Buffer.alloc(512 - pax.length), header("home/x", "0", 0), Buffer.alloc(1024)]);
      const { file } = await write(raw);
      await refused(file, /pax/);
    });

    // tar lets a pax name beat a GNU long one in either order; an entry carrying both is refused.
    const extended = (type: string, body: Buffer) => [header("././@LongLink", type, body.length), body, Buffer.alloc((512 - (body.length % 512)) % 512)];
    const dirs = [header("home/", "5", 0), header("home/a/", "5", 0), header("home/a/b/", "5", 0)];
    it.each<[string, Buffer[]]>([
      ["a pax path ahead of a GNU long name", [...extended("x", Buffer.from(record("path", "home/l1"))), ...extended("L", Buffer.from("home/a/b/ok\0")), header("home/a/b/x", "2", 0, "../../x")]],
      ["a pax linkpath ahead of a GNU long link", [...extended("x", Buffer.from(record("linkpath", "../../../../etc"))), ...extended("K", Buffer.from("../x\0")), header("home/a/b/ln", "2", 0, "x")]],
      ["a GNU long name ahead of a pax path", [...extended("L", Buffer.from("home/a/b/ok\0")), ...extended("x", Buffer.from(record("path", "home/l1"))), header("home/a/b/x", "2", 0, "../../x")]],
      ["two GNU long names", [...extended("L", Buffer.from("home/a/one\0")), ...extended("L", Buffer.from("home/a/two\0")), header("home/a/x", "0", 0)]],
      ["two pax headers", [...extended("x", Buffer.from(record("mtime", "1"))), ...extended("x", Buffer.from(record("path", "home/a/y"))), header("home/a/x", "0", 0)]],
      ["one entry twice", [header("home/a/x", "0", 0), header("home/a/x", "2", 0, "../b")]],
      ["an extended header with no entry after it", [...extended("x", Buffer.from(record("path", "home/a/z")))]],
    ])("%s", async (_what, parts) => {
      const { file } = await write(Buffer.concat([...dirs, ...parts, Buffer.alloc(1024)]));
      await refused(file, /long name|two '|twice|cut short/);
    });

    it("a link that claims data", async () => {
      const raw = Buffer.concat([header("home/l", "2", 512, "x"), Buffer.alloc(512), Buffer.alloc(1024)]);
      const { file } = await write(raw);
      await refused(file, /claims data/);
    });

    it("a tampered payload", async () => {
      const { file } = await write(GOOD);
      const bytes = readFileSync(file);
      bytes[20] ^= 0x01;
      writeFileSync(file, bytes);
      await refused(file, /doesn't match its signed hash/);
    });

    it("a tampered manifest", async () => {
      const { file } = await write(GOOD);
      const bytes = readFileSync(file);
      const at = bytes.lastIndexOf(Buffer.from('"hub":"fixture"'));
      bytes.write('"hub":"fixturf"', at);
      writeFileSync(file, bytes);
      await refused(file, /signature doesn't verify/);
    });

    it("one signed by another hub", async () => {
      const other = newSigningPair();
      const { file } = await write(GOOD, { signingKey: other.privateLine });
      await refused(file, /another hub signed it/);
    });

    it("an unsigned one", async () => {
      const { file } = await write(GOOD);
      const bytes = readFileSync(file);
      const sLen = bytes.readUInt32BE(bytes.length - 4);
      const mLen = bytes.readUInt32BE(bytes.length - 8);
      const trailer = Buffer.alloc(8);
      trailer.writeUInt32BE(mLen, 0);
      writeFileSync(file, Buffer.concat([bytes.subarray(0, bytes.length - 8 - sLen), trailer]));
      await refused(file, /unsigned/);
    });

    it("one cut short", async () => {
      const { file } = await write(GOOD);
      writeFileSync(file, readFileSync(file).subarray(0, 40));
      await refused(file, /signature|malformed|isn't an afk move archive|cut short/);
    });

    it("an archive key that isn't the one it was written to", async () => {
      const { file } = await write(GOOD);
      await refused(file, /isn't the one this archive was written to/, undefined, archivePair().privateLine);
    });
  });

  it("honours a pax size over the header's, as tar does", async () => {
    const pax = Buffer.from(record("size", "5"));
    const raw = Buffer.concat([
      header("./PaxHeaders/sized", "x", pax.length), pax, Buffer.alloc(512 - pax.length),
      header("home/sized", "0", 0), Buffer.from("hello"), Buffer.alloc(507),
      Buffer.alloc(1024),
    ]);
    const { file } = await write(raw);
    const { stage, run } = unpackInto(file);
    expect((await run).entries).toBe(1);
    expect(readFileSync(path.join(stage, "home/sized"), "utf8")).toBe("hello");
  });

  it("verifies without the archive key, decrypting nothing", async () => {
    const { file } = await write(GOOD);
    await expect(verifyArchive(file, hub.publicLine)).resolves.toMatchObject({ hub: "fixture" });
  });

  it("checks a tar the system's tar program wrote", async () => {
    const { execFileSync } = await import("node:child_process");
    const root = scratch();
    execFileSync("sh", ["-c", `mkdir -p "${root}/home/a" && echo hi > "${root}/home/a/b" && ln -s b "${root}/home/a/c"`], { cwd: root });
    const out = execFileSync("tar", ["-c", "-f", "-", "-C", root, "home"], { cwd: root, env: { ...process.env, COPYFILE_DISABLE: "1" } });
    await expect(checkPayload(Readable.from([out]))).resolves.toBeGreaterThanOrEqual(3);
  });

  it("matches the signing key in OpenBao to the one the values name", () => {
    expect(signingKeyRefusal(hub.privateLine, hub.publicLine)).toBeNull();
    expect(signingKeyRefusal(hub.privateLine, newSigningPair().publicLine)).toMatch(/isn't the one export.signingKey names/);
  });
});

describe("the nightly export's folder (AFK-2636)", () => {
  it("keeps the last seven of eight, and nothing else is touched", () => {
    const dir = scratch();
    const names = Array.from({ length: 8 }, (_, i) => archiveName("local", new Date(Date.UTC(2026, 9, 20 + i, 3, 0, 0))));
    for (const n of [...names, "local-20261019T030000Z.afkmove.partial", "other-20261001T030000Z.afkmove", "notes.txt"]) writeFileSync(path.join(dir, n), "");
    expect(prune(dir, "local", 7).sort()).toEqual([names[0], "local-20261019T030000Z.afkmove.partial"].sort());
    expect(readdirSync(dir).sort()).toEqual([...names.slice(1), "notes.txt", "other-20261001T030000Z.afkmove"].sort());
  });

  it("names an archive by its hub and UTC second", () => {
    expect(archiveName("local", new Date("2026-10-30T03:00:05.123Z"))).toBe("local-20261030T030005Z.afkmove");
  });
});

describe("the one-shot calls' CLI logs an export leaves out (AFK-13539)", () => {
  it("names the logs of Claude Code run in the server's home, as the volume's tar names them", () => {
    expect(oneTurnLogs("/data/home", "/data")).toBe("./home/.claude/projects/-data-home/*.jsonl");
  });

  it("names none where the server's home isn't on the volume", () => {
    expect(oneTurnLogs("/home/node", "/data")).toBeNull();
    expect(oneTurnLogs("/data", "/data")).toBeNull();
  });
});
