import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SIMREC = path.join(__dirname, "../../../plugin/afk/driving/simrec.mjs");

type Answer = (req: IncomingMessage, res: ServerResponse) => void;

/** A stand-in afk with one lease: it starts a recording, and answers each stop in turn, recording each call. */
async function afk(stops: Answer[]): Promise<{ url: string; seen: string[]; server: Server }> {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    req.resume();
    if (req.url === "/api/macs/jobs") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jobs: [{ job: "lease-1", kind: "simulator", state: "leased", result: { udid: "U-1" } }] }));
      return;
    }
    if (req.url === "/api/macs/jobs/lease-1/recordings") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ recording: "r-1", lease: "lease-1" }));
      return;
    }
    const next = stops.shift();
    if (next) next(req, res);
    else res.writeHead(409, { "content-type": "application/json" }).end(JSON.stringify({ error: "no more answers" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, server };
}

/** simrec run until it has started, then stopped as a rehearsal stops it. */
function record(url: string, out: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SIMREC, "U-1", out], {
      cwd: tmpdir(),
      env: { ...process.env, AFK_URL: url, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `http.${url}/git/.extraheader`, GIT_CONFIG_VALUE_0: "Authorization: Bearer t-1" },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString();
      if (/zero_epoch_ms=/.test(stdout) && !child.killed) child.kill("SIGTERM");
    });
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

const still = (why: string): Answer => (_req, res) => res.writeHead(503, { "content-type": "application/json", "retry-after": "3" }).end(JSON.stringify({ error: why }));

let server: Server | undefined;
let dir = "";
afterEach(() => {
  server?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/** simrec on a stop afk answers before the clip is ready (AFK-8181): it asks again, and the take its Mac kept comes back whole. */
describe("simrec.mjs on a stop the lease's Mac is slow to answer", () => {
  it("asks again on afk's 503 while the Mac finishes the take and while it still sends it, then writes the clip whole", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-simrec-"));
    const stand = await afk([
      still("the lease's Mac is still finishing the recording after 50 s"),
      still("the lease's Mac did not send the recording yet: recording r-1 is being sent already"),
      (_req, res) => res.writeHead(200, { "content-type": "video/mp4", "x-afk-turns": JSON.stringify([{ orientation: 1, at: 5 }]) }).end("whole-clip"),
    ]);
    server = stand.server;
    const out = path.join(dir, "clip.mp4");
    const ran = await record(stand.url, out);
    expect(ran.code, ran.stderr).toBe(0);
    expect(readFileSync(out, "utf8")).toBe("whole-clip");
    expect(ran.stdout).toContain("orientation=1 at=5");
    expect(stand.seen.filter((s) => s.endsWith("/stop"))).toHaveLength(3);
    expect(ran.stderr).toContain("afk answered 503 to the stop; asking again");
  }, 30_000);

  it("asks again on a clip that broke off, and never leaves the short one as the clip", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "afk-simrec-"));
    const stand = await afk([
      (_req, res) => {
        res.writeHead(200, { "content-type": "video/mp4", "content-length": "10" });
        res.write("whole");
        setTimeout(() => res.socket?.destroy(), 20);
      },
      (_req, res) => res.writeHead(200, { "content-type": "video/mp4" }).end("whole-clip"),
    ]);
    server = stand.server;
    const out = path.join(dir, "clip.mp4");
    const ran = await record(stand.url, out);
    expect(ran.code, ran.stderr).toBe(0);
    expect(readFileSync(out, "utf8")).toBe("whole-clip");
    expect(ran.stderr).toContain("did not arrive whole");
  }, 30_000);
});
