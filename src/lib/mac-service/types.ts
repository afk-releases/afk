/**
 * The Mac service's nouns (AFK-646): a Mac in the pool, and a job on it.
 * Shared by the store, the coordinator, the routes and the Macs card; the
 * agent (`mac-agent/agent.mts`) speaks the same shapes over HTTP.
 */

/** An Xcode a Mac has, as its agent reported it. */
export interface MacXcode {
  /** "26.3", the short version. */
  version: string;
  build?: string;
  /** Where it is on that Mac; a job picks it with DEVELOPER_DIR. */
  path?: string;
  /** The one xcode-select names. */
  selected?: boolean;
}

/** A simulator runtime a Mac has: "iOS 26.2". */
export interface MacRuntime {
  platform: string;
  version: string;
}

/** A device in a Mac's default set, which a lease may clone (`from`). */
export interface MacDevice {
  udid: string;
  name: string;
  state: string;
}

/**
 * A device on a Mac's own network (AFK-644), found at each hello: a printer
 * a session may lease, or a physical iPhone or iPad paired with that Mac (a
 * till), which a session leases too (AFK-645).
 */
export interface MacNetworkDevice {
  kind: "printer" | "till";
  /** As people name it: a printer's Bonjour name, a till's device name. */
  name: string;
  /** "TM-m30III", "iPhone 15". */
  model?: string;
  /** A printer CUPS already offers as a driverless destination, for `lp -d`. */
  destination?: string;
  /** A printer that takes raw bytes (ESC/POS, PCL) on a socket, usually :9100. */
  host?: string;
  port?: number;
  /** A till's devicectl identifier. */
  id?: string;
  /** A till's connection, as devicectl says it: "connected", "available (paired)". */
  state?: string;
}

/**
 * An agent's report of its network, kept to the shape and sizes afk shows; anything else is dropped. An agent too old to report one reports nothing.
 * Every device is kept, the hello's own bound (`MACHINE_BODY_MAX`) holding how many, so no printer or till on the network goes unseen (AFK-8995).
 */
export function readNetwork(v: unknown): MacNetworkDevice[] {
  if (!Array.isArray(v)) return [];
  const str = (x: unknown, max = 200) => (typeof x === "string" && x.trim() ? x.trim().slice(0, max) : undefined);
  const out: MacNetworkDevice[] = [];
  for (const d of v) {
    if (!d || typeof d !== "object") continue;
    const r = d as Record<string, unknown>;
    const kind = r.kind === "printer" || r.kind === "till" ? r.kind : null;
    const name = str(r.name);
    if (!kind || !name) continue;
    const port = typeof r.port === "number" && Number.isInteger(r.port) && r.port > 0 && r.port < 65536 ? r.port : undefined;
    const device: MacNetworkDevice = { kind, name };
    for (const [key, value] of [
      ["model", str(r.model)],
      ["destination", str(r.destination)],
      ["host", str(r.host, 255)],
      ["id", str(r.id)],
      ["state", str(r.state, 60)],
    ] as const) {
      if (value !== undefined) device[key] = value;
    }
    if (port !== undefined) device.port = port;
    out.push(device);
  }
  return out;
}

/**
 * The roles a Mac holds (AFK-1005), each a kind of work it takes: the **VM
 * host** builds and tests, the **simulator host** leases simulators, the
 * **device host** leases the tills paired with it, and the **peripheral
 * host** leases the printers on its network. One Mac may hold all four, and
 * a pool adds Macs for whichever it is short of. An agent names its roles at
 * each hello; one that names none (an agent from before AFK-1005) holds all.
 */
export const MAC_ROLES = ["vm", "simulator", "device", "peripheral"] as const;
export type MacRole = (typeof MAC_ROLES)[number];

/** How the Macs card and a refusal name a role. */
export const MAC_ROLE_NAMES: Record<MacRole, string> = {
  vm: "VM host",
  simulator: "simulator host",
  device: "device host",
  peripheral: "peripheral host",
};

