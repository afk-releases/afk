import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

/**
 * One `next build` at a time on the host (AFK-3372): serve.sh, for a Do's
 * builds, takes the host's build lock around `next build`. Here the real
 * serve.sh builds a throwaway commit, with a
 * stub `npx` standing in for `next build` that records who held the lock
 * while it ran.
 */

const WT = path.resolve(import.meta.dirname, "..");
let root: string;
let repo: string;
let lock = "";
const live: ChildProcess[] = [];

/** The stand-in for `npx next build`: says who holds the lock, takes STUB_BUILD_MS, and leaves a standalone build. */
// serve.sh runs it through scripts/build-carries.mjs (AFK-3758), so the
// serve.sh that built is that wrapper's parent; and the wrapper reads the
// globs Next would have written.
const NPX = `#!/bin/sh
held="$(readlink "$AFK_BUILD_LOCK" 2>/dev/null || true)"
by=$PPID
case "$(ps -o args= -p "$by")" in *build-carries*) by=$(ps -o ppid= -p "$by" | tr -d ' ') ;; esac
echo "$by lock=$held" >> "$STUB_LOG"
sleep "\${STUB_BUILD_S:-0}"
mkdir -p .next/standalone .next/static
echo "" > .next/standalone/server.js
echo '{"config":{"outputFileTracingIncludes":{"/**":[]}}}' > .next/required-server-files.json
`;

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "build-lock-"));
  repo = path.join(root, "repo");
  mkdirSync(path.join(repo, "scripts"), { recursive: true });
  mkdirSync(path.join(repo, "public"));
  copyFileSync(path.join(WT, "scripts/serve.sh"), path.join(repo, "scripts/serve.sh"));
  copyFileSync(path.join(WT, "scripts/build-lock.sh"), path.join(repo, "scripts/build-lock.sh"));
  copyFileSync(path.join(WT, "scripts/build-carries.mjs"), path.join(repo, "scripts/build-carries.mjs"));
  writeFileSync(path.join(repo, "public/x"), "");
  writeFileSync(path.join(repo, ".gitignore"), ".next\n");
  mkdirSync(path.join(root, "bin"));
  writeFileSync(path.join(root, "bin/npx"), NPX, { mode: 0o755 });
  // serve.sh clones its build out with macOS's `cp -Rc` (APFS); GNU cp, in
  // the lander's container, has no -c, so here it copies.
  writeFileSync(path.join(root, "bin/cp"), `#!/bin/sh\nif [ "$1" = -Rc ]; then shift; set -- -R "$@"; fi\nexec /bin/cp "$@"\n`, { mode: 0o755 });
  const git = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: repo });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "fixture");
});

