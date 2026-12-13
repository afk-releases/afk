import { parseDeliveryRule, parseRollbackLine } from "./delivery/delivery-lines";
import type { MaintenanceWindow, OpsSchedule, ProbeLine, SoakLine } from "./ops-schedule-types";
import { parseWindow } from "./delivery/window";
export type { OpsSchedule, ProbeLine, SoakLine } from "./ops-schedule-types";

/**
 * The Ops policy's numbers (AFK-440): the one fenced ```ops-schedule block
 * in the ops manager's policy document, which the release-train, expiry and
 * rehearsal wakes read. It lives inside the policy rather than beside it so
 * that AFK-437's card and acceptance stamp gate it too — a sweep reads it
 * only while the policy carries `acceptedAt`, and nothing else can write it.
 *
 * ```ops-schedule
 * soak: 24h
 * soak: stg 2h, rounds 3, load 500, restarts 2 with restart-stg
 * watch: 60m
 * window: Mon-Fri 22:00-06:00 Europe/London
 * window: Sat-Sun 00:00-08:00 Europe/London
 * expiry_lead: 30d
 * rehearsal: 7d
 * stg_health: https://stg.example.com/health
 * prod_health: https://example.com/health
 * prod_actions: [promote, revert]
 * deliver: stg by do, ops_manager
 * deliver: prd by ops_manager, ask
 * deliver: infra by do, ops_manager, ask-destructive
 * rollback: prd
 * probe: stg https://stg.example.com/dashboard
 * probe: prd HEAD https://example.com/ 200
 * probe: prd grpcs://api.example.com:443
 * serves: prd
 * ```
 *
 * One `key: value` per line; `#` starts a comment. A bare `soak` is the
 * default soak, a duration; a `soak` naming a target first (AFK-5515,
 * `parseSoakLine`) is that place's own, once per target. `window` may repeat, and
 * a window whose end is not after its start runs past midnight into the next
 * day, belonging to the day it starts on. Durations take m, h, d or w.
 * `prod_actions` named the production actions (AFK-498, adr/0049) the ops
 * manager could start — a comma-separated list of run names, brackets
 * optional, and it may repeat. It is still read, so a policy that carries it
 * stays readable, but it gates nothing: production actions are declared
 * tools now (AFK-991), and a tool's own `jobs` say who may call it.
 * `deliver` names a delivery target (AFK-636, ADR 0064) and the session jobs
 * that may start a delivery to it, once per target; `ask` after the jobs
 * reserves every delivery to it to the user, whose card shows its change
 * set, and `ask-destructive` reserves only those whose change set deletes or
 * replaces something (AFK-906). `ask-data` (AFK-9439) reserves a delete of
 * something that holds data, and any destroy, Delivery danger or restart of a
 * data store the staging step before didn't show (`proven`, with
 * `proveOnStaging` and `stagingSoaked`, in `delivery/gate.ts`). A target the block does not name cannot be
 * delivered to by anyone.
 * `rollback` names a delivery target afk rolls back by itself (AFK-5511):
 * where its chain step reads the `targets` gate's watch and the watch after
 * its newest delivery sees a breach of a stored probe or route reading, afk
 * delivers it the version it ran just before, under its `deliver` line's
 * `ask` or `ask-destructive`, and wakes the ops manager. It may repeat, once
 * per target, and stands only beside a `deliver` line for that target.
 * `probe` names a delivery target and one URL of it that is fetched once a
 * minute (AFK-1753), its timings and failures kept as that target's
 * readings, which the measured `targets` gate reads (AFK-1752). It may
 * repeat; a target with no line is never probed, so what is probed is what
 * the user accepted. Beside a bare URL it takes a GET or HEAD with the
 * status it should answer, a gRPC health check and a TCP connect
 * (AFK-4639, `parseProbeLine`), none of which writes or carries a credential.
 * `serves` names a place the product serves people from (AFK-2876): a
 * delivery target the block's `deliver` lines name, `prd` where the block
 * names `prod_health` and no `deliver` lines, or `board` for afk's own
 * installed board. It may repeat. `serves: none` says the product
 * serves nobody, and stands alone. No `serves` line at all says nothing yet,
 * which the ops manager's one-time wake asks it to settle.
 * Pure: the sweep and the tools both read through here.
 */

