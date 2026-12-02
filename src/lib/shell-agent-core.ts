import { execFile, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { existsSync, mkdirSync, readFileSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Duplex, Writable } from "node:stream";
import { promisify } from "node:util";
import { removeTree } from "./remove-tree.ts";
import type { OpenShellRequest, PlaceRequest, ShellHost } from "./shell-host.ts";
import { dataFrame, FrameReader, jsonFrame, type Frame } from "./shell-wire.ts";

/**
 * The shell pod agent's side of each connection (AFK-1124, ADR 0083): what
 * `shell-agent/agent.mts` does with a connection to its socket, kept here so
 * the suite drives the very code the pod runs. The first frame says what the
 * connection is for: `list`, `watch` (the list pushed on every change),
 * `open`, `place` (a command card's text into a shell already open), `close`, `attach` (a shell's bytes both ways, after its
 * scrollback), `head` and `checkout` (main brought in as a git bundle,
 * shallow where the server says where its history stops).
 *
 * Only Node's own modules, with explicit extensions, so the pod runs it as
 * it stands.
 */

const run = promisify(execFile);

/** Where a checkout keeps the main it last received, so the next bundle need carry only what's new. */
export const RECEIVED = "refs/afk/main";

export interface AgentContext {
  host: ShellHost;
  /** The pod's home, which every path a request names stays inside. */
  home: string;
  /** The connections holding a watch, which `changed` writes the list to. */
  watchers: Set<Duplex>;
  /** The bytes free in home: the filesystem's own unless a test says otherwise. */
  room?: () => Room;
}

/**
 * The bytes free where a checkout's bundle and repo must fit (AFK-7572): home
 * alone, since the bundle streams into git there (AFK-10829). An agent before
 * that wrote the whole bundle to `/tmp` first, and said `/tmp`'s room too.
 */
export interface Room {
  tmp?: number;
  home: number;
}

/** Bytes free to an unprivileged writer on the filesystem holding `dir`. */
function freeOn(dir: string): number {
  const fs = statfsSync(/*turbopackIgnore: true*/ dir);
  return fs.bavail * fs.bsize;
}

/** The list, to every watcher: what the host's `changed` calls. */
export function pushList(ctx: AgentContext): void {
  const message = jsonFrame({ type: "shells", shells: ctx.host.list() });
  for (const w of ctx.watchers) w.write(message);
}

export function serveConnection(conn: Duplex, ctx: AgentContext): void {
  const { host, watchers } = ctx;
  const HOME = ctx.home;
  const inHome = (dir: string) => resolveInHome(HOME, dir);
  /** What the server checks a bundle against; none where the filesystem can't say. */
  const roomNow = (): Room | undefined => {
    try {
      return ctx.room ? ctx.room() : { home: freeOn(HOME) };
    } catch {
      return undefined;
    }
  };
  const reader = new FrameReader();
  let handler: ((frame: Frame) => void) | null = null;
  const reply = (message: unknown) => {
    conn.end(jsonFrame(message));
  };
  conn.on("error", () => conn.destroy());
  conn.on("data", (chunk: Buffer) => {
    let frames: Frame[];
    try {
      frames = reader.push(chunk);
    } catch {
      conn.destroy();
      return;
    }
    // Nothing a request does may throw out of here: that would end the
    // agent, and with it the pod and every shell in it (AFK-7572).
    try {
      for (const frame of frames) {
        if (handler) {
          handler(frame);
          continue;
        }
        if (frame.kind !== "json") {
          conn.destroy();
          return;
        }
        handler = start(frame.message);
      }
    } catch (e) {
      handler = null;
      reply({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  /** The first frame says what this connection is; what it returns takes the frames after it. */
  function start(request: Record<string, unknown>): ((frame: Frame) => void) | null {
    const op = request.op;
    if (op === "list") {
      reply({ shells: host.list() });
      return null;
    }
    if (op === "watch") {
      watchers.add(conn);
      conn.on("close", () => watchers.delete(conn));
      conn.write(jsonFrame({ type: "shells", shells: host.list() }));
      return () => {};
    }
    if (op === "open") {
      const req = request as unknown as OpenShellRequest;
      const cwd = inHome(typeof req.cwd === "string" ? req.cwd : "");
      host.open({ ...req, cwd: cwd ?? HOME }).then(
        (shell) => reply({ shell }),
        (e: unknown) => reply({ error: e instanceof Error ? e.message : String(e) }),
      );
      return null;
    }
    if (op === "place") {
      // Into a shell already open, only while it is free (AFK-6420).
      try {
        reply(host.place(String(request.id), request as unknown as PlaceRequest));
      } catch (e) {
        reply({ error: e instanceof Error ? e.message : String(e) });
      }
      return null;
    }
    if (op === "close") {
      void host.close(String(request.id)).then((closed) => reply({ closed }));
      return null;
    }
    if (op === "attach") {
      return attach(String(request.id));
    }
    if (op === "head") {
      void head(HOME, String(request.dir)).then((answer) => reply({ ...answer, room: roomNow() }));
      return null;
    }
    if (op === "checkout") {
      const shallow = Array.isArray(request.shallow) ? request.shallow.map(String) : null;
      return checkout(String(request.dir), typeof request.branch === "string" ? request.branch : "main", shallow);
    }
    reply({ error: `no such request: ${String(op)}` });
    return null;
  }

  function attach(id: string): ((frame: Frame) => void) | null {
    const joined = host.attach(id, (chunk) => {
      conn.write(chunk.length > 0 ? dataFrame(chunk) : jsonFrame({ type: "exit" }));
    });
    if (!joined) {
      reply({ type: "gone" });
      return null;
    }
    // The scrollback first, then a marker, as the side port does on a Mac.
    if (joined.replay.length > 0) conn.write(dataFrame(joined.replay));
    conn.write(jsonFrame({ type: "replayed" }));
    conn.on("close", joined.detach);
    return (frame) => {
      if (frame.kind === "data") host.write(id, frame.data);
      else if (frame.message.type === "resize") host.resize(id, Number(frame.message.cols), Number(frame.message.rows));
    };
  }

  function checkout(dir: string, branch: string, shallow: string[] | null): ((frame: Frame) => void) | null {
    const where = inHome(dir);
    if (!where || where === HOME) {
      reply({ error: `${dir} isn't a place in home for a checkout` });
      return null;
    }
    if (!/^[\w.][\w./-]*$/.test(branch)) {
      reply({ error: `${branch} isn't a branch to check out` });
      return null;
    }
    const odd = shallow?.find((sha) => !COMMIT.test(sha));
    if (odd !== undefined) {
      reply({ error: `${odd} isn't a commit to stop a history at` });
      return null;
    }
    // The bundle streams into git in the checkout as it comes (AFK-10829), so
    // the pod holds it once, as the pack git writes in home, and never whole
    // in `/tmp`. The connection is paused while git gets ready and whenever
    // git's input is full, so the agent holds a frame or two of it (AFK-7572).
    // A git that fails, as one past home's room does, stops the taking and
    // the rest of the bundle is read and dropped, so the reply says why
    // rather than the pod ending.
    const fresh = !existsSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ where, ".git"));
    const before = shallowOf(where);
    let taking: Unbundle | null = null;
    const early: Buffer[] = [];
    let failed: string | null = null;
    let ended = false;
    let answered = false;
    const answer = (message: unknown) => {
      if (answered) return;
      answered = true;
      reply(message);
    };
    const stop = (e: unknown) => {
      if (failed !== null) return;
      failed = gitFailure(e);
      taking?.input.destroy();
      conn.resume();
    };
    const finish = () => {
      if (failed !== null || !taking) {
        const why = failed ?? "the bundle didn't arrive whole";
        void (fresh ? removeTree(where) : Promise.resolve()).finally(() => answer({ error: why }));
        return;
      }
      taking.input.end();
      void taking.took.then((refs) => taken(where, refs, branch, shallow, before, fresh)).then(answer, async (e: unknown) => {
        // A first checkout that failed half-made goes, so it holds none of
        // the room and the next open starts afresh.
        if (fresh) await removeTree(where);
        answer({ error: gitFailure(e) });
      });
    };
    conn.on("close", () => {
      if (ended) return;
      stop(new Error("the connection closed"));
      if (fresh) void removeTree(where);
    });
    conn.pause();
    void begin(where, branch, shallow, before, fresh).then(() => {
      if (failed !== null) return;
      taking = unbundle(where);
      taking.took.catch(stop);
      let full = false;
      for (const chunk of early.splice(0)) full = !taking.input.write(chunk);
      if (ended) finish();
      else if (full) taking.input.once("drain", () => conn.resume());
      else conn.resume();
    }, stop);
    return (frame) => {
      if (frame.kind === "data") {
        if (failed !== null || ended) return;
        if (!taking) {
          early.push(Buffer.from(frame.data));
          return;
        }
        if (!taking.input.write(frame.data)) {
          conn.pause();
          taking.input.once("drain", () => conn.resume());
        }
        return;
      }
      if (frame.message.type !== "end" || ended) return;
      ended = true;
      // Before git is ready, it takes what came once it is.
      if (taking || failed !== null) finish();
    };
  }
}

/**
 * What a git run that failed says, short enough for a tab's note: its last
 * `fatal:` line of stderr, which names the cause, as "pack has 1 unresolved
 * delta" does under the "index-pack died" a fetch ends on (AFK-9087), and
 * its last line where none is fatal, as "No space left on device" is.
 */
function gitFailure(e: unknown): string {
  const stderr = (e as { stderr?: unknown }).stderr;
  const lines = typeof stderr === "string" ? stderr.trim().split("\n").map((line) => line.trim()) : [];
  const last = lines.findLast((line) => line.startsWith("fatal:")) ?? lines.at(-1);
  const why = last || (e instanceof Error ? e.message : String(e));
  return `git couldn't take it: ${why.slice(0, 200)}`;
}

/** Where a shell pod mounts the installation's kube contexts, read-only (AFK-4805). */
export const INSTALLATION_KUBECONFIG = "/etc/afk-shell/kubeconfig";

/**
 * The person's kubeconfig as a shell pod first writes it. The three lists are
 * there empty because `az aks get-credentials` refuses to merge into a file
 * missing any of them (AFK-6288); kubectl reads both shapes alike.
 */
export const EMPTY_KUBECONFIG = "apiVersion: v1\nkind: Config\nclusters: []\ncontexts: []\nusers: []\n";

/**
 * The kubeconfigs kubectl reads in a shell pod (AFK-4805): the person's own,
 * made empty where there's none, and a copy of the installation's contexts
 * beside it where the pod mounts them. kubectl locks every file in KUBECONFIG
 * before it writes any of them, so none may sit on the read-only mount: the
 * copy is in home, mode 600, and dies with the pod. Both must be there before
 * any shell starts. A file already there is left as it is.
 */
export function ensureHomeKubeconfig(home: string, installation: string = INSTALLATION_KUBECONFIG): string {
  const file = path.join(/*turbopackIgnore: true*/ home, ".kube", "config");
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeOnce(file, EMPTY_KUBECONFIG);
  if (existsSync(/*turbopackIgnore: true*/ installation)) {
    writeOnce(path.join(/*turbopackIgnore: true*/ home, ".kube", "afk-installation"), readFileSync(/*turbopackIgnore: true*/ installation, "utf8"));
  }
  return file;
}

/** Where a shell pod mounts the installation's CA (AFK-8593), and where `ensureCaBundle` writes it beside the public roots. */
export const INSTALLATION_CA = "/etc/afk-shell-ca/ca.crt";
export const CA_BUNDLE = "/tmp/afk-ca-bundle.crt";
const PUBLIC_ROOTS = "/etc/ssl/certs/ca-certificates.crt";

/**
 * The public roots and the installation's CA in one file (AFK-8593), which
 * SSL_CERT_FILE, GIT_SSL_CAINFO, CURL_CA_BUNDLE and REQUESTS_CA_BUNDLE name
 * in a pod that mounts the CA: the root filesystem is read-only, so it goes
 * in the pod's memory /tmp, and before any shell starts. Where no CA is
 * mounted nothing is written, and those variables aren't set. The roots
 * come first and stay whole: the CA is added beside them, never in their
 * place. Returns the file it wrote, or null.
 */
export function ensureCaBundle(ca: string = INSTALLATION_CA, out: string = CA_BUNDLE, roots: string = PUBLIC_ROOTS): string | null {
  if (!existsSync(/*turbopackIgnore: true*/ ca)) return null;
  const pem = (file: string) => {
    const text = readFileSync(/*turbopackIgnore: true*/ file, "utf8");
    return text.endsWith("\n") ? text : `${text}\n`;
  };
  rmSync(/*turbopackIgnore: true*/ out, { force: true });
  writeFileSync(/*turbopackIgnore: true*/ out, pem(roots) + pem(ca), { mode: 0o444 });
  return out;
}

/** A file made mode 600 where none is there, and left alone where one is. */
function writeOnce(file: string, text: string): void {
  try {
    writeFileSync(file, text, { mode: 0o600, flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
}

/** A path the server named, resolved inside home; null where it would leave it. */
export function resolveInHome(home: string, dir: string): string | null {
  const resolved = path.resolve(/*turbopackIgnore: true*/ home, dir || ".");
  return resolved === home || resolved.startsWith(home + path.sep) ? resolved : null;
}

/** A commit's id, as `.git/shallow` lists one. */
const COMMIT = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/**
 * The main a checkout last received, for the server to bundle only what's
 * newer. `branches` says this agent takes main by whatever name the server
 * sends (AFK-4232); an older agent's answer lacks it, and takes only `main`.
 * `shallow` lists the commits its history stops at, none for a whole one or
 * no checkout yet, and says this agent takes a shallow bundle (AFK-8513);
 * an older agent's answer lacks it, and takes only the whole of main.
 */
async function head(home: string, dir: string): Promise<{ head: string | null; branches: true; shallow: string[] }> {
  const where = resolveInHome(home, dir);
  if (!where || !existsSync(/*turbopackIgnore: true*/ path.join(/*turbopackIgnore: true*/ where, ".git"))) return { head: null, branches: true, shallow: [] };
  const shallow = shallowOf(where);
  try {
    const { stdout } = await run("git", ["-C", where, "rev-parse", "--verify", "-q", RECEIVED], { cwd: tmpdir() });
    return { head: stdout.trim() || null, branches: true, shallow };
  } catch {
    return { head: null, branches: true, shallow };
  }
}

/** Where a checkout lists the commits its history stops at. */
function shallowFile(where: string): string {
  return path.join(/*turbopackIgnore: true*/ where, ".git", "shallow");
}

function shallowOf(where: string): string[] {
  try {
    return readFileSync(/*turbopackIgnore: true*/ shallowFile(where), "utf8").split("\n").filter((line) => COMMIT.test(line));
  } catch {
    return [];
  }
}

/**
 * Make a checkout ready for main's bundle, `branch` being its name on afk's
 * remote, `main` or another (AFK-4232). A new checkout is made empty, with no
 * remote, so nothing in the pod can push anywhere.
 *
 * With `shallow`, the bundle's history stops at those commits (AFK-8513):
 * they're written to `.git/shallow` before git takes it, so the checkout
 * holds a commit whose parents it was never sent.
 */
async function begin(where: string, branch: string, shallow: string[] | null, before: string[], fresh: boolean): Promise<void> {
  if (fresh) {
    mkdirSync(/*turbopackIgnore: true*/ where, { recursive: true });
    await run("git", ["init", "-q", "-b", branch, where], { cwd: tmpdir() });
  }
  if (shallow?.length) writeFileSync(/*turbopackIgnore: true*/ shallowFile(where), [...new Set([...before, ...shallow])].map((sha) => `${sha}\n`).join(""));
}

/** A bundle streaming into a checkout: git's input, and the refs it took, as its output lists them. */
interface Unbundle {
  input: Writable;
  took: Promise<string>;
}

/**
 * `git bundle unbundle -` in a checkout (AFK-10829): it reads the bundle from
 * its input and writes the pack straight into the checkout's objects, so the
 * bundle is never a file of its own. It fails, saying why on stderr, where a
 * prerequisite is missing or the pack won't fit.
 */
function unbundle(where: string): Unbundle {
  const git = spawn("git", ["-C", where, "bundle", "unbundle", "-"], { cwd: tmpdir(), stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  git.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
  git.stderr.setEncoding("utf8").on("data", (d: string) => (stderr = (stderr + d).slice(-4096)));
  // A git that ended first says why when it closes, not as EPIPE here.
  git.stdin.on("error", () => {});
  const took = new Promise<string>((resolve, reject) => {
    git.on("error", reject);
    git.on("close", (code, signal) => {
      if (code === 0) resolve(stdout);
      else reject(Object.assign(new Error(`git bundle unbundle ended with ${code ?? signal}`), { stderr }));
    });
  });
  return { input: git.stdin, took };
}

/**
 * Bring a checkout to the main a bundle brought, once git has taken it. A
 * new checkout is checked out on it. An existing one is fast-forwarded only
 * while it's clean and on main: a refresh never overwrites your work, and
 * says so instead (AFK-1121's call, 17 Oct 2026). A commit that was a stop
 * and whose parents have now come in stops being one.
 */
async function taken(where: string, refs: string, branch: string, shallow: string[] | null, before: string[], fresh: boolean): Promise<{ ok: true; kept?: string }> {
  const git = (...args: string[]) => run("git", ["-C", where, ...args], { cwd: tmpdir() });
  const tip = refs
    .split("\n")
    .map((line) => line.trim().split(" "))
    .find(([, ref]) => ref === `refs/heads/${branch}`)?.[0];
  if (!tip || !COMMIT.test(tip)) throw new Error(`the bundle carries no ${branch}`);
  await git("update-ref", RECEIVED, tip);
  if (shallow) await keepStops(where, shallow, before);
  if (fresh) {
    await git("checkout", "-q", "-B", branch, RECEIVED);
    return { ok: true };
  }
  const on = (await git("rev-parse", "--abbrev-ref", "HEAD")).stdout.trim();
  const dirty = (await git("status", "--porcelain")).stdout.trim() !== "";
  if (on !== branch || dirty) return { ok: true, kept: on !== branch ? `on ${on}` : "local changes" };
  try {
    await git("merge", "-q", "--ff-only", RECEIVED);
  } catch {
    return { ok: true, kept: "local commits" };
  }
  return { ok: true };
}

/**
 * Leave `.git/shallow` listing the bundle's stops and each earlier stop still
 * missing a parent: one whose parents the bundle brought is a stop no more.
 */
async function keepStops(where: string, stops: string[], before: string[]): Promise<void> {
  const kept = new Set(stops);
  for (const sha of before) {
    if (kept.has(sha)) continue;
    const { stdout } = await run("git", ["-C", where, "cat-file", "commit", sha], { cwd: tmpdir() });
    const parents = stdout.split("\n\n")[0].split("\n").filter((line) => line.startsWith("parent ")).map((line) => line.slice("parent ".length));
    for (const parent of parents) {
      try {
        await run("git", ["-C", where, "cat-file", "-e", `${parent}^{commit}`], { cwd: tmpdir() });
      } catch {
        kept.add(sha);
        break;
      }
    }
  }
  const file = shallowFile(where);
  if (kept.size) writeFileSync(/*turbopackIgnore: true*/ file, [...kept].map((sha) => `${sha}\n`).join(""));
  else rmSync(/*turbopackIgnore: true*/ file, { force: true });
}
