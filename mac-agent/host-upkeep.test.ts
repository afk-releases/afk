import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { Agent, upkeepDraining, upkeepProblems } from "./agent.mts";
import { HELPER_VERBS, HELPER_VERSION } from "./helper.mts";
import { LEASE_RUN_VERBS, LEASE_RUN_VERSION } from "./lease-run.mts";

/**
 * The host's upkeep (AFK-2892). scripts/mac-host-upkeep.sh runs here as it
 * does on a host, with what only a Mac has stood in for: curl answers as the
 * hub's door would, ssh carries git to a bare repo that plays GitHub, and the
 * commit's own setup-mac-host.sh is a stand-in that says what it was run with,
 * in files it names itself since it runs with a cleared environment, and lists
 * a change until it has run. The agent's half, the drain and the
 * result it reports, is its own functions.
 */

const exec = promisify(execFile);
const root = realpathSync(mkdtempSync(path.join(tmpdir(), "afk-upkeep-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const script = path.join(__dirname, "../scripts/mac-host-upkeep.sh");
const TOKEN = "mac-token-0123456789abcdef";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@fixture", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@fixture" } }).trim();

const calls = path.join(root, "calls.log");
const parts = path.join(root, "parts");
/** The git of record: a working repo whose main GitHub's stand-in serves, each commit a stand-in setup. */
const github = path.join(root, "github");
const origin = path.join(github, "fixture", "afk.git");
const work = path.join(root, "work");
mkdirSync(path.dirname(origin), { recursive: true });
execFileSync("git", ["init", "--bare", "--quiet", "-b", "main", origin]);
execFileSync("git", ["init", "--quiet", "-b", "main", work]);
/** A commit whose setup stand-in has `version` and, with `fails`, never gets its change done. */
function commit(version: string, fails = false): string {
  mkdirSync(path.join(work, "scripts"), { recursive: true });
  writeFileSync(
    path.join(work, "scripts", "setup-mac-host.sh"),
    `#!/bin/bash
# The stand-in for setup-mac-host.sh at ${version}.
echo "run $* env=$(env | grep -v '^_=' | grep -v '^SHLVL=' | grep -v '^PWD=' | cut -d= -f1 | sort | tr '\\n' ,)" >> "${calls}"
if [[ "$1" == --check ]]; then
  [[ "$(cat "${parts}" 2>/dev/null)" == ${version} ]] && { echo "✓ the helper is this checkout's"; echo "! there is no golden image for builds to run in"; exit 1; }
  echo "· would install the helper from this checkout"; exit 1
fi
${fails ? 'echo "the helper did not load: key AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsab1234567890"; exit 1' : `echo ${version} > "${parts}"; echo "✓ this Mac is a host for afk's Mac service"`}
`,
    { mode: 0o755 },
  );
  writeFileSync(path.join(work, "version"), version);
  git(work, "add", "-A");
  git(work, "commit", "--quiet", "-m", version);
  return git(work, "rev-parse", "HEAD");
}
const push = () => git(work, "push", "--quiet", "--force", origin, "HEAD:refs/heads/main");

