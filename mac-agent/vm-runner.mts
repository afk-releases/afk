/**
 * The Mac service's VM runner (AFK-1682): where a VM host's builds and tests
 * run, each in a throwaway macOS VM cloned from a golden image and deleted
 * afterwards, so no repo's code runs in a person's account or the agent's.
 *
 * Virtualization.framework starts a VM only from a logged-in GUI session (a
 * process under loginwindow gets "Failed to create new HostKey", AFK-995),
 * and a dedicated host's one GUI session is `afk-console`'s (AFK-1821),
 * which holds nothing. So this runs there, as afk-console: root's, at
 * /opt/afk/vm-runner.mts, started by the LaunchDaemon
 * `com.laurence79.afk.vm-runner` that `scripts/setup-mac-host.sh` writes,
 * through `launchctl asuser` into that session (macOS refuses a LaunchAgent
 * its Background Task Management has no record of). It listens on a socket
 * in /Users/Shared/afk-vm, a directory of afk-console's in afk-agent's group
 * (mode 750), so only the agent reaches it.
 *
 * It is the narrow seam the plan asked for: the agent never runs Tart, and
 * moving off Tart replaces this file alone. Tart is FSL-1.1, installed on the
 * host by its admin and never bundled with afk. Six verbs, one JSON line
 * each, and no free-form Tart argument:
 *
 * - `hello`: its version, its verbs, the golden images it has
 *   (`afk-xcode-<version>`), how many job VMs it holds and when it started
 *   (AFK-2550).
 * - `clone {job, image}`: the job's VM, `afk-job-<job>`, an APFS clone of a
 *   golden image, and the job's two directories under
 *   /Users/Shared/afk-vm/<job>: `in`, which the agent fills and the VM sees
 *   read-only, and `out`, which the VM writes and the agent reads.
 * - `run {job, egress}`: boots it headless with `in` mounted read-only and
 *   `out` writable, and answers its address once a command runs in it, with
 *   the proxy it reaches the outside through (below).
 * - `exec {job, argv, cwd, env}`: one command in it, as the VM's own user.
 *   Its environment goes in on stdin with the command, never on a command
 *   line, where `ps` shows every user of the host the arguments. Its output
 *   comes back as lines (`{"out": …}`, `{"err": …}`), then `{"ok": {"code"}}`.
 *   Closing the socket stops it.
 * - `delete {job}`: stops and deletes the VM and its directories.
 * - `list`: the job VMs it holds, so an agent that restarts deletes what
 *   nobody holds.
 * - `egress {job}`: what its VM's proxy let through and refused since the
 *   last ask, as log lines, and the totals so far by host.
 *
 * **Egress by name** (AFK-2502). pf holds addresses, and Apple and the
 * registries sit behind CDNs, so a VM's way out is an HTTP proxy here, on the
 * host's side of its bridge (`VM_PROXY_PORT`), and the helper's VM anchor
 * drops everything else a VM sends, DNS included. Each VM's list comes with
 * its `run` from the hub, and the proxy knows a request's VM by its source
 * address. It takes CONNECT and plain requests for a name on the list, at its
 * port, resolves the name itself and connects only where every address is
 * public and none is this host's. It never ends TLS: a host on the list is
 * tunnelled unread. It runs here, as afk-console, which holds nothing, rather
 * than in the agent, which holds the Mac's token, since it parses the VM's
 * own bytes.
 *
 * **A golden image's layer** (AFK-3446). `scripts/setup-mac-host.sh` boots
 * a VM of its own to put afk's layer onto Cirrus Labs' image, and runs this
 * file as `vm-runner.mts layer <vm ip>`, as afk-console: the same proxy, for
 * that one address, at `VM_LAYER_PORT`, with Homebrew's hosts alone
 * (`VM_LAYER_EGRESS`). The helper's `vmlayer` passes that address to that
 * port and nothing else. It never touches Tart, a VM or the runner's socket,
 * prints each reach and refusal, and exits on a signal or at
 * `VM_LAYER_TTL_MS`, which the helper's own layer outlives by nothing.
 *
 * Nothing from a VM reaches this process but bytes on a pipe: the VM's
 * output, and the files it writes into `out`, which the agent treats as
 * untrusted. One dependency-free file, run by node's type stripping, like
 * the agent and the helper.
 */
