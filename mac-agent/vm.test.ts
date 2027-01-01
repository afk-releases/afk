import { execFileSync, spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MacCommand, MacRunJob } from "../src/lib/mac-service/types.ts";

/**
 * Builds and tests in throwaway VMs (AFK-1682). The suite has no Tart and no
 * Virtualization.framework, so Tart is a stand-in: `run` records the job's
 * mounts and waits, and `exec` runs the script the VM runner sends on this
 * machine, with the VM's paths (its home, its mounts, xcrun) mapped to
 * directories of the suite's. Everything else is real: the VM runner on its
 * socket, the agent's hand-over by bundle, its exec lines, the tar the VM
 * leaves and its unpacking, and the VM's deletion. The VM's proxy is real
 * too, on loopback, with where a name leads stood in for (AFK-2502), and
 * networksetup and sudo in the VM are a stub, so nothing here touches this
 * machine's own proxy. The rented Mac proves the VM itself, its fence and
 * signing on the host.
 */

const root = realpathSync(mkdtempSync(path.join(tmpdir(), "afk-vm-")));
process.env.AFK_HOME = path.join(root, "agent-home");
process.env.AFK_VM_ROOT = path.join(root, "vm-root");
mkdirSync(process.env.AFK_VM_ROOT, { recursive: true });
/** Port 0 for the VM's proxy, which the runner reads as it loads: it binds whichever the OS gives and answers it, where a port a probe freed is any process's to take first (AFK-11448). */
process.env.AFK_VM_PROXY_PORT = "0";

const runner = await import("./vm-runner.mts");
const agent = await import("./agent.mts");
const helper = await import("./helper.mts");
const { Agent } = agent;

/** A Mac whose setup declares the root helper, and whose helper and lease-run answered: one with none takes no build or lease (AFK-9550). */
function asHelperMac(a: InstanceType<typeof agent.Agent>): void {
  a.helperDeclared = () => true;
  a.refreshHelpers = async () => {};
  a.siblings = {
    helper: { hello: { version: agent.HELPER_VERSION, verbs: ["hello", "create", "allow", "size", "reset", "delete", "list", "vmfence", "pasteboard"] } },
    leaseRun: { hello: { version: agent.LEASE_RUN_VERSION, verbs: ["hello", "appium", "inspector", "exec", "simctl"] } },
  };
}

const state = path.join(root, "tart");
const hasGit = spawnSync("git", ["--version"]).status === 0;

/** Tart as the suite plays it: VMs are files in its state, and a VM's commands run here with its paths mapped. */
function standInTart(): string {
  mkdirSync(path.join(state, "vms"), { recursive: true });
  mkdirSync(path.join(state, "home"), { recursive: true });
  writeFileSync(path.join(state, "vms", "afk-xcode-26.5"), "");
  // xcrun in the VM: a build makes App.app, and its settings say where.
  const products = path.join(state, "home", "DerivedData", "Build", "Products", "Debug-iphonesimulator");
  writeFileSync(
    path.join(state, "xcrun"),
    `#!/bin/sh
echo "xcrun $*" >> "${state}/xcrun.log"
case "$*" in
  *-showBuildSettings*) printf '[{"target":"App","buildSettings":{"TARGET_NAME":"App","TARGET_BUILD_DIR":"%s","BUILT_PRODUCTS_DIR":"%s","FULL_PRODUCT_NAME":"App.app","WRAPPER_EXTENSION":"app"}}]' "${products}" "${products}" ;;
  *" build") mkdir -p "${products}/App.app" && echo "<plist/>" > "${products}/App.app/Info.plist" ;;
  *" archive") a="$(printf '%s\\n' "$@" | sed -n '/^-archivePath$/{n;p;}')"; mkdir -p "$a/Products/Applications/App.app" && echo "<plist/>" > "$a/Info.plist" ;;
esac
`,
  );
  chmodSync(path.join(state, "xcrun"), 0o755);
  // networksetup in the VM: one service, and every change it is asked for logged.
  writeFileSync(path.join(state, "networksetup"), `#!/bin/sh\ncase "$1" in -listallnetworkservices) printf 'An asterisk (*) denotes that a network service is disabled.\\nEthernet\\n' ;; *) echo "$*" >> "${state}/networksetup.log" ;; esac\n`);
  chmodSync(path.join(state, "networksetup"), 0o755);
  const file = path.join(root, "tart-standin");
  writeFileSync(
    file,
    `#!/bin/bash
S="${state}"
cmd="$1"; shift
echo "$cmd $*" >> "$S/log"
case "$cmd" in
  list)
    printf '['; sep=""
    for f in "$S"/vms/*; do [ -e "$f" ] || continue; printf '%s{"Name":"%s","Source":"local","State":"stopped"}' "$sep" "$(basename "$f")"; sep=","; done
    printf ']\\n' ;;
  clone) [ -e "$S/vms/$1" ] || { echo "no image $1" >&2; exit 1; }; touch "$S/vms/$2" ;;
  run)
    vm="\${@: -1}"
    for a in "$@"; do case "$a" in --dir=in:*) d="\${a#--dir=in:}"; echo "\${d%:ro}" > "$S/$vm.in" ;; --dir=out:*) echo "\${a#--dir=out:}" > "$S/$vm.out" ;; esac; done
    exec sleep 600 ;;
  ip) echo 127.0.0.1 ;;
  exec)
    [ "$1" = "-i" ] || exit 0
    vm="$2"; in="$(cat "$S/$vm.in")"; out="$(cat "$S/$vm.out")"
    sed -e "s|/Volumes/My Shared Files/in|$in|g" -e "s|/Volumes/My Shared Files/out|$out|g" -e "s|/Users/admin|$S/home|g" -e "s|/usr/bin/xcrun|$S/xcrun|g" -e "s|sudo -n ||g" -e "s|/usr/sbin/networksetup|$S/networksetup|g" -e "s|/etc/hosts|$S/hosts|g" -e "s|/opt/homebrew/bin:|${path.dirname(process.execPath)}:/opt/homebrew/bin:|g" \\
      | env -i PATH=/usr/bin:/bin /bin/bash -s ;;
  stop) ;;
  delete) rm -f "$S/vms/$1" ;;
esac
`,
  );
  chmodSync(file, 0o755);
  return file;
}

let close: () => Promise<void> = async () => {};
beforeAll(async () => {
  runner.vmTools.tart = standInTart();
  // The VM is this machine's loopback, and so is its bridge.
  runner.vmNet.bridgeFor = () => "127.0.0.1";
  close = await runner.listen();
});
afterAll(async () => {
  await close();
  rmSync(root, { recursive: true, force: true });
});

