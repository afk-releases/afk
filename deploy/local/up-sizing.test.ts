import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NODE, exe, docker, sandbox, ca, run, calls, percentileOf, kubelet, V137, LOCAL } from "./up.fixture";

// The local sample's sizing (AFK-2673), its percentile (AFK-13820) and the
// VM's swap (AFK-13822), run in the sandbox of up.fixture.ts, as up.test.ts
// runs its stop, start and CA renewal (AFK-14021). Nothing here reaches a
// Docker, a cluster or this checkout's own .state.

// The cell's sessions sized to the VM (AFK-2673), with no Do counted (AFK-11092).
describe("deploy/local's sizing", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // The cell's values, as up.sh wrote them for install.sh (AFK-2673).
  const sizing = (sb: { state: string }, v = readFileSync(path.join(sb.state, "cell-values.yaml"), "utf8")) =>
    ({ budget: v.match(/^sessionBudget: (.*)$/m)?.[1] ?? null, memory: v.match(/^sessions:\n {2}memory: (.*)$/m)?.[1], reserve: v.match(/^ {2}reserve: (.*)$/m)?.[1] });

  // What the node holds beside the sample's own parts, and no Do counted at a size of afk's (AFK-11092).
  it.each([
    ["a 16 GiB, 6-CPU VM", "16732164096 6", "4749Mi", "4.6 GiB for sessions in 15.6 GiB and 6 CPUs"],
    ["a 24 GiB, 8-CPU VM", "25769803776 8", "13368Mi", "13.1 GiB for sessions in 24.0 GiB and 8 CPUs"],
    ["a 40 GiB, 10-CPU VM", "42949672960 10", "29752Mi", "29.1 GiB for sessions in 40.0 GiB and 10 CPUs"],
    ["a 40 GiB, 4-CPU VM", "42949672960 4", "29752Mi", "29.1 GiB for sessions in 40.0 GiB and 4 CPUs"],
  ])("up.sh sizes the cell to %s", (_, vm, memory, line) => {
    const sb = sandbox({ cluster: true, node: true, vm });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh");
    expect(r.status, r.out).toBe(0);
    expect(sizing(sb)).toEqual({ budget: null, memory, reserve: "4096Mi" });
    expect(r.out).toContain(`✓ ${line}, Dos at their learned sizes, keeping 4.0 GiB for roles, Verifies and checks`);
  });

  it("up.sh counts no Do at a size of its own: its sizing names no Do's figure", () => {
    const sizer = readFileSync(path.join(LOCAL, "up.sh"), "utf8");
    const py = sizer.slice(sizer.indexOf("BASE_MIB, CONVERSATION_MIB"), sizer.indexOf("def take_out"));
    expect(py).not.toMatch(/DO_MIB|4608|sessionBudget/);
    expect(readFileSync(path.join(LOCAL, "cells", "local", "values.yaml"), "utf8")).not.toMatch(/^sessionBudget:/m);
  });

  it("up.sh refuses a VM that leaves its sessions less than one conversation, saying how big to make it", () => {
    const sb = sandbox({ cluster: true, node: true, vm: "8589934592 6" });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh");
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("8.0 GiB leaves the cell's sessions 0 MiB beside the sample's own 10.9 GiB, less than one conversation's 1536 MiB: give the VM at least 16 GiB");
    expect(r.out).not.toContain("Traceback");
  });

  it("up.sh sizes the cell to AFK_LOCAL_MEMORY_GIB and AFK_LOCAL_CPUS where they're set", () => {
    const sb = sandbox({ cluster: true, node: true, vm: "42949672960 10" });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh", [], { AFK_LOCAL_MEMORY_GIB: "24", AFK_LOCAL_CPUS: "8" });
    expect(r.status, r.out).toBe(0);
    expect(sizing(sb)).toEqual({ budget: null, memory: "13368Mi", reserve: "4096Mi" });
    expect(r.out).toContain("✓ 13.1 GiB for sessions in 24.0 GiB and 8 CPUs, Dos at their learned sizes, keeping 4.0 GiB for roles, Verifies and checks");
  });
});