/** The stand-ins: every tool a Mac has and this pod doesn't, and the hub's door. */
const bin = path.join(root, "bin");
mkdirSync(bin);
const tool = (name: string, body: string) => writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
const state = path.join(root, "state");
const curlSeen = path.join(root, "curl");
const hub = path.join(root, "hub-commit");
const drainFile = path.join(root, "drain");
const resultFile = path.join(root, "result.json");
const idleFile = path.join(root, "idle");
const agentPlist = path.join(root, "agent.plist");
writeFileSync(agentPlist, "");
// curl as the door: its arguments and its stdin kept, and the hub's headers on -D -.
tool("curl", `printf '%s\\n' "$@" > "${curlSeen}.argv"; cat > "${curlSeen}.stdin"; printf 'HTTP/1.1 200 OK\\r\\nx-afk-agent-version: abc\\r\\n'; [[ -s "${hub}" ]] && printf 'x-afk-commit: %s\\r\\n' "$(cat "${hub}")"; printf '\\r\\n'`);
// ssh as GitHub: the last argument is git's command, run in the stand-in's tree.
tool("ssh", `for a; do last="$a"; done; printf '%s\\n' "$@" > "${root}/ssh.argv"; cd "${github}" && eval "$last"`);
tool("PlistBuddy", `case "$*" in *AFK_COORDINATOR_URL*) echo https://machines.fixture ;; *) exit 1 ;; esac`);
tool("install", `while [[ "$1" == -* ]]; do case "$1" in -o|-g|-m) shift ;; esac; shift; done; cp "$1" "$2"`);
tool("sleep", "exit 0");
// stat names the pod's own user as the agent, and sudo runs its command as that user.
tool("stat", `[[ "$1 $2" == "-f %Su" ]] || exit 1; [[ "$(/usr/bin/stat -c %u "$3")" == "$(id -u)" ]] && echo afk-agent || /usr/bin/stat -c %U "$3"`);
tool("sudo", `while [[ "$1" == -* ]]; do case "$1" in -u) shift ;; esac; shift; done; exec "$@"`);

// The token where the agent keeps it, under its home.
const agentHome = path.join(root, "agent-home");
mkdirSync(path.join(agentHome, ".afk"), { recursive: true });
writeFileSync(path.join(agentHome, ".afk", "mac-agent.token"), TOKEN);

const env = {
  PATH: process.env.PATH ?? "",
  HOME: root,
  AFK_UPKEEP_TEST_BIN: bin,
  AFK_UPKEEP_STATE: state,
  AFK_UPKEEP_DRAIN: drainFile,
  AFK_UPKEEP_RESULT: resultFile,
  AFK_UPKEEP_IDLE: idleFile,
  AFK_UPKEEP_AGENT_PLIST: agentPlist,
  AFK_UPKEEP_AGENT_HOME: agentHome,
  AFK_UPKEEP_DRAIN_WAIT_S: "3",
  AFK_UPKEEP_DRAIN_LOOK_S: "1",
};
/** The host as setup --upkeep leaves it, with `installed` as the commit it installed. */
function setUp(installed: string, args = "--roles\nvm,simulator\n--tart\n/Applications/tart.app/Contents/MacOS/tart\n") {
  rmSync(state, { recursive: true, force: true });
  mkdirSync(state, { recursive: true });
  execFileSync("git", ["init", "--bare", "--quiet", path.join(state, "afk.git")]);
  execFileSync("git", ["-C", path.join(state, "afk.git"), "remote", "add", "-t", "main", "origin", "git@github.com:fixture/afk.git"]);
  writeFileSync(path.join(state, "deploy_key"), "a key");
  writeFileSync(path.join(state, "known_hosts"), "github.com ssh-ed25519 AAAA");
  writeFileSync(path.join(state, "args"), args);
  writeFileSync(path.join(state, "installed"), `${installed}\n`);
  writeFileSync(parts, git(work, "show", `${installed}:version`));
}
/** One run of the upkeep, and what it said, whether it exited 0 or not. */
const upkeep = () =>
  exec("bash", [script], { env }).then(
    (r) => r.stdout + r.stderr,
    (e: { stdout?: string; stderr?: string }) => `${e.stdout ?? ""}${e.stderr ?? ""}`,
  );
const read = (f: string) => (existsSync(f) ? readFileSync(f, "utf8").trim() : null);
const runs = () => (read(calls) ?? "").split("\n").filter(Boolean);
const result = () => JSON.parse(read(resultFile) ?? "null") as { commit: string; ok: boolean; retry: boolean; lines: string[] } | null;

