import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { READER_ENV, readPagesApart, readerCommand, readerDeps, readerScript } from "./a11y-reader";

/**
 * The accessibility clock's reader in a process of its own (AFK-9229): where
 * the server finds its script, and what the server makes of what the
 * process says, each with a stand-in process for the reader.
 */

const dir = mkdtempSync(path.join(os.tmpdir(), "a11y-reader-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const real = { ...readerDeps };
afterEach(() => Object.assign(readerDeps, real));

/** A stand-in reader: `body` run by node, given the server's line on stdin. */
function standIn(body: string): void {
  readerDeps.script = () => path.join(dir, "scripts", "a11y-read.mts");
  readerDeps.command = () => ({ command: process.execPath, args: ["-e", body], cwd: dir });
}

const READ = { findings: [], unsettled: [{ page: "/", width: 320 }], undrawn: [], left: [], failed: [] };

describe("the reader's script", () => {
  it("is the one the serve script names, or the checkout's own where the server runs from it", () => {
    const named = path.join(dir, "named.mts");
    writeFileSync(named, "");
    expect(readerScript({ [READER_ENV]: named }, "/nowhere")).toBe(named);
    mkdirSync(path.join(dir, "tree", "scripts"), { recursive: true });
    writeFileSync(path.join(dir, "tree", "scripts", "a11y-read.mts"), "");
    expect(readerScript({}, path.join(dir, "tree"))).toBe(path.join(dir, "tree", "scripts", "a11y-read.mts"));
  });

  it("says why there is none, rather than reading on the server's thread", () => {
    expect(readerScript({ [READER_ENV]: path.join(dir, "gone.mts") }, dir)).toEqual({ none: `${READER_ENV} names ${path.join(dir, "gone.mts")}, which isn't there` });
    expect(readerScript({}, "/nowhere")).toEqual({ none: `this server has no accessibility reader to run: ${READER_ENV} is unset and /nowhere has no scripts/a11y-read.mts` });
  });

  it("runs through tsx from the checkout's root", () => {
    expect(readerCommand("/c/scripts/a11y-read.mts")).toEqual({ command: process.execPath, args: ["--max-old-space-size=512", "--import", "tsx", "/c/scripts/a11y-read.mts"], cwd: "/c" });
  });
});

describe("a read in the reader's process", () => {
  it("hands the reader its places and returns its read, with what it logged", async () => {
    standIn(`
      process.stdin.once("data", (c) => {
        const spec = JSON.parse(String(c));
        console.log("[afk] a11y: reading " + spec.places.length + " at " + spec.origin + " in " + spec.exe);
        process.stdout.write(JSON.stringify({ read: ${JSON.stringify(READ)} }) + "\\n", () => process.exit(0));
      });`);
    const logs: string[] = [];
    await expect(readPagesApart("http://127.0.0.1:1", [{ page: "/", width: 320 }], "/bin/chrome", { log: (l) => logs.push(l), stopMs: 60_000 })).resolves.toEqual(READ);
    expect(logs).toEqual(["[afk] a11y: reading 1 at http://127.0.0.1:1 in /bin/chrome"]);
  });

  it("fails the leg with the reader's why", async () => {
    standIn(`process.stdout.write(JSON.stringify({ failed: "no browser would start" }) + "\\n", () => process.exit(1));`);
    await expect(readPagesApart("http://x", [], "/bin/chrome", { log: () => {}, stopMs: 60_000 })).rejects.toThrow("no browser would start");
  });

  it("fails the leg where the reader ends without a read, naming its last words", async () => {
    standIn(`console.error("tsx: cannot find module"); process.exit(3);`);
    await expect(readPagesApart("http://x", [], "/bin/chrome", { log: () => {}, stopMs: 60_000 })).rejects.toThrow("the accessibility reader's process ended 3 without a read: tsx: cannot find module");
  });

  it("stops a reader that outlives its leg", async () => {
    standIn(`setInterval(() => {}, 1000);`);
    await expect(readPagesApart("http://x", [], "/bin/chrome", { log: () => {}, stopMs: 300 })).rejects.toThrow("the accessibility reader's process ended SIGTERM without a read");
  });

  it("fails the leg where there is no script, and starts nothing", async () => {
    readerDeps.script = () => ({ none: "no reader here" });
    readerDeps.command = () => {
      throw new Error("started");
    };
    await expect(readPagesApart("http://x", [], "/bin/chrome", { log: () => {}, stopMs: 60_000 })).rejects.toThrow("no reader here");
  });
});
