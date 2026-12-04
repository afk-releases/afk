import { spawn } from "node:child_process";
import { generateKeyPairSync, X509Certificate } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer as createHttpsServer, type Server } from "node:https";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { connect as tlsConnect, createSecureContext } from "node:tls";
import { execFileSync } from "node:child_process";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { EngineProcess } from "./kiro-engine";
import { caCertificate, leafCertificate, mintCallCa } from "./kiro-fence-ca";
import { FENCE_PROFILE_HEADER, FENCE_STAND_IN_KEY, fenceHosts, openKiroFence, profiled, queried } from "./kiro-fence";

const { createAccount } = await import("./store/bound/accounts");
const { createProduct } = await import("./store/bound/products");
const { setPool } = await import("./store/bound/pools");
const { pickAtLevel } = await import("./session-pick");
const { oneTurn } = await import("./one-turn");

/*
 * afk's own calls on a Kiro account that holds a sign-in (AFK-8031), on the
 * Security lead's decision 7 of plan 0b0fe3c7. Term 7.7's test drives the
 * fence with a stand-in kiro-cli: a child given exactly the environment and
 * arguments the hub gives kiro-cli, which reaches a stand-in for Kiro only
 * through the call's fence, trusting only the call's bundle. Kiro's stand-in
 * is an HTTPS server under a CA of the test's own, which the fence is given as
 * its roots, so the fence's own check of Kiro's certificate runs as it does
 * against the system roots.
 */

const REGION = "eu-central-1";
const [MANAGEMENT, RUNTIME] = fenceHosts(REGION);
const TOKEN = "aoaFixtureAccessTokenForTheFenceTest0123456789";
const PROFILE = "arn:aws:codewhisperer:eu-central-1:000000000000:profile/FENCEFIXTURE";
const AGENT = path.resolve(import.meta.dirname, "../../runner/kiro-scripted.mjs");

/** A CA of the test's own, standing in for a public root, and Kiro's two hosts' certificates under it. */
function kiroCa(hosts: string[]) {
  const ca = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const now = Date.now();
  const cert = caCertificate(ca.privateKey, ca.publicKey, hosts, now, 3_600_000);
  const leaves = new Map(
    hosts.map((h) => {
      const leaf = generateKeyPairSync("ec", { namedCurve: "P-256" });
      return [h, { cert: leafCertificate({ key: ca.privateKey, publicKey: ca.publicKey, name: cert.name }, leaf.publicKey, h, now, 3_600_000), key: leaf.privateKey.export({ type: "pkcs8", format: "pem" }) }];
    }),
  );
  return { pem: cert.pem, leaves };
}

interface Seen {
  sni: string;
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

/** Kiro's stand-in: answers every request with 200 and keeps what it was sent and the SNI it was sent under. */
let kiro: Server;
let kiroPort = 0;
const seen: Seen[] = [];
const kiroRoots = kiroCa([MANAGEMENT, RUNTIME]);

beforeAll(async () => {
  kiro = createHttpsServer(
    {
      SNICallback: (name, cb) => {
        const leaf = kiroRoots.leaves.get(name);
        cb(leaf ? null : new Error("no such host"), leaf ? createSecureContext(leaf) : undefined);
      },
    },
    (req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        seen.push({ sni: (req.socket as { servername?: string }).servername ?? "", method: req.method ?? "", path: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString() });
        res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
      });
    },
  );
  await new Promise<void>((r) => kiro.listen(0, "127.0.0.1", () => r()));
  kiroPort = (kiro.address() as AddressInfo).port;
});

afterAll(async () => {
  kiro.closeAllConnections();
  await new Promise<void>((r) => kiro.close(() => r()));
});

afterEach(() => {
  seen.length = 0;
  vi.restoreAllMocks();
});

const dialled: string[] = [];
/** The fence's way to Kiro's two hosts: the stand-in's port, whatever host it names. */
const dial = (host: string, port: number) => {
  dialled.push(`${host}:${port}`);
  return connect(kiroPort, "127.0.0.1");
};

/**
 * kiro-cli's network, as a script: through `HTTPS_PROXY` to the host named, TLS trusting `SSL_CERT_FILE` alone, one
 * request, and a JSON line of what came back. It is what a kiro-cli does with the environment the hub gives it.
 */
