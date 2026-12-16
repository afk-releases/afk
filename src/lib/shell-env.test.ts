import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { minimalLaunch, parseEnvOutput, posixLocale, shellEnv, systemLocale } from "./shell-env";
import type { Account } from "./domain/clients";

describe("minimalLaunch", () => {
  // AFK-1369: with no login of its own, a classifier's CLI would sign in with whatever the machine has.
  it("refuses a scripted account rather than launch on the machine's own login", async () => {
    const scripted = { id: "a1", name: "Fixture scripted", provider: "scripted", tokenPath: "none:scripted", providerSettings: {}, modelMap: {}, isDefault: true, tokenRefusedAt: null } as unknown as Account;
    await expect(minimalLaunch(scripted)).rejects.toThrow("Fixture scripted is a scripted account, which calls no model");
  });
});

describe("parseEnvOutput", () => {
  it("reads one record per line", () => {
    expect(parseEnvOutput("A=1\nB=two\n")).toEqual({ A: "1", B: "two" });
  });

  it("keeps a value that contains an equals sign whole", () => {
    expect(parseEnvOutput("LS_COLORS=di=1;36:ln=35\n")).toEqual({ LS_COLORS: "di=1;36:ln=35" });
  });

  it("keeps an empty value rather than dropping the variable", () => {
    expect(parseEnvOutput("EMPTY=\n")).toEqual({ EMPTY: "" });
  });

  /* A multi-line value is the one thing that makes this a parser rather than
     a split: an exported shell function, or a PATH someone put a newline in,
     would otherwise have its tail read as a new variable with a junk name. */
  it("treats a line that is not a new assignment as a continuation", () => {
    expect(parseEnvOutput("GREETING=hello\nthere\nNEXT=1\n")).toEqual({
      GREETING: "hello\nthere",
      NEXT: "1",
    });
  });

  it("does not mistake a lowercase or punctuated line for an assignment", () => {
    expect(parseEnvOutput("A=1\nsome note: x=y\n")).toEqual({ A: "1\nsome note: x=y" });
  });

  /* The probe's own cd state and nesting depth describe the probe, not the
     environment; the children afk spawns are given their own cwd. */
  it("drops the shell's own bookkeeping", () => {
    const env = parseEnvOutput("PWD=/a\nOLDPWD=/b\nSHLVL=1\n_=/usr/bin/env\nKEEP=yes\n");
    expect(env).toEqual({ KEEP: "yes" });
  });
});

describe("posixLocale", () => {
  /* Which locales are installed is the host's to say, and glibc lists them
     nowhere a Mac does, so the normaliser is handed this machine-free list. */
  const here = (name: string) => ["en_GB.UTF-8", "C.UTF-8"].includes(name);

  it("takes the plain ICU form as it stands", () => {
    expect(posixLocale("en_GB", here)).toBe("en_GB.UTF-8");
  });

  /* The same key legitimately reads `en-GB` on another machine, and ICU
     keywords after an `@` mean nothing to setlocale. Neither shape occurs
     here, which is why the normaliser is tested rather than observed. */
  it("normalises the hyphenated and keyword-bearing forms", () => {
    expect(posixLocale("en-GB", here)).toBe("en_GB.UTF-8");
    expect(posixLocale("en_GB@currency=GBP", here)).toBe("en_GB.UTF-8");
  });

  /* A locale the C library rejects makes every child print `setlocale: cannot
     change locale`, which is further from its cause than the wrong date
     format. Unseeded, the shell keeps the C.UTF-8 it has today. */
  it("gives nothing for a locale this machine does not have", () => {
    expect(posixLocale("xx_YY", here)).toBeNull();
  });

  it("gives nothing for a value that is not a locale name at all", () => {
    expect(posixLocale("", here)).toBeNull();
    expect(posixLocale("../../etc/passwd", here)).toBeNull();
  });
});