import { constants as bufferConstants } from "node:buffer";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { createServer as createHttpServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { BlockList, connect, createServer, isIP, type AddressInfo, type Socket } from "node:net";
import { networkInterfaces, userInfo } from "node:os";
import path from "node:path";
import { getHeapStatistics } from "node:v8";

/**
 * How much output one child this process runs may hand back (AFK-8990): a
 * twelfth of its own heap, which Node sizes from the memory the process may
 * use, and never past the longest string V8 makes. The hub's server works
 * its own out with the same formula (src/lib/child-output.ts says why a
 * twelfth, and what it leaves uncovered), and mac-agent/child-output.test.ts runs this copy
 * against it.
 */
export function childOutputBytes(heapLimit: number): number {
  return Math.min(bufferConstants.MAX_STRING_LENGTH, Math.floor(heapLimit / 12));
}

const CHILD_OUTPUT_BYTES = childOutputBytes(getHeapStatistics().heap_size_limit);

/** Words ahead of a child's error where its output passed {@link CHILD_OUTPUT_BYTES}; none for any other error. */
export function overrunOf(err: unknown): string {
  return (err as { code?: unknown } | null)?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? `its output passed the ${Math.round(CHILD_OUTPUT_BYTES / 2 ** 20)} MiB one child's output may take here: ` : "";
}

/** Where the job directories and the socket are: afk-console's, group afk-agent, mode 750, made by the setup. */
export const VM_ROOT = process.env.AFK_VM_ROOT ?? "/Users/Shared/afk-vm";
/** The socket the agent asks on. */
export const VM_SOCKET = path.join(VM_ROOT, "runner.sock");
/**
 * The most one request line may hold, in characters: what the runner buffers
 * from its socket before it has a line to parse, so an agent that never ends
 * one can't hold the runner's memory (AFK-8995). It bounds a `run`'s egress
 * list, about 3,900 entries at a host name's most of 253 characters, and
 * the agent counts a request against it before sending (`vmRequestRefusal`).
 * Pinned equal at both ends by `vm.test.ts`.
 */
export const VM_REQUEST_MAX = 1024 * 1024;
/** Bumped whenever a verb changes, so an agent never asks one it doesn't know of. */
export const VM_RUNNER_VERSION = 2;
export const VM_VERBS = ["hello", "clone", "run", "exec", "delete", "list", "egress"] as const;
/** The port a VM's proxy listens on, on the host's side of its bridge: where it is 0, as the suite sets it, whichever the OS gives (AFK-11448). */
export const VM_PROXY_PORT = Number(process.env.AFK_VM_PROXY_PORT ?? 3128);
/** Where a golden image's layer reaches its proxy (AFK-3446): fixed, since the helper's `VM_LAYER_PORT` opens this port alone (golden-layer.test.ts pins them equal). */
export const VM_LAYER_PORT = 3129;
/** How long a layer's proxy serves before it exits, as the helper's layer closes itself. */
export const VM_LAYER_TTL_MS = 60 * 60 * 1000;
/** What a layer's brew may reach: Homebrew's API and bottles, which every job's VM may reach too. */
export const VM_LAYER_EGRESS: VmEgress = { allow: ["formulae.brew.sh", "ghcr.io", "*.githubusercontent.com", "github.com", "codeload.github.com"], refuse: [] };
/** A golden image's name: the Xcode it carries is in it. */
export const IMAGE_NAME = /^afk-xcode-(\d+(?:\.\d+){0,2})$/;
/** Every VM this runner makes is named this and its job's id, and only those are ever deleted. */
export const VM_PREFIX = "afk-job-";
/** Where a VM sees its job's directories: Tart mounts each `--dir` under this on a macOS guest. */
export const VM_MOUNTS = "/Volumes/My Shared Files";
/** When this runner started (AFK-2550). */
const STARTED_AT = new Date().toISOString();
/** The user it runs as: anyone else's login starts and stops it at once. */
const CONSOLE_USER = process.env.AFK_VM_RUNNER_USER ?? "afk-console";

/** Tart, which the suite stands in for. */
export const vmTools = { tart: process.env.AFK_TART ?? "/opt/homebrew/bin/tart" };

export type VmRequest =
  | { verb: "hello" }
  | { verb: "clone"; job: string; image: string }
  | { verb: "run"; job: string; egress: VmEgress }
  | { verb: "exec"; job: string; argv: string[]; cwd?: string; env?: Record<string, string> }
  | { verb: "delete"; job: string }
  | { verb: "list" }
  | { verb: "egress"; job: string };

/**
 * What a job's VM may reach (AFK-2502), as the hub lists it: `allow` holds
 * hosts (`registry.npmjs.org`, `*.apple.com`), each optionally with its port
 * (`example.com:8443`); a host without one is reached on 443 and 80. `refuse`
 * holds domains refused whatever `allow` says, with everything under them:
 * the hub's own.
 */
export interface VmEgress {
  allow: string[];
  refuse: string[];
}

/** What a VM's proxy let through and refused since the last `egress`, and the totals so far, keyed `host:port`. */
export interface VmEgressReport {
  lines: string[];
  reached: Record<string, number>;
  refused: Record<string, number>;
}

export interface VmImage {
  name: string;
  xcode: string;
}

export interface VmHello {
  version: number;
  verbs: string[];
  images: VmImage[];
  vms: number;
  /** When it started (AFK-2550); absent from a runner set up before. */
  startedAt?: string;
}

/** A job's VM and the directories it shares with the host. */
export interface VmJob {
  job: string;
  vm: string;
  in: string;
  out: string;
}

const log = (...args: unknown[]) => console.log(new Date().toISOString(), ...args);

/** A job id as afk mints them, so one never names a path or a VM of its own. */
export function jobOf(v: unknown): string {
  if (typeof v !== "string" || !/^[0-9a-z-]{8,64}$/i.test(v)) throw new Error("a job is afk's id for it");
  return v;
}

export function vmJob(job: string, root = VM_ROOT): VmJob {
  const dir = path.join(root, jobOf(job));
  return { job, vm: `${VM_PREFIX}${job}`, in: path.join(dir, "in"), out: path.join(dir, "out") };
}

/** A shell word that means exactly `s`. */
export function quote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * The script a command runs as in the VM, fed to `bash -s` on stdin: its
 * environment, its directory and the command itself, each quoted, so nothing
 * of it is on a command line on the host.
 */
export function execScript(argv: unknown, cwd: unknown, env: unknown): string {
  if (!Array.isArray(argv) || argv.length === 0 || argv.length > 512 || !argv.every((a) => typeof a === "string")) throw new Error("exec takes argv, a list of strings");
  if (cwd !== undefined && (typeof cwd !== "string" || !cwd.startsWith("/"))) throw new Error("exec's cwd is an absolute path");
  const lines: string[] = [];
  for (const [k, v] of Object.entries((env ?? {}) as Record<string, unknown>)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || typeof v !== "string") throw new Error(`${k.slice(0, 40)} is not a variable exec takes`);
    lines.push(`export ${k}=${quote(v)}`);
  }
  if (cwd) lines.push(`cd ${quote(cwd)} || exit 97`);
  lines.push(`exec ${(argv as string[]).map(quote).join(" ")}`, "");
  return lines.join("\n");
}