// A Do here asks its product's median use (AFK-13820), or what
// AFK_LOCAL_LEARNED_PERCENTILE names, for this run alone.
describe("deploy/local's percentile", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("up.sh sizes the cell's Dos at the median, or at the percentile AFK_LOCAL_LEARNED_PERCENTILE names for that run", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    expect(run(sb, "up.sh").status).toBe(0);
    expect(percentileOf(sb)).toBe("50");
    const r = run(sb, "up.sh", [], { AFK_LOCAL_LEARNED_PERCENTILE: "75" });
    expect(r.status, r.out).toBe(0);
    expect(percentileOf(sb)).toBe("75");
    expect(run(sb, "up.sh", [], { AFK_LOCAL_LEARNED_PERCENTILE: "099" }).status).toBe(0);
    expect(percentileOf(sb)).toBe("99");
    expect(run(sb, "up.sh").status).toBe(0);
    expect(percentileOf(sb)).toBe("50");
  });

  it.each(["49", "100", "62.5", "p50", "-60"])("up.sh refuses an AFK_LOCAL_LEARNED_PERCENTILE of %s before its first step", (percentile) => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    const r = run(sb, "up.sh", [], { AFK_LOCAL_LEARNED_PERCENTILE: percentile });
    expect(r.status).toBe(2);
    expect(r.out).toContain(`AFK_LOCAL_LEARNED_PERCENTILE is a whole number from 50 to 99: not ${percentile}`);
    expect(r.out).not.toContain("== ");
    expect(existsSync(path.join(sb.state, "cell-values.yaml"))).toBe(false);
  });

  it("up.sh --start reads no AFK_LOCAL_LEARNED_PERCENTILE, keeping the percentile the last run set", () => {
    const sb = sandbox({ cluster: true, node: true });
    dir = sb.dir;
    ca(sb, 300);
    expect(run(sb, "up.sh", [], { AFK_LOCAL_LEARNED_PERCENTILE: "75" }).status).toBe(0);
    const r = run(sb, "up.sh", ["--start"], { AFK_LOCAL_LEARNED_PERCENTILE: "p50" });
    expect(r.status, r.out).toBe(0);
    expect(percentileOf(sb)).toBe("75");
  });
});