describe("the VM runner's seam (AFK-1682)", () => {
  it("sends a command's environment and directory in on stdin, never as arguments, each word quoted", () => {
    const script = runner.execScript(["/bin/echo", "it's", "$HOME"], "/Users/admin/src", { TOKEN: "a b'c" });
    expect(script).toBe(`export TOKEN='a b'\\''c'\ncd '/Users/admin/src' || exit 97\nexec '/bin/echo' 'it'\\''s' '$HOME'\n`);
    const said = execFileSync("/bin/bash", ["-s"], { input: runner.execScript(["/bin/sh", "-c", 'printf "%s|%s" "$TOKEN" "$(pwd)"'], root, { TOKEN: "a b'c $x" }), encoding: "utf8" });
    expect(said).toBe(`a b'c $x|${root}`);
    expect(() => runner.execScript(["x"], undefined, { "A-B": "1" })).toThrow(/not a variable/);
    expect(() => runner.execScript(["x"], "relative", {})).toThrow(/absolute/);
    expect(() => runner.execScript([], undefined, {})).toThrow(/argv/);
  });

  it("takes only a job's own id, golden images by name, and lists only its own VMs", async () => {
    expect(() => runner.vmJob("../etc")).toThrow(/afk's id/);
    expect(runner.readList(JSON.stringify([
      { Name: "afk-xcode-26.5", Source: "local" },
      { Name: "afk-job-0123abcd-ef", Source: "local" },
      { Name: "someone-elses", Source: "local" },
      { Name: "ghcr.io/cirruslabs/macos-tahoe-xcode:26.5", Source: "OCI" },
    ]))).toEqual({ images: [{ name: "afk-xcode-26.5", xcode: "26.5" }], vms: ["afk-job-0123abcd-ef"] });
    await expect(runner.answer({ verb: "clone", job: "0123abcd-ef", image: "--help" })).rejects.toThrow(/golden image/);
    await expect(runner.answer({ verb: "clone", job: "0123abcd-ef", image: "afk-xcode-9.9" })).rejects.toThrow(/no image afk-xcode-9.9/);
    await expect(runner.answer({ verb: "nope" } as never)).rejects.toThrow(/takes hello, clone, run, exec, delete, list, egress/);
  });

  it("is spoken to by the agent at the socket it names, in the version it knows", async () => {
    expect(agent.VM_SOCKET).toBe(runner.VM_SOCKET);
    expect(agent.VM_RUNNER_VERSION).toBe(runner.VM_RUNNER_VERSION);
    expect(agent.VM_REQUEST_MAX).toBe(runner.VM_REQUEST_MAX);
    const hello = (await agent.askVm({ verb: "hello" }).answer) as Parameters<typeof agent.vmRunnerProblem>[0];
    expect(agent.vmRunnerProblem(hello)).toBeNull();
    expect(agent.vmRunnerProblem({ ...hello, verbs: ["hello"] })).toMatch(/lacks clone, run, exec, delete, list, egress: run scripts\/setup-mac-host.sh again/);
    // A runner from before egress by name (AFK-2502) can't be used: it would ignore the list.
    expect(agent.vmRunnerProblem({ ...hello, version: 1 })).toMatch(/version 1/);
    expect(agent.vmRunnerProblem({ ...hello, images: [] })).toMatch(/no golden image/);
    expect(agent.vmRunnerProblem(null)).toMatch(/did not answer/);
  });
});

describe("a build in a VM (AFK-1682)", () => {
  const fences: { ip: string; ports: number[] }[][] = [];
  function newAgent(sha: { bare: string; sha: string }) {
    const a = new Agent({ coordinator: "http://127.0.0.1:1", token: "afkmac.test" }, path.join(__dirname, "agent.mts"));
    asHelperMac(a);
    a.vm = { images: [{ name: "afk-xcode-26.5", xcode: "26.5" }], problem: null };
    a.fetchCommit = async () => sha;
    a.fenceVms = async () => {
      fences.push([...a.vmFences.values()]);
    };
    const reports: Record<string, unknown>[] = [];
    a.api = async (route: string, body: unknown) => {
      if (route === "/api/macs/agent/report") reports.push(body as Record<string, unknown>);
      return {};
    };
    return { a, reports };
  }

  function repo(): { bare: string; sha: string } {
    const work = path.join(root, `author-${Math.random().toString(36).slice(2)}`);
    const bare = `${work}.git`;
    const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
    mkdirSync(work, { recursive: true });
    execFileSync("git", ["-C", work, "init", "-q"]);
    writeFileSync(path.join(work, "one.txt"), "one\n");
    execFileSync("git", ["-C", work, "add", "."]);
    execFileSync("git", ["-C", work, "commit", "-qm", "one"], { env });
    execFileSync("git", ["clone", "-q", "--bare", work, bare]);
    return { bare, sha: execFileSync("git", ["-C", bare, "rev-parse", "HEAD"], { encoding: "utf8" }).trim() };
  }

  const job = (id: string, spec: Record<string, unknown> = {}): MacRunJob =>
    ({
      id,
      kind: "build",
      spec: { repo: { slug: "acme", name: "app", remotePath: "/git/acme/app.git" }, ref: "main", scheme: "App", egress: { allow: ["registry.example.org"], refuse: ["hub.example.org"] }, ...spec },
    }) as unknown as MacRunJob;

  it.skipIf(!hasGit)("checks the commit out in a VM from a bundle, runs its steps there with none of the agent's environment, brings the app out and deletes the VM", async () => {
    const { a, reports } = newAgent(repo());
    process.env.AFK_MAC_TOKEN_FILE = "/Users/afk-agent/.afk/mac-agent.token";
    try {
      await a.build(job("job-vm-0001", { steps: ['{ pwd; env; } > "$HOME/seen.txt"'] }));
    } finally {
      delete process.env.AFK_MAC_TOKEN_FILE;
    }
    const last = reports.at(-1)!;
    expect(last).toMatchObject({ jobId: "job-vm-0001", state: "done" });
    const result = last.result as Record<string, unknown>;
    expect(result).toMatchObject({ product: "App.app", xcode: "26.5", vm: { image: "afk-xcode-26.5", xcode: "26.5" } });
    // The app is the agent's own copy, a real folder, out of the VM's reach.
    expect(String(result.app)).toBe(path.join(process.env.AFK_HOME!, "mac", "builds", "job-vm-0001", "App.app"));
    expect(readFileSync(path.join(String(result.app), "Info.plist"), "utf8")).toBe("<plist/>\n");
    // The step ran in the VM's checkout, told only what the job names.
    const seen = readFileSync(path.join(state, "home", "seen.txt"), "utf8");
    expect(seen.split("\n")[0]).toBe(path.join(state, "home", "src"));
    expect(readFileSync(path.join(state, "home", "src", "one.txt"), "utf8")).toBe("one\n");
    expect(seen).toMatch(/^CI=1$/m);
    expect(seen).not.toMatch(/AFK_HOME|AFK_COORDINATOR|AFK_MAC_TOKEN_FILE|afkmac\./);
    // The VM is gone, and so are its directories; the log says so.
    expect(readdirSync(path.join(state, "vms"))).toEqual(["afk-xcode-26.5"]);
    expect(existsSync(path.join(process.env.AFK_VM_ROOT!, "job-vm-0001"))).toBe(false);
    expect(String(last.log)).toMatch(/▸ a VM from afk-xcode-26.5[\s\S]*▸ VM deleted[\s\S]*in a VM that is gone/);
    const tart = readFileSync(path.join(state, "log"), "utf8");
    expect(tart).toMatch(/^clone afk-xcode-26.5 afk-job-job-vm-0001$/m);
    expect(tart).toMatch(/^run --no-graphics --no-clipboard --dir=in:\S+\/job-vm-0001\/in:ro --dir=out:\S+\/job-vm-0001\/out afk-job-job-vm-0001$/m);
    expect(tart).toMatch(/^delete afk-job-job-vm-0001$/m);
    // Nothing went in on a command line but the VM's name and bash.
    expect(tart.split("\n").filter((l) => l.startsWith("exec -i")).every((l) => l === "exec -i afk-job-job-vm-0001 /bin/bash -s")).toBe(true);
  });

  it.skipIf(!hasGit)("runs a build that names no Xcode in the image of the host's selected one, with a newer image beside it (AFK-15312)", async () => {
    const { a, reports } = newAgent(repo());
    a.vm!.images.unshift({ name: "afk-xcode-27.2", xcode: "27.2" });
    a.xcodes = ["27.2", "26.5"].map((version) => ({ version, path: `/Applications/Xcode-${version}.app`, selected: version === "26.5" }));
    await a.build(job("job-vm-0027"));
    expect(reports.at(-1)).toMatchObject({ state: "done", result: { vm: { image: "afk-xcode-26.5" } } });
  });

  it.skipIf(!hasGit)("deletes the VM when a step fails, and builds a signed build unsigned in it", async () => {
    const { a, reports } = newAgent(repo());
    await a.build(job("job-vm-0002", { steps: ["exit 3"], signing: { source: "working", envVar: "X" } }));
    expect(reports.at(-1)).toMatchObject({ jobId: "job-vm-0002", state: "failed", error: "exit 3 exited 3" });
    expect(readdirSync(path.join(state, "vms"))).toEqual(["afk-xcode-26.5"]);
    expect(existsSync(path.join(process.env.AFK_VM_ROOT!, "job-vm-0002"))).toBe(false);

    // No signing material is asked for while a VM runs: the build in it is unsigned.
    const asked: string[] = [];
    const b = newAgent(repo());
    b.a.api = async (route: string, body: unknown) => {
      asked.push(route);
      if (route === "/api/macs/agent/report") b.reports.push(body as Record<string, unknown>);
      if (route === "/api/macs/agent/signing") throw new Error("no material in the suite");
      return {};
    };
    await b.a.build(job("job-vm-0003", { signing: { source: "working", envVar: "X" }, sdk: "iphoneos" }));
    expect(readFileSync(path.join(state, "xcrun.log"), "utf8")).toMatch(/xcodebuild .*CODE_SIGNING_ALLOWED=NO -sdk iphoneos build/);
    expect(asked.indexOf("/api/macs/agent/signing")).toBeGreaterThan(-1);
    expect(String(b.reports.at(-1)!.log)).toMatch(/▸ VM deleted[\s\S]*no material in the suite/);
    expect(readdirSync(path.join(state, "vms"))).toEqual(["afk-xcode-26.5"]);
  });

  it.skipIf(!hasGit)("archives a delivery unsigned in the VM, and asks for its identity only once the VM has gone (AFK-2503)", async () => {
    const asked: string[] = [];
    const { a, reports } = newAgent(repo());
    a.api = async (route: string, body: unknown) => {
      asked.push(route);
      if (route === "/api/macs/agent/report") reports.push(body as Record<string, unknown>);
      if (route === "/api/macs/agent/signing") throw new Error("no material in the suite");
      return {};
    };
    await a.build(job("job-vm-0006", { signing: { source: "delivery", envVar: "X" }, archive: { buildNumber: "42", upload: false } }));
    const xcrun = readFileSync(path.join(state, "xcrun.log"), "utf8");
    expect(xcrun).toMatch(/xcodebuild .*CODE_SIGNING_ALLOWED=NO -destination generic\/platform=iOS -archivePath \S+\/archive\/job-vm-0006\/app.xcarchive CURRENT_PROJECT_VERSION=42 archive/);
    expect(xcrun).not.toMatch(/CODE_SIGN_IDENTITY|DEVELOPMENT_TEAM|exportArchive|altool/);
    // The archive came out as the agent's own, and the identity was asked for after the VM was deleted.
    expect(existsSync(path.join(process.env.AFK_HOME!, "mac", "builds", "job-vm-0006", "work", "app.xcarchive", "Info.plist"))).toBe(true);
    expect(asked).toContain("/api/macs/agent/signing");
    expect(String(reports.at(-1)!.log)).toMatch(/xcodebuild archive \(build 42\)[\s\S]*▸ VM deleted[\s\S]*no material in the suite/);
    expect(reports.at(-1)).toMatchObject({ jobId: "job-vm-0006", state: "failed" });
    expect(readdirSync(path.join(state, "vms"))).toEqual(["afk-xcode-26.5"]);

    // An archive is refused unsigned material or a bad build number before any VM is made.
    const b = newAgent(repo());
    await b.a.build(job("job-vm-0007", { archive: { buildNumber: "42", upload: false } }));
    expect(b.reports.at(-1)).toMatchObject({ state: "failed", error: "an archive is signed: it needs signing material" });
    await b.a.build(job("job-vm-0008", { signing: { source: "delivery", envVar: "X" }, archive: { buildNumber: "4;2", upload: false } }));
    expect(b.reports.at(-1)).toMatchObject({ state: "failed", error: "4;2 is not a build number" });
    expect(readFileSync(path.join(state, "log"), "utf8")).not.toMatch(/afk-job-job-vm-000[78]/);
  });

  it.skipIf(!hasGit)("puts a landing's changed paths on the VM's read-only mount, outside its checkout, and takes them off before the VM goes (AFK-3257)", async () => {
    const { a, reports } = newAgent(repo());
    const onMount = path.join(process.env.AFK_VM_ROOT!, "job-vm-0010", "in", "afk-changed-paths");
    const deleteVm = a.endVm.bind(a);
    let leftAtDelete: boolean | null = null;
    a.endVm = async (jobId: string, say: (s: string) => void) => {
      leftAtDelete = existsSync(onMount);
      return deleteVm(jobId, say);
    };
    await a.build(job("job-vm-0010", { changedPaths: ["old.txt", "new.txt"], steps: ['{ echo "$AFK_CHANGED_PATHS"; cat "$AFK_CHANGED_PATHS"; } > "$HOME/listed.txt"', "exit 3"] }));
    expect(reports.at(-1)).toMatchObject({ jobId: "job-vm-0010", state: "failed", error: "exit 3 exited 3" });
    // Named to the step by its path in the VM, which the stand-in maps to the host's mount.
    const [named, ...lines] = readFileSync(path.join(state, "home", "listed.txt"), "utf8").split("\n");
    expect(named).toBe(onMount);
    expect(lines.join("\n")).toBe("old.txt\nnew.txt\n");
    expect(path.relative(path.join(state, "home", "src"), named).startsWith("..")).toBe(true);
    expect(leftAtDelete).toBe(false);
  });

  it.skipIf(!hasGit)("takes the companion it put on a journey's mount off again before the runner deletes the VM (AFK-3514)", async () => {
    // The agent's copy keeps its source's modes and is afk-agent's, so on a VM host the runner, as afk-console, can't empty it.
    const companion = path.join(process.env.AFK_HOME!, "tools", `idb-companion-${agent.IDB_COMPANION_VERSION}`);
    mkdirSync(path.join(companion, "Resources"), { recursive: true });
    writeFileSync(path.join(companion, "idb_companion"), "#!/bin/sh\n");
    writeFileSync(path.join(companion, "Resources", "one"), "one\n");
    const { a, reports } = newAgent(repo());
    const copy = path.join(process.env.AFK_VM_ROOT!, "job-vm-0009", "in", path.basename(companion));
    const deleteVm = a.endVm.bind(a);
    let copied: boolean | null = null;
    let leftAtDelete: boolean | null = null;
    a.fenceVms = async () => {
      copied ??= existsSync(path.join(copy, "idb_companion"));
    };
    a.endVm = async (jobId: string, say: (s: string) => void) => {
      leftAtDelete = existsSync(copy);
      return deleteVm(jobId, say);
    };
    await a.build(job("job-vm-0009", { kind: "test", steps: ["exit 3"], journey: { run: "true", device: "iPhone 17", appium: false, report: null } }));
    expect(reports.at(-1)).toMatchObject({ jobId: "job-vm-0009", state: "failed", error: "exit 3 exited 3" });
    expect(copied).toBe(true);
    expect(leftAtDelete).toBe(false);
    expect(existsSync(path.join(process.env.AFK_VM_ROOT!, "job-vm-0009"))).toBe(false);
  });

  it("leaves no fence behind once its VM has gone, when the job's forwards close after it (AFK-3514)", async () => {
    const { a } = newAgent(repo());
    a.endVm = async (jobId: string) => {
      a.vmFences.delete(jobId);
    };
    const place = new agent.VmPlace(a) as unknown as { job: { id: string }; vm: unknown; ip: string; proxy: { host: string; port: number }; fence: (p: number[], open: boolean) => Promise<void>; end: () => Promise<void> };
    Object.assign(place, { job: { id: "job-vm-0010" }, vm: { in: path.join(root, "no-such-in"), out: path.join(root, "no-such-out") }, ip: "192.168.64.9", proxy: { host: "192.168.64.1", port: 3128 } });
    await place.fence([50001], true);
    expect(a.vmFences.get("job-vm-0010")).toEqual({ ip: "192.168.64.9", ports: [3128, 50001] });
    await place.end();
    // As the job's finally does: the VM goes, then its forwards close.
    await place.fence([50001], false);
    expect(a.vmFences.has("job-vm-0010")).toBe(false);
  });

  it("never builds on the host of a Mac prepared for VMs: a runner missing at the start fails builds, and one up later is used at once", async () => {
    const { a, reports } = newAgent(repo());
    a.vm = null;
    const vm = () => a.vm as { problem: string | null } | null;
    // A helper host: openVms needs one, and a build that fell back to a build user would call forRepo, which this lacks.
    a.leaseUsers = {} as never;
    let fenced = 0;
    a.fenceVms = async () => {
      fenced++;
    };
    // As at boot: the agent starts before afk-console's session, so the runner isn't listening yet.
    await close();
    expect(existsSync(runner.VM_SOCKET)).toBe(false);
    await a.openVms();
    expect(vm()?.problem).toMatch(/does not answer: is afk-console logged in to the GUI/);
    await a.handle({ type: "run", job: job("job-vm-0004") as never });
    expect(reports.at(-1)).toMatchObject({ jobId: "job-vm-0004", state: "failed" });
    expect(String(reports.at(-1)!.error)).toMatch(/^this Mac can't run it now: its VM runner .* does not answer/);
    expect(fenced).toBe(0);
    // The runner comes up: the next build asks again, sweeps and fences, and runs in a VM.
    close = await runner.listen();
    await a.build(job("job-vm-0005"));
    expect(reports.at(-1)).toMatchObject({ jobId: "job-vm-0005", state: "done", result: { vm: { image: "afk-xcode-26.5" } } });
    // Once as the runner is found, then the build's VM fenced in with its proxy and out again.
    expect(fenced).toBe(3);
    expect(vm()?.problem).toBeNull();
  });
});

describe("a Do's environment's agent in a VM (AFK-1683)", () => {
  const ENV_HOST = "afk-machines.do-afk-1683.svc";
  const MAC = "0b0e8c55-1f2a-4c3d-9e8f-0a1b2c3d4e5f";
  const CODE = `afkenvmac1.do-afk-1683-afk.cell.example.org.${MAC}.1900000000.abcdef`;
  const tools = process.platform === "darwin" && existsSync("/usr/bin/openssl") && existsSync("/usr/bin/python3");

  it("reads a door only as an environment's https name, and the new Mac from the hub's code", () => {
    expect(agent.envDoorOf(`https://${ENV_HOST}:8443`)).toEqual({ host: ENV_HOST, port: 8443 });
    expect(() => agent.envDoorOf("https://board.example.org:8443")).toThrow(/not an environment's machines door/);
    expect(() => agent.envDoorOf(`http://${ENV_HOST}:8443`)).toThrow(/not an environment's machines door/);
    expect(() => agent.envDoorOf(undefined)).toThrow(/named no door/);
    expect(agent.envJoinMac(CODE)).toBe(MAC);
    expect(() => agent.envJoinMac(`${MAC}.1900000000.abcdef`)).toThrow(/not one/);
  });

  it("never runs a branch's agent on the host: a Mac that builds there refuses it", async () => {
    const a = new Agent({ coordinator: "http://127.0.0.1:1", token: "afkmac.test" }, path.join(__dirname, "agent.mts"));
    asHelperMac(a);
    const reports: Record<string, unknown>[] = [];
    a.api = async (route: string, body: unknown) => {
      if (route === "/api/macs/agent/report") reports.push(body as Record<string, unknown>);
      return {};
    };
    a.vm = null;
    await a.handle({ type: "run", job: { id: "job-env-0001", kind: "agent", needs: {}, spec: { code: CODE, egress: { allow: [], refuse: [] } } } } as unknown as MacCommand);
    expect(reports.at(-1)).toMatchObject({ jobId: "job-env-0001", state: "failed", error: "a branch's agent runs only in a VM, and this Mac builds on its host" });
  });

  it.skipIf(!tools)("joins its environment through the forward with the hub's code, runs the agent the environment serves, and goes with its VM when stopped", async () => {
    // The environment's door as nginx keeps it: its own CA, its name, a client certificate asked for and checked by route.
    const pki = path.join(root, "door-pki");
    mkdirSync(pki, { recursive: true });
    const ssl = (...args: string[]) => execFileSync("/usr/bin/openssl", args, { cwd: pki, stdio: "pipe" });
    ssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-pkeyopt", "ec_param_enc:named_curve", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "1", "-subj", "/CN=afk-integration machines");
    ssl("req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-pkeyopt", "ec_param_enc:named_curve", "-nodes", "-keyout", "door.key", "-out", "door.csr", "-subj", `/CN=${ENV_HOST}`);
    writeFileSync(path.join(pki, "san.ext"), `subjectAltName=DNS:${ENV_HOST}\n`);
    ssl("x509", "-req", "-in", "door.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", "door.crt", "-days", "1", "-extfile", "san.ext");
    const ca = readFileSync(path.join(pki, "ca.crt"), "utf8");
    const seen: { joined?: Record<string, unknown>; source?: { bearer: string; cn: string | null } } = {};
    const fakeAgent = 'import { writeFileSync } from "node:fs"; writeFileSync(`${process.env.HOME}/env-agent-seen.json`, JSON.stringify(process.env)); setInterval(() => {}, 1000);\n';
    const { createServer: createHttpsServer } = await import("node:https");
    const door = createHttpsServer(
      { key: readFileSync(path.join(pki, "door.key")), cert: readFileSync(path.join(pki, "door.crt")), ca, requestCert: true, rejectUnauthorized: false },
      (req, res) => {
        let body = "";
        req.on("data", (d) => (body += d));
        req.on("end", () => {
          if (req.method === "POST" && req.url === "/api/macs/agent/join") {
            const j = JSON.parse(body) as { code: string; csr: string };
            seen.joined = j;
            writeFileSync(path.join(pki, "mac.csr"), j.csr);
            ssl("x509", "-req", "-in", "mac.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", "mac.crt", "-days", "1");
            res.end(JSON.stringify({ macId: MAC, token: "afkmac.env-test", certificate: readFileSync(path.join(pki, "mac.crt"), "utf8") }));
            return;
          }
          // Whether the client presented a certificate this door's CA issued, as nginx's ssl_verify_client asks.
          const peer = (req.socket as import("node:tls").TLSSocket).getPeerCertificate();
          const issued = !!peer?.raw && new X509Certificate(peer.raw).checkIssued(new X509Certificate(ca)) && new X509Certificate(peer.raw).verify(new X509Certificate(ca).publicKey);
          if (req.url === "/api/macs/agent-source" && issued) {
            seen.source = { bearer: String(req.headers.authorization), cn: peer?.subject?.CN ? String(peer.subject.CN) : null };
            res.end(fakeAgent);
            return;
          }
          res.statusCode = 403;
          res.end("no certificate");
        });
      },
    );
    await new Promise<void>((r) => door.listen(0, "127.0.0.1", r));
    const doorPort = (door.address() as { port: number }).port;
    // afk's side port: the job's forward, piped to the door as the hub pipes it through the environment's cell.
    const { WebSocketServer } = await import("ws");
    const { connect } = await import("node:net");
    const side = createHttpServer();
    const forwarded: string[] = [];
    new WebSocketServer({ server: side }).on("connection", (ws, req) => {
      forwarded.push(String(req.url));
      const sock = connect(doorPort, "127.0.0.1");
      ws.on("message", (d: Buffer) => sock.write(d));
      sock.on("data", (d) => ws.send(d));
      ws.on("close", () => sock.destroy());
      sock.on("close", () => ws.close());
    });
    await new Promise<void>((r) => side.listen(0, "127.0.0.1", r));
    const sidePort = (side.address() as { port: number }).port;

    const a = new Agent({ coordinator: `http://127.0.0.1:${sidePort}`, token: "afkmac.host" }, path.join(__dirname, "agent.mts"));
    asHelperMac(a);
    a.vm = { images: [{ name: "afk-xcode-26.5", xcode: "26.5" }], problem: null };
    a.fenceVms = async () => {};
    const reports: Record<string, unknown>[] = [];
    a.api = async (route: string, body: unknown) => {
      if (route === "/api/macs/agent/report") reports.push(body as Record<string, unknown>);
      return {};
    };
    const spec = {
      environment: { product: "afk", name: "do-afk-1683", host: "do-afk-1683-afk.cell.example.org", door: `https://${ENV_HOST}:8443`, ca },
      roles: ["vm", "simulator"],
      port: null,
      code: CODE,
      egress: { allow: ["registry.npmjs.org"], refuse: ["example.org"] },
    };
    const job = { id: "job-env-0002", kind: "agent", needs: {}, spec } as unknown as MacRunJob;
    const ran = a.handle({ type: "run", job } as unknown as MacCommand);
    const seenFile = path.join(state, "home", "env-agent-seen.json");
    try {
      for (let i = 0; i < 200 && !existsSync(seenFile); i++) await new Promise((r) => setTimeout(r, 100));
      expect(existsSync(seenFile)).toBe(true);
      // The code bought its token and certificate, asked for in the new Mac's name.
      expect(seen.joined).toMatchObject({ code: CODE });
      expect(String(seen.joined!.csr)).toMatch(/BEGIN CERTIFICATE REQUEST/);
      expect(execFileSync("/usr/bin/openssl", ["req", "-noout", "-subject"], { input: String(seen.joined!.csr), encoding: "utf8" })).toMatch(`CN=afk-mac:${MAC}`);
      // The agent came from the environment, fetched with that token and certificate, through the forward.
      expect(seen.source).toEqual({ bearer: "Bearer afkmac.env-test", cn: `afk-mac:${MAC}` });
      expect(forwarded.every((u) => u === "/ws/mac-forward/job-env-0002/environment/8443")).toBe(true);
      // It runs pointed at the door by name, through this Mac's side of the bridge, trusting the door's CA alone.
      const env = JSON.parse(readFileSync(seenFile, "utf8")) as Record<string, string>;
      expect(env.AFK_COORDINATOR_URL).toMatch(new RegExp(`^https://${ENV_HOST.replace(/\./g, "\\.")}:\\d+$`));
      expect(env.AFK_MAC_ROLES).toBe("vm,simulator");
      expect(readFileSync(env.AFK_MAC_TOKEN_FILE, "utf8")).toBe("afkmac.env-test");
      expect((statSyncMode(env.AFK_MAC_TOKEN_FILE) & 0o077)).toBe(0);
      expect(readFileSync(env.NODE_EXTRA_CA_CERTS, "utf8").trim()).toBe(ca.trim());
      expect(env.GIT_SSL_CAINFO).toBe(env.NODE_EXTRA_CA_CERTS);
      const pem = readFileSync(path.join(env.AFK_HOME, "mac-agent", "door", "identity.pem"), "utf8");
      expect(pem).toMatch(/PRIVATE KEY[\s\S]*BEGIN CERTIFICATE/);
      // The code went in on stdin and is gone from the agent's environment; the VM's hosts name the door.
      expect(env.AFK_ENV_CODE).toBeUndefined();
      expect(JSON.stringify(env)).not.toContain(CODE);
      expect(readFileSync(path.join(state, "log"), "utf8")).not.toContain(CODE);
      expect(readFileSync(path.join(state, "hosts"), "utf8")).toMatch(new RegExp(`^127\\.0\\.0\\.1 ${ENV_HOST.replace(/\./g, "\\.")}$`, "m"));
    } finally {
      await a.jobs.get("job-env-0002")?.stop();
      await ran;
      door.close();
      side.close();
    }
    // Stopped, its VM is deleted and the job reads cancelled.
    expect(reports.at(-1)).toMatchObject({ jobId: "job-env-0002", state: "cancelled" });
    expect(readdirSync(path.join(state, "vms"))).toEqual(["afk-xcode-26.5"]);
    expect(readFileSync(path.join(state, "log"), "utf8")).toMatch(/^delete afk-job-job-env-0002$/m);
    expect(String(reports.at(-1)!.log)).toMatch(/▸ a VM from afk-xcode-26.5[\s\S]*do-afk-1683's door[\s\S]*joined https:\/\/afk-machines\.do-afk-1683\.svc:\d+ as afk-mac:[\s\S]*▸ VM deleted/);
  }, 60_000);
});

function statSyncMode(p: string): number {
  return statSync(p).mode;
}

describe("a VM's egress by name (AFK-2502)", () => {
  const list = { allow: ["registry.npmjs.org", "*.apple.com", "example.com:8443"], refuse: ["hub.example.org"] };

  it("reaches a name on the list at its port, and refuses addresses, local names, the hub's domains and the rest", () => {
    expect(runner.egressRefusal(list, "registry.npmjs.org", 443)).toBeNull();
    expect(runner.egressRefusal(list, "Registry.NPMjs.org.", 80)).toBeNull();
    expect(runner.egressRefusal(list, "swcdn.apple.com", 443)).toBeNull();
    expect(runner.egressRefusal(list, "a.b.apple.com", 443)).toBeNull();
    expect(runner.egressRefusal(list, "apple.com", 443)).toBe("not on the list");
    expect(runner.egressRefusal(list, "example.com", 8443)).toBeNull();
    expect(runner.egressRefusal(list, "example.com", 443)).toBe("not at that port");
    expect(runner.egressRefusal(list, "registry.npmjs.org", 22)).toBe("not at that port");
    expect(runner.egressRefusal(list, "evil.example.net", 443)).toBe("not on the list");
    expect(runner.egressRefusal(list, "registry.npmjs.org.evil.example.net", 443)).toBe("not on the list");
    expect(runner.egressRefusal(list, "104.16.0.1", 443)).toBe("an address, not a name");
    expect(runner.egressRefusal(list, "[::1]", 443)).toBe("an address, not a name");
    expect(runner.egressRefusal(list, "metadata", 80)).toBe("not a public name");
    expect(runner.egressRefusal(list, "afk-cell.svc.cluster.local", 443)).toBe("not a public name");
    expect(runner.egressRefusal({ ...list, allow: [...list.allow, "*.example.org"] }, "machines.hub.example.org", 443)).toBe("afk's own");
  });

  it("connects only where every address a name resolves to is public", async () => {
    const fake = (addrs: { address: string; family: number }[]) => async () => addrs;
    expect(await runner.resolvePublic("x.example", fake([{ address: "104.16.0.1", family: 4 }, { address: "2606:4700::1", family: 6 }]))).toEqual({ address: "104.16.0.1" });
    for (const a of ["127.0.0.1", "10.1.2.3", "169.254.169.254", "100.100.1.1", "192.168.64.1", "0.0.0.0", "198.18.0.1"]) {
      expect(await runner.resolvePublic("x.example", fake([{ address: "104.16.0.1", family: 4 }, { address: a, family: 4 }]))).toEqual({ refused: `resolves to ${a}, not the internet` });
    }
    for (const a of ["::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "2002:a00:1::1", "64:ff9b::a00:1"]) expect(await runner.resolvePublic("x.example", fake([{ address: a, family: 6 }]))).toMatchObject({ refused: expect.stringMatching(/not the internet/) });
    expect(await runner.resolvePublic("x.example", async () => Promise.reject(new Error("ENOTFOUND")))).toEqual({ refused: "no such name" });
  });

  it("refuses the hub's hostnames and the coordinator's, each with its parent where that is the hub's own, as cell-agent's hubDomains does", () => {
    // hubDomains(["machines.board.example.com", "afk.example.com"]) in cell-agent/gateway.mts, which this suite can't import.
    expect(agent.withOwnHosts(["afk.example.com", "machines.board.example.com"], "https://machines.board.example.com")).toEqual(["afk.example.com", "machines.board.example.com", "board.example.com"]);
    expect(agent.withOwnHosts([], "http://127.0.0.1:2350")).toEqual([]);
    expect(agent.withOwnHosts(["Join.Board.Example.com."], "not a url")).toEqual(["join.board.example.com", "board.example.com"]);
  });

  it("takes a list only as the hub sends it", () => {
    expect(() => runner.checkEgress(undefined)).toThrow(/from the hub/);
    expect(() => runner.checkEgress({ allow: ["a b"], refuse: [] })).toThrow(/not a host/);
    expect(() => runner.checkEgress({ allow: [], refuse: ["*.x"] })).toThrow(/not a domain/);
    expect(runner.checkEgress({ allow: ["X.Example.COM."], refuse: [] })).toEqual({ allow: ["x.example.com"], refuse: [] });
  });

  it("takes a list of any count the request line holds, and one past it is refused in words naming the count, before it is sent (AFK-8995)", async () => {
    const hosts = (n: number, len: number) => Array.from({ length: n }, (_, i) => `${String(i).padStart(len - 12, "h")}.example.com`);
    // Past the 2,000 hosts and 50 refused domains the runner once took.
    const many = { allow: hosts(2500, 40), refuse: hosts(60, 20) };
    expect(runner.checkEgress(many).allow).toHaveLength(2500);
    expect(agent.vmRequestRefusal({ verb: "run", job: "0123abcd-ef", egress: many }, JSON.stringify({ verb: "run", job: "0123abcd-ef", egress: many }).length)).toBeNull();
    const tooMany = { allow: hosts(5000, 250), refuse: [] };
    await expect(agent.askVm({ verb: "run", job: "0123abcd-ef", egress: tooMany }).answer).rejects.toThrow(
      /^the VM's egress list is 5000 hosts and 0 refused domains, \d+ characters as a request, past the 1048576 the VM runner takes in one: the product's allow-list and its siblings' make most of it$/,
    );
    // A line past it that reaches the runner anyway is answered in words, not cut off.
    const { connect } = await import("node:net");
    const said = await new Promise<string>((resolve) => {
      const c = connect(runner.VM_SOCKET);
      let got = "";
      c.setEncoding("utf8");
      c.on("data", (d: string) => (got += d));
      c.on("close", () => resolve(got));
      c.on("error", () => resolve(got));
      c.on("connect", () => c.write("x".repeat(runner.VM_REQUEST_MAX + 10)));
    });
    expect(JSON.parse(said)).toEqual({ error: "a request is one JSON line of at most 1048576 characters, and this one ran past it" });
  });

  const hasCurl = spawnSync("curl", ["--version"]).status === 0;
  it.skipIf(!hasGit || !hasCurl)("lets a VM's build reach a listed host through its proxy, plain and tunnelled, and refuses another by name, the hub's included", async () => {
    // The listed host is a server on this machine, which the stood-in lookup leads to.
    const upstream = createHttpServer((req, res) => res.end(`hello from ${req.url}\n`));
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const port = (upstream.address() as { port: number }).port;
    const resolve = runner.vmNet.resolve;
    const looked: string[] = [];
    runner.vmNet.resolve = async (name: string) => {
      looked.push(name);
      return name === "registry.example.org" ? { address: "127.0.0.1" } : resolve(name);
    };
    try {
      const work = path.join(root, `author-egress`);
      const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
      mkdirSync(work, { recursive: true });
      execFileSync("git", ["-C", work, "init", "-q"]);
      writeFileSync(path.join(work, "one.txt"), "one\n");
      execFileSync("git", ["-C", work, "add", "."]);
      execFileSync("git", ["-C", work, "commit", "-qm", "one"], { env });
      execFileSync("git", ["clone", "-q", "--bare", work, `${work}.git`]);
      const sha = execFileSync("git", ["-C", `${work}.git`, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      const a = new Agent({ coordinator: "https://machines.hub.example.org", token: "afkmac.test" }, path.join(__dirname, "agent.mts"));
      asHelperMac(a);
      a.vm = { images: [{ name: "afk-xcode-26.5", xcode: "26.5" }], problem: null };
      a.fetchCommit = async () => ({ bare: `${work}.git`, sha });
      const fenced: { ip: string; ports: number[] }[][] = [];
      a.fenceVms = async () => {
        fenced.push([...a.vmFences.values()]);
      };
      const reports: Record<string, unknown>[] = [];
      a.api = async (route: string, body: unknown) => {
        if (route === "/api/macs/agent/report") reports.push(body as Record<string, unknown>);
        return {};
      };
      rmSync(path.join(state, "networksetup.log"), { force: true });
      const out = (f: string) => `"$HOME/${f}"`;
      await a.build({
        id: "job-vm-egress1",
        kind: "build",
        spec: {
          repo: { slug: "acme", name: "app", remotePath: "/git/acme/app.git" },
          ref: "main",
          scheme: "App",
          egress: { allow: [`registry.example.org:${port}`, "*.example.org"], refuse: [] },
          steps: [
            `env > ${out("egress-env.txt")}`,
            `curl -sS --max-time 10 http://registry.example.org:${port}/plain > ${out("reached.txt")}`,
            `curl -sS --max-time 10 -p http://registry.example.org:${port}/tunnel >> ${out("reached.txt")}`,
            `curl -s -o /dev/null -w '%{http_code}' --max-time 10 http://elsewhere.example.com/ > ${out("refused.txt")}; echo >> ${out("refused.txt")}`,
            `curl -s -o /dev/null --max-time 10 -p https://hub.example.org/ ; echo "connect $?" >> ${out("refused.txt")}`,
          ],
        },
      } as unknown as MacRunJob);
      const last = reports.at(-1)!;
      expect(last).toMatchObject({ jobId: "job-vm-egress1", state: "done" });
      // Its proxy is in its environment, its system proxy is set, and its anchor passes the proxy's port alone.
      const seen = readFileSync(path.join(state, "home", "egress-env.txt"), "utf8");
      // The port the runner answered its proxy bound, as the agent says it.
      const proxyPort = /out through 127\.0\.0\.1:(\d+) by name/.exec(String(last.log))?.[1];
      expect(Number(proxyPort)).toBeGreaterThan(0);
      expect(seen).toMatch(new RegExp(`^HTTPS_PROXY=http://127\\.0\\.0\\.1:${proxyPort}$`, "m"));
      expect(seen).toMatch(/^NO_PROXY=localhost,127\.0\.0\.1,::1,127\.0\.0\.1$/m);
      expect(seen).toMatch(/^NODE_USE_ENV_PROXY=1$/m);
      expect(readFileSync(path.join(state, "networksetup.log"), "utf8")).toContain(`-setsecurewebproxy Ethernet 127.0.0.1 ${proxyPort} off`);
      expect(fenced[0]).toEqual([{ ip: "127.0.0.1", ports: [Number(proxyPort)] }]);
      expect(fenced.at(-1)).toEqual([]);
      // Reached plain and through a tunnel; refused by name, with the agent's own coordinator's domain refused whatever the list says.
      expect(readFileSync(path.join(state, "home", "reached.txt"), "utf8")).toBe("hello from /plain\nhello from /tunnel\n");
      expect(readFileSync(path.join(state, "home", "refused.txt"), "utf8")).toBe("403\nconnect 56\n");
      expect(looked).toEqual(["registry.example.org", "registry.example.org"]);
      const result = last.result as { egress: { reached: Record<string, number>; refused: Record<string, number> } };
      expect(result.egress).toEqual({ reached: { [`registry.example.org:${port}`]: 2 }, refused: { "elsewhere.example.com:80": 1, "hub.example.org:443": 1 } });
      const log = String(last.log);
      expect(log).toContain(`egress: reached registry.example.org:${port}`);
      expect(log).toContain("egress: refused elsewhere.example.com:80, not on the list");
      expect(log).toContain("egress: refused hub.example.org:443, afk's own");
    } finally {
      runner.vmNet.resolve = resolve;
      upstream.close();
    }
  });

  it.skipIf(!hasGit)("runs nothing in a VM the hub sent no list for", async () => {
    const reports: Record<string, unknown>[] = [];
    const a = new Agent({ coordinator: "http://127.0.0.1:1", token: "afkmac.test" }, path.join(__dirname, "agent.mts"));
    asHelperMac(a);
    a.vm = { images: [{ name: "afk-xcode-26.5", xcode: "26.5" }], problem: null };
    a.fetchCommit = async () => ({ bare: "/nowhere", sha: "0".repeat(40) });
    a.api = async (route: string, body: unknown) => {
      if (route === "/api/macs/agent/report") reports.push(body as Record<string, unknown>);
      return {};
    };
    a.fenceVms = async () => {};
    await a.build({ id: "job-vm-egress2", kind: "build", spec: { repo: { slug: "acme", name: "app", remotePath: "/git/acme/app.git" }, ref: "main", scheme: "App" } } as unknown as MacRunJob);
    expect(reports.at(-1)).toMatchObject({ state: "failed", error: "the hub sent no egress list for this job, so it can't run in a VM" });
    expect(readdirSync(path.join(state, "vms"))).toEqual(["afk-xcode-26.5"]);
  });
});

describe("what a VM brings out (AFK-1682)", () => {
  it("is unpacked only as a real folder of its name, from a plain file, never through a link", async () => {
    const made = path.join(root, "made");
    mkdirSync(path.join(made, "App.app"), { recursive: true });
    writeFileSync(path.join(made, "App.app", "Info.plist"), "<plist/>");
    const token = path.join(root, "agent-token");
    writeFileSync(token, "afkmac.secret");
    symlinkSync(token, path.join(made, "Evil.app"));
    const out = path.join(root, "out");
    mkdirSync(out, { recursive: true });
    execFileSync("tar", ["-cf", path.join(out, "good.tar"), "-C", made, "App.app"]);
    execFileSync("tar", ["-cf", path.join(out, "evil.tar"), "-C", made, "Evil.app"]);
    symlinkSync(token, path.join(out, "linked.tar"));
    const into = path.join(root, "kept");
    expect(await agent.unpackOut(path.join(out, "good.tar"), "App.app", into)).toBe(path.join(into, "App.app"));
    await expect(agent.unpackOut(path.join(out, "evil.tar"), "Evil.app", into)).rejects.toThrow(/as a link, not a folder/);
    expect(existsSync(path.join(into, "Evil.app"))).toBe(false);
    await expect(agent.unpackOut(path.join(out, "linked.tar"), "App.app", into)).rejects.toThrow(/is a link, so it is not read|EMLINK|not a file/);
    await expect(agent.unpackOut(path.join(out, "good.tar"), "../x", into)).rejects.toThrow(/not a name/);
  });
});

describe("the fd a VM's tar is read from (AFK-2719)", () => {
  // In a child whose one thread-pool thread a pbkdf2 holds, so the stream's first read is still queued when a tar that
  // reads nothing has gone: closed under it, the fd met EBADF, uncaught, or EAGAIN where a later open took its number.
  it("is closed only once no read of it is in flight, however soon tar goes", () => {
    const made = path.join(root, "made-fd");
    mkdirSync(path.join(made, "App.app"), { recursive: true });
    writeFileSync(path.join(made, "App.app", "Info.plist"), "<plist/>");
    const tar = path.join(root, "fd.tar");
    execFileSync("tar", ["-cf", tar, "-C", made, "App.app"]);
    const script = `
      const { pbkdf2 } = await import("node:crypto");
      const a = await import(${JSON.stringify(path.join(__dirname, "agent.mts"))});
      const said = [];
      process.on("uncaughtException", (e) => said.push("uncaught " + e.code));
      const busy = new Promise((resolve) => pbkdf2("x", "y", 5_000_000, 32, "sha256", resolve));
      try { await a.unpackOut(${JSON.stringify(tar)}, "App.app", ${JSON.stringify(path.join(root, "kept-fd"))}, "dir", "/usr/bin/true"); said.push("unpacked"); } catch (e) { said.push(e.code ?? e.message); }
      await busy;
      await new Promise((resolve) => setTimeout(resolve, 100));
      console.log(JSON.stringify(said));`;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 12_000, env: { ...process.env, AFK_HOME: path.join(root, "home-fd"), UV_THREADPOOL_SIZE: "1" } });
    expect(child.signal, child.stderr).toBeNull();
    expect(child.status, child.stderr).toBe(0);
    // The tar that reads nothing leaves nothing to keep, and nothing else is said.
    expect(JSON.parse(child.stdout.trim().split("\n").at(-1)!)).toEqual(["ENOENT"]);
  });
});

describe("links in what a VM brings out (AFK-1682)", () => {
  it("are refused wherever one leads out of it, since the host reads and signs inside it", async () => {
    const made = path.join(root, "made-links");
    const app = path.join(made, "Linked.app");
    mkdirSync(app, { recursive: true });
    symlinkSync("/etc/hosts", path.join(app, "Info.plist"));
    const out = path.join(root, "out-links");
    mkdirSync(out, { recursive: true });
    execFileSync("tar", ["-cf", path.join(out, "linked-plist.tar"), "-C", made, "Linked.app"]);
    const into = path.join(root, "kept-links");
    await expect(agent.unpackOut(path.join(out, "linked-plist.tar"), "Linked.app", into)).rejects.toThrow(/a link out of itself \(Info.plist\)/);
    expect(existsSync(path.join(into, "Linked.app"))).toBe(false);

    // A directory link out, and one that climbs out by `..`.
    rmSync(path.join(app, "Info.plist"));
    writeFileSync(path.join(app, "Info.plist"), "<plist/>");
    mkdirSync(path.join(root, "elsewhere"), { recursive: true });
    symlinkSync(path.join(root, "elsewhere"), path.join(app, "_CodeSignature"));
    expect(agent.linkOutOf(app)).toBe(path.join(app, "_CodeSignature"));
    rmSync(path.join(app, "_CodeSignature"));
    mkdirSync(path.join(app, "Frameworks"));
    symlinkSync("../../elsewhere", path.join(app, "Frameworks", "Up"));
    expect(agent.linkOutOf(app)).toBe(path.join(app, "Frameworks", "Up"));
    // A link that stays inside is kept, as a macOS framework's Versions/Current is.
    rmSync(path.join(app, "Frameworks", "Up"));
    symlinkSync("../Info.plist", path.join(app, "Frameworks", "Current"));
    expect(agent.linkOutOf(app)).toBeNull();

    // A chain stays inside by its text and leads out as the kernel walks it: `s -> .`, then s/s/…/../../…/etc/hosts.
    const chained = path.join(made, "Chained.app");
    mkdirSync(chained);
    symlinkSync(".", path.join(chained, "s"));
    const depth = path.relative("/", chained).split(path.sep).length + 12;
    symlinkSync(`${"s/".repeat(12)}${"../".repeat(depth)}etc/hosts`, path.join(chained, "Info.plist"));
    expect(readFileSync(path.join(chained, "Info.plist"), "utf8")).toBe(readFileSync("/etc/hosts", "utf8"));
    expect(agent.linkOutOf(chained)).toBe(path.join(chained, "Info.plist"));
    execFileSync("tar", ["-cf", path.join(out, "chained.tar"), "-C", made, "Chained.app"]);
    await expect(agent.unpackOut(path.join(out, "chained.tar"), "Chained.app", into)).rejects.toThrow(/a link out of itself \(Info.plist\)/);
    expect(existsSync(path.join(into, "Chained.app"))).toBe(false);

    // A link to nothing is refused too: what it names could be made later.
    rmSync(path.join(chained, "Info.plist"));
    symlinkSync("missing", path.join(chained, "Info.plist"));
    expect(agent.linkOutOf(chained)).toBe(path.join(chained, "Info.plist"));
  });
});

describe("the VM host's pieces (AFK-1682)", () => {
  it("picks the image with the job's Xcode, else its Mac's default one's, never a newer major's unasked, and offers every image to placement, the host's own Xcode's too (AFK-5063)", () => {
    const images = [{ name: "afk-xcode-26.5", xcode: "26.5" }, { name: "afk-xcode-26.10", xcode: "26.10" }];
    // The rented Mac once it has 27 beside 26 (AFK-15312), as its runner lists them.
    const both = ["26.4.1", "26.5", "27", "27.2"].map((xcode) => ({ name: `afk-xcode-${xcode}`, xcode }));
    const picked = (of: typeof images, want: string | undefined, own: string | null) => agent.imageFor(of, want, own)?.xcode ?? null;
    expect({
      named: picked(images, "26.5", null),
      newest: picked(images, undefined, null),
      missing: picked(images, "27", "26.5"),
      unnamed: picked(both, undefined, "26.5"),
      major: picked(both, "26", "26.5"),
      older: picked(both, "26.4.1", "26.5"),
      newer: picked(both, "27", "26.5"),
      ownOlder: picked(both, undefined, "26.4.1"),
      // A default with no image of its own: the newest of its major, else the newest there is.
      ownMajor: picked(both, undefined, "26.6"),
      noneOfMajor: picked(both, undefined, "25.1"),
    }).toEqual({ named: "26.5", newest: "26.10", missing: null, unnamed: "26.5", major: "26.5", older: "26.4.1", newer: "27.2", ownOlder: "26.4.1", ownMajor: "26.5", noneOfMajor: "27.2" });
    expect(agent.withImages([{ version: "26.5", path: "/Applications/Xcode.app", selected: true }], images)).toEqual([
      { version: "26.5", path: "/Applications/Xcode.app", selected: true },
      { version: "26.5", path: "tart:afk-xcode-26.5", selected: false },
      { version: "26.10", path: "tart:afk-xcode-26.10", selected: false },
    ]);
  });

  it("listens for a VM's forwards on the host's side of its bridge, and nowhere else", () => {
    const ifs = {
      lo0: [{ address: "127.0.0.1", family: "IPv4", netmask: "255.0.0.0" }],
      en0: [{ address: "10.0.0.5", family: "IPv4", netmask: "255.255.255.0" }],
      bridge100: [{ address: "192.168.64.1", family: "IPv4", netmask: "255.255.255.0" }],
    };
    expect(runner.bridgeAddressFor("192.168.64.7", ifs)).toBe("192.168.64.1");
    expect(runner.bridgeAddressFor("172.20.0.9", ifs)).toBeNull();
    expect(agent.forwardEnv([{ service: "postgres", port: 5432, localPort: 50001 }], "192.168.64.1")).toEqual({
      POSTGRES_HOST: "192.168.64.1",
      POSTGRES_PORT: "50001",
      POSTGRES_PORT_5432: "50001",
    });
  });

  it("signs with the profile for the app's bundle id, a wildcard covering it, or the only one", () => {
    const p = (bundleId: string | null) => ({ uuid: bundleId ?? "none", name: bundleId ?? "none", bundleId });
    expect(agent.profileFor([p("com.example.till"), p("com.example.*")], "com.example.till")?.uuid).toBe("com.example.till");
    expect(agent.profileFor([p("com.example.web"), p("com.example.*")], "com.example.till")?.uuid).toBe("com.example.*");
    expect(agent.profileFor([p("com.other.app")], "com.example.till")?.uuid).toBe("com.other.app");
    expect(agent.profileFor([p("com.other.app"), p("org.x")], "com.example.till")).toBeNull();
  });

  it("fences the VMs off everything but DHCP and each job's own proxy and forwards, DNS and the internet included (AFK-2502)", () => {
    const rules = helper.vmAnchorRules([{ ip: "192.168.64.7", ports: [3128, 50001] }]).trim().split("\n");
    expect(rules).toEqual([
      "pass in quick on bridge100 proto udp from any port 68 to any port 67 keep state",
      "pass in quick on bridge100 proto tcp from 192.168.64.7 to (bridge100) port { 3128 50001 } keep state",
      "block drop in quick on bridge100 all",
    ]);
    // With no job, nothing passes but DHCP: no DNS, and no way out.
    expect(helper.vmAnchorRules([]).trim().split("\n")).toEqual(["pass in quick on bridge100 proto udp from any port 68 to any port 67 keep state", "block drop in quick on bridge100 all"]);
  });

  it("takes only a NAT's addresses and high ports in a fence", async () => {
    expect(() => helper.checkVmIp("8.8.8.8")).toThrow(/not a NAT's/);
    expect(() => helper.checkVmIp("192.168.64.7/24")).toThrow(/IPv4 address/);
    await expect(helper.answer({ verb: "vmfence", jobs: [{ ip: "192.168.64.7", ports: [22] }] })).rejects.toThrow(/not a port above 1023/);
    await expect(helper.answer({ verb: "vmfence", jobs: Array(9).fill({ ip: "192.168.64.7", ports: [] }) })).rejects.toThrow(/at most 8/);
  });
});

describe("the app in a VM's archive (AFK-2503)", () => {
  const plutil = existsSync("/usr/bin/plutil");
  const archive = (applicationPath: string, made = "App.app") => {
    const a = path.join(mkdtempSync(path.join(root, "xcarchive-")), "app.xcarchive");
    mkdirSync(path.join(a, "Products", "Applications", made), { recursive: true });
    execFileSync("/usr/bin/plutil", ["-create", "xml1", path.join(a, "Info.plist")]);
    execFileSync("/usr/bin/plutil", ["-insert", "ApplicationProperties", "-dictionary", path.join(a, "Info.plist")]);
    execFileSync("/usr/bin/plutil", ["-insert", "ApplicationProperties.ApplicationPath", "-string", applicationPath, path.join(a, "Info.plist")]);
    return a;
  };
  it.skipIf(!plutil)("is the one its Info.plist names under Products/Applications, and nowhere a VM chose beyond it", async () => {
    const good = archive("Applications/App.app");
    expect(await agent.archivedApp(good)).toBe(path.join(good, "Products", "Applications", "App.app"));
    await expect(agent.archivedApp(archive("Applications/../../x.app"))).rejects.toThrow(/not Applications\/<name>.app/);
    await expect(agent.archivedApp(archive("/etc/x.app"))).rejects.toThrow(/not Applications\/<name>.app/);
    await expect(agent.archivedApp(archive("Applications/Other.app"))).rejects.toThrow(/holds no Other.app/);
  });
});

describe("a profile's plist (AFK-1682)", () => {
  it("comes out of its envelope by openssl, which touches no keychain, never by security cms", () => {
    expect(agent.decodeProfileArgs("/x/p.mobileprovision", "/x/p.plist")).toEqual(["smime", "-verify", "-noverify", "-inform", "DER", "-in", "/x/p.mobileprovision", "-out", "/x/p.plist"]);
    expect(readFileSync(path.join(__dirname, "agent.mts"), "utf8")).not.toMatch(/"cms", "-D"/);
  });
});