/** The golden images in `tart list --format json`, and the job VMs. */
export function readList(json: string): { images: VmImage[]; vms: string[] } {
  const rows = JSON.parse(json || "[]") as { Name?: string; Source?: string }[];
  const images: VmImage[] = [];
  const vms: string[] = [];
  for (const r of rows) {
    if (r.Source && r.Source !== "local") continue;
    const name = String(r.Name ?? "");
    const m = IMAGE_NAME.exec(name);
    if (m) images.push({ name, xcode: m[1] });
    else if (name.startsWith(VM_PREFIX) && /^[0-9a-z-]{8,64}$/i.test(name.slice(VM_PREFIX.length))) vms.push(name);
  }
  return { images, vms };
}

function tart(args: string[], timeout = 600_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(vmTools.tart, args, { timeout, encoding: "utf8", maxBuffer: CHILD_OUTPUT_BYTES }, (err, stdout, stderr) =>
      err ? reject(new Error(`tart ${args[0]}: ${overrunOf(err)}${(stderr || err.message).trim().slice(-2000)}`)) : resolve(stdout),
    );
  });
}

// ── Egress by name (AFK-2502) ────────────────────────────────────────────────

/** Names that are a network's own, never the internet's: as a cell's gateway refuses them (`private_refused`). */
const LOCAL_SUFFIXES = [".local", ".localhost", ".localdomain", ".internal", ".svc", ".cluster.local", ".invalid", ".home.arpa", ".lan", ".intranet", ".corp", ".arpa"];

/**
 * What no VM's proxy connects to, whatever a name resolves to: this host's
 * reach rather than the internet's, as the helper's `OFF_LIMITS`, with
 * loopback beside it.
 */
const PRIVATE4 = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4]] as const) PRIVATE4.addSubnet(net, bits, "ipv4");
// Apart from the IPv4 list: a BlockList checks an IPv4 address against IPv6 rules as ::ffff:<it>.
const PRIVATE6 = new BlockList();
for (const [net, bits] of [["::", 127], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["64:ff9b::", 96], ["2002::", 16]] as const) PRIVATE6.addSubnet(net, bits, "ipv6");

/**
 * Whether an address is this host's reach rather than the internet's; an
 * IPv4-mapped one is judged as the IPv4 it carries. NAT64 and 6to4 prefixes
 * are refused whole, since each carries an IPv4 address of any kind.
 */
function isPrivate(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped || isIP(address) === 4) return PRIVATE4.check(mapped?.[1] ?? address, "ipv4");
  return PRIVATE6.check(address, "ipv6");
}