// The swap up.sh gives Docker's VM (AFK-13822).
describe("deploy/local: the VM's swap", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const COLIMA = "unix:///Users/fixture/.colima/afk-local/docker.sock";
  const swapRuns = (sb: { calls: string }) => calls(sb).filter((c) => c.startsWith("docker run") && c.includes("afk-local-swap:/swap"));
  const madeAt = (sb: { dir: string }) => readFileSync(path.join(sb.dir, "swap-gib"), "utf8").trim();
  const vmSwap = (sb: { state: string }) => path.join(sb.state, "vm-swap");

  it("on a Colima VM with none, makes half Docker's memory of it, encrypted, before the cluster, and the kubelet takes LimitedSwap", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    writeFileSync(path.join(sb.dir, "docker-host"), COLIMA);
    const r = run(sb, "up.sh", [], { AFK_LOCAL_NODE_IMAGE: V137 });
    const all = calls(sb);
    expect({
      runs: swapRuns(sb).length,
      madeAt: madeAt(sb),
      recorded: readFileSync(vmSwap(sb), "utf8").trim(),
      beforeCluster: all.findIndex((c) => c.includes("afk-local-swap:/swap")) < all.findIndex((c) => c.startsWith("kind create")),
      memorySwap: kubelet(sb).memorySwap,
    }).toEqual({ runs: 1, madeAt: String(Math.floor(16732164096 / 2 ** 31)), recorded: "7", beforeCluster: true, memorySwap: { swapBehavior: "LimitedSwap" } });
    expect(swapRuns(sb)[0]).toContain(`--privileged -v /dev:/dev -v afk-local-swap:/swap --entrypoint bash ${V137}`);
    expect(r.out).toContain("✓ 7 GiB of swap in Docker's VM, encrypted with a key made for this boot");
  });

  it("on Docker named by DOCKER_HOST under ~/.colima, does the same", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    run(sb, "up.sh", [], { AFK_LOCAL_NODE_IMAGE: V137, DOCKER_HOST: COLIMA });
    expect(madeAt(sb)).toBe("7");
    expect(kubelet(sb).memorySwap).toEqual({ swapBehavior: "LimitedSwap" });
  });

  it("on any other Docker, adds none unless AFK_LOCAL_SWAP_GIB names some, and keeps NoSwap", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    run(sb, "up.sh", [], { AFK_LOCAL_NODE_IMAGE: V137 });
    expect(swapRuns(sb)).toEqual([]);
    expect(existsSync(vmSwap(sb))).toBe(false);
    expect(kubelet(sb).memorySwap).toEqual({ swapBehavior: "NoSwap" });
  });

  it("makes none under the plain kubelet, which takes none, even on a Colima VM", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    writeFileSync(path.join(sb.dir, "docker-host"), COLIMA);
    run(sb, "up.sh", [], { AFK_LOCAL_NODE_IMAGE: V137, AFK_LOCAL_KUBELET: "plain", AFK_LOCAL_SWAP_GIB: "4" });
    expect(swapRuns(sb)).toEqual([]);
    expect(existsSync(vmSwap(sb))).toBe(false);
  });

  it("makes the size AFK_LOCAL_SWAP_GIB names, on any Docker", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    run(sb, "up.sh", [], { AFK_LOCAL_NODE_IMAGE: V137, AFK_LOCAL_SWAP_GIB: "4" });
    expect(madeAt(sb)).toBe("4");
    expect(kubelet(sb).memorySwap).toEqual({ swapBehavior: "LimitedSwap" });
  });

  it("=0 makes none on a Colima VM, and keeps NoSwap", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    writeFileSync(path.join(sb.dir, "docker-host"), COLIMA);
    run(sb, "up.sh", [], { AFK_LOCAL_NODE_IMAGE: V137, AFK_LOCAL_SWAP_GIB: "0" });
    expect(swapRuns(sb)).toEqual([]);
    expect(kubelet(sb).memorySwap).toEqual({ swapBehavior: "NoSwap" });
  });

  it("where none can be added, says so with the VM's reason, keeps NoSwap and still makes the cluster", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    writeFileSync(path.join(sb.dir, "docker-host"), COLIMA);
    writeFileSync(path.join(sb.dir, "swap-fails"), "");
    const r = run(sb, "up.sh", [], { AFK_LOCAL_NODE_IMAGE: V137 });
    expect(r.out).toContain("Docker's VM has no swap, and up.sh couldn't add any: losetup: /swap/swap: failed to set up loop device");
    expect({
      recorded: existsSync(vmSwap(sb)),
      memorySwap: kubelet(sb).memorySwap,
      clusters: calls(sb).filter((c) => c.startsWith("kind create")).length,
    }).toEqual({ recorded: false, memorySwap: { swapBehavior: "NoSwap" }, clusters: 1 });
  });

  it("leaves a VM with swap of its own as it is, records nothing to remake, and takes LimitedSwap", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    writeFileSync(path.join(sb.dir, "docker-host"), COLIMA);
    writeFileSync(path.join(sb.dir, "own-swap"), "");
    const r = run(sb, "up.sh", [], { AFK_LOCAL_NODE_IMAGE: V137 });
    expect(r.out).not.toContain("swap in Docker's VM");
    expect(existsSync(vmSwap(sb))).toBe(false);
    expect(kubelet(sb).memorySwap).toEqual({ swapBehavior: "LimitedSwap" });
  });

  it.each([["--start", ["--start"]], ["a rerun of up.sh", []]])("%s makes it again, at the size it was made with, before the node starts", (_, args) => {
    const sb = sandbox({ cluster: true, node: false });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(vmSwap(sb), "6\n");
    const r = run(sb, "up.sh", args as string[]);
    expect(r.status, r.out).toBe(0);
    expect(madeAt(sb)).toBe("6");
    const all = calls(sb);
    expect(all.findIndex((c) => c.includes("afk-local-swap:/swap"))).toBeLessThan(all.indexOf(`docker start ${NODE}`));
  });

  it("--start makes none where the sample was made without it, whatever the VM", () => {
    const sb = sandbox({ cluster: true, node: false });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.dir, "docker-host"), COLIMA);
    const r = run(sb, "up.sh", ["--start"]);
    expect(r.status, r.out).toBe(0);
    expect(swapRuns(sb)).toEqual([]);
  });

  it("--start with AFK_LOCAL_SWAP_GIB=0 makes none, and none from then on", () => {
    const sb = sandbox({ cluster: true, node: false });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(vmSwap(sb), "6\n");
    const r = run(sb, "up.sh", ["--start"], { AFK_LOCAL_SWAP_GIB: "0" });
    expect(r.status, r.out).toBe(0);
    expect(swapRuns(sb)).toEqual([]);
    expect(existsSync(vmSwap(sb))).toBe(false);
  });

  it("refuses an AFK_LOCAL_SWAP_GIB that isn't a whole number, before its first step", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    const r = run(sb, "up.sh", [], { AFK_LOCAL_SWAP_GIB: "4.5" });
    expect(r.status).toBe(2);
    expect(r.out).toContain("AFK_LOCAL_SWAP_GIB is a whole number of GiB, 0 for none: not 4.5");
    expect(r.out).not.toContain("== ");
  });

  it("down.sh turns it off by the node's image and removes its volume", () => {
    const sb = sandbox({ cluster: true, node: false });
    dir = sb.dir;
    for (const f of ["swap-volume", "node-image"]) writeFileSync(path.join(sb.dir, f), "");
    const r = run(sb, "down.sh");
    expect(r.status, r.out).toBe(0);
    expect(calls(sb).find((c) => c.startsWith("docker run"))).toContain("--privileged -v /dev:/dev -v afk-local-swap:/swap --entrypoint bash 0ddba11");
    expect(r.out).toContain("✓ removed the VM's swap");
    const all = calls(sb);
    expect({ removed: all.includes("docker volume rm afk-local-swap"), beforeImage: all.indexOf("docker volume rm afk-local-swap") < all.indexOf("docker rmi 0ddba11") })
      .toEqual({ removed: true, beforeImage: true });
  });

  it("down.sh keeps the volume and says why where the swap can't come off, and touches none where there is none", () => {
    const sb = sandbox({ cluster: true, node: false });
    dir = sb.dir;
    writeFileSync(path.join(sb.dir, "swap-volume"), "");
    const r = run(sb, "down.sh");
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("kept the VM's swap: it goes at the VM's next boot");
    expect(calls(sb)).not.toContain("docker volume rm afk-local-swap");
    rmSync(path.join(sb.dir, "swap-volume"));
    rmSync(sb.calls);
    expect(run(sb, "down.sh").out).not.toContain("swap");
    expect(calls(sb).filter((c) => c.startsWith("docker run"))).toEqual([]);
  });

  // The script itself, with /proc/swaps and the swap's file written by the
  // case and every command it runs a stand-in that records it. Inside the
  // container, with /dev bind-mounted, /proc/swaps names the swap
  // /mapper/afk-local-swap, as the kind copy's Docker showed (AFK-13822).
  it.each([
    ["/mapper/afk-local-swap", 0, []],
    ["/dev/mapper/afk-local-swap", 0, []],
    ["/dev/dm-0", 0, []],
    ["/swapfile", 3, ["dmsetup remove afk-local-swap"]],
  ])("keeps the swap it made when /proc/swaps names it %s, and makes none past another", (dev, status, removes) => {
    const box = mkdtempSync(path.join(tmpdir(), "vm-swap-"));
    dir = box;
    const bin = path.join(box, "bin");
    for (const c of ["losetup", "fallocate", "chmod", "blockdev", "mkswap", "swapon"]) exe(path.join(bin, c), `echo "${c} $*" >> "${box}/ran"`);
    exe(path.join(bin, "dmsetup"), `echo "dmsetup $*" >> "${box}/ran"\ncase $1 in info) [ "$2" = -c ] && echo "  0"; exit 0 ;; esac`);
    const swaps = dev === "/swapfile" ? "/swapfile                               file\t\t1024\t0\t-2" : `${dev}                  partition\t4194300\t0\t-2`;
    writeFileSync(path.join(box, "swaps"), `Filename\t\t\t\tType\t\tSize\t\tUsed\t\tPriority\n${swaps}\n`);
    const sh = readFileSync(path.join(LOCAL, "up.sh"), "utf8").match(/^VM_SWAP_SH='([^']*)'$/m)![1]
      .replaceAll("/proc/swaps", path.join(box, "swaps")).replace("f=/swap/swap", `f=${box}/swap`);
    const r = spawnSync("bash", ["-c", sh, "vm-swap", "4"], { cwd: box, encoding: "utf8", env: { HOME: box, PATH: `${bin}:${process.env.PATH}`, NODE_ENV: "test" } });
    expect(r.status).toBe(status);
    const ran = existsSync(path.join(box, "ran")) ? readFileSync(path.join(box, "ran"), "utf8").trim().split("\n") : [];
    expect(ran.filter((l) => l.startsWith("dmsetup remove"))).toEqual(removes);
    expect(ran.filter((l) => /^(dmsetup create|swapon|fallocate)/.test(l))).toEqual([]);
  });

  it("feeds the key to dmsetup from a builtin, so it is in no command line and no file", () => {
    const sh = readFileSync(path.join(LOCAL, "up.sh"), "utf8").match(/^VM_SWAP_SH='([^']*)'$/m)![1];
    const keyed = sh.split("\n").filter((l) => l.includes("$key"));
    expect(keyed).toEqual([`printf "0 %s crypt aes-xts-plain64 %s 0 %s 0\\n" "$(blockdev --getsz "$loop")" "$key" "$loop" | dmsetup create --noudevsync "$name"`]);
    expect(sh).toContain('key=$(od -An -tx1 -N64 /dev/urandom | tr -d " \\n")');
  });
});