/** A query key that names a credential, which a policy never holds. */
const CREDENTIAL_KEY = /token|secret|passw|pwd|sig|auth|credential|api[-_]?key|^key$|^code$/i;

/**
 * One `probe:` line's value (AFK-1753, AFK-4639), or why it can't be read:
 *
 * - `<target> <url>`: a GET of an http or https URL, where anything but a 5xx passes.
 * - `<target> GET <url> <status>` or `<target> HEAD <url> <status>`: a GET
 *   or a HEAD that should answer that status; HEAD always names one.
 * - `<target> grpc://<host>:<port>[/<service>]`, or `grpcs://` over TLS: a
 *   gRPC health check, which passes on SERVING.
 * - `<target> tcp://<host>:<port>`: a TCP connect.
 *
 * Every form reads from outside with no credentials: any other method is
 * refused, since it writes, and so is a URL with a user or password, or a
 * query key that names a credential.
 */
export function parseProbeLine(value: string): ProbeLine | string {
  const words = value.trim().split(/\s+/);
  const target = words[0] ?? "";
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(target) || words.length < 2 || words.length > 4) {
    return "a probe is `<target> <url>`, `<target> HEAD <url> <status>`, `<target> grpc://<host>:<port>[/<service>]` or `<target> tcp://<host>:<port>`";
  }
  let method: string | null = null;
  let address = words[1];
  let status: string | null = null;
  if (words.length > 2) {
    method = words[1].toUpperCase();
    address = words[2];
    status = words[3] ?? null;
    if (method !== "GET" && method !== "HEAD") return `${target}'s ${words[1]} isn't a GET or a HEAD, and a probe never writes to the place it reads`;
    if (status !== null && !/^[1-5]\d\d$/.test(status)) return `${target}'s "${status}" is not an HTTP status`;
    if (method === "HEAD" && status === null) return `${target}'s HEAD names no status to answer, e.g. \`HEAD ${address} 200\``;
  }
  let u: URL;
  try {
    u = new URL(address);
  } catch {
    return `"${address}" is not a URL`;
  }
  if (u.username || u.password) return `${target}'s URL carries a credential, which a policy never holds`;
  if (u.protocol === "http:" || u.protocol === "https:") {
    if ([...u.searchParams.keys()].some((k) => CREDENTIAL_KEY.test(k))) return `${target}'s URL carries a credential in its query, which a policy never holds`;
    const url = u.toString();
    if (method === null || (method === "GET" && status === null)) return { target, url };
    return { target, url: `${method} ${url} ${status}`, probe: { kind: "http", method: method as "GET" | "HEAD", url, expect: status! } };
  }
  if (method !== null) return `${target}'s ${method} reads only an http or https URL`;
  const tls = u.protocol === "grpcs:";
  if (u.protocol !== "grpc:" && !tls && u.protocol !== "tcp:") return `"${address}" is not an http, https, grpc, grpcs or tcp URL`;
  const host = u.hostname.toLowerCase();
  const port = Number(u.port);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65_535) return `"${address}" names no host and port`;
  if (u.search || u.hash) return `"${address}" carries a query, which a ${u.protocol.slice(0, -1)} probe never sends`;
  const path = u.pathname.replace(/^\/+/, "");
  if (u.protocol === "tcp:") {
    if (path) return `"${address}" names a path, which a TCP probe has none of`;
    return { target, url: `tcp://${host}:${port}`, probe: { kind: "tcp", host: host.replace(/^\[|\]$/g, ""), port } };
  }
  if (path && !/^[A-Za-z0-9_.]+$/.test(path)) return `"${path}" is not a gRPC service name, e.g. \`my.package.Service\``;
  return { target, url: `${u.protocol}//${host}:${port}${path ? `/${path}` : ""}`, probe: { kind: "grpc", host: host.replace(/^\[|\]$/g, ""), port, tls, service: path } };
}

const COUNT = /^[1-9]\d{0,6}$/;

/**
 * A target's own soak (AFK-5515): `<target> <floor>`, then any of `rounds N`,
 * `load N`, `restarts N with <tool>`, `again 0` or `again 1` (AFK-12235),
 * `build` (AFK-12618) and `setup` (AFK-14021), comma-separated, each once, and `maintenance <Day>
 * <HH:MM> <N>h` in UTC (AFK-12236), which may repeat.
 */
