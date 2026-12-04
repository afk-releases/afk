import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { afterAll, afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { RECORD_READ } from "../record-deadline";
import { setKubeForTests, type Kube } from "../cells/kube";
import { log } from "../log";
import { pushList, serveConnection, type AgentContext } from "../shell-agent-core";
import { createShellHost, type PtyLike } from "../shell-host";
import { dataFrame, FrameReader, jsonFrame, type Frame } from "../shell-wire";
import { setExecForTests, type Exec } from "./exec";
import { NOBODY_WAITS, ROOM_RETRY_MS } from "./pods";
import { ASK_WAIT_MS, attachTerminal, LIST_WAIT_MS, UNWATCHED_MS, ownTerminals, closeTerminal, freshenCuts, openTerminal, placeTerminal, startTerminal, warmTerminal, type CloudWhere, type OpenStep } from "./shells";
import { CUTS_ROOT, cutDeps } from "./cuts";

/**
 * The hub's side of a person's terminal (AFK-1124), driven against the shell
 * pod agent's own connection code (`shell-agent-core.ts`): each exec is a
 * pair of streams into `serveConnection`, the pod's shells are
 * `shell-host.ts`'s over a stub pty, and a repo's checkout is real git into a
 * scratch home. Only the cluster's API and the pty are stand-ins.
 */

const { nudged, bareRoot } = vi.hoisted(() => ({ nudged: vi.fn(), bareRoot: { dir: "" } }));
// Partial: main's name is read through verify-gate.ts (AFK-4232), which opens the store, and the store reads the rest.
vi.mock("../live", async (importOriginal) => ({ ...(await importOriginal<typeof import("../live")>()), nudge: nudged }));
vi.mock("../git-remote", () => ({
  bareRepoPath: (slug: string, repo: string) => `${bareRoot.dir}/${slug}/${repo}.git`,
}));

class FakePty implements PtyLike {
  pid = 1;
  written: string[] = [];
  private data: ((d: Buffer) => void)[] = [];
  onData(cb: (d: Buffer | string) => void) {
    this.data.push(cb as (d: Buffer) => void);
  }
  onExit() {}
  write(d: string) {
    this.written.push(Buffer.from(d as unknown as Buffer).toString());
  }
  resize() {}
  kill() {}
  say(text: string) {
    for (const cb of this.data) cb(Buffer.from(text));
  }
}

let home: string;
let ctx: AgentContext;
let ptys: FakePty[];
let execs: number;

/** One exec: the server's stdin and stdout, joined to a connection the agent serves. */
function fakeExec(): Exec {
  execs++;
  const toAgent = new PassThrough();
  const fromAgent = new PassThrough();
  const conn = Duplex.from({ readable: toAgent, writable: fromAgent });
  serveConnection(conn, ctx);
  const closed: ((end: { error: string | null; stderr: string }) => void)[] = [];
  let ended = false;
  const finish = () => {
    if (ended) return;
    ended = true;
    conn.destroy();
    for (const cb of closed) cb({ error: null, stderr: "" });
  };
  fromAgent.on("end", finish);
  return {
    write: (d, done) => {
      toAgent.write(d, () => done?.());
    },
    onData: (cb) => fromAgent.on("data", cb),
    onClose: (cb) => closed.push(cb),
    close: () => {
      toAgent.end();
      finish();
    },
  };
}

function kubeWithReadyPod(): Kube {
  return {
    async get(p) {
      if (p.includes("?labelSelector")) return { items: [] };
      return { status: { phase: "Running", containerStatuses: [{ ready: true }] } };
    },
    async create(_p, body) {
      return body as Record<string, unknown>;
    },
    async remove() {},
  };
}

/**
 * A cluster with no pod until one is made, whose make takes a little while,
 * and refuses a second make of the same pod as the API server does (409).
 * `made` counts every make asked for, the refused one included. The pod is
 * ready once its make answers, so `ensurePod` reads it ready on its first
 * look rather than sleeping out its poll (AFK-9479).
 */
function kubeMakingPod(): Kube & { made: number } {
  let made = false;
  let ready = false;
  const kube = {
    made: 0,
    async get(p: string) {
      if (p.includes("?labelSelector")) return { items: [] };
      if (!made) return null;
      return { status: { phase: ready ? "Running" : "Pending", containerStatuses: [{ ready }] } };
    },
    async create(_p: string, body: unknown) {
      kube.made++;
      if (made) throw new Error("409 AlreadyExists");
      made = true;
      await new Promise((r) => setTimeout(r, 30));
      ready = true;
      return body as Record<string, unknown>;
    },
    async remove() {},
  };
  return kube;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
}

/** Each branch name's world, made once for the file and copied into each case that asks for it (AFK-9479). */
const worlds = new Map<string, string>();
afterAll(() => {
  for (const dir of worlds.values()) rmSync(dir, { recursive: true, force: true });
});

/** afk's remote holding product `fx`'s repo `app`, with one commit on main, named `branch`; returns a working clone to commit more from. */
function remoteWithMain(branch = "main"): string {
  let world = worlds.get(branch);
  if (!world) {
    world = mkdtempSync(path.join(os.tmpdir(), "afk-shell-world-"));
    const work = path.join(world, "work");
    const bare = path.join(world, "fx", "app.git");
    execFileSync("git", ["init", "-q", "-b", branch, work], { cwd: os.tmpdir() });
    git(work, "commit", "-q", "--allow-empty", "-m", "first");
    // A bare of its own rather than a clone, so no copy names the template's directory as its origin.
    execFileSync("git", ["init", "-q", "--bare", "-b", branch, bare], { cwd: os.tmpdir() });
    git(work, "push", "-q", bare, branch);
    worlds.set(branch, world);
  }
  cpSync(world, bareRoot.dir, { recursive: true });
  return path.join(bareRoot.dir, "work");
}

function pushMain(work: string, branch = "main"): void {
  git(work, "push", "-q", path.join(bareRoot.dir, "fx", "app.git"), branch);
}

/**
 * A pod running an older agent: before AFK-4232 by default, whose head
 * answer doesn't say it takes a branch or a shallow history and a
 * checkout's branch never reaches it, or one dropping only what `answers`
 * and `requests` name.
 */
function olderAgent(answers = ["branches", "shallow"], requests = ["branch", "shallow"]): void {
  setExecForTests(async () => olderExec(answers, requests));
}

function olderExec(answers: string[], requests: string[]): Exec {
  const exec = fakeExec();
  const toAgent = new FrameReader();
  const fromAgent = new FrameReader();
  const encode = (f: Frame, drop: string[]) => {
    if (f.kind === "data") return dataFrame(f.data);
    return jsonFrame(Object.fromEntries(Object.entries(f.message).filter(([k]) => !drop.includes(k))));
  };
  return {
    ...exec,
    write: (d, done) => {
      for (const f of toAgent.push(Buffer.from(d))) exec.write(encode(f, requests));
      done?.();
    },
    onData: (cb) => exec.onData((chunk) => {
      for (const f of fromAgent.push(Buffer.from(chunk))) cb(encode(f, answers));
    }),
  };
}

/** Each checkout the server sends: its request, and the bundle's size in bytes. */
function recordCheckouts(make: () => Exec = fakeExec): { message: Record<string, unknown>; bytes: number }[] {
  const sent: { message: Record<string, unknown>; bytes: number }[] = [];
  setExecForTests(async () => {
    const exec = make();
    const reader = new FrameReader();
    let current: { message: Record<string, unknown>; bytes: number } | null = null;
    return {
      ...exec,
      write: (d, done) => {
        for (const f of reader.push(Buffer.from(d))) {
          if (f.kind === "json" && f.message.op === "checkout") sent.push((current = { message: f.message, bytes: 0 }));
          else if (f.kind === "data" && current) current.bytes += f.data.length;
        }
        exec.write(d, done);
      },
    };
  });
  return sent;
}

beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), "afk-shell-home-"));
  bareRoot.dir = mkdtempSync(path.join(os.tmpdir(), "afk-shell-remote-"));
  ptys = [];
  execs = 0;
  ctx = { home, watchers: new Set(), host: null as unknown as AgentContext["host"] };
  ctx.host = createShellHost({
    async spawn() {
      const pty = new FakePty();
      ptys.push(pty);
      return { pty };
    },
    changed: () => pushList(ctx),
    // A stub pty's shell is always in front (AFK-6420): the free test is shell-host.test.ts's.
    foreground: () => true,
  });
  process.env.AFK_SHELL_IMAGE = "zot.example/afk/shell@sha256:aa";
  process.env.AFK_SHELL_NODE_SELECTOR = '{"pool":"hub"}';
  setKubeForTests(kubeWithReadyPod());
  setExecForTests(async () => fakeExec());
  // Worlds copied from one template share their commits, so one case's kept cut would be the next's.
  rmSync(CUTS_ROOT, { recursive: true, force: true });
  (globalThis as { __afkShellCuts?: { failed: Map<string, unknown> } }).__afkShellCuts?.failed.clear();
  // Each test's pod is a new agent, so the server's view of the last one goes.
  (globalThis as { __afkTerminals?: Map<string, unknown> }).__afkTerminals?.clear();
});

