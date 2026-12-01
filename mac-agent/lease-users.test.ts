import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { askHelper, asUser, HelperUnanswered, leaseAllow, LeaseUsers, rolesFrom, runtimeOf, type LeaseUser } from "./agent.mts";
import { anchorRules, checkHost, leaseUser, readLedger, stripAcls, FIRST_UID, LEASE_NAME } from "./helper.mts";
import * as agent from "./agent.mts";
import { appiumArgs, appiumInstall, inspectorSocketIn, launchdSimOf, ownAppiumHome, APPIUM_VERSION } from "./lease-run.mts";
import { execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { lstatSync, mkdirSync, readlinkSync, writeFileSync, chmodSync } from "node:fs";

/**
 * A simulator host's lease users (AFK-1005): the agent's side, against a
 * stand-in helper, and the helper's pure parts. The helper's dscl, pf and
 * sudo are driven live on a host `scripts/setup-mac-host.sh` set up.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function scratch(): string {
  const d = mkdtempSync(path.join(tmpdir(), "afk-lease-users-"));
  dirs.push(d);
  return d;
}

/** A helper that keeps its users in memory, as the real one keeps its ledger. */
function standIn() {
  let next = FIRST_UID;
  const users = new Map<string, LeaseUser>();
  const calls: Record<string, unknown>[] = [];
  const helper = async (req: Record<string, unknown>) => {
    calls.push(req);
    switch (req.verb) {
      case "create": {
        const u = leaseUser(`afk-lease-${next}`, next++);
        users.set(u.name, u);
        return u;
      }
      case "delete":
        if (!users.delete(String(req.name))) throw new Error("not ours");
        return { deleted: true };
      case "list":
        return [...users.values()];
      case "allow":
        // A helper from before AFK-9890 refused past 64 hosts, as a current one does where pf refuses the table.
        if ((req.hosts as string[]).length > 64) throw new Error("allow takes at most 64 hosts");
        return { ok: true };
      default:
        return { ok: true };
    }
  };
  return { helper, users, calls };
}

const quiet = async () => {};
const resolve = async (host: string) => (host === "printer.local" ? ["192.168.1.50"] : [host]);

describe("a Mac's roles", () => {
  it("are every role where AFK_MAC_ROLES names none, else those it names, and refuse a name that is none", () => {
    expect(rolesFrom(undefined)).toEqual(["vm", "simulator", "device", "peripheral"]);
    expect(rolesFrom(" peripheral , simulator")).toEqual(["simulator", "peripheral"]);
    expect(() => rolesFrom("simulator,printer")).toThrow(/AFK_MAC_ROLES names printer/);
  });
});

describe("running as a lease user", () => {
  it("goes through sudo, never prompting, and as the agent where there is no user", () => {
    expect(asUser("afk-lease-600", "/usr/bin/xcrun", ["simctl", "list"])).toEqual({
      file: "/usr/bin/sudo",
      args: ["-n", "-u", "afk-lease-600", "-H", "/usr/bin/xcrun", "simctl", "list"],
    });
    expect(asUser(null, "/usr/bin/xcrun", ["simctl"])).toEqual({ file: "/usr/bin/xcrun", args: ["simctl"] });
  });

  it("reaches Apple's addresses unless the Mac names its own", () => {
    expect(leaseAllow(undefined)).toEqual(["17.0.0.0/8"]);
    expect(leaseAllow("17.0.0.0/8, 10.0.0.4")).toEqual(["17.0.0.0/8", "10.0.0.4"]);
  });

  it("makes `from` on the source's runtime, which simctl keys devices by", () => {
    const json = JSON.stringify({ devices: { "com.apple.CoreSimulator.SimRuntime.iOS-26-2": [{ udid: "U1", name: "Till", state: "Shutdown" }] } });
    expect(runtimeOf(json, "U1")).toBe("com.apple.CoreSimulator.SimRuntime.iOS-26-2");
    expect(runtimeOf(json, "U2")).toBeNull();
  });
});

describe("the lease users an agent holds", () => {
  it("gives a session one user for all its leases, from a warm pool, and refills the pool", async () => {
    const h = standIn();
    const users = new LeaseUsers(path.join(scratch(), "lease-users.json"), h.helper, quiet, resolve, 1);
    users.refill();
    await new Promise((r) => setTimeout(r, 10));
    expect(h.users.size).toBe(1);
    const [a, b] = await Promise.all([users.forSession("s1"), users.forSession("s1")]);
    expect(a.name).toBe("afk-lease-600");
    expect(b.name).toBe(a.name);
    await new Promise((r) => setTimeout(r, 10));
    expect(h.users.size).toBe(2);
    expect((await users.forSession("s2")).name).toBe("afk-lease-601");
    expect(users.sessions().map((s) => s.sessionId).sort()).toEqual(["s1", "s2"]);
  });

  it("fences a user to its own allow-list, its session's printers by address, and its open loopback ports", async () => {
    const h = standIn();
    const users = new LeaseUsers(path.join(scratch(), "lease-users.json"), h.helper, quiet, resolve, 0);
    const u = await users.forSession("s1");
    expect(await users.fence("s1", [{ host: "printer.local", port: 9100 }])).toBe(1);
    await users.port("s1", 54711, true);
    expect(h.calls.at(-1)).toEqual({ verb: "allow", name: u.name, hosts: ["17.0.0.0/8", "192.168.1.50"], loopbackPorts: [54711], listenPorts: [] });
    await users.port("s1", 54711, false);
    expect(h.calls.at(-1)).toMatchObject({ loopbackPorts: [] });
    await users.listen("s1", 52670, true);
    expect(h.calls.at(-1)).toMatchObject({ listenPorts: [52670] });
    await users.listen("s1", 52670, false);
    expect(h.calls.at(-1)).toMatchObject({ listenPorts: [] });
    expect(await users.fence("nobody", [])).toBe(0);
  });

  it("fences every printer the session leases, and where the helper refuses the list keeps what the user reached and says why (AFK-8995)", async () => {
    const h = standIn();
    const users = new LeaseUsers(path.join(scratch(), "lease-users.json"), h.helper, quiet, resolve, 0);
    const u = await users.forSession("s1");
    const printers = (n: number) => Array.from({ length: n }, (_, i) => ({ host: `10.0.${Math.floor(i / 250)}.${(i % 250) + 1}`, port: 9100 }));
    expect(await users.fence("s1", printers(20))).toBe(20);
    expect((h.calls.at(-1)!.hosts as string[]).length).toBe(21);
    await expect(users.fence("s1", printers(70))).rejects.toThrow("allow takes at most 64 hosts");
    expect(users.ofSession("s1")!.printers).toHaveLength(20);
    await users.port("s1", 54711, true);
    expect(h.calls.at(-1)).toMatchObject({ verb: "allow", name: u.name, loopbackPorts: [54711] });
    expect((h.calls.at(-1)!.hosts as string[]).length).toBe(21);
  });

  it("opens a lease's Appium, its WebDriverAgent and their MJPEG port while Appium runs, and closes all of them at its stop (AFK-1821)", async () => {
    const h = standIn();
    const users = new LeaseUsers(path.join(scratch(), "lease-users.json"), h.helper, quiet, resolve, 0);
    await users.forSession("s1");
    const ports = { port: 52670, wda: 52671, mjpeg: 52672 };
    await users.appium("s1", ports, true);
    // WebDriverAgent's answers to Appium leave lo0 as the user's own, so its ports pass in as well as out.
    expect(h.calls.at(-1)).toMatchObject({ listenPorts: [52670, 52671, 52672], loopbackPorts: [52671, 52672] });
    await users.appium("s1", ports, false);
    expect(h.calls.at(-1)).toMatchObject({ listenPorts: [], loopbackPorts: [] });
  });

  it("leases no user whose reset failed until one passes, and keeps one whose delete the helper refused (AFK-2298)", async () => {
    const h = standIn();
    const file = path.join(scratch(), "lease-users.json");
    const held = (n: number, sessionId: string | null) => ({ ...leaseUser(`afk-lease-${n}`, n), sessionId, usedAt: 0, printers: [], ports: [] });
    for (let i = 0; i < 2; i++) await h.helper({ verb: "create" });
    writeFileSync(file, JSON.stringify([held(600, "s2"), held(601, null)]));
    // An earlier run left something running as each user that no pkill stops.
    let stuck = true;
    const helper = async (req: Record<string, unknown>) => {
      if (stuck && (req.verb === "reset" || req.verb === "delete")) throw new Error(`${String(req.name)} still runs pids 4242`);
      return h.helper(req);
    };
    const users = new LeaseUsers(file, helper, quiet, resolve, 0);
    await users.reconcile();
    expect(JSON.parse(readFileSync(file, "utf8")).map((u: { unreset?: boolean }) => u.unreset)).toEqual([true, true]);
    // The pool's user is passed over for a fresh one, and the session's own is refused.
    expect((await users.forSession("s4")).name).toBe("afk-lease-602");
    await expect(users.forSession("s2")).rejects.toThrow(/still runs/);
    // Its delete refused, the session's user stays, for the next hello to try again.
    await expect(users.drop("s2")).rejects.toThrow(/still runs/);
    expect(users.ofSession("s2")?.name).toBe("afk-lease-600");
    stuck = false;
    expect((await users.forSession("s2")).name).toBe("afk-lease-600");
    expect(JSON.parse(readFileSync(file, "utf8")).find((u: { name: string }) => u.name === "afk-lease-600").unreset).toBeUndefined();
  });

  it("deletes a session's user once afk says it can never come back, and knows its set", async () => {
    const h = standIn();
    const file = path.join(scratch(), "lease-users.json");
    const users = new LeaseUsers(file, h.helper, quiet, resolve, 0);
    const u = await users.forSession("s1");
    expect(users.ownerOfSet(path.join(u.home, "sims"))?.name).toBe(u.name);
    expect(users.ownerOfSet("/Users/afk-agent/.afk/mac/sims/s1")).toBeNull();
    await users.drop("s1");
    expect(h.users.size).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual([]);
  });

  /** The stand-in, with each delete held until the test lets it answer: done, refused, or never answered. */
  function heldDeletes() {
    const h = standIn();
    const pending: { name: string; answer: (how: "done" | "refused" | "unanswered") => void }[] = [];
    const helper = (req: Record<string, unknown>) =>
      req.verb !== "delete"
        ? h.helper(req)
        : new Promise((resolve, reject) =>
            pending.push({
              name: String(req.name),
              answer: (how) =>
                how === "done"
                  ? resolve(h.helper(req))
                  : reject(how === "refused" ? new Error(`${String(req.name)} still runs pids 4242`) : new HelperUnanswered("the helper did not answer delete")),
            }),
          );
    return { ...h, helper, pending };
  }
  const tick = () => new Promise((r) => setTimeout(r, 10));
  const saved = (file: string) => (JSON.parse(readFileSync(file, "utf8")) as { name: string; sessionId: string | null }[]).map((u) => u.name);

  it("tells a request the helper never answered from a refusal it answered and a helper it never reached (AFK-2336)", async () => {
    const d = scratch();
    const serve = (sock: string, answer: string | null) =>
      new Promise<() => void>((r) => {
        const server = createServer((c) => c.once("data", () => (answer === null ? c.destroy() : c.end(answer))));
        server.listen(sock, () => r(() => server.close()));
      });
    const quietSock = path.join(d, "quiet.sock");
    const refusing = path.join(d, "refusing.sock");
    const closes = [await serve(quietSock, null), await serve(refusing, JSON.stringify({ error: "afk-lease-600 still runs pids 4242" }))];
    try {
      await expect(askHelper({ verb: "delete", name: "afk-lease-600" }, quietSock)).rejects.toBeInstanceOf(HelperUnanswered);
      const refused = await askHelper({ verb: "delete", name: "afk-lease-600" }, refusing).catch((e: Error) => e);
      expect(refused).not.toBeInstanceOf(HelperUnanswered);
      expect((refused as Error).message).toMatch(/still runs/);
      const unreached = await askHelper({ verb: "delete", name: "afk-lease-600" }, path.join(d, "none.sock")).catch((e: Error) => e);
      expect(unreached).not.toBeInstanceOf(HelperUnanswered);
    } finally {
      for (const close of closes) close();
    }
  });

  it("gives a lease for a session whose user is being deleted another user, never the one going (AFK-2336)", async () => {
    const h = heldDeletes();
    const file = path.join(scratch(), "lease-users.json");
    const users = new LeaseUsers(file, h.helper, quiet, resolve, 0);
    const going = await users.forSession("s1");
    const dropped = users.drop("s1");
    await tick();
    expect(h.pending.map((p) => p.name)).toEqual([going.name]);
    // A Do discarded its last device and leases another while the delete runs.
    const fresh = await users.forSession("s1");
    expect(fresh.name).not.toBe(going.name);
    expect(saved(file)).toEqual([fresh.name]);
    h.pending[0].answer("done");
    await dropped;
    expect([...h.users.keys()]).toEqual([fresh.name]);
    expect(users.ofSession("s1")?.name).toBe(fresh.name);
  });

  it("keeps the user where a lease arrives while the drop still checks, and takes nothing until it has (AFK-2336)", async () => {
    const h = heldDeletes();
    const users = new LeaseUsers(path.join(scratch(), "lease-users.json"), h.helper, quiet, resolve, 0);
    const u = await users.forSession("s1");
    let listed!: () => void;
    let leasing = false;
    const dropped = users.drop("s1", async () => {
      await new Promise<void>((r) => (listed = r));
      return !leasing;
    });
    await tick();
    // The lease is in the agent's jobs before it asks for its user, so the check reads it when the list returns.
    leasing = true;
    let taken: LeaseUser | null = null;
    const take = users.forSession("s1").then((x) => (taken = x));
    await tick();
    expect(taken).toBeNull();
    listed();
    await dropped;
    await take;
    expect(taken!.name).toBe(u.name);
    expect(h.pending).toEqual([]);
  });

  it("never leases a user whose delete went unanswered, though the helper may still delete it (AFK-2336)", async () => {
    const h = heldDeletes();
    const file = path.join(scratch(), "lease-users.json");
    const users = new LeaseUsers(file, h.helper, quiet, resolve, 0);
    const going = await users.forSession("s1");
    const dropped = users.drop("s1");
    await tick();
    h.pending[0].answer("unanswered");
    await expect(dropped).rejects.toThrow(/did not answer/);
    expect(users.ofSession("s1")).toBeNull();
    expect(saved(file)).toEqual([]);
    // The helper's queue still runs it; another lease of the session gets a user of its own.
    h.users.delete(going.name);
    expect((await users.forSession("s1")).name).not.toBe(going.name);
  });

  it("gives a refused user back to its session, unless the session has taken another meanwhile (AFK-2336)", async () => {
    const h = heldDeletes();
    const file = path.join(scratch(), "lease-users.json");
    const users = new LeaseUsers(file, h.helper, quiet, resolve, 0);
    const a = await users.forSession("s1");
    const first = users.drop("s1");
    await tick();
    h.pending[0].answer("refused");
    await expect(first).rejects.toThrow(/still runs/);
    expect(users.ofSession("s1")?.name).toBe(a.name);
    const second = users.drop("s1");
    await tick();
    const b = await users.forSession("s1");
    h.pending[1].answer("refused");
    await expect(second).rejects.toThrow(/still runs/);
    expect(users.ofSession("s1")?.name).toBe(b.name);
    expect(saved(file)).toEqual([b.name]);
  });

  it("after a restart, keeps the users it knows, resets them, and deletes the helper's users nobody here holds", async () => {
    const h = standIn();
    const file = path.join(scratch(), "lease-users.json");
    const first = new LeaseUsers(file, h.helper, quiet, resolve, 0);
    const kept = await first.forSession("s1");
    h.users.set("afk-lease-650", leaseUser("afk-lease-650", 650));
    const again = new LeaseUsers(file, h.helper, quiet, resolve, 0);
    await again.reconcile();
    expect(again.ofSession("s1")?.name).toBe(kept.name);
    expect(h.calls.filter((c) => c.verb === "reset").map((c) => c.name)).toEqual([kept.name]);
    expect(h.calls.some((c) => c.verb === "delete" && c.name === "afk-lease-650")).toBe(true);
  });
});

describe("the root helper", () => {
  it("takes addresses and prefixes, never a name or a rule", () => {
    expect(checkHost("17.0.0.0/8")).toBe("17.0.0.0/8");
    expect(checkHost("192.168.1.50")).toBe("192.168.1.50");
    expect(checkHost("fe80::1/64")).toBe("fe80::1/64");
    for (const bad of ["printer.local", "17.0.0.0/33", "1.2.3.4 } pass out all", "1.2.3.4/8/9", 7]) expect(() => checkHost(bad)).toThrow();
    // Its Mac's loopback is reached only on the ports named, never by allow-list (AFK-2100).
    for (const own of ["127.0.0.1", "127.1.2.3/32", "::1", "0:0:0:0:0:0:0:1", "::1/128"]) expect(() => checkHost(own)).toThrow(/loopback/);
  });

  it("writes an anchor that lets a user out only to what it allows, its loopback only to the ports named", () => {
    const rules = anchorRules(600, ["17.0.0.0/8", "192.168.1.50"], [54711]);
    expect(rules).toBe(
      [
        "table <allow> persist { 17.0.0.0/8 192.168.1.50 }",
        "pass out quick on lo0 proto tcp from any to { 127.0.0.1 ::1 } port { 54711 } user 600 keep state",
        "block drop out quick on lo0 all user 600",
        "pass out quick proto { tcp udp } from any to <allow> user 600 keep state",
        "pass out quick proto udp from any to 255.255.255.255 port { 3289 22222 } user 600 keep state",
        "block drop out quick all user 600",
        "",
      ].join("\n"),
    );
    expect(anchorRules(601, [], [])).not.toMatch(/port \{ \}/);
    // Its own listeners the Mac may reach: a connection passes in, and its state carries the answers out (AFK-1762).
    expect(anchorRules(600, [], [54711], [52670]).split("\n")).toContain(
      "pass in quick on lo0 proto tcp from { 127.0.0.1 ::1 } to { 127.0.0.1 ::1 } port { 52670 } user 600 keep state",
    );
    expect(anchorRules(600, [], [], [52670]).indexOf("pass in")).toBeLessThan(anchorRules(600, [], [], [52670]).indexOf("block drop"));
  });

  it("drops an allow-listed address that is the Mac's own on every port it does not name (AFK-2100)", () => {
    // 192.168.1.50 is this Mac's LAN address, a printer it shares: pf sees traffic to it on lo0, so the lo0 drop must meet it before <allow> passes it.
    const lines = anchorRules(600, ["192.168.1.0/24"], [54711], [52670]).split("\n");
    const lo0Drop = lines.indexOf("block drop out quick on lo0 all user 600");
    expect(lo0Drop).toBeGreaterThan(-1);
    expect(lo0Drop).toBeLessThan(lines.findIndex((l) => l.includes("to <allow>")));
    // Only the named loopback port and the lease's own listeners pass ahead of it.
    expect(lines.slice(1, lo0Drop).map((l) => /port \{ ([\d ]+) \}/.exec(l)?.[1])).toEqual(["54711", "52670"]);
  });

  it("names users by their uid, from a counter that starts at 600", () => {
    expect(readLedger(path.join(scratch(), "none.json"))).toEqual({ next: 600, users: {} });
    expect(leaseUser("afk-lease-612", 612)).toEqual({ name: "afk-lease-612", uid: 612, home: "/Users/afk-lease-612", staging: "/Users/Shared/afk-leases/afk-lease-612" });
    expect(LEASE_NAME.test("afk-lease-612")).toBe(true);
    expect(LEASE_NAME.test("laurence")).toBe(false);
  });

  // macOS ACLs: chmod -N and ls -e are its own.
  it.skipIf(process.platform !== "darwin")("clears a going home's ACLs without following a link the lease user planted (AFK-2101)", async () => {
    const d = scratch();
    const home = path.join(d, "home");
    const out = path.join(d, "out");
    mkdirSync(path.join(home, "Documents"), { recursive: true });
    mkdirSync(path.join(out, "dir"), { recursive: true });
    writeFileSync(path.join(home, "own"), "");
    writeFileSync(path.join(out, "linked"), "");
    writeFileSync(path.join(out, "hard"), "");
    execFileSync("/bin/ln", ["-s", path.join(out, "linked"), path.join(home, "Documents", "to-file")]);
    execFileSync("/bin/ln", ["-s", path.join(out, "dir"), path.join(home, "to-dir")]);
    execFileSync("/bin/ln", [path.join(out, "hard"), path.join(home, "Documents", "hard")]);
    const acl = (p: string) => execFileSync("/bin/ls", ["-led", p], { encoding: "utf8" });
    const targets = [path.join(out, "linked"), path.join(out, "dir"), path.join(out, "hard")];
    const own = [path.join(home, "Documents"), path.join(home, "own")];
    // The ACL the home's template puts on its folders.
    execFileSync("/bin/chmod", ["+a", "everyone deny delete", ...targets, ...own]);
    try {
      await stripAcls(home);
      for (const t of targets) expect(acl(t)).toMatch(/everyone deny delete/);
      for (const o of own) expect(acl(o)).not.toMatch(/everyone deny/);
    } finally {
      execFileSync("/bin/chmod", ["-h", "-N", ...targets, ...own]);
    }
  });
});

describe("what runs as a lease user besides xcrun and the companion (AFK-1762)", () => {
  const A = "6F1D2C3B-0A9E-4D8C-B7A6-958473625140";

  it("pins the Appium the agent pins, in /opt/afk", () => {
    expect(APPIUM_VERSION).toBe(agent.APPIUM_VERSION);
    expect(appiumInstall("/opt/afk")).toEqual({ dir: "/opt/afk/appium-2.13.1", script: "/opt/afk/appium-2.13.1/node_modules/appium/index.js" });
  });

  it("starts Appium only on a port it is given, with capabilities as an object", () => {
    expect(appiumArgs(["48123", '{"platformName":"iOS"}'])).toEqual({ port: 48123, caps: '{"platformName":"iOS"}' });
    for (const bad of [["80", "{}"], ["0x10", "{}"], ["48123", "[1]"], ["48123", "nope"], ["48123", "{}", "--address"], ["48123"]]) expect(() => appiumArgs(bad)).toThrow();
  });

  it("gives the lease user an APPIUM_HOME of its own over the read-only install, again and again", () => {
    const install = path.join(scratch(), "appium");
    mkdirSync(path.join(install, "node_modules"), { recursive: true });
    writeFileSync(path.join(install, "package.json"), "{}");
    chmodSync(path.join(install, "package.json"), 0o444);
    const home = scratch();
    for (let i = 0; i < 2; i++) {
      const own = ownAppiumHome(home, install);
      expect(own).toBe(path.join(home, "appium-2.13.1"));
      expect(readFileSync(path.join(own, "package.json"), "utf8")).toBe("{}");
      expect(lstatSync(path.join(own, "node_modules")).isSymbolicLink()).toBe(true);
      expect(readlinkSync(path.join(own, "node_modules"))).toBe(path.join(install, "node_modules"));
    }
  });

  it("finds a web inspector as the agent does", () => {
    const ps = `  202 /Library/Developer/CoreSimulator/launchd_sim /Users/afk-lease-600/sims/${A}/data/var/run/launchd_bootstrap.plist`;
    const lsof = "p202\nf4\nn/private/tmp/com.apple.launchd.y/com.apple.webinspectord_sim.socket\n";
    expect(launchdSimOf(ps, A)).toBe(agent.launchdSimOf(ps, A));
    expect(launchdSimOf(ps, A)).toBe(202);
    expect(inspectorSocketIn(lsof)).toBe(agent.inspectorSocketIn(lsof));
  });

  it("refuses a verb or a device it doesn't know, saying why", () => {
    const run = (...args: string[]) => {
      try {
        execFileSync(process.execPath, [path.join(__dirname, "lease-run.mts"), ...args], { encoding: "utf8", stdio: "pipe" });
        return "";
      } catch (e) {
        return String((e as { stderr?: string }).stderr);
      }
    };
    // It names hello too since AFK-2550, which the agent asks it as itself.
    expect(run("shell", "ls")).toMatch(/takes hello, appium, inspector, exec or simctl/);
    expect(run("inspector", "../../etc")).toMatch(/takes a device's udid/);
    expect(run("inspector", A)).toMatch(/is not booted on this Mac/);
  });
});
