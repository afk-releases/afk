import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

/**
 * What the k3s upgrade image does on the node (AFK-13696): node.sh against
 * a stand-in host root, whose procfs holds one k3s server, the binary it
 * runs and the boot it is on. The "k3s" is a real sleeping process, so the
 * SIGTERM that restarts k3s is seen to land, and `nsenter` is a stand-in
 * that only records the reboot it was asked for.
 */

const SCRIPT = path.join(import.meta.dirname, "node.sh");
const dirs: string[] = [];
const procs: ChildProcess[] = [];
afterEach(() => {
  for (const p of procs.splice(0)) p.kill("SIGKILL");
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const k3s = (version: string, body = "") => `#!/bin/sh\n# ${body}\n[ "$1" = --version ] && echo "k3s version ${version} (0000000)" && echo "go version go1.25"\n`;

/**
 * A host root running k3s `running` as a server, with an image carrying `next`; `others` more k3s servers beside it.
 * k3s rewrites its title, so the server's cmdline reads "k3s server" in one argument, padded with NULs, and
 * only its exe names the binary; `title` gives it another.
 */
function host(running: string, next: string, o: { others?: number; otherNs?: boolean; title?: string } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "k3s-node-"));
  dirs.push(root);
  const write = (p: string, text: string, mode = 0o644) => {
    mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    writeFileSync(path.join(root, p), text);
    chmodSync(path.join(root, p), mode);
  };
  write("usr/local/bin/k3s", k3s(running), 0o755);
  write("image/k3s", k3s(next, "new"), 0o755);
  write("proc/sys/kernel/random/boot_id", "boot-1\n");
  mkdirSync(path.join(root, "proc/1/ns"), { recursive: true });
  symlinkSync("pid:[4026531836]", path.join(root, "proc/1/ns/pid"));
  write("proc/1/cmdline", "/sbin/init\0");
  const proc = (pid: number, cmdline: string, exe: string, ns = "pid:[4026531836]") => {
    write(`proc/${pid}/cmdline`, cmdline);
    symlinkSync(exe, path.join(root, `proc/${pid}/exe`));
    mkdirSync(path.join(root, `proc/${pid}/ns`));
    symlinkSync(ns, path.join(root, `proc/${pid}/ns/pid`));
  };
  const server = (ns: string) => {
    const p = spawn("sleep", ["60"], { cwd: root });
    procs.push(p);
    proc(p.pid!, o.title ?? "k3s server\0\0\0\0", "/usr/local/bin/k3s", ns);
    return p;
  };
  const k = server("pid:[4026531836]");
  for (let i = 0; i < (o.others ?? 0); i++) server("pid:[4026531836]");
  // A k3s in a container's own PID namespace, as a kind or k3d node on the host would be, which it leaves alone.
  if (o.otherNs) server("pid:[4026532999]");
  // Not k3s: its containerd and its init, which run the same binary under other titles, and a k3s-like title on another binary.
  proc(99997, "k3s init\0\0", "/usr/local/bin/k3s");
  proc(99998, "containerd \0\0\0", "/usr/local/bin/k3s");
  proc(99999, "k3s\0server\0", "/usr/bin/notk3s");
  const bin = path.join(root, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "nsenter"), `#!/bin/sh\necho "$@" > "${root}/nsenter.args"\n`);
  chmodSync(path.join(bin, "nsenter"), 0o755);
  const run = (act: string, env: Record<string, string> = {}) =>
    spawnSync("sh", [SCRIPT, act], {
      cwd: root,
      encoding: "utf8",
      env: { PATH: `${bin}:${process.env.PATH}`, NODE_ENV: "test", AFK_NODE_HOST: root, AFK_NODE_NEW: path.join(root, "image/k3s"), ...env },
    });
  return { root, k, run, read: (p: string) => readFileSync(path.join(root, p), "utf8") };
}

const exited = (p: ChildProcess) => new Promise<NodeJS.Signals | null>((done) => (p.exitCode !== null || p.signalCode ? done(p.signalCode) : p.once("exit", (_c, s) => done(s))));

