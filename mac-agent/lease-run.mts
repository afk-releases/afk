/**
 * What the Mac service's agent runs as a lease user besides xcrun and the
 * companion (AFK-1762): a lease's Appium, and a way into its simulator's web
 * inspector. Root's, at /opt/afk/lease-run.mts, run through the wrapper
 * /opt/afk/lease-run that `scripts/setup-mac-host.sh` writes and the agent's
 * sudoers line names, so the agent reaches either only as
 * `sudo -n -u <lease user> -H /opt/afk/lease-run <verb> …`. Five verbs, no
 * free-form program:
 *
 * - `hello`: its version and its verbs, as one JSON line (AFK-2550). It reads
 *   nothing, so the agent runs it as itself, with no sudo, to know before a
 *   job whether this Mac's lease-run can run it.
 * - `appium <port> <capabilities>`: the pinned Appium in /opt/afk, on
 *   loopback and that port alone, with those default capabilities. Appium
 *   refuses an APPIUM_HOME it can't write, so the lease user gets one of its
 *   own in its home, holding the pinned install's package.json and a link to
 *   its node_modules, whose manifest the setup built. It lives as long as
 *   Appium does: signals are passed on, and its exit is this one's.
 * - `inspector <udid>`: the web inspector of the user's own simulator with
 *   that udid, connected and piped to stdin and stdout until either side
 *   closes. Its socket is held open by the device's `launchd_sim`, in the
 *   lease user's private home, where the agent can't go. "connected" on
 *   stderr says the pipe is up; anything else there is why it isn't.
 * - `exec`: a build user's command (AFK-2409). A build or test runs its
 *   repo's steps, xcodebuild and what reads their output as the repo's
 *   build user, never as the agent, which holds the Mac's token. The
 *   command comes as stdin's first line, JSON `{argv, cwd, env}`, never in
 *   argv, where `ps` shows every user a command line; the rest of stdin is
 *   the command's. Its environment is the user's own HOME, USER, a plain
 *   PATH and a TMPDIR in its home, and what `env` names; nothing of the
 *   agent's reaches it, since sudo has reset its environment. It runs in its
 *   own process group, signals are passed on, and its exit is this one's.
 * - `simctl <args>`: `/usr/bin/xcrun simctl <args>`, which the agent's
 *   sudoers line lets it run as the user directly, for what the agent stops
 *   with SIGINT: a recording, which simctl finalises only then, and the log
 *   stream read beside it (AFK-2687). sudo with no pty relays no SIGINT to
 *   its command, but it relays SIGTERM, so a SIGTERM here reaches xcrun as
 *   SIGINT. SIGINT and SIGHUP are passed on as they are, and its exit is
 *   this one's.
 *
 * One dependency-free file, run by node's type stripping, like the agent.
 */
import { constants as bufferConstants } from "node:buffer";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { copyFileSync, mkdirSync, realpathSync, rmSync, symlinkSync, readlinkSync } from "node:fs";
import { connect } from "node:net";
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

/** lease-run's protocol: bumped whenever a verb changes. The served agent can't import it, so both name it (wire.test.ts pins them equal). */
export const LEASE_RUN_VERSION = 1;
export const LEASE_RUN_VERBS = ["hello", "appium", "inspector", "exec", "simctl"] as const;

/** What `hello` prints (AFK-2550). */
export interface LeaseRunHello {
  version: number;
  verbs: string[];
}

/** Where the setup put afk's tools, root's. */
export const LEASE_TOOLS = process.env.AFK_MAC_LEASE_TOOLS ?? "/opt/afk";
/** Pinned with mac-agent/agent.mts (APPIUM_VERSION) and scripts/setup-mac-host.sh. */
export const APPIUM_VERSION = "2.13.1";

const UDID = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;

/** The pinned Appium the setup installed, root's. */
export function appiumInstall(tools = LEASE_TOOLS): { dir: string; script: string } {
  const dir = path.join(tools, `appium-${APPIUM_VERSION}`);
  return { dir, script: path.join(dir, "node_modules", "appium", "index.js") };
}

