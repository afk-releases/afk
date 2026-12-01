import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { connect as tlsConnect } from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { certKey, GATEWAY, REVOKED_FILE, renderGateway, type EgressEntry, type GatewayOrders } from "./gateway.mts";
import { ownHeap } from "./gateway.fixture.ts";
import { BASE_LIST } from "../src/lib/gateway/base-list.ts";
import { ciSpec } from "../src/lib/gateway/allow-list.ts";
import { fixtureWriterEntry } from "../src/lib/gateway/fixture-writer.ts";
import { joinHosts, readEntries, readOverflow } from "../src/lib/gateway/read-entries.ts";
import { unreviewedVariant } from "../src/lib/gateway/orders.ts";
import { placeholderFor } from "../src/lib/gateway/launch.ts";

/*
 * AFK-9815: the gateway's own Envoy carrying one entry each for github.com and
 * api.github.com, joined from the base list's read-only rules, Reading CI's,
 * a steps lease's fixture writer and two read uses of a client's, as the
 * hub's orders join them (`read-entries.ts`). Each key goes in on its own
 * paths and nowhere else, each pair of sources still working beside the
 * other; a push and GraphQL are refused; a fenced repo, a search naming
 * another owner and a check's request go out with no key; and a pod's
 * stand-in Authorization never reaches GitHub. The upstream of both hosts is
 * a stand-in that records what reached it.
 *
 * It needs the gateway's Envoy (v1.39.4) as a binary, named by AFK_ENVOY,
 * and skips anywhere else: the lander's check container has none.
 */
const ENVOY = process.env.AFK_ENVOY ?? "";
const runnable = !!ENVOY && spawnSync(ENVOY, ["--version"], { stdio: "ignore", timeout: 10_000 }).status === 0;

const GH = "github.com";
const API = "api.github.com";
/** The read uses' keys, Reading CI's and the fixture writer's, as the gateway's slots hold them. */
const ACME_GIT = "c1-read-acme-git";
const ACME_API = "c1-read-acme-api";
const GLOBEX_GIT = "c1-read-globex-git";
const GLOBEX_API = "c1-read-globex-api";
const CI = "c1-p1-ci-github";
const WRITER = "c1-p1-fxw-s9";
const VALUES: Record<string, string> = {
  [ACME_GIT]: `Basic ${Buffer.from("x-access-token:ghp_acmeFixtureNotARealToken").toString("base64")}`,
  [ACME_API]: "Bearer ghp_acmeFixtureNotARealToken",
  [GLOBEX_GIT]: `Basic ${Buffer.from("x-access-token:github_pat_globexFixture").toString("base64")}`,
  [GLOBEX_API]: "Bearer github_pat_globexFixture",
  [CI]: "Bearer ghs_ciFixtureNotARealToken",
  [WRITER]: "Bearer ghs_writerFixtureNotARealToken",
};
const STAND_IN = `token ${placeholderFor("GH_TOKEN")}`;
/** A third read use, in the long-named suite: repos named as long as fit, all k's, which RE2's fold would have cost most (AFK-10348), as many as its bound holds (AFK-10360). */
const CAP_GIT = "c1-read-cap-git";
const CAP_API = "c1-read-cap-api";
VALUES[CAP_GIT] = `Basic ${Buffer.from("x-access-token:ghp_capFixtureNotARealToken").toString("base64")}`;
VALUES[CAP_API] = "Bearer ghp_capFixtureNotARealToken";
const up = (s: string) => s[0].toUpperCase() + s.slice(1);

/** As many of `k`-named 100-character repos under `owner` as a read use holds, at its bound's edge (AFK-10360). */
function capRepos(owner: string): string[] {
  const all = Array.from({ length: 400 }, (_, i) => `${i}`.padEnd(100, "k"));
  const over = readOverflow({ owner, origin: "https://github.com", repos: all });
  if (over?.by !== "names") throw new Error("400 repos of 100 letters should pass a use's bound");
  return all.slice(0, over.fit);
}

/** The long suite's fence beside globex's whole owner (AFK-10360): theirs, and 200 more repos of 40 letters. */
const longFence = ["theirs", ...Array.from({ length: 200 }, (_, i) => `f${i}`.padEnd(40, "s"))];

