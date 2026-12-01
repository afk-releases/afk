// AFK-6416. The reasons an open can fail with, as the drawer and the card
// show them after "Your terminal didn't start:", never say shell.
// AFK-6417. A new terminal's first placement waits for a browser's size.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { didntStart } from "@/components/TerminalDrawer";
import { createShellHost, MAX_SHELLS, ownsForeground, tpgidOf, type LiveShell, type PtyLike } from "./shell-host";
import { FrameReader } from "./shell-wire";

const reason = (e: unknown) => didntStart(e instanceof Error ? e.message : String(e));

describe("a failed open's reason says terminal (AFK-6416)", () => {
  it("refuses a terminal past the cap", async () => {
    const full = new Map(Array.from({ length: MAX_SHELLS }, (_, i) => [`s${i}`, {} as LiveShell]));
    const host = createShellHost({ spawn: async () => { throw new Error("never spawned"); }, changed: () => {} }, full);
    const line = await host.open({ cwd: "/home/fixture", label: "home" }).then(() => "opened", reason);
    expect(line).toBe(`Your terminal didn't start: ${MAX_SHELLS} terminals are already open — close one before opening another.`);
  });

  it.each([
    [Buffer.from("hello there")],
    [Buffer.concat([Buffer.from([0x4a, 0, 0, 0, 4]), Buffer.from("null")])],
  ])("a stream from the pod that can't be read", (bytes) => {
    let line = "";
    try {
      new FrameReader().push(bytes);
    } catch (e) {
      line = reason(e);
    }
    expect(line).toMatch(/^Your terminal didn't start: /);
    expect(line).not.toMatch(/shell/i);
  });
});

/** A pty that records what it was written and sized, and says what the test tells it to. */
class FakePty implements PtyLike {
  written: string[] = [];
  sizes: [number, number][] = [];
  private data: ((d: Buffer) => void)[] = [];
  onData(cb: (d: Buffer | string) => void) {
    this.data.push(cb);
  }
  onExit() {}
  write(d: string) {
    this.written.push(Buffer.from(d as unknown as Buffer).toString());
  }
  resize(cols: number, rows: number) {
    this.sizes.push([cols, rows]);
  }
  kill() {}
  say(text: string) {
    for (const cb of this.data) cb(Buffer.from(text));
  }
}

describe("a new terminal's first placement waits for a browser's size (AFK-6417)", () => {
  const PROMPT = "$ \u001b[?2004h";
  const PLACED = "\u001b[200~az login\u001b[201~";

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  async function opened() {
    const pty = new FakePty();
    const host = createShellHost({ spawn: async () => ({ pty }), changed: () => {} });
    const shell = await host.open({ cwd: "/home/fixture", label: "home", place: "az login" });
    return { pty, host, id: shell.id };
  }

  it("holds the text at a prompt no browser has sized, and lands it at the first resize (3)", async () => {
    const { pty, host, id } = await opened();
    pty.say(PROMPT);
    expect(pty.written).toEqual([]);
    expect(host.get(id)?.placing).toBe(true);
    host.resize(id, 140, 30);
    expect(pty.sizes).toEqual([[140, 30]]);
    expect(pty.written).toEqual([PLACED]);
    expect(host.get(id)?.placing).toBe(false);
  });

  it("lands at the prompt where a browser sized the pty first (3)", async () => {
    const { pty, host, id } = await opened();
    host.resize(id, 140, 30);
    expect(pty.written).toEqual([]);
    pty.say(PROMPT);
    expect(pty.written).toEqual([PLACED]);
  });

  it("lands at the settling cap where no browser sends a size (3)", async () => {
    const { pty, host, id } = await opened();
    pty.say(PROMPT);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(pty.written).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(pty.written).toEqual([PLACED]);
    expect(host.get(id)?.placing).toBe(false);
  });

  it("places once, however many sizes and prompts follow (3)", async () => {
    const { pty, host, id } = await opened();
    pty.say(PROMPT);
    host.resize(id, 140, 30);
    host.resize(id, 60, 20);
    pty.say(PROMPT);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(pty.written).toEqual([PLACED]);
  });

  it("takes no size it refuses as a browser's (3)", async () => {
    const { pty, host, id } = await opened();
    pty.say(PROMPT);
    host.resize(id, 0, 0);
    expect(pty.written).toEqual([]);
  });
});

// AFK-6420. A terminal is free only while the shell afk spawned owns the
// pty's foreground, has announced a prompt since its last command began, and
// has had nothing typed or placed since; a command card places into an open
// terminal only then.

const ON = "\u001b[?2004h";
const OFF = "\u001b[?2004l";

function fakeShell(opts: { pid?: number } = {}) {
  let data: (d: Buffer | string) => void = () => {};
  let exit: (e: { exitCode: number; signal?: number }) => void = () => {};
  const written: string[] = [];
  const pty = {
    pid: opts.pid ?? 4242,
    onData: (cb: typeof data) => (data = cb),
    onExit: (cb: typeof exit) => (exit = cb),
    write: (d: string | Buffer) => written.push(String(d)),
    resize: () => {},
    kill: () => {},
  };
  /** The process group in front of the pty: the shell's own pid, or a program it started. */
  let front = pty.pid;
  let changes = 0;
  const host = createShellHost({
    spawn: async () => ({ pty }),
    changed: () => changes++,
    foreground: (pid) => pid === front,
  });
  return {
    host,
    written,
    say: (text: string) => data(Buffer.from(text)),
    exit: () => exit({ exitCode: 0 }),
    inFront: (pid: number) => (front = pid),
    changes: () => changes,
  };
}

async function opened(opts: { pid?: number } = {}) {
  const t = fakeShell(opts);
  const shell = await t.host.open({ cwd: "/home/fixture", label: "fixture-repo", at: "p/fixture-repo" });
  const free = () => t.host.get(shell.id)!.free;
  return { ...t, id: shell.id, free };
}

const card = { text: "gh auth login", requestId: "req-1", placedBy: "FIX-1", note: "for FIX-1" };

describe("a terminal is free (AFK-6420)", () => {
  it("only once the shell has announced a prompt", async () => {
    const t = await opened();
    expect(t.free()).toBe(false);
    t.say(`welcome\r\n$ ${ON}`);
    expect(t.free()).toBe(true);
  });

  it("not while a command runs, and again at the prompt after it", async () => {
    const t = await opened();
    t.say(`$ ${ON}`);
    t.host.write(t.id, Buffer.from("sleep 5\r"));
    expect(t.free()).toBe(false);
    t.say(`\r\n${OFF}`);
    expect(t.free()).toBe(false);
    t.say(`$ ${ON}`);
    expect(t.free()).toBe(true);
  });

  it("not while the shell doesn't own the pty's foreground", async () => {
    const t = await opened();
    t.inFront(9999);
    t.say(`$ ${ON}`);
    expect(t.free()).toBe(false);
  });

  it("a program started after a placed command ran that announces bracketed paste keeps it busy", async () => {
    const t = await opened();
    t.say(`$ ${ON}`);
    expect(t.host.place(t.id, card)).toMatchObject({ placed: true });
    t.host.write(t.id, Buffer.from("\r"));
    t.say(`\r\n${OFF}`);
    // The command started a REPL: it leads the foreground, and reads with bracketed paste on.
    t.inFront(5151);
    t.say(`Python 3.13\r\n>>> ${ON}`);
    expect(t.free()).toBe(false);
    expect(t.host.place(t.id, { ...card, requestId: "req-2" })).toEqual({ placed: false, why: "busy" });
    // It exits, and the shell's own prompt comes back.
    t.say(`${OFF}`);
    t.inFront(4242);
    t.say(`$ ${ON}`);
    expect(t.free()).toBe(true);
  });

  it("a line typed and then erased keeps it busy", async () => {
    const t = await opened();
    t.say(`$ ${ON}`);
    t.host.write(t.id, Buffer.from("ls"));
    t.say("ls");
    t.host.write(t.id, Buffer.from("\u007f\u007f"));
    t.say("\b \b\b \b");
    expect(t.free()).toBe(false);
    // Ctrl-U redraws the line and announces no prompt.
    t.host.write(t.id, Buffer.from("\u0015"));
    t.say("\r$ ");
    expect(t.free()).toBe(false);
  });

  it("Ctrl-C at the shell's own prompt frees it", async () => {
    const t = await opened();
    t.say(`$ ${ON}`);
    t.host.write(t.id, Buffer.from("half a comm"));
    expect(t.free()).toBe(false);
    t.host.write(t.id, Buffer.from("\u0003"));
    t.say(`^C\r\n$ ${ON}`);
    expect(t.free()).toBe(true);
  });

  it("never, for a shell whose pid is unknown or that exited", async () => {
    const t = await opened({ pid: 0 });
    t.say(`$ ${ON}`);
    expect(t.free()).toBe(false);
    const u = await opened();
    u.say(`$ ${ON}`);
    u.exit();
    expect(u.free()).toBe(false);
  });

  it("tells the list when it turns free or busy, at most once per prompt", async () => {
    const t = await opened();
    const before = t.changes();
    t.say(`$ ${ON}`);
    t.say("output that redraws the prompt");
    t.say(`${ON}`);
    expect(t.changes() - before).toBe(1);
    t.host.write(t.id, Buffer.from("l"));
    t.host.write(t.id, Buffer.from("s"));
    expect(t.changes() - before).toBe(2);
  });
});

describe("placing into an open terminal (AFK-6420)", () => {
  it("places at the prompt as a paste, names the card on the tab, and leaves it busy", async () => {
    const t = await opened();
    t.say(`$ ${ON}`);
    const out = t.host.place(t.id, { ...card, cursor: 2 });
    expect(out).toMatchObject({ placed: true, shell: { note: "for FIX-1", placed: { by: "FIX-1" }, placedFor: ["req-1"], free: false } });
    expect(t.written).toEqual(["\u001b[200~gh auth login\u001b[201~\u001b[D\u001b[D"]);
  });

  it("refuses a busy terminal and writes nothing", async () => {
    const t = await opened();
    t.say(`$ ${ON}`);
    t.host.write(t.id, Buffer.from("x"));
    t.written.length = 0;
    expect(t.host.place(t.id, card)).toEqual({ placed: false, why: "busy" });
    expect(t.written).toEqual([]);
  });

  it("reads the foreground again as it places, never only what the prompt said", async () => {
    const t = await opened();
    t.say(`$ ${ON}`);
    expect(t.free()).toBe(true);
    t.inFront(7777);
    expect(t.host.place(t.id, card)).toEqual({ placed: false, why: "busy" });
    expect(t.written).toEqual([]);
  });

  it("places a card once from two browsers: the second hears it placed", async () => {
    const t = await opened();
    t.say(`$ ${ON}`);
    expect(t.host.place(t.id, card)).toMatchObject({ placed: true });
    expect(t.host.place(t.id, card)).toMatchObject({ placed: true, shell: { placedFor: ["req-1"] } });
    expect(t.written).toHaveLength(1);
  });

  it("places a card once even when the prompt is free again by the second browser", async () => {
    const t = await opened();
    t.say(`$ ${ON}`);
    t.host.place(t.id, card);
    t.host.write(t.id, Buffer.from("\r"));
    t.say(`${OFF}done\r\n$ ${ON}`);
    expect(t.free()).toBe(true);
    expect(t.host.place(t.id, card)).toMatchObject({ placed: true, shell: { placedFor: ["req-1"] } });
    expect(t.written.filter((w) => w.includes("gh auth login"))).toHaveLength(1);
  });

  it("Place it again waits for a free prompt rather than hearing it placed", async () => {
    const t = await opened();
    t.say(`$ ${ON}`);
    t.host.place(t.id, card);
    expect(t.host.place(t.id, { ...card, again: true })).toEqual({ placed: false, why: "busy" });
    t.host.write(t.id, Buffer.from("\r"));
    t.say(`${OFF}done\r\n$ ${ON}`);
    expect(t.host.place(t.id, { ...card, again: true })).toMatchObject({ placed: true });
    expect(t.written.filter((w) => w.includes("gh auth login"))).toHaveLength(2);
  });

  it("refuses a shell that isn't there, or a newline", async () => {
    const t = await opened();
    t.say(`$ ${ON}`);
    expect(t.host.place("no-such", card)).toEqual({ placed: false, why: "gone" });
    expect(() => t.host.place(t.id, { ...card, text: "echo hi\rrm -rf x" })).toThrow(/newline/);
  });

  it("keeps where the terminal opened, for a card to find it", async () => {
    const t = await opened();
    expect(t.host.get(t.id)).toMatchObject({ at: "p/fixture-repo", free: false, placedFor: [] });
  });
});

describe("the foreground in /proc (AFK-6420)", () => {
  it("reads tpgid after the command's name, whatever the name holds", () => {
    expect(tpgidOf("4242 (bash) S 1 4242 4242 34816 4242 4194560 1 2 3")).toBe(4242);
    expect(tpgidOf("4242 (we ird) name) S 1 4242 4242 34816 5151 4194560")).toBe(5151);
    expect(tpgidOf("garbage")).toBeNull();
  });

  it("this process owns no terminal's foreground under its own pid in a test", () => {
    expect(ownsForeground(-1)).toBe(false);
  });
});