export function parseSoakLine(value: string): SoakLine | string {
  const [head, ...parts] = value.split(",").map((p) => p.trim());
  const m = /^([a-z0-9][a-z0-9._-]*)\s+(\S+)$/i.exec(head ?? "");
  if (!m) return SOAK_SHAPE;
  const floorMs = parseDuration(m[2]);
  if (floorMs === null) return `${m[1]}'s floor "${m[2]}" is not a duration (2h, 30m, 1d)`;
  const line: SoakLine = { target: m[1], floorMs, rounds: null, load: null, restarts: null, text: value.trim() };
  for (const part of parts) {
    const wrong = readSoakPart(line, part);
    if (wrong) return wrong;
  }
  return line;
}

const SOAK_SHAPE = "a place's soak is `<target> <floor>[, rounds N][, load N][, restarts N with <tool>][, again 0|1][, build][, setup][, maintenance <Day> <HH:MM> <N>h]…`, e.g. `stg 2h, rounds 3, load 500, restarts 2 with restart-stg, again 0, build, setup, maintenance Sun 12:00 4h`";

/** The counts a place's soak may name, each once. */
const SOAK_COUNTS = ["rounds", "load", "restarts"] as const;
const isSoakCount = (kind: string | undefined): kind is (typeof SOAK_COUNTS)[number] => (SOAK_COUNTS as readonly (string | undefined)[]).includes(kind);

/** One comma-separated part of a place's soak, written into `line`: why it can't be read, or null. */
function readSoakPart(line: SoakLine, part: string): string | null {
  const name = line.target;
  const words = part.split(/\s+/);
  const kind = words[0].toLowerCase();
  const clause = SOAK_CLAUSES.get(kind);
  if (clause) return clause(line, words, part);
  if (!isSoakCount(kind)) return `${name}: "${part}" is none of rounds, load, restarts, again, build, setup or maintenance; ${SOAK_SHAPE}`;
  if (line[kind] !== null) return `${name} names ${kind} twice`;
  if (!COUNT.test(words[1] ?? "")) return `${name}'s ${kind} "${words[1] ?? ""}" is not a whole number above 0`;
  return kind === "restarts" ? readRestarts(line, words) : readCount(line, kind, part);
}

/** A place's `rounds N` or `load N`, its count already read, written into `line`: why it can't be read, or null. */
function readCount(line: SoakLine, kind: "rounds" | "load", part: string): string | null {
  const words = part.split(/\s+/);
  if (words.length !== 2) return `${line.target}: "${part}" is \`${kind} N\``;
  line[kind] = Number(words[1]);
  return null;
}

/** A place's `restarts N with <tool>`, its count already read, written into `line`: why it can't be read, or null. */
function readRestarts(line: SoakLine, words: string[]): string | null {
  const n = Number(words[1]);
  const tool = words.length === 4 && words[2].toLowerCase() === "with" ? words[3] : "";
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(tool)) return `${line.target}'s restarts name the declared tool afk restarts the place with: \`restarts ${n} with <tool>\``;
  line.restarts = { count: n, tool };
  return null;
}

/** A place's `again 0` or `again 1` (AFK-12235), written into `line`: why it can't be read, or null. */
function readAgain(line: SoakLine, words: string[]): string | null {
  if (line.again !== undefined) return `${line.target} names again twice`;
  const n = words.length === 2 ? words[1] : null;
  if (n !== "0" && n !== "1") return `${line.target}'s again "${words.slice(1).join(" ")}" is neither 0 nor 1: \`again 0\` frees staging at the first crossing of its targets, and \`again 1\` soaks the candidate again once first`;
  line.again = n === "0" ? 0 : 1;
  return null;
}

/** What each of a place's one-word clauses has the place do, as a refusal of more words says it. */
const FLAG_WORDS = {
  build: "the place builds a release of the candidate in its own cell, under the cell agent the candidate brought",
  setup: "the place runs afk's own setup as a check pod in its own cell, under the cell agent the candidate brought",
} as const;