describe("the host's upkeep (AFK-2892)", () => {
  const a = commit("a");
  const b = commit("b");
  const failing = commit("c-fails", true);
  const failingToo = commit("d-fails", true);
  git(work, "checkout", "--quiet", "-b", "aside", a);
  const aside = commit("aside");
  git(work, "checkout", "--quiet", "main");
  git(work, "reset", "--quiet", "--hard", b);

  beforeEach(() => {
    for (const f of [calls, drainFile, resultFile, idleFile, hub]) rmSync(f, { force: true });
    push();
  });

  it("does nothing where the hub runs the installed commit, and asks the door with the token on stdin alone", async () => {
    setUp(b);
    writeFileSync(hub, b.slice(0, 12));
    await upkeep();
    expect(runs()).toEqual([]);
    expect(read(`${curlSeen}.stdin`)).toBe(`Authorization: Bearer ${TOKEN}`);
    expect(read(`${curlSeen}.argv`)).not.toContain(TOKEN);
    expect(read(`${curlSeen}.argv`)).toContain("https://machines.fixture/api/macs/agent-source");
  });

  it("sends nothing where the agent's token, door certificate or idle file is a link to a file of root's", async () => {
    setUp(a);
    writeFileSync(hub, b.slice(0, 12));
    const token = path.join(agentHome, ".afk", "mac-agent.token");
    const pem = path.join(agentHome, ".afk", "mac-agent", "door", "identity.pem");
    mkdirSync(path.dirname(pem), { recursive: true });
    symlinkSync(path.join(state, "deploy_key"), pem);
    rmSync(token);
    symlinkSync(path.join(state, "deploy_key"), token);
    for (const f of [`${curlSeen}.stdin`, `${curlSeen}.argv`]) rmSync(f, { force: true });
    try {
      expect(await upkeep()).toContain("no Mac token the agent owns");
      expect(existsSync(`${curlSeen}.stdin`)).toBe(false);
      rmSync(token);
      writeFileSync(token, TOKEN);
      const idleTarget = path.join(state, "idle-target");
      writeFileSync(idleTarget, b);
      symlinkSync(idleTarget, idleFile);
      await upkeep();
      expect(read(`${curlSeen}.stdin`)).toBe(`Authorization: Bearer ${TOKEN}`);
      expect(read(`${curlSeen}.argv`)).not.toContain("--cert");
      expect(runs().every((r) => r.startsWith("run --check "))).toBe(true);
      expect(read(path.join(state, "installed"))).toBe(a);
      expect(result()).toMatchObject({ commit: b, ok: false, retry: true });
    } finally {
      rmSync(path.join(state, "idle-target"), { force: true });
      rmSync(pem, { force: true });
      rmSync(token, { force: true });
      writeFileSync(token, TOKEN);
    }
  });

  it("drains, runs the new commit's setup with the saved arguments under a cleared environment, and records it", async () => {
    setUp(a);
    writeFileSync(hub, b.slice(0, 12));
    // The agent runs nothing, so it names the drain's commit at once.
    writeFileSync(idleFile, b);
    const said = await upkeep();
    expect(said).toContain(`draining for ${b}`);
    const [check, run, after] = runs();
    expect(check).toMatch(/^run --check --roles vm,simulator --tart \/Applications\/tart\.app\/Contents\/MacOS\/tart env=AFK_UPKEEP_RUN,HOME,PATH,$/);
    expect(run).toMatch(/^run --roles vm,simulator --tart \/Applications\/tart\.app\/Contents\/MacOS\/tart env=AFK_UPKEEP_RUN,HOME,PATH,$/);
    expect(after).toMatch(/^run --check /);
    expect(read(path.join(state, "installed"))).toBe(b);
    expect(read(parts)).toBe("b");
    expect(result()).toMatchObject({ commit: b, ok: true, retry: false });
    expect(existsSync(drainFile)).toBe(false);
    // GitHub reached with the deploy key alone, its host key pinned.
    const ssh = read(path.join(root, "ssh.argv"));
    for (const o of ["IdentitiesOnly=yes", "StrictHostKeyChecking=yes", "BatchMode=yes", "HostKeyAlgorithms=ssh-ed25519"]) expect(ssh).toContain(o);
    expect(ssh).toContain(path.join(state, "deploy_key"));
  });

  it("records a commit whose check lists no change as installed, and never drains for it", async () => {
    setUp(a);
    writeFileSync(parts, "b");
    writeFileSync(hub, b.slice(0, 12));
    await upkeep();
    expect(runs()).toHaveLength(1);
    expect(read(path.join(state, "installed"))).toBe(b);
    expect(result()).toMatchObject({ commit: b, ok: true });
  });

  it("waits a bounded time for the agent's jobs, then clears the drain and tries again at its next run", async () => {
    setUp(a);
    writeFileSync(hub, b.slice(0, 12));
    await upkeep();
    expect(runs()).toHaveLength(1);
    expect(existsSync(drainFile)).toBe(false);
    expect(read(path.join(state, "installed"))).toBe(a);
    expect(existsSync(path.join(state, "failed"))).toBe(false);
    expect(result()).toMatchObject({ commit: b, ok: false, retry: true });
    expect(result()?.lines.join("\n")).toContain("still ran after 0 minutes of draining");
  });

  it("leaves a drain it did not write alone, and does nothing under it, until that drain is five hours old (AFK-15312)", async () => {
    setUp(a);
    writeFileSync(hub, b.slice(0, 12));
    writeFileSync(idleFile, b);
    writeFileSync(drainFile, `${a}\n`);
    // Aged from the time the disk gave it, which is the clock the script's `find` reads.
    const written = statSync(drainFile).mtimeMs;
    const aged = (minutes: number) => utimesSync(drainFile, new Date(written), new Date(written - minutes * 60_000));
    aged(295);
    expect(await upkeep()).toContain("a drain this upkeep did not write stands");
    expect(read(drainFile)).toBe(a);
    expect(runs()).toEqual([]);
    aged(305);
    expect(await upkeep()).toContain("clearing a drain this upkeep did not write");
    expect(existsSync(drainFile)).toBe(false);
    expect(read(path.join(state, "installed"))).toBe(b);
  });

  it("leaves a drain written by hand while it was looking, and moves nothing under it", async () => {
    setUp(a);
    writeFileSync(hub, b.slice(0, 12));
    writeFileSync(idleFile, b);
    // A root window drains the Mac while the upkeep fetches main: after its first look, before it drains.
    const ssh = path.join(bin, "ssh");
    const github = readFileSync(ssh, "utf8");
    writeFileSync(ssh, github.replace("#!/bin/bash\n", `#!/bin/bash\necho by-hand > "${drainFile}"\n`));
    try {
      expect(await upkeep()).toContain("came while it looked");
    } finally {
      writeFileSync(ssh, github);
    }
    expect({ drain: read(drainFile), marked: existsSync(path.join(state, "draining")), installed: read(path.join(state, "installed")) }).toEqual({ drain: "by-hand", marked: false, installed: a });
    expect(runs().filter((r) => !r.startsWith("run --check "))).toEqual([]);
  });

  it("clears its own drain that a killed run left, and goes on with its run", async () => {
    setUp(a);
    writeFileSync(hub, b.slice(0, 12));
    writeFileSync(idleFile, b);
    writeFileSync(drainFile, `${b}\n`);
    writeFileSync(path.join(state, "draining"), `${b}\n`);
    await upkeep();
    expect(existsSync(drainFile)).toBe(false);
    expect(existsSync(path.join(state, "draining"))).toBe(false);
    expect(read(path.join(state, "installed"))).toBe(b);
  });

  it("marks a commit whose setup fails, cuts what looks like a key from its lines, and never tries it again", async () => {
    git(work, "reset", "--quiet", "--hard", failing);
    push();
    setUp(b);
    writeFileSync(hub, failing.slice(0, 12));
    writeFileSync(idleFile, failing);
    await upkeep();
    expect(read(path.join(state, "failed"))).toBe(failing);
    expect(read(path.join(state, "installed"))).toBe(b);
    const r = result();
    expect(r).toMatchObject({ commit: failing, ok: false, retry: false });
    expect(r?.lines.join("\n")).toContain("the helper did not load: key [cut]");
    rmSync(calls);
    await upkeep();
    expect(runs()).toEqual([]);
    git(work, "reset", "--quiet", "--hard", b);
  });

  it("keeps every commit that failed, and runs none of them again when the hub goes back to one", async () => {
    git(work, "reset", "--quiet", "--hard", failingToo);
    push();
    setUp(b);
    for (const c of [failing, failingToo]) {
      writeFileSync(hub, c.slice(0, 12));
      writeFileSync(idleFile, c);
      await upkeep();
    }
    expect(read(path.join(state, "failed"))?.split("\n")).toEqual([failing, failingToo]);
    rmSync(calls);
    writeFileSync(hub, failing.slice(0, 12));
    writeFileSync(idleFile, failing);
    await upkeep();
    expect(runs()).toEqual([]);
    expect(read(path.join(state, "installed"))).toBe(b);
    git(work, "reset", "--quiet", "--hard", b);
  });

  it("moves only forward along main, and only to a commit of 12 hex the hub names", async () => {
    setUp(b);
    for (const named of [a.slice(0, 12), aside.slice(0, 12), b.slice(0, 7), "not-a-commit"]) {
      writeFileSync(hub, named);
      await upkeep();
    }
    expect(runs()).toEqual([]);
    expect(read(path.join(state, "installed"))).toBe(b);
  });

  it("runs nothing where the saved arguments name a join, or nothing was installed by hand", async () => {
    setUp(a, "--join\nhttps://machines.fixture\nafk1.code\n");
    writeFileSync(hub, b.slice(0, 12));
    expect(await upkeep()).toContain("the saved arguments name --join");
    rmSync(path.join(state, "installed"));
    rmSync(path.join(state, "args"));
    writeFileSync(path.join(state, "args"), "");
    await upkeep();
    expect(runs()).toEqual([]);
  });
});

