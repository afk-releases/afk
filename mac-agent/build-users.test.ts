import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { MacRunJob } from "../src/lib/mac-service/types.ts";

/**
 * Builds as a build user (AFK-2409): a build's repo code (its steps, Xcode's
 * build phases) never runs as the agent, which holds the Mac's token and the
 * door's certificate. The suite can't make macOS users, so sudo is a stand-in
 * that resets the environment as sudo does and runs the real `lease-run exec`
 * with the build user's HOME. What a step sees of the agent is then exactly
 * what reaches it: the user's file modes keep the rest out, as they do a
 * simulator lease's (AFK-1005), and the first helper host proves those live.
 */

// The agent reads AFK_HOME as it loads, so it is set before the import, and the agent's modules are imported after.
const root = realpathSync(mkdtempSync(path.join(tmpdir(), "afk-build-users-")));
process.env.AFK_HOME = path.join(root, "agent-home");

const agent = await import("./agent.mts");
const helper = await import("./helper.mts");
const leaseRunMod = await import("./lease-run.mts");
const { Agent, LeaseUsers, buildTools, copyOut, buildCommand, buildShell } = agent;

/** A Mac whose setup declares the root helper, and whose helper and lease-run answered: one with none takes no build or lease (AFK-9550). */
function asHelperMac(a: InstanceType<typeof agent.Agent>): void {
  a.helperDeclared = () => true;
  a.refreshHelpers = async () => {};
  a.siblings = {
    helper: { hello: { version: agent.HELPER_VERSION, verbs: ["hello", "create", "allow", "size", "reset", "delete", "list", "vmfence", "pasteboard"] } },
    leaseRun: { hello: { version: agent.LEASE_RUN_VERSION, verbs: ["hello", "appium", "inspector", "exec", "simctl"] } },
  };
}

const LEASE_RUN = path.join(__dirname, "lease-run.mts");
const hasGit = spawnSync("git", ["--version"]).status === 0;

/** sudo as the suite plays it: `-n -u <user> -H <lease-run> exec`, the environment reset to the user's, then lease-run itself. */
function standInSudo(): string {
  const file = path.join(root, "sudo");
  writeFileSync(
    file,
    `#!/bin/sh
[ "$1" = "-n" ] && [ "$2" = "-u" ] && [ "$4" = "-H" ] && [ "$6" = "exec" ] || { echo "stand-in sudo: unexpected $*" >&2; exit 64; }
echo "$3 $5" >> "${root}/sudo.log"
exec /usr/bin/env -i HOME="${root}/users/$3" USER="$3" LOGNAME="$3" PATH=/usr/bin:/bin "${process.execPath}" "${LEASE_RUN}" exec
`,
  );
  chmodSync(file, 0o755);
  return file;
}

const saved = { ...buildTools };
afterEach(() => Object.assign(buildTools, saved));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A helper that keeps users in memory, their homes and staging under the suite's root. */
function standInHelper() {
  let next = helper.FIRST_UID;
  const calls: Record<string, unknown>[] = [];
  const fn = async (req: Record<string, unknown>) => {
    calls.push(req);
    if (req.verb === "create") {
      const name = `afk-lease-${next++}`;
      const u = { name, uid: next - 1, home: path.join(root, "users", name), staging: path.join(root, "staging", name) };
      mkdirSync(u.home, { recursive: true, mode: 0o700 });
      mkdirSync(u.staging, { recursive: true, mode: 0o770 });
      return u;
    }
    if (req.verb === "size") return { bytes: 1024 };
    if (req.verb === "list") return [];
    return { ok: true };
  };
  return { fn, calls };
}