/** A place's `build` (AFK-12618) or `setup` (AFK-14021), written into `line`: why it can't be read, or null. */
function readFlag(line: SoakLine, kind: keyof typeof FLAG_WORDS, words: string[]): string | null {
  if (line[kind] !== undefined) return `${line.target} names ${kind} twice`;
  if (words.length !== 1) return `${line.target}'s "${words.join(" ")}" is \`${kind}\` alone: ${FLAG_WORDS[kind]}`;
  line[kind] = true;
  return null;
}

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
/** `maintenance <Day> <HH:MM> <N>h`, N from 1 to 168. */
const MAINTENANCE = /^maintenance\s+(sun|mon|tue|wed|thu|fri|sat)\s+([01]\d|2[0-3]):([0-5]\d)\s+([1-9]\d?|1[0-5]\d|16[0-8])h$/i;
const MAINTENANCE_SHAPE = "`maintenance <Day> <HH:MM> <N>h`, in UTC, with Day one of Mon to Sun and N whole hours up to 168, e.g. `maintenance Sun 12:00 4h`";

/** A place's `maintenance <Day> <HH:MM> <N>h` (AFK-12236), added to `line`'s windows: why it can't be read, or null. */
function readMaintenance(line: SoakLine, part: string): string | null {
  const m = MAINTENANCE.exec(part.trim());
  if (!m) return `${line.target}'s "${part}" is not a maintenance window: ${MAINTENANCE_SHAPE}`;
  const hours = Number(m[4]);
  const text = `${m[1][0].toUpperCase()}${m[1].slice(1).toLowerCase()} ${m[2]}:${m[3]} ${hours}h`;
  const window: MaintenanceWindow = { day: DAYS.indexOf(m[1].toLowerCase()), minute: Number(m[2]) * 60 + Number(m[3]), hours, text };
  line.maintenance = [...(line.maintenance ?? []), window];
  return null;
}

/** The clauses a place's soak reads by their own shape, by their first word. */
const SOAK_CLAUSES = new Map<string, (line: SoakLine, words: string[], part: string) => string | null>([
  ["again", (line, words) => readAgain(line, words)],
  ["build", (line, words) => readFlag(line, "build", words)],
  ["setup", (line, words) => readFlag(line, "setup", words)],
  ["maintenance", (line, _words, part) => readMaintenance(line, part)],
]);

export interface ParsedOpsSchedule {
  schedule: OpsSchedule;
  /** Lines the parser could not read, each with why — the ops manager's to fix through its policy card. */
  errors: string[];
}

export const OPS_SCHEDULE_FENCE = "ops-schedule";

const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/** "24h", "30d", "90m", "1w" → milliseconds, or null where it is none of those. */
export function parseDuration(text: string): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*([mhdw])$/i.exec(text.trim());
  if (!m) return null;
  return Math.round(Number(m[1]) * UNIT_MS[m[2].toLowerCase()]);
}

/** The first ```ops-schedule block's body, or null where the policy has none. */
export function opsScheduleBlock(content: string): string | null {
  const m = new RegExp("^```" + OPS_SCHEDULE_FENCE + "[^\\n]*\\n([\\s\\S]*?)^```", "m").exec(content);
  return m ? m[1] : null;
}

