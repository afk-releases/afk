import path from "node:path";

/**
 * What afk reads from a repo's devcontainer.json (AFK-641, part P23 of
 * AFK-634's plan): how to build the product's toolchain image, what a pod
 * running it needs to know (its user, its environment, the lifecycle
 * commands a built image does not run), and the Compose services that run
 * beside the session as sidecars.
 *
 * Pure: the caller reads the files and resolves Compose (`docker compose
 * config --format json`, which merges the files and makes every path
 * absolute) and hands both in.
 *
 * **The services subset** (settled with AFK-630, 11 Oct 2026): image or
 * build (context, dockerfile, args, target), command and entrypoint,
 * environment, ports, a health check, network aliases, user and working_dir,
 * read-only bind mounts of files inside the repo, and named volumes and tmpfs
 * as scratch. A service using anything else is not run, and the key is named,
 * so the line says what it skipped rather than running something else.
 */

export const DEFAULT_CONFIG_PATH = ".devcontainer/devcontainer.json";

/** A Compose health check as Kubernetes runs it: an exec probe. */
export interface ServiceHealth {
  /** The argv a probe execs: CMD-SHELL becomes `sh -c`. */
  exec: string[];
  intervalSeconds: number;
  timeoutSeconds: number;
  retries: number;
  startPeriodSeconds: number;
}

export interface ServiceBuild {
  /** Repo-relative, as every path here is. */
  context: string;
  dockerfile: string;
  args: Record<string, string>;
  target: string | null;
}

export interface ServiceSpec {
  name: string;
  /** The image it runs as Compose names it; for a built one, Compose's tag (unused). */
  image: string | null;
  /** Set where the repo builds it: afk builds it into Zot, by digest. */
  build: ServiceBuild | null;
  command: string[] | null;
  entrypoint: string[] | null;
  env: Record<string, string>;
  /** The ports it listens on in the pod (Compose's targets; what it publishes on a host means nothing there). */
  ports: number[];
  /** Every name it is reached by: its own, and its network aliases. */
  aliases: string[];
  health: ServiceHealth | null;
  user: string | null;
  workingDir: string | null;
  /** Files inside the repo it mounts, read-only, from the session's disk. */
  files: { source: string; target: string }[];
  /** Paths it writes to that Compose kept in a volume: scratch in a pod. */
  scratch: string[];
  /** Its `mem_limit`, which a cell's Do gives it out of the Do's own size (AFK-1070); null where it names none. */
  memoryBytes?: number | null;
}

export interface Unsupported {
  service: string;
  key: string;
  why: string;
}

export type ToolchainBuild =
  | { kind: "image"; image: string }
  | { kind: "dockerfile"; dockerfile: string; context: string; args: Record<string, string>; target: string | null };

export type LifecycleCommand = string | string[] | Record<string, string | string[]>;

export interface ToolchainSpec {
  /** Repo-relative path of the devcontainer.json read. */
  configPath: string;
  name: string | null;
  /** What to build: the image or Dockerfile the config names, or Compose's main service's. */
  build: ToolchainBuild;
  features: Record<string, unknown>;
  /** The user a session runs as: remoteUser, else containerUser, else the image's own. */
  user: string | null;
  workspaceFolder: string | null;
  /** The Compose main service's environment, with containerEnv and then remoteEnv over it. */
  env: Record<string, string>;
  /**
   * The two layers a session's env takes (AFK-5869, `toolchain-env.ts`): the
   * Compose main service's environment with containerEnv over it, and
   * remoteEnv, which may name `${containerEnv:…}`. A spec read before they
   * were kept has neither.
   */
  containerEnv?: Record<string, string>;
  remoteEnv?: Record<string, string>;
  /**
   * The lifecycle commands, as written. A built image runs none of them; the
   * pod's session runs them once its repo is on its disk (AFK-639).
   */
  lifecycle: {
    onCreateCommand?: LifecycleCommand;
    updateContentCommand?: LifecycleCommand;
    postCreateCommand?: LifecycleCommand;
    postStartCommand?: LifecycleCommand;
  };
  services: ServiceSpec[];
  unsupported: Unsupported[];
  /** The Compose files it names, repo-relative, in order. */
  composeFiles: string[];
}