/**
 * The suite, on two pairs of owners: `acme` and `globex`, and GitHub's
 * longest owner names (39 characters) of k's and s's, whose rules Envoy's
 * default RE2 limit refused, and api.github.com with them (AFK-10348). The
 * long pair carries a third use beside them, naming as many repos as a use's
 * bound holds, and globex's whole owner beside 200 fenced repos of 40 letters,
 * each list split across rules (AFK-10360).
 */
function suite(label: string, A: string, G: string, cap: string | null, fence: string[]) {
let dir = "";
let envoy: ChildProcess | null = null;
let upstream: Server | null = null;
let out = "";
let proxyPort = 0;
let ca = "";
let key: KeyObject;
const seen: { host: string; path: string; headers: IncomingHttpHeaders }[] = [];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: () => Promise<T | undefined>, ms: number): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    let last: unknown = null;
    const got = await what().catch((e) => void (last = e));
    if (got !== undefined) return got;
    if (Date.now() > end) throw new Error(`timed out: ${String(last)}\n${out.split("\n").filter((l) => !l.startsWith("{")).join("\n").slice(-3000)}`);
    await sleep(250);
  }
}

/** A session's token, as the hub signs it. */
function token(session: string, product: string, job: string): string {
  const iat = Math.floor(Date.now() / 1000) - 5;
  const body = `afkgw1.${session}.c1.${product}.${job}.${iat}.${iat + 3600}`;
  return `${body}.${createSign("sha256").update(body).sign(key).toString("hex")}`;
}

function connect(t: string, host: string): Promise<{ status: number; socket: Socket }> {
  return new Promise((resolve, reject) => {
    const req = request({
      agent: false,
      host: "127.0.0.1",
      port: proxyPort,
      method: "CONNECT",
      path: `${host}:443`,
      headers: { host: `${host}:443`, "proxy-authorization": `Basic ${Buffer.from(`afk:${t}`).toString("base64")}` },
    });
    req.on("connect", (res, socket) => resolve({ status: res.statusCode!, socket }));
    req.on("response", (res) => {
      res.resume();
      resolve({ status: res.statusCode!, socket: res.socket });
    });
    req.on("error", reject);
    req.end();
  });
}

/** A request through the tunnel, as git or gh makes it: the status, and the Authorization the host was sent (null for none, undefined where nothing reached it). */
async function send(t: string, host: string, method: string, at: string, auth: string | null = null): Promise<{ status: number; sent: string | null | undefined }> {
  const before = seen.length;
  const { status, socket } = await connect(t, host);
  if (status !== 200) {
    socket.destroy();
    return { status, sent: undefined };
  }
  const got = await new Promise<number>((resolve, reject) => {
    const tls = tlsConnect({ socket, servername: host, ca, ALPNProtocols: ["http/1.1"] }, () => {
      tls.write([`${method} ${at} HTTP/1.1`, `host: ${host}`, ...(auth ? [`authorization: ${auth}`] : []), "content-length: 0", "connection: close", "", ""].join("\r\n"));
    });
    let text = "";
    tls.on("data", (d) => (text += d));
    tls.on("end", () => resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1] ?? 0)));
    tls.on("error", reject);
  });
  const reached = seen.slice(before);
  return { status: got, sent: reached.length ? (reached[0].headers.authorization ?? null) : undefined };
}

const keyed = (t: string, host: string, at: string, method = "GET", auth: string | null = null) => send(t, host, method, at, auth);

