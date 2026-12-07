import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { Agent as HttpsAgent, createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { expectRecording, receiveRecording, recordingOutcome } from "../src/lib/cells/recording.ts";
import type { CheckArgs } from "../src/lib/cells/types.ts";
import { recordEnv } from "../src/lib/check-place/shared.ts";

/**
 * A record run's pod and its route back (AFK-3519): what the pod is made
 * with, and its recording carried for real from the `hand-back` container's
 * script, through the agent's forwarder, on to the hub's receiver over TLS,
 * into the run's own directory.
 */

vi.stubEnv("CELL_CHECK_POLL_MS", "20");
// The wait for a hand-back once the check has ended, as long as a script's own timeout: the hand-back script is a node process of its own,
// and under a landing's load it can take past a short wait to boot and post, when the agent stops waiting and the post meets no forwarder (AFK-5880).
vi.stubEnv("CELL_HAND_BACK_WAIT_MS", "20000");
const { Agent, checkPod, readConfig, HAND_BACK_SCRIPT } = await import("./agent.mts");
type Kube = import("./agent.mts").Kube;

const cfg = readConfig({ CELL_NAME: "fixture", CELL_NAMESPACE: "afk-cell-fixture", HUB_MACHINES: "https://m.test", HUB_JOIN: "https://j.test", CELL_ZOT_HOST: "zot.fixture.test", CELL_CLIENT_ROLE: "r" });
const client = { id: "c1", slug: "personal", name: "Personal" };
const POD_TOKEN = "p".repeat(32);
const args: CheckArgs = {
  clientId: "c1",
  name: "afk-check-0a1b2c3d",
  image: "mcr.microsoft.com/playwright:v1.64.1",
  run: "npx playwright test --reporter=list,blob",
  setup: null,
  setupImage: "node:24",
  env: { CI: "1", NODE_OPTIONS: "--require /afk-kit/preload.cjs", AFK_KIT_OUT: "/afk-record" },
  memoryBytes: 2 * 1024 ** 3,
  cpuMillis: null,
  setupMemoryBytes: 512 * 1024 ** 2,
  setupCpuMillis: null,
  timeoutMs: 60_000,
  services: [],
  tree: "t".repeat(32),
  repos: [],
  kit: "k".repeat(32),
  record: "h".repeat(32),
  compose: { image: "afk/runner:abc123", test: { file: "e2e/pay.spec.ts", name: "a guest pays" } },
};

describe("a record run's pod (AFK-3519)", () => {
  it("unpacks the kit read-only, gives the check an empty record directory, and composes after it ends", () => {
    const pod = checkPod(cfg, client, args, { net: null, gatewayCa: null, handBack: POD_TOKEN });
    expect(pod.spec.containers.map((c: any) => c.name)).toEqual(["check", "hand-back", "compose"]);
    const [check, back, compose] = pod.spec.containers;
    const tree = pod.spec.initContainers[0];
    // A record run keeps the small request and no CPU limit: it runs on the cell's pool, not beside a landing's checks (AFK-4435).
    expect(check.resources).toEqual({ requests: { cpu: "250m", memory: String(2 * 1024 ** 3) }, limits: { memory: String(2 * 1024 ** 3) } });
    expect(tree.command[2]).toContain(`wget -qO /scratch/t.tar "http://afk-cell-agent.afk-cell-fixture.svc:8082/trees/${"k".repeat(32)}?packed=gzip"\ntar -xf /scratch/t.tar -C /afk-kit`);
    expect(tree.volumeMounts).toContainEqual({ name: "kit", mountPath: "/afk-kit" });
    expect(check.volumeMounts).toEqual(expect.arrayContaining([{ name: "kit", mountPath: "/afk-kit", readOnly: true }, { name: "record", mountPath: "/afk-record" }]));
    // The check writes its exit code for compose and hand-back alike, and holds no file of theirs.
    expect(check.command[2]).toContain("/afk-hand-back/code");
    expect(check.volumeMounts.some((m: any) => m.name === "composed")).toBe(false);
    expect(compose).toMatchObject({
      image: "zot.fixture.test/afk/runner:abc123",
      command: ["/opt/afk/bin/node", "/opt/afk/app/runner/record-compose.mts"],
      env: [
        { name: "RECORD_CODE", value: "/afk-hand-back/code" },
        { name: "RECORD_DIR", value: "/afk-record" },
        { name: "COMPOSED_DIR", value: "/afk-composed" },
        { name: "RECORD_TEST", value: JSON.stringify(args.compose!.test) },
      ],
      volumeMounts: [
        { name: "hand-back-state", mountPath: "/afk-hand-back", readOnly: true },
        { name: "record", mountPath: "/afk-record", readOnly: true },
        { name: "composed", mountPath: "/afk-composed" },
      ],
      securityContext: { allowPrivilegeEscalation: false },
    });
    // Only what compose made goes back, and only once it says so.
    expect(back.env).toEqual([
      { name: "HAND_BACK_CODE", value: "/afk-hand-back/code" },
      { name: "RECORD_DIR", value: "/afk-composed" },
      { name: "RECORD_READY", value: "/afk-composed/result.json" },
      { name: "RECORD_URL", value: `http://afk-cell-agent.afk-cell-fixture.svc:8082/recordings/${POD_TOKEN}` },
    ]);
    expect(back.volumeMounts).toEqual([
      { name: "hand-back-state", mountPath: "/afk-hand-back", readOnly: true },
      { name: "composed", mountPath: "/afk-composed", readOnly: true },
    ]);
    // Neither token reaches the check, nor the hub's anywhere in the pod.
    expect(JSON.stringify(check)).not.toContain(POD_TOKEN);
    expect(JSON.stringify(pod)).not.toContain("h".repeat(32));
    expect(pod.spec.volumes.map((v: any) => v.name)).toEqual(expect.arrayContaining(["kit", "record", "composed", "hand-back-state"]));
    expect(pod.spec.volumes.some((v: any) => v.name === "hand-back")).toBe(false);
  });

  it("gives a terminal journey's check the runner's busybox read-only, and an http one's services the receiver's name (AFK-3699)", () => {
    const pod = checkPod(cfg, client, { ...args, services: [{ name: "api", aliases: [], image: "node:24", command: null, env: {}, files: [], health: null, ports: [3100], memoryBytes: null, cpuMillis: null } as never], compose: { ...args.compose!, surfaces: { terminal: true, http: true, browser: false } } }, { net: null, gatewayCa: null, handBack: POD_TOKEN });
    const pty = pod.spec.initContainers.find((c: any) => c.name === "pty");
    expect(pty).toMatchObject({ image: expect.stringContaining("afk/runner:abc123"), command: ["cp", "/bin/busybox", "/afk-pty/busybox"], volumeMounts: [{ name: "pty", mountPath: "/afk-pty" }] });
    // It runs before setup and the services, so the check finds it whole.
    expect(pod.spec.initContainers.map((c: any) => c.name).slice(0, 2)).toEqual(["tree", "pty"]);
    const check = pod.spec.containers.find((c: any) => c.name === "check");
    expect(check.volumeMounts).toContainEqual({ name: "pty", mountPath: "/afk-pty", readOnly: true });
    expect(pod.spec.volumes).toContainEqual({ name: "pty", emptyDir: {} });
    expect(pod.spec.hostAliases).toEqual([{ ip: "127.0.0.1", hostnames: ["api", "afk-webhooks"] }]);
    const compose = pod.spec.containers.find((c: any) => c.name === "compose");
    expect(compose.env).toContainEqual({ name: "RECORD_SURFACES", value: JSON.stringify({ terminal: true, http: true, browser: false }) });
    // A browser's run gets neither.
    const plain = checkPod(cfg, client, args, { net: null, gatewayCa: null, handBack: POD_TOKEN });
    expect(plain.spec.initContainers.some((c: any) => c.name === "pty")).toBe(false);
    expect(plain.spec.hostAliases).toBeUndefined();
    expect(plain.spec.containers.find((c: any) => c.name === "compose").env.some((e: any) => e.name === "RECORD_SURFACES")).toBe(false);
  });

  it("runs a record run's setup without the kit's preload, which only the check mounts, and node starts there (AFK-5330)", async () => {
    // The env the hub's cell place gives a record run, so a change to the preload's words meets this test.
    const env = recordEnv({ CI: "1", NODE_OPTIONS: "--max-old-space-size=2048" });
    const pod = checkPod(cfg, client, { ...args, env, setup: "pnpm install --frozen-lockfile" }, { net: null, gatewayCa: null, handBack: POD_TOKEN });
    const setup = pod.spec.initContainers.find((c: any) => c.name === "setup");
    const check = pod.spec.containers.find((c: any) => c.name === "check");
    const of = (c: any) => Object.fromEntries(c.env.filter((e: any) => "value" in e).map((e: any) => [e.name, e.value]));
    expect(setup.volumeMounts.some((m: any) => m.name === "kit")).toBe(false);
    expect(of(setup).NODE_OPTIONS).toBe("--max-old-space-size=2048");
    expect(of(setup).AFK_KIT_OUT).toBeUndefined();
    expect(of(setup).CI).toBe("1");
    // The check keeps both, since the recording is made by them.
    expect(of(check).NODE_OPTIONS).toBe(env.NODE_OPTIONS);
    expect(of(check).NODE_OPTIONS).toContain("--require /afk-kit/preload.cjs");
    expect(of(check).AFK_KIT_OUT).toBe(env.AFK_KIT_OUT);
    // Where no /afk-kit is, as in setup's container, node exits on the check's env and starts on setup's.
    const node = (e: Record<string, string>) =>
      new Promise<number | null>((resolve) => execFile(process.execPath, ["-e", "0"], { env: { PATH: process.env.PATH ?? "", ...e } as unknown as NodeJS.ProcessEnv }, (err: (Error & { code?: unknown }) | null) => resolve(err ? (typeof err.code === "number" ? err.code : 1) : 0)));
    expect(await node(of(check))).not.toBe(0);
    expect(await node(of(setup))).toBe(0);
    // A setup whose only NODE_OPTIONS was the preload takes none.
    const bare = checkPod(cfg, client, { ...args, env: recordEnv({}), setup: "true" }, { net: null, gatewayCa: null, handBack: POD_TOKEN });
    expect(of(bare.spec.initContainers.find((c: any) => c.name === "setup")).NODE_OPTIONS).toBeUndefined();
  });

  it("names a still's attachment to compose, with no kit", () => {
    const pod = checkPod(cfg, client, { ...args, kit: undefined, compose: { ...args.compose!, attachment: "form" } }, { net: null, gatewayCa: null, handBack: POD_TOKEN });
    const compose = pod.spec.containers.find((c: any) => c.name === "compose");
    expect(compose.env).toContainEqual({ name: "RECORD_ATTACHMENT", value: "form" });
    expect(pod.spec.volumes.some((v: any) => v.name === "kit")).toBe(false);
  });

  it("takes no kit for a run that names none, and refuses a recording with no image to compose it, or a kit or recording that isn't a token", () => {
    const pod = checkPod(cfg, client, { ...args, kit: undefined }, { net: null, gatewayCa: null, handBack: POD_TOKEN });
    expect(pod.spec.volumes.some((v: any) => v.name === "kit")).toBe(false);
    expect(pod.spec.initContainers[0].command[2]).not.toContain("/afk-kit");
    expect(() => checkPod(cfg, client, { ...args, compose: undefined }, { net: null, gatewayCa: null, handBack: POD_TOKEN })).toThrow("a record run names no runner image to compose it with");
    expect(() => checkPod(cfg, client, { ...args, kit: "../x" }, { net: null, gatewayCa: null, handBack: POD_TOKEN })).toThrow("a record run's kit or recording is not a token");
    expect(() => checkPod(cfg, client, { ...args, record: "a b" }, { net: null, gatewayCa: null, handBack: POD_TOKEN })).toThrow("a record run's kit or recording is not a token");
    expect(() => checkPod(cfg, client, { ...args, kit: null as unknown as string }, { net: null, gatewayCa: null, handBack: POD_TOKEN })).toThrow("a record run's kit or recording is not a token");
    expect(() => checkPod(cfg, client, { ...args, record: null as unknown as string }, { net: null, gatewayCa: null, handBack: POD_TOKEN })).toThrow("a record run's kit or recording is not a token");
    expect(() => checkPod(cfg, client, { ...args, compose: { ...args.compose!, image: "https://elsewhere/x" } }, { net: null, gatewayCa: null, handBack: POD_TOKEN })).toThrow("is not an image in the cell's Zot");
  });
});

function runScript(env: Record<string, string>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ["-e", HAND_BACK_SCRIPT], { env: { PATH: process.env.PATH ?? "", ...env } as unknown as NodeJS.ProcessEnv, encoding: "utf8", timeout: 20_000 }, (e: (Error & { code?: unknown }) | null, stdout: string, stderr: string) =>
      resolve({ status: e ? (typeof e.code === "number" ? e.code : null) : 0, stdout, stderr }),
    );
  });
}

