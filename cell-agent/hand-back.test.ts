import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { CheckArgs, CheckHandBack, CheckHandBackPacked } from "../src/lib/cells/types.ts";

/**
 * A check pod that hands files back (AFK-2585): what its pod is made with,
 * the `hand-back` container's own script run for real, and the agent's
 * check task against a fake kube, its forwarder taking what the pod posts.
 */

// Read at import, so set first: quick polls, and a short wait for files that never come.
vi.stubEnv("CELL_CHECK_POLL_MS", "20");
vi.stubEnv("CELL_HAND_BACK_WAIT_MS", "200");
const { Agent, checkPod, readConfig, HAND_BACK_SCRIPT, HAND_BACK_MAX_BYTES } = await import("./agent.mts");
const { HAND_BACK_MAX_FILE_BYTES, HAND_BACK_MAX_UNPACKED_BYTES, HAND_BACK_TOO_LARGE_EXIT } = await import("./templates.mts");
type Kube = import("./agent.mts").Kube;

const cfg = readConfig({ CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: "https://m.test", HUB_JOIN: "https://j.test", CELL_ZOT_HOST: "zot.fixture.test", CELL_CLIENT_ROLE: "r" });
const client = { id: "c1", slug: "personal", name: "Personal" };
const args: CheckArgs = {
  clientId: "c1",
  name: "afk-check-0a1b2c3d",
  image: "node:24",
  run: "node scripts/regen.mjs",
  setup: null,
  setupImage: "node:24",
  env: { CI: "1", AFK_CHECK: "copies", AFK_HANDS_BACK: "/elsewhere" },
  memoryBytes: 512 * 1024 ** 2,
  cpuMillis: null,
  setupMemoryBytes: 512 * 1024 ** 2,
  setupCpuMillis: null,
  timeoutMs: 60_000,
  services: [],
  tree: "t".repeat(32),
  repos: [],
  handsBack: true,
};
const TOKEN = "h".repeat(32);

describe("a hand-back check's pod (AFK-2585)", () => {
  it("gives the check an empty directory outside /work, says how it ended, and posts it from a container of its own", () => {
    const pod = checkPod(cfg, client, args, { net: null, gatewayCa: null, handBack: TOKEN });
    const [check, back] = pod.spec.containers;
    expect(pod.spec.containers.map((c: any) => c.name)).toEqual(["check", "hand-back"]);
    // The check's own command runs as ever, then its code is written where hand-back waits for it.
    expect(check.command.slice(3)).toEqual(["check", "node scripts/regen.mjs"]);
    expect(check.command[2]).toContain('sh -c "$1"; code=$?; ');
    expect(check.command[2]).toMatch(/echo "\$code" > \/afk-hand-back\/code.tmp && mv \/afk-hand-back\/code.tmp \/afk-hand-back\/code; exit "\$code"$/);
    // The variable names the pod's own directory, whatever the file's env said.
    expect(check.env.filter((e: any) => e.name === "AFK_HANDS_BACK")).toEqual([{ name: "AFK_HANDS_BACK", value: "/handback" }]);
    expect(check.volumeMounts).toEqual(expect.arrayContaining([{ name: "hand-back", mountPath: "/handback" }, { name: "hand-back-state", mountPath: "/afk-hand-back" }]));
    expect(check.volumeMounts.some((m: any) => m.mountPath.startsWith("/work/"))).toBe(false);
    expect(pod.spec.volumes).toEqual(expect.arrayContaining([{ name: "hand-back", emptyDir: {} }, { name: "hand-back-state", emptyDir: {} }]));
    // Its container reads both, never writes, and holds the token the check never sees.
    expect(back.image).toBe("zot.fixture.test/mirror/docker.io/library/node:24-alpine");
    expect(back.volumeMounts).toEqual([
      { name: "hand-back", mountPath: "/handback", readOnly: true },
      { name: "hand-back-state", mountPath: "/afk-hand-back", readOnly: true },
    ]);
    expect(back.env).toContainEqual({ name: "HAND_BACK_URL", value: `http://afk-cell-agent.afk-cell-fixture.svc:8082/hand-backs/${TOKEN}` });
    expect(JSON.stringify(check)).not.toContain(TOKEN);
    expect(back.securityContext).toEqual({ allowPrivilegeEscalation: false });
  });

  it("is today's pod where no token was minted: no directory, no variable, no code written for hand-back", () => {
    const pod = checkPod(cfg, client, args);
    expect(pod.spec.containers.map((c: any) => c.name)).toEqual(["check"]);
    const [check] = pod.spec.containers;
    expect(check.command.slice(3)).toEqual(["check", "node scripts/regen.mjs"]);
    expect(check.command[2]).not.toContain("/afk-hand-back");
    // A file can't set the variable and fake a place that takes files back.
    expect(check.env.some((e: any) => e.name === "AFK_HANDS_BACK")).toBe(false);
    expect(pod.spec.volumes.some((v: any) => v.name.startsWith("hand-back"))).toBe(false);
  });

  it("packs its files only where the hub asked it to (AFK-12596)", () => {
    const backEnv = (a: CheckArgs) => checkPod(cfg, client, a, { net: null, gatewayCa: null, handBack: TOKEN }).spec.containers[1].env;
    expect(backEnv({ ...args, packHandBack: true })).toContainEqual({ name: "HAND_BACK_PACK", value: "1" });
    expect(backEnv(args).some((e: any) => e.name === "HAND_BACK_PACK")).toBe(false);
  });

  it("refuses a token that isn't one", () => {
    expect(() => checkPod(cfg, client, args, { net: null, gatewayCa: null, handBack: "../x" })).toThrow("a hand-back's token is not a token");
  });
});