describe.skipIf(!runnable)(`the gateway's Envoy joins GitHub's sources into one entry per host, each key on its own paths, ${label} (AFK-9815)`, () => {
  afterAll(() => {
    envoy?.kill();
    upstream?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-read-envoy-"));
    upstream = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        seen.push({ host: req.headers.host ?? "", path: req.url ?? "", headers: req.headers });
        res.writeHead(200, { "content-type": "application/json" }).end("{}");
      });
    });
    const upPort = await new Promise<number>((r) => upstream!.listen(0, "127.0.0.1", () => r((upstream!.address() as AddressInfo).port)));

    const certs = path.join(dir, "certs");
    mkdirSync(certs);
    const ssl = (...args: string[]) => {
      const r = spawnSync("openssl", args, { cwd: dir, stdio: "pipe" });
      if (r.status !== 0) throw new Error(`openssl ${args[0]}: ${r.stderr}`);
    };
    ssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "1", "-subj", "/CN=afk test CA");
    ca = readFileSync(path.join(dir, "ca.crt"), "utf8");
    const hosts = BASE_LIST.filter((e) => e.mode === "inspect").map((e) => e.host);
    for (const host of hosts) {
      const k = path.join(certs, `${certKey(host)}.key`);
      ssl("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", k, "-out", "leaf.csr", "-subj", `/CN=${host}`);
      writeFileSync(path.join(dir, "san.ext"), `subjectAltName=DNS:${host}\n`);
      ssl("x509", "-req", "-in", "leaf.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", path.join(certs, `${certKey(host)}.crt`), "-days", "1", "-extfile", "san.ext");
    }

    // Two read uses: acme's whole owner on a classic token, nothing of it fenced; globex's on a fine-grained one,
    // where another client's product names globex/theirs.
    const reads = [
      ...readEntries({ owner: A, origin: "https://github.com", repos: "all", classic: true, git: ACME_GIT, api: ACME_API }),
      ...readEntries({ owner: G, origin: "https://github.com", repos: "all", classic: false, git: GLOBEX_GIT, api: GLOBEX_API }, fence),
      ...(cap ? readEntries({ owner: cap, origin: "https://github.com", repos: capRepos(cap), classic: true, git: CAP_GIT, api: CAP_API }) : []),
    ];
    expect(reads.length).toBe(cap ? 6 : 4);
    const ciS = ciSpec([{ owner: A, repo: "app" }], CI);
    const ci: EgressEntry = { host: API, mode: "inspect", rules: ciS.rules, inject: ciS.inject!.map((b) => ({ header: b.header, credential: b.credential })) };
    const base = BASE_LIST;
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    key = pair.privateKey;
    const orders: GatewayOrders = {
      publicKey: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
      revoked: {},
      base,
      credentials: [],
      clients: [
        {
          id: "c1",
          model: null,
          products: [
            // Reading CI's on, and the read uses.
            { id: "p1", open: false, entries: joinHosts([ci], base, reads) },
            // A session holding a steps lease's fixture writer beside them.
            { id: "p1", session: "s9", open: false, entries: joinHosts([ci, fixtureWriterEntry("fixture-org", WRITER)], base, reads) },
            // A check: the joined rules, no key.
            unreviewedVariant("p1", "check", false, joinHosts([ci], base, reads)),
            // Reads alone, with the base list's.
            { id: "p2", open: false, entries: joinHosts([], base, reads) },
            // Reading CI's and the fixture writer's, no read use.
            { id: "p3", session: "s8", open: false, entries: joinHosts([ci, fixtureWriterEntry("fixture-org", WRITER)], base, []) },
          ],
        },
      ],
    };
    const r = renderGateway(orders, new Set(hosts), new Set(Object.keys(VALUES)));
    expect(r.short).toEqual([]);
    const config = path.join(dir, "config");
    const creds = path.join(dir, "creds");
    mkdirSync(config);
    mkdirSync(creds);
    for (const [k, v] of Object.entries(VALUES)) writeFileSync(path.join(creds, k), v);
    const portBase = 20_000 + Math.floor(Math.random() * 20_000);
    let next = portBase;
    for (const [name, text] of Object.entries({ ...r.files, [REVOKED_FILE]: r.revoked })) {
      if (!name.endsWith(".yaml")) {
        writeFileSync(path.join(config, name), text);
        continue;
      }
      const v = JSON.parse(text.replaceAll(GATEWAY.config, config).replaceAll(GATEWAY.credentials, creds).replaceAll(GATEWAY.certificates, certs).replaceAll(GATEWAY.revoked, config));
      const walk = (o: any): void => {
        if (!o || typeof o !== "object") return;
        if (o.socket_address?.port_value !== undefined) {
          if (o.socket_address.port_value === GATEWAY.proxyPort) proxyPort = next;
          o.socket_address.port_value = next++;
        }
        for (const x of Object.values(o)) walk(x);
      };
      walk(v);
      if (name === "envoy.yaml") ownHeap(v);
      if (name === "cds.yaml") {
        // GitHub's two hosts, here: the stand-in, over plain HTTP.
        v.resources = v.resources.map((c: any) =>
          c.name.startsWith("up-") && /github-com/.test(c.name)
            ? {
                "@type": c["@type"],
                name: c.name,
                connect_timeout: "2s",
                load_assignment: { cluster_name: c.name, endpoints: [{ lb_endpoints: [{ endpoint: { hostname: c.transport_socket.typed_config.sni, address: { socket_address: { address: "127.0.0.1", port_value: upPort } } } }] }] },
              }
            : c,
        );
      }
      writeFileSync(path.join(config, name), JSON.stringify(v));
    }
    envoy = spawn(ENVOY, ["-c", path.join(config, "envoy.yaml"), "--base-id", String(portBase), "--concurrency", "1", "-l", "warn"], { stdio: ["ignore", "pipe", "pipe"] });
    envoy.stdout!.on("data", (d) => (out += d));
    envoy.stderr!.on("data", (d) => (out += d));
    await until(async () => ((await keyed(token("s0", "p2", "do"), API, "/zen")).status === 200 ? true : undefined), 30_000);
  }, 90_000);

  const t1 = () => token("s1", "p1", "do");

  it("puts a read use's key in on a git fetch of a repo in its scope, and refuses a push there", { timeout: 30_000 }, async () => {
    expect(await keyed(t1(), GH, `/${A}/app.git/info/refs?service=git-upload-pack`)).toEqual({ status: 200, sent: VALUES[ACME_GIT] });
    expect(await keyed(t1(), GH, `/${up(A)}/App/git-upload-pack`, "POST")).toEqual({ status: 200, sent: VALUES[ACME_GIT] });
    expect(await keyed(t1(), GH, `/${G}/lib.git/info/refs?service=git-upload-pack`)).toEqual({ status: 200, sent: VALUES[GLOBEX_GIT] });
    expect((await keyed(t1(), GH, `/${A}/app.git/info/refs?service=git-receive-pack`)).status).toBe(403);
    expect((await keyed(t1(), GH, `/${A}/app.git/git-receive-pack`, "POST")).status).toBe(403);
    // Another owner's repo is the base list's: fetched with no key, pushed nowhere.
    expect(await keyed(t1(), GH, "/other/x.git/info/refs?service=git-upload-pack")).toEqual({ status: 200, sent: null });
    expect((await keyed(t1(), GH, "/other/x.git/git-receive-pack", "POST")).status).toBe(403);
  });

  it("puts no key in on a repo another client's product names, nor on a spelling that reads past it", { timeout: 30_000 }, async () => {
    expect(await keyed(t1(), GH, `/${G}/theirs.git/info/refs?service=git-upload-pack`)).toEqual({ status: 200, sent: null });
    expect(await keyed(t1(), GH, `/${G.toUpperCase()}/Theirs/git-upload-pack`, "POST")).toEqual({ status: 200, sent: null });
    expect(await keyed(t1(), API, `/repos/${G}/theirs/contents/README.md`)).toEqual({ status: 200, sent: null });
    expect(await keyed(t1(), API, `/repos/${G}/lib/../theirs/contents`)).toEqual({ status: 200, sent: null });
    expect(await keyed(t1(), API, `/repos/${G}/%74heirs`)).toEqual({ status: 200, sent: null });
    expect((await keyed(t1(), API, `/repos/${G}/lib%2F..%2Ftheirs`)).status).toBe(400);
    // With a repo fenced under it, the owner's own pages and search go without the key, whatever the token.
    expect(await keyed(t1(), API, `/orgs/${G}/repos`)).toEqual({ status: 200, sent: null });
    expect(await keyed(t1(), API, `/search/code?q=org%3A${G}+secret`)).toEqual({ status: 200, sent: null });
    // The fence's last repo as its first, in whichever rule its list was split into (AFK-10360).
    const last = fence.at(-1)!;
    expect(await keyed(t1(), GH, `/${G}/${last.toUpperCase()}.git/info/refs?service=git-upload-pack`)).toEqual({ status: 200, sent: null });
    expect(await keyed(t1(), GH, `/${G}/${last}/git-upload-pack`, "POST")).toEqual({ status: 200, sent: null });
    expect(await keyed(t1(), API, `/repos/${G}/${last}/pulls`)).toEqual({ status: 200, sent: null });
    expect((await keyed(t1(), GH, `/${G}/${last}.git/git-receive-pack`, "POST")).status).toBe(403);
  });

  it("puts the key in on api.github.com's reads under the owner, refuses GraphQL, and drops a pod's stand-in", { timeout: 30_000 }, async () => {
    expect(await keyed(t1(), API, `/repos/${A}/app/contents/README.md`, "GET", STAND_IN)).toEqual({ status: 200, sent: VALUES[ACME_API] });
    expect(await keyed(t1(), API, `/orgs/${A}/repos`, "GET", STAND_IN)).toEqual({ status: 200, sent: VALUES[ACME_API] });
    expect(await keyed(t1(), API, `/repos/${G}/lib`, "GET", STAND_IN)).toEqual({ status: 200, sent: VALUES[GLOBEX_API] });
    expect((await keyed(t1(), API, "/graphql", "POST", STAND_IN)).status).toBe(403);
    // Anywhere no key goes in, the stand-in is taken out rather than sent to GitHub.
    expect(await keyed(t1(), API, "/repos/other/x", "GET", STAND_IN)).toEqual({ status: 200, sent: null });
    expect(await keyed(t1(), API, "/rate_limit", "GET", STAND_IN)).toEqual({ status: 200, sent: null });
  });

  it("puts a classic token's key in on a search only where it is a plain conjunction and every qualifier names its owner", { timeout: 30_000 }, async () => {
    const yes = [`q=org%3A${A}+payments`, `q=repo:${A}/app+refund`, `q=user%3A${up(A)}+org%3A${A}`, `q=org%3A${A}+-repo%3A${A}%2Fold`, `q=%22org%3A${A}%22+x`];
    for (const q of yes) expect(await keyed(t1(), API, `/search/code?${q}`), q).toEqual({ status: 200, sent: VALUES[ACME_API] });
    const no = [
      "q=payments",
      `q=org%3A${A}+org%3Aother`,
      `q=org%3A${A}+repo%3Aother%2Fx`,
      `q=-org%3A${A}+x`,
      `q=%28org%3Aother%29+org%3A${A}`,
      `q=org%3A${A}&q=org%3Aother`,
      `q=ORG%3AOTHER+org%3A${A}`,
      `q=org%3A%22other%22+org%3A${A}`,
      "per_page=5",
    ];
    for (const q of no) expect(await keyed(t1(), API, `/search/code?${q}`), q).toEqual({ status: 200, sent: null });
    // Issues search reads AND, OR, NOT and parentheses (GitHub's advanced search), so only a plain conjunction carries the key.
    expect(await keyed(t1(), API, `/search/issues?q=org%3A${A}+is%3Aprivate`), "plain").toEqual({ status: 200, sent: VALUES[ACME_API] });
    const boolean = [
      `q=org%3A${A}+OR+is%3Aprivate`,
      `q=org%3A${A}+OR+is%3Aprivate&advanced_search=true`,
      `q=org%3A${A}+is%3Aprivate&advanced_search=true`,
      `q=%28org%3A${A}%29+OR+is%3Aprivate`,
      `q=org%3A${A}+OR+-org%3A${A}`,
      `q=org%3A${A}+or+x`,
      `q=org%3A${A}+NOT+x`,
      `q=org%3A${A}+AND+x`,
    ];
    for (const q of boolean) expect(await keyed(t1(), API, `/search/issues?${q}`), q).toEqual({ status: 200, sent: null });
    // Paging leaves the reading as it is; any other parameter, such as labels' repository_id, which scopes past q, takes the key out.
    expect(await keyed(t1(), API, `/search/issues?q=org%3A${A}+bug&sort=created&order=desc&per_page=5&page=2`), "paged").toEqual({ status: 200, sent: VALUES[ACME_API] });
    for (const p of [`/search/labels?repository_id=1&q=org%3A${A}+bug`, `/search/labels?q=org%3A${A}+bug&repository_id=1`, `/search/issues?q=org%3A${A}&state=open`]) {
      expect(await keyed(t1(), API, p), p).toEqual({ status: 200, sent: null });
    }
  });

  it("keeps Reading CI's key on its own paths beside the read use's, and its refusals", { timeout: 30_000 }, async () => {
    expect(await keyed(t1(), API, `/repos/${A}/app/actions/runs`)).toEqual({ status: 200, sent: VALUES[CI] });
    expect((await keyed(t1(), API, `/repos/${A}/app/actions/runs/1/rerun`, "POST")).status).toBe(403);
    expect(await keyed(t1(), API, `/repos/${A}/app/pulls`)).toEqual({ status: 200, sent: VALUES[ACME_API] });
  });

  it("keeps a steps lease's fixture writer key on its organization beside Reading CI's and the read use's", { timeout: 30_000 }, async () => {
    const t = token("s9", "p1", "do");
    expect(await keyed(t, API, "/repos/fixture-org/x/git/refs", "POST")).toEqual({ status: 200, sent: VALUES[WRITER] });
    expect(await keyed(t, API, `/repos/${A}/app/actions/runs`)).toEqual({ status: 200, sent: VALUES[CI] });
    expect(await keyed(t, API, `/repos/${A}/lib`)).toEqual({ status: 200, sent: VALUES[ACME_API] });
    expect(await keyed(t, GH, `/${A}/lib.git/info/refs?service=git-upload-pack`)).toEqual({ status: 200, sent: VALUES[ACME_GIT] });
    // With no read use, the lease and Reading CI share the host the same way.
    const t3 = token("s8", "p3", "do");
    expect(await keyed(t3, API, "/repos/fixture-org/x/git/refs", "POST")).toEqual({ status: 200, sent: VALUES[WRITER] });
    expect(await keyed(t3, API, `/repos/${A}/app/actions/runs`)).toEqual({ status: 200, sent: VALUES[CI] });
    expect(await keyed(t3, API, `/repos/${A}/app`)).toEqual({ status: 200, sent: null });
  });

  it("keeps the base list's read-only rule beside a read use: reads elsewhere with no key, and no other method", { timeout: 30_000 }, async () => {
    const t = token("s2", "p2", "do");
    expect(await keyed(t, API, `/repos/${A}/app`)).toEqual({ status: 200, sent: VALUES[ACME_API] });
    expect(await keyed(t, API, "/repos/other/x")).toEqual({ status: 200, sent: null });
    expect((await keyed(t, API, "/user/repos", "POST")).status).toBe(403);
    expect((await keyed(t, API, `/repos/${A}/app/issues`, "POST")).status).toBe(403);
    expect(await keyed(t, GH, "/other/x/git-upload-pack", "POST")).toEqual({ status: 200, sent: null });
  });

  it("puts no key in for a check, which meets the same rules", { timeout: 30_000 }, async () => {
    const t = token("s3", "p1", "check");
    expect(await keyed(t, API, `/repos/${A}/app`)).toEqual({ status: 200, sent: null });
    expect(await keyed(t, GH, `/${A}/app.git/info/refs?service=git-upload-pack`)).toEqual({ status: 200, sent: null });
    expect((await keyed(t, GH, `/${A}/app.git/git-receive-pack`, "POST")).status).toBe(403);
  });

  it.runIf(!!cap)("puts the key in for a use at its bound on its repos, and on a search no regex holds, none", { timeout: 30_000 }, async () => {
    const repos = capRepos(cap!);
    const last = repos.at(-1)!;
    expect(await keyed(t1(), API, `/repos/${cap}/${last}/pulls`)).toEqual({ status: 200, sent: VALUES[CAP_API] });
    expect(await keyed(t1(), API, `/repos/${cap!.toUpperCase()}/${repos[0]}`)).toEqual({ status: 200, sent: VALUES[CAP_API] });
    expect(await keyed(t1(), GH, `/${cap}/${last}.git/info/refs?service=git-upload-pack`)).toEqual({ status: 200, sent: VALUES[CAP_GIT] });
    expect(await keyed(t1(), GH, `/${cap}/${repos[0]}/git-upload-pack`, "POST")).toEqual({ status: 200, sent: VALUES[CAP_GIT] });
    expect(await keyed(t1(), API, `/search/code?q=repo%3A${cap}%2F${last}+x`)).toEqual({ status: 200, sent: null });
    expect(await keyed(t1(), API, `/search/code?q=org%3A${cap}+x`)).toEqual({ status: 200, sent: null });
    expect(await keyed(t1(), API, "/zen")).toEqual({ status: 200, sent: null });
  });
});
}

suite("on short owners", "acme", "globex", null, ["theirs"]);
suite("on GitHub's longest owners", "k".repeat(39), "ks".repeat(19) + "s", "k".repeat(38) + "s", longFence);
