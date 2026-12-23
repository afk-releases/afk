/**
 * One fetch from the hub of a check's tree, shared by every check pod that
 * checks it (AFK-14918). The hub offers each check's pod a token of its own
 * for the same candidate, so a landing's pods each pulled the whole tree
 * across the one link between the hub and the cell, and their downloads
 * slowed as more of them ran at once. Here a check's tree token is named,
 * while its check runs, with its checks namespace and the candidate's tree
 * hash its hub sent (`CheckArgs.candidate`, `<sha>^{tree}` on the hub, the
 * very tree the hub archives). The first pod to ask fetches it on its own
 * token into a file on the agent's /tmp, and every pod that asks for the
 * same tree in the same namespace and packing reads that file as it grows,
 * the first one too, each on an fd of its own, so one pod's cut download
 * leaves the rest whole. The file goes once no check in flight names that
 * tree. A token no running check named (a repo a check mounts, a kit, a
 * landing's changed paths, an environment's or a build's tree, a pod after
 * the agent's restart) is fetched on its own as before.
 */
import { randomBytes } from "node:crypto";
import { close, mkdirSync, openSync, read, readdirSync, rmSync, write } from "node:fs";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import { Readable } from "node:stream";

/** A tree as the forwarder sends it on to a pod: its content-type, and its bytes. */
export type ForwardedTree = { type: string; body: Readable };

/** What a share's tree is packed as, as the pod asked (AFK-13362). */
export type SharedPacking = "tar" | "gzip";

/** A git tree hash, SHA-1 or SHA-256, as the hub names a candidate. */
const TREE_HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** How much of a share's file a reader reads at a time. */
const READ_BYTES = 1 << 20;

/** A share's files sit in a directory of the agent process's own, named for its pid. */
const DIR_PREFIX = "afk-tree-shares-";

type Share = {
  /** The tree it holds: its namespace and candidate, which an unname drops it by. */
  tree: string;
  file: string;
  /** The bytes of the file written so far. */
  written: number;
  /** True once the hub's answer has ended whole and every byte of it is written. */
  done: boolean;
  /** Why it stopped short, which every reader still following hears. */
  failure: Error | null;
  /** The hub's answer, while it comes. */
  up: IncomingMessage | null;
  /** Readers waiting on the next write or the end. */
  waiters: Set<() => void>;
  /** The hub's content-type, once its answer has begun: settled, or refused where the hub never answered. */
  started: Promise<string>;
};

export class TreeShares {
  /** Each running check's tree token, to the tree it names: its checks namespace and candidate. */
  private named = new Map<string, string>();
  private shares = new Map<string, Share>();
  private made: string | null = null;
  private readonly root: string;
  private readonly log: (line: string) => void;

  /** `root` holds the directory, which is made at the first share. */
  constructor(root: string, log: (line: string) => void = () => {}) {
    this.root = root;
    this.log = log;
  }

  /** Name a running check's tree token, where its hub sent a candidate: until {@link unname}, a pod's ask on it reads a share. */
  name(token: string, ns: string, candidate: string | undefined): void {
    if (candidate && TREE_HASH.test(candidate)) this.named.set(token, `${ns}/${candidate}`);
  }

  /** Its check has ended: the token reads no share again, and a share no running check names goes. */
  unname(token: string): void {
    if (!this.named.delete(token)) return;
    const live = new Set(this.named.values());
    for (const [key, s] of this.shares) if (!live.has(s.tree)) this.drop(key, s, new Error("no check that checks this tree runs any more"));
  }

  /**
   * The tree a pod asks for on `token`, read from its share, which the first
   * ask starts by `fetch` on its own token; or null where no running check
   * named the token, or the share's fetch never got an answer from the hub,
   * so the pod's own fetch goes as before.
   */
  async serve(token: string, packing: SharedPacking, fetch: (token: string) => Promise<IncomingMessage>): Promise<ForwardedTree | null> {
    const tree = this.named.get(token);
    if (!tree) return null;
    const key = `${tree}\0${packing}`;
    const s = this.shares.get(key) ?? this.start(key, tree, token, fetch);
    const type = await s.started.catch(() => null);
    return type === null ? null : { type, body: follow(s) };
  }

  /** Start a share: its file exists, and its entry is in the map, before anything is awaited, so two asks at once start one fetch. */
  private start(key: string, tree: string, token: string, fetch: (token: string) => Promise<IncomingMessage>): Share {
    const file = path.join(this.dir(), `${randomBytes(8).toString("hex")}.tree`);
    const fd = openSync(file, "w", 0o600);
    const s: Share = { tree, file, written: 0, done: false, failure: null, up: null, waiters: new Set(), started: null as unknown as Promise<string> };
    this.shares.set(key, s);
    this.log(`fetches the tree of ${tree} once for its check pods`);
    s.started = fetch(token).then(
      (up) => {
        this.fill(key, s, up, fd);
        return typeOf(up);
      },
      (e: Error) => {
        close(fd, () => {});
        this.drop(key, s, e);
        throw e;
      },
    );
    return s;
  }