describe("shellEnv", () => {
  /* Against the real shell, because the claim is about what a session
     actually receives — a stubbed shell would only prove the parser. This is
     the only file in the suite that spawns one (AFK-39): everything else
     stubs the probe, so the ~3.2s is paid here and nowhere else.

     One probe for the three assertions below, rather than three. They are all
     about a single act of probing, and the shell has nothing different to say
     the second time; three would have made this file the whole suite's
     wall-clock on its own. The seeding has to happen before the probe rather
     than inside each test, which is the one thing sharing costs. */
  let env: Record<string, string>;

  beforeAll(async () => {
    // AFK-24: afk is a Next app, so `next/dist/lib/bundler.js` sets
    // TURBOPACK=1 in this very process. The canary asserts from inside a
    // process that carries one that a bare shell cannot pass it on.
    process.env.AFK_SHELL_ENV_CANARY = "leaked";
    // A box with no ssh-agent still has to prove the handle is carried, not
    // invented — ??= so a real agent's socket is never overwritten.
    process.env.SSH_AUTH_SOCK ??= "/tmp/afk-test-agent.sock";
    env = await shellEnv();
  }, 30_000);

  afterAll(() => {
    delete process.env.AFK_SHELL_ENV_CANARY;
  });

  it("produces a PATH from the login shell", () => {
    expect(env.PATH).toBeTruthy();
  });

  /* The point of starting from a bare shell is that the platform's own
     environment cannot travel. */
  it("cannot pass on the platform's own environment", () => {
    expect(env.AFK_SHELL_ENV_CANARY).toBeUndefined();
  });

  /* The launchd session handles are the deliberate exception: ssh, the
     sandbox temp dir and the Keychain plumbing cannot be recreated by an rc
     file, so afk carries them across the way Terminal.app does. */
  it("carries the launchd session handles across", () => {
    expect(env.SSH_AUTH_SOCK).toBe(process.env.SSH_AUTH_SOCK);
    expect(env.HOME).toBeTruthy();
  });

  /* AFK-294. `/etc/zprofile` exports LANG=C.UTF-8 whenever LANG is empty, so
     a probe seeded with nothing could only ever come back with that — and did.
     The claim here is that a seeded locale survives that guard, which is how
     the system's own reaches the child, the way Terminal.app arranges it.

     Against the real shell, so it also asserts that nothing in the rc files
     overwrites it. That is the one thing this assertion is allowed to assume
     about the machine: an rc file that did export a LANG would be honoured by
     design, and would fail this. */
  it("gives the child this machine's locale, not /etc/zprofile's C.UTF-8", async ({ skip }) => {
    // Off a Mac there is no AppleLocale to seed and no /etc/zprofile to
    // survive (glibc's zsh exports no LANG), so the claim has nothing to say.
    const want = (await systemLocale()) ?? (process.platform === "darwin" ? "C.UTF-8" : null);
    skip(want === null, "not a Mac: no AppleLocale to seed, and no /etc/zprofile guard to survive");
    expect(env.LANG).toBe(want);
  });

  /* Fails hard rather than falling back: any fallback would have to copy
     process.env, which is the leak, and it would do it under a condition
     nobody would notice. */
  it("throws, naming the shell, when the shell cannot be run", { timeout: 30_000 }, async () => {
    const shell = process.env.SHELL;
    process.env.SHELL = "/nonexistent/shell";
    try {
      await expect(shellEnv()).rejects.toThrow(/\/nonexistent\/shell/);
    } finally {
      if (shell === undefined) delete process.env.SHELL;
      else process.env.SHELL = shell;
    }
  });
});

/* AFK-551. A probe that runs out of time answers with the last good one;
   nothing else does. Stand-in shells rather than the real one, because the
   claim is about which failure falls back, and only a script can be made to
   fail each way on purpose. A fresh module per test, since the last good
   result is the module's own state. */