/** The role a kind of job needs of the Mac that takes it. */
export function roleOf(kind: MacJobKind): MacRole {
  if (kind === "simulator") return "simulator";
  if (kind === "till") return "device";
  if (kind === "printer") return "peripheral";
  return "vm";
}

/** An agent's roles as it named them, known ones only, in their own order; every role where it named none. */
export function readRoles(v: unknown): MacRole[] {
  if (!Array.isArray(v)) return [...MAC_ROLES];
  return MAC_ROLES.filter((r) => v.includes(r));
}

/**
 * Why each of a Mac's roles can't run now (AFK-2550), as its agent says at
 * each hello: a helper of its that is silent or older than the agent, or a
 * VM host's runner that is down. A role it can run is left out, so `{}` is
 * every role ready. `appium` is the part of the simulator role that serves
 * Appium (AFK-5012): where WebDriverAgent can't start on this boot, its
 * `appium: true` leases wait while its other leases are placed. `upkeep` is
 * the host's upkeep whose last run failed (AFK-2892), with its last lines: it
 * holds no role back by itself, and a role its failure leaves too old says so
 * under that role.
 */
export type MacUnready = Partial<Record<MacRole | "appium" | "upkeep", string>>;

/** What can be unready on a Mac, in a hello's order: its roles, then the simulator role's Appium, then the host's upkeep. */
export const MAC_UNREADY_PARTS = [...MAC_ROLES, "appium", "upkeep"] as const;

/** A hello's `unready`, known roles only, each reason bounded; null where the agent said none, which is unknown, never ready (an agent from before AFK-2550). */
export function readUnready(v: unknown): MacUnready | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const out: MacUnready = {};
  for (const r of MAC_UNREADY_PARTS) {
    const why = (v as Record<string, unknown>)[r];
    if (typeof why === "string" && why) out[r] = why.slice(0, 300);
  }
  return out;
}

export interface Mac {
  id: string;
  name: string;
  model: string | null;
  memoryGb: number | null;
  /** Where this Mac is: an address on the tailnet, or 127.0.0.1. Its companions are reached through its agent (AFK-681), not here. */
  host: string | null;
  /** The agent runs on the Mac afk itself runs on. */
  local: boolean;
  agentVersion: string | null;
  buildSlots: number;
  simSlots: number;
  xcodes: MacXcode[];
  runtimes: MacRuntime[];
  deviceTypes: string[];
  devices: MacDevice[];
  /** Printers and tills on its network (AFK-644). */
  network: MacNetworkDevice[];
  /** What it takes (AFK-1005). */
  roles: MacRole[];
  /** Its simulator leases run as one-shot macOS users its root helper makes, one per session, never as its agent's own user (AFK-1005). */
  leaseUsers: boolean;
  /**
   * It joined with a code the hub deploying this environment minted (AFK-9550): a Do's environment's agent
   * in a throwaway VM, whose account is the VM's own. Set at the join alone, never from a hello.
   */
  guest: boolean;
  /** Why each role it can't run now can't (AFK-2550); null where its agent never said, as one from before. */
  unready: MacUnready | null;
  draining: boolean;
  joinedAt: string;
  lastSeenAt: string | null;
  forgottenAt: string | null;
}

/** What an agent says of its Mac at each hello. */
export type MacReport = Pick<
  Mac,
  "name" | "model" | "memoryGb" | "host" | "local" | "agentVersion" | "buildSlots" | "simSlots" | "xcodes" | "runtimes" | "deviceTypes" | "devices" | "network" | "roles" | "leaseUsers" | "unready"
>;

/**
 * A printer lease (AFK-644) and a till lease (AFK-645) hold no slot of the Mac's: the device is its own, one session at a time.
 * An `agent` is a Do's own environment's Mac agent (AFK-1683): its branch's agent in a VM on a VM host, for as long as the
 * environment stands, holding a build slot as a build's VM does.
 */
export type MacJobKind = "build" | "test" | "simulator" | "printer" | "till" | "agent";

