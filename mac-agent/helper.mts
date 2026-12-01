/**
 * The Mac service's root helper (AFK-1005): the one part of a simulator host
 * that runs as root, and the only one that makes or deletes a macOS user.
 *
 * A simulator lease runs as a one-shot lease user, one per session, never as
 * the agent's own user or a person's. This helper makes those users and
 * deletes them, and fences each one's egress with a pf anchor of its own. It
 * is a LaunchDaemon (`com.laurence79.afk.mac-helper`, put there by
 * `scripts/setup-mac-host.sh`) listening on a Unix socket only the agent's
 * group can open, and it takes ten verbs with no free-form arguments:
 *
 * - `hello`: its version, its verbs and when it started (AFK-2550), answered
 *   at once rather than behind the queue, so the agent can ask before every
 *   job. Every anchor is empty after a start, so a new `startedAt` is how
 *   the agent knows to send every allow and VM fence again.
 * - `create`: the next lease user. Its uid comes from a counter that starts
 *   at 600 and never goes back, so no user ever inherits what an earlier one
 *   left under its uid. Made with `dscl` and `createhomedir`, serialised
 *   (`sysadminctl` deadlocked four at a time in AFK-995's spike and put its
 *   password in argv): no password, hidden, shell `/usr/bin/false`, its own
 *   primary group rather than `staff`, a member of `afk-lease` (which the
 *   agent's sudoers line names), and home mode 700. Its staging directory
 *   (`/Users/Shared/afk-leases/<name>`) is the lease user's, in the agent's
 *   group, mode 770: where its companion's socket, an app to install and a
 *   recording meet. Its pf anchor blocks all its egress until `allow`.
 * - `allow <name> {hosts, loopbackPorts, listenPorts, open}`: replaces what
 *   that lease user may reach: addresses (an IP or a CIDR, never a name), and
 *   ports on its Mac's loopback (the agent's listeners for the session's own
 *   ports); and the ports of its own loopback listeners the Mac may reach
 *   (its lease's Appium, AFK-1762). `open` is a build user's (AFK-2409):
 *   anywhere off the Mac but the private, shared and link-local ranges, in
 *   place of named hosts.
 * - `size <name>`: how many bytes its home holds, for the agent's build
 *   budget, which can't read inside it.
 * - `reset <name>`: stops every process the lease user runs, so an agent
 *   that restarted leaves no companion or simulator serving.
 * - `delete <name>`: refuses a name it did not make. Stops the user's
 *   processes, deletes its group, its home and its staging directory,
 *   flushes its anchor, and deletes its record, or retires it where macOS
 *   keeps it (`remove`).
 * - `list`: the users it made and has not deleted.
 * - `vmfence {jobs}`: what a VM host's build VMs may reach (AFK-1682): DHCP
 *   and each running job's own ports on the bridge, its proxy's and its
 *   forwards', and nothing else (AFK-2502). The agent sends every running
 *   VM's address and ports each time one starts or ends.
 * - `vmlayer {ip}`: the way out of the VM that `scripts/setup-mac-host.sh`
 *   boots to put afk's layer onto a golden image (AFK-3446): that address
 *   alone may reach the bridge's host side at `VM_LAYER_PORT`, where the
 *   script runs the VM runner's proxy in its `layer` mode. `vmlayer {}`
 *   closes it, and it closes itself `VM_LAYER_TTL_MS` after it opens. It is
 *   held beside the agent's `vmfence` list, and each load carries both, so
 *   neither sender drops the other's.
 * - `pasteboard <name> {op, udid, text}`: `simctl pbcopy` or `pbpaste` on a
 *   device in that lease user's own set (AFK-2688), as that user, but inside
 *   `afk-console`'s GUI session. simctl stages the text on a host pasteboard,
 *   which needs `pboard`, and launchd runs `pboard` only in a GUI session,
 *   which a lease user never has: without it simctl crashes and says nothing.
 *   Only root can put a process there, so this verb does it, with a fixed
 *   argv, an empty environment and the text on stdin, never logged. Each
 *   pbcopy leaves its text on a staging pasteboard simctl names by a random
 *   UUID and never clears, until the next boot; SIP keeps `pboard` from
 *   being restarted, and the security lead accepted that residue.
 *
 * It holds no secret, reads nothing from the agent but these verbs, and no
 * argument it runs a command with comes from the request except a name it
 * finds in its own ledger and addresses it has checked one by one.
 *
 * One dependency-free file, run by node's type stripping, like the agent.
 */
import { execFile } from "node:child_process";
import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { BlockList, isIP, createServer, type Socket } from "node:net";
import path from "node:path";