/** JSON with comments and trailing commas, as devcontainer.json is written. */
export function parseJsonc(text: string): unknown {
  let out = "";
  let i = 0;
  let inString = false;
  while (i < text.length) {
    const c = text[i];
    if (inString) {
      out += c;
      if (c === "\\") {
        out += text[i + 1] ?? "";
        i += 2;
        continue;
      }
      if (c === '"') inString = false;
      i++;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      i++;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
    } else {
      out += c;
      i++;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}

function stringMap(x: unknown): Record<string, string> {
  if (!isRecord(x)) return {};
  return Object.fromEntries(Object.entries(x).filter(([, v]) => v !== null && v !== undefined).map(([k, v]) => [k, String(v)]));
}

function argv(x: unknown): string[] | null {
  if (x === null || x === undefined) return null;
  if (typeof x === "string") return ["sh", "-c", x];
  if (Array.isArray(x)) return x.map(String);
  return null;
}

/** Compose's `1m30s`, `3s`, `500ms` in whole seconds, at least 1. */
export function composeSeconds(x: unknown, fallback: number): number {
  if (typeof x === "number") return Math.max(1, Math.ceil(x / 1e9));
  if (typeof x !== "string" || !x.trim()) return fallback;
  const units: Record<string, number> = { h: 3600, m: 60, s: 1, ms: 0.001, us: 1e-6, ns: 1e-9 };
  let total = 0;
  let matched = false;
  for (const m of x.matchAll(/(\d+(?:\.\d+)?)(h|ms|m|s|us|ns)/g)) {
    total += Number(m[1]) * units[m[2]];
    matched = true;
  }
  return matched ? Math.max(1, Math.ceil(total)) : fallback;
}

function healthOf(x: unknown): ServiceHealth | null {
  if (!isRecord(x) || x.disable === true) return null;
  const test = Array.isArray(x.test) ? x.test.map(String) : typeof x.test === "string" ? ["CMD-SHELL", x.test] : null;
  if (!test || test.length === 0 || test[0] === "NONE") return null;
  const exec = test[0] === "CMD-SHELL" ? ["sh", "-c", test.slice(1).join(" ")] : test[0] === "CMD" ? test.slice(1) : test;
  return {
    exec,
    intervalSeconds: composeSeconds(x.interval, 30),
    timeoutSeconds: composeSeconds(x.timeout, 30),
    retries: typeof x.retries === "number" ? x.retries : 3,
    startPeriodSeconds: x.start_period === undefined ? 0 : composeSeconds(x.start_period, 0),
  };
}

/** Keys of a resolved Compose service that mean nothing in a pod, and are dropped without a word. */
const IGNORED = new Set([
  "depends_on", "restart", "container_name", "labels", "pull_policy", "stop_grace_period", "stop_signal",
  "init", "logging", "hostname", "platform", "profiles", "tty", "stdin_open", "env_file", "annotations",
]);
/** Keys this reader takes. */
const TAKEN = new Set([
  "image", "build", "command", "entrypoint", "environment", "ports", "expose", "healthcheck",
  "networks", "volumes", "user", "working_dir", "tmpfs", "mem_limit",
]);

function within(root: string, p: string): string | null {
  const rel = path.relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel)) ? rel : null;
}

/**
 * One resolved Compose service as a sidecar, or why it can't be one.
 * `repoDir` is the absolute path Compose resolved the files against.
 */