describe("shellEnv when the probe fails", () => {
  const dir = mkdtempSync(join(tmpdir(), "afk-shell-env-"));
  const shell = (name: string, body: string) => {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  };
  const good = shell("good", "echo PATH=/good/bin; echo FROM=shell");
  const slow = shell("slow", "exec sleep 5");
  const broken = shell("broken", "echo rc blew up >&2; exit 3");
  const realShell = process.env.SHELL;

  const fresh = async () => {
    delete (globalThis as { __afkLastGoodShellEnv?: unknown }).__afkLastGoodShellEnv;
    vi.resetModules();
    return (await import("./shell-env")).shellEnv;
  };
  const as = (path: string) => {
    process.env.SHELL = path;
  };

  afterEach(() => {
    if (realShell === undefined) delete process.env.SHELL;
    else process.env.SHELL = realShell;
    vi.restoreAllMocks();
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("answers a timeout with what the last good probe produced, and says so", async () => {
    const probe = await fresh();
    as(good);
    const first = await probe();
    const warn = vi.spyOn((await import("./log")).log, "warn").mockImplementation(() => {});
    as(slow);
    const second = await probe(200);
    expect(second).toEqual(first);
    expect(second.PATH).toBe("/good/bin");
    expect(warn).toHaveBeenCalledWith("shell-env", expect.stringMatching(/timed out after 200ms; using the environment it produced \d+s ago/));
  });

  it("throws today's message on a timeout with no good probe yet", async () => {
    const probe = await fresh();
    as(slow);
    await expect(probe(200)).rejects.toThrow(`could not read the environment from ${slow}: timed out after 200ms`);
  });

  /* A broken rc must say so, however good the environment before it was. */
  it("still throws on a non-zero exit after a good probe", async () => {
    const probe = await fresh();
    as(good);
    await probe();
    as(broken);
    await expect(probe()).rejects.toThrow(/exited with code 3: rc blew up/);
  });

  it("still throws on a shell that produced no PATH after a good probe", async () => {
    const probe = await fresh();
    as(good);
    await probe();
    as(shell("pathless", "echo FROM=shell"));
    await expect(probe()).rejects.toThrow(/produced no PATH/);
  });
});

/* AFK-1413. A session start reuses an answer the shell gave recently and
   refreshes it behind, so the start after an rc edit sees it, and the start
   after a broken rc fails as it always did. */
describe("recentShellEnv", () => {
  const dir = mkdtempSync(join(tmpdir(), "afk-recent-shell-env-"));
  const counter = join(dir, "probes");
  const shell = (name: string, body: string) => {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\necho x >> ${counter}\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  };
  const probes = () => (existsSync(counter) ? readFileSync(counter, "utf8").split("\n").filter(Boolean).length : 0);
  const realShell = process.env.SHELL;

  const fresh = async () => {
    const g = globalThis as { __afkLastGoodShellEnv?: unknown; __afkShellProbe?: Promise<unknown> };
    // The last test's refresh may still be writing to the counter.
    await g.__afkShellProbe?.catch(() => {});
    delete g.__afkLastGoodShellEnv;
    delete g.__afkShellProbe;
    rmSync(counter, { force: true });
    vi.resetModules();
    return (await import("./shell-env")).recentShellEnv;
  };
  const as = (path: string) => {
    process.env.SHELL = path;
  };
  /* The refresh behind a start is fired and forgotten, so wait for it. */
  const settled = async () => {
    const g = globalThis as { __afkShellProbe?: Promise<unknown> };
    await g.__afkShellProbe?.catch(() => {});
  };

  afterEach(() => {
    if (realShell === undefined) delete process.env.SHELL;
    else process.env.SHELL = realShell;
    vi.restoreAllMocks();
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("probes first when nothing has answered yet", async () => {
    const recent = await fresh();
    as(shell("first", "echo PATH=/first/bin"));
    expect((await recent()).PATH).toBe("/first/bin");
    expect(probes()).toBe(1);
  });

  it("serves the last answer at once and refreshes it for the next start", async () => {
    const recent = await fresh();
    const rc = join(dir, "rc");
    writeFileSync(rc, "/before/bin");
    as(shell("editable", `echo PATH=$(cat ${rc})`));
    await recent();
    writeFileSync(rc, "/after/bin");
    expect((await recent()).PATH).toBe("/before/bin");
    await settled();
    expect((await recent()).PATH).toBe("/after/bin");
  });

  it("shares one probe between starts that arrive together", async () => {
    const recent = await fresh();
    as(shell("shared", "sleep 0.2; echo PATH=/shared/bin"));
    const all = await Promise.all([recent(), recent(), recent()]);
    expect(all.map((e) => e.PATH)).toEqual(["/shared/bin", "/shared/bin", "/shared/bin"]);
    expect(probes()).toBe(1);
  });

  it("hands each start its own copy", async () => {
    const recent = await fresh();
    as(shell("copies", "echo PATH=/copies/bin"));
    const first = await recent();
    first.AFK_SESSION_ID = "one";
    expect((await recent()).AFK_SESSION_ID).toBeUndefined();
  });

  it("probes first once the answer is older than allowed", async () => {
    const recent = await fresh();
    const rc = join(dir, "rc-age");
    writeFileSync(rc, "/old/bin");
    as(shell("aged", `echo PATH=$(cat ${rc})`));
    await recent();
    writeFileSync(rc, "/new/bin");
    expect((await recent(0)).PATH).toBe("/new/bin");
  });

  it("probes first for a different SHELL", async () => {
    const recent = await fresh();
    as(shell("one", "echo PATH=/one/bin"));
    await recent();
    as(shell("two", "echo PATH=/two/bin"));
    expect((await recent()).PATH).toBe("/two/bin");
  });

  it("fails the start after a refresh finds the rc broken", async () => {
    const recent = await fresh();
    const rc = join(dir, "rc-broken");
    writeFileSync(rc, "0");
    as(shell("breakable", `[ "$(cat ${rc})" = 0 ] || { echo rc blew up >&2; exit 3; }; echo PATH=/fine/bin`));
    await recent();
    writeFileSync(rc, "1");
    const warn = vi.spyOn((await import("./log")).log, "warn").mockImplementation(() => {});
    expect((await recent()).PATH).toBe("/fine/bin");
    await settled();
    await new Promise((r) => setTimeout(r, 0));
    expect(warn).toHaveBeenCalledWith("shell-env", expect.stringMatching(/background probe/), expect.stringMatching(/exited with code 3/));
    await expect(recent()).rejects.toThrow(/exited with code 3: rc blew up/);
  });
});