/** A host as a request names it: lower-case, without brackets or a trailing dot. */
export function normalName(host: string): string {
  return host.trim().toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
}

/** An `allow` entry as the proxy matches it: its host or wildcard, and the ports it is reached on. */
function entryOf(e: string): { host: string; ports: number[] } | null {
  const m = /^((?:\*\.)?[a-z0-9.-]+)(?::(\d{1,5}))?$/.exec(normalName(e));
  if (!m) return null;
  const port = m[2] ? Number(m[2]) : 443;
  return { host: m[1], ports: port === 443 ? [443, 80] : [port] };
}

/** Whether `name` is `pattern`, or under it where it is a wildcard (`*.apple.com`, any depth). */
function matches(pattern: string, name: string): boolean {
  return pattern.startsWith("*.") ? name.endsWith(pattern.slice(1)) : name === pattern;
}

/** A VM's list as `run` takes it: hosts and domains checked one by one. */
export function checkEgress(e: unknown): VmEgress {
  const o = e as Partial<VmEgress> | null;
  // No count of its own: the request line (`VM_REQUEST_MAX`) bounds the list, and the agent says so in words before sending one past it (AFK-8995).
  if (!o || !Array.isArray(o.allow) || !Array.isArray(o.refuse)) throw new Error("run takes the VM's egress: {allow, refuse}, from the hub");
  for (const a of o.allow) if (typeof a !== "string" || !entryOf(a)) throw new Error(`${String(a).slice(0, 80)} is not a host egress takes`);
  for (const r of o.refuse) if (typeof r !== "string" || !/^[a-z0-9.-]+$/.test(normalName(r))) throw new Error(`${String(r).slice(0, 80)} is not a domain egress refuses`);
  return { allow: o.allow.map(normalName), refuse: o.refuse.map(normalName) };
}

/**
 * Whether a VM may reach `host` on `port` by name, before any lookup: null,
 * or why not. An address, a name without a dot or a network's own name is
 * never reached, nor anything under a refused domain (the hub's); else the
 * name must be on the list at that port.
 */
export function egressRefusal(egress: VmEgress, host: string, port: number): string | null {
  const name = normalName(host);
  if (!name || isIP(name)) return "an address, not a name";
  if (!name.includes(".") || LOCAL_SUFFIXES.some((s) => name.endsWith(s))) return "not a public name";
  if (!/^[a-z0-9.-]+$/.test(name)) return "not a host name";
  if (egress.refuse.some((d) => name === d || name.endsWith(`.${d}`))) return "afk's own";
  if (!Number.isInteger(port) || port < 1 || port > 65535) return "no port";
  const on = egress.allow.map(entryOf).filter((x): x is NonNullable<typeof x> => x !== null);
  if (on.some((e) => matches(e.host, name) && e.ports.includes(port))) return null;
  return on.some((e) => matches(e.host, name)) ? "not at that port" : "not on the list";
}

/** This host's own addresses, which a name resolving to them never reaches. */
function ownAddresses(interfaces = networkInterfaces()): Set<string> {
  return new Set(Object.values(interfaces).flatMap((a) => (a ?? []).map((x) => x.address.toLowerCase())));
}

/** Where a name may be connected to: its addresses, where every one is public and none is this host's; else why not. */
export async function resolvePublic(name: string, resolve: (n: string) => Promise<{ address: string; family: number }[]> = (n) => lookup(n, { all: true, verbatim: true })): Promise<{ address: string } | { refused: string }> {
  let found: { address: string; family: number }[];
  try {
    found = await resolve(name);
  } catch {
    return { refused: "no such name" };
  }
  if (found.length === 0) return { refused: "no such name" };
  const own = ownAddresses();
  for (const a of found) {
    if (isPrivate(a.address) || own.has(a.address.toLowerCase())) return { refused: `resolves to ${a.address}, not the internet` };
  }
  return { address: (found.find((a) => a.family === 4) ?? found[0]).address };
}

/** The host's address on the bridge a VM's NAT is on: where the VM reaches its proxy and its job's forwards. */
export function bridgeAddressFor(vmIp: string, interfaces: NodeJS.Dict<{ address: string; family: string | number; netmask: string }[]> = networkInterfaces()): string | null {
  const toInt = (a: string) => a.split(".").reduce((n, o) => ((n << 8) | Number(o)) >>> 0, 0);
  const ip = toInt(vmIp);
  for (const addrs of Object.values(interfaces)) {
    for (const a of addrs ?? []) {
      if (a.family !== "IPv4" && a.family !== 4) continue;
      const mask = toInt(a.netmask);
      if (a.address !== vmIp && (toInt(a.address) & mask) === (ip & mask)) return a.address;
    }
  }
  return null;
}