export function serviceOf(name: string, svc: Record<string, unknown>, repoDir: string): { spec: ServiceSpec | null; unsupported: Unsupported[] } {
  const unsupported: Unsupported[] = [];
  const no = (key: string, why: string) => unsupported.push({ service: name, key, why });
  for (const key of Object.keys(svc)) {
    if (!TAKEN.has(key) && !IGNORED.has(key)) no(key, "not in the subset afk runs beside a session");
  }

  let build: ServiceBuild | null = null;
  if (isRecord(svc.build)) {
    const ctx = within(repoDir, String(svc.build.context ?? repoDir));
    if (ctx === null || /^[a-z]+:\/\//.test(String(svc.build.context))) {
      no("build.context", "a build context outside the repo");
    } else {
      build = {
        context: ctx || ".",
        dockerfile: String(svc.build.dockerfile ?? "Dockerfile"),
        args: stringMap(svc.build.args),
        target: typeof svc.build.target === "string" ? svc.build.target : null,
      };
    }
    for (const k of Object.keys(svc.build)) {
      if (!["context", "dockerfile", "args", "target"].includes(k)) no(`build.${k}`, "not in the subset afk builds");
    }
  }
  const image = typeof svc.image === "string" ? svc.image : null;
  if (!image && !build) no("image", "names no image and no build");

  const ports = new Set<number>();
  for (const p of Array.isArray(svc.ports) ? svc.ports : []) {
    const target = isRecord(p) ? Number(p.target) : Number(String(p).split(":").pop()?.split("/")[0]);
    if (Number.isInteger(target) && target > 0) ports.add(target);
  }
  for (const p of Array.isArray(svc.expose) ? svc.expose : []) {
    const n = Number(String(p).split("/")[0]);
    if (Number.isInteger(n) && n > 0) ports.add(n);
  }

  const aliases = new Set([name]);
  if (isRecord(svc.networks)) {
    for (const net of Object.values(svc.networks)) {
      if (isRecord(net) && Array.isArray(net.aliases)) for (const a of net.aliases) aliases.add(String(a));
    }
  }

  const files: ServiceSpec["files"] = [];
  const scratch: string[] = [];
  for (const v of Array.isArray(svc.volumes) ? svc.volumes : []) {
    if (!isRecord(v)) continue;
    const target = String(v.target ?? "");
    if (v.type === "volume") scratch.push(target);
    else if (v.type === "tmpfs") scratch.push(target);
    else if (v.type === "bind") {
      const rel = within(repoDir, String(v.source ?? ""));
      if (rel === null || rel === "") no("volumes", `${String(v.source)} is not a file inside the repo`);
      else files.push({ source: rel, target });
    } else no("volumes", `a ${String(v.type)} mount`);
  }
  if (Array.isArray(svc.tmpfs)) scratch.push(...svc.tmpfs.map(String));
  else if (typeof svc.tmpfs === "string") scratch.push(svc.tmpfs);

  if (unsupported.length > 0) return { spec: null, unsupported };
  return {
    spec: {
      name,
      image,
      build,
      command: argv(svc.command),
      entrypoint: argv(svc.entrypoint),
      env: stringMap(svc.environment),
      ports: [...ports],
      aliases: [...aliases],
      health: healthOf(svc.healthcheck),
      user: typeof svc.user === "string" ? svc.user : null,
      workingDir: typeof svc.working_dir === "string" ? svc.working_dir : null,
      files,
      scratch,
      memoryBytes: memoryOf(svc.mem_limit),
    },
    unsupported: [],
  };
}

