import { beforeEach, describe, expect, it, vi } from "vitest";

type Call = "readFile" | "stat" | "mkdir";
/** A read a test holds, as a new leader's cold volume would, or fails; and node:fs's sync calls, which a test can make throw. */
const cold = vi.hoisted(() => ({
  hold: null as null | { only: Call; entered: () => void; release: Promise<void>; stale?: string },
  fail: null as null | Call,
  noSync: false,
}));
vi.mock("node:fs/promises", async (actual) => {
  const real = await actual<typeof import("node:fs/promises")>();
  const held = async (call: Call) => {
    if (cold.fail === call) throw Object.assign(new Error(`${call} refused`), { code: "EACCES" });
    const hold = cold.hold;
    if (!hold || hold.only !== call) return;
    hold.entered();
    await hold.release;
  };
  const readFile = (async (...args: Parameters<typeof real.readFile>) => {
    // A stale hold answers what its file held when the read began, however long it is held.
    if (cold.hold?.stale && String(args[0]).includes(cold.hold.stale)) {
      const read = await real.readFile(...args);
      await held("readFile");
      return read;
    }
    if (!cold.hold?.stale) await held("readFile");
    return real.readFile(...args);
  }) as typeof real.readFile;
  const stat = (async (...args: Parameters<typeof real.stat>) => (await held("stat"), real.stat(...args))) as typeof real.stat;
  const mkdir = (async (...args: Parameters<typeof real.mkdir>) => (await held("mkdir"), real.mkdir(...args))) as typeof real.mkdir;
  return { ...real, default: { ...real, readFile, stat, mkdir }, readFile, stat, mkdir };
});
vi.mock("node:fs", async (actual) => {
  const real = await actual<typeof import("node:fs")>();
  const guarded = <F extends (...args: never[]) => unknown>(name: string, f: F) =>
    ((...args: Parameters<F>) => {
      if (cold.noSync) throw new Error(`${name} on the thread`);
      return f(...args);
    }) as unknown as F;
  const sync = {
    existsSync: guarded("existsSync", real.existsSync),
    mkdirSync: guarded("mkdirSync", real.mkdirSync),
    readFileSync: guarded("readFileSync", real.readFileSync),
    statSync: guarded("statSync", real.statSync),
    writeFileSync: guarded("writeFileSync", real.writeFileSync),
  };
  return { ...real, default: { ...real, ...sync }, ...sync };
});

const { createHmac } = await import("node:crypto");
const { appendFileSync, mkdtempSync, readFileSync, statSync, writeFileSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const path = await import("node:path");
const { FORGOTTEN_EVERY_MS, forgottenClock, machineTokens, refreshForgotten, stillJoined } = await import("./identity");
const { setScheduler, startClock } = await import("../clock");
const { log } = await import("../log");

/**
 * Holds the one call until `release` is called; `entered` settles when it
 * starts. `stale` names the file whose read it holds, answering what that
 * file held when its read began.
 */
function holdVolume(only: Call, stale?: string) {
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    cold.hold = { only, entered: () => resolve(), release: new Promise<void>((r) => (release = r)), ...(stale ? { stale } : {}) };
  });
  return { entered, release: () => ((cold.hold = null), release()) };
}

/** Runs `check` with every sync node:fs call the code makes throwing: what a token check after a load must never need. */
function onTheThread<T>(check: () => T): T {
  cold.noSync = true;
  try {
    return check();
  } finally {
    cold.noSync = false;
  }
}

const timerFires = (settled: () => boolean) => new Promise<boolean>((resolve) => setTimeout(() => resolve(!settled()), 0));

const words = { whose: "this hub's", join: "join token", makeWith: "Add a thing…" };