/** Where a VM's proxy listens and what a name leads to, which the suite stands in for, as it does Tart. */
export const vmNet = { bridgeFor: (ip: string) => bridgeAddressFor(ip), resolve: (name: string) => resolvePublic(name) };

/** A VM the proxy serves: its job, its list and what it has done. */
interface Served {
  job: string;
  /** A layer's proxy prints its lines as they come, since no agent asks for them. */
  echo?: boolean;
  egress: VmEgress;
  lines: string[];
  reached: Record<string, number>;
  refused: Record<string, number>;
}

/** Each running VM by its address, and the proxies listening on each bridge's host address, each with the port it bound. */
const served = new Map<string, Served>();
const proxies = new Map<string, { server: Server; port: number }>();

function noted(s: Served, verdict: "reached" | "refused", key: string, why?: string): void {
  const counts = s[verdict];
  const first = !counts[key];
  counts[key] = (counts[key] ?? 0) + 1;
  // A host's first reach is a line; every refusal is, up to a cap, since each says what a build tried.
  if (verdict === "refused" ? s.lines.length < 500 : first) s.lines.push(verdict === "reached" ? `egress: reached ${key}` : `egress: refused ${key}, ${why}`);
  if (s.echo && s.lines.length > 0) for (const line of s.lines.splice(0)) log(line);
}

/** The VM a connection came from, by its source address: none, for anything that isn't a running VM. */
function servedFor(sock: Socket): Served | null {
  const from = (sock.remoteAddress ?? "").replace(/^::ffff:/, "");
  return served.get(from) ?? null;
}

/** Check a request's name, then resolve and check where it leads: an address to connect to, or why not. */
async function admit(s: Served, host: string, port: number): Promise<{ address: string } | { refused: string }> {
  const why = egressRefusal(s.egress, host, port);
  if (why) return { refused: why };
  return vmNet.resolve(normalName(host));
}

function refuse(sock: Socket, why: string): void {
  if (sock.destroyed) return;
  const body = `afk refused this: ${why}. A build VM reaches only Apple, the registries afk lists and its product's own allow-list (AFK-2502).\n`;
  sock.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
}

/** A CONNECT: its name checked, then tunnelled unread to the address it was checked at. */
async function onConnect(req: IncomingMessage, sock: Socket, head: Buffer): Promise<void> {
  sock.on("error", () => {});
  const s = servedFor(sock);
  if (!s) return void sock.destroy();
  const m = /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(req.url ?? "");
  const host = m ? normalName(m[1]) : normalName(req.url ?? "");
  const port = m ? Number(m[2]) : 0;
  const key = `${host}:${port}`;
  const ok = await admit(s, host, port);
  if ("refused" in ok) {
    noted(s, "refused", key, ok.refused);
    return refuse(sock, ok.refused);
  }
  const up = connect({ host: ok.address, port, timeout: 30_000 });
  up.once("connect", () => {
    up.setTimeout(0);
    noted(s, "reached", key);
    sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) up.write(head);
    up.pipe(sock);
    sock.pipe(up);
  });
  up.on("timeout", () => up.destroy(new Error("timed out")));
  up.on("error", (e) => {
    if (!sock.writable) return;
    noted(s, "refused", key, `unreachable: ${e.message}`);
    sock.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
  });
  sock.on("close", () => up.destroy());
}

/** A plain request, absolute-form (`GET http://host/path`): its name checked, then sent on to the address it was checked at. */
async function onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const s = servedFor(req.socket);
  if (!s) return void req.socket.destroy();
  let url: URL;
  try {
    url = new URL(req.url ?? "");
    if (url.protocol !== "http:") throw new Error();
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain" }).end("This is a proxy: ask it for http://… or CONNECT.\n");
    return;
  }
  const host = normalName(url.hostname);
  const port = url.port ? Number(url.port) : 80;
  const key = `${host}:${port}`;
  const ok = await admit(s, host, port);
  if ("refused" in ok) {
    noted(s, "refused", key, ok.refused);
    res.writeHead(403, { "Content-Type": "text/plain", Connection: "close" }).end(`afk refused this: ${ok.refused}. A build VM reaches only Apple, the registries afk lists and its product's own allow-list (AFK-2502).\n`);
    return;
  }
  const headers = { ...req.headers };
  for (const h of Object.keys(headers)) if (h.startsWith("proxy-")) delete headers[h];
  const up = httpRequest({ host: ok.address, port, method: req.method, path: `${url.pathname}${url.search}`, headers: { ...headers, host: url.host }, timeout: 30_000 }, (r) => {
    noted(s, "reached", key);
    res.writeHead(r.statusCode ?? 502, r.headers);
    // An answer that breaks off upstream breaks the VM's too (AFK-10629): pipe alone would leave it open.
    r.once("close", () => {
      if (!r.complete) res.destroy();
    });
    r.pipe(res);
  });
  up.on("timeout", () => up.destroy(new Error("timed out")));
  up.on("error", (e) => {
    noted(s, "refused", key, `unreachable: ${e.message}`);
    // Past its headers the VM can only hear a break: a clean end would read a short body as whole.
    if (res.headersSent) return void res.destroy();
    res.writeHead(502, { Connection: "close" });
    res.end();
  });
  req.pipe(up);
}

