import { afkOrigin } from "./afk-url";
import { awsEnv, deviceProvidersHere, ownHostRefusal, providerFor, runHostsOf, type DeviceCodeProvider } from "./click-op-device";
import { allowedOrigins, driverHosts, hostName, inspectRules, kindOf, platformNamed, platformsHere, STAND_IN_PATH, standInRunOrigin, type ClickOpPlatform } from "./click-op-platforms";
import type { Todo } from "./domain/todos";
import type { ClickOp } from "./domain/click-ops";
import type { EgressEntry } from "./cells/types";
import { afkOwnHosts } from "./guardrails/research-fetch";

/**
 * Where a click op's driver may go, and what it is spawned with and without
 * (AFK-10220, the Security standard's *Click ops*): read by its start, its
 * spec and the gateway's orders alike, so none works it out again.
 */

/** The browser tools a driver is spawned without (the plan Verify's finding F4): each reads a page's traffic or runs code in it, and the sign-in's own request carries the password. No click op names an asset, so it uploads nothing. */
export const CLICK_OP_REFUSED_TOOLS = [
  "mcp__playwright__browser_evaluate",
  "mcp__playwright__browser_run_code_unsafe",
  "mcp__playwright__browser_network_requests",
  "mcp__playwright__browser_network_request",
  "mcp__playwright__browser_file_upload",
] as const;

/**
 * Claude Code's built-in tools, refused by name as well as left out of the
 * driver's `tools`: a Kiro engine maps its own built-ins onto these names,
 * so its permission answer refuses the same list.
 */
export const CLICK_OP_REFUSED_BUILTINS = [
  "Bash", "BashOutput", "KillShell", "Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "Glob", "Grep",
  "WebFetch", "WebSearch", "Agent", "Task", "Workflow", "TodoWrite", "Skill", "SlashCommand", "SendMessage", "ListAgents",
] as const;

/** The only tools a driver may call, by afk's name for each (`onlyTools`): its four harness tools, and its browser's, less the refused ones. */
export const CLICK_OP_ALLOWED = [
  "mcp__harness__await_sign_in",
  "mcp__harness__keep_from_page",
  "mcp__harness__fill_from_credential",
  "mcp__harness__finish_click_op",
  "mcp__playwright__",
] as const;

/** Everything a driver is spawned without: the refused browser tools, and every built-in by name. */
export const CLICK_OP_DISALLOWED: readonly string[] = [...CLICK_OP_REFUSED_TOOLS, ...CLICK_OP_REFUSED_BUILTINS];

/** The spawn-time guards the Security standard's *Click ops* names: a driver for a real platform starts only with all three in its spec. */
export const DRIVER_GUARDS = ["refused tools", "press judge", "redaction"] as const;

export type DriverGuard = (typeof DRIVER_GUARDS)[number];

/** What of a driver's spec its start reads: what it is spawned without, and the guards later parts add. */
export interface DriverSpecShape {
  disallowedTools: readonly string[];
  /** The press judge (part 4) and the redaction (parts 4 and 5). */
  guards: readonly DriverGuard[];
}

/** The parts of a session's spec that carry a driver's guards. */
export interface DriverSpecLike {
  disallowedTools?: readonly string[];
  clickOpDriver?: true;
  mcpServers?: Record<string, unknown>;
}

/**
 * The guards a driver's spec holds, read from the spec itself (AFK-10225):
 * the press judge where it is marked a driver (`clickOpDriver`, which puts
 * `clickOpDriverHooks` in its hooks), the redaction where its `playwright`
 * server carries `redactEnv` (`REDACT_ENV`, which puts the server behind the
 * runner's redacting proxy), and the refused tools as `missingGuards` reads
 * them.
 */
export function specShapeOf(spec: DriverSpecLike, redactEnv: string): DriverSpecShape {
  const playwright = spec.mcpServers?.playwright as { env?: Record<string, string> } | undefined;
  const guards: DriverGuard[] = ["refused tools"];
  if (spec.clickOpDriver === true) guards.push("press judge");
  if (playwright?.env?.[redactEnv] === "1") guards.push("redaction");
  return { disallowedTools: spec.disallowedTools ?? [], guards };
}

/** The guards a spec lacks, the refused tools read from what it is actually spawned without. */
export function missingGuards(spec: DriverSpecShape): DriverGuard[] {
  const refused = CLICK_OP_REFUSED_TOOLS.every((t) => spec.disallowedTools.includes(t));
  return DRIVER_GUARDS.filter((g) => (g === "refused tools" ? !refused : !spec.guards.includes(g)));
}

