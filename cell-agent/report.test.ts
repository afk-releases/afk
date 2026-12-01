import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { CheckArgs } from "../src/lib/cells/types.ts";

/**
 * A check pod that hands its test report back (AFK-3178): what its pod is
 * made with, the `hand-back` container's script run for real, and the
 * agent's check task against a fake kube, its forwarder taking the report.
 */

// Read at import, so set first: quick polls, and a short wait for a report that never comes.
vi.stubEnv("CELL_CHECK_POLL_MS", "20");
vi.stubEnv("CELL_HAND_BACK_WAIT_MS", "200");
const { Agent, checkPod, readConfig, HAND_BACK_SCRIPT, REPORT_MAX_BYTES, REPORT_PACKED_MAX_BYTES } = await import("./agent.mts");
type Kube = import("./agent.mts").Kube;

const cfg = readConfig({ CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: "https://m.test", HUB_JOIN: "https://j.test", CELL_ZOT_HOST: "zot.fixture.test", CELL_CLIENT_ROLE: "r" });
const client = { id: "c1", slug: "personal", name: "Personal" };
const args: CheckArgs = {
  clientId: "c1",
  name: "afk-check-0a1b2c3d",
  image: "node:24",
  run: "npx vitest run",
  setup: null,
  setupImage: "node:24",
  env: { CI: "1" },
  memoryBytes: 512 * 1024 ** 2,
  cpuMillis: null,
  setupMemoryBytes: 512 * 1024 ** 2,
  setupCpuMillis: null,
  timeoutMs: 60_000,
  services: [],
  tree: "t".repeat(32),
  repos: [],
  report: "test-results/vitest.json",
};
const TOKEN = "r".repeat(32);

describe("a reporting check's pod (AFK-3178)", () => {
  it("copies the report out as the check ends, its path an argument, and posts it from the hand-back container", () => {
    const pod = checkPod(cfg, client, args, { net: null, gatewayCa: null, handBack: TOKEN });
    const [check, back] = pod.spec.containers;
    expect(pod.spec.containers.map((c: any) => c.name)).toEqual(["check", "hand-back"]);
    expect(check.command.slice(3)).toEqual(["check", "npx vitest run", "test-results/vitest.json"]);
    expect(check.command[2]).toContain('sh -c "$1"; code=$?; cp -f -- "/work/$2" /afk-report/report 2>/dev/null || true; ');
    expect(check.command[2]).toMatch(/echo "\$code" > \/afk-hand-back\/code.tmp && mv \/afk-hand-back\/code.tmp \/afk-hand-back\/code; exit "\$code"$/);
    expect(check.volumeMounts).toEqual(expect.arrayContaining([{ name: "report", mountPath: "/afk-report" }, { name: "hand-back-state", mountPath: "/afk-hand-back" }]));
    // A report alone hands no files back: no directory, no variable.
    expect(check.env.some((e: any) => e.name === "AFK_HANDS_BACK")).toBe(false);
    expect(pod.spec.volumes.map((v: any) => v.name)).toEqual(expect.arrayContaining(["report", "hand-back-state"]));
    expect(pod.spec.volumes.some((v: any) => v.name === "hand-back")).toBe(false);
    expect(back.volumeMounts).toEqual([
      { name: "hand-back-state", mountPath: "/afk-hand-back", readOnly: true },
      { name: "report", mountPath: "/afk-report", readOnly: true },
    ]);
    expect(back.env).toEqual([
      { name: "HAND_BACK_CODE", value: "/afk-hand-back/code" },
      { name: "REPORT_FILE", value: "/afk-report/report" },
      { name: "REPORT_URL", value: `http://afk-cell-agent.afk-cell-fixture.svc:8082/reports/${TOKEN}` },
    ]);
    expect(JSON.stringify(check)).not.toContain(TOKEN);
  });

  it("hands back files and the report together where the hub asked for both", () => {
    const pod = checkPod(cfg, client, { ...args, handsBack: true }, { net: null, gatewayCa: null, handBack: TOKEN });
    const [check, back] = pod.spec.containers;
    expect(check.env).toContainEqual({ name: "AFK_HANDS_BACK", value: "/handback" });
    expect(back.env.map((e: any) => e.name)).toEqual(["HAND_BACK_DIR", "HAND_BACK_CODE", "HAND_BACK_URL", "REPORT_FILE", "REPORT_URL"]);
  });

  it("refuses a report path out of the checkout", () => {
    for (const report of ["../etc/passwd", "/etc/passwd", "a/../../b", "a\nb"]) {
      expect(() => checkPod(cfg, client, { ...args, report }, { net: null, gatewayCa: null, handBack: TOKEN })).toThrow("a report's path is not a path in the checkout");
    }
  });
});