/** `appium`'s arguments, checked: a port, and capabilities as a JSON object. */
export function appiumArgs(argv: string[]): { port: number; caps: string } {
  const [p, caps, ...rest] = argv;
  const port = Number(p);
  if (rest.length > 0 || !/^\d{1,5}$/.test(p ?? "") || port < 1024 || port > 65535) throw new Error("appium takes a port (1024–65535) and capabilities");
  let parsed: unknown;
  try {
    parsed = JSON.parse(caps ?? "");
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("appium's capabilities are a JSON object");
  return { port, caps: JSON.stringify(parsed) };
}

/** The lease user's own APPIUM_HOME: the install's package.json, and a link to its node_modules. */
export function ownAppiumHome(home: string, install = appiumInstall().dir): string {
  const own = path.join(home, `appium-${APPIUM_VERSION}`);
  mkdirSync(own, { recursive: true, mode: 0o700 });
  // The install's copy is read-only, and so is a copy of it: replaced, never written over.
  rmSync(path.join(own, "package.json"), { force: true });
  copyFileSync(path.join(install, "package.json"), path.join(own, "package.json"));
  const link = path.join(own, "node_modules");
  let had: string | null = null;
  try {
    had = readlinkSync(link);
  } catch {
    // Not there yet.
  }
  if (had !== path.join(install, "node_modules")) {
    rmSync(link, { recursive: true, force: true });
    symlinkSync(path.join(install, "node_modules"), link);
  }
  return own;
}

function appium(argv: string[]): void {
  const { port, caps } = appiumArgs(argv);
  const home = process.env.HOME;
  if (!home || home === "/") throw new Error("appium needs the lease user's HOME: run it with sudo -H");
  const install = appiumInstall();
  // sudo has already reset the environment to its own few variables.
  const env = { ...process.env, HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", APPIUM_HOME: ownAppiumHome(home, install.dir) };
  const child = spawn(process.execPath, [install.script, "--address", "127.0.0.1", "--port", String(port), "--default-capabilities", caps], { env, stdio: "inherit" });
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, () => child.kill(sig));
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}

/** The web inspector's socket among a launchd_sim's open Unix sockets (`lsof -Fn`): what Safari's Develop menu reaches. As the agent's own. */
export function inspectorSocketIn(lsof: string): string | null {
  const line = lsof.split("\n").find((l) => l.startsWith("n") && l.endsWith("/com.apple.webinspectord_sim.socket"));
  return line ? line.slice(1) : null;
}

/** The pid of the launchd_sim serving a device, from a `ps -axo pid=,args=` listing: its command line names the device's directory. As the agent's own. */
export function launchdSimOf(ps: string, udid: string): number | null {
  for (const line of ps.split("\n")) {
    const m = /^\s*(\d+)\s+(\S*launchd_sim)\s(.*)$/.exec(line);
    if (m && m[3].includes(`/${udid}/data/`)) return Number(m[1]);
  }
  return null;
}

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(file, args, { encoding: "utf8", maxBuffer: CHILD_OUTPUT_BYTES, timeout: 30_000 }, (err, out, stderr) => (err ? reject(new Error(`${overrunOf(err)}${(stderr || err.message).trim()}`)) : resolve(out))),
  );
}

async function inspector(argv: string[]): Promise<void> {
  const [udid, ...rest] = argv;
  if (rest.length > 0 || !UDID.test(udid ?? "")) throw new Error("inspector takes a device's udid");
  // Only this user's own launchd_sim answers lsof, so another user's device is never reached.
  const pid = launchdSimOf(await run("/bin/ps", ["-axo", "pid=,args="]), udid);
  if (!pid) throw new Error(`simulator ${udid} is not booted on this Mac`);
  const socket = inspectorSocketIn(await run("/usr/sbin/lsof", ["-a", "-p", String(pid), "-U", "-Fn"]).catch(() => ""));
  if (!socket) throw new Error(`simulator ${udid} has no web inspector socket open yet`);
  const conn = connect(socket);
  await new Promise<void>((resolve, reject) => {
    conn.once("connect", resolve);
    conn.once("error", reject);
  });
  process.stderr.write("connected\n");
  process.stdin.pipe(conn);
  conn.pipe(process.stdout);
  process.stdin.on("end", () => conn.end());
  conn.on("close", () => process.exit(0));
  conn.on("error", () => process.exit(1));
}

