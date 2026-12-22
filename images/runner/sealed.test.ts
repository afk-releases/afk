import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, openSync, readFileSync, readSync, closeSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

/*
 * The runner's seal (AFK-9773, section 4 of AFK-9772's record): sealed.c,
 * compiled as the runner image compiles it, makes a process non-dumpable, so
 * its ancestor, which Yama's ptrace scope 1 doesn't stop, still can't read
 * its environ or memory, where the token sits. A node reading 0, or with no
 * Yama, stops nothing more, so this is what holds there. Skipped where there
 * is no C compiler or no Node headers to build it with.
 */

const ROOT = path.resolve(__dirname, "../..");
const HEADERS = path.join(path.dirname(path.dirname(process.execPath)), "include", "node");
const cc = spawnSync("cc", ["--version"], { cwd: tmpdir() }).status === 0;
const buildable = process.platform === "linux" && cc && existsSync(path.join(HEADERS, "node_api.h"));
const dir = mkdtempSync(path.join(tmpdir(), "afk-sealed-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function build(): string {
  const out = path.join(dir, "sealed.node");
  if (!existsSync(out)) {
    const made = spawnSync("cc", ["-shared", "-fPIC", "-O2", `-I${HEADERS}`, "-DNODE_GYP_MODULE_NAME=sealed", "-o", out, path.join(__dirname, "sealed.c")], { cwd: dir, encoding: "utf8" });
    if (made.status !== 0) throw new Error(made.stderr);
  }
  return out;
}

const SECRET = "afkgw2.sealed-test-secret.0123456789";

/** A child node that holds the secret in its environ and its heap, sealed or not, and says when it's ready. */
function holder(addon: string | null): Promise<{ pid: number; sealed: string; stop: () => void }> {
  const code = [
    `const m = { exports: {} };`,
    `let sealed = "none";`,
    `if (process.argv[1]) { process.dlopen(m, process.argv[1]); sealed = String(m.exports.sealed); }`,
    `globalThis.kept = Buffer.from(process.env.HELD);`,
    `console.log("ready " + sealed);`,
    `setInterval(() => {}, 1000);`,
  ].join("\n");
  const child = spawn(process.execPath, ["-e", code, addon ?? ""], { env: { NODE_ENV: "test", PATH: process.env.PATH ?? "", HELD: SECRET }, stdio: ["ignore", "pipe", "inherit"] });
  return new Promise((resolve, reject) => {
    child.stdout.on("data", (d: Buffer) => {
      const m = /ready (\S+)/.exec(d.toString("utf8"));
      if (m) resolve({ pid: child.pid!, sealed: m[1], stop: () => child.kill("SIGKILL") });
    });
    child.on("error", reject);
  });
}

/** What the ancestor reads of the child: its environ, and a page of its memory, or the error each gives. */
function readAsAncestor(pid: number): { environ: string; mem: string } {
  const environ = (() => {
    try {
      return readFileSync(`/proc/${pid}/environ`, "utf8").includes(SECRET) ? "read, the secret in it" : "read";
    } catch (e) {
      return (e as NodeJS.ErrnoException).code ?? "failed";
    }
  })();
  const mem = (() => {
    try {
      const maps = readFileSync(`/proc/${pid}/maps`, "utf8").split("\n").find((l) => / r[w-]-p /.test(l));
      const start = BigInt(`0x${maps!.split("-")[0]}`);
      const fd = openSync(`/proc/${pid}/mem`, "r");
      try {
        readSync(fd, Buffer.alloc(64), 0, 64, start);
      } finally {
        closeSync(fd);
      }
      return "read";
    } catch (e) {
      return (e as NodeJS.ErrnoException).code ?? "failed";
    }
  })();
  return { environ, mem };
}

describe.runIf(buildable)("the runner's seal (AFK-9773)", () => {
  it("leaves an ordinary child readable by its ancestor, which is what a node with no ptrace scope allows", async () => {
    const child = await holder(null);
    try {
      expect(child.sealed).toBe("none");
      expect(readAsAncestor(child.pid)).toEqual({ environ: "read, the secret in it", mem: "read" });
    } finally {
      child.stop();
    }
  });

  it("makes a child that loads it unreadable by its ancestor: neither its environ nor its memory", async () => {
    const child = await holder(build());
    try {
      expect(child.sealed).toBe("true");
      expect(readAsAncestor(child.pid)).toEqual({ environ: "EACCES", mem: "EACCES" });
    } finally {
      child.stop();
    }
  });
});

describe("a pod's runner behind a gateway (AFK-9773)", () => {
  it("doesn't start where it can't seal itself, before it trades any ticket", () => {
    // A checkout has no runner image's sealed.node beside it, as a pod's broken image wouldn't.
    const out = spawnSync(process.execPath, ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", path.join(ROOT, "runner", "runner.mts")], {
      env: { NODE_ENV: "test", PATH: process.env.PATH ?? "", AFK_GATEWAY: "afk-gateway.cell.svc", AFK_BOOT_TICKET: "afkboot_unspent", AFK_SERVER: "http://127.0.0.1:9" },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(out.status).toBe(3);
    expect(out.stderr).toContain("can't make itself non-dumpable");
  });
});