/** A server that keeps what is posted to it. */
async function catcher(): Promise<{ server: Server; url: string; posted: { path: string; body: string }[] }> {
  const posted: { path: string; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      posted.push({ path: req.url ?? "", body });
      res.end("kept\n");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hand-backs/${TOKEN}`, posted };
}

/** Run the script as its container does, off this process's loop, so the catcher can answer it. */
function runScript(env: Record<string, string>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ["-e", HAND_BACK_SCRIPT], { env: { PATH: process.env.PATH ?? "", ...env } as unknown as NodeJS.ProcessEnv, encoding: "utf8", timeout: 20_000 }, (e: (Error & { code?: unknown }) | null, stdout: string, stderr: string) =>
      resolve({ status: e ? (typeof e.code === "number" ? e.code : null) : 0, stdout, stderr }),
    );
  });
}

describe("the hand-back container's script (AFK-2585)", () => {
  let c: Awaited<ReturnType<typeof catcher>>;
  beforeAll(async () => {
    c = await catcher();
  });
  afterAll(() => c.server.close());

  it("posts each plain file by its path and bytes, each removal, and anything else by its path, once the check ended 0", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-hb-"));
    mkdirSync(path.join(dir, "files/plugin/afk/evals/land"), { recursive: true });
    writeFileSync(path.join(dir, "files/plugin/afk/evals/land/_tools.json"), "{}\n");
    writeFileSync(path.join(dir, "files/top.bin"), Buffer.from([0, 255, 1]));
    symlinkSync("/etc/passwd", path.join(dir, "files/link"));
    writeFileSync(path.join(dir, "removed"), "plugin/afk/evals/gone.yaml\n\n");
    writeFileSync(path.join(dir, "code"), "0\n");
    const r = await runScript({ HAND_BACK_DIR: dir, HAND_BACK_CODE: path.join(dir, "code"), HAND_BACK_URL: c.url });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("handed back 2 file(s) and 1 removal(s)");
    const body = JSON.parse(c.posted.at(-1)!.body) as CheckHandBack;
    expect(c.posted.at(-1)!.path).toBe(`/hand-backs/${TOKEN}`);
    expect(body.files.sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: "plugin/afk/evals/land/_tools.json", content: Buffer.from("{}\n").toString("base64") },
      { path: "top.bin", content: Buffer.from([0, 255, 1]).toString("base64") },
    ]);
    expect(body.removed).toEqual(["plugin/afk/evals/gone.yaml"]);
    expect(body.odd).toEqual(["link"]);
  });

  it("refuses files past what a cell returns before it reads any of them whole (AFK-8992)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-hb-"));
    mkdirSync(path.join(dir, "files"));
    writeFileSync(path.join(dir, "files/a.txt"), "a\n");
    // Sparse, so the test writes nothing of its size: only a read would.
    writeFileSync(path.join(dir, "files/big.bin"), "");
    truncateSync(path.join(dir, "files/big.bin"), HAND_BACK_MAX_FILE_BYTES);
    writeFileSync(path.join(dir, "code"), "0\n");
    const before = c.posted.length;
    const r = await runScript({ HAND_BACK_DIR: dir, HAND_BACK_CODE: path.join(dir, "code"), HAND_BACK_URL: c.url });
    // An exit of its own, so an agent that watches the pod again reads the refusal as the change's (AFK-12596).
    expect(r.status).toBe(HAND_BACK_TOO_LARGE_EXIT);
    expect(r.stderr).toContain(`the check handed back ${HAND_BACK_MAX_FILE_BYTES + 2} bytes of files, past the 5.25 MiB a cell returns`);
    expect(c.posted.length).toBe(before);
  });

  it("packs each file with gzip where the hub asked, so files past the cap in their own bytes go back (AFK-12596)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-hb-"));
    mkdirSync(path.join(dir, "files/evals"), { recursive: true });
    // Eight eval mocks' worth of a tool list, as a change to one tool's words rewrites them: 6.2 MB, past the cap unpacked.
    const tools = JSON.stringify({ tools: Array.from({ length: 157 }, (_, i) => ({ name: `tool_${i}`, description: `Tool ${i} does its work. `.repeat(200) })) });
    for (let i = 0; i < 8; i++) writeFileSync(path.join(dir, `files/evals/case-${i}.json`), tools);
    const bytes = tools.length * 8;
    expect(bytes).toBeGreaterThan(HAND_BACK_MAX_FILE_BYTES);
    writeFileSync(path.join(dir, "code"), "0\n");
    const r = await runScript({ HAND_BACK_DIR: dir, HAND_BACK_CODE: path.join(dir, "code"), HAND_BACK_URL: c.url, HAND_BACK_PACK: "1" });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(new RegExp(`handed back 8 file\\(s\\), ${bytes} bytes gzipped to \\d+, and 0 removal\\(s\\)`));
    const body = JSON.parse(c.posted.at(-1)!.body) as CheckHandBackPacked;
    expect(body.files).toHaveLength(8);
    for (const f of body.files) {
      expect("content" in f).toBe(false);
      expect(gunzipSync(Buffer.from(f.gzip, "base64")).toString("utf8")).toBe(tools);
    }
  });

  it("refuses packed files whose gzips pass the cap, and files past what a cell unpacks before reading any (AFK-12596)", async () => {
    const before = c.posted.length;
    const dense = mkdtempSync(path.join(tmpdir(), "afk-hb-"));
    mkdirSync(path.join(dense, "files"));
    // Random bytes gzip to more than they are.
    writeFileSync(path.join(dense, "files/a.bin"), randomBytes(HAND_BACK_MAX_FILE_BYTES / 2));
    writeFileSync(path.join(dense, "files/b.bin"), randomBytes(HAND_BACK_MAX_FILE_BYTES / 2));
    writeFileSync(path.join(dense, "code"), "0\n");
    const r = await runScript({ HAND_BACK_DIR: dense, HAND_BACK_CODE: path.join(dense, "code"), HAND_BACK_URL: c.url, HAND_BACK_PACK: "1" });
    expect(r.status).toBe(HAND_BACK_TOO_LARGE_EXIT);
    expect(r.stderr).toContain(`the check handed back ${HAND_BACK_MAX_FILE_BYTES} bytes of files, more than 5.25 MiB gzipped, past what a cell returns`);
    const sparse = mkdtempSync(path.join(tmpdir(), "afk-hb-"));
    mkdirSync(path.join(sparse, "files"));
    writeFileSync(path.join(sparse, "files/big.bin"), "");
    truncateSync(path.join(sparse, "files/big.bin"), HAND_BACK_MAX_UNPACKED_BYTES + 1);
    writeFileSync(path.join(sparse, "code"), "0\n");
    const s = await runScript({ HAND_BACK_DIR: sparse, HAND_BACK_CODE: path.join(sparse, "code"), HAND_BACK_URL: c.url, HAND_BACK_PACK: "1" });
    expect(s.status).toBe(HAND_BACK_TOO_LARGE_EXIT);
    expect(s.stderr).toContain(`the check handed back ${HAND_BACK_MAX_UNPACKED_BYTES + 1} bytes of files, past the 64 MiB a cell unpacks`);
    expect(c.posted.length).toBe(before);
  });

  it("posts nothing where the check failed", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-hb-"));
    mkdirSync(path.join(dir, "files"));
    writeFileSync(path.join(dir, "files/a.txt"), "a\n");
    writeFileSync(path.join(dir, "code"), "1\n");
    const before = c.posted.length;
    const r = await runScript({ HAND_BACK_DIR: dir, HAND_BACK_CODE: path.join(dir, "code"), HAND_BACK_URL: c.url });
    expect(r.status).toBe(0);
    expect(c.posted.length).toBe(before);
  });
});

/** POST a body to the agent's forwarder, answering its status. */
function post(port: number, route: string, body: string | Buffer): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: route, method: "POST", headers: { "content-type": "application/json" } }, (res: IncomingMessage) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject);
    req.end(body);
  });
}

/**
 * An agent over a fake kube: `pod` decides how the check's pod reads at each
 * look, given how many looks there have been, and `created` is told the pod
 * once it is made, as the pod itself would start.
 */
async function agentWith(pod: (looks: number) => Record<string, any> | null, created?: (pod: Record<string, any>, port: number) => void) {
  let looks = 0;
  let port = 0;
  const removed: string[] = [];
  const kube = {
    create: async (_p: string, body: Record<string, any>) => {
      if (body.kind === "Pod") created?.(body, port);
      return body;
    },
    get: async (p: string) => (p.endsWith(`/pods/${args.name}`) ? pod(++looks) : null),
    text: async (p: string) => (p.includes("container=hand-back") ? "the agent refused what was handed back" : "regenerated 2 copies"),
    remove: async (p: string) => void removed.push(p),
    list: async () => [],
  } as unknown as Kube;
  const agent = new Agent(cfg, kube);
  agent.served.set(client.id, client);
  const server = agent.treeForwarder(0);
  await new Promise<void>((r) => (server.listening ? r() : server.once("listening", () => r())));
  port = (server.address() as AddressInfo).port;
  return { agent, server, port, removed };
}

const ended = (code: number, phase: string, hand: "running" | "done" = "done") => ({
  status: {
    phase,
    containerStatuses: [
      { name: "check", state: { terminated: { exitCode: code, reason: code === 0 ? "Completed" : "Error" } } },
      { name: "hand-back", state: hand === "running" ? { running: {} } : { terminated: { exitCode: 0 } } },
    ],
  },
});
const tokenOf = (pod: Record<string, any>) => String(pod.spec.containers[1].env.find((e: any) => e.name === "HAND_BACK_URL").value).split("/").at(-1)!;
const BACK: CheckHandBack = { files: [{ path: "gen/out.txt", content: Buffer.from("regenerated\n").toString("base64") }], removed: ["gen/old.txt"], odd: [] };

describe("the agent's check task, handing back (AFK-2585)", () => {
  it("answers a passed check with what its pod posted, and forgets the token once it ends", async () => {
    let token = "";
    const posted: Promise<number>[] = [];
    const { agent, server, port } = await agentWith(
      (looks) => (looks < 3 ? ended(0, "Running", "running") : ended(0, "Succeeded")),
      (pod, p) => {
        token = tokenOf(pod);
        posted.push(post(p, `/hand-backs/${token}`, JSON.stringify(BACK)));
      },
    );
    try {
      const r = await agent.check(args);
      expect(await posted[0]).toBe(200);
      expect(r).toEqual({ setup: null, check: { code: 0, reason: "Completed", output: "regenerated 2 copies" }, error: null, handBack: BACK });
      // Once the task has ended, nothing more is taken under its token.
      expect(await post(port, `/hand-backs/${token}`, JSON.stringify(BACK))).toBe(404);
      expect(agent.handBacks.size).toBe(0);
    } finally {
      server.close();
    }
  });

  it("hands nothing back from a failed check, even what its pod posted", async () => {
    const { agent, server } = await agentWith(
      () => ended(1, "Failed"),
      (pod, p) => void post(p, `/hand-backs/${tokenOf(pod)}`, JSON.stringify(BACK)),
    );
    try {
      const r = await agent.check(args);
      expect(r.handBack).toBeUndefined();
      expect(r.check).toMatchObject({ code: 1 });
    } finally {
      server.close();
    }
  });

  it("hands nothing back from a pod removed before it finished, as a stopped one is", async () => {
    const { agent, server } = await agentWith(
      () => null,
      (pod, p) => void post(p, `/hand-backs/${tokenOf(pod)}`, JSON.stringify(BACK)),
    );
    try {
      const r = await agent.check(args);
      expect(r.handBack).toBeUndefined();
      expect(r.error).toBe("the check's pod was removed before it finished");
    } finally {
      server.close();
    }
  });

  it("makes a passed check whose files never arrived no pass, saying why", async () => {
    const { agent, server } = await agentWith(() => ended(0, "Running", "running"));
    try {
      const r = await agent.check(args);
      expect(r.handBack).toBeUndefined();
      expect(r.check).toMatchObject({ code: null, reason: "HandBackLost", output: "regenerated 2 copies" });
      expect(r.error).toMatch(/^the check passed, but what it handed back never reached the cell's agent: the agent refused/);
    } finally {
      server.close();
    }
  });

  it("refuses a body that isn't a hand-back, or one past its size, and the check with it", async () => {
    for (const [body, code, why, reason] of [
      ['{"files":[{"path":"a"}],"removed":[],"odd":[]}', 400, "was not a hand-back's shape", "HandBackLost"],
      // Past its size, the change's own failure (AFK-12596).
      [Buffer.alloc(HAND_BACK_MAX_BYTES + 1, 0x20), 413, "more than 9 MiB", "HandBackTooLarge"],
    ] as const) {
      const statuses: Promise<number>[] = [];
      const { agent, server } = await agentWith(
        () => ended(0, "Running", "running"),
        (pod, p) => void statuses.push(post(p, `/hand-backs/${tokenOf(pod)}`, body)),
      );
      try {
        const r = await agent.check(args);
        expect(await statuses[0]).toBe(code);
        expect(r.check).toMatchObject({ code: null, reason });
        expect(r.error).toContain(why);
      } finally {
        server.close();
      }
    }
  });

  it("takes a packed hand-back as its pod posted it, for the hub to unpack (AFK-12596)", async () => {
    const packed: CheckHandBackPacked = { files: [{ path: "gen/out.txt", gzip: gzipSync(Buffer.from("regenerated\n")).toString("base64") }], removed: [], odd: [] };
    const { agent, server } = await agentWith(
      (looks) => (looks < 3 ? ended(0, "Running", "running") : ended(0, "Succeeded")),
      (pod, p) => void post(p, `/hand-backs/${tokenOf(pod)}`, JSON.stringify(packed)),
    );
    try {
      expect((await agent.check({ ...args, packHandBack: true })).handBack).toEqual(packed);
    } finally {
      server.close();
    }
  });

  it("ends a check whose hand-back container refused its files for their size the change's failure, at once, in its words (AFK-12596)", async () => {
    const refused = {
      status: {
        phase: "Running",
        containerStatuses: [
          { name: "check", state: { terminated: { exitCode: 0, reason: "Completed" } } },
          { name: "hand-back", state: { terminated: { exitCode: HAND_BACK_TOO_LARGE_EXIT } } },
        ],
      },
    };
    vi.stubEnv("CELL_HAND_BACK_WAIT_MS", "60000");
    const { agent, server } = await agentWith(() => refused);
    try {
      const started = Date.now();
      const r = await agent.check(args);
      expect(Date.now() - started).toBeLessThan(10_000);
      expect({ handBack: r.handBack, check: r.check, error: r.error }).toEqual({
        handBack: undefined,
        check: expect.objectContaining({ code: null, reason: "HandBackTooLarge", output: "regenerated 2 copies" }),
        error: "the check passed, but the agent refused what was handed back: commit what the check regenerates on the branch, so its landing hands nothing back",
      });
      // Through the hub's reader, the run ends failed: the change's, not lost to the line.
      const { cellOutcome, checkResultOf } = await import("../src/lib/cells/checks.ts");
      const outcome = cellOutcome(checkResultOf(JSON.parse(JSON.stringify(r))), args);
      expect(outcome).toMatchObject({ state: "failed", code: null });
      expect(outcome.output).toBe(`regenerated 2 copies\n[afk] ${r.error}`);
    } finally {
      server.close();
    }
  });

  it("asks for nothing where the hub didn't: an older hub's check runs as it always has", async () => {
    let made: Record<string, any> | null = null;
    const { agent, server } = await agentWith(
      () => ({ status: { phase: "Succeeded", containerStatuses: [{ name: "check", state: { terminated: { exitCode: 0, reason: "Completed" } } }] } }),
      (pod) => void (made = pod),
    );
    try {
      const r = await agent.check({ ...args, handsBack: undefined });
      expect(r).toEqual({ setup: null, check: { code: 0, reason: "Completed", output: "regenerated 2 copies" }, error: null });
      expect(made!.spec.containers.map((c: any) => c.name)).toEqual(["check"]);
    } finally {
      server.close();
    }
  });
});
