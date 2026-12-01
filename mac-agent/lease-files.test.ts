import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openLeaseFile, pinLeaseSocket, readLeaseFile, stageForLease, unstageForLease } from "./agent.mts";

/**
 * What a lease user leaves in its staging directory (AFK-2099). It owns the
 * directory, so it can put a link at any name in it; each test plants one
 * where the agent reads, unpacks or connects, and the agent must not follow
 * it. Here the "lease user" is this test's own uid, and a uid one past it
 * stands in for anyone else's file.
 */

const me = process.getuid!();
const dirs: string[] = [];
const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function scratch(): string {
  // Short: a socket path must fit in 104 bytes.
  const d = mkdtempSync(path.join(tmpdir(), "afk-lf-"));
  dirs.push(d);
  return d;
}
function listen(at: string, says: string): Promise<void> {
  const s = createServer((c) => c.end(says));
  servers.push(s);
  return new Promise((resolve) => s.listen(at, resolve));
}
function ask(at: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let got = "";
    connect(at)
      .on("data", (d) => (got += d.toString()))
      .on("end", () => resolve(got))
      .on("error", reject);
  });
}

describe("a file a lease user wrote", () => {
  it("is read where it is its own plain file", () => {
    const d = scratch();
    writeFileSync(path.join(d, "simop-a.png"), "picture");
    expect(readLeaseFile(path.join(d, "simop-a.png"), me).toString()).toBe("picture");
  });

  it("is refused where a link stands in its place: the agent's token is never read back as a screenshot or recording", () => {
    const d = scratch();
    const token = path.join(d, "mac-agent.token");
    writeFileSync(token, "secret");
    symlinkSync(token, path.join(d, "take.mp4"));
    expect(() => readLeaseFile(path.join(d, "take.mp4"), me)).toThrow(/is a link, so it is not read/);
    expect(() => openLeaseFile(path.join(d, "take.mp4"), me)).toThrow(/is a link/);
  });

  it("is refused where it is anyone else's, as a hard link to the token would be", () => {
    const d = scratch();
    const token = path.join(d, "mac-agent.token");
    writeFileSync(token, "secret");
    linkSync(token, path.join(d, "simop-b.png"));
    expect(() => readLeaseFile(path.join(d, "simop-b.png"), me + 1)).toThrow(/not a file its lease user wrote/);
  });

  it("is refused where it is a directory", () => {
    const d = scratch();
    mkdirSync(path.join(d, "take.mp4"));
    expect(() => readLeaseFile(path.join(d, "take.mp4"), me)).toThrow(/not a file its lease user wrote/);
  });

  it("hands back an open descriptor a recording streams from", () => {
    const d = scratch();
    writeFileSync(path.join(d, "take.mp4"), "video");
    const fd = openLeaseFile(path.join(d, "take.mp4"), me);
    expect(readFileSync(fd).toString()).toBe("video");
    closeSync(fd);
  });
});

describe("a FIFO where untrusted code made a file (AFK-2551)", () => {
  // Opened in a child, so an open that blocked would fail this test at its timeout rather than hold the suite's worker.
  it("is refused at once, in a lease's staging directory and as a VM's tar, never blocking the agent's thread", () => {
    const d = scratch();
    const fifo = path.join(d, "take.mp4");
    execFileSync("mkfifo", [fifo]);
    const script = `
      const a = await import(${JSON.stringify(path.join(__dirname, "agent.mts"))});
      const said = [];
      try { a.openLeaseFile(${JSON.stringify(fifo)}, ${me}); said.push("opened"); } catch (e) { said.push(e.message); }
      try { await a.unpackOut(${JSON.stringify(fifo)}, "App.app", ${JSON.stringify(path.join(d, "kept"))}); said.push("unpacked"); } catch (e) { said.push(e.message); }
      console.log(JSON.stringify(said));`;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 12_000, env: { ...process.env, AFK_HOME: path.join(d, "home") } });
    expect(child.signal, child.stderr).toBeNull();
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout.trim().split("\n").at(-1)!)).toEqual([
      "take.mp4 in the lease's staging directory is not a file its lease user wrote, so it is not read",
      "take.mp4 the VM left is not a file, so it is not read",
    ]);
  });
});