afterEach(() => {
  for (const p of live.splice(0)) p.kill("SIGKILL");
  if (!lock) return;
  rmSync(lock, { force: true });
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
/** A serve.sh build in a home of its own, so each builds rather than finding the last one's. */
function build(env: Record<string, string> = {}, before?: (home: string) => void) {
  const home = path.join(root, `home-${++n}`);
  before?.(home);
  const log = path.join(root, `stub-${n}.log`);
  const out: string[] = [];
  const childEnv: NodeJS.ProcessEnv = {
    NODE_ENV: "test",
    PATH: `${path.join(root, "bin")}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    HOME: root,
    AFK_HOME: home,
    AFK_SERVE_INSTALLED: "1",
    AFK_BUILD_LOCK: lock,
    AFK_BUILD_POLL_S: "0.1",
    STUB_LOG: log,
    ...env,
  };
  const child = spawn("sh", ["scripts/serve.sh", "build"], { cwd: repo, env: childEnv });
  live.push(child);
  child.stdout.on("data", (d) => out.push(String(d)));
  child.stderr.on("data", (d) => out.push(String(d)));
  const done = new Promise<number>((resolve) => child.on("exit", (code) => resolve(code ?? -1)));
  return {
    pid: child.pid!,
    done,
    output: () => out.join(""),
    stub: () => (existsSync(log) ? readFileSync(log, "utf8") : ""),
  };
}

/** A live process of the test's own, standing in for another build holding `link`. */
function holdWith(link: string): ChildProcess {
  const p = spawn("sleep", ["60"], { cwd: root });
  live.push(p);
  symlinkSync(String(p.pid), link);
  return p;
}

async function until(check: () => boolean, ms = 10_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && !check()) await new Promise((r) => setTimeout(r, 50));
  return check();
}

describe("serve.sh takes the host's build lock (AFK-3372)", () => {
  beforeAll(() => {
    lock = path.join(root, "build.lock");
  });

  it("holds it while next build runs, and lets it go once it ends", async () => {
    const b = build();
    expect(await b.done).toBe(0);
    expect(b.stub()).toBe(`${b.pid} lock=${b.pid}\n`);
    expect(existsSync(lock)).toBe(false);
    expect(b.output()).not.toMatch(/build-lock:/);
  });

  it("waits while another build holds it, and builds once that one lets go", async () => {
    const other = holdWith(lock);
    const b = build();
    expect(await until(() => /waits for the build under way on this host \(pid \d+\)/.test(b.output()))).toBe(true);
    expect(b.output()).toContain(`(pid ${other.pid})`);
    await new Promise((r) => setTimeout(r, 500));
    expect(b.stub()).toBe("");
    other.kill("SIGKILL");
    expect(await b.done).toBe(0);
    expect(b.stub()).toBe(`${b.pid} lock=${b.pid}\n`);
    expect(b.output()).toMatch(/build-lock: the build of \w+ waited \d+s for another build on this host\n/);
  });

  it("takes a dead holder's lock at once", async () => {
    symlinkSync("999999", lock);
    const b = build();
    expect(await b.done).toBe(0);
    expect(b.stub()).toBe(`${b.pid} lock=${b.pid}\n`);
    expect(b.output()).not.toMatch(/build-lock:/);
  });

  it("builds anyway past the bound, and says so", async () => {
    const other = holdWith(lock);
    const b = build({ AFK_BUILD_WAIT_S: "1" });
    expect(await b.done).toBe(0);
    expect(b.output()).toMatch(/waited \d+s for another build on this host, and builds anyway/);
    expect(b.stub()).toBe(`${b.pid} lock=${other.pid}\n`);
    expect(readlinkSync(lock)).toBe(String(other.pid));
  });

  it("clears a per-home lock a build killed before AFK-3413 left as a directory", async () => {
    const b = build({}, (home) => {
      mkdirSync(path.join(home, "builds/.lock"), { recursive: true });
      writeFileSync(path.join(home, "builds/.lock/pid"), "999999\n");
    });
    expect(await b.done).toBe(0);
    expect(b.output()).not.toMatch(/serve: waiting/);
    expect(b.stub()).toBe(`${b.pid} lock=${b.pid}\n`);
  });

});

describe("a dead holder's lock lets one taker in (AFK-3413)", () => {
  let dir: string;
  let link: string;
  let bin: string;
  beforeAll(() => {
    dir = mkdtempSync(path.join(root, "race-"));
    link = path.join(dir, "lock");
    bin = path.join(dir, "bin");
    mkdirSync(bin);
    // The hold: an `rm` found first on PATH, which stops a taker about to
    // remove the lock until the test lets it go. Clearing a dead holder ends
    // in that `rm` whatever the lock code is, so it holds main's as it holds this.
    const rm = spawnSync("sh", ["-c", "command -v rm"], { cwd: dir }).stdout.toString().trim();
    writeFileSync(
      path.join(bin, "rm"),
      `#!/bin/sh\nfor a; do last="$a"; done\nif [ "$last" = "${link}" ]; then\n  touch "${dir}/at.$PPID"\n  while [ ! -e "${dir}/go.$PPID" ]; do sleep 0.01; done\nfi\nexec ${rm} "$@"\n`,
      { mode: 0o755 },
    );
  });
  afterEach(() => {
    rmSync(link, { recursive: true, force: true });
    rmSync(`${link}.break`, { force: true });
  });

  /** A taker of `link` by build_lock_grab, which holds it until killed. */
  function taker() {
    const out: string[] = [];
    const env: NodeJS.ProcessEnv = { NODE_ENV: "test", PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}` };
    const child = spawn(
      "sh",
      ["-c", '. "$1"; if build_lock_grab "$2"; then echo took; exec sleep 60; else echo lost; fi', "sh", path.join(WT, "scripts/build-lock.sh"), link],
      { cwd: dir, env },
    );
    live.push(child);
    child.stdout.on("data", (d) => out.push(String(d)));
    return { pid: child.pid!, said: () => out.join("").trim() };
  }
  const atRm = (pid: number) => existsSync(path.join(dir, `at.${pid}`));

  // Three takers find one dead holder. Once the first reaches the lock's
  // `rm`, the others get a second to reach it too, and every one there is
  // held; then each is let go in turn, and finishes before the next goes, as
  // is any that reaches it later. Clearing by reading and removing lets each
  // in after the last, its `rm` removing the link the last one made. Which
  // taker wins is the host's timing: one that reads late can take the lock
  // between a clearer's `rm` and its `ln -s`, so the test holds only that
  // exactly one does.
  it("lets one in when takers are held at the lock's rm and let go in turn", async () => {
    symlinkSync("999999", link);
    const takers = [taker(), taker(), taker()];
    expect(await until(() => takers.some((t) => atRm(t.pid)), 20_000)).toBe(true);
    await until(() => takers.every((t) => atRm(t.pid)), 1_000);
    const goes = new Set<number>();
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && !takers.every((t) => t.said() !== "")) {
      const next = takers.find((t) => atRm(t.pid) && !goes.has(t.pid));
      if (!next) {
        await new Promise((r) => setTimeout(r, 50));
        continue;
      }
      goes.add(next.pid);
      writeFileSync(path.join(dir, `go.${next.pid}`), "");
      await until(() => next.said() !== "");
    }
    expect(takers.every((t) => t.said() !== "")).toBe(true);
    const took = takers.filter((t) => t.said() === "took");
    expect(took).toHaveLength(1);
    expect(readlinkSync(link)).toBe(String(took[0].pid));
    expect(existsSync(`${link}.break`)).toBe(false);
  });

  it("clears a breaker its clearer was killed holding", async () => {
    symlinkSync("999999", link);
    symlinkSync("999998", `${link}.break`);
    const t = taker();
    writeFileSync(path.join(dir, `go.${t.pid}`), "");
    expect(await until(() => t.said() !== "")).toBe(true);
    expect(t.said()).toBe("took");
    expect(readlinkSync(link)).toBe(String(t.pid));
    expect(existsSync(`${link}.break`)).toBe(false);
  });

  // serve.sh's locks were directories holding a pid before AFK-3413.
  it("clears an old lock directory whose pid has died, and takes the lock", async () => {
    mkdirSync(link);
    writeFileSync(path.join(link, "pid"), "999999\n");
    const t = taker();
    writeFileSync(path.join(dir, `go.${t.pid}`), "");
    expect(await until(() => t.said() !== "")).toBe(true);
    expect(t.said()).toBe("took");
    expect(readlinkSync(link)).toBe(String(t.pid));
  });

  it("leaves an old lock directory alone while its pid is live, or not yet written", async () => {
    const other = spawn("sleep", ["60"], { cwd: dir });
    live.push(other);
    mkdirSync(link);
    writeFileSync(path.join(link, "pid"), `${other.pid}\n`);
    const t = taker();
    expect(await until(() => t.said() !== "")).toBe(true);
    expect(t.said()).toBe("lost");
    rmSync(path.join(link, "pid"));
    const u = taker();
    expect(await until(() => u.said() !== "")).toBe(true);
    expect(u.said()).toBe("lost");
  });
});