/**
 * - `queued`: waiting for a Mac with a free slot.
 * - `running`: a build or test on a Mac.
 * - `leased`: a simulator, booted and the session's; a printer or a till, the session's alone.
 * - `done`, `failed`: how a build or test ended; `released`: a lease given back.
 * - `cancelled`: given up before it ran, or stopped while it did.
 */
export type MacJobState = "queued" | "running" | "leased" | "done" | "failed" | "released" | "cancelled";

/** The states a job ends in: nothing moves it on from one, and nothing is left to stop. */
export const JOB_ENDED: ReadonlySet<MacJobState> = new Set<MacJobState>(["done", "failed", "released", "cancelled"]);

export const LIVE_JOB_STATES: MacJobState[] = ["queued", "running", "leased"];

/**
 * A lease that is up (AFK-5199): leased, and not given back. A lease given
 * back stays `leased`, with `stopRequestedAt`, until its Mac has shut its
 * device down and said so, and nothing reaches it meanwhile.
 */
export function leaseUp(job: Pick<MacJob, "state" | "stopRequestedAt">): boolean {
  return job.state === "leased" && !job.stopRequestedAt;
}

/** Why the service ends a job its Mac was lost under: the line's end, never the job's own (AFK-8842). */
export const MAC_LOST = {
  restarted: "the Mac's agent restarted",
  forgotten: "the Mac was forgotten from the pool",
  offline: "the Mac went offline",
} as const;

/** What a job needs of the Mac that takes it. Every field is optional. */
export interface MacJobNeeds {
  /** An Xcode version, "26.3"; a prefix matches ("26" takes any 26.x). */
  xcode?: string;
  /** A runtime, "iOS 26.2" or "26.2". */
  runtime?: string;
  /** A device type the Mac can create, "iPhone 17". */
  deviceType?: string;
  /** A device in the Mac's default set to clone, by udid or name. */
  device?: string;
  /** A printer on the Mac's network, by name (a printer lease's). */
  printer?: string;
  /** A till paired with the Mac, by name or devicectl identifier (a till lease's). */
  till?: string;
  /** This Mac only, by id or name. */
  mac?: string;
  /** Warmth: the Mac to choose where it is free, the one this session's device or this repo's DerivedData is on. */
  preferMac?: string;
}

export interface MacJob {
  id: string;
  kind: MacJobKind;
  sessionId: string | null;
  todoRef: string | null;
  /** How the card names it: "Build · Shop (Debug)", "Simulator · iPhone 17". */
  label: string;
  needs: MacJobNeeds;
  /** What the agent runs: the repo, commit and steps of a build, the device of a lease. */
  spec: Record<string, unknown>;
  state: MacJobState;
  macId: string | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  /** When the Mac was handed it. Null while assigned and not yet picked up. */
  dispatchedAt: string | null;
  /** Cancel or release was asked for and the Mac has not yet said it is done. */
  stopRequestedAt: string | null;
  /** A build's products, a lease's device and companion. */
  result: Record<string, unknown> | null;
  /** The tail of its log. */
  log: string | null;
  error: string | null;
}

/** The slot a kind of job takes; a printer or till lease takes its device, not a slot of the Mac's. */
export function slotOf(kind: MacJobKind): "builds" | "sims" | "device" {
  return kind === "printer" || kind === "till" ? "device" : kind === "simulator" ? "sims" : "builds";
}

/** The device a printer or till lease holds, as one key across the pool: one session at a time on each. */
export function deviceKey(job: Pick<MacJob, "kind" | "needs">): string | null {
  if (job.kind === "printer") return `printer:${printerKey(job.needs.printer ?? "")}`;
  if (job.kind === "till") return `till:${printerKey(job.needs.till ?? "")}`;
  return null;
}

/** A Mac's paired till, by its name or its devicectl identifier, case aside. */
export function tillOn(mac: Pick<Mac, "network">, nameOrId: string): MacNetworkDevice | null {
  const want = printerKey(nameOrId);
  return mac.network.find((d) => d.kind === "till" && (printerKey(d.name) === want || (d.id && printerKey(d.id) === want))) ?? null;
}