/** Where the agent reaches it: a socket in a root-owned directory, group the agent's, mode 660. */
export const HELPER_SOCKET = process.env.AFK_MAC_HELPER_SOCKET ?? "/var/run/afk-mac-helper.sock";
/** Its ledger and counter, root's alone. */
const STATE_DIR = process.env.AFK_MAC_HELPER_STATE ?? "/var/db/afk-mac-helper";
/** The agent's group: the socket's, and each staging directory's. */
const AGENT_GROUP = process.env.AFK_MAC_AGENT_GROUP ?? "afk-agent";
/** The group every lease user is in, which the agent's sudoers line runs commands as. */
export const LEASE_GROUP = "afk-lease";
/** Where each lease user's staging directory is. */
export const STAGING_ROOT = "/Users/Shared/afk-leases";
/** The helper's protocol: bumped whenever a verb changes. The served agent can't import it, so both name it (wire.test.ts pins them equal). */
export const HELPER_VERSION = 1;
export const HELPER_VERBS = ["hello", "create", "allow", "size", "reset", "delete", "list", "vmfence", "vmlayer", "pasteboard"] as const;
/** The user whose GUI session holds the host's one `pboard` (AFK-1821), where lease users' pbcopy and pbpaste run (AFK-2688). */
const CONSOLE_USER = process.env.AFK_MAC_CONSOLE_USER ?? "afk-console";
/** The most text `pasteboard` takes or gives, as the agent's pbcopy does. */
export const PASTEBOARD_MAX = 1_000_000;
const TOO_LONG = `the device's pasteboard holds more than ${PASTEBOARD_MAX} characters`;
const UDID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;
/** When this helper started: each start loads every anchor empty (AFK-2550). */
const STARTED_AT = new Date().toISOString();

/** What `hello` answers (AFK-2550). */
export interface HelperHello {
  version: number;
  verbs: string[];
  startedAt: string;
}

/** The first uid a lease user gets: past the uids System Settings hands people (501 on) and the spike's 502. */
export const FIRST_UID = 600;
/** A lease user's name is its uid's: never chosen by the agent. */
export const LEASE_NAME = /^afk-lease-(\d{3,7})$/;

/**
 * What a build user never reaches (AFK-2409): the private ranges (a LAN, a
 * cloud's VPC), the shared range a tailnet uses (the hub's door, other
 * Macs), link-local (a rented Mac's metadata service at 169.254.169.254),
 * multicast and broadcast, and IPv6's unique-local, link-local and
 * multicast. Everything else off the Mac is the internet, where registries are.
 */
export const OFF_LIMITS = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "224.0.0.0/4",
  "240.0.0.0/4",
  "fc00::/7",
  "fe80::/10",
  "ff00::/8",
];

/** Printer discovery's broadcasts (AFK-995): Epson's on 3289, Star's on 22222. */
const DISCOVERY_PORTS = [3289, 22222];

export interface LeaseUser {
  name: string;
  uid: number;
  home: string;
  staging: string;
}

interface Ledger {
  next: number;
  users: Record<string, { uid: number; createdAt: string }>;
  /** Users whose record macOS kept: everything else of theirs is gone. */
  retired?: Record<string, { uid: number; retiredAt: string }>;
}

/** What may reach the helper, and how it answers: one JSON line each way. */
export type HelperRequest =
  | { verb: "hello" }
  | { verb: "create" }
  | { verb: "allow"; name: string; hosts: string[]; loopbackPorts: number[]; listenPorts?: number[]; open?: boolean }
  | { verb: "size"; name: string }
  | { verb: "reset"; name: string }
  | { verb: "delete"; name: string }
  | { verb: "list" }
  | { verb: "vmfence"; jobs: VmFence[] }
  | { verb: "vmlayer"; ip?: string }
  | { verb: "pasteboard"; name: string; op: "copy" | "paste"; udid: string; text?: string };

/** One running build VM's address, and the ports of its job's forward listeners on the host's side of the bridge. */
export interface VmFence {
  ip: string;
  ports: number[];
}

/** pf's control, which the suite stands in for. */
export const pfTools = { pfctl: "/sbin/pfctl" };

function run(file: string, args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { timeout: 120_000, encoding: "utf8" }, (err, stdout, stderr) =>
      err ? reject(Object.assign(new Error(`${path.basename(file)} ${args[0] ?? ""}: ${(stderr || err.message).trim()}`), { code: (err as { code?: unknown }).code })) : resolve(stdout),
    );
    child.stdin?.end(input ?? "");
  });
}

const log = (...args: unknown[]) => console.log(new Date().toISOString(), ...args);

// ── The ledger ───────────────────────────────────────────────────────────────

function ledgerFile(): string {
  return path.join(STATE_DIR, "ledger.json");
}

export function readLedger(file = ledgerFile()): Ledger {
  if (!existsSync(file)) return { next: FIRST_UID, users: {} };
  const l = JSON.parse(readFileSync(file, "utf8")) as Ledger;
  return { next: Math.max(FIRST_UID, Number(l.next) || FIRST_UID), users: l.users ?? {}, retired: l.retired ?? {} };
}