describe("a recording, carried from the pod to the hub (AFK-3519)", () => {
  let hub: ReturnType<typeof createHttpsServer>;
  let hubUrl = "";
  const cellId = "cell-fixture";
  beforeAll(async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "afk-hubtls-"));
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-keyout", path.join(dir, "k"), "-out", path.join(dir, "c")], { cwd: dir, stdio: "ignore" });
    // The hub's route, as /api/cells/agent/recording/[token] runs it for an agent of `cellId`.
    hub = createHttpsServer({ key: readFileSync(path.join(dir, "k")), cert: readFileSync(path.join(dir, "c")) }, (req, res) => {
      const token = (req.url ?? "").split("/").at(-1)!;
      void receiveRecording(cellId, token, Readable.toWeb(req) as ReadableStream<Uint8Array>).then((r) => {
        res.writeHead(r.status, { "content-type": "application/json" });
        res.end(JSON.stringify(r.status === 200 ? { ok: true, kept: r.text } : { error: r.text }));
      });
    });
    await new Promise<void>((r) => hub.listen(0, "127.0.0.1", r));
    hubUrl = `https://127.0.0.1:${(hub.address() as AddressInfo).port}`;
  });
  afterAll(() => hub.close());

  /** An agent on a fake kube whose pod ends as `phase` once the script has run, with the hub at `hubUrl`. */
  async function agentFor(hubToken: string, composed: string) {
    let port = 0;
    let scripted: Promise<{ status: number | null; stdout: string; stderr: string }> | null = null;
    let created: Record<string, any> | null = null;
    const state = mkdtempSync(path.join(tmpdir(), "afk-state-"));
    const kube = {
      create: async (_p: string, body: Record<string, any>) => {
        if (body.kind === "Pod") {
          created = body;
          const back = body.spec.containers.find((c: any) => c.name === "hand-back");
          const env = Object.fromEntries(back.env.map((e: any) => [e.name, e.value]));
          writeFileSync(path.join(state, "code"), "0\n");
          scripted = runScript({
            HAND_BACK_CODE: path.join(state, "code"),
            RECORD_DIR: composed,
            RECORD_READY: path.join(composed, "result.json"),
            RECORD_URL: String(env.RECORD_URL).replace("http://afk-cell-agent.afk-cell-fixture.svc:8082", `http://127.0.0.1:${port}`),
          });
        }
        return body;
      },
      get: async () => {
        const done = scripted ? await Promise.race([scripted.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 10))]) : false;
        return {
          status: {
            phase: done ? "Succeeded" : "Running",
            containerStatuses: [
              { name: "check", state: { terminated: { exitCode: 0, reason: "Completed" } } },
              { name: "compose", state: { terminated: { exitCode: 0 } } },
              { name: "hand-back", state: done ? { terminated: { exitCode: 0 } } : { running: {} } },
            ],
          },
        };
      },
      text: async () => "2 passed",
      remove: async () => {},
      list: async () => [],
    } as unknown as Kube;
    const agent = new Agent({ ...cfg, machines: hubUrl }, kube);
    agent.https = new HttpsAgent({ rejectUnauthorized: false });
    agent.served.set(client.id, client);
    const server = agent.treeForwarder(0);
    await new Promise<void>((r) => (server.listening ? r() : server.once("listening", () => r())));
    port = (server.address() as AddressInfo).port;
    const answer = await agent.check({ ...args, record: hubToken });
    server.close();
    return { answer, script: await scripted!, pod: created! };
  }

  it("hands back only what compose made, its plain files alone, into the run's own directory", async () => {
    const composed = mkdtempSync(path.join(tmpdir(), "afk-composed-"));
    writeFileSync(path.join(composed, "clip.mp4"), Buffer.alloc(3 * 1024 ** 2, 7));
    writeFileSync(path.join(composed, "result.json"), JSON.stringify({ kind: "recorded", durationMs: 9000, steps: [{ title: "Order", offsetMs: 0 }] }));
    symlinkSync("/etc/passwd", path.join(composed, "stolen"));
    const out = path.join(mkdtempSync(path.join(tmpdir(), "afk-out-")), "out");
    mkdirSync(out);
    const hubToken = expectRecording(cellId, out);
    const { answer, script } = await agentFor(hubToken, composed);
    expect(script.status, script.stderr).toBe(0);
    expect(script.stdout).toContain("left out of the recording, not plain files: stolen");
    expect(script.stdout, script.stderr).toContain("handed back the recording, 2 file(s)");
    expect(answer.recording).toEqual({ sent: true });
    expect(answer.check).toMatchObject({ code: 0 });
    expect(readdirSync(out).sort()).toEqual(["clip.mp4", "result.json"]);
    expect(readFileSync(path.join(out, "clip.mp4")).equals(Buffer.alloc(3 * 1024 ** 2, 7))).toBe(true);
    expect(recordingOutcome(hubToken)).toEqual({ received: { files: 2, bytes: 3 * 1024 ** 2 + readFileSync(path.join(out, "result.json")).length } });
  });

  it("answers with the hub's refusal where the hub expects nothing under that token", async () => {
    const composed = mkdtempSync(path.join(tmpdir(), "afk-composed-"));
    writeFileSync(path.join(composed, "result.json"), "{}");
    const { answer, script } = await agentFor("n".repeat(32), composed);
    expect(script.stderr).toContain("the recording was refused: 502 the hub refused the recording: no run is waiting on that recording from this cell");
    expect(answer.recording).toEqual({ error: "the hub refused the recording: 404 no run is waiting on that recording from this cell" });
  });
});