describe("node.sh upgrade", () => {
  it("puts the image's k3s in place of the node's and sends k3s SIGTERM, so its supervisor starts the new one", async () => {
    const h = host("v1.36.7+k3s1", "v1.37.3+k3s1", { otherNs: true });
    const r = h.run("upgrade");
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`k3s v1.36.7+k3s1 at /usr/local/bin/k3s is now v1.37.3+k3s1; restarting k3s (${h.k.pid})`);
    expect(h.read("usr/local/bin/k3s")).toBe(h.read("image/k3s"));
    expect(existsSync(path.join(h.root, "usr/local/bin/k3s.afk-new"))).toBe(false);
    expect(await exited(h.k)).toBe("SIGTERM");
  });

  it("finds k3s by its binary under the title systemd's k3s.service starts it with, too", async () => {
    const h = host("v1.36.7+k3s1", "v1.37.3+k3s1", { title: "/usr/local/bin/k3s\0server\0--config\0/etc/rancher/k3s/config.yaml\0" });
    const r = h.run("upgrade");
    expect(r.status, r.stderr).toBe(0);
    expect(h.read("usr/local/bin/k3s")).toBe(h.read("image/k3s"));
    expect(await exited(h.k)).toBe("SIGTERM");
  });

  it("does nothing on a node already running the image's k3s, so the job succeeds there again", () => {
    const h = host("v1.37.3+k3s1", "v1.37.3+k3s1");
    writeFileSync(path.join(h.root, "image/k3s"), h.read("usr/local/bin/k3s"));
    const r = h.run("upgrade");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("the node's k3s (/usr/local/bin/k3s) is already v1.37.3+k3s1");
    expect(h.k.exitCode).toBeNull();
    expect(h.k.signalCode).toBeNull();
    // Run again before k3s restarted on the binary put in place, its exe reads "(deleted)".
    rmSync(path.join(h.root, `proc/${h.k.pid}/exe`));
    symlinkSync("/usr/local/bin/k3s (deleted)", path.join(h.root, `proc/${h.k.pid}/exe`));
    expect(h.run("upgrade")).toMatchObject({ status: 0, stdout: expect.stringContaining("is already v1.37.3+k3s1") });
  });

  it("goes forward a patch, a k3s release or one minor, and refuses to go back or skip a minor, touching nothing", () => {
    for (const [from, to, ok] of [
      ["v1.37.3+k3s1", "v1.37.4+k3s1", true],
      ["v1.37.3+k3s1", "v1.37.3+k3s2", true],
      ["v1.37.3+k3s1", "v1.37.10+k3s1", true],
      ["v1.36.7+k3s1", "v1.37.3+k3s1", true],
      ["v1.37.3+k3s1", "v1.36.7+k3s1", false],
      ["v1.37.3+k3s2", "v1.37.3+k3s1", false],
      ["v1.37.4+k3s1", "v1.37.3+k3s1", false],
      ["v1.35.11+k3s1", "v1.37.3+k3s1", false],
    ] as const) {
      const h = host(from, to);
      const before = h.read("usr/local/bin/k3s");
      const r = h.run("upgrade");
      expect(r.status, `${from} → ${to}: ${r.stderr}`).toBe(ok ? 0 : 1);
      if (!ok) {
        expect(r.stderr).toContain(`k3s ${to} can't follow ${from}: k3s goes forward one minor version at a time`);
        expect(h.read("usr/local/bin/k3s")).toBe(before);
        expect(h.k.signalCode).toBeNull();
      }
    }
  });

  it("refuses where it finds no k3s server, or more than one, in the host's own PID namespace", () => {
    const two = host("v1.36.7+k3s1", "v1.37.3+k3s1", { others: 1 });
    expect(two.run("upgrade")).toMatchObject({ status: 1, stderr: expect.stringContaining("found 2 k3s servers or agents in the host's PID namespace, not one") });
    const none = host("v1.36.7+k3s1", "v1.37.3+k3s1");
    rmSync(path.join(none.root, `proc/${none.k.pid}`), { recursive: true });
    expect(none.run("upgrade")).toMatchObject({ status: 1, stderr: expect.stringContaining("found 0 k3s servers") });
  });
});

describe("node.sh reboot", () => {
  it("records the boot it leaves and reboots through the host's systemd, then succeeds once the node is on a later boot", () => {
    const h = host("v1.37.3+k3s1", "v1.37.3+k3s1");
    const env = { SYSTEM_UPGRADE_PLAN_LATEST_HASH: "abc123", AFK_NODE_REBOOT_WAIT: "0" };
    // The node didn't go down within the wait: the job fails, and the controller runs it again.
    const first = h.run("reboot", env);
    expect(first.status).toBe(1);
    expect(first.stdout).toContain("rebooting the node, leaving boot boot-1");
    expect(h.read("nsenter.args").trim()).toBe("--target 1 --mount --uts --ipc --net --pid -- systemctl reboot");
    expect(h.read("var/lib/afk-node/reboot-abc123")).toBe("boot-1\n");
    // Run again on the same boot, it asks for the reboot again.
    rmSync(path.join(h.root, "nsenter.args"));
    expect(h.run("reboot", env).status).toBe(1);
    expect(existsSync(path.join(h.root, "nsenter.args"))).toBe(true);
    // Back on a new boot, it has seen its reboot through.
    rmSync(path.join(h.root, "nsenter.args"));
    writeFileSync(path.join(h.root, "proc/sys/kernel/random/boot_id"), "boot-2\n");
    const back = h.run("reboot", env);
    expect(back.status).toBe(0);
    expect(back.stdout).toContain("the node rebooted for plan hash abc123 (left boot boot-1, now boot-2)");
    expect(existsSync(path.join(h.root, "nsenter.args"))).toBe(false);
    // A new reboot Plan, a new hash, reboots again.
    expect(h.run("reboot", { ...env, SYSTEM_UPGRADE_PLAN_LATEST_HASH: "def456" }).status).toBe(1);
    expect(h.read("var/lib/afk-node/reboot-def456")).toBe("boot-2\n");
  });

  it("refuses without the controller's plan hash, and any act but upgrade or reboot", () => {
    const h = host("v1.37.3+k3s1", "v1.37.3+k3s1");
    expect(h.run("reboot")).toMatchObject({ status: 2 });
    expect(existsSync(path.join(h.root, "nsenter.args"))).toBe(false);
    for (const act of ["", "shell", "upgrade reboot"]) expect(h.run(act)).toMatchObject({ status: 1, stderr: expect.stringContaining("usage: node.sh upgrade|reboot") });
  });
});