describe("a dial-in machine's tokens (AFK-1095)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-identity-"));

  it("signs the formats the agents already hold, with a key made on first use, readable only by afk", () => {
    const file = path.join(dir, "fresh", "a.key");
    const things = machineTokens("afkthing", file, "afkjoin", words);
    const token = things.token("t1");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    const key = Buffer.from(readFileSync(file, "utf8").trim(), "base64url");
    const sign = (what: string) => createHmac("sha256", key).update(what).digest("base64url");
    expect(token).toBe(`afkthing.t1.${sign("token:t1")}`);
    const join = things.mintJoin(1_000);
    expect(join.token).toBe(`afkjoin.${join.id}.${1_000 + 3_600_000}.${sign(`join:${join.id}:${1_000 + 3_600_000}`)}`);
  });

  it("reads back its own tokens and refuses another kind's, another key's and a tampered one", () => {
    const a = machineTokens("afka", path.join(dir, "a.key"), null, words);
    const b = machineTokens("afkb", path.join(dir, "b.key"), null, words);
    expect(a.idOf(a.token("m1"))).toBe("m1");
    expect(a.idOf(b.token("m1"))).toBeNull();
    expect(a.idOf(`afka.m1.${b.token("m1").split(".")[2]}`)).toBeNull();
    expect(a.idOf(a.token("m1").replace("m1", "m2"))).toBeNull();
  });

  it("reads a join token with or without a prefix, refusing an expired one or one signed elsewhere", () => {
    const plain = machineTokens("afka", path.join(dir, "a.key"), null, { ...words, join: "join code" });
    const code = plain.mintJoin(0);
    expect(code.token.split(".")).toHaveLength(3);
    expect(plain.readJoin(code.token, 1)).toEqual({ id: code.id });
    expect(plain.readJoin(code.token, 2 * 3_600_000)).toEqual({ refused: "that join code has expired: make a new one with Add a thing…" });

    const prefixed = machineTokens("afkb", path.join(dir, "b.key"), "afkjoin", words);
    const join = prefixed.mintJoin(0);
    expect(prefixed.readJoin(join.token, 1)).toEqual({ id: join.id });
    expect(prefixed.readJoin(join.token.replace(/^afkjoin\./, ""), 1)).toEqual({ refused: "that join token is not this hub's" });
    expect(prefixed.readJoin(`afkjoin.${code.token}`, 1)).toEqual({ refused: "that join token is not this hub's" });
  });

  it("refuses a forgotten machine's token from beside its key, for every holder of that key (AFK-2540)", async () => {
    const file = path.join(dir, "forgets", "a.key");
    const here = machineTokens("afka", file, null, words);
    const token = here.token("gone");
    await here.forget("gone");
    await here.forget("gone");
    expect(here.idOf(token)).toBeNull();
    expect(here.idOf(here.token("kept"))).toBe("kept");
    // Another process, or a server booted over a restored store, reads the same file.
    const there = machineTokens("afka", file, null, words);
    expect(there.idOf(token)).toBeNull();
    await there.forget("later");
    expect(here.idOf(here.token("later"))).toBeNull();
    const list = path.join(path.dirname(file), "afka.forgotten");
    expect(readFileSync(list, "utf8")).toBe("gone\nlater\n");
    expect(statSync(list).mode & 0o777).toBe(0o600);
    // Another kind keeps its own list.
    expect(machineTokens("afkb", file, null, words).idOf(machineTokens("afkb", file, null, words).token("gone"))).toBe("gone");
  });

  it("is still joined unless its row is forgotten, a lost row included", () => {
    expect(stillJoined({ forgottenAt: null })).toBe(true);
    expect(stillJoined(null)).toBe(true);
    expect(stillJoined(undefined)).toBe(true);
    expect(stillJoined({ forgottenAt: "2026-10-25T00:00:00.000Z" })).toBe(false);
  });
});