/** The proxy on a bridge's host address, started with the first VM on that bridge. */
async function proxyOn(host: string, port = VM_PROXY_PORT): Promise<number> {
  const running = proxies.get(host);
  if (running) return running.port;
  const server = createHttpServer((req, res) => void onRequest(req, res).catch(() => res.destroy()));
  server.on("connect", (req, sock: Socket, head) => void onConnect(req, sock, head).catch(() => sock.destroy()));
  server.on("clientError", (_e, sock: Socket) => sock.destroy());
  const proxy = { server, port };
  proxies.set(host, proxy);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => resolve());
    });
  } catch (e) {
    proxies.delete(host);
    throw new Error(`the VM's proxy can't listen on ${host}:${port}: ${(e as Error).message}`);
  }
  proxy.port = (server.address() as AddressInfo).port;
  log(`proxy listening on ${host}:${proxy.port}`);
  return proxy.port;
}

/** A VM's proxy entry gone, and its bridge's proxy with it once no VM there is left. */
function unserve(job: string): void {
  for (const [ip, s] of served) if (s.job === job) served.delete(ip);
  if (served.size === 0) {
    for (const { server } of proxies.values()) server.close();
    proxies.clear();
  }
}

function egressOf(job: string): VmEgressReport {
  const s = [...served.values()].find((x) => x.job === job);
  if (!s) throw new Error(`${VM_PREFIX}${job} is not running`);
  const lines = s.lines;
  s.lines = [];
  return { lines, reached: { ...s.reached }, refused: { ...s.refused } };
}

// ── The verbs ────────────────────────────────────────────────────────────────

/** A VM this runner booted, with what `tart run` said, for when it dies. */
const running = new Map<string, { child: ChildProcess; said: string; exited: boolean }>();

async function list(): Promise<{ images: VmImage[]; vms: string[] }> {
  return readList(await tart(["list", "--format", "json"], 60_000));
}

async function clone(job: string, image: unknown): Promise<VmJob> {
  const j = vmJob(job);
  if (typeof image !== "string" || !IMAGE_NAME.test(image)) throw new Error("clone takes a golden image, afk-xcode-<version>");
  const { images, vms } = await list();
  if (!images.some((i) => i.name === image)) throw new Error(`this Mac has no image ${image}: ${images.map((i) => i.name).join(", ") || "none"}`);
  if (vms.includes(j.vm)) throw new Error(`${j.vm} is already here`);
  rmSync(path.dirname(j.in), { recursive: true, force: true });
  // The directory's group is the root's, afk-agent's, as a new file's is on macOS: the agent fills `in` and reads `out`.
  for (const d of [path.dirname(j.in), j.in, j.out]) {
    mkdirSync(d, { mode: 0o770 });
    chmodSync(d, 0o770);
  }
  await tart(["clone", image, j.vm]);
  log(`cloned ${j.vm} from ${image}`);
  return j;
}

async function run(job: string, egressIn: unknown): Promise<{ ip: string; proxy: { host: string; port: number } }> {
  const j = vmJob(job);
  const egress = checkEgress(egressIn);
  if (running.has(j.vm)) throw new Error(`${j.vm} is already running`);
  if (!(await list()).vms.includes(j.vm)) throw new Error(`there is no ${j.vm}`);
  // No clipboard: Tart shares the host's general pasteboard with a guest's agent unless told not to,
  // and the host's is afk-console's, whose pboard also stages lease users' simctl pasteboards (AFK-2688).
  const child = spawn(vmTools.tart, ["run", "--no-graphics", "--no-clipboard", `--dir=in:${j.in}:ro`, `--dir=out:${j.out}`, j.vm], { stdio: ["ignore", "pipe", "pipe"] });
  const r = { child, said: "", exited: false };
  running.set(j.vm, r);
  const hear = (d: Buffer) => {
    r.said = (r.said + d.toString()).slice(-4000);
  };
  child.stdout!.on("data", hear);
  child.stderr!.on("data", hear);
  child.on("close", () => {
    r.exited = true;
  });
  child.on("error", (e) => {
    r.exited = true;
    r.said += e.message;
  });
  const died = () => new Error(`${j.vm} stopped as it booted: ${r.said.trim().slice(-1000) || "tart said nothing"}`);
  const deadline = Date.now() + 180_000;
  let ip = "";
  while (!ip) {
    if (r.exited) throw died();
    if (Date.now() > deadline) throw new Error(`${j.vm} had no address after 3 minutes`);
    ip = (await tart(["ip", j.vm, "--wait", "10"], 30_000).catch(() => "")).trim();
  }
  // An address comes before the guest agent that runs a command does.
  for (;;) {
    if (r.exited) throw died();
    if (await tart(["exec", j.vm, "/usr/bin/true"], 30_000).then(() => true, () => false)) break;
    if (Date.now() > deadline) throw new Error(`${j.vm} ran no command after 3 minutes`);
    await new Promise((res) => setTimeout(res, 1_000));
  }
  // Its way out: the proxy on its bridge, which knows it by this address, and nothing else once the helper's anchor holds.
  const host = vmNet.bridgeFor(ip);
  if (!host) throw new Error(`no address of this Mac's is on ${ip}'s network, for its proxy`);
  served.set(ip, { job, egress, lines: [], reached: {}, refused: {} });
  const port = await proxyOn(host);
  log(`${j.vm} up at ${ip}, out through ${host}:${port}`);
  return { ip, proxy: { host, port } };
}

