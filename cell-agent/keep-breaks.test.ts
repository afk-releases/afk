import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * A check pod's keep scripts, run by `node -e` from their own text as the
 * pod runs them, against an agent whose answer breaks off after its headers
 * (AFK-8646): each says nothing was kept and ends, rather than holding its
 * pod until the pod's deadline. A reset after the headers fires the
 * request's error and then the response's, and each still says so once.
 */

const { KEEP_OUT_SCRIPT, KEEP_STAGE_SCRIPT } = await import("./templates.mts");
const sh = promisify(execFile);

let dir = "";
let server: Server;
let base = "";
beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "afk-keep-breaks-"));
  server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/plain", "content-length": "64" });
      res.write("kep");
      const reset = (req.url ?? "").startsWith("/reset/");
      setTimeout(() => (reset ? res.socket?.resetAndDestroy() : res.socket?.destroy()), 50);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

describe.each([
  ["closed", "/keeps/token", /^\[afk\] nothing kept: aborted$/, /^\[afk\] nothing it keeps was sent: aborted$/],
  ["reset", "/reset/token", /^\[afk\] nothing kept: read ECONNRESET$/, /^\[afk\] nothing it keeps was sent: read ECONNRESET$/],
])("the keep scripts on an answer %s after its headers", (_how, route, stageSays, outSays) => {
  const url = () => base + route;
  it("keep-stage says nothing was kept, once, and ends", async () => {
    const file = path.join(dir, "keep.tar");
    writeFileSync(file, "what setup made");
    const at = Date.now();
    const { stdout } = await sh("node", ["-e", KEEP_STAGE_SCRIPT], { cwd: dir, env: { ...process.env, KEEP_FILE: file, KEEP_URL: url() }, timeout: 10_000 });
    expect(stdout.trim()).toMatch(stageSays);
    expect(Date.now() - at).toBeLessThan(5_000);
  });

  it("keep-out says nothing was sent, once, and ends", async () => {
    const root = path.join(dir, `out${route.split("/")[1]}`) + "/";
    for (const d of ["work/dist", "state", "scratch"]) await sh("mkdir", ["-p", root + d], { cwd: dir });
    writeFileSync(`${root}work/dist/a.js`, "built");
    writeFileSync(`${root}state/code`, "0\n");
    const at = Date.now();
    const { stdout } = await sh("node", ["-e", KEEP_OUT_SCRIPT], { cwd: root, env: { ...process.env, KEEP_CODE: `${root}state/code`, KEEP_PATHS: JSON.stringify(["work/dist"]), KEEP_FILE: `${root}scratch/out.tar`, KEEP_URL: url(), KEEP_ROOT: root }, timeout: 10_000 });
    expect(stdout.trim()).toMatch(outSays);
    expect(Date.now() - at).toBeLessThan(5_000);
  });
});