/**
 * The client a till or printer on one Mac serves (AFK-4143), as a person set
 * it on Settings › Macs. `key` is `printerKey` of the device's name on that
 * Mac. A device with none serves nobody.
 */
export interface MacDeviceClient {
  macId: string;
  kind: MacNetworkDevice["kind"];
  key: string;
  clientId: string;
}

/** A printer's own name on every Mac that reaches it, which is what is leased. */
export function printerKey(name: string): string {
  return name.trim().toLowerCase();
}

/** A Mac's printer by name, case aside. */
export function printerOn(mac: Pick<Mac, "network">, name: string): MacNetworkDevice | null {
  return mac.network.find((d) => d.kind === "printer" && printerKey(d.name) === printerKey(name)) ?? null;
}

// ---------------------------------------------------------------------------
// What the hub tells a Mac's agent (AFK-1096). The agent takes these with
// `import type`, which node's type stripping erases, so the single file afk
// serves it still runs on its own. Keep this file free of runtime imports the
// agent would need.

/** Where a job's identity is: a session's working credential, or a delivery's secrets. Refs only, never a secret. */
export type SigningSource =
  | { source: "working"; envVar: string }
  | { source: "delivery"; identity: string; ascKey: string; files?: Record<string, string> };

/** What a build or a test runs: its repo at a commit, and how. */
export interface BuildSpec {
  repo: { slug: string; name: string; remotePath: string };
  ref: string;
  steps?: string[];
  project?: string | null;
  workspace?: string | null;
  scheme?: string | null;
  configuration?: string | null;
  sdk?: string | null;
  destination?: string | null;
  swiftPackage?: string | null;
  extraArgs?: string[];
  /** A test's environment, handed to its runner (AFK-695), or to a journey's command. */
  env?: Record<string, string>;
  /**
   * A lander check's changed paths (AFK-3257): its landing's
   * `pathsOf(change)`, empty where no landing is behind the run (a scheduled
   * check, a recording). The agent writes them, one a line, to a file outside
   * the checkout, and names it `AFK_CHANGED_PATHS` to the steps, the test
   * runner and a journey's command. Absent for a check that declares a key or
   * a landing that changes a path no line can hold; an agent from before
   * ignores it, and the job runs without the variable.
   */
  changedPaths?: string[];
  /** A journey check's run (AFK-1858): its command, run against a fresh simulator of `device`'s type with the scheme's app on it, and the report it writes, in the repo. */
  journey?: { run: string; device: string; appium: boolean; report: string | null; record?: MacRecordSpec };
  /**
   * afk's recording kit (AFK-1864), by file name: added as a recording's job
   * goes to its Mac, as `egress` is, never stored, so what runs beside a
   * journey's command is always afk's own plugin's.
   */
  kit?: Record<string, string>;
  /** Sign with an identity afk hands this job alone, fetched once it runs (AFK-645): a device build's development signing, a delivery's distribution signing. */
  signing?: SigningSource;
  /** A delivery's archive (AFK-645): archived at this build number, exported for App Store Connect, then validated, or uploaded. */
  archive?: { buildNumber: string; upload: boolean } | null;
  /** A lander check's services, reached on this Mac's loopback through afk (AFK-910), and afk's side port it dials back on. */
  forward?: { id: string; services: { name: string; ports: number[] }[]; port?: number | null };
  /** Ports on the session's machine (AFK-896), reached as a forward keyed by this job, on `reachPort`, afk's side port. */
  reach?: number[];
  reachPort?: number | null;
  /**
   * What the job's VM may reach on a VM host (AFK-2502), set by the hub as it
   * hands the job over and never stored: hosts, each optionally with its
   * port, and domains refused with everything under them.
   */
  egress?: { allow: string[]; refuse: string[] };
}

/**
 * A Do's own environment's Mac agent (AFK-1683): the agent its environment
 * serves, which is its branch's, run in a throwaway VM on a VM host and
 * joined to that environment alone, until the environment goes.
 */