/** One command in a job's VM, its output streamed to `conn` a line at a time. Closing `conn` stops it. */
function exec(req: Extract<VmRequest, { verb: "exec" }>, conn: Socket): void {
  const j = vmJob(req.job);
  const script = execScript(req.argv, req.cwd, req.env);
  if (!running.has(j.vm)) throw new Error(`${j.vm} is not running`);
  const child = spawn(vmTools.tart, ["exec", "-i", j.vm, "/bin/bash", "-s"], { stdio: ["pipe", "pipe", "pipe"] });
  const send = (o: unknown) => {
    if (!conn.destroyed) conn.write(`${JSON.stringify(o)}\n`);
  };
  child.stdout!.on("data", (d: Buffer) => send({ out: d.toString() }));
  child.stderr!.on("data", (d: Buffer) => send({ err: d.toString() }));
  child.stdin!.on("error", () => {});
  child.stdin!.end(script);
  const stop = () => {
    if (child.exitCode === null) child.kill("SIGTERM");
  };
  conn.on("close", stop);
  child.on("error", (e) => {
    conn.off("close", stop);
    if (!conn.destroyed) conn.end(`${JSON.stringify({ error: e.message })}\n`);
  });
  child.on("close", (code) => {
    conn.off("close", stop);
    if (!conn.destroyed) conn.end(`${JSON.stringify({ ok: { code: code ?? 1 } })}\n`);
  });
}

async function remove(job: string): Promise<{ deleted: boolean }> {
  const j = vmJob(job);
  const r = running.get(j.vm);
  if (r && !r.exited) {
    await tart(["stop", j.vm, "--timeout", "5"], 60_000).catch(() => "");
    r.child.kill("SIGKILL");
  }
  running.delete(j.vm);
  unserve(job);
  if ((await list()).vms.includes(j.vm)) await tart(["delete", j.vm], 120_000);
  // What the VM wrote is afk-console's, as Tart writes it, so this process can remove it; rm never follows a link.
  rmSync(path.dirname(j.in), { recursive: true, force: true });
  log(`deleted ${j.vm}`);
  return { deleted: true };
}

/** Answer one request but exec, which streams. Exported for the suite, which drives it with Tart stood in for. */
export async function answer(req: VmRequest): Promise<unknown> {
  switch (req?.verb) {
    case "hello": {
      const { images, vms } = await list();
      return { version: VM_RUNNER_VERSION, verbs: [...VM_VERBS], images, vms: vms.length, startedAt: STARTED_AT } satisfies VmHello;
    }
    case "clone":
      return clone(jobOf(req.job), req.image);
    case "run":
      return run(jobOf(req.job), (req as { egress?: unknown }).egress);
    case "delete":
      return remove(jobOf(req.job));
    case "list":
      return (await list()).vms;
    case "egress":
      return egressOf(jobOf(req.job));
    default:
      throw new Error(`the VM runner takes ${VM_VERBS.join(", ")}`);
  }
}

// ── The socket ───────────────────────────────────────────────────────────────