describe("the agent's half of the host's upkeep (AFK-2892)", () => {
  const roles = ["vm", "simulator", "device", "peripheral"] as const;

  it("takes a drain's commit only as hex", () => {
    expect(upkeepDraining("0123456789ab\n")).toBe("0123456789ab");
    expect(upkeepDraining("")).toBeNull();
    expect(upkeepDraining("; rm -rf /")).toBeNull();
    expect(upkeepDraining(null)).toBeNull();
  });

  it("holds back every role that needs the root parts while it drains, and no other", () => {
    const out = upkeepProblems(roles, "0123456789abcdef", null);
    expect(Object.keys(out).sort()).toEqual(["simulator", "vm"]);
    expect(out.vm).toBe("its root parts are moving to afk 0123456789ab by the host's upkeep, so it takes no new job until they have");
  });

  it("says a failed run, with its last lines and whether it is tried again, and nothing for one that passed", () => {
    const failed = upkeepProblems(roles, null, { commit: "0123456789abcdef", ok: false, at: "2026-11-26T22:40:00Z", lines: ["one", "two", "three", "four"] });
    expect(failed).toEqual({ upkeep: "moving the root parts to afk 0123456789ab failed at 2026-11-26 22:40 UTC, and is tried again only at a newer commit: two / three / four" });
    expect(upkeepProblems(roles, null, { commit: "0123456789abcdef", ok: false, retry: true, at: "x", lines: [] }).upkeep).toBe(
      "moving the root parts to afk 0123456789ab failed, and is tried again at its next run",
    );
    expect(upkeepProblems(roles, null, { commit: "0123456789abcdef", ok: true, at: "x", lines: ["x"] })).toEqual({});
    expect(upkeepProblems(roles, null, { commit: "$(reboot)", ok: false })).toEqual({});
    expect((upkeepProblems(roles, null, { commit: "0123456789ab", ok: false, lines: ["x".repeat(400)] }).upkeep ?? "").length).toBe(300);
  });
});