/** A server that keeps what is posted to it. */
async function catcher(): Promise<{ server: Server; url: string; posted: { path: string; kind: string; body: Buffer }[] }> {
  const posted: { path: string; kind: string; body: Buffer }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      posted.push({ path: req.url ?? "", kind: String(req.headers["x-afk-report"] ?? ""), body: Buffer.concat(chunks) });
      res.end("kept\n");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/reports/${TOKEN}`, posted };
}

function runScript(env: Record<string, string>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ["-e", HAND_BACK_SCRIPT], { env: { PATH: process.env.PATH ?? "", ...env } as unknown as NodeJS.ProcessEnv, encoding: "utf8", timeout: 20_000 }, (e: (Error & { code?: unknown }) | null, stdout: string, stderr: string) =>
      resolve({ status: e ? (typeof e.code === "number" ? e.code : null) : 0, stdout, stderr }),
    );
  });
}

describe("the hand-back container's script, posting a report (AFK-3178)", () => {
  let c: Awaited<ReturnType<typeof catcher>>;
  beforeAll(async () => {
    c = await catcher();
  });
  afterAll(() => c.server.close());

  const run = async (setup: (dir: string) => void, code = "1") => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-rep-"));
    writeFileSync(path.join(dir, "code"), `${code}\n`);
    setup(dir);
    const before = c.posted.length;
    const r = await runScript({ HAND_BACK_CODE: path.join(dir, "code"), REPORT_FILE: path.join(dir, "report"), REPORT_URL: c.url });
    expect(r.status, r.stderr).toBe(0);
    expect(c.posted.length).toBe(before + 1);
    return c.posted.at(-1)!;
  };

  it("posts the report gzipped after a failed check, and nothing else", async () => {
    const text = JSON.stringify({ testResults: [{ name: "/work/a.test.ts", assertionResults: [] }] });
    const p = await run((dir) => writeFileSync(path.join(dir, "report"), text));
    expect(p.path).toBe(`/reports/${TOKEN}`);
    expect(p.kind).toBe("file");
    expect(gunzipSync(p.body).toString("utf8")).toBe(text);
  });

  it("says none, a link or something else by its code alone, never with what it held", async () => {
    expect(await run(() => {})).toMatchObject({ kind: "none", body: Buffer.alloc(0) });
    const link = await run((dir) => symlinkSync("/etc/passwd", path.join(dir, "report")));
    expect(link).toMatchObject({ kind: "link", body: Buffer.alloc(0) });
    expect(await run((dir) => mkdirSync(path.join(dir, "report")))).toMatchObject({ kind: "other", body: Buffer.alloc(0) });
  });

  it("sends no report past what the lander reads, nor one past what a cell sends gzipped", async () => {
    expect(await run((dir) => writeFileSync(path.join(dir, "report"), Buffer.alloc(REPORT_MAX_BYTES + 1, 0x20)))).toMatchObject({ kind: "large", body: Buffer.alloc(0) });
    // Random bytes don't compress, so 9 MiB of them stay past 8 MiB gzipped.
    expect(await run((dir) => writeFileSync(path.join(dir, "report"), randomBytes(REPORT_PACKED_MAX_BYTES + 1024 ** 2)))).toMatchObject({ kind: "packed", body: Buffer.alloc(0) });
  });
});

function post(port: number, route: string, kind: string, body: Buffer): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: route, method: "POST", headers: { "content-type": "application/gzip", "x-afk-report": kind } }, (res: IncomingMessage) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject);
    req.end(body);
  });
}

async function agentWith(pod: (looks: number) => Record<string, any> | null, created?: (pod: Record<string, any>, port: number) => void) {
  let looks = 0;
  let port = 0;
  const kube = {
    create: async (_p: string, body: Record<string, any>) => {
      if (body.kind === "Pod") created?.(body, port);
      return body;
    },
    get: async (p: string) => (p.endsWith(`/pods/${args.name}`) ? pod(++looks) : null),
    text: async () => "1 test failed",
    remove: async () => {},
    list: async () => [],
  } as unknown as Kube;
  const agent = new Agent(cfg, kube);
  agent.served.set(client.id, client);
  const server = agent.treeForwarder(0);
  await new Promise<void>((r) => (server.listening ? r() : server.once("listening", () => r())));
  port = (server.address() as AddressInfo).port;
  return { agent, server, port };
}

const ended = (code: number, phase: string) => ({
  status: {
    phase,
    containerStatuses: [
      { name: "check", state: { terminated: { exitCode: code, reason: code === 0 ? "Completed" : "Error" } } },
      { name: "hand-back", state: phase === "Running" ? { running: {} } : { terminated: { exitCode: 0 } } },
    ],
  },
});
const tokenOf = (pod: Record<string, any>) => String(pod.spec.containers[1].env.find((e: any) => e.name === "REPORT_URL").value).split("/").at(-1)!;
const GZ = Buffer.from([0x1f, 0x8b, 1, 2, 3]);

describe("the agent's check task, with a report (AFK-3178)", () => {
  it("answers a failed check with the report its pod posted, once, and forgets the token once it ends", async () => {
    let token = "";
    const statuses: Promise<number>[] = [];
    const { agent, server, port } = await agentWith(
      (looks) => (looks < 3 ? ended(1, "Running") : ended(1, "Failed")),
      (pod, p) => {
        token = tokenOf(pod);
        statuses.push(post(p, `/reports/${token}`, "file", GZ).then(async (first) => [first, await post(p, `/reports/${token}`, "file", GZ)]).then(([a, b]) => a * 1000 + b));
      },
    );
    try {
      const r = await agent.check(args);
      // The first is kept; a second under the same token is refused.
      expect(await statuses[0]).toBe(200_404);
      expect(r).toEqual({ setup: null, check: { code: 1, reason: "Error", output: "1 test failed" }, error: null, report: { gzip: GZ.toString("base64") } });
      expect(await post(port, `/reports/${token}`, "file", GZ)).toBe(404);
      expect(agent.reports.size).toBe(0);
    } finally {
      server.close();
    }
  });

  it("keeps why there is none, refuses a kind it doesn't know and a gzip past its cap", async () => {
    for (const [kind, body, status, report] of [
      ["large", Buffer.alloc(0), 200, { missing: "large" }],
      ["<script>", Buffer.alloc(0), 400, { missing: "lost" }],
      ["file", Buffer.alloc(REPORT_PACKED_MAX_BYTES + 1), 413, { missing: "packed" }],
    ] as const) {
      const statuses: Promise<number>[] = [];
      const { agent, server } = await agentWith(
        (looks) => (looks < 3 ? ended(0, "Running") : ended(0, "Succeeded")),
        (pod, p) => void statuses.push(post(p, `/reports/${tokenOf(pod)}`, kind, body)),
      );
      try {
        const r = await agent.check(args);
        expect(await statuses[0]).toBe(status);
        expect(r.report).toEqual(report);
        // A report never makes the check pass or fail.
        expect(r.check).toMatchObject({ code: 0 });
      } finally {
        server.close();
      }
    }
  });

  it("says lost where the check ran and nothing came, and none where it never ran", async () => {
    const lost = await agentWith(() => ended(0, "Running"));
    try {
      expect((await lost.agent.check(args)).report).toEqual({ missing: "lost" });
    } finally {
      lost.server.close();
    }
    const gone = await agentWith(() => null);
    try {
      const r = await gone.agent.check(args);
      expect(r.error).toBe("the check's pod was removed before it finished");
      expect(r.report).toEqual({ missing: "none" });
    } finally {
      gone.server.close();
    }
  });

  it("asks for no report where the hub didn't: the answer carries none", async () => {
    const { agent, server } = await agentWith(() => ({ status: { phase: "Succeeded", containerStatuses: [{ name: "check", state: { terminated: { exitCode: 0, reason: "Completed" } } }] } }));
    try {
      const r = await agent.check({ ...args, report: undefined });
      expect("report" in r).toBe(false);
    } finally {
      server.close();
    }
  });
});