export interface EnvAgentSpec {
  /**
   * The environment it joins: its product and name, its host, its machines
   * door as the environment names it (a ClusterIP in its own cluster), and
   * the public certificate of the CA that signs that door.
   */
  environment: { product: string; name: string; host: string; door: string; ca: string };
  /** The roles the agent in the VM names. */
  roles: string[];
  /** afk's side port it dials the door's pipe back on (null where the Mac reaches afk's own port). */
  port: number | null;
  /** Set by the hub as it hands the job over, and never stored: the join code the hub minted for the environment, and what the VM may reach. */
  code?: string;
  egress?: { allow: string[]; refuse: string[] };
}

/** What a simulator lease boots: a device of its own, cloned (`from`), made fresh (`deviceType`), or kept from before (`resume`). */
export interface LeaseSpec {
  sessionId?: string;
  from?: string;
  deviceType?: string;
  /** The iOS its device must be on, "iOS 27" (AFK-15312): a fresh one is made on it, and any other device on another is refused. */
  runtime?: string;
  /** A kept device's udid, and the set it is in on its Mac. */
  resume?: string;
  set?: string | null;
  /** The session's own device set on afk's machine, where its Mac is afk's. */
  localSet?: string;
  /** Serve Appium (XCUITest) for this device (AFK-695). */
  appium?: boolean;
}

/** Where the agent dials afk back for a task's bytes: the socket's path, on afk's side port (null on a Mac that reaches afk's own port). */
export interface MacDialBack {
  path: string;
  port: number | null;
}

/** The simulator operations a lease takes, which `sim-ops.ts` checks and the agent runs. */
export const SIM_OPS = ["boot", "openurl", "screenshot", "pbcopy", "pbpaste", "add-root-cert", "privacy"] as const;
export type SimOp = (typeof SIM_OPS)[number];

/** What a session asks of a till: an app's launch or termination, or the apps on it. Its screen is asked apart. */
export type TillOp = "launch" | "terminate" | "apps";

/**
 * Every short task the hub asks a Mac's agent, by action, with what it is
 * given and what the newest agent answers. The agent's handler map is typed
 * off this, so a task the hub can send and the agent doesn't handle fails the
 * typecheck. Each handler still checks what actually arrives.
 */
export interface MacTasks {
  /** A job's file to afk (AFK-695): a build's app, a test's result bundle, a lease's Xcode's lib_TestingInterop.dylib. */
  send: { args: MacDialBack & { jobId: string; what: "app" | "xcresult" | "report" | "composed" | "log" | "testing-interop" }; result: { sending: string; tar: boolean } };
  /** An app from afk, installed on a lease, or on a till by its device. */
  receive: { args: MacDialBack & { jobId: string; till?: string }; result: { installed: string; bundleId: string | null } };
  /** A kept device deleted from its Mac. */
  discard: { args: { jobId: string; udid: string; set: string | null }; result: { discarded: boolean } };
  /** A lease's screen, streamed to a viewer. */
  stream: { args: MacDialBack & { viewerId: string; udid: string; set: string | null; scale: number }; result: { streaming: true } };
  /** A socket of a lease's to afk: its companion, its web inspector, or its Appium. */
  tunnel: { args: MacDialBack & { jobId: string; to: "companion" | "inspector" | "appium" }; result: { tunnel: true } };
  /** A print job (AFK-644), through CUPS or raw to its socket. */
  print: {
    args: { printer: string; way: "raw" | "lp"; destination: string | null; host: string | null; port: number | null; data: string; title: string | null; copies: number };
    result: { sent: number } | { request: string | null; said: string };
  };
  /** An act on a paired till (AFK-645). */
  till: { args: { device: string; op: TillOp | "screenshot"; bundleId?: string }; result: Record<string, unknown> };
  /** A recording of a lease's screen started (AFK-928). */
  record: { args: MacDialBack & { jobId: string; recording: string }; result: { recording: true } };
  /** A finished recording's file sent to afk. */
  recording: { args: MacDialBack & { jobId: string; recording: string }; result: { recording: true; kept: boolean } };
  /** A port of the session's machine reached from a lease's Mac (AFK-896). */
  reach: { args: { jobId: string; service?: string; port: number; sidePort: number | null }; result: { localPort: number } };
  /** What a session's lease user may reach besides its Mac's own allow-list (AFK-1005): the raw printers the session holds leases on. */
  fence: { args: { sessionId: string; printers: { host: string; port: number }[] }; result: { fenced: number } };
  /** One operation on a lease's device. */
  sim: {
    args: { jobId: string; op: SimOp; url?: string; text?: string; certificate?: string; action?: string; service?: string; bundleId?: string };
    result: Record<string, unknown>;
  };
}

