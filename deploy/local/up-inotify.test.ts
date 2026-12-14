import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NODE, sandbox, ca, run, calls, V137, LOCAL } from "./up.fixture";

// The VM's inotify limits (AFK-14078), run in the sandbox of up.fixture.ts
// beside up-sizing.test.ts's swap, and vm-inotify.sh on its own against a
// stand-in for /proc/sys/fs/inotify. Nothing here reaches a Docker, a
// cluster or this checkout's own .state.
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