/** What `exec` is asked to run: an absolute program, a directory in the user's home, and variables by name. */
export interface ExecSpec {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Variables `exec` sets itself, which `env` may not name: who the user is, and what the dynamic linker or a shell would load. */
const OWN_ENV = new Set(["HOME", "USER", "LOGNAME", "SHELL", "SUDO_USER", "SUDO_UID", "SUDO_GID", "SUDO_COMMAND"]);

/**
 * `exec`'s first line, checked against the user's home: a program by absolute
 * path, a working directory inside the home (where it is, links resolved),
 * and variables by plain name, none of them `exec`'s own or the dynamic
 * linker's.
 */
export function execSpec(line: string, home: string): ExecSpec {
  let parsed: Partial<ExecSpec> | null;
  try {
    parsed = JSON.parse(line) as Partial<ExecSpec>;
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed !== "object") throw new Error("exec takes {argv, cwd, env} as its first line");
  const { argv, cwd, env = {} } = parsed;
  if (!Array.isArray(argv) || argv.length === 0 || argv.some((a) => typeof a !== "string")) throw new Error("exec's argv is a list of strings");
  if (!path.isAbsolute(argv[0])) throw new Error("exec runs a program by its absolute path");
  if (typeof cwd !== "string" || !path.isAbsolute(cwd)) throw new Error("exec's cwd is an absolute path");
  const own = realpathSync(home);
  const at = realpathSync(cwd);
  if (at !== own && !at.startsWith(`${own}/`)) throw new Error("exec runs only inside the user's own home");
  if (typeof env !== "object" || Array.isArray(env)) throw new Error("exec's env is an object");
  for (const [k, v] of Object.entries(env)) {
    if (!ENV_NAME.test(k) || OWN_ENV.has(k) || k.startsWith("DYLD_")) throw new Error(`exec does not set ${k.slice(0, 40)}`);
    if (typeof v !== "string") throw new Error(`exec's ${k} is not a string`);
  }
  return { argv, cwd: at, env };
}

/** The environment `exec` gives a command: the user's own, a plain PATH, a TMPDIR in its home, then what the spec names. */
export function execEnv(home: string, user: string, env: Record<string, string>): Record<string, string> {
  return { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", TMPDIR: path.join(home, "tmp"), LANG: "en_US.UTF-8", ...env, HOME: home, USER: user, LOGNAME: user };
}

/** Stdin's first line, and a stream of the rest. */
function firstLine(): Promise<{ line: string; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      const nl = buf.indexOf(10);
      if (nl >= 0) {
        process.stdin.off("data", onData);
        process.stdin.pause();
        resolve({ line: buf.subarray(0, nl).toString("utf8"), rest: buf.subarray(nl + 1) });
      } else if (buf.length > 1_048_576) reject(new Error("exec's first line is over 1 MB"));
    };
    process.stdin.on("data", onData);
    process.stdin.once("end", () => reject(new Error("exec takes {argv, cwd, env} as its first line")));
  });
}

async function exec(argv: string[]): Promise<void> {
  if (argv.length > 0) throw new Error("exec takes its command on stdin, never in argv");
  const home = process.env.HOME;
  const user = process.env.USER ?? process.env.LOGNAME;
  if (!home || home === "/" || !user) throw new Error("exec needs the user's HOME: run it with sudo -H");
  const { line, rest } = await firstLine();
  const spec = execSpec(line, home);
  const env = execEnv(home, user, spec.env);
  mkdirSync(env.TMPDIR, { recursive: true, mode: 0o700 });
  const child = spawn(spec.argv[0], spec.argv.slice(1), { cwd: spec.cwd, env: env as NodeJS.ProcessEnv, stdio: ["pipe", "inherit", "inherit"], detached: true });
  child.stdin!.on("error", () => {});
  if (rest.length) child.stdin!.write(rest);
  process.stdin.pipe(child.stdin!);
  process.stdin.resume();
  // Its whole group, so a step's children go with it.
  const pass = (sig: NodeJS.Signals) => {
    try {
      process.kill(-child.pid!, sig);
    } catch {
      // Gone.
    }
  };
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, () => pass(sig));
  child.on("error", (e) => {
    process.stderr.write(`${e.message}\n`);
    process.exit(127);
  });
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}

/** What `simctl` passes a signal it is sent on as: SIGTERM, the one sudo relays, as the SIGINT that ends a recording whole (AFK-2687). */
export const SIMCTL_SIGNALS = { SIGTERM: "SIGINT", SIGINT: "SIGINT", SIGHUP: "SIGHUP" } as const satisfies Record<string, NodeJS.Signals>;

/**
 * `xcrun simctl <args>` as this user, its stdio this one's. `xcrun` is the
 * suite's to stand in for. The relay is listening before xcrun starts
 * (AFK-14823): a stop sent once xcrun is up but before the relay listened
 * killed this process outright, leaving xcrun recording with the agent's
 * pipe held open, so the agent's stop never ended. Node runs a handler only
 * once this function returns, by which time `child` is set.
 */
export function simctl(argv: string[], xcrun = "/usr/bin/xcrun"): void {
  if (argv.length === 0) throw new Error("simctl takes simctl's arguments");
  let child: ChildProcess | null = null;
  for (const [sig, as] of Object.entries(SIMCTL_SIGNALS)) process.on(sig, () => child?.kill(as));
  child = spawn(xcrun, ["simctl", ...argv], { stdio: "inherit" });
  child.on("error", (e) => {
    process.stderr.write(`${e.message}\n`);
    process.exit(127);
  });
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}

async function main(): Promise<void> {
  const [verb, ...rest] = process.argv.slice(2);
  if (verb === "hello") process.stdout.write(`${JSON.stringify({ version: LEASE_RUN_VERSION, verbs: [...LEASE_RUN_VERBS] } satisfies LeaseRunHello)}\n`);
  else if (verb === "appium") appium(rest);
  else if (verb === "inspector") await inspector(rest);
  else if (verb === "exec") await exec(rest);
  else if (verb === "simctl") simctl(rest);
  else throw new Error("lease-run takes hello, appium, inspector, exec or simctl");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e: Error) => {
    process.stderr.write(`${e.message}\n`);
    process.exit(2);
  });
}