function writeLedger(l: Ledger, file = ledgerFile()): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(`${file}.tmp`, JSON.stringify(l, null, 2), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

export function leaseUser(name: string, uid: number): LeaseUser {
  return { name, uid, home: path.join("/Users", name), staging: path.join(STAGING_ROOT, name) };
}

// ── pf ───────────────────────────────────────────────────────────────────────

/** A lease user's anchor, under `com.apple/`, which the stock pf.conf already evaluates, so the system's file is never touched. */
export function anchorOf(name: string): string {
  return `com.apple/${name}`;
}

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK.addAddress("::1", "ipv6");

/**
 * An address `allow` takes: an IPv4 or IPv6 address, or one with a prefix
 * length. Never a name, and never loopback: its Mac's loopback is reached only
 * on the ports `loopbackPorts` names (AFK-2100).
 */
export function checkHost(h: unknown): string {
  if (typeof h !== "string") throw new Error("a host is an address");
  const [ip, bits, extra] = h.split("/");
  const family = isIP(ip);
  if (!family || extra !== undefined) throw new Error(`${h.slice(0, 60)} is not an address`);
  if (bits !== undefined && !(/^\d{1,3}$/.test(bits) && Number(bits) <= (family === 4 ? 32 : 128))) throw new Error(`${h.slice(0, 60)} has no prefix length`);
  if (LOOPBACK.check(ip, family === 4 ? "ipv4" : "ipv6")) throw new Error(`${h.slice(0, 60)} is loopback`);
  return h;
}

/**
 * A lease user's rules (AFK-995's section 4): its Mac's loopback only on the
 * ports named, out only to the addresses named, and printer discovery's
 * broadcasts; everything else of its dropped. Traffic to any of the Mac's own
 * addresses goes over lo0, so the lo0 drop comes before the allow-list: an
 * allowed address that is the Mac's own (a printer it shares, a LAN prefix)
 * never opens the Mac's own services (AFK-2100). A stand-in printer on a lo0
 * alias is the Mac's own too, so a proof puts its stand-ins on another host. pf sees a user only on
 * TCP and UDP, and a name's lookup goes through mDNSResponder, not the user,
 * so this fences by address: the app's backend is reached through the
 * gateway, where names are enforced.
 *
 * A connection to one of its own loopback listeners named in `listenPorts`
 * passes in, and its state carries the user's answers out past the drop
 * (AFK-1762): pf takes an incoming connection's user to be its listener's,
 * and a connection from the agent, which no rule passes, has no state of its
 * own to carry them.
 *
 * A build user's rules are `open` (AFK-2409): builds fetch packages from
 * wherever a product's registries are, so it passes out anywhere but
 * `OFF_LIMITS`, the networks that are this Mac's reach rather than a
 * build's. Its lo0 is dropped as a lease user's is, but for its own jobs'
 * forward listeners, so it never reaches the agent, another job's forwards
 * or the Mac's own services.
 */
export function anchorRules(uid: number, hosts: string[], loopbackPorts: number[], listenPorts: number[] = [], open = false): string {
  const lines = [open ? `table <off> persist { ${OFF_LIMITS.join(" ")} }` : `table <allow> persist { ${hosts.join(" ")} }`];
  if (loopbackPorts.length > 0) {
    lines.push(`pass out quick on lo0 proto tcp from any to { 127.0.0.1 ::1 } port { ${loopbackPorts.join(" ")} } user ${uid} keep state`);
  }
  if (listenPorts.length > 0) {
    lines.push(`pass in quick on lo0 proto tcp from { 127.0.0.1 ::1 } to { 127.0.0.1 ::1 } port { ${listenPorts.join(" ")} } user ${uid} keep state`);
  }
  lines.push(`block drop out quick on lo0 all user ${uid}`);
  if (open) {
    lines.push(`block drop out quick from any to <off> user ${uid}`, `pass out quick proto { tcp udp } from any to any user ${uid} keep state`);
  } else {
    lines.push(
      `pass out quick proto { tcp udp } from any to <allow> user ${uid} keep state`,
      `pass out quick proto udp from any to 255.255.255.255 port { ${DISCOVERY_PORTS.join(" ")} } user ${uid} keep state`,
    );
  }
  lines.push(`block drop out quick all user ${uid}`, "");
  return lines.join("\n");
}

async function loadAnchor(name: string, uid: number, hosts: string[], loopbackPorts: number[], listenPorts: number[] = [], open = false): Promise<void> {
  await run(pfTools.pfctl, ["-a", anchorOf(name), "-f", "-"], anchorRules(uid, hosts, loopbackPorts, listenPorts, open));
}

/**
 * The anchor fencing a VM host's build VMs (AFK-1682), under `com.apple/` as
 * a lease user's is. A VM runs supply-chain code, and on Tart's NAT it
 * reached the host's SSH in AFK-995's spike. Its traffic arrives on the
 * bridge the NAT makes (`VM_BRIDGE`), before any NAT, so it is fenced there.
 * DHCP passes, and each running job's own ports on the host's side of the
 * bridge from that job's VM alone: the VM runner's proxy, which is its only
 * way out, and its forward listeners. Everything else a VM sends is dropped
 * (AFK-2502): the host's other services, another VM, DNS, which the host's
 * resolver would carry out as names, and the internet itself, which a VM
 * reaches only by name through the proxy. With no job, only DHCP passes.
 * While a golden image's layer is open (`vmlayer`), its VM passes to the
 * layer's proxy port alone, as a job's VM does to its own.
 */
export const VM_ANCHOR = "com.apple/afk-vms";
export const VM_BRIDGE = "bridge100";
/** Where the layer's proxy listens on the bridge (AFK-3446): `VM_LAYER_PORT` in vm-runner.mts, which this can't import (golden-layer.test.ts pins them equal). */
export const VM_LAYER_PORT = 3129;
/** How long a layer stays open unless the script closes it first, so one killed hard fails closed. */
export const VM_LAYER_TTL_MS = 60 * 60 * 1000;

export function vmAnchorRules(jobs: VmFence[], layer: string | null = null, bridge = VM_BRIDGE): string {
  const lines = [`pass in quick on ${bridge} proto udp from any port 68 to any port 67 keep state`];
  for (const j of jobs) {
    if (j.ports.length > 0) lines.push(`pass in quick on ${bridge} proto tcp from ${j.ip} to (${bridge}) port { ${j.ports.join(" ")} } keep state`);
  }
  if (layer) lines.push(`pass in quick on ${bridge} proto tcp from ${layer} to (${bridge}) port ${VM_LAYER_PORT} keep state`);
  lines.push(`block drop in quick on ${bridge} all`, "");
  return lines.join("\n");
}

/** A running VM's address as `vmfence` takes it: an IPv4 address in the private ranges a NAT hands out. */
export function checkVmIp(ip: unknown): string {
  if (typeof ip !== "string" || isIP(ip) !== 4) throw new Error("a VM's address is an IPv4 address");
  const private4 = new BlockList();
  private4.addSubnet("192.168.0.0", 16, "ipv4");
  private4.addSubnet("172.16.0.0", 12, "ipv4");
  private4.addSubnet("10.0.0.0", 8, "ipv4");
  if (!private4.check(ip, "ipv4")) throw new Error(`${ip} is not a NAT's address`);
  return ip;
}

/**
 * What the anchor holds: the agent's last `vmfence` list and the open layer,
 * if any. Each load replaces the anchor whole, so every load carries both,
 * and a helper that starts holds neither.
 */
const vmHeld: { jobs: VmFence[]; layer: { ip: string; timer: ReturnType<typeof setTimeout> } | null } = { jobs: [], layer: null };

async function loadVmAnchor(): Promise<void> {
  await run(pfTools.pfctl, ["-a", VM_ANCHOR, "-f", "-"], vmAnchorRules(vmHeld.jobs, vmHeld.layer?.ip ?? null));
}

/** Open the layer for one VM's address, or close it (`null`): it closes itself `VM_LAYER_TTL_MS` after it opens. */
async function setVmLayer(ip: string | null): Promise<{ layer: string | null; until?: string }> {
  if (vmHeld.layer) clearTimeout(vmHeld.layer.timer);
  vmHeld.layer = null;
  if (ip) {
    const timer = setTimeout(() => {
      if (vmHeld.layer?.timer !== timer) return;
      vmHeld.layer = null;
      log(`the layer for ${ip} closed itself after ${VM_LAYER_TTL_MS / 60_000} minutes`);
      queue = queue.then(() => loadVmAnchor().catch((e: Error) => log(`the VM fence: ${e.message}`)));
    }, VM_LAYER_TTL_MS);
    timer.unref();
    vmHeld.layer = { ip, timer };
  }
  await loadVmAnchor();
  return ip ? { layer: ip, until: new Date(Date.now() + VM_LAYER_TTL_MS).toISOString() } : { layer: null };
}

/** pf is off on a stock Mac. The helper holds a reference on it while it runs, as Apple's own users of pf do. */
let pfToken: string | null = null;
async function enablePf(): Promise<void> {
  const said = await run(pfTools.pfctl, ["-E"]).catch((e: Error) => e.message);
  pfToken = /Token\s*:\s*(\d+)/.exec(said)?.[1] ?? null;
  log(pfToken ? `pf enabled (token ${pfToken})` : `pf: ${said.trim().split("\n").at(-1)}`);
}

// ── The verbs ────────────────────────────────────────────────────────────────

/** Whether a uid or gid is taken on this Mac, by anyone. */
async function idTaken(id: number): Promise<boolean> {
  for (const [kind, key] of [["/Users", "UniqueID"], ["/Groups", "PrimaryGroupID"]] as const) {
    const said = await run("/usr/bin/dscl", [".", "-search", kind, key, String(id)]).catch(() => "");
    if (said.trim()) return true;
  }
  return false;
}

async function create(): Promise<LeaseUser> {
  const ledger = readLedger();
  let uid = ledger.next;
  while (await idTaken(uid)) uid++;
  const u = leaseUser(`afk-lease-${uid}`, uid);
  // The counter moves before anything is made, so a failure part-way never hands the uid out again.
  ledger.next = uid + 1;
  ledger.users[u.name] = { uid, createdAt: new Date().toISOString() };
  writeLedger(ledger);
  const dscl = (...args: string[]) => run("/usr/bin/dscl", [".", ...args]);
  await dscl("-create", `/Groups/${u.name}`);
  await dscl("-create", `/Groups/${u.name}`, "PrimaryGroupID", String(uid));
  await dscl("-create", `/Groups/${u.name}`, "RealName", `afk lease ${uid}`);
  await dscl("-create", `/Users/${u.name}`);
  for (const [key, value] of [
    ["UniqueID", String(uid)],
    ["PrimaryGroupID", String(uid)],
    ["UserShell", "/usr/bin/false"],
    ["NFSHomeDirectory", u.home],
    ["RealName", `afk lease ${uid}`],
    ["Password", "*"],
    ["IsHidden", "1"],
  ] as const) {
    await dscl("-create", `/Users/${u.name}`, key, value);
  }
  await dscl("-append", `/Groups/${LEASE_GROUP}`, "GroupMembership", u.name);
  await run("/usr/sbin/createhomedir", ["-c", "-u", u.name]).catch(() => "");
  if (!existsSync(u.home)) {
    mkdirSync(u.home, { mode: 0o700 });
    chownSync(u.home, uid, uid);
  }
  chmodSync(u.home, 0o700);
  // Its device set, which simctl does not make: the lease user owns it, inside its private home.
  mkdirSync(path.join(u.home, "sims"), { recursive: true, mode: 0o700 });
  chownSync(path.join(u.home, "sims"), uid, uid);
  const agentGid = Number((await run("/usr/bin/dscl", [".", "-read", `/Groups/${AGENT_GROUP}`, "PrimaryGroupID"])).split(":").at(-1)?.trim());
  if (!Number.isInteger(agentGid)) throw new Error(`there is no group ${AGENT_GROUP}`);
  mkdirSync(STAGING_ROOT, { recursive: true, mode: 0o711 });
  rmSync(u.staging, { recursive: true, force: true });
  mkdirSync(u.staging, { mode: 0o770 });
  chownSync(u.staging, uid, agentGid);
  chmodSync(u.staging, 0o770);
  await loadAnchor(u.name, uid, [], []);
  log(`created ${u.name}`);
  return u;
}

/** A name this helper made and has not deleted; anything else is refused. */
function ours(name: unknown): LeaseUser {
  const ledger = readLedger();
  const n = typeof name === "string" ? name : "";
  const m = LEASE_NAME.exec(n);
  const known = ledger.users[n];
  if (!m || !known || known.uid !== Number(m[1])) throw new Error(`${n.slice(0, 40) || "that"} is not a lease user this helper made`);
  return leaseUser(n, known.uid);
}

/**
 * Stops everything the user runs, or throws (AFK-2298). Its code is untrusted
 * and may fork past one pkill, so pkill goes again on every look, and the
 * user counts as stopped only where pgrep answers 1, "no process matched":
 * any other answer, an error included, is not "gone". At the deadline it
 * throws with the survivors' pids, never their command lines, and whatever
 * called it walks, removes and unfences nothing.
 */
async function stopProcesses(u: LeaseUser): Promise<void> {
  await run("/bin/launchctl", ["bootout", `user/${u.uid}`]).catch(() => "");
  let left = "";
  for (let i = 0; i < 20; i++) {
    await run("/usr/bin/pkill", ["-9", "-u", String(u.uid)]).catch(() => "");
    // pkill answers before the processes are gone.
    await new Promise((r) => setTimeout(r, 250));
    left = await run("/usr/bin/pgrep", ["-u", String(u.uid)]).then(
      (out) => out.split(/\s+/).filter((p) => /^\d+$/.test(p)).join(" ") || "unlisted",
      (e: { code?: unknown }) => (e.code === 1 ? "" : "unlisted"),
    );
    if (!left) return;
  }
  throw new Error(`${u.name} still runs ${left === "unlisted" ? "processes pgrep would not list" : `pids ${left.slice(0, 200)}`}, so it is left as it is`);
}

/**
 * Clears the ACLs in a home that is going (AFK-2101): on its real directories,
 * and on regular files with no other link, never through a symlink or onto a
 * hard link's inode. The lease user may have planted either, and `chmod -R -N`
 * clears a symlink's target and a hard link's file wherever they are on the
 * Mac. Run only once the user's processes are gone, so nothing in the home
 * changes under the walk.
 */
export async function stripAcls(home: string): Promise<void> {
  await run("/usr/bin/find", ["-P", home, "(", "-type", "d", "-o", "(", "-type", "f", "-links", "1", ")", ")", "-exec", "/bin/chmod", "-h", "-N", "{}", "+"]);
}

/**
 * A lease user goes: its processes, its membership of `afk-lease` (so the
 * agent's sudoers line runs nothing as it again), its group, its home with
 * every device and file it had, its staging directory and its anchor.
 * Nothing of it goes while any process of it lives (AFK-2298): stopProcesses
 * throws first, and the user stays in the ledger, fenced, for a later delete.
 *
 * Its record goes too where macOS lets it. On macOS 26 a LaunchDaemon may
 * make a user but not delete one: dscl and sysadminctl both answer
 * eDSPermissionError unless the helper has Full Disk Access, which only a
 * person in System Settings or an MDM profile can grant (seen on AFK-1005's
 * rented Mac), and it may not change one's attributes either. Without it
 * the record is retired as it stands: it was made with no password, no
 * shell and hidden, and now has no home, no group and no membership of
 * `afk-lease`, and its uid is never handed out again.
 */
async function remove(u: LeaseUser): Promise<{ deleted: boolean }> {
  await stopProcesses(u);
  await run("/usr/bin/dscl", [".", "-delete", `/Groups/${LEASE_GROUP}`, "GroupMembership", u.name]).catch(() => "");
  const there = () => run("/usr/bin/dscl", [".", "-read", `/Users/${u.name}`, "UniqueID"]).then(() => true, () => false);
  // sysadminctl removes the home, simulators and app containers included, which a daemon's own rm may not:
  // macOS guards other users' app data from any process without Full Disk Access. It deletes the record where
  // it may, and says 0 where it may not, so the record is asked after it. One at a time, as ever: concurrent
  // sysadminctl calls deadlocked in AFK-995's spike.
  await run("/usr/sbin/sysadminctl", ["-deleteUser", u.name]).catch(() => "");
  if (await there()) await run("/usr/bin/dscl", [".", "-delete", `/Users/${u.name}`]).catch(() => "");
  const deleted = !(await there());
  await run("/usr/bin/dscl", [".", "-delete", `/Groups/${u.name}`]).catch(() => "");
  // The home's template puts "everyone deny delete" ACLs on its folders, which bind root too, so they go first.
  // What is left of it, a hard link to a file that denies delete, stays: the uid and its home are never handed out again.
  if (existsSync(u.home)) {
    await stripAcls(u.home).catch((e) => log(`could not clear ${u.home}'s ACLs: ${(e as Error).message}`));
    try {
      rmSync(u.home, { recursive: true, force: true });
    } catch (e) {
      log(`left ${u.home}: ${(e as Error).message}`);
    }
  }
  rmSync(u.staging, { recursive: true, force: true });
  await run(pfTools.pfctl, ["-a", anchorOf(u.name), "-F", "all"]).catch(() => "");
  const ledger = readLedger();
  delete ledger.users[u.name];
  if (!deleted) (ledger.retired ??= {})[u.name] = { uid: u.uid, retiredAt: new Date().toISOString() };
  writeLedger(ledger);
  log(deleted ? `deleted ${u.name}` : `deleted all of ${u.name} but its record, which is retired: this helper has no Full Disk Access`);
  return { deleted };
}

/** The bytes a user's home holds, by du on its own filesystem, never following a link (AFK-2409). */
async function homeBytes(u: LeaseUser): Promise<number> {
  if (!existsSync(u.home)) return 0;
  const said = await run("/usr/bin/du", ["-skxP", u.home]).catch((e: Error) => (e as { stdout?: string }).stdout ?? "");
  const kb = Number(/^(\d+)/.exec(said.trim())?.[1]);
  if (!Number.isFinite(kb)) throw new Error(`du could not measure ${u.name}'s home`);
  return kb * 1024;
}

// ── The pasteboard ───────────────────────────────────────────────────────────

/**
 * What runs a lease user's pbcopy or pbpaste (AFK-2688): `launchctl asuser`
 * into the console user's GUI session, where `pboard` is, then sudo to the
 * lease user, then simctl on that user's own set with nothing of the
 * helper's environment. LANG is set because simctl reads stdin in it.
 */
export function pasteboardArgv(consoleUid: number, u: LeaseUser, op: "copy" | "paste", udid: string): string[] {
  return [
    "asuser", String(consoleUid),
    "/usr/bin/sudo", "-n", "-u", u.name, "-H",
    "/usr/bin/env", "-i", `HOME=${u.home}`, `USER=${u.name}`, "PATH=/usr/bin:/bin:/usr/sbin:/sbin", "LANG=en_US.UTF-8",
    "/usr/bin/xcrun", "simctl", "--set", path.join(u.home, "sims"), op === "copy" ? "pbcopy" : "pbpaste", udid,
  ];
}

/** Why a command failed: what it said on stderr, or, where it said nothing, how it ended (AFK-2688). */
export function failureOf(what: string, err: { code?: unknown; signal?: unknown; killed?: boolean; message: string }, stderr: string): string {
  const said = stderr.trim();
  if (said) return `${what}: ${said.slice(-2000)}`;
  if (err.killed) return `${what} timed out, saying nothing on stderr`;
  if (typeof err.signal === "string" && err.signal) return `${what} was killed by ${err.signal}, saying nothing on stderr`;
  if (typeof err.code === "number") return `${what} exited ${err.code}, saying nothing on stderr`;
  return `${what}: ${err.message.trim()}`;
}

/** Who is at the console: `/dev/console`'s owner. The suite stands in for it. */
export const consoleTools = { owner: (): number => statSync("/dev/console").uid };

/** The console user's uid, where it is at the console now: without its GUI session there is no pboard to reach. */
async function consoleUid(): Promise<number> {
  const uid = Number((await run("/usr/bin/dscl", [".", "-read", `/Users/${CONSOLE_USER}`, "UniqueID"])).split(":").at(-1)?.trim());
  if (!Number.isInteger(uid)) throw new Error(`there is no ${CONSOLE_USER}: run scripts/setup-mac-host.sh`);
  if (consoleTools.owner() !== uid) throw new Error(`pbcopy and pbpaste need ${CONSOLE_USER} logged in to the GUI, which it is from the boot after scripts/setup-mac-host.sh`);
  return uid;
}

/** Why a pasteboard's launchctl failed: past its bound, a pasteboard longer than PASTEBOARD_MAX; otherwise as failureOf says. */
export function pasteboardFailure(what: string, err: Parameters<typeof failureOf>[1], stderr: string): string {
  return (err as { code?: unknown }).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? TOO_LONG : failureOf(what, err, stderr);
}

async function pasteboard(u: LeaseUser, op: "copy" | "paste", udid: string, text: string): Promise<{ text: string } | { copied: true }> {
  const argv = pasteboardArgv(await consoleUid(), u, op, udid);
  const what = `simctl ${op === "copy" ? "pbcopy" : "pbpaste"}`;
  const out = await new Promise<string>((resolve, reject) => {
    // Bounded by what it reads (AFK-8990): maxBuffer counts bytes, and a character of the pasteboard's takes at most four of UTF-8, so an overrun is a pasteboard past PASTEBOARD_MAX, and says so.
    const child = execFile("/bin/launchctl", argv, { timeout: 60_000, encoding: "utf8", maxBuffer: 4 * PASTEBOARD_MAX, env: {} }, (err, stdout, stderr) =>
      err ? reject(new Error(pasteboardFailure(what, err, stderr))) : resolve(stdout),
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(text);
  });
  if (op === "copy") return { copied: true };
  if (out.length > PASTEBOARD_MAX) throw new Error(TOO_LONG);
  return { text: out };
}

/** Answer one request. Exported for the suite, which drives it with the commands stubbed. */
export async function answer(req: HelperRequest): Promise<unknown> {
  switch (req?.verb) {
    case "hello":
      return { version: HELPER_VERSION, verbs: [...HELPER_VERBS], startedAt: STARTED_AT } satisfies HelperHello;
    case "create":
      return create();
    case "allow": {
      const u = ours(req.name);
      // No count of afk's own bounds these lists (AFK-9890): the hosts fill the anchor's table, which pf holds to its
      // own table-entries hard limit (`pfctl -sm`) and refuses past it in pfctl's words; each port is one rule, and
      // with duplicates folded a list is at most the 64,512 ports above 1023; and LINE_MAX bounds the request whole.
      if (!Array.isArray(req.hosts)) throw new Error("allow takes a list of hosts");
      if (!Array.isArray(req.loopbackPorts)) throw new Error("allow takes a list of loopback ports");
      // An agent from before AFK-1762 names none.
      const listening = req.listenPorts ?? [];
      if (!Array.isArray(listening)) throw new Error("allow takes a list of listening ports");
      const hosts = [...new Set(req.hosts.map(checkHost))];
      const port = (p: unknown) => {
        if (!Number.isInteger(p) || (p as number) < 1024 || (p as number) > 65535) throw new Error(`${String(p).slice(0, 10)} is not a port above 1023`);
        return p as number;
      };
      const ports = [...new Set(req.loopbackPorts.map(port))];
      const listenPorts = [...new Set(listening.map(port))];
      if (req.open !== undefined && typeof req.open !== "boolean") throw new Error("allow's open is true or false");
      if (req.open && hosts.length > 0) throw new Error("an open allow names no hosts: it reaches everything off the Mac but the private ranges");
      await loadAnchor(u.name, u.uid, hosts, ports, listenPorts, req.open === true);
      return { allowed: req.open ? "open" : hosts.length, loopbackPorts: ports.length, listenPorts: listenPorts.length };
    }
    case "size":
      return { bytes: await homeBytes(ours(req.name)) };
    case "reset":
      await stopProcesses(ours(req.name));
      return { reset: true };
    case "delete":
      return remove(ours(req.name));
    case "list":
      return Object.entries(readLedger().users).map(([name, { uid }]) => leaseUser(name, uid));
    case "vmfence": {
      if (!Array.isArray(req.jobs) || req.jobs.length > 8) throw new Error("vmfence takes at most 8 VMs");
      const jobs = req.jobs.map((j) => {
        if (!Array.isArray(j?.ports) || j.ports.length > 16) throw new Error("a VM's forwards are at most 16 ports");
        const ports = j.ports.map((p: unknown) => {
          if (!Number.isInteger(p) || (p as number) < 1024 || (p as number) > 65535) throw new Error(`${String(p).slice(0, 10)} is not a port above 1023`);
          return p as number;
        });
        return { ip: checkVmIp(j.ip), ports };
      });
      vmHeld.jobs = jobs;
      await loadVmAnchor();
      return { fenced: jobs.length };
    }
    case "vmlayer":
      if (req.ip !== undefined && req.ip !== null) return setVmLayer(checkVmIp(req.ip));
      return setVmLayer(null);
    case "pasteboard": {
      const u = ours(req.name);
      if (req.op !== "copy" && req.op !== "paste") throw new Error("pasteboard's op is copy or paste");
      if (typeof req.udid !== "string" || !UDID.test(req.udid)) throw new Error("pasteboard takes a device's udid");
      if (req.op === "copy" && (typeof req.text !== "string" || req.text.length > PASTEBOARD_MAX)) throw new Error(`pasteboard's copy takes text, at most ${PASTEBOARD_MAX} characters`);
      if (req.op === "paste" && req.text !== undefined) throw new Error("pasteboard's paste takes no text");
      return pasteboard(u, req.op, req.udid, req.op === "copy" ? (req.text as string) : "");
    }
    default:
      throw new Error("the helper takes hello, create, allow, size, reset, delete, list, vmfence, vmlayer or pasteboard");
  }
}

// ── The socket ───────────────────────────────────────────────────────────────

/** One request at a time: users are made one by one, never in parallel, and pasteboards are staged one at a time. */
let queue: Promise<unknown> = Promise.resolve();
/** The longest request line: a pbcopy's text, which JSON may escape to six times its length (AFK-2688). */
const LINE_MAX = 6 * PASTEBOARD_MAX + 16_384;

export function serve(conn: Socket): void {
  let buf = "";
  conn.setEncoding("utf8");
  conn.setTimeout(10_000, () => conn.destroy());
  conn.on("data", (d: string) => {
    buf += d;
    if (buf.length > LINE_MAX) return conn.destroy();
    const nl = buf.indexOf("\n");
    if (nl < 0) return;
    conn.setTimeout(0);
    conn.removeAllListeners("data");
    let req: HelperRequest;
    try {
      req = JSON.parse(buf.slice(0, nl)) as HelperRequest;
    } catch {
      conn.end(`${JSON.stringify({ error: "a request is one JSON line" })}\n`);
      return;
    }
    // A hello reads nothing the queue changes, so it never waits behind a delete that takes minutes.
    if ((req as { verb?: unknown })?.verb === "hello") {
      void answer(req).then((ok) => conn.end(`${JSON.stringify({ ok })}\n`));
      return;
    }
    queue = queue.then(async () => {
      try {
        conn.end(`${JSON.stringify({ ok: await answer(req) })}\n`);
      } catch (e) {
        log(`${String((req as { verb?: unknown }).verb).slice(0, 20)}: ${(e as Error).message}`);
        conn.end(`${JSON.stringify({ error: (e as Error).message })}\n`);
      }
    });
  });
  conn.on("error", () => {});
}

async function main(): Promise<void> {
  if (process.getuid?.() !== 0) throw new Error("the helper runs as root");
  const agentGid = Number((await run("/usr/bin/dscl", [".", "-read", `/Groups/${AGENT_GROUP}`, "PrimaryGroupID"])).split(":").at(-1)?.trim());
  if (!Number.isInteger(agentGid)) throw new Error(`there is no group ${AGENT_GROUP}: run scripts/setup-mac-host.sh`);
  await enablePf();
  // A VM host's VMs are fenced from the start, before any job: no VM reaches the host while the agent is away.
  await loadVmAnchor().catch((e: Error) => log(`the VM fence: ${e.message}`));
  // Every anchor again, since pf forgets them across a reboot.
  for (const u of await (answer({ verb: "list" }) as Promise<LeaseUser[]>)) await loadAnchor(u.name, u.uid, [], []).catch((e: Error) => log(e.message));
  rmSync(HELPER_SOCKET, { force: true });
  const server = createServer(serve);
  await new Promise<void>((resolve) => server.listen(HELPER_SOCKET, resolve));
  chownSync(HELPER_SOCKET, 0, agentGid);
  chmodSync(HELPER_SOCKET, 0o660);
  log(`listening on ${HELPER_SOCKET}`);
  const quit = () => {
    server.close();
    rmSync(HELPER_SOCKET, { force: true });
    if (pfToken) void run(pfTools.pfctl, ["-X", pfToken]).finally(() => process.exit(0));
    else process.exit(0);
  };
  process.on("SIGTERM", quit);
  process.on("SIGINT", quit);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e: Error) => {
    console.error(e.message);
    process.exit(1);
  });
}