describe("an agent on a host whose upkeep drains it (AFK-2892)", () => {
  /** An agent on a Mac that declares the helper, with every role (no AFK_MAC_ROLES), its helper and lease-run current, and the upkeep's files in `dir`. */
  function hostAgent() {
    const dir = mkdtempSync(path.join(root, "agent-"));
    const a = new Agent({ coordinator: "http://hub.example:1", token: "afkmac.test" }, path.join(__dirname, "agent.mts"));
    a.helperPlist = path.join(dir, "com.laurence79.afk.mac-helper.plist");
    writeFileSync(a.helperPlist, "<plist/>");
    // The helper and lease-run as each answers hello, current.
    a.askHelper = (async (req: { verb: string }) =>
      req.verb === "hello" ? { version: HELPER_VERSION, verbs: [...HELPER_VERBS], startedAt: "2026-11-26T22:00:00.000Z" } : req.verb === "list" ? [] : { ok: true }) as never;
    a.askLeaseRun = async () => ({ version: LEASE_RUN_VERSION, verbs: [...LEASE_RUN_VERBS] });
    a.siblings = { helper: { hello: { version: HELPER_VERSION, verbs: [...HELPER_VERBS] } }, leaseRun: { hello: { version: LEASE_RUN_VERSION, verbs: [...LEASE_RUN_VERBS] } } };
    a.upkeepFiles = { drain: path.join(dir, "drain"), result: path.join(dir, "result.json"), idle: path.join(dir, "idle") };
    return a;
  }

  it("takes no new build or lease while drained, says so to the hub, and names the drain's commit once it runs nothing", async () => {
    const a = hostAgent();
    expect(a.unready()).toEqual({});
    writeFileSync(a.upkeepFiles.drain, "0123456789abcdef0123456789abcdef01234567\n");
    expect(Object.keys(a.unready()).sort()).toEqual(["simulator", "vm"]);
    await expect(a.ready("vm")).rejects.toThrow("its root parts are moving to afk 0123456789ab by the host's upkeep");
    await expect(a.ready("device")).resolves.toBeUndefined();
    a.jobs.set("j-1", {} as never);
    a.tellUpkeepIdle();
    expect(existsSync(a.upkeepFiles.idle)).toBe(false);
    a.jobs.clear();
    a.tellUpkeepIdle();
    expect(read(a.upkeepFiles.idle)).toBe("0123456789abcdef0123456789abcdef01234567");
    // The drain cleared, the roles are ready again and the idle word goes.
    rmSync(a.upkeepFiles.drain);
    a.tellUpkeepIdle();
    expect(existsSync(a.upkeepFiles.idle)).toBe(false);
    expect(a.unready()).toEqual({});
  });

  it("reports a failed run as its upkeep, holding no role back by that alone", () => {
    const a = hostAgent();
    writeFileSync(a.upkeepFiles.result, JSON.stringify({ commit: "0123456789abcdef", ok: false, at: "2026-11-26T22:40:00Z", lines: ["the helper did not load"] }));
    expect(a.unready()).toEqual({ upkeep: "moving the root parts to afk 0123456789ab failed at 2026-11-26 22:40 UTC, and is tried again only at a newer commit: the helper did not load" });
    writeFileSync(a.upkeepFiles.result, "not json");
    expect(a.unready()).toEqual({});
  });
});

describe("setup-mac-host.sh --upkeep keeps its own arguments for the upkeep (AFK-2892)", () => {
  const setup = readFileSync(path.join(__dirname, "../scripts/setup-mac-host.sh"), "utf8");
  const fn = setup.slice(setup.indexOf("upkeep_args() {"), setup.indexOf("render_upkeep_plist() {"));
  const kept = (...given: string[]) =>
    execFileSync("bash", ["-c", `${fn}\nGIVEN=("$@")\nupkeep_args`, "setup", ...given], { encoding: "utf8" }).split("\n").filter(Boolean);

  it("keeps every argument but a join, the door, --upkeep and --check, one a line", () => {
    expect(
      kept("--join", "https://machines.fixture", "afk1.code", "--door", "https://join.fixture", "--upkeep", "git@github.com:fixture/afk.git", "--roles", "vm,simulator", "--vm-tools", "xcodegen node pnpm", "--check", "--tart", "/Applications/tart.app/Contents/MacOS/tart"),
    ).toEqual(["--roles", "vm,simulator", "--vm-tools", "xcodegen node pnpm", "--tart", "/Applications/tart.app/Contents/MacOS/tart"]);
  });
});