describe("a build user (AFK-2409)", () => {
  it("is one per repo, taken from the pool and never a session's, with an open anchor and its jobs' forwards alone", async () => {
    const h = standInHelper();
    const users = new LeaseUsers(path.join(root, "lu-1.json"), h.fn, async () => {}, async (x: string) => [x], 1);
    const a = await users.forRepo("acme/till");
    const again = await users.forRepo("acme/till");
    const other = await users.forRepo("acme/web");
    expect(again.name).toBe(a.name);
    expect(other.name).not.toBe(a.name);
    // A session never gets a build user, and the hello never asks afk about one.
    const lease = await users.forSession("s1");
    expect([a.name, other.name]).not.toContain(lease.name);
    expect(users.sessions().map((x) => x.sessionId)).toEqual(["s1"]);
    // Its anchor is a build's: no hosts, open, and on loopback only what its jobs forward.
    const allowOf = (name: string) => h.calls.filter((c) => c.verb === "allow" && c.name === name).at(-1);
    expect(allowOf(a.name)).toEqual({ verb: "allow", name: a.name, hosts: [], loopbackPorts: [], listenPorts: [], open: true });
    expect(allowOf(lease.name)).toMatchObject({ hosts: ["17.0.0.0/8"] });
    expect(allowOf(lease.name)).not.toHaveProperty("open");
    await users.buildPorts("acme/till", [54711, 54712], true);
    expect(allowOf(a.name)).toMatchObject({ loopbackPorts: [54711, 54712], open: true });
    await users.buildPorts("acme/till", [54711], false);
    expect(allowOf(a.name)).toMatchObject({ loopbackPorts: [54712] });
    // It goes only when idle, and then for good.
    expect(await users.dropRepo("acme/till", async () => false)).toBe(false);
    expect(users.ofRepo("acme/till")?.name).toBe(a.name);
    expect(await users.dropRepo("acme/till")).toBe(true);
    expect(users.ofRepo("acme/till")).toBeNull();
    expect(h.calls).toContainEqual({ verb: "delete", name: a.name });
  });

  it("is reached only through sudo and lease-run exec, its command on stdin rather than on a command line", () => {
    buildTools.sudo = "/usr/bin/sudo";
    buildTools.leaseRun = () => "/opt/afk/lease-run";
    const c = buildCommand("afk-lease-601", "/bin/bash", ["-lc", "make"], "/Users/afk-lease-601/slot-0/src", { CI: "1", SECRET_TEST_ENV: "s3cret", GONE: undefined });
    expect(c.file).toBe("/usr/bin/sudo");
    expect(c.args).toEqual(["-n", "-u", "afk-lease-601", "-H", "/opt/afk/lease-run", "exec"]);
    expect(c.args.join(" ")).not.toMatch(/make|s3cret/);
    expect(JSON.parse(c.line!)).toEqual({ argv: ["/bin/bash", "-lc", "make"], cwd: "/Users/afk-lease-601/slot-0/src", env: { CI: "1", SECRET_TEST_ENV: "s3cret" } });
    expect(buildCommand(null, "/bin/bash", ["-lc", "make"], "/x", {})).toEqual({ file: "/bin/bash", args: ["-lc", "make"], line: null });
  });

  it("builds in its own home, apart from the agent's slots", () => {
    const u = { name: "afk-lease-601", uid: 601, home: "/Users/afk-lease-601", staging: "/Users/Shared/afk-leases/afk-lease-601" };
    expect(buildShell(u, 1, { slug: "acme", name: "till" })).toEqual({
      user: u,
      slotDir: "/Users/afk-lease-601/slot-1",
      checkout: "/Users/afk-lease-601/slot-1/src",
      derived: "/Users/afk-lease-601/slot-1/DerivedData",
    });
    expect(buildShell(null, 1, { slug: "acme", name: "till" }, "/w").checkout).toBe("/w/slots/build-1/src/acme/till");
  });
});