describe("a FIFO inside a tree untrusted code made (AFK-2503)", () => {
  // Read in a child, so a read that blocked would fail this test at its timeout rather than hold the suite's worker.
  it("refuses an .app whose Info.plist is a FIFO, out of a VM's tar or kept as it is, and keeps nothing of it", () => {
    const d = scratch();
    const made = path.join(d, "made");
    mkdirSync(path.join(made, "App.app"), { recursive: true });
    execFileSync("mkfifo", [path.join(made, "App.app", "Info.plist")]);
    execFileSync("tar", ["-cf", path.join(d, "out.tar"), "-C", made, "App.app"]);
    const script = `
      const a = await import(${JSON.stringify(path.join(__dirname, "agent.mts"))});
      const said = [];
      try { await a.unpackOut(${JSON.stringify(path.join(d, "out.tar"))}, "App.app", ${JSON.stringify(path.join(d, "kept"))}); said.push("unpacked"); } catch (e) { said.push(e.message); }
      try { await a.keptOnly(${JSON.stringify(path.join(made, "App.app"))}, "dir", "the build"); said.push("kept"); } catch (e) { said.push(e.message); }
      console.log(JSON.stringify(said));`;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 12_000, env: { ...process.env, AFK_HOME: path.join(d, "home") } });
    expect(child.signal, child.stderr).toBeNull();
    expect(child.status, child.stderr).toBe(0);
    expect(JSON.parse(child.stdout.trim().split("\n").at(-1)!)).toEqual([
      "App.app came out of the VM holding something that is not a file, folder or link (Info.plist), so it is not kept",
      "App.app came out of the build holding something that is not a file, folder or link (Info.plist), so it is not kept",
    ]);
    expect(existsSync(path.join(d, "kept", "App.app"))).toBe(false);
    expect(existsSync(path.join(made, "App.app"))).toBe(false);
  });
});

describe("a lease's companion socket", () => {
  it("is pinned where the lease user can't reach, and reaches its companion", async () => {
    const staging = scratch();
    const own = scratch();
    await listen(path.join(staging, "job.sock"), "companion");
    pinLeaseSocket(path.join(staging, "job.sock"), path.join(own, "c", "job.sock"), me);
    expect(lstatSync(path.join(own, "c")).mode & 0o777).toBe(0o700);
    // The lease user swaps its name afterwards: the pinned socket is still its companion's.
    rmSync(path.join(staging, "job.sock"));
    expect(await ask(path.join(own, "c", "job.sock"))).toBe("companion");
  });

  it("is refused where its name is a link to a socket of anyone else's, another lease's companion or the root helper's", async () => {
    const staging = scratch();
    const other = scratch();
    const own = scratch();
    await listen(path.join(other, "helper.sock"), "helper");
    symlinkSync(path.join(other, "helper.sock"), path.join(staging, "job.sock"));
    expect(() => pinLeaseSocket(path.join(staging, "job.sock"), path.join(own, "job.sock"), me + 1)).toThrow(/not one its lease user made/);
    expect(existsSync(path.join(own, "job.sock"))).toBe(false);
  });

  it("is refused where its name is a plain file, not a socket", () => {
    const staging = scratch();
    const own = scratch();
    writeFileSync(path.join(staging, "job.sock"), "");
    expect(() => pinLeaseSocket(path.join(staging, "job.sock"), path.join(own, "job.sock"), me)).toThrow(/not one its lease user made/);
    expect(existsSync(path.join(own, "job.sock"))).toBe(false);
  });
});

describe("an app staged for a lease user", () => {
  it("is moved in under a name nobody can guess, and readable", () => {
    const staging = scratch();
    const made = path.join(scratch(), "upload");
    mkdirSync(path.join(made, "App.app"), { recursive: true });
    writeFileSync(path.join(made, "App.app", "Info.plist"), "plist");
    const staged = stageForLease(made, staging);
    expect(path.dirname(staged)).toBe(staging);
    expect(path.basename(staged)).toMatch(/^incoming-[0-9a-f]{24}$/);
    expect(lstatSync(staged).mode & 0o777).toBe(0o755);
    expect(readFileSync(path.join(staged, "App.app", "Info.plist"), "utf8")).toBe("plist");
    unstageForLease(staged, made);
    expect(existsSync(staged)).toBe(false);
    expect(existsSync(made)).toBe(false);
  });

  it("is taken back without following a link the lease user swapped in: the agent's own directory survives", () => {
    const staging = scratch();
    const agentOwn = scratch();
    writeFileSync(path.join(agentOwn, "mac-agent.token"), "secret");
    const made = path.join(scratch(), "upload");
    mkdirSync(made);
    const staged = stageForLease(made, staging);
    // The lease user moves the app aside and puts a link to the agent's directory at its name.
    renameSync(staged, path.join(staging, "aside"));
    symlinkSync(agentOwn, staged);
    unstageForLease(staged, made);
    expect(readFileSync(path.join(agentOwn, "mac-agent.token"), "utf8")).toBe("secret");
    expect(existsSync(made)).toBe(false);
  });
});