/** Why a driver with this spec may not act on this platform, or null: a real platform takes one only with every guard (criterion 4). */
export function guardRefusal(platform: ClickOpPlatform, shape: DriverSpecShape): string | null {
  const missing = missingGuards(shape);
  if (missing.length === 0 || platform.standIn) return null;
  return `afk starts no driver on ${platform.name} until its spec holds ${missing.join(" and ")}: until then only a copy's stand-in platform takes one`;
}

/** The engines whose every tool call passes afk's hook gate before it runs: Claude Code's hooks, and Kiro's `AcpHooks.gate`. */
export const HOOK_GATED_ENGINES: readonly string[] = ["claude", "kiro"];

/** Why a driver may not run on this engine, or null where it may (decision 24). */
export function engineRefusal(engine: string): string | null {
  return HOOK_GATED_ENGINES.includes(engine) ? null : `a click op's driver runs only on an engine whose every tool call passes afk's hook gate, and ${engine} has none`;
}

/** Where a driver goes: its platform, the hosts it reaches and the origins its browser may request. */
export interface DriverPlan {
  platform: ClickOpPlatform;
  hosts: string[];
  origins: string[];
}

/** What a start needs of the world beyond the store: this afk's origin and env, which a test gives. */
export interface PlanWorld {
  origin: string | null;
  env: Record<string, string | undefined>;
  /** The platforms the click op's product and its client declare (AFK-11816), as `planWorldFor` reads them; none where left out. */
  declared?: readonly ClickOpPlatform[];
  /** Whether declared platforms are on here; off where left out. */
  declaredOn?: boolean;
  /** The click op's product's name, for the refusal that names what reaches it. */
  product?: string | null;
}

/**
 * The board's own origin, where a copy serves its stand-in: the one its
 * chart names (`AFK_BOARD_ORIGIN`, the host a person's browser reaches),
 * else this server's own.
 */
export function boardOrigin(env: Record<string, string | undefined> = process.env): string | null {
  return env.AFK_BOARD_ORIGIN?.split(",")[0].trim().replace(/\/+$/, "") || afkOrigin();
}

const realPlanWorld = (): PlanWorld => ({ origin: boardOrigin(), env: process.env });

/**
 * Where a driver for this click op would go, or why none may start: a
 * sign-in other than the person's on its screen, a platform afk doesn't keep,
 * a host that is no host or an afk board's, or, given the spec it is started
 * with, a real platform while that spec lacks a guard (criterion 4).
 */
export function driverPlan(clickOp: Pick<ClickOp, "platform" | "hosts" | "signIn">, shape: DriverSpecShape | null, world: PlanWorld = realPlanWorld()): DriverPlan | { refused: string } {
  // A device code signs a run in, never a driver (AFK-10223), and Approve takes no key afk holds (`none`) yet
  // (AFK-11239: AFK-10225 closed without it), so a driver's person signs in on its screen.
  if (clickOp.signIn.kind !== "screen") return { refused: "afk's browser signs in only on its own screen so far, so a click op signed in another way is done from its steps" };
  const platform = platformFor(clickOp.platform, world);
  if ("refused" in platform) return platform;
  const hosts = driverHosts(platform, clickOp.hosts, afkOwnHosts([world.origin, world.env.AFK_URL, ...(world.env.AFK_BOARD_ORIGIN?.split(",") ?? [])]));
  if ("refused" in hosts) return hosts;
  const refused = shape ? guardRefusal(platform, shape) : null;
  if (refused) return { refused };
  return { platform, hosts: hosts.hosts, origins: allowedOrigins(platform, hosts.hosts) };
}

/** Why no driver starts on a declared platform while the switch is off (row P3). */
export const DECLARED_OFF_PLAN = "declared platforms are off on this AFK, and an Admin at All clients turns them on in Settings";

