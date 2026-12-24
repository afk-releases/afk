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

/**
 * The most of the hub's answer a share holds in memory before it pauses the
 * hub (AFK-15080): the write in flight and the chunks waiting behind it
 * together, so a share holds at most this and the one chunk of the hub's
 * that crossed it. It protects the agent's memory: its 1Gi limit holds a
 * working set of about 200 MiB, and helm, kubectl and buildctl beside it for
 * environments (`agent.memory` in the cell chart's values). A share runs for
 * each checks namespace, candidate and packing in flight, so at 4 MiB the 50
 * landings the agent's `tmp` is sized for, all filling at once, hold about
 * 200 MiB here, and one more share's worth while one joins its chunks into a
 * write, which the agent's one thread does a share at a time. A backlog
 * gathers only while the disk is slower than the hub.
 */
export const BACKLOG_BYTES = 4 << 20;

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
  /** When the share asked the hub, and when the hub's answer began, by `performance.now()`. */
  askedAt: number;
  answeredAt: number | null;
  /** How many pods have asked for it. */
  readers: number;
};

export class TreeShares {
  /** Each running check's tree token, to the tree it names: its checks namespace and candidate. */
  private named = new Map<string, string>();
  private shares = new Map<string, Share>();
  private made: string | null = null;
  private readonly root: string;
  private readonly log: (line: string) => void;
  private readonly backlog: number;

  /** `root` holds the directory, which is made at the first share; `backlog` is {@link BACKLOG_BYTES} but in a test. */
  constructor(root: string, log: (line: string) => void = () => {}, backlog = BACKLOG_BYTES) {
    this.root = root;
    this.log = log;
    this.backlog = backlog;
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
    s.readers += 1;
    const type = await s.started.catch(() => null);
    return type === null ? null : { type, body: follow(s) };
  }

  /** Start a share: its file exists, and its entry is in the map, before anything is awaited, so two asks at once start one fetch. */
  private start(key: string, tree: string, token: string, fetch: (token: string) => Promise<IncomingMessage>): Share {
    const file = path.join(this.dir(), `${randomBytes(8).toString("hex")}.tree`);
    const fd = openSync(file, "w", 0o600);
    const s: Share = { tree, file, written: 0, done: false, failure: null, up: null, waiters: new Set(), started: null as unknown as Promise<string>, askedAt: performance.now(), answeredAt: null, readers: 0 };
    this.shares.set(key, s);
    this.log(`fetches the tree of ${tree} once for its check pods`);
    s.started = fetch(token).then(
      (up) => {
        s.answeredAt = performance.now();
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

  /**
   * The hub's answer written into the share's file in order (AFK-15080).
   * Chunks that come while a write is in flight wait, and go in the next
   * write together, so the hub's answer comes at its own pace rather than one
   * TLS record per write, and each pod's read wakes once a write rather than
   * once a chunk. The hub is paused while the write in flight and the
   * chunks behind it come to `backlog` bytes, and resumed once they are
   * under it; its end waits for every chunk it sent to be written.
   */
  private fill(key: string, s: Share, up: IncomingMessage, fd: number): void {
    s.up = up;
    let waiting: Buffer[] = [];
    let waitingBytes = 0;
    /** The bytes of the write in flight, 0 while none is. */
    let writing = 0;
    const held = () => writing + waitingBytes;
    /** How the hub's answer ended: whole (null), or why not; undefined while it comes. */
    let ended: Error | null | undefined;
    const finish = () => {
      close(fd, () => {});
      if (ended || s.failure) return this.drop(key, s, ended ?? s.failure!);
      s.done = true;
      this.tell(s, null);
      wake(s);
    };
    const flush = () => {
      if (writing) return;
      if (waitingBytes === 0) return void (ended !== undefined && finish());
      const d = waiting.length === 1 ? waiting[0] : Buffer.concat(waiting, waitingBytes);
      waiting = [];
      waitingBytes = 0;
      writing = d.length;
      writeAll(fd, d, s).then(
        () => {
          writing = 0;
          flush();
          // A resume of an answer that isn't paused does nothing.
          if (ended === undefined && held() < this.backlog) up.resume();
        },
        (e: Error) => {
          writing = 0;
          waiting = [];
          waitingBytes = 0;
          if (!ended) ended = new Error(`the tree could not be written for its pods: ${e.message}`);
          // The share's drop lets go of the hub's answer, where it still comes.
          finish();
        },
      );
    };
    const shut = (failure: Error | null) => {
      if (ended !== undefined) return;
      ended = failure;
      s.up = null;
      flush();
    };
    up.on("data", (d: Buffer) => {
      waiting.push(d);
      waitingBytes += d.length;
      if (held() >= this.backlog) up.pause();
      flush();
    });
    up.on("end", () => shut(null));
    up.on("error", (e) => shut(e));
    up.on("close", () => shut(up.complete ? null : new Error("the hub's connection closed before the whole tree came")));
  }

  /**
   * One line as a share's fetch ends, whole or not (AFK-15080): its bytes,
   * when the hub's answer began and when it ended, from the share's ask, and
   * how many pods had asked for it by then, so a reading of the pods'
   * downloads can tell the hub's pace from the pods'.
   */
  private tell(s: Share, why: Error | null): void {
    const at = (t: number) => `${((t - s.askedAt) / 1000).toFixed(2)} s`;
    const answered = s.answeredAt === null ? "the hub's answer never began" : `the hub's answer began after ${at(s.answeredAt)}`;
    const pods = `${s.readers} pod${s.readers === 1 ? "" : "s"}`;
    const end = why ? `stopped after ${at(performance.now())} (${why.message})` : `ended after ${at(performance.now())}`;
    this.log(`the shared tree of ${s.tree} for ${pods}: ${s.written} bytes; ${answered}, and it ${end}`);
  }

  /** A share leaves the map at once, so the next ask starts afresh; its readers hear why, and its file goes. */
  private drop(key: string, s: Share, why: Error): void {
    if (this.shares.get(key) === s) this.shares.delete(key);
    if (!s.done && !s.failure) {
      this.tell(s, why);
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