describe("a server's machine keys and refusals, read before it leads (AFK-15076)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-identity-load-"));
  // Each case holds only what it loaded: the clock and refreshForgotten read every loaded list.
  beforeEach(() => {
    const held = globalThis as { __afkMachineKeys?: unknown; __afkMachineForgotten?: unknown };
    delete held.__afkMachineKeys;
    delete held.__afkMachineForgotten;
  });
  /** A directory of its own for each run of a case, so a retry starts clean. */
  const fresh = (name: string) => mkdtempSync(path.join(dir, `${name}-`));
  /** A key and a refusal already on the volume, as a hub's new leader finds them. */
  function onVolume(name: string, forgotten: string[]) {
    const file = path.join(fresh(name), "a.key");
    writeFileSync(file, Buffer.alloc(32, name).toString("base64url"));
    if (forgotten.length > 0) writeFileSync(path.join(path.dirname(file), "afka.forgotten"), forgotten.map((id) => `${id}\n`).join(""));
    return file;
  }

  it("leaves the thread free while the volume holds the read, then answers a check with no node:fs call", async () => {
    const file = onVolume("held", ["gone"]);
    const signed = machineTokens("afka", file, null, words);
    const hold = holdVolume("readFile");
    let loaded = false;
    const load = signed.load().then(() => (loaded = true));
    await hold.entered;
    expect(await timerFires(() => loaded)).toBe(true);
    hold.release();
    await load;
    const key = Buffer.alloc(32, "held");
    const sign = (what: string) => createHmac("sha256", key).update(what).digest("base64url");
    onTheThread(() => {
      expect(signed.token("m1")).toBe(`afka.m1.${sign("token:m1")}`);
      expect(signed.idOf(`afka.m1.${sign("token:m1")}`)).toBe("m1");
      expect(signed.idOf(`afka.gone.${sign("token:gone")}`)).toBeNull();
      const join = signed.mintJoin(0);
      expect(signed.readJoin(join.token, 1)).toEqual({ id: join.id });
    });
  });

  it("makes a missing key at load, readable only by afk, and takes the one another process made first", async () => {
    const file = path.join(fresh("made"), "made", "a.key");
    const first = machineTokens("afka", file, null, words);
    await first.load();
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    const token = onTheThread(() => first.token("m1"));
    // Another process makes the key between this one finding none and writing its own: the `wx` write finds it, and this reads theirs.
    const raced = path.join(fresh("raced"), "a.key");
    const hold = holdVolume("mkdir");
    const second = machineTokens("afka", raced, null, words).load();
    await hold.entered;
    writeFileSync(raced, readFileSync(file, "utf8"));
    hold.release();
    await second;
    expect(onTheThread(() => machineTokens("afka", raced, null, words).idOf(token))).toBe("m1");
  });

  it("refuses a forget made here at once, and one the other replica wrote once its clock reads the file, a quiet spell included", async () => {
    const file = onVolume("clocked", []);
    const signed = machineTokens("afka", file, null, words);
    await signed.load();
    const [here, there] = onTheThread(() => [signed.token("here"), signed.token("there")]);
    await signed.forget("here");
    expect(onTheThread(() => signed.idOf(here))).toBeNull();
    // A clock moved by hand: a tick each FORGOTTEN_EVERY_MS, as the server runs it.
    const timers: { at: number; every: number | null; fn: () => void }[] = [];
    let now = 0;
    const restore = setScheduler({
      now: () => now,
      setTimeout: (fn, ms) => (timers.push({ at: now + ms, every: null, fn }), timers.length),
      setInterval: (fn, ms) => (timers.push({ at: now + ms, every: ms, fn }), timers.length),
      clearTimeout: () => {},
      clearInterval: () => {},
    });
    const advance = (ms: number) => {
      now += ms;
      for (const t of timers.filter((t) => t.at <= now)) {
        t.at = t.every === null ? Infinity : t.at + t.every;
        t.fn();
      }
    };
    try {
      startClock(forgottenClock);
      expect(forgottenClock.everyMs).toBe(FORGOTTEN_EVERY_MS);
      // Hours with no check at all, then the other replica's forget.
      advance(FORGOTTEN_EVERY_MS);
      for (let i = 0; i < 360; i++) advance(FORGOTTEN_EVERY_MS);
      await vi.waitFor(() => expect(timers.length).toBeGreaterThan(0));
      appendFileSync(path.join(path.dirname(file), "afka.forgotten"), "there\n");
      expect(onTheThread(() => signed.idOf(there))).toBe("there");
      advance(FORGOTTEN_EVERY_MS);
      await vi.waitFor(() => expect(onTheThread(() => signed.idOf(there))).toBeNull());
      expect(onTheThread(() => signed.idOf(here))).toBeNull();
    } finally {
      restore();
    }
  });

  it("keeps a forget made here while a read of the file from before it was still under way", async () => {
    const file = onVolume("raced-forget", ["old"]);
    const signed = machineTokens("afka", file, null, words);
    await signed.load();
    appendFileSync(path.join(path.dirname(file), "afka.forgotten"), "other\n");
    const hold = holdVolume("readFile", path.dirname(file));
    const reading = refreshForgotten();
    await hold.entered;
    await signed.forget("here");
    hold.release();
    await reading;
    onTheThread(() => {
      expect(signed.idOf(signed.token("here"))).toBeNull();
      expect(signed.idOf(signed.token("old"))).toBeNull();
    });
  });

  it("keeps the refusals it holds where reading them again fails, and says so once", async () => {
    const file = onVolume("failing", ["gone"]);
    const signed = machineTokens("afka", file, null, words);
    await signed.load();
    const gone = onTheThread(() => signed.token("gone"));
    const said: string[] = [];
    const spied = vi.spyOn(log, "error").mockImplementation((_module, message) => void said.push(message));
    cold.fail = "stat";
    try {
      await refreshForgotten();
      await refreshForgotten();
    } finally {
      cold.fail = null;
      spied.mockRestore();
    }
    expect(onTheThread(() => signed.idOf(gone))).toBeNull();
    expect(said.filter((message) => message.startsWith("afka.forgotten"))).toHaveLength(1);
  });

  it("holds one key and one set for every copy of the module, as the server's bundles each load it", async () => {
    const file = onVolume("bundles", ["gone"]);
    vi.resetModules();
    const one = await import("./identity");
    vi.resetModules();
    const other = await import("./identity");
    await one.machineTokens("afka", file, null, words).load();
    const theirs = other.machineTokens("afka", file, null, words);
    onTheThread(() => {
      expect(theirs.idOf(theirs.token("gone"))).toBeNull();
      expect(theirs.idOf(theirs.token("kept"))).toBe("kept");
    });
  });
});
