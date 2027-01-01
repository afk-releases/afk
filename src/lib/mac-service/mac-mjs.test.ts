import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const MAC_MJS = path.join(__dirname, "../../../mac-agent/mac.mjs");

/** A stand-in afk answering mac.mjs's calls in turn, recording each. */
async function afk(answers: ((url: string, prefer: string | undefined) => { status: number; body: unknown })[]): Promise<{ url: string; seen: string[]; server: Server }> {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url} ${req.headers.prefer ?? ""}`.trim());
    const next = answers.shift();
    const { status, body } = next ? next(req.url ?? "", req.headers.prefer as string | undefined) : { status: 500, body: { error: "no more answers" } };
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, server };
}

function run(url: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [MAC_MJS, ...args],
      {
        cwd: tmpdir(),
        env: { ...process.env, AFK_URL: url, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `http.${url}/git/.extraheader`, GIT_CONFIG_VALUE_0: "Authorization: Bearer t-1" },
      },
      (e, stdout, stderr) => resolve({ code: e ? ((e as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    );
  });
}

let server: Server | undefined;
afterEach(() => server?.close());

/** mac.mjs follows an act afk held past the machines door's cut (AFK-8135). */
describe("mac.mjs on an act afk holds past a request", () => {
  it("asks for 202, then waits on the act until it is done, printing its result", async () => {
    const stand = await afk([
      () => ({ status: 202, body: { act: "act-1", state: "running", what: "the install of b-1 on lease-1" } }),
      () => ({ status: 200, body: { act: "act-1", state: "running" } }),
      () => ({ status: 200, body: { act: "act-1", state: "done", result: { lease: "lease-1", bundleId: "com.example.app" } } }),
    ]);
    server = stand.server;
    const out = await run(stand.url, ["install", "b-1", "lease-1"]);
    expect(out.code).toBe(0);
    expect(JSON.parse(out.stdout)).toEqual({ lease: "lease-1", bundleId: "com.example.app" });
    expect(stand.seen).toEqual(["POST /api/macs/jobs/lease-1/install respond-async", "GET /api/macs/jobs/act-1?wait=1", "GET /api/macs/jobs/act-1?wait=1"]);
  });

  it("prints a result afk answered within the hold, as before", async () => {
    const stand = await afk([() => ({ status: 200, body: { lease: "lease-1", udid: "U-1", booted: true } })]);
    server = stand.server;
    const out = await run(stand.url, ["sim", "lease-1", "boot"]);
    expect(out.code).toBe(0);
    expect(JSON.parse(out.stdout)).toMatchObject({ booted: true });
  });

  it("fails on an act that failed, and reads one afk no longer knows as unknown, exit 3", async () => {
    const failed = await afk([
      () => ({ status: 202, body: { act: "act-2", state: "running" } }),
      () => ({ status: 200, body: { act: "act-2", state: "failed", error: "the till is locked" } }),
    ]);
    server = failed.server;
    const out = await run(failed.url, ["sim", "lease-1", "boot"]);
    expect(out.code).toBe(2);
    expect(out.stderr).toContain("the till is locked");
    failed.server.close();

    const gone = await afk([
      () => ({ status: 202, body: { act: "act-3", state: "running" } }),
      () => ({ status: 404, body: { error: "afk knows no act act-3 of this session's: … whether it happened is unknown" } }),
    ]);
    server = gone.server;
    const lost = await run(gone.url, ["install", "b-1", "lease-1"]);
    expect(lost.code).toBe(3);
    expect(lost.stderr).toContain("whether it happened is unknown");
  });
});

/** A lease asked from a script, on the iOS it names (AFK-15312). */
describe("mac.mjs lease", () => {
  it("sends --runtime beside the device type or the device to clone", async () => {
    const bodies: unknown[] = [];
    server = createServer((req, res) => {
      let said = "";
      req.on("data", (d) => (said += d)).on("end", () => {
        bodies.push(JSON.parse(said));
        res.writeHead(202, { "content-type": "application/json" }).end(JSON.stringify({ job: "lease-1", state: "leased" }));
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    for (const args of [["iPhone", "17", "--runtime", "iOS", "27"], ["--from", "Till", "--runtime", "iOS 27"], ["iPhone 17"]]) expect((await run(url, ["lease", ...args])).code).toBe(0);
    expect(bodies).toEqual([
      { kind: "simulator", deviceType: "iPhone 17", runtime: "iOS 27" },
      { kind: "simulator", from: "Till", runtime: "iOS 27" },
      { kind: "simulator", deviceType: "iPhone 17" },
    ]);
    expect((await run(url, ["lease", "iPhone 17", "--runtime"])).code).not.toBe(0);
  });
});