/** A list in words: "GitHub, Vercel and Azure". */
function listWords(names: readonly string[]): string {
  return names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * Why a click op's platform is none that reaches its product (row P8):
 * afk's own by name, and those its product reaches by declaration.
 */
export function noPlatformWords(name: string, world: Pick<PlanWorld, "origin" | "env" | "declared" | "product">): string {
  const own = platformsHere(world.origin, world.env).map((p) => p.name);
  const declared = (world.declared ?? []).map((p) => p.name);
  const product = world.product ?? "this product";
  return `No click-op platform called ${name} reaches ${product}: afk's own are ${listWords(own)}${declared.length ? `, and ${product} also reaches ${listWords(declared)}` : ""}.`;
}

/** The platform a click op names among those that reach its product, or why none may be planned: none of them, or a declared one while declared platforms are off (AFK-11816). */
function platformFor(name: string, world: PlanWorld): ClickOpPlatform | { refused: string } {
  const platform = platformNamed(name, platformsHere(world.origin, world.env, world.declared ?? []));
  if (!platform) return { refused: noPlatformWords(name, world) };
  return platform.declared && !world.declaredOn ? { refused: DECLARED_OFF_PLAN } : platform;
}

/* ---------- the first prompt ---------- */

/** The click op as the store holds it, as the driver's first prompt says it (criterion 1). */
export function clickOpPrompt(todo: Pick<Todo, "ref" | "title" | "askSteps" | "holdCheck"> & { clickOp: ClickOp }, plan: DriverPlan, approver: string): string {
  const c = todo.clickOp;
  return [
    `The click op on ${todo.ref}, approved by ${approver}: ${todo.title}`,
    "",
    `Once it's done: ${c.effect}`,
    `Acts as: ${c.account} on ${plan.platform.name}`,
    `Reaches: ${c.reach}`,
    `Undo: ${c.undo}`,
    `Browser goes to: ${plan.hosts.map((h) => hostWords(plan.platform, h)).join(", ")}`,
    `Sign-in opens at: ${plan.platform.signIn}`,
    `Signs in: ${c.signIn.kind === "screen" ? "on your screen, by the approver" : c.signIn.kind === "none" ? "not at all" : `by device code from ${c.signIn.provider}`}`,
    "",
    "Steps:",
    ...(todo.askSteps?.length ? todo.askSteps.map((s, i) => `${i + 1}. ${s.text}`) : ["(none written: do what Once it's done states)"]),
    ...(todo.holdCheck ? ["", "afk checks the end state once you finish."] : []),
  ].join("\n");
}

/** A host as the driver's prompt names it: bare where it is the platform's own, else with its kind and any rules (AFK-11816). */
function hostWords(platform: ClickOpPlatform, host: string): string {
  const k = kindOf(platform, host);
  if (k.kind === "own" && !k.inspect) return host;
  return `${host} (${k.kind.replace("_", "-")}${k.inspect ? `, only ${k.inspect.methods.join(", ")} ${k.inspect.paths.join(", ")}` : ""})`;
}

/**
 * The driver's own gateway variant's entries (criterion 7): every host it
 * reaches tunnelled for its session alone, with nothing put in, but a copy's
 * stand-in host, inspected and admitting its `/stand-in/` paths alone, so
 * the board's own routes stay out of the driver's reach, and a declared
 * host its platform inspects (AFK-11816), admitting only its methods and
 * paths with nothing put in. The orders add the model's route, and the
 * variant meets no base-list host (`closed`).
 */
export function driverEntries(plan: DriverPlan, door: StandInDoor = NO_DOOR): EgressEntry[] {
  return standInEntries(plan.hosts, plan.platform.standIn?.origin ?? null, door).map((e): EgressEntry => {
    const inspect = e.standIn ? undefined : kindOf(plan.platform, e.host).inspect;
    return inspect ? { host: e.host, mode: "inspect", rules: inspectRules(inspect) } : e;
  });
}

/**
 * What a full copy's chart says of the door the stand-in sits behind
 * (AFK-11432): the CA that signed its certificate, and the Service the
 * gateway dials for the board's host. Both null on any other board.
 */
export interface StandInDoor {
  ca: string | null;
  address: string | null;
}
export const NO_DOOR: StandInDoor = { ca: null, address: null };

/**
 * Hosts tunnelled, but the stand-in's at `origin`, inspected for its
 * `/stand-in/` paths alone and flagged `standIn`, so the gateway lets a
 * click op's job reach it past its refusal of private names (AFK-11432),
 * trusting the door's CA alone for it where the copy's door is signed by its
 * own, and dialling the door's Service where the chart names one.
 */
function standInEntries(hosts: readonly string[], origin: string | null, door: StandInDoor): EgressEntry[] {
  const own = origin ? new URL(origin) : null;
  return hosts.map((host): EgressEntry => {
    if (own && own.hostname.toLowerCase() === host) {
      const port = own.port ? Number(own.port) : own.protocol === "http:" ? 80 : 443;
      return { host, ...(port !== 443 ? { port } : {}), mode: "inspect", standIn: true, ...(door.ca ? { upstreamCa: door.ca } : {}), ...(door.address ? { address: door.address } : {}), rules: [{ methods: ["GET", "HEAD", "POST"], path: `^${STAND_IN_PATH}.*` }] };
    }
    return { host, mode: "tunnel" };
  });
}

/* ---------- a device-code run (AFK-10223) ---------- */

/** Where a device-code run goes: its provider and every host it reaches, the provider's then the click op's own. */
export interface RunPlan {
  provider: DeviceCodeProvider;
  hosts: string[];
  /** The origin the run reaches the copy's stand-in at, where it is the provider. */
  standIn: string | null;
  /** What the run is told of its sign-in beside the account, as `AFK_*`: an AWS run's start URL, region, account and role (AFK-10227). */
  env: Record<string, string>;
}

/** Where a run reaches the stand-in: on a copy's stand-in provider alone, null for any other. */
function runStandIn(provider: DeviceCodeProvider, world: PlanWorld): { origin: string | null } | { refused: string } {
  if (provider.image !== "node" || !world.origin) return { origin: null };
  const origin = standInRunOrigin(world.origin, world.env);
  return typeof origin === "string" ? { origin } : origin;
}

/**
 * Where a device-code click op's run would go, or why none may start: a
 * provider afk doesn't keep or hasn't switched on, no script named, or a
 * host of its own that is no host or an afk board's. A copy's stand-in is
 * the only provider served by an afk board, on that copy alone.
 */
export function runPlan(clickOp: Pick<ClickOp, "hosts" | "signIn" | "run">, world: PlanWorld = realPlanWorld()): RunPlan | { refused: string } {
  const provider = providerOf(clickOp, world);
  if ("refused" in provider) return provider;
  if (!clickOp.run) return { refused: "the click op names no script for its run to execute" };
  const reached = runStandIn(provider, world);
  if ("refused" in reached) return reached;
  const standIn = reached.origin;
  const hosts = runHosts(provider, clickOp.hosts, afkOwnHosts([world.origin, world.env.AFK_URL, ...(world.env.AFK_BOARD_ORIGIN?.split(",") ?? [])]), standIn);
  if ("refused" in hosts) return hosts;
  return { provider, hosts: hosts.hosts, standIn, env: runEnv(clickOp.signIn, provider) };
}

/** What a run is told beside its script: an AWS run's Identity Center sign-in, as `AFK_AWS_*` (AFK-10227); nothing for any other. */
function runEnv(signIn: ClickOp["signIn"], provider: DeviceCodeProvider): Record<string, string> {
  const aws = signIn.kind === "device_code" && provider.name === "AWS" ? signIn.aws : undefined;
  return aws ? awsEnv(aws) : {};
}

/** The provider a device-code click op names, switched on here; or why not. */
function providerOf(clickOp: Pick<ClickOp, "signIn">, world: PlanWorld): DeviceCodeProvider | { refused: string } {
  if (clickOp.signIn.kind !== "device_code") return { refused: "only a click op signed in by device code has a run" };
  return providerFor(clickOp.signIn, deviceProvidersHere(world.origin, world.env));
}

/**
 * A run's hosts, its provider's and any service host of the platform's the
 * click op adds (AFK-10227), or why not: an own host that is no host, or
 * neither one of its provider's nor of its service shape (the Security
 * lead, 27 Nov 2026: a run holding a person's token reaches the platform's
 * hosts alone), or an afk board's but the copy's own stand-in.
 */
function runHosts(provider: DeviceCodeProvider, own: readonly string[], afkHosts: readonly string[], standIn: string | null): { hosts: string[] } | { refused: string } {
  const boards = new Set(afkHosts.map((h) => h.toLowerCase()));
  const named = own.map((raw) => ({ raw, h: hostName(raw) }));
  const bad = named.find((n) => !n.h);
  if (bad) return { refused: `${JSON.stringify(bad.raw)} is not a host name a click op can name` };
  const outside = ownHostRefusal(provider, named.map((n) => n.h!));
  if (outside) return { refused: outside };
  const hosts = runHostsOf(provider, named.map((n) => n.h!));
  const served = standIn ? new Set(provider.hosts) : new Set<string>();
  const board = hosts.find((h) => boards.has(h) && !served.has(h));
  return board ? { refused: `${board} is an afk board's own host, which no click op's run reaches` } : { hosts };
}

/**
 * A run's own gateway variant's entries (criterion 7): every host it reaches
 * tunnelled with nothing put in, but a copy's stand-in host, inspected and
 * admitting its `/stand-in/` paths alone, as a driver's is. The orders add
 * nothing beside them: a run has no model.
 */
export function runEntries(plan: RunPlan, door: StandInDoor = NO_DOOR): EgressEntry[] {
  return standInEntries(plan.hosts, plan.standIn, door);
}