// The VM's inotify limits up.sh raises for the gateway's replicas (AFK-14078).
describe("deploy/local: the VM's inotify limits", () => {
  let dir = "";
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const COLIMA = "unix:///Users/fixture/.colima/afk-local/docker.sock";
  const limits = (d: string, instances: number, watches: number) => {
    writeFileSync(path.join(d, "max_user_instances"), `${instances}\n`);
    writeFileSync(path.join(d, "max_user_watches"), `${watches}\n`);
  };
  const read = (d: string) => ({
    instances: readFileSync(path.join(d, "max_user_instances"), "utf8").trim(),
    watches: readFileSync(path.join(d, "max_user_watches"), "utf8").trim(),
  });
  const inotifyRuns = (sb: { calls: string }) => calls(sb).filter((c) => c.startsWith("docker run") && c.includes("--entrypoint sh"));

  // The script itself, on a stand-in for /proc/sys/fs/inotify.
  it.each([
    ["raises both where both are lower", [128, 65536], { instances: "1024", watches: "1048576" }, ["max_user_instances 128 1024 raised", "max_user_watches 65536 1048576 raised"]],
    ["leaves both where both are higher", [8192, 2097152], { instances: "8192", watches: "2097152" }, ["max_user_instances 8192 1024 kept", "max_user_watches 2097152 1048576 kept"]],
    ["raises the lower one and leaves the higher one", [128, 2097152], { instances: "1024", watches: "2097152" }, ["max_user_instances 128 1024 raised", "max_user_watches 2097152 1048576 kept"]],
    ["raises the watches and leaves instances at their floor", [1024, 8192], { instances: "1024", watches: "1048576" }, ["max_user_instances 1024 1024 kept", "max_user_watches 8192 1048576 raised"]],
  ])("vm-inotify.sh %s, and never lowers one", (_, [i, w], after, lines) => {
    dir = mkdtempSync(path.join(tmpdir(), "vm-inotify-"));
    limits(dir, i, w);
    const r = spawnSync("sh", [path.join(LOCAL, "vm-inotify.sh"), dir, "1024", "1048576"], { encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    expect(read(dir)).toEqual(after);
    expect(r.stdout.trim().split("\n")).toEqual(lines);
  });

  it("vm-inotify.sh --read names a limit below its floor and changes none", () => {
    dir = mkdtempSync(path.join(tmpdir(), "vm-inotify-"));
    limits(dir, 128, 2097152);
    const r = spawnSync("sh", [path.join(LOCAL, "vm-inotify.sh"), dir, "1024", "1048576", "--read"], { encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    expect(read(dir)).toEqual({ instances: "128", watches: "2097152" });
    expect(r.stdout.trim().split("\n")).toEqual(["max_user_instances 128 1024 below", "max_user_watches 2097152 1048576 kept"]);
  });

  it("on a Colima VM, a new sample raises them in a privileged container before the cluster is made", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    writeFileSync(path.join(sb.dir, "docker-host"), COLIMA);
    limits(path.join(sb.dir, "inotify"), 128, 8192);
    const r = run(sb, "up.sh", [], { AFK_LOCAL_NODE_IMAGE: V137 });
    expect(r.status, r.out).toBe(0);
    const all = calls(sb);
    expect(read(path.join(sb.dir, "inotify"))).toEqual({ instances: "1024", watches: "1048576" });
    expect(inotifyRuns(sb)[0]).toContain(`docker run --rm --privileged --entrypoint sh ${V137} -c`);
    expect(all.findIndex((c) => c.startsWith("docker run") && c.includes("--entrypoint sh"))).toBeLessThan(all.findIndex((c) => c.startsWith("kind create")));
    expect(r.out).toContain("✓ fs.inotify.max_user_instances in Docker's VM raised from 128 to 1024");
    expect(r.out).toContain("✓ fs.inotify.max_user_watches in Docker's VM raised from 8192 to 1048576");
  });

  it.each([["--start", ["--start"]], ["a rerun of up.sh", []]])("%s raises them again before the node starts, on a sample made without swap", (_, args) => {
    const sb = sandbox({ cluster: true, node: false });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.dir, "docker-host"), COLIMA);
    limits(path.join(sb.dir, "inotify"), 128, 8192);
    const r = run(sb, "up.sh", args as string[]);
    expect(r.status, r.out).toBe(0);
    expect(read(path.join(sb.dir, "inotify"))).toEqual({ instances: "1024", watches: "1048576" });
    const all = calls(sb);
    expect(all.findIndex((c) => c.startsWith("docker run") && c.includes("--entrypoint sh"))).toBeLessThan(all.indexOf(`docker start ${NODE}`));
  });

  it.each([["--start", ["--start"]], ["a rerun of up.sh", []]])("%s leaves limits above the floors as they are", (_, args) => {
    const sb = sandbox({ cluster: true, node: false });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.dir, "docker-host"), COLIMA);
    limits(path.join(sb.dir, "inotify"), 8192, 2097152);
    const r = run(sb, "up.sh", args as string[]);
    expect(r.status, r.out).toBe(0);
    expect(read(path.join(sb.dir, "inotify"))).toEqual({ instances: "8192", watches: "2097152" });
    expect(r.out).not.toContain("fs.inotify");
  });

  it("on any other Docker, raises none unless AFK_LOCAL_INOTIFY=1, and says which is below its floor", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    limits(path.join(sb.dir, "inotify"), 128, 2097152);
    const r = run(sb, "up.sh", [], { AFK_LOCAL_NODE_IMAGE: V137 });
    expect(r.status, r.out).toBe(0);
    expect(read(path.join(sb.dir, "inotify"))).toEqual({ instances: "128", watches: "2097152" });
    expect(inotifyRuns(sb)[0]).not.toContain("--privileged");
    expect(r.out).toContain("  fs.inotify.max_user_instances in Docker's VM is 128, below the sample's 1024: AFK_LOCAL_INOTIFY=1 raises it");
    expect(r.out).not.toContain("max_user_watches");
  });

  it("AFK_LOCAL_INOTIFY=1 raises them on any Docker", () => {
    const sb = sandbox({ cluster: true, node: false });
    dir = sb.dir;
    ca(sb, 300);
    limits(path.join(sb.dir, "inotify"), 128, 8192);
    const r = run(sb, "up.sh", ["--start"], { AFK_LOCAL_INOTIFY: "1" });
    expect(r.status, r.out).toBe(0);
    expect(read(path.join(sb.dir, "inotify"))).toEqual({ instances: "1024", watches: "1048576" });
    expect(inotifyRuns(sb)[0]).toContain("--privileged");
  });

  it("AFK_LOCAL_INOTIFY=0 raises none on a Colima VM", () => {
    const sb = sandbox({ cluster: true, node: false });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.dir, "docker-host"), COLIMA);
    limits(path.join(sb.dir, "inotify"), 128, 8192);
    const r = run(sb, "up.sh", ["--start"], { AFK_LOCAL_INOTIFY: "0" });
    expect(r.status, r.out).toBe(0);
    expect(read(path.join(sb.dir, "inotify"))).toEqual({ instances: "128", watches: "8192" });
    expect(inotifyRuns(sb)[0]).not.toContain("--privileged");
  });

  it("where they can't be raised, says why and still brings the sample up", () => {
    const sb = sandbox({ cluster: true, node: false });
    dir = sb.dir;
    ca(sb, 300);
    writeFileSync(path.join(sb.dir, "docker-host"), COLIMA);
    writeFileSync(path.join(sb.dir, "inotify-fails"), "");
    const r = run(sb, "up.sh", ["--start"]);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("  Docker's VM keeps its inotify limits: up.sh couldn't set them: sh: 1: cannot create /proc/sys/fs/inotify/max_user_instances: Read-only file system");
    expect(calls(sb)).toContain(`docker start ${NODE}`);
  });

  it("refuses an AFK_LOCAL_INOTIFY that isn't 1 or 0, before its first step", () => {
    const sb = sandbox({ cluster: false });
    dir = sb.dir;
    const r = run(sb, "up.sh", [], { AFK_LOCAL_INOTIFY: "yes" });
    expect(r.status).toBe(2);
    expect(r.out).toContain("AFK_LOCAL_INOTIFY is 1 to raise the VM's inotify limits, 0 never: not yes");
    expect(r.out).not.toContain("== ");
  });
});