/** The policy's schedule, or null where it carries no block at all. */
export function parseOpsSchedule(content: string): ParsedOpsSchedule | null {
  const block = opsScheduleBlock(content);
  if (block === null) return null;
  const schedule: OpsSchedule = {
    soakMs: null,
    soaks: [],
    watchMs: null,
    windows: [],
    expiryLeadDays: null,
    rehearsalMs: null,
    stgHealth: null,
    prodHealth: null,
    prodActions: [],
    deliveries: [],
    probes: [],
    rollbacks: [],
    serves: [],
    servesNone: false,
  };
  const named: string[] = [];
  const rollbacks: string[] = [];
  const errors: string[] = [];
  for (const raw of block.split("\n")) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const colon = line.indexOf(":");
    if (colon < 0) {
      errors.push(`"${line}": expected \`key: value\``);
      continue;
    }
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    const duration = () => {
      const ms = parseDuration(value);
      if (ms === null) errors.push(`${key}: "${value}" is not a duration (24h, 30d, 1w)`);
      return ms;
    };
    const url = () => {
      try {
        return new URL(value).toString();
      } catch {
        errors.push(`${key}: "${value}" is not a URL`);
        return null;
      }
    };
    switch (key) {
      case "soak": {
        // A bare duration is the default; one naming a target first is that place's own (AFK-5515).
        if (parseDuration(value) !== null || !/^[a-z0-9][a-z0-9._-]*\s/i.test(value)) {
          schedule.soakMs = duration();
          break;
        }
        const line = parseSoakLine(value);
        if (typeof line === "string") errors.push(`soak: ${line}`);
        else if (schedule.soaks.some((s) => s.target === line.target)) errors.push(`soak: ${line.target} is named twice`);
        else schedule.soaks.push(line);
        break;
      }
      case "watch":
        schedule.watchMs = duration();
        break;
      case "window": {
        const w = parseWindow(value);
        if (typeof w === "string") errors.push(`window: ${w}`);
        else schedule.windows.push(w);
        break;
      }
      case "expiry_lead": {
        const ms = duration();
        schedule.expiryLeadDays = ms === null ? null : ms / UNIT_MS.d;
        break;
      }
      case "rehearsal":
        schedule.rehearsalMs = duration();
        break;
      case "stg_health":
        schedule.stgHealth = url();
        break;
      case "prod_health":
        schedule.prodHealth = url();
        break;
      case "prod_actions": {
        const names = value
          .replace(/^\[|\]$/g, "")
          .split(",")
          .map((n) => n.trim())
          .filter(Boolean);
        if (names.length === 0) errors.push(`prod_actions: name at least one run, e.g. [promote, revert]`);
        for (const n of names) if (!schedule.prodActions.includes(n)) schedule.prodActions.push(n);
        break;
      }
      case "deliver": {
        const rule = parseDeliveryRule(value);
        if (typeof rule === "string") errors.push(`deliver: ${rule}`);
        else if (schedule.deliveries.some((d) => d.target === rule.target)) errors.push(`deliver: ${rule.target} is named twice`);
        else schedule.deliveries.push(rule);
        break;
      }
      case "rollback": {
        const line = parseRollbackLine(value);
        if (typeof line === "string") errors.push(`rollback: ${line}`);
        else if (rollbacks.includes(line.target)) errors.push(`rollback: ${line.target} is named twice`);
        else rollbacks.push(line.target);
        break;
      }
      case "probe": {
        const line = parseProbeLine(value);
        if (typeof line === "string") errors.push(`probe: ${line}`);
        else if (!schedule.probes.some((p) => p.target === line.target && p.url === line.url)) schedule.probes.push(line);
        break;
      }
      case "serves":
        if (!/^[a-z0-9][a-z0-9._-]*$/i.test(value)) errors.push("serves: a line is `serves: <place>` or `serves: none`");
        else if (value.toLowerCase() === "none") schedule.servesNone = true;
        else if (!named.includes(value)) named.push(value);
        break;
      default:
        errors.push(`"${key}" is not a key this block reads`);
    }
  }
  // Judged once the whole block is read, so a `deliver` line may follow the rollback or place it names.
  for (const target of rollbacks) {
    if (schedule.deliveries.some((d) => d.target === target)) schedule.rollbacks.push(target);
    else errors.push(`rollback: ${target} has no deliver line, so nothing delivers it, a rollback included`);
  }
  if (schedule.servesNone && named.length > 0) errors.push(`serves: none says the product serves nobody, so it can't stand beside ${named.join(", ")}`);
  else {
    for (const place of named) {
      const why = servesRefusal(place, schedule);
      if (why) errors.push(`serves: ${why}`);
      else schedule.serves.push(place);
    }
  }
  return { schedule, errors };
}

/** Why a `serves` place can't stand in this block, or null where it can. */
function servesRefusal(place: string, schedule: OpsSchedule): string | null {
  if (schedule.deliveries.some((d) => d.target === place)) return null;
  if (place === "board") return null;
  if (place === "prd") {
    // prd is the production prod_health reads, released by a person outside afk; deliver lines beside it may serve nobody (AFK-9224).
    return schedule.prodHealth ? null : "prd is a place only where the block names prod_health";
  }
  return `${place} is not a target any deliver line names, nor prd or board`;
}