/** A Compose memory limit in bytes: `docker compose config` writes it as bytes, a file as `512m` or `1g`. */
export function memoryOf(x: unknown): number | null {
  if (typeof x === "number") return x > 0 ? x : null;
  const m = /^(\d+(?:\.\d+)?)\s*([kmg]i?b?|b)?$/i.exec(String(x ?? "").trim());
  if (!m) return null;
  const unit = { k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[(m[2] ?? "b")[0].toLowerCase()] ?? 1;
  const n = Math.round(Number(m[1]) * unit);
  return n > 0 ? n : null;
}

/** The Compose files a devcontainer.json names, repo-relative, which `readToolchain` then needs resolved. */
export function composeFilesOf(configText: string, configPath = DEFAULT_CONFIG_PATH): string[] {
  const raw = parseJsonc(configText);
  if (!isRecord(raw)) throw new Error(`${configPath} is not an object`);
  const files = Array.isArray(raw.dockerComposeFile) ? raw.dockerComposeFile : raw.dockerComposeFile ? [raw.dockerComposeFile] : [];
  return files.map((f) => path.normalize(path.join(/*turbopackIgnore: true*/ path.dirname(configPath), String(f))));
}

/**
 * Read a devcontainer.json. `compose` is `docker compose config --format
 * json` over the files it names, resolved against `repoDir`; it is needed
 * only when the config names some.
 */
export function readToolchain(opts: {
  configText: string;
  configPath?: string;
  repoDir: string;
  compose?: Record<string, unknown> | null;
}): ToolchainSpec {
  const configPath = opts.configPath ?? DEFAULT_CONFIG_PATH;
  const raw = parseJsonc(opts.configText);
  if (!isRecord(raw)) throw new Error(`${configPath} is not an object`);
  const configDir = path.join(/*turbopackIgnore: true*/ opts.repoDir, path.dirname(configPath));
  const rel = (p: string) => path.relative(opts.repoDir, path.resolve(/*turbopackIgnore: true*/ configDir, p)) || ".";

  const composeFiles = (Array.isArray(raw.dockerComposeFile) ? raw.dockerComposeFile : raw.dockerComposeFile ? [raw.dockerComposeFile] : []).map(
    (f) => rel(String(f)),
  );
  const containerEnv = stringMap(raw.containerEnv);
  const remoteEnv = stringMap(raw.remoteEnv);
  const env: Record<string, string> = { ...containerEnv, ...remoteEnv };
  const services: ServiceSpec[] = [];
  const unsupported: Unsupported[] = [];
  let build: ToolchainBuild;

  if (composeFiles.length > 0) {
    const main = typeof raw.service === "string" ? raw.service : null;
    if (!main) throw new Error(`${configPath} names Compose files but no service`);
    const all = isRecord(opts.compose?.services) ? (opts.compose.services as Record<string, Record<string, unknown>>) : null;
    if (!all) throw new Error(`${configPath}'s Compose files resolved to no services`);
    const ws = all[main];
    if (!ws) throw new Error(`${configPath}'s service ${main} is not in its Compose files`);
    if (isRecord(ws.build)) {
      const ctx = within(opts.repoDir, String(ws.build.context ?? opts.repoDir));
      if (ctx === null) throw new Error(`${main}'s build context is outside the repo`);
      build = {
        kind: "dockerfile",
        context: ctx || ".",
        dockerfile: path.join(/*turbopackIgnore: true*/ ctx || ".", String(ws.build.dockerfile ?? "Dockerfile")),
        args: stringMap(ws.build.args),
        target: typeof ws.build.target === "string" ? ws.build.target : null,
      };
    } else if (typeof ws.image === "string") {
      build = { kind: "image", image: ws.image };
    } else {
      throw new Error(`${main} names no image and no build`);
    }
    Object.assign(env, { ...stringMap(ws.environment), ...env });
    Object.assign(containerEnv, { ...stringMap(ws.environment), ...containerEnv });
    const run = Array.isArray(raw.runServices) ? raw.runServices.map(String) : Object.keys(all);
    const ports = new Map<number, string>();
    for (const name of run) {
      if (name === main) continue;
      const svc = all[name];
      if (!svc) {
        unsupported.push({ service: name, key: "runServices", why: "not in the Compose files" });
        continue;
      }
      const r = serviceOf(name, svc, opts.repoDir);
      unsupported.push(...r.unsupported);
      if (!r.spec) continue;
      // Sidecars share the pod's network, so two can't listen on one port.
      const clash = r.spec.ports.find((p) => ports.has(p));
      if (clash) {
        unsupported.push({ service: name, key: "ports", why: `${clash} is already ${ports.get(clash)}'s in the pod` });
        continue;
      }
      for (const p of r.spec.ports) ports.set(p, name);
      services.push(r.spec);
    }
  } else if (isRecord(raw.build)) {
    const dockerfile = String(raw.build.dockerfile ?? "Dockerfile");
    build = {
      kind: "dockerfile",
      dockerfile: rel(dockerfile),
      context: rel(String(raw.build.context ?? ".")),
      args: stringMap(raw.build.args),
      target: typeof raw.build.target === "string" ? raw.build.target : null,
    };
  } else if (typeof raw.dockerFile === "string") {
    build = { kind: "dockerfile", dockerfile: rel(raw.dockerFile), context: rel(typeof raw.context === "string" ? raw.context : "."), args: {}, target: null };
  } else if (typeof raw.image === "string") {
    build = { kind: "image", image: raw.image };
  } else {
    throw new Error(`${configPath} names no image, Dockerfile or Compose service`);
  }

  const lifecycle: ToolchainSpec["lifecycle"] = {};
  for (const k of ["onCreateCommand", "updateContentCommand", "postCreateCommand", "postStartCommand"] as const) {
    if (raw[k] !== undefined) lifecycle[k] = raw[k] as LifecycleCommand;
  }
  return {
    configPath,
    name: typeof raw.name === "string" ? raw.name : null,
    build,
    features: isRecord(raw.features) ? raw.features : {},
    user: typeof raw.remoteUser === "string" ? raw.remoteUser : typeof raw.containerUser === "string" ? raw.containerUser : null,
    workspaceFolder: typeof raw.workspaceFolder === "string" ? raw.workspaceFolder : null,
    env,
    containerEnv,
    remoteEnv,
    lifecycle,
    services,
    unsupported,
    composeFiles,
  };
}

/**
 * The config afk builds the image from: the original's image or Dockerfile
 * and its Features, with Compose taken out. The devcontainers CLI won't push
 * a Compose config, or build one for a platform, so this is written beside
 * the original, where the Features' lock file (devcontainer-lock.json) still
 * applies, and paths in it are relative to that directory.
 */
export function buildConfig(spec: ToolchainSpec): Record<string, unknown> {
  const configDir = path.dirname(spec.configPath);
  const rel = (p: string) => path.relative(configDir, p) || ".";
  const base =
    spec.build.kind === "image"
      ? { image: spec.build.image }
      : {
          build: {
            dockerfile: rel(spec.build.dockerfile),
            context: rel(spec.build.context),
            ...(Object.keys(spec.build.args).length > 0 ? { args: spec.build.args } : {}),
            ...(spec.build.target ? { target: spec.build.target } : {}),
          },
        };
  return {
    name: spec.name ?? "toolchain",
    ...base,
    features: spec.features,
    ...(spec.user ? { remoteUser: spec.user } : {}),
  };
}

/**
 * The repo paths a Dockerfile's build reads: what its COPY and ADD lines
 * take from the context (not `--from` a stage), as one client product's own
 * keycloak-inputs.sh reads them. Null where a line copies something this
 * can't name (a glob, a variable, a URL), and the whole context counts.
 */
export function dockerfileSources(text: string): string[] | null {
  const lines = text.replace(/\\\r?\n/g, " ").split(/\r?\n/);
  const sources = new Set<string>();
  for (const line of lines) {
    const m = /^\s*(COPY|ADD)\s+(.*)$/i.exec(line);
    if (!m) continue;
    let rest = m[2].trim();
    if (rest.startsWith("[")) {
      try {
        const arr = JSON.parse(rest) as string[];
        rest = arr.map((a) => JSON.stringify(a)).join(" ");
      } catch {
        return null;
      }
    }
    const words = (rest.match(/"[^"]*"|\S+/g) ?? []).map((w) => w.replace(/^"|"$/g, ""));
    const flags = words.filter((w) => w.startsWith("--"));
    if (flags.some((f) => f.startsWith("--from"))) continue;
    const args = words.filter((w) => !w.startsWith("--"));
    if (args.length < 2) continue;
    for (const src of args.slice(0, -1)) {
      if (/[*?[$]|:\/\//.test(src)) return null;
      sources.add(path.normalize(src).replace(/\/$/, "") || ".");
    }
  }
  return [...sources];
}