describe("lease-run exec (AFK-2409)", () => {
  const home = path.join(root, "exec-home");
  mkdirSync(home, { recursive: true });

  it("runs a program by its absolute path, only inside the user's home, and sets none of who it is", () => {
    const outside = mkdtempSync(path.join(tmpdir(), "afk-outside-"));
    symlinkSync(outside, path.join(home, "out"));
    try {
      expect(leaseRunMod.execSpec(JSON.stringify({ argv: ["/bin/pwd"], cwd: home, env: { CI: "1" } }), home)).toEqual({ argv: ["/bin/pwd"], cwd: realpathSync(home), env: { CI: "1" } });
      const refused = (spec: unknown) => () => leaseRunMod.execSpec(JSON.stringify(spec), home);
      expect(refused({ argv: ["pwd"], cwd: home })).toThrow(/absolute path/);
      expect(refused({ argv: ["/bin/pwd"], cwd: outside })).toThrow(/inside the user's own home/);
      expect(refused({ argv: ["/bin/pwd"], cwd: path.join(home, "out") })).toThrow(/inside the user's own home/);
      expect(refused({ argv: ["/bin/pwd"], cwd: home, env: { HOME: "/Users/afk-agent" } })).toThrow(/does not set HOME/);
      expect(refused({ argv: ["/bin/pwd"], cwd: home, env: { DYLD_INSERT_LIBRARIES: "/x" } })).toThrow(/does not set DYLD_/);
      expect(refused({ argv: [], cwd: home })).toThrow(/list of strings/);
      expect(() => leaseRunMod.execSpec("rm -rf /", home)).toThrow(/first line/);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("gives the command the user's own environment and what it names, its stdin past the first line, and its exit", () => {
    const run = (input: string) =>
      spawnSync(process.execPath, [LEASE_RUN, "exec"], { input, encoding: "utf8", env: { HOME: home, USER: "afk-lease-602", PATH: "/usr/bin:/bin", AFK_MAC_TOKEN_FILE: "/Users/afk-agent/.afk/mac-agent/token" } as unknown as NodeJS.ProcessEnv });
    const env = run(`${JSON.stringify({ argv: ["/usr/bin/env"], cwd: home, env: { CI: "1" } })}\n`);
    expect(env.status).toBe(0);
    const vars = Object.fromEntries(env.stdout.trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    expect(vars).toMatchObject({ CI: "1", HOME: home, USER: "afk-lease-602", LOGNAME: "afk-lease-602", TMPDIR: path.join(home, "tmp") });
    // Only sudo's reset stands between the agent's environment and the user: exec adds nothing of its own caller's.
    expect(Object.keys(vars).sort()).toEqual(["CI", "HOME", "LANG", "LOGNAME", "PATH", "TMPDIR", "USER"]);
    const cat = run(`${JSON.stringify({ argv: ["/bin/cat"], cwd: home, env: {} })}\nhello stdin\n`);
    expect(cat.stdout).toBe("hello stdin\n");
    expect(run(`${JSON.stringify({ argv: ["/bin/sh", "-c", "exit 7"], cwd: home, env: {} })}\n`).status).toBe(7);
    expect(spawnSync(process.execPath, [LEASE_RUN, "exec", "/bin/ls"], { encoding: "utf8", env: { HOME: home, USER: "x" } as unknown as NodeJS.ProcessEnv }).stderr).toMatch(/on stdin, never in argv/);
  });
});

describe("what a build user's anchor lets through (AFK-2409)", () => {
  it("drops its loopback but for its jobs' forwards, and the networks that are the Mac's reach, before passing anything out", () => {
    const rules = helper.anchorRules(601, [], [54711], [], true);
    const lines = rules.trim().split("\n");
    expect(lines[0]).toBe(`table <off> persist { ${helper.OFF_LIMITS.join(" ")} }`);
    for (const net of ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "169.254.0.0/16", "fc00::/7", "fe80::/10"]) expect(helper.OFF_LIMITS).toContain(net);
    const at = (re: RegExp) => lines.findIndex((l) => re.test(l));
    expect(lines[at(/pass out quick on lo0/)]).toMatch(/port \{ 54711 \} user 601/);
    expect(at(/pass out quick on lo0/)).toBeLessThan(at(/block drop out quick on lo0 all user 601/));
    expect(at(/block drop out quick on lo0 all user 601/)).toBeLessThan(at(/block drop out quick from any to <off> user 601/));
    expect(at(/block drop out quick from any to <off> user 601/)).toBeLessThan(at(/pass out quick proto \{ tcp udp \} from any to any user 601/));
    expect(lines.at(-1)).toBe("block drop out quick all user 601");
    // A lease user's rules are as they were: its allow-list, never open.
    expect(helper.anchorRules(600, ["17.0.0.0/8"], [])).not.toMatch(/<off>|to any/);
  });
});

describe("a build as its repo's build user (AFK-2409)", () => {
  it.skipIf(!hasGit)("checks out by bundle in the user's home, runs its steps there with none of the agent's environment, and hands later commits over from the last", async () => {
    buildTools.sudo = standInSudo();
    buildTools.leaseRun = () => "/opt/afk/lease-run";
    // The repo as afk's remote has it, in the agent's cache: what fetchCommit leaves.
    const bare = path.join(root, "cache", "app.git");
    const work = path.join(root, "author");
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } }).trim();
    mkdirSync(work, { recursive: true });
    git(work, "init", "-q");
    writeFileSync(path.join(work, "one.txt"), "one\n");
    git(work, "add", ".");
    git(work, "commit", "-qm", "one");
    execFileSync("git", ["clone", "-q", "--bare", work, bare]);
    const first = git(bare, "rev-parse", "HEAD");

    const h = standInHelper();
    const a = new Agent({ coordinator: "http://127.0.0.1:1", token: "afkmac.test" }, path.join(__dirname, "agent.mts"));
    asHelperMac(a);
    a.leaseUsers = new LeaseUsers(path.join(root, "lu-2.json"), h.fn, async () => {}, async (x: string) => [x], 0);
    let sha = first;
    a.fetchCommit = async () => ({ bare, sha });
    const reports: Record<string, unknown>[] = [];
    a.api = async (route: string, body: unknown) => {
      if (route === "/api/macs/agent/report") reports.push(body as Record<string, unknown>);
      return {};
    };
    process.env.AFK_MAC_TOKEN_FILE = "/Users/afk-agent/.afk/mac-agent/token";
    process.env.AFK_COORDINATOR_URL = "https://hub.example";
    const job = (id: string, more: Record<string, unknown> = {}): MacRunJob =>
      ({
        id,
        kind: "build",
        spec: {
          repo: { slug: "acme", name: "app", remotePath: "/git/acme/app.git" },
          ref: "main",
          // What a hostile step would look for, then a stop before xcodebuild, which the suite has no use for.
          steps: ['{ pwd; id -un; env; ls "$AFK_HOME" 2>&1; true; } > seen.txt', "exit 3"],
          ...more,
        },
      }) as unknown as MacRunJob;
    try {
      await a.build(job("j1"));
      const home = path.join(root, "users", "afk-lease-600");
      const src = path.join(home, "slot-0", "src");
      expect(readFileSync(path.join(src, "one.txt"), "utf8")).toBe("one\n");
      const seen = readFileSync(path.join(src, "seen.txt"), "utf8");
      expect(seen.split("\n")[0]).toBe(src);
      // Nothing of the agent's: not its home, its coordinator, the token's file or the door's directory.
      expect(seen).not.toMatch(/AFK_HOME=|AFK_COORDINATOR_URL|AFK_MAC_TOKEN_FILE|AFK_MAC_DOOR|afkmac\.|agent-home/);
      expect(seen).toMatch(/^CI=1$/m);
      expect(seen).toMatch(new RegExp(`^HOME=${home}$`, "m"));
      expect(readFileSync(path.join(root, "sudo.log"), "utf8").split("\n").filter(Boolean).every((l) => l === "afk-lease-600 /opt/afk/lease-run")).toBe(true);
      expect(reports.at(-1)).toMatchObject({ jobId: "j1", state: "failed", error: "exit 3 exited 3" });
      expect(String(reports.at(-1)!.log)).toMatch(/as afk-lease-600, acme\/app's build user/);
      expect(a.leaseUsers.ofRepo("acme/app")?.handed).toEqual({ [path.join(home, "slot-0")]: first });

      // A later commit goes over as a bundle from the last one handed.
      writeFileSync(path.join(work, "two.txt"), "two\n");
      git(work, "add", ".");
      git(work, "commit", "-qm", "two");
      git(work, "push", "-q", bare, "HEAD:refs/heads/main");
      sha = git(bare, "rev-parse", "refs/heads/main");
      await a.build(job("j2"));
      expect(readFileSync(path.join(src, "two.txt"), "utf8")).toBe("two\n");
      expect(String(reports.at(-1)!.log)).not.toMatch(/whole history/);
      expect(a.leaseUsers.ofRepo("acme/app")?.handed).toEqual({ [path.join(home, "slot-0")]: sha });
      // Nothing of the hand-overs is left behind, in the cache's refs or the user's staging.
      expect(git(bare, "for-each-ref", "refs/afk")).toBe("");
      expect(git(src, "for-each-ref", "refs/afk")).toBe("");

      // A landing's changed paths (AFK-3257): written by the build user in its slot, beside the checkout and outside it, and gone as the job ends.
      const listed = path.join(home, "slot-0", "changed-paths");
      await a.build(job("j3", { changedPaths: ["old.txt", "new.txt"], steps: ['{ echo "$AFK_CHANGED_PATHS"; cat "$AFK_CHANGED_PATHS"; } > listed.txt', "exit 3"] }));
      expect(readFileSync(path.join(src, "listed.txt"), "utf8")).toBe(`${listed}\nold.txt\nnew.txt\n`);
      expect(path.relative(src, listed).startsWith("..")).toBe(true);
      expect(existsSync(listed)).toBe(false);
      // Every write was the build user's, through sudo, never the agent's own.
      expect(readFileSync(path.join(root, "sudo.log"), "utf8").split("\n").filter(Boolean).every((l) => l === "afk-lease-600 /opt/afk/lease-run")).toBe(true);
    } finally {
      delete process.env.AFK_MAC_TOKEN_FILE;
      delete process.env.AFK_COORDINATOR_URL;
    }
  });

  it("copies what the build made out only as a real folder, never a link to the agent's files", async () => {
    buildTools.sudo = standInSudo();
    buildTools.leaseRun = () => "/opt/afk/lease-run";
    const home = path.join(root, "users", "afk-lease-610");
    const products = path.join(home, "slot-0", "DerivedData", "Build");
    mkdirSync(path.join(products, "Real.app"), { recursive: true });
    writeFileSync(path.join(products, "Real.app", "Info.plist"), "<plist/>");
    const token = path.join(root, "agent-token");
    writeFileSync(token, "afkmac.secret");
    symlinkSync(token, path.join(products, "Evil.app"));
    const into = path.join(root, "kept");
    expect(await copyOut("afk-lease-610", products, "Real.app", into, home, {})).toBe(path.join(into, "Real.app"));
    expect(readFileSync(path.join(into, "Real.app", "Info.plist"), "utf8")).toBe("<plist/>");
    await expect(copyOut("afk-lease-610", products, "Evil.app", into, home, {})).rejects.toThrow(/came out of the build as a link/);
    expect(existsSync(path.join(into, "Evil.app"))).toBe(false);
    await expect(copyOut("afk-lease-610", products, "../x", into, home, {})).rejects.toThrow(/not a name to bring out/);
  });

  it("refuses a product holding a link out of itself, as a VM's is (AFK-2551): the agent reads and signs inside it", async () => {
    buildTools.sudo = standInSudo();
    buildTools.leaseRun = () => "/opt/afk/lease-run";
    const home = path.join(root, "users", "afk-lease-611");
    const products = path.join(home, "slot-0", "DerivedData", "Build");
    mkdirSync(path.join(products, "Planted.app", "Frameworks"), { recursive: true });
    const token = path.join(root, "agent-token-611");
    writeFileSync(token, "afkmac.secret");
    symlinkSync(token, path.join(products, "Planted.app", "Info.plist"));
    const into = path.join(root, "kept-611");
    await expect(copyOut("afk-lease-611", products, "Planted.app", into, home, {})).rejects.toThrow(/Planted.app came out of the build holding a link out of itself \(Info.plist\), so it is not kept/);
    expect(existsSync(path.join(into, "Planted.app"))).toBe(false);
    // One deeper, and one that climbs out by `..`: neither is kept, and the token is never read.
    rmSync(path.join(products, "Planted.app", "Info.plist"));
    writeFileSync(path.join(products, "Planted.app", "Info.plist"), "<plist/>");
    symlinkSync("../../../../../../agent-token-611", path.join(products, "Planted.app", "Frameworks", "Up"));
    await expect(copyOut("afk-lease-611", products, "Planted.app", into, home, {})).rejects.toThrow(/a link out of itself \(Frameworks\/Up\)/);
    expect(existsSync(path.join(into, "Planted.app"))).toBe(false);
    expect(readFileSync(token, "utf8")).toBe("afkmac.secret");
  });
});

describe("a build user held from its claim (AFK-2551)", () => {
  it("is never deleted by holdBuilds in the gap between its claim and the build reading it", async () => {
    const h = standInHelper();
    const a = new Agent({ coordinator: "http://127.0.0.1:1", token: "afkmac.test" }, path.join(__dirname, "agent.mts"));
    asHelperMac(a);
    const users = new LeaseUsers(path.join(root, "lu-3.json"), h.fn, async () => {}, async (x: string) => [x], 0);
    a.leaseUsers = users;
    // A budget of nothing, so holdBuilds would take any repo it can.
    a.slots = { builds: 0, sims: 1 };
    const real = users.forRepo.bind(users);
    let inGap: string[] | null = null;
    users.forRepo = async (repo, claim) => {
      const u = await real(repo, claim);
      // Long unused as holdBuilds reads it, and another repo's build ending runs holdBuilds now, before the build has the user.
      u.usedAt = 0;
      inGap = await a.holdBuilds("acme/other", Date.now());
      return u;
    };
    a.fetchCommit = async () => {
      throw new Error("stop after the claim");
    };
    a.api = async () => ({});
    await a.build({ id: "job-claim-01", kind: "build", spec: { repo: { slug: "acme", name: "app", remotePath: "/git/acme/app.git" }, ref: "main", scheme: "App" } } as unknown as MacRunJob);
    // holdBuilds chose it, and found it held: it is still the repo's, never deleted.
    expect(inGap).toEqual(["acme/app"]);
    expect(users.ofRepo("acme/app")).not.toBeNull();
    expect(h.calls.filter((c) => c.verb === "delete")).toEqual([]);
    // Everything above settles in microtasks: let the job's log open and close before the suite's root goes.
    await new Promise((r) => setTimeout(r, 100));
  });
});

describe("App Store Connect's key as a file", () => {
  it("is kept as it came where it is PEM, and wrapped at 64 where it is bare base64", () => {
    const bare = "A".repeat(100);
    const pem = agent.ascKeyPem(bare);
    const lines = pem.trim().split("\n");
    expect(lines[0]).toMatch(/^-----BEGIN [A-Z]+ KEY-----$/);
    expect(lines.slice(1, -1).map((l) => l.length)).toEqual([64, 36]);
    expect(agent.ascKeyPem(pem)).toBe(pem);
  });
});