export type MacAction = keyof MacTasks;

/**
 * What an agent says of its Mac at each hello, as the hello route reads it
 * (tolerantly, since an older agent may say less): its report, the jobs it
 * runs and the ones whose files it keeps.
 */
export interface MacHello {
  version: string;
  name: string;
  model: string | null;
  memoryGb: number;
  host: string;
  buildSlots: number;
  simSlots: number;
  xcodes: MacXcode[];
  runtimes: MacRuntime[];
  deviceTypes: string[];
  devices: MacDevice[];
  network: MacNetworkDevice[];
  /** What it takes (AFK-1005); every role where it names none. */
  roles: MacRole[];
  /** Its simulator leases run as lease users (AFK-1005). */
  leaseUsers: boolean;
  /** Why each role it can't run now can't (AFK-2550); absent from an agent from before. */
  unready: MacUnready;
  /** The sessions it holds a lease user for, each with when its set was last used (ms since the epoch), answered with those that can never come back (`gone`). */
  leaseSessions: { sessionId: string; usedAt: number }[];
  running: string[];
  kept: string[];
}

/**
 * What a hello is answered (AFK-2014 declared it): the Mac's id, the agent
 * version it is to run, the jobs that ended in afk without telling it
 * (AFK-798), the kept files nobody can name (AFK-872), and the sessions that
 * can never come back, whose lease users it deletes (AFK-1005).
 */
export interface MacHelloAnswer {
  macId: string;
  agentVersion: string;
  ended: string[];
  unnamed: string[];
  gone: string[];
}

/** A job's spec by its kind: a build's or test's, a simulator's, or a printer's or till's (its session alone). */
export type MacJobSpecOf = { build: BuildSpec; test: BuildSpec; simulator: LeaseSpec; printer: { sessionId: string }; till: { sessionId: string }; agent: EnvAgentSpec };

/** A job as the agent is handed it to run. */
export type MacRunJob = Pick<MacJob, "id" | "kind" | "needs" | "spec">;

/** A poll's body: the tasks the agent holds as it polls (AFK-1794). */
export interface MacPoll {
  tasks: string[];
}

/**
 * A new Mac's join (AFK-646), posted to `/api/macs/agent/join` by
 * `setup-mac.sh`: its one-time join code, and on a hub the request for its
 * first door certificate (AFK-1931), which off a hub it sends none of.
 */
export interface MacJoin {
  code: string;
  csr?: string;
}

/** A Mac's agent renewing its door certificate with the one it holds (AFK-1931), at `/api/macs/agent/certificate`. */
export interface MacCertificateRequest {
  csr: string;
}

/** A command an agent's poll hands it. */
export type MacCommand =
  | { type: "run"; job: MacJob }
  | { type: "stop"; jobId: string }
  | { [A in MacAction]: { type: "task"; taskId: string; action: A; args: MacTasks[A]["args"] } }[MacAction];

/**
 * A journey's run as its recording (AFK-1864), and what its job composes
 * the clip from once the run has ended (AFK-3651): the test its chapters
 * are read for, and its surfaces as the clip labels them (`RecordSurfaces`
 * in journey-blob.ts): each name, the simulator's with its device, or null
 * where it has none.
 */
export interface MacRecordSpec {
  test: { file: string; name: string };
  browser: string | null;
  simulator: string | null;
}