const NETWORK = `
import { connect } from "node:net";
import { connect as tls } from "node:tls";
import { readFileSync } from "node:fs";
const [host, sni, method, target, hostHeader, body] = JSON.parse(process.argv[2]);
const proxy = new URL(process.env.HTTPS_PROXY);
const s = connect(Number(proxy.port), proxy.hostname, () => s.write("CONNECT " + host + ":443 HTTP/1.1\\r\\nHost: " + host + ":443\\r\\n\\r\\n"));
let got = "";
const done = (r) => { process.stdout.write(JSON.stringify(r) + "\\n"); process.exit(0); };
s.once("data", (d) => {
  got = d.toString();
  if (!got.startsWith("HTTP/1.1 200")) return done({ connect: got.split("\\r\\n")[0] });
  const t = tls({ socket: s, servername: sni, ca: readFileSync(process.env.SSL_CERT_FILE, "utf8"), ALPNProtocols: ["http/1.1"] });
  t.on("error", (e) => done({ tls: e.code || "error" }));
  t.on("secureConnect", () => {
    const b = body ?? "";
    t.write(method + " " + target + " HTTP/1.1\\r\\nHost: " + hostHeader + "\\r\\nauthorization: Bearer " + process.env.KIRO_API_KEY + "\\r\\ntokentype: API_KEY\\r\\n" + FENCE_PROFILE + ": arn:aws:codewhisperer:us-east-1:111111111111:profile/OTHER\\r\\ncontent-type: application/json\\r\\ncontent-length: " + Buffer.byteLength(b) + "\\r\\nconnection: close\\r\\n\\r\\n" + b);
    let res = "";
    t.on("data", (c) => (res += c));
    t.on("end", () => done({ status: res.split("\\r\\n")[0], body: res.split("\\r\\n\\r\\n")[1] ?? "" }));
  });
});
s.on("error", (e) => done({ error: e.code }));
`.replace("FENCE_PROFILE", JSON.stringify(FENCE_PROFILE_HEADER));
const scriptDir = mkdtempSync(path.join(tmpdir(), "afk-fence-standin-"));
const NETWORK_FILE = path.join(scriptDir, "kiro-network.mjs");
writeFileSync(NETWORK_FILE, NETWORK);

type Ask = [host: string, sni: string, method: string, target: string, hostHeader: string, body?: string];
/** One request from the stand-in kiro-cli, with `env` as its environment. */
function fromKiroCli(env: Record<string, string>, ask: Ask): Promise<Record<string, string>> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [NETWORK_FILE, JSON.stringify(ask)], { env: env as NodeJS.ProcessEnv, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("error", reject);
    child.on("close", () => {
      try {
        resolve(JSON.parse(out.trim()));
      } catch {
        reject(new Error(`the stand-in said ${out}`));
      }
    });
  });
}

/** Every file under a directory, by path. */
function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? filesUnder(full) : [full];
  });
}

async function aSignedInKiro() {
  const tag = Math.random().toString(36).slice(2, 8);
  const file = path.join(mkdtempSync(path.join(tmpdir(), "afk-fence-signin-")), "secret.json");
  writeFileSync(file, JSON.stringify({ signIn: "true", clientId: "c", clientSecret: "s", refreshToken: "aorFixtureRefresh", idcRegion: "eu-west-2", startUrl: "https://fixture.awsapps.com/start", profileArn: PROFILE }), { mode: 0o600 });
  return await createAccount(`Signed in ${tag}`, file, {
    provider: "kiro",
    providerSettings: { region: REGION, creditPrice: 0.05, signIn: { startUrl: "https://fixture.awsapps.com/start", idcRegion: "eu-west-2", profileName: "Fixture seat", by: "p1", at: "2026-11-23T00:00:00.000Z" } },
    modelMap: { sonnet: "claude-sonnet-5.5", haiku: "claude-haiku-5.5" },
    holder: { id: "p1", name: "Holder" },
  });
}

const rubric = (steps: unknown[]) => `Classify the todo.\n\n\`\`\`afk-script\n${JSON.stringify(steps)}\n\`\`\`\n`;

