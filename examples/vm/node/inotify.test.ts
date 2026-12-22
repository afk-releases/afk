import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

// The one node's inotify limits (AFK-14095), as examples/vm/node/inotify.sh
// sets them against stand-ins for /etc/sysctl.d and /proc/sys/fs/inotify,
// and where install.sh runs it.

const INOTIFY = path.join(__dirname, "inotify.sh");
const CONF = "90-afk-inotify.conf";
let dir = "";
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function node(instances: number, watches: number) {
  dir = mkdtempSync(path.join(tmpdir(), "vm-inotify-"));
  const etc = path.join(dir, "sysctl.d");
  const proc = path.join(dir, "inotify");
  mkdirSync(etc);
  mkdirSync(proc);
  writeFileSync(path.join(proc, "max_user_instances"), `${instances}\n`);
  writeFileSync(path.join(proc, "max_user_watches"), `${watches}\n`);
  // Under root's tightest umask, so the file's 0644 is the script's own.
  const run = () => spawnSync("sh", ["-c", 'umask 077 && exec sh "$0" "$@"', INOTIFY, etc, proc, "1024", "1048576"], { cwd: dir, encoding: "utf8" });
  const live = () => ({
    instances: readFileSync(path.join(proc, "max_user_instances"), "utf8").trim(),
    watches: readFileSync(path.join(proc, "max_user_watches"), "utf8").trim(),
  });
  const file = () => {
    const text = readFileSync(path.join(etc, CONF), "utf8");
    const at = (k: string) => text.match(new RegExp(`^fs\\.inotify\\.${k} = (\\d+)$`, "m"))?.[1];
    return { instances: at("max_user_instances"), watches: at("max_user_watches") };
  };
  return { etc, run, live, file };
}

describe("examples/vm/node/inotify.sh (AFK-14095)", () => {
  it("raises both from Ubuntu's defaults, live and in 90-afk-inotify.conf, mode 0644 (criterion 1)", () => {
    const n = node(128, 65536);
    const r = n.run();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim().split("\n")).toEqual(["max_user_instances 128 1024 raised", "max_user_watches 65536 1048576 raised"]);
    expect(n.live()).toEqual({ instances: "1024", watches: "1048576" });
    expect(n.file()).toEqual({ instances: "1024", watches: "1048576" });
    expect(statSync(path.join(n.etc, CONF)).mode & 0o777).toBe(0o644);
    expect(readdirSync(n.etc)).toEqual([CONF]);
  });

  it.each([
    ["leaves both where both are higher", [8192, 2097152], { instances: "8192", watches: "2097152" }],
    ["raises the lower and leaves the higher", [128, 2097152], { instances: "1024", watches: "2097152" }],
    ["leaves the higher and raises the lower", [8192, 8192], { instances: "8192", watches: "1048576" }],
  ])("%s, live and in the file, never lowering one (criterion 2)", (_, [i, w], after) => {
    const n = node(i, w);
    const r = n.run();
    expect(r.status, r.stderr).toBe(0);
    expect(n.live()).toEqual(after);
    expect(n.file()).toEqual(after);
  });

  it("changes nothing on a rerun: the file keeps its inode and mtime, the limits their values (criterion 3)", () => {
    const n = node(128, 2097152);
    expect(n.run().status).toBe(0);
    const before = statSync(path.join(n.etc, CONF));
    const text = readFileSync(path.join(n.etc, CONF), "utf8");
    const live = n.live();
    const r = n.run();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim().split("\n")).toEqual(["max_user_instances 1024 1024 kept", "max_user_watches 2097152 1048576 kept"]);
    const after = statSync(path.join(n.etc, CONF));
    expect([after.ino, after.mtimeMs]).toEqual([before.ino, before.mtimeMs]);
    expect(readFileSync(path.join(n.etc, CONF), "utf8")).toBe(text);
    expect(n.live()).toEqual(live);
    expect(readdirSync(n.etc)).toEqual([CONF]);
  });

  it("is run by install.sh at both floors, unconditionally, before k3s starts (criterion 1)", () => {
    // At column 0, the call sits in no if, loop or function of install.sh's.
    const lines = readFileSync(path.join(__dirname, "install.sh"), "utf8").split("\n");
    const call = lines.findIndex((l) => l.startsWith('sh "$DIR/inotify.sh" /etc/sysctl.d /proc/sys/fs/inotify 1024 1048576 |'));
    const start = lines.findIndex((l) => l.startsWith("systemctl restart k3s.service"));
    expect(call).toBeGreaterThan(0);
    expect(start).toBeGreaterThan(call);
  });
});