export function serve(conn: Socket): void {
  let buf = "";
  conn.setEncoding("utf8");
  conn.setTimeout(10_000, () => conn.destroy());
  conn.on("error", () => {});
  const onData = (d: string) => {
    buf += d;
    if (buf.length > VM_REQUEST_MAX) {
      conn.off("data", onData);
      conn.end(`${JSON.stringify({ error: `a request is one JSON line of at most ${VM_REQUEST_MAX} characters, and this one ran past it` })}\n`);
      return;
    }
    const nl = buf.indexOf("\n");
    if (nl < 0) return;
    conn.setTimeout(0);
    conn.off("data", onData);
    let req: VmRequest;
    try {
      req = JSON.parse(buf.slice(0, nl)) as VmRequest;
    } catch {
      conn.end(`${JSON.stringify({ error: "a request is one JSON line" })}\n`);
      return;
    }
    if (req?.verb === "exec") {
      try {
        exec(req, conn);
      } catch (e) {
        conn.end(`${JSON.stringify({ error: (e as Error).message })}\n`);
      }
      return;
    }
    answer(req).then(
      (ok) => conn.end(`${JSON.stringify({ ok })}\n`),
      (e: Error) => {
        log(`${String((req as { verb?: unknown }).verb).slice(0, 20)}: ${e.message}`);
        conn.end(`${JSON.stringify({ error: e.message })}\n`);
      },
    );
  };
  conn.on("data", onData);
}

export async function listen(socket = VM_SOCKET): Promise<() => Promise<void>> {
  rmSync(socket, { force: true });
  const server = createServer(serve);
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  // Group afk-agent, as the directory's; nobody else may connect.
  chmodSync(socket, 0o660);
  return async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const vm of running.keys()) await remove(vm.slice(VM_PREFIX.length)).catch(() => {});
    rmSync(socket, { force: true });
  };
}

/**
 * A golden image's layer (AFK-3446): the proxy alone, for one VM's address,
 * on the bridge's host side unless `host` names where. Resolves to a stop.
 */
export async function layer(vmIp: unknown, hostIn?: unknown, ttlMs = VM_LAYER_TTL_MS): Promise<() => void> {
  if (typeof vmIp !== "string" || isIP(vmIp) !== 4 || !isPrivate(vmIp)) throw new Error("layer takes the layering VM's address, an IPv4 address its NAT handed out");
  if (hostIn !== undefined && (typeof hostIn !== "string" || isIP(hostIn) !== 4 || !isPrivate(hostIn))) throw new Error("layer's host is an address of this Mac's on the VM's network");
  const host = (hostIn as string | undefined) ?? vmNet.bridgeFor(vmIp);
  if (!host) throw new Error(`no address of this Mac's is on ${vmIp}'s network, for the layer's proxy`);
  served.set(vmIp, { job: "layer", echo: true, egress: VM_LAYER_EGRESS, lines: [], reached: {}, refused: {} });
  await proxyOn(host, VM_LAYER_PORT);
  log(`layer: ${vmIp} out through ${host}:${VM_LAYER_PORT}`);
  const stop = () => {
    clearTimeout(timer);
    unserve("layer");
  };
  const timer = setTimeout(() => {
    log(`layer: closed after ${ttlMs / 60_000} minutes`);
    stop();
  }, ttlMs);
  timer.unref();
  return stop;
}

async function layerMain(vmIp: string | undefined, host: string | undefined): Promise<void> {
  // It parses a VM's bytes, so never as root: the script runs it as afk-console.
  if (process.getuid?.() === 0) throw new Error("the layer's proxy never runs as root");
  const stop = await layer(vmIp, host);
  const quit = () => {
    stop();
    process.exit(0);
  };
  process.on("SIGTERM", quit);
  process.on("SIGINT", quit);
  process.on("SIGHUP", quit);
  setTimeout(quit, VM_LAYER_TTL_MS);
}

async function main(): Promise<void> {
  // A layer's proxy first, before anything that deletes VMs or takes the runner's socket.
  if (process.argv[2] === "layer") return layerMain(process.argv[3], process.argv[4]);
  // It serves only afk-console's session, the one GUI session a host keeps.
  if (userInfo().username !== CONSOLE_USER) {
    log(`the VM runner runs only for ${CONSOLE_USER}`);
    process.exit(0);
  }
  if (!existsSync(VM_ROOT)) throw new Error(`there is no ${VM_ROOT}: run scripts/setup-mac-host.sh`);
  if (!existsSync(vmTools.tart)) throw new Error(`there is no Tart at ${vmTools.tart}: scripts/setup-mac-host.sh says how to install it`);
  // A VM left by an earlier run of this is nobody's: the agent asks only for VMs it cloned since.
  for (const vm of (await list()).vms) await tart(["stop", vm, "--timeout", "5"], 60_000).catch(() => "").then(() => tart(["delete", vm], 120_000)).catch((e: Error) => log(e.message));
  const close = await listen();
  log(`listening on ${VM_SOCKET}`);
  const quit = () => void close().finally(() => process.exit(0));
  process.on("SIGTERM", quit);
  process.on("SIGINT", quit);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e: Error) => {
    console.error(e.message);
    process.exit(1);
  });
}