  /** The hub's answer written into the share's file in order, each chunk before the next is read. */
  private fill(key: string, s: Share, up: IncomingMessage, fd: number): void {
    s.up = up;
    let writing: Promise<void> = Promise.resolve();
    let closed = false;
    const shut = (failure: Error | null) => {
      if (closed) return;
      closed = true;
      s.up = null;
      void writing.then(() => {
        close(fd, () => {});
        if (failure || s.failure) return this.drop(key, s, failure ?? s.failure!);
        s.done = true;
        wake(s);
      });
    };
    up.on("data", (d: Buffer) => {
      up.pause();
      writing = writing.then(() => writeAll(fd, d, s)).then(
        () => void up.resume(),
        (e: Error) => {
          up.destroy();
          shut(new Error(`the tree could not be written for its pods: ${e.message}`));
        },
      );
    });
    up.on("end", () => shut(null));
    up.on("error", (e) => shut(e));
    up.on("close", () => shut(up.complete ? null : new Error("the hub's connection closed before the whole tree came")));
  }

  /** A share leaves the map at once, so the next ask starts afresh; its readers hear why, and its file goes. */
  private drop(key: string, s: Share, why: Error): void {
    if (this.shares.get(key) === s) this.shares.delete(key);
    if (!s.done && !s.failure) {
      s.failure = why;
      s.up?.destroy();
      wake(s);
    }
    rmSync(s.file, { force: true });
  }

  /** This process's directory, made at its first share, which removes any a process no longer running left. */
  private dir(): string {
    if (this.made) return this.made;
    mkdirSync(this.root, { recursive: true });
    for (const name of readdirSync(this.root)) if (leftBehind(name)) rmSync(path.join(this.root, name), { recursive: true, force: true });
    const dir = path.join(this.root, `${DIR_PREFIX}${process.pid}`);
    mkdirSync(dir, { mode: 0o700 });
    return (this.made = dir);
  }
}

function writeAll(fd: number, d: Buffer, s: Share): Promise<void> {
  return new Promise((resolve, reject) => {
    const from = (at: number) =>
      write(fd, d, at, d.length - at, null, (e, n) => {
        if (e) return reject(e);
        s.written += n;
        if (at + n < d.length) return from(at + n);
        wake(s);
        resolve();
      });
    from(0);
  });
}

function wake(s: Share): void {
  const waiting = [...s.waiters];
  s.waiters.clear();
  for (const w of waiting) w();
}

/** The content-type a tree is forwarded under: the hub's gzip, or a tar, which is all an older hub sends. */
export function typeOf(up: IncomingMessage): string {
  return up.headers["content-type"] === "application/gzip" ? "application/gzip" : "application/x-tar";
}

/** One pod's read of a share, on an fd of its own, up to the bytes written so far, ending with the share or erroring with its failure. */
function follow(s: Share): Readable {
  let fd: number | null = null;
  let at = 0;
  let reading = false;
  const shut = () => {
    s.waiters.delete(step);
    if (fd !== null && !reading) close(fd, () => {});
    if (!reading) fd = null;
  };
  const body = new Readable({
    construct(done) {
      try {
        fd = openSync(s.file, "r");
        done();
      } catch (e) {
        done(s.failure ?? (e as Error));
      }
    },
    read: () => step(),
    destroy(e, done) {
      shut();
      done(e);
    },
  });
  function step(): void {
    if (reading || fd === null) return;
    if (body.destroyed) return;
    if (at < s.written) return void readMore();
    if (s.failure) return void body.destroy(s.failure);
    if (s.done) return void body.push(null);
    s.waiters.add(step);
  }
  function readMore(): void {
    reading = true;
    const buf = Buffer.allocUnsafe(Math.min(READ_BYTES, s.written - at));
    read(fd!, buf, 0, buf.length, at, (e, n) => {
      reading = false;
      if (body.destroyed) return shut();
      if (e) return void body.destroy(e);
      at += n;
      if (body.push(buf.subarray(0, n))) step();
    });
  }
  return body;
}

/** A share directory this process's earlier life, or a process no longer running, left. */
function leftBehind(name: string): boolean {
  const pid = Number(name.startsWith(DIR_PREFIX) ? name.slice(DIR_PREFIX.length) : NaN);
  if (!Number.isInteger(pid)) return false;
  return pid === process.pid || !running(pid);
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