afterEach(async () => {
  await ctx.host.closeAll();
  for (const w of ctx.watchers) w.destroy();
  setExecForTests(null);
  setKubeForTests(null);
  delete process.env.AFK_SHELL_IMAGE;
  delete process.env.AFK_SHELL_NODE_SELECTOR;
  rmSync(home, { recursive: true, force: true });
  rmSync(bareRoot.dir, { recursive: true, force: true });
});

const tick = () => new Promise((r) => setTimeout(r, 20));

describe("a person's terminal on a hub", () => {
  it("opens a shell in their pod, and a second tab in the same pod", async () => {
    const first = await openTerminal("person-1", { kind: "home" }, { label: "home" });
    const second = await openTerminal("person-1", { kind: "home" }, { label: "home" });
    expect(first.id).not.toBe(second.id);
    await tick();
    const { shells, cloud } = await ownTerminals("person-1");
    expect(shells.map((s) => s.id)).toEqual([first.id, second.id]);
    expect(cloud.state).toBe("ready");
    // Both are the one pod's: the agent holds two shells.
    expect(ctx.host.list()).toHaveLength(2);
  });

  /* A command card's text reaches the prompt through the pod's own placement, which withholds Done until it lands. */
  it("places a command card's text at the prompt without running it, once a browser has sized it (AFK-6417)", async () => {
    const shell = await openTerminal("person-1", { kind: "home" }, { label: "home", place: "az login --use-device-code", requestId: "req-1" });
    expect(shell.placing).toBe(true);
    ptys[0].say("$ \u001b[?2004h");
    await tick();
    expect(ptys[0].written).toEqual([]);
    const handlers: Record<string, (d: unknown, binary?: boolean) => void> = {};
    const ws = {
      send: () => {},
      close: vi.fn(),
      on: (event: string, cb: (d: unknown, binary?: boolean) => void) => (handlers[event] = cb),
    } as unknown as import("ws").WebSocket;
    await attachTerminal("person-1", shell.id, ws);
    await tick();
    handlers.message(JSON.stringify({ type: "resize", cols: 140, rows: 30 }), false);
    await tick();
    expect(ptys[0].written.join("")).toBe("\u001b[200~az login --use-device-code\u001b[201~");
    expect(ptys[0].written.join("")).not.toMatch(/\r|\n/);
    const listed = (await ownTerminals("person-1")).shells[0];
    expect(listed).toMatchObject({ placing: false, placed: { by: null }, requestId: "req-1" });
  });

  /* AFK-6420: a card's text into a terminal already open, through the pod's own place op, only while it is free. */
  it("places a card into an open terminal only at an empty prompt, and lists where it opened", async () => {
    const shell = await openTerminal("person-1", { kind: "home" }, { label: "app", at: "p1/app" });
    expect(shell).toMatchObject({ at: "p1/app", free: false });
    const card = { text: "gh auth login", requestId: "req-1", placedBy: "FIX-1", note: "for FIX-1" };
    expect(await placeTerminal("person-1", shell.id, card)).toEqual({ placed: false, why: "busy" });
    ptys[0].say("$ \u001b[?2004h");
    await tick();
    expect((await ownTerminals("person-1")).shells[0]).toMatchObject({ free: true });
    expect(await placeTerminal("person-1", shell.id, card)).toMatchObject({ placed: true, shell: { note: "for FIX-1", placedFor: ["req-1"] } });
    expect(ptys[0].written.join("")).toBe("\u001b[200~gh auth login\u001b[201~");
    expect(await placeTerminal("person-1", "no-such", card)).toEqual({ placed: false, why: "gone" });
  });

  it("pipes a browser to the shell: scrollback first, then keystrokes and output both ways", async () => {
    const shell = await openTerminal("person-1", { kind: "home" }, { label: "home" });
    ptys[0].say("before\r\n");
    const sent: (Buffer | string)[] = [];
    const handlers: Record<string, (d: unknown, binary?: boolean) => void> = {};
    const ws = {
      send: (d: Buffer | string) => sent.push(d),
      close: vi.fn(),
      on: (event: string, cb: (d: unknown, binary?: boolean) => void) => (handlers[event] = cb),
    } as unknown as import("ws").WebSocket;
    await attachTerminal("person-1", shell.id, ws);
    await tick();
    expect(Buffer.from(sent[0] as Buffer).toString()).toBe("before\r\n");
    expect(JSON.parse(sent[1] as string)).toEqual({ type: "replayed" });
    handlers.message(Buffer.from("ls\r"), true);
    handlers.message(JSON.stringify({ type: "resize", cols: 100, rows: 30 }), false);
    await tick();
    expect(ptys[0].written).toContain("ls\r");
    ptys[0].say("after");
    await tick();
    expect(Buffer.from(sent[2] as Buffer).toString()).toBe("after");
  });

  it("says a shell has gone where the pod no longer has it", async () => {
    const sent: string[] = [];
    const ws = { send: (d: string) => sent.push(d), close: vi.fn(), on: () => {} } as unknown as import("ws").WebSocket;
    await attachTerminal("person-1", "no-such-shell", ws);
    await tick();
    expect(JSON.parse(sent[0])).toEqual({ type: "gone" });
  });

  it("closes a shell in the pod", async () => {
    const shell = await openTerminal("person-1", { kind: "home" }, { label: "home" });
    expect(await closeTerminal("person-1", shell.id)).toBe(true);
    expect(ctx.host.list()).toHaveLength(0);
  });

  describe("a product's repos", () => {
    it("are checked out from main as a bundle, with no remote to push to", async () => {
      remoteWithMain();
      const shell = await openTerminal("person-1", { kind: "product", slug: "fx", repos: ["app"], repo: "app" }, { label: "app" });
      const checkout = path.join(home, "fx", "app");
      expect(shell.cwd).toBe(checkout);
      expect(git(checkout, "log", "--format=%s")).toBe("first");
      expect(git(checkout, "remote")).toBe("");
    });

    it("bring a clean checkout up to main as the next tab opens", async () => {
      const work = remoteWithMain();
      await openTerminal("person-1", { kind: "product", slug: "fx", repos: ["app"], repo: null }, { label: "workspace" });
      git(work, "commit", "-q", "--allow-empty", "-m", "second");
      pushMain(work);
      const shell = await openTerminal("person-1", { kind: "product", slug: "fx", repos: ["app"], repo: null }, { label: "workspace" });
      expect(shell.cwd).toBe(path.join(home, "fx"));
      expect(git(path.join(home, "fx", "app"), "log", "-1", "--format=%s")).toBe("second");
      expect(shell.note).toBeNull();
    });

    /* AFK-1121's call: a refresh never overwrites your work, and the tab says it was left. */
    it("leave a checkout with local changes alone, and say so on the tab", async () => {
      const work = remoteWithMain();
      await openTerminal("person-1", { kind: "product", slug: "fx", repos: ["app"], repo: "app" }, { label: "app" });
      execFileSync("sh", ["-c", "echo mine > notes.txt"], { cwd: path.join(home, "fx", "app") });
      git(work, "commit", "-q", "--allow-empty", "-m", "second");
      pushMain(work);
      const shell = await openTerminal("person-1", { kind: "product", slug: "fx", repos: ["app"], repo: "app" }, { label: "app" });
      expect(git(path.join(home, "fx", "app"), "log", "-1", "--format=%s")).toBe("first");
      expect(shell.note).toBe("\napp wasn't brought up to main: it has local changes.");
    });

    it("take main by the name the bare repo's HEAD gives it, master included, and bring it up as the next tab opens (AFK-4232)", async () => {
      const work = remoteWithMain("master");
      const first = await openTerminal("person-1", { kind: "product", slug: "fx", repos: ["app"], repo: "app" }, { label: "app" });
      const checkout = path.join(home, "fx", "app");
      expect(first.note).toBeNull();
      expect(git(checkout, "rev-parse", "--abbrev-ref", "HEAD")).toBe("master");
      expect(git(checkout, "log", "--format=%s")).toBe("first");
      git(work, "commit", "-q", "--allow-empty", "-m", "second");
      pushMain(work, "master");
      const again = await openTerminal("person-1", { kind: "product", slug: "fx", repos: ["app"], repo: "app" }, { label: "app" });
      expect(again.note).toBeNull();
      expect(git(checkout, "log", "-1", "--format=%s")).toBe("second");
    });

    it("still open in a pod whose agent takes only main, saying there's no main for a master repo (AFK-4232)", async () => {
      remoteWithMain("master");
      olderAgent();
      const shell = await openTerminal("person-1", { kind: "product", slug: "fx", repos: ["app"], repo: null }, { label: "workspace" });
      expect(shell.note).toBe("\napp isn't in this terminal: there's no main on afk's remote yet.");
      expect(existsSync(path.join(home, "fx", "app"))).toBe(false);
    });

    it("still check out main in a pod whose agent takes only main", async () => {
      remoteWithMain();
      olderAgent();
      const shell = await openTerminal("person-1", { kind: "product", slug: "fx", repos: ["app"], repo: "app" }, { label: "app" });
      expect(shell.note).toBeNull();
      expect(git(path.join(home, "fx", "app"), "log", "--format=%s")).toBe("first");
    });
  });

  describe("a checkout too large for the pod (AFK-7572)", () => {
    /** A second repo of product `fx`, `big`, whose main carries `bytes` of noise. */
    function bigRemote(bytes: number): void {
      const work = path.join(bareRoot.dir, "big-work");
      execFileSync("git", ["init", "-q", "-b", "main", work], { cwd: os.tmpdir() });
      execFileSync("sh", ["-c", `head -c ${bytes} /dev/urandom > noise.bin`], { cwd: work });
      git(work, "add", "noise.bin");
      git(work, "commit", "-q", "-m", "noise");
      execFileSync("git", ["clone", "-q", "--bare", work, path.join(bareRoot.dir, "fx", "big.git")], { cwd: os.tmpdir() });
    }

    it("leaves out a repo whose bundle won't fit the pod's room, sends none of it, and still opens, saying which and why", async () => {
      remoteWithMain();
      bigRemote(256 * 1024);
      ctx.room = () => ({ tmp: 64 * 1024, home: 10 * 1024 * 1024 });
      const sent = recordCheckouts();
      const shell = await openTerminal("person-1", { kind: "product", slug: "fx", repos: ["app", "big"], repo: null }, { label: "workspace", note: "fx" });
      // The tab keeps the product's name; the line under the tabs says the rest whole (AFK-8835).
      expect(shell.note).toBe("fx\nbig isn't in this terminal: main's bundle comes to 0.3 MB, and your terminal has room for 0.1 MB.");
      expect(sent.map((s) => s.message.dir)).toEqual(["fx/app"]);
      expect(git(path.join(home, "fx", "app"), "log", "--format=%s")).toBe("first");
      expect(existsSync(path.join(home, "fx", "big"))).toBe(false);
    });

    it("checks a bundle against the smaller of /tmp and home where an agent before AFK-10829 says both", async () => {
      bigRemote(256 * 1024);
      ctx.room = () => ({ tmp: 10 * 1024 * 1024, home: 64 * 1024 });
      const shell = await openTerminal("person-1", { kind: "product", slug: "fx", repos: ["big"], repo: "big" }, { label: "big" });
      expect(shell.note).toBe("\nbig isn't in this terminal: main's bundle comes to 0.3 MB, and your terminal has room for 0.1 MB.");
    });

    /** One request straight to the agent, with any bundle's bytes after it, and its answer. */
    async function ask(message: Record<string, unknown>, bundle?: Buffer): Promise<Record<string, unknown>> {
      const exec = fakeExec();
      const reader = new FrameReader();
      const answer = new Promise<Record<string, unknown>>((resolve) =>
        exec.onData((chunk) => {
          for (const f of reader.push(chunk)) if (f.kind === "json") resolve(f.message);
        }),
      );
      exec.write(jsonFrame(message));
      if (bundle) {
        exec.write(dataFrame(bundle));
        exec.write(jsonFrame({ type: "end" }));
      }
      return await answer;
    }

    it("streams the bundle into git in home, so the agent says home's room alone, not /tmp's (AFK-10829)", async () => {
      const answer = await ask({ op: "head", dir: "fx/app" });
      expect(Object.keys(answer.room as object)).toEqual(["home"]);
      // A bundle past what a 256 KiB /tmp could hold lands whole in a checkout.
      bigRemote(512 * 1024);
      const shell = await openTerminal("person-1", { kind: "product", slug: "fx", repos: ["big"], repo: "big" }, { label: "big" });
      expect(shell.note).toBeNull();
      expect(git(path.join(home, "fx", "big"), "log", "--format=%s")).toBe("noise");
      expect(git(path.join(home, "fx", "big"), "remote")).toBe("");
    });

    it("says what the agent found where git can't take a bundle, and the agent stays up for the next open", async () => {
      remoteWithMain();
      writeFileSync(path.join(home, "fx"), "");
      const shell = await openTerminal("person-1", { kind: "product", slug: "fx", repos: ["app"], repo: null }, { label: "workspace" });
      expect(shell.note).toMatch(/^\napp isn't in this terminal: git couldn't take it: .*(ENOTDIR|EEXIST)/);
      rmSync(path.join(home, "fx"));
      const again = await openTerminal("person-1", { kind: "product", slug: "fx", repos: ["app"], repo: "app" }, { label: "app" });
      expect(again.note).toBeNull();
      expect(git(path.join(home, "fx", "app"), "log", "--format=%s")).toBe("first");
    });

    it("says what git lacked where a bundle fails partway, and removes a first checkout half-made", async () => {
      const work = remoteWithMain();
      git(work, "commit", "-q", "--allow-empty", "-m", "second");
      // Only what's new since a commit this checkout never had.
      const bundle = path.join(bareRoot.dir, "thin.bundle");
      git(work, "bundle", "create", "-q", bundle, "main", "^main~1");
      const answer = await ask({ op: "checkout", dir: "fx/app", branch: "main", shallow: [] }, readFileSync(bundle));
      // git lists the commit it lacks last, under "Repository lacks these prerequisite commits:".
      expect(answer.error).toBe(`git couldn't take it: error: ${git(work, "rev-parse", "main~1")}`);
      expect(existsSync(path.join(home, "fx", "app"))).toBe(false);
    });

    it("streams a bundle in frames of at most 1 MiB, each only once the last has gone", async () => {
      bigRemote(5 * 1024 * 1024);
      let inFlight = 0;
      let most = 0;
      let frames = 0;
      setExecForTests(async () => {
        const exec = fakeExec();
        return {
          ...exec,
          write: (d, done) => {
            if (d[0] === 0x44) {
              frames++;
              expect(d.length).toBeLessThanOrEqual(5 + (1 << 20));
            }
            most = Math.max(most, ++inFlight);
            exec.write(d, (e) => {
              inFlight--;
              done?.(e);
            });
          },
        };
      });
      const shell = await openTerminal("person-1", { kind: "product", slug: "fx", repos: ["big"], repo: "big" }, { label: "big" });
      expect(shell.note).toBeNull();
      expect(frames).toBeGreaterThanOrEqual(5);
      expect(most).toBeLessThanOrEqual(2);
      expect(git(path.join(home, "fx", "big"), "log", "--format=%s")).toBe("noise");
    });
  });

  describe("a first checkout's history (AFK-8513)", () => {
    /** Commit 64 KiB of fresh noise over `noise.bin`, so each version a bundle carries reads in its size. */
    function commitNoise(work: string, message: string): string {
      execFileSync("sh", ["-c", "head -c 65536 /dev/urandom > noise.bin"], { cwd: work });
      git(work, "add", "noise.bin");
      git(work, "commit", "-q", "-m", message);
      return git(work, "rev-parse", "HEAD");
    }

    /** Product `fx`'s repo `deploy` on afk's remote, pinning `app` at `pin` in `app.commit` at its root. */
    function deployPinning(pin: string): void {
      const work = path.join(bareRoot.dir, "deploy-work");
      if (!existsSync(work)) {
        execFileSync("git", ["init", "-q", "-b", "main", work], { cwd: os.tmpdir() });
        git(work, "commit", "-q", "--allow-empty", "-m", "deploy");
        execFileSync("git", ["clone", "-q", "--bare", work, path.join(bareRoot.dir, "fx", "deploy.git")], { cwd: os.tmpdir() });
      }
      execFileSync("sh", ["-c", `echo ${pin} > app.commit`], { cwd: work });
      git(work, "add", "app.commit");
      git(work, "commit", "-q", "-m", `pin app at ${pin}`);
      git(work, "push", "-q", path.join(bareRoot.dir, "fx", "deploy.git"), "main");
    }

    /** What afk-deploy's afk.sh does with AFK_SOURCE_REMOTE set to the shell's checkout: clone it, fetch main and check the pin out. */
    function afkSh(source: string, pin: string): string {
      const dir = mkdtempSync(path.join(os.tmpdir(), "afk-deploy-afk-"));
      try {
        execFileSync("git", ["clone", "-q", "--no-checkout", source, path.join(dir, "afk")], { cwd: os.tmpdir() });
        git(path.join(dir, "afk"), "remote", "set-url", "origin", source);
        git(path.join(dir, "afk"), "fetch", "-q", "origin", "main");
        git(path.join(dir, "afk"), "merge-base", "--is-ancestor", pin, "origin/main");
        git(path.join(dir, "afk"), "checkout", "-q", "--detach", pin);
        return git(path.join(dir, "afk"), "rev-parse", "HEAD");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    const app: CloudWhere = { kind: "product", slug: "fx", repos: ["app"], repo: "app", pinning: ["app", "deploy"] };

    it("carries main's last commit alone where nothing pins the repo, and a refresh only what's new", async () => {
      const work = remoteWithMain();
      commitNoise(work, "second");
      commitNoise(work, "third");
      pushMain(work);
      const sent = recordCheckouts();
      const shell = await openTerminal("person-1", app, { label: "app" });
      const checkout = path.join(home, "fx", "app");
      expect(shell.note).toBeNull();
      expect(git(checkout, "log", "--format=%s")).toBe("third");
      expect(git(checkout, "remote")).toBe("");
      expect(existsSync(path.join(checkout, "noise.bin"))).toBe(true);
      expect(sent[0].message.shallow).toEqual([git(work, "rev-parse", "HEAD")]);
      // Noise doesn't compress, so one version of it is all the bundle carries.
      expect(sent[0].bytes).toBeLessThan(65536 + 4096);
      commitNoise(work, "fourth");
      pushMain(work);
      const again = await openTerminal("person-1", app, { label: "app" });
      expect(again.note).toBeNull();
      expect(git(checkout, "log", "--format=%s")).toBe("fourth\nthird");
      expect(sent[1].message.shallow).toBeUndefined();
      expect(sent[1].bytes).toBeLessThan(65536 + 4096);
      expect(git(checkout, "status", "--porcelain")).toBe("");
    });

    it("reaches back to the commit another of the product's repos pins, so afk-deploy's afk.sh checks the pin out", async () => {
      const work = remoteWithMain();
      commitNoise(work, "second");
      const pin = commitNoise(work, "third");
      commitNoise(work, "fourth");
      pushMain(work);
      deployPinning(pin);
      await openTerminal("person-1", app, { label: "app" });
      const checkout = path.join(home, "fx", "app");
      expect(git(checkout, "log", "--format=%s")).toBe("fourth\nthird");
      expect(afkSh(checkout, pin)).toBe(pin);
    });

    describe("the hub's kept cut (AFK-10830)", () => {
      /** The open's line the hub logged last. */
      function lastOpen(info: { mock: { calls: unknown[][] } }): string {
        return String(info.mock.calls.map((c) => String(c[1])).findLast((m) => m.startsWith("open ")));
      }

      /** Another person's first checkout, as a fresh pod with no checkout of the repo yet. */
      async function freshPodOpens(): Promise<string> {
        rmSync(path.join(home, "fx", "app"), { recursive: true, force: true });
        await openTerminal("person-1", app, { label: "app" });
        return git(path.join(home, "fx", "app"), "log", "--format=%s");
      }

      it("sends the next first checkout the cut the last one made, the same history", async () => {
        const work = remoteWithMain();
        commitNoise(work, "second");
        const pin = commitNoise(work, "third");
        commitNoise(work, "fourth");
        pushMain(work);
        deployPinning(pin);
        const info = vi.spyOn(log, "info");
        expect(await freshPodOpens()).toBe("fourth\nthird");
        expect(lastOpen(info)).toContain(" (first checkout, cut made), shell ");
        const sent = recordCheckouts();
        expect(await freshPodOpens()).toBe("fourth\nthird");
        expect(lastOpen(info)).toContain(" (first checkout, cut kept), shell ");
        expect(sent[0].message.shallow).toEqual([pin]);
        expect(afkSh(path.join(home, "fx", "app"), pin)).toBe(pin);
      });

      it("makes the cut ahead of the open once main or a pin moves, and the older cut goes", async () => {
        const work = remoteWithMain();
        const pin = commitNoise(work, "second");
        commitNoise(work, "third");
        pushMain(work);
        deployPinning(pin);
        await freshPodOpens();
        commitNoise(work, "fourth");
        pushMain(work);
        const info = vi.spyOn(log, "info");
        await freshenCuts();
        const tip = git(work, "rev-parse", "HEAD");
        expect(String(info.mock.calls.at(-1)?.[1])).toMatch(new RegExp(`^cut fx/app at ${tip.slice(0, 7)}, 3 deep, made ahead in \\d+\\.\\d s$`));
        expect(readdirSync(path.join(CUTS_ROOT, "fx", "app")).sort()).toEqual([`main-${tip}-3`, "wanted.json"]);
        expect(await freshPodOpens()).toBe("fourth\nthird\nsecond");
        expect(lastOpen(info)).toContain(" (first checkout, cut kept), shell ");
        deployPinning(tip);
        await freshenCuts();
        expect(readdirSync(path.join(CUTS_ROOT, "fx", "app")).sort()).toEqual([`main-${tip}-1`, "wanted.json"]);
        expect(await freshPodOpens()).toBe("fourth");
      });

      it("tries a repo whose cut failed again only once its gap has passed", async () => {
        const work = remoteWithMain();
        commitNoise(work, "second");
        pushMain(work);
        await freshPodOpens();
        commitNoise(work, "third");
        pushMain(work);
        // Main moved, and the cut's git always fails, whoever runs the suite: every try at its next cut fails.
        cutDeps.git = "false";
        onTestFinished(() => {
          cutDeps.git = "git";
        });
        const warn = vi.spyOn(log, "warn");
        const failed = () => warn.mock.calls.filter((c) => String(c[1]).startsWith("the cut of fx/app wasn't made ahead")).length;
        const t = Date.now();
        await freshenCuts(t);
        expect(failed()).toBe(1);
        await freshenCuts(t + 30_000);
        expect(failed()).toBe(1);
        await freshenCuts(t + 60_000);
        expect(failed()).toBe(2);
        await freshenCuts(t + 60_000 + 90_000);
        expect(failed()).toBe(2);
        await freshenCuts(t + 60_000 + 120_000);
        expect(failed()).toBe(3);
      });

      it("makes nothing ahead for a repo no checkout wanted a cut of", async () => {
        const work = remoteWithMain();
        commitNoise(work, "second");
        pushMain(work);
        await freshenCuts();
        expect(existsSync(path.join(CUTS_ROOT, "fx"))).toBe(false);
      });
    });

    it("deepens a shallow checkout to a pin moved back behind where its history stops", async () => {
      const work = remoteWithMain();
      const older = commitNoise(work, "second");
      const pin = commitNoise(work, "third");
      pushMain(work);
      deployPinning(pin);
      await openTerminal("person-1", app, { label: "app" });
      const checkout = path.join(home, "fx", "app");
      expect(git(checkout, "log", "--format=%s")).toBe("third");
      deployPinning(older);
      commitNoise(work, "fourth");
      pushMain(work);
      const again = await openTerminal("person-1", app, { label: "app" });
      expect(again.note).toBeNull();
      expect(git(checkout, "log", "--format=%s")).toBe("fourth\nthird\nsecond");
      expect(readFileSync(path.join(checkout, ".git", "shallow"), "utf8")).toBe(`${older}\n`);
      expect(afkSh(checkout, older)).toBe(older);
    });

    describe("a repo that holds its push (AFK-9150)", () => {
      /** The git of record, holding main as it stood at `work`'s HEAD: what a person last pushed. */
      function recordAt(work: string): string {
        const record = path.join(bareRoot.dir, "record.git");
        execFileSync("git", ["clone", "-q", "--bare", work, record], { cwd: os.tmpdir() });
        return record;
      }
      const pushTo = (checkout: string, record: string) => git(checkout, "push", "-q", record, "HEAD:refs/heads/main");

      it("reaches back to what the git of record holds, so a push from the shell sends only what it lacks", async () => {
        const work = remoteWithMain();
        const pushed = commitNoise(work, "second");
        const record = recordAt(work);
        commitNoise(work, "third");
        commitNoise(work, "fourth");
        pushMain(work);
        const asked: string[] = [];
        const held: CloudWhere = { ...app, record: async (repo) => (asked.push(repo), pushed) };
        await openTerminal("person-1", held, { label: "app" });
        const checkout = path.join(home, "fx", "app");
        expect(asked).toEqual(["app"]);
        expect(git(checkout, "log", "--format=%s")).toBe("fourth\nthird\nsecond");
        pushTo(checkout, record);
        expect(git(record, "rev-parse", "main")).toBe(git(work, "rev-parse", "HEAD"));
      });

      it("can't push from main's last commit alone, which lacks the record's head: why it reaches back", async () => {
        const work = remoteWithMain();
        commitNoise(work, "second");
        const record = recordAt(work);
        commitNoise(work, "third");
        commitNoise(work, "fourth");
        pushMain(work);
        await openTerminal("person-1", app, { label: "app" });
        const checkout = path.join(home, "fx", "app");
        expect(git(checkout, "log", "--format=%s")).toBe("fourth");
        // The checkout lacks the record's head, so git reads GitHub as having moved on, as AFK-9150's report saw.
        expect(() => pushTo(checkout, record)).toThrow(/\(fetch first\)/);
      });

      it("deepens a checkout received before the record was read back to it", async () => {
        const work = remoteWithMain();
        const pushed = commitNoise(work, "second");
        const record = recordAt(work);
        commitNoise(work, "third");
        pushMain(work);
        await openTerminal("person-1", app, { label: "app" });
        const checkout = path.join(home, "fx", "app");
        expect(git(checkout, "log", "--format=%s")).toBe("third");
        commitNoise(work, "fourth");
        pushMain(work);
        await openTerminal("person-1", { ...app, record: async () => pushed }, { label: "app" });
        expect(git(checkout, "log", "--format=%s")).toBe("fourth\nthird\nsecond");
        pushTo(checkout, record);
      });

      it("cuts as the pins make it where the record doesn't answer within the read's deadline", async () => {
        const work = remoteWithMain();
        commitNoise(work, "second");
        pushMain(work);
        const was = RECORD_READ.ms;
        RECORD_READ.ms = 30;
        onTestFinished(() => void (RECORD_READ.ms = was));
        const began = Date.now();
        const shell = await openTerminal("person-1", { ...app, record: () => new Promise(() => {}) }, { label: "app" });
        expect(Date.now() - began).toBeLessThan(5000);
        expect(shell.note).toBeNull();
        expect(git(path.join(home, "fx", "app"), "log", "--format=%s")).toBe("second");
      });

      it("takes main's last commit alone where the record holds a commit main lacks, or can't be read", async () => {
        const work = remoteWithMain();
        commitNoise(work, "second");
        pushMain(work);
        await openTerminal("person-1", { ...app, record: async () => "0123456789abcdef0123456789abcdef01234567" }, { label: "app" });
        const checkout = path.join(home, "fx", "app");
        expect(git(checkout, "log", "--format=%s")).toBe("second");
        commitNoise(work, "third");
        pushMain(work);
        const again = await openTerminal("person-1", { ...app, record: async () => Promise.reject(new Error("GitHub said no")) }, { label: "app" });
        expect(again.note).toBeNull();
        expect(git(checkout, "log", "--format=%s")).toBe("third\nsecond");
      });
    });

    it("still carries the whole of main to a pod whose agent takes no shallow history", async () => {
      const work = remoteWithMain();
      commitNoise(work, "second");
      pushMain(work);
      const sent = recordCheckouts(() => olderExec(["shallow"], ["shallow"]));
      await openTerminal("person-1", app, { label: "app" });
      const checkout = path.join(home, "fx", "app");
      expect(git(checkout, "log", "--format=%s")).toBe("second\nfirst");
      expect(existsSync(path.join(checkout, ".git", "shallow"))).toBe(false);
      expect(sent[0].message.shallow).toBeUndefined();
    });
  });

  describe("a shallow checkout's refresh (AFK-9087)", () => {
    const app: CloudWhere = { kind: "product", slug: "fx", repos: ["app"], repo: "app", pinning: ["app"] };

    /**
     * Main holding `f.txt` at an old version, then at a stop with nothing in
     * common with it, and a terminal's shallow checkout of that stop.
     * Returns the working clone and the old commit.
     */
    async function shallowAtStop(): Promise<{ work: string; old: string }> {
      const work = remoteWithMain();
      execFileSync("sh", ["-c", "seq 1 20000 > f.txt"], { cwd: work });
      git(work, "add", "f.txt");
      git(work, "commit", "-q", "-m", "old");
      const old = git(work, "rev-parse", "HEAD");
      execFileSync("sh", ["-c", "head -c 30000 /dev/urandom | base64 > f.txt"], { cwd: work });
      git(work, "commit", "-q", "-am", "stop");
      pushMain(work);
      await openTerminal("person-1", app, { label: "app" });
      return { work, old };
    }

    /** The open's line in the hub's log. */
    function openLine(info: { mock: { calls: unknown[][] } }): string {
      return String(info.mock.calls.map((c) => String(c[1])).findLast((m) => m.startsWith("open ")));
    }

    it("sends only what's new from a bare repacked with a bitmap, though git would take an older object as a delta's base", async () => {
      const { work, old } = await shallowAtStop();
      const checkout = path.join(home, "fx", "app");
      expect(readFileSync(path.join(checkout, ".git", "shallow"), "utf8")).toBe(`${git(work, "rev-parse", "HEAD")}\n`);
      // Back to the old version, less ten lines: the bitmapped pack stores it as a delta of the old one.
      execFileSync("sh", ["-c", "seq 1 19990 > f.txt"], { cwd: work });
      git(work, "commit", "-q", "-am", "new");
      pushMain(work);
      const bare = path.join(bareRoot.dir, "fx", "app.git");
      git(bare, "repack", "-adbq");
      const fresh = git(bare, "rev-parse", "main:f.txt");
      expect(execFileSync("git", ["-C", bare, "cat-file", "--batch-check=%(deltabase)"], { cwd: os.tmpdir(), input: `${fresh}\n`, encoding: "utf8" }).trim()).toBe(git(bare, "rev-parse", `${old}:f.txt`));
      const sent = recordCheckouts();
      const info = vi.spyOn(log, "info");
      const again = await openTerminal("person-1", app, { label: "app" });
      expect(again.note).toBeNull();
      expect(git(checkout, "log", "--format=%s")).toBe("new\nstop");
      expect(sent[0].message.shallow).toBeUndefined();
      expect(openLine(info)).toMatch(/: pod [\d.]+ s, app [\d.]+ s \(only what's new\), shell /);
    });

    it("sends the whole shallow bundle, reaching back to the checkout's head, where a merge brings a side forking before the stop", async () => {
      const { work, old } = await shallowAtStop();
      const checkout = path.join(home, "fx", "app");
      git(work, "checkout", "-q", "-b", "side", old);
      execFileSync("sh", ["-c", "echo side > side.txt"], { cwd: work });
      git(work, "add", "side.txt");
      git(work, "commit", "-q", "-m", "side");
      git(work, "checkout", "-q", "main");
      git(work, "merge", "-q", "--no-ff", "-m", "merge side", "side");
      pushMain(work);
      const sent = recordCheckouts();
      const info = vi.spyOn(log, "info");
      const again = await openTerminal("person-1", app, { label: "app" });
      expect(again.note).toBeNull();
      expect(git(checkout, "rev-parse", "HEAD")).toBe(git(work, "rev-parse", "main"));
      expect(git(checkout, "status", "--porcelain")).toBe("");
      expect(sent[0].message.shallow).toBeDefined();
      expect(openLine(info)).toContain("app ");
      expect(openLine(info)).toContain(" (whole shallow bundle, cut made), shell ");
    });

    it("names git's fatal line where a bundle made with the bitmap leaves the checkout a delta's base short", async () => {
      const { work } = await shallowAtStop();
      const stop = git(work, "rev-parse", "HEAD");
      execFileSync("sh", ["-c", "seq 1 19990 > f.txt"], { cwd: work });
      git(work, "commit", "-q", "-am", "new");
      pushMain(work);
      const bare = path.join(bareRoot.dir, "fx", "app.git");
      git(bare, "repack", "-adbq");
      // As the server made it before AFK-9087.
      const bundle = path.join(bareRoot.dir, "old.bundle");
      git(bare, "bundle", "create", "-q", bundle, "main", `^${stop}`);
      const exec = fakeExec();
      const reader = new FrameReader();
      const reply = new Promise<Record<string, unknown>>((resolve) =>
        exec.onData((chunk) => {
          for (const f of reader.push(Buffer.from(chunk))) if (f.kind === "json") resolve(f.message);
        }),
      );
      exec.write(jsonFrame({ op: "checkout", dir: "fx/app", branch: "main" }));
      exec.write(dataFrame(readFileSync(bundle)));
      exec.write(jsonFrame({ type: "end" }));
      expect((await reply).error).toMatch(/^git couldn't take it: fatal: pack has 1 unresolved delta/);
      exec.close();
    });
  });

  describe("one start per person (AFK-4624)", () => {
    it("makes one pod for two opens at once, shares the checkout of a repo in flight, and opens and places each shell", async () => {
      const kube = kubeMakingPod();
      setKubeForTests(kube);
      remoteWithMain();
      const steps: OpenStep[][] = [[], []];
      const where: CloudWhere = { kind: "product", slug: "fx", repos: ["app"], repo: "app" };
      const [a, b] = await Promise.all([
        openTerminal("person-1", where, { label: "app", place: "echo one", requestId: "req-a" }, (s) => steps[0].push(s)),
        openTerminal("person-1", where, { label: "app", place: "echo two", requestId: "req-b" }, (s) => steps[1].push(s)),
      ]);
      expect(kube.made).toBe(1);
      expect(a.id).not.toBe(b.id);
      expect(ctx.host.list().map((s) => s.requestId).sort()).toEqual(["req-a", "req-b"]);
      expect(git(path.join(home, "fx", "app"), "log", "--format=%s")).toBe("first");
      for (const s of steps) expect(s).toEqual([{ kind: "pod" }, { kind: "repo", repo: "app" }, { kind: "shell" }]);
    });

    it("still checks out its own repos where another open's differ", async () => {
      setKubeForTests(kubeMakingPod());
      remoteWithMain();
      execFileSync("git", ["clone", "-q", "--bare", path.join(bareRoot.dir, "work"), path.join(bareRoot.dir, "fx", "web.git")], { cwd: os.tmpdir() });
      await Promise.all([
        openTerminal("person-1", { kind: "product", slug: "fx", repos: ["app"], repo: "app" }, { label: "app" }),
        openTerminal("person-1", { kind: "product", slug: "fx", repos: ["web"], repo: "web" }, { label: "web" }),
      ]);
      expect(git(path.join(home, "fx", "app"), "log", "--format=%s")).toBe("first");
      expect(git(path.join(home, "fx", "web"), "log", "--format=%s")).toBe("first");
    });

    /* AFK-8997: past the shells' quota the open waits for room, saying so, and goes on once another person's pod ends. */
    it("lists an open past the quota as waiting for room, then setting up its pod, then its shell", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout"], shouldAdvanceTime: true });
      try {
        const kube = kubeMakingPod();
        let full = true;
        const make = kube.create.bind(kube);
        kube.create = async (p: string, body: unknown) => {
          if (full) throw new Error(`POST ${p}: the cluster's API answered 403 pods "x" is forbidden: exceeded quota: shells`);
          return make(p, body);
        };
        setKubeForTests(kube);
        const steps: OpenStep[] = [];
        const opened = openTerminal("person-1", { kind: "home" }, { label: "home" }, (s) => steps.push(s));
        await vi.waitFor(() => expect(steps).toEqual([{ kind: "pod" }, { kind: "room" }]));
        full = false;
        await vi.advanceTimersByTimeAsync(ROOM_RETRY_MS);
        await opened;
        expect(steps).toEqual([{ kind: "pod" }, { kind: "room" }, { kind: "pod" }, { kind: "shell" }]);
      } finally {
        vi.useRealTimers();
      }
    });

    /* AFK-9955: a wait for room goes on only while someone waits for the pod, so a person who left gets none. */
    describe("a wait for room nobody waits on any more", () => {
      const full = () => {
        const kube = kubeMakingPod();
        const room = { now: false };
        const make = kube.create.bind(kube);
        kube.create = async (p: string, body: unknown) => {
          if (!room.now) throw new Error(`POST ${p}: the cluster's API answered 403 pods "x" is forbidden: exceeded quota: shells`);
          return make(p, body);
        };
        setKubeForTests(kube);
        return { kube, room };
      };
      const waiting = async (id: string) => vi.waitFor(async () => expect((await ownTerminals("person-1")).opens.find((o) => o.id === id)?.step).toEqual({ kind: "room" }));

      it("ends a background open unread for three minutes, making no pod once room comes", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "Date"], shouldAdvanceTime: true });
        try {
          const { kube, room } = full();
          startTerminal("person-1", { kind: "home" }, { label: "home" }, "open-1");
          await waiting("open-1");
          await vi.advanceTimersByTimeAsync(UNWATCHED_MS + ROOM_RETRY_MS);
          room.now = true;
          await vi.advanceTimersByTimeAsync(ROOM_RETRY_MS);
          const open = (await ownTerminals("person-1")).opens[0];
          expect(open.failed).toBe(NOBODY_WAITS);
          expect(open.shellId).toBeNull();
          expect(kube.made).toBe(0);
        } finally {
          vi.useRealTimers();
        }
      });

      it("keeps a watched open waiting in the same words, and gives it its pod once room comes", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "Date"], shouldAdvanceTime: true });
        try {
          const { kube, room } = full();
          startTerminal("person-1", { kind: "home" }, { label: "home" }, "open-1");
          await waiting("open-1");
          // The drawer reads the list at least once a minute while it is open.
          for (let i = 0; i < 6; i++) {
            await vi.advanceTimersByTimeAsync(60_000);
            expect((await ownTerminals("person-1")).opens[0]).toMatchObject({ step: { kind: "room" }, failed: null });
          }
          room.now = true;
          await vi.advanceTimersByTimeAsync(ROOM_RETRY_MS);
          await vi.waitFor(async () => expect((await ownTerminals("person-1")).opens[0].shellId).not.toBeNull(), { timeout: 5000 });
          expect(kube.made).toBe(1);
        } finally {
          vi.useRealTimers();
        }
      });

      it("ends a waiting request's open once its request aborts, making no pod", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "Date"], shouldAdvanceTime: true });
        try {
          const { kube, room } = full();
          const asked = new AbortController();
          const steps: OpenStep[] = [];
          const opened = openTerminal("person-1", { kind: "home" }, { label: "home" }, (st) => steps.push(st), null, asked.signal).then(
            () => null,
            (e: Error) => e.message,
          );
          await vi.waitFor(() => expect(steps).toEqual([{ kind: "pod" }, { kind: "room" }]));
          // Held by its request alone: no read of the list for longer than UNWATCHED_MS still waits.
          await vi.advanceTimersByTimeAsync(UNWATCHED_MS + 2 * ROOM_RETRY_MS);
          expect(steps).toEqual([{ kind: "pod" }, { kind: "room" }]);
          asked.abort();
          room.now = true;
          await vi.advanceTimersByTimeAsync(ROOM_RETRY_MS);
          expect(await opened).toBe(NOBODY_WAITS);
          expect(kube.made).toBe(0);
        } finally {
          vi.useRealTimers();
        }
      });

      it("reads a list read through another copy of the module, as each route bundles its own (2.15)", async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "Date"], shouldAdvanceTime: true });
        try {
          const { kube, room } = full();
          vi.resetModules();
          const other = await import("./shells");
          startTerminal("person-1", { kind: "home" }, { label: "home" }, "open-1");
          await waiting("open-1");
          for (let i = 0; i < 4; i++) {
            await vi.advanceTimersByTimeAsync(60_000);
            await other.ownTerminals("person-1");
          }
          room.now = true;
          await vi.advanceTimersByTimeAsync(ROOM_RETRY_MS);
          await vi.waitFor(async () => expect((await ownTerminals("person-1")).opens[0].shellId).not.toBeNull(), { timeout: 5000 });
          expect(kube.made).toBe(1);
        } finally {
          vi.useRealTimers();
        }
      });
    });

    it("answers at once, and lists the open with its step, then its shell", async () => {
      setKubeForTests(kubeMakingPod());
      remoteWithMain();
      const open = startTerminal("person-1", { kind: "product", slug: "fx", repos: ["app"], repo: "app" }, { label: "app", requestId: "req-1" }, "req-1");
      expect(open).toMatchObject({ id: "req-1", step: { kind: "pod" }, failed: null, shellId: null });
      const during = (await ownTerminals("person-1")).opens;
      expect(during).toHaveLength(1);
      expect(during[0].step).toEqual({ kind: "pod" });
      await vi.waitFor(async () => expect((await ownTerminals("person-1")).opens[0].shellId).not.toBeNull(), { timeout: 5000 });
      const { opens, shells } = await ownTerminals("person-1");
      expect(shells.map((s) => s.id)).toContain(opens[0].shellId);
      expect(opens[0]).toMatchObject({ id: "req-1", startedAt: open.startedAt, failed: null });
      expect(nudged).toHaveBeenCalled();
    });

    /* Verification standard 2.33: the pod step stubbed never to end, the answer still comes at once. */
    it("answers at once while making the pod never ends", async () => {
      setKubeForTests({ get: () => new Promise(() => {}), create: () => new Promise(() => {}), remove: async () => {} } as unknown as Kube);
      const began = Date.now();
      const open = startTerminal("person-1", { kind: "home" }, { label: "home" }, "tab-hang");
      expect(Date.now() - began).toBeLessThan(1000);
      expect(open).toMatchObject({ id: "tab-hang", step: { kind: "pod" }, failed: null, shellId: null });
    });

    it("lists a failed open with its reason for ten minutes, or until the same id opens again", async () => {
      delete process.env.AFK_SHELL_IMAGE;
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        const first = startTerminal("person-1", { kind: "home" }, { label: "home" }, "tab-1");
        await vi.waitFor(async () => expect((await ownTerminals("person-1")).opens[0]?.failed).toBeTruthy());
        expect((await ownTerminals("person-1")).opens[0]).toMatchObject({ id: "tab-1", failed: "this hub has no image for terminals" });
        vi.setSystemTime(Date.now() + 1000);
        const again = startTerminal("person-1", { kind: "home" }, { label: "home" }, "tab-1");
        expect(again.startedAt).not.toBe(first.startedAt);
        const listed = (await ownTerminals("person-1")).opens;
        expect(listed).toHaveLength(1);
        expect(listed[0].startedAt).toBe(again.startedAt);
        await vi.waitFor(async () => expect((await ownTerminals("person-1")).opens[0]?.failed).toBeTruthy());
        vi.setSystemTime(Date.now() + 10 * 60 * 1000 + 1);
        expect((await ownTerminals("person-1")).opens).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("a warm-up (AFK-4625)", () => {
    /** Every request's op, as the agent was sent it, so a test can count the checkouts. */
    function countOps(): string[] {
      const ops: string[] = [];
      setExecForTests(async () => {
        const exec = fakeExec();
        const reader = new FrameReader();
        const write = exec.write;
        return {
          ...exec,
          write: (d, done) => {
            for (const f of reader.push(Buffer.from(d))) if (f.kind === "json" && typeof f.message.op === "string") ops.push(f.message.op);
            write(d, done);
          },
        };
      });
      return ops;
    }
    const where: CloudWhere = { kind: "product", slug: "fx", repos: ["app"], repo: "app" };
    const warmed = () => vi.waitFor(async () => expect((await ownTerminals("person-1")).cloud.state).toBe("ready"), { timeout: 5000 });

    it("makes the pod and brings the repo up to main, opening no shell and placing nothing", async () => {
      const kube = kubeMakingPod();
      setKubeForTests(kube);
      remoteWithMain();
      const ops = countOps();
      warmTerminal("person-1", where);
      expect((await ownTerminals("person-1")).cloud.state).toBe("starting");
      await warmed();
      expect(kube.made).toBe(1);
      expect(git(path.join(home, "fx", "app"), "log", "--format=%s")).toBe("first");
      expect(ops).not.toContain("open");
      expect(ctx.host.list()).toEqual([]);
      expect(ptys).toHaveLength(0);
    });

    it("is joined by a press: the open waits for its pod and shares its checkout, and says its own steps", async () => {
      const kube = kubeMakingPod();
      setKubeForTests(kube);
      remoteWithMain();
      const ops = countOps();
      warmTerminal("person-1", where);
      const steps: OpenStep[] = [];
      const shell = await openTerminal("person-1", where, { label: "app", place: "az login", requestId: "req-1" }, (s) => steps.push(s));
      expect(kube.made).toBe(1);
      expect(ops.filter((o) => o === "checkout")).toHaveLength(1);
      expect(steps).toEqual([{ kind: "pod" }, { kind: "repo", repo: "app" }, { kind: "shell" }]);
      expect(ctx.host.list().map((s) => s.id)).toEqual([shell.id]);
      expect(ctx.host.list()[0].requestId).toBe("req-1");
    });

    it("arriving during an open waits for that open's pod, and makes no second", async () => {
      const kube = kubeMakingPod();
      setKubeForTests(kube);
      remoteWithMain();
      const ops = countOps();
      const opening = openTerminal("person-1", where, { label: "app", requestId: "req-1" });
      warmTerminal("person-1", where);
      await opening;
      await warmed();
      expect(kube.made).toBe(1);
      expect(ops.filter((o) => o === "checkout")).toHaveLength(1);
      expect(ops.filter((o) => o === "open")).toHaveLength(1);
      expect(ctx.host.list()).toHaveLength(1);
    });

    it("leaves a press that follows nothing to make: the pod is up and main already in", async () => {
      const kube = kubeMakingPod();
      setKubeForTests(kube);
      remoteWithMain();
      warmTerminal("person-1", where);
      await warmed();
      const ops = countOps();
      await openTerminal("person-1", where, { label: "app", requestId: "req-1" });
      expect(kube.made).toBe(1);
      expect(ops).not.toContain("checkout");
    });

    it("fails quietly, and the shell pod stops reading starting", async () => {
      delete process.env.AFK_SHELL_IMAGE;
      warmTerminal("person-1", { kind: "home" });
      await vi.waitFor(async () => expect((await ownTerminals("person-1")).cloud.state).not.toBe("starting"));
      expect((await ownTerminals("person-1")).opens).toEqual([]);
    });
  });

  it("refuses a checkout outside the pod's home", async () => {
    const exec = fakeExec();
    const reader = new FrameReader();
    const reply = new Promise<Record<string, unknown>>((resolve) =>
      exec.onData((d) => {
        for (const f of reader.push(d)) if (f.kind === "json") resolve(f.message);
      }),
    );
    exec.write(jsonFrame({ op: "checkout", dir: "../escape" }));
    expect((await reply).error).toMatch(/isn't a place in home/);
  });

  it("nudges the browser as the agent's list changes", async () => {
    await openTerminal("person-1", { kind: "home" }, { label: "home" });
    await tick();
    nudged.mockClear();
    await openTerminal("person-1", { kind: "home" }, { label: "home" });
    await tick();
    expect(nudged).toHaveBeenCalled();
    expect(execs).toBeGreaterThan(0);
  });
});

/**
 * A pod whose agent answers nothing to the ops named, while the rest go to
 * the real agent: each exec's first frame says which. Counts the execs made
 * and closed.
 */
function agentSilentOn(...ops: string[]): { made: number; closed: number } {
  const seen = { made: 0, closed: 0 };
  setExecForTests(async () => {
    seen.made++;
    const real = fakeExec();
    const reader = new FrameReader();
    let silent = false;
    return {
      write: (d, done) => {
        for (const f of reader.push(d)) if (f.kind === "json" && ops.includes(String(f.message.op))) silent = true;
        if (!silent) real.write(d, done);
        else done?.();
      },
      onData: real.onData,
      onClose: real.onClose,
      close: () => {
        seen.closed++;
        real.close();
      },
    };
  });
  return seen;
}

/** The door's cut on a person's request, rule 2.33. */
const DOOR_CUT_MS = 15_000;

describe("inside the door's cut (AFK-5442)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** The ms of fake time `work` takes to settle, stepping 100 ms at a time; it must settle before the cut. */
  async function settles<T>(work: Promise<T>): Promise<{ ms: number; result: PromiseSettledResult<T> }> {
    let result: PromiseSettledResult<T> | null = null;
    void work.then((value) => (result = { status: "fulfilled", value }), (reason) => (result = { status: "rejected", reason }));
    const began = Date.now();
    while (!result && Date.now() - began < DOOR_CUT_MS) await vi.advanceTimersByTimeAsync(100);
    expect(result, "it was still waiting at the door's cut").not.toBeNull();
    return { ms: Date.now() - began, result: result! };
  }

  it("refuses a look at an unwatched pod in words once the agent never answers the list, and closes the exec", async () => {
    const seen = agentSilentOn("list");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { ms, result } = await settles(ownTerminals("person-1"));
    expect(ms).toBeLessThanOrEqual(LIST_WAIT_MS);
    expect(LIST_WAIT_MS).toBeLessThan(DOOR_CUT_MS);
    expect(result).toMatchObject({ status: "rejected", reason: new Error("no answer came from your terminals within 8 s") });
    expect(seen.closed).toBe(seen.made);
  });

  it("refuses in time where the exec itself never opens", async () => {
    setExecForTests(() => new Promise(() => {}));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { ms, result } = await settles(ownTerminals("person-1"));
    expect(ms).toBeLessThanOrEqual(LIST_WAIT_MS);
    expect(result.status).toBe("rejected");
  });

  it("refuses in time where the pod's state never comes back", async () => {
    setKubeForTests({ ...kubeWithReadyPod(), get: () => new Promise(() => {}) });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { ms, result } = await settles(ownTerminals("person-1"));
    expect(ms).toBeLessThanOrEqual(LIST_WAIT_MS);
    expect(result.status).toBe("rejected");
  });

  it("holds one exec into a silent pod for every look meanwhile, and counts each look from its own arrival", async () => {
    const seen = agentSilentOn("list");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const looks = [ownTerminals("person-1"), ownTerminals("person-1"), ownTerminals("person-1")];
    const { ms } = await settles(Promise.allSettled(looks));
    expect(ms).toBeLessThanOrEqual(LIST_WAIT_MS);
    expect(seen.made).toBe(1);
  });

  it("lists the pod as before once its agent answers again", async () => {
    agentSilentOn("list");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await settles(ownTerminals("person-1").catch(() => null));
    vi.useRealTimers();
    setExecForTests(async () => fakeExec());
    expect((await ownTerminals("person-1")).cloud.state).toBe("ready");
  });

  it("refuses a close in words once the agent never answers it", async () => {
    const seen = agentSilentOn("close");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { ms, result } = await settles(closeTerminal("person-1", "sh-1"));
    expect(ms).toBeLessThanOrEqual(LIST_WAIT_MS);
    expect(result).toMatchObject({ status: "rejected", reason: new Error("no answer came from your terminals within 8 s") });
    expect(seen.closed).toBe(seen.made);
  });

  it("fails a background open whose agent never answers the open, and the pod stops reading starting", async () => {
    agentSilentOn("open");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    startTerminal("person-1", { kind: "home" }, { label: "home" }, "tab-1");
    await vi.advanceTimersByTimeAsync(ASK_WAIT_MS);
    vi.useRealTimers();
    setExecForTests(async () => fakeExec());
    const { cloud, opens } = await ownTerminals("person-1");
    expect(cloud.state).toBe("ready");
    expect(opens).toEqual([expect.objectContaining({ id: "tab-1", failed: "no answer came from your terminals within 30 s", shellId: null })]);
  });
});