describe("a one-turn call on a Kiro sign-in, through its fence (term 7.7)", () => {
  it("puts the token in for the account's two hosts alone, and kiro-cli's env, argv and files never hold it", async () => {
    const account = await aSignedInKiro();
    const logged: string[] = [];
    for (const stream of [process.stdout, process.stderr])
      vi.spyOn(stream, "write").mockImplementation(((chunk: unknown) => (logged.push(String(chunk)), true)) as typeof stream.write);
    const started: { env: Record<string, string>; args: string[] }[] = [];
    let network: Promise<Record<string, string>[]> = Promise.resolve([]);
    let home = "";
    let homeFiles: { name: string; text: string }[] = [];
    let bundle = { mode: 0, dirMode: 0, text: "", dirFiles: [] as string[] };
    dialled.length = 0;
    const said = await oneTurn(
      { call: "todo-kind", prompt: "What kind?", rubric: rubric([{ say: "KIND: product" }]), model: "sonnet", account },
      {
        accessToken: async () => TOKEN,
        roots: [kiroRoots.pem],
        dial,
        spawn: (_command, args, o) => {
          started.push({ env: o.env, args });
          // kiro-cli's network half, given what kiro-cli is given: its runtime and management calls, and a third host.
          const env = o.env as Record<string, string>;
          network = Promise.all([
            fromKiroCli(env, [RUNTIME, RUNTIME, "POST", "/generateAssistantResponse?profileArn=arn%3Aother&x=1", RUNTIME, '{"profileArn":"arn:other","conversationState":{"currentMessage":"hi"}}']),
            fromKiroCli(env, [MANAGEMENT, MANAGEMENT, "GET", "/getUsageLimits?origin=AI_EDITOR", `${MANAGEMENT}:443`]),
            fromKiroCli(env, ["app.kiro.dev", "app.kiro.dev", "POST", "/service/x", "app.kiro.dev", "{}"]),
          ]);
          // Its ACP half: afk's scripted agent, as the suite's Kiro calls run.
          return spawn(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", AGENT, ...args], { cwd: o.cwd, env: o.env as NodeJS.ProcessEnv, stdio: "pipe" }) as unknown as EngineProcess;
        },
        beforeRemove: async (h) => {
          home = h;
          await network;
          homeFiles = filesUnder(h).map((f) => ({ name: path.relative(h, f), text: readFileSync(f, "utf8") }));
          const file = started[0].env.SSL_CERT_FILE;
          bundle = { mode: statSync(file).mode & 0o777, dirMode: statSync(path.dirname(file)).mode & 0o777, text: readFileSync(file, "utf8"), dirFiles: readdirSync(path.dirname(file)) };
        },
      },
    );
    expect(said).toContain("KIND: product");
    const [runtime, management, third] = await network;

    // Kiro's runtime and management hosts were reached, over TLS of the fence's own with SNI, with the token put in.
    expect(runtime.status).toBe("HTTP/1.1 200 OK");
    expect(runtime.body).toContain('{"ok":true}');
    expect(management.status).toBe("HTTP/1.1 200 OK");
    // Both were sent at once, and the fence relays each tunnel on its own, so the stand-in records them in no set order.
    const rows = seen.map((s) => [s.sni, s.method, s.path]);
    expect(rows.toSorted((a, b) => a[0].localeCompare(b[0])), JSON.stringify(rows)).toEqual([
      [MANAGEMENT, "GET", "/getUsageLimits?origin=AI_EDITOR"],
      [RUNTIME, "POST", `/generateAssistantResponse?profileArn=${encodeURIComponent(PROFILE)}&x=1`],
    ]);
    for (const s of seen) {
      expect(s.headers.authorization).toBe(`Bearer ${TOKEN}`);
      expect(s.headers.tokentype).toBeUndefined();
      expect(s.headers[FENCE_PROFILE_HEADER]).toBe(PROFILE);
    }
    const generated = seen.find((s) => s.sni === RUNTIME)!;
    expect(generated.body).toBe(`{"profileArn":"${PROFILE}","conversationState":{"currentMessage":"hi"}}`);
    expect(generated.headers["content-length"]).toBe(String(Buffer.byteLength(generated.body)));
    // A third host gets nothing put in: it is refused at the CONNECT, and never dialled.
    expect(third).toEqual({ connect: "HTTP/1.1 403 Forbidden" });
    expect(dialled.every((d) => d === `${RUNTIME}:443` || d === `${MANAGEMENT}:443`)).toBe(true);

    // kiro-cli holds the stand-in: the token is in none of its env, its argv, its home's files or its bundle.
    const env = started[0].env;
    expect(env.KIRO_API_KEY).toBe(FENCE_STAND_IN_KEY);
    expect(JSON.stringify(env)).not.toContain(TOKEN);
    expect(started[0].args.join(" ")).not.toContain(TOKEN);
    expect(homeFiles.length).toBeGreaterThan(0);
    for (const f of [...homeFiles, { name: "bundle", text: bundle.text }]) expect(f.text, f.name).not.toContain(TOKEN);
    // No telemetry on a sign-in: the exporter's endpoint is the fence, which sends it nowhere.
    expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(env.HTTPS_PROXY);

    // The bundle is the system roots (here the test's) and the call's one CA, mode 600, alone in a directory of 700.
    expect(bundle.mode).toBe(0o600);
    expect(bundle.dirMode).toBe(0o700);
    expect(bundle.dirFiles).toEqual(["ca-bundle.pem"]);
    expect(bundle.text).not.toMatch(/PRIVATE KEY/);
    const certs = bundle.text.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
    expect(certs).toHaveLength(2);
    expect(certs[0]).toBe(kiroRoots.pem.trim());

    // Once the call ends, its bundle and home are gone, and the hub's log holds no token.
    expect(existsSync(env.SSL_CERT_FILE)).toBe(false);
    expect(existsSync(path.dirname(env.SSL_CERT_FILE))).toBe(false);
    expect(existsSync(home)).toBe(false);
    expect(logged.join("\n")).not.toContain(TOKEN);
    expect(logged.join("\n")).toContain(`todo-kind on ${account.name}: sonnet asked for`);
  });
});

describe("a sign-in's fence", () => {
  const withFence = async (roots: string[], run: (fence: Awaited<ReturnType<typeof openKiroFence>>) => Promise<void>) => {
    const fence = await openKiroFence(REGION, dial, { key: "never-sent", send: async () => ({ status: 200, body: Buffer.alloc(0) }) }, { token: TOKEN, profileArn: PROFILE, roots });
    try {
      await run(fence);
    } finally {
      await fence.close();
    }
  };
  const envOf = (fence: { url: string; certFile?: string }) => ({ PATH: process.env.PATH ?? "", HTTPS_PROXY: fence.url, SSL_CERT_FILE: fence.certFile ?? "", KIRO_API_KEY: FENCE_STAND_IN_KEY });

  it("checks the certificate Kiro presents against the roots it holds, and sends Kiro nothing it can't check", async () => {
    // Roots that never signed Kiro's stand-in: the fence's own TLS to it fails, and no request reaches it.
    const other = kiroCa([RUNTIME]);
    await withFence([other.pem], async (fence) => {
      const r = await fromKiroCli(envOf(fence), [RUNTIME, RUNTIME, "POST", "/x", RUNTIME, "{}"]);
      expect(r.status).toBe("HTTP/1.1 502 Bad Gateway");
      expect(seen).toHaveLength(0);
      // Logged by its code alone.
      expect(fence.failed).toEqual([expect.stringMatching(/^[A-Z_]+$/)]);
    });
  });

  it("puts nothing in where SNI or Host doesn't name the host kiro-cli asked for", async () => {
    await withFence([kiroRoots.pem], async (fence) => {
      // SNI naming the other host: no certificate is given, so the handshake fails.
      expect(await fromKiroCli(envOf(fence), [RUNTIME, MANAGEMENT, "GET", "/x", MANAGEMENT])).toEqual({ tls: expect.any(String) });
      // A Host naming another: refused, and nothing reaches Kiro.
      const r = await fromKiroCli(envOf(fence), [RUNTIME, RUNTIME, "GET", "/x", "app.kiro.dev"]);
      expect(r.status).toBe("HTTP/1.1 421 Misdirected Request");
      expect(seen).toHaveLength(0);
      expect(fence.failed).toContain("SNI_MISMATCH");
      expect(fence.refused).toContain("app.kiro.dev");
    });
  });

  it("says by its code alone where kiro-cli drops its tunnel mid-body, and leaves no rejection unhandled (rule 2.25)", async () => {
    await withFence([kiroRoots.pem], async (fence) => {
      const { port } = new URL(fence.url);
      await new Promise<void>((resolve, reject) => {
        const s = connect(Number(port), "127.0.0.1", () => s.write(`CONNECT ${RUNTIME}:443 HTTP/1.1\r\nHost: ${RUNTIME}:443\r\n\r\n`));
        s.once("data", () => {
          const t = tlsConnect({ socket: s, servername: RUNTIME, ca: readFileSync(fence.certFile ?? "", "utf8") });
          t.on("error", () => {});
          t.on("secureConnect", () => {
            // A body promised at 1,000 bytes, ten of them sent, then the tunnel gone: as when the call's bound kills kiro-cli.
            t.write(`POST /x HTTP/1.1\r\nHost: ${RUNTIME}\r\ncontent-type: application/json\r\ncontent-length: 1000\r\n\r\n{"a":"0123`);
            setTimeout(() => {
              t.destroy();
              s.destroy();
              resolve();
            }, 50);
          });
        });
        s.on("error", reject);
      });
      await vi.waitFor(() => expect(fence.failed).toContain("ECONNRESET"));
      for (const code of fence.failed) expect(code).toMatch(/^[A-Z_]+$/);
      expect(seen).toHaveLength(0);
    });
  });

  it("sends no telemetry on a sign-in, though given a key for it", async () => {
    await withFence([kiroRoots.pem], async (fence) => {
      const status = await fetch(`${fence.url}/v1/metrics`, { method: "POST", body: "{}" }).then((r) => r.status);
      expect(status).toBe(403);
    });
  });

  it("refuses an encoded body, a CBOR body and one that isn't one JSON object, in afk's words", async () => {
    await withFence([kiroRoots.pem], async (fence) => {
      const r = await fromKiroCli(envOf(fence), [RUNTIME, RUNTIME, "POST", "/x", RUNTIME, "[1,2]"]);
      expect(r.status).toBe("HTTP/1.1 400 Bad Request");
      expect(r.body).toContain("must be one JSON object");
      const q = await fromKiroCli(envOf(fence), [RUNTIME, RUNTIME, "GET", "/x?profile%41rn=a", RUNTIME]);
      expect(q.status).toBe("HTTP/1.1 400 Bad Request");
      expect(seen).toHaveLength(0);
    });
  });

  it("removes its bundle's directory at close, and never writes the CA's key", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-fence-dir-"));
    const fence = await openKiroFence(REGION, dial, undefined, { token: TOKEN, profileArn: PROFILE, roots: [kiroRoots.pem], dir });
    const callDir = path.dirname(fence.certFile ?? "");
    expect(filesUnder(dir).map((f) => path.relative(dir, f))).toEqual([path.join(path.basename(callDir), "ca-bundle.pem")]);
    expect(readFileSync(fence.certFile ?? "", "utf8")).not.toMatch(/PRIVATE KEY/);
    await fence.close();
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("a call's CA", () => {
  it("is constrained to the account's two hosts, lasts for the call alone and is minted afresh each call", () => {
    const now = Date.now();
    const a = mintCallCa([MANAGEMENT, RUNTIME], now);
    const b = mintCallCa([MANAGEMENT, RUNTIME], now);
    const ca = new X509Certificate(a.certPem);
    expect(ca.ca).toBe(true);
    expect(Date.parse(ca.validTo) - now).toBeLessThanOrEqual(10 * 60_000);
    expect(ca.fingerprint256).not.toBe(new X509Certificate(b.certPem).fingerprint256);
    expect(ca.publicKey.equals(new X509Certificate(b.certPem).publicKey)).toBe(false);
    const leaf = new X509Certificate(a.leaf(RUNTIME).certPem);
    expect(leaf.checkIssued(ca)).toBe(true);
    expect(leaf.verify(ca.publicKey)).toBe(true);
    expect(leaf.subjectAltName).toBe(`DNS:${RUNTIME}`);
    expect(() => a.leaf("app.kiro.dev")).toThrow("only its own hosts");
  });

  it("is taken by OpenSSL's strict checks, which refuse a name outside its constraints", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-fence-ca-"));
    const k = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const now = Date.now();
    const ca = caCertificate(k.privateKey, k.publicKey, [MANAGEMENT, RUNTIME], now, 600_000);
    const issuer = { key: k.privateKey, publicKey: k.publicKey, name: ca.name };
    writeFileSync(path.join(dir, "ca.pem"), ca.pem);
    for (const host of [RUNTIME, "app.kiro.dev", "runtime.us-east-1.kiro.dev", "evil.example.com"]) {
      writeFileSync(path.join(dir, `${host}.pem`), leafCertificate(issuer, generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey, host, now, 600_000));
    }
    const verify = (host: string) => {
      try {
        execFileSync("openssl", ["verify", "-x509_strict", "-CAfile", path.join(dir, "ca.pem"), path.join(dir, `${host}.pem`)], { cwd: dir, stdio: "pipe" });
        return "OK";
      } catch (e) {
        const out = e as { stdout?: Buffer; stderr?: Buffer };
        return `${out.stdout ?? ""}${out.stderr ?? ""}`;
      }
    };
    expect(verify(RUNTIME)).toBe("OK");
    for (const host of ["app.kiro.dev", "runtime.us-east-1.kiro.dev", "evil.example.com"]) expect(verify(host), host).toContain("permitted subtree violation");
  });

  it("is refused for a name outside its constraints by a TLS client that trusts it", async () => {
    const k = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const now = Date.now();
    const ca = caCertificate(k.privateKey, k.publicKey, [RUNTIME], now, 600_000);
    const leafKey = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const evil = leafCertificate({ key: k.privateKey, publicKey: k.publicKey, name: ca.name }, leafKey.publicKey, "evil.example.com", now, 600_000);
    const server = createHttpsServer({ cert: evil, key: leafKey.privateKey.export({ type: "pkcs8", format: "pem" }) }, (_q, s) => s.end());
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    try {
      const code = await new Promise<string>((resolve) => {
        const t = tlsConnect({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, servername: "evil.example.com", ca: ca.pem });
        t.on("secureConnect", () => (t.destroy(), resolve("connected")));
        t.on("error", (e: NodeJS.ErrnoException) => resolve(e.message));
      });
      expect(code).toMatch(/permitted subtree violation/);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

describe("a sign-in's rewrite, as the gateway's signInLua", () => {
  it("puts the profile first in one JSON object, keeping every other member as written", () => {
    expect(profiled('{"a":1,"profileArn":"x","b":{"c":[1,2]}}', PROFILE)).toBe(`{"profileArn":"${PROFILE}","a":1,"b":{"c":[1,2]}}`);
    expect(profiled("{}", PROFILE)).toBe(`{"profileArn":"${PROFILE}"}`);
    expect(profiled(' { "s": "a,\\"}" } ', PROFILE)).toBe(`{"profileArn":"${PROFILE}", "s": "a,\\"}" }`);
    expect(profiled("  ", PROFILE)).toBe("  ");
    for (const bad of ["[1]", '{"a":1} x', '{"a":1', "nope"]) expect(profiled(bad, PROFILE), bad).toBeNull();
  });

  it("replaces a profileArn query parameter with the account's, and refuses one spelled otherwise", () => {
    expect(queried("/x", PROFILE)).toBe("/x");
    expect(queried("/x?a=1&profileArn=o&b=2&profileArn=p", PROFILE)).toBe(`/x?a=1&profileArn=${encodeURIComponent(PROFILE)}&b=2`);
    expect(queried("/x?profile%41rn=o", PROFILE)).toBeNull();
  });
});

describe("afk's own calls on a pool holding a sign-in", () => {
  it("take a sign-in account as they take a key: the pick passes nothing over", async () => {
    const signedIn = await aSignedInKiro();
    const product = await createProduct(`Own calls ${Math.random().toString(36).slice(2, 8)}`);
    await setPool({ kind: "product", id: product.id }, [{ accountId: signedIn.id }]);
    const pick = await pickAtLevel({ kind: "product", id: product.id }, { model: "sonnet" });
    expect(pick.account?.id).toBe(signedIn.id);
    expect(pick.passed).toEqual([]);
  });
});
