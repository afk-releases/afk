import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, describe, expect, it, vi } from "vitest";
import { parseChecks } from "../checks";
import type { CheckContext } from "./shared";

/**
 * A Mac check's services on a hub (AFK-3650): held in a pod of their own in
 * the cell that serves the product's client, up once its holder says so,
 * forwarded to the Mac job by pod rather than address, and stopped when the
 * job ends. The cell, the Mac service and the store are stubbed;
 * forwards.test.ts carries a connection through on real sockets, and
 * cell-agent/held.test.ts holds the agent's side.
 */

const asked: { action: string; args: Record<string, unknown> }[] = [];
const submitted: Record<string, unknown>[] = [];
const cell = vi.hoisted(() => ({ answer: "up" as "up" | "never", ends: [] as (string | null)[] }));
// The job's times and what the run's row was told of them (AFK-2484).
const clock = vi.hoisted(() => ({ job: {} as Record<string, unknown>, told: [] as string[] }));

vi.mock("../store/bound/clients", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/clients")>()),
  getClient: async (id: string) => ({ id, name: "Personal", cellId: "cell-1" }),
}));
vi.mock("../store/bound/landings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../store/bound/landings")>()),
  startCheckRun: async () => ({ id: "ABCDEF1234567890" }),
  finishCheckRun: async () => {},
  waitCheckRunForRoom: async (_id: string, since: string) => void clock.told.push(`room since ${since}`),
  restartCheckRunClock: async (_id: string, at: string) => void clock.told.push(`runs from ${at}`),
}));
vi.mock("../gateway/token", () => ({ runGateway: (o: { runId: string }) => ({ id: o.runId, token: "afkgw1.t" }) }));
vi.mock("../cells/coordinator", () => ({
  checkInCell: async (_cellId: string, args: Record<string, unknown>, _wait: number, onOutput?: (o: string) => void) => {
    asked.push({ action: "check", args });
    if (cell.answer === "never") return { setup: null, check: null, error: "service svc-web never passed its health check" };
    // The holder says so only once every service is up, then holds until the hub stops it.
    onOutput?.("[afk] the check's services are up");
    await new Promise((r) => setTimeout(r, 50));
    // How the line ended the held pod, where a case says (AFK-12688): its check-stop's removal reads `deleted`.
    const reason = cell.ends.shift() ?? null;
    return { setup: null, check: null, error: "the check's pod was removed before it finished", ...(reason ? { podEnd: { reason } } : {}) };
  },
  askCell: async (_cellId: string, task: { action: string; args: Record<string, unknown> }) => {
    asked.push(task);
    return { removed: true };
  },
}));
vi.mock("../mac-service/session-jobs", () => ({
  submitBuild: async (_kind: string, _session: string, _product: string, request: Record<string, unknown>) => {
    submitted.push(request);
    return { id: "job-1", kind: "test", state: "queued", result: null, log: null, error: null };
  },
  holdJobTaken: async () => ({ id: "job-1", kind: "test", state: "done", log: "▸ web:8080 on 127.0.0.1:55307", error: null, ...clock.job }),
  holdJob: async () => ({ id: "job-1", kind: "test", state: "done", log: "▸ web:8080 on 127.0.0.1:55307", error: null, ...clock.job }),
  stopJob: async () => {},
}));
vi.mock("../run-command", () => ({ git: async () => "", run: async () => "" }));
// The bundle a recording's Mac job composed, as its agent writes one (AFK-12777).
const composed = vi.hoisted(() => ({ bytes: Buffer.alloc(0) }));
vi.mock("../mac-service/files", () => ({
  fetchJobFile: async () => ({ name: "r", contentType: "application/octet-stream", body: Readable.toWeb(Readable.from([composed.bytes])) as ReadableStream<Uint8Array> }),
}));
// A built service's image, as the cell's agent answers it: for the platform of the pool its pod lands on (AFK-12328).
const builds = vi.hoisted(() => ({ asked: [] as Record<string, unknown>[], platform: "linux/amd64" as string | undefined, fail: null as string | null }));
vi.mock("../cells/images", () => ({
  buildCheckImageInCell: async (_cellId: string, opts: Record<string, unknown>) => {
    builds.asked.push(opts);
    if (builds.fail) throw new Error(builds.fail);
    const ref = `zot.cell/products/trip/check-${opts.name}@sha256:${"c".repeat(64)}`;
    return { ref, repository: ref.split("@")[0], digest: `sha256:${"c".repeat(64)}`, tag: opts.sha, ...(builds.platform ? { platform: builds.platform } : {}) };
  },
}));

const { builtArch, cellPlace, heldTargets } = await import("./cell");
const root = mkdtempSync(path.join(tmpdir(), "afk-cell-held-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const forwards = await import("../mac-service/forwards");

const file = parseChecks(`checks:
  sim:
    where: mac
    mac: { kind: journey, scheme: Trip, project: Trip.xcodeproj, device: iPhone 17e }
    run: e2e/journeys.sh
    services:
      web: { image: nginx:1, ports: [8080], health: "wget -qO- 127.0.0.1:8080" }
`);

// A Mac check whose service is built from its own Dockerfile.
const built = () =>
  parseChecks(`checks:
  sim:
    where: mac
    mac: { kind: journey, scheme: Trip, project: Trip.xcodeproj, device: iPhone 17e }
    run: e2e/journeys.sh
    services:
      web: { build: back, ports: [8080] }
`);

const ctx = {
  product: { id: "p-1", slug: "trip", name: "Trip", clientId: "c-1", repos: [] },
  repo: { name: "trip" },
  clone: "/tmp/clone",
  bare: "/tmp/bare",
  sha: "a".repeat(40),
  mainSha: "b".repeat(40),
  landingId: "land-1",
  sessionId: null,
  trigger: "land",
  shell: {},
} as unknown as CheckContext;

describe("a Mac check's services on a hub (AFK-3650)", () => {
  it("holds them in the client's cell, forwards the job to the held pod, and stops it when the job ends", async () => {
    asked.length = 0;
    submitted.length = 0;
    cell.answer = "up";
    const opened = vi.spyOn(forwards, "openForward");
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome).toMatchObject({ name: "sim", state: "passed" });

    // The held pod: the services and the candidate's tree, nothing of the check's own.
    const held = asked.find((a) => a.action === "check")!.args;
    expect(held).toMatchObject({ clientId: "c-1", name: "afk-check-abcdef12", hold: true, image: "", run: "", setup: null, repos: [], gateway: { token: "afkgw1.t" } });
    expect(held.services).toEqual([expect.objectContaining({ name: "web", image: "nginx:1", ports: [8080] })]);

    // The forward names the pod, and the Mac is told only the service and its port.
    expect(opened).toHaveBeenCalledWith([{ service: "web", port: 8080, host: "afk-check-abcdef12", hostPort: 8080, cell: { cellId: "cell-1", clientId: "c-1", pod: "afk-check-abcdef12" } }]);
    expect(submitted[0].forward).toEqual({ id: expect.any(String), services: [{ name: "web", ports: [8080] }] });

    // Stopped when the job ended.
    expect(asked).toContainEqual({ action: "check-stop", args: { clientId: "c-1", name: "afk-check-abcdef12" } });
  });

  it("errs, saying why, where the services never come up, and runs no Mac job", async () => {
    asked.length = 0;
    submitted.length = 0;
    cell.answer = "never";
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(outcome.state).toBe("error");
    expect(outcome.output).toContain("the check's services never came up in the cell");
    expect(outcome.output).toContain("svc-web never passed its health check");
    expect(submitted).toEqual([]);
  });

  it("names each declared port of each service as the held pod serves it", () => {
    const [check] = parseChecks(`checks:
  sim:
    where: mac
    mac: { scheme: App }
    services:
      a: { image: x, ports: [80, 81] }
      b: { image: y, ports: [5432] }
`).checks;
    const c = { cellId: "cell-1", clientId: "c-1", pod: "afk-check-x" };
    expect(heldTargets(check, c).map((t) => `${t.service}:${t.port}`)).toEqual(["a:80", "a:81", "b:5432"]);
  });

  it("builds a service's image for the held pod's pool, pins the pod to its platform and names it (AFK-12328)", async () => {
    asked.length = 0;
    builds.asked.length = 0;
    cell.answer = "up";
    const [outcome] = await cellPlace.run(ctx, built(), built().checks);
    expect(outcome.state).toBe("passed");
    // Asked for the held pod, and built for the platform of the pool it lands on.
    expect(builds.asked).toEqual([expect.objectContaining({ name: "sim-web", pod: { hold: true } })]);
    const held = asked.find((a) => a.action === "check")!.args;
    expect(held).toMatchObject({ hold: true, arch: "amd64" });
    expect(held.services).toEqual([expect.objectContaining({ name: "web", image: `zot.cell/products/trip/check-sim-web@sha256:${"c".repeat(64)}` })]);
    expect(outcome.output).toMatch(/\[afk\] check-sim-web: back\/Dockerfile at trip [0-9a-f]{12}, built in the cell for linux\/amd64, sha256:cccccccccccc/);

    // An agent from before names no platform: the pod is placed as it always was, and the line says nothing of one.
    asked.length = 0;
    builds.platform = undefined;
    const [older] = await cellPlace.run(ctx, built(), built().checks);
    expect(older.state).toBe("passed");
    expect(asked.find((a) => a.action === "check")!.args).not.toHaveProperty("arch");
    expect(older.output).toMatch(/built in the cell, sha256:/);
    builds.platform = "linux/amd64";
  });

  it("pins the held pod to the Arm its service was built for natively, as its cell's BuildKit is (AFK-12688)", async () => {
    asked.length = 0;
    builds.platform = "linux/arm64";
    const [outcome] = await cellPlace.run(ctx, built(), built().checks);
    expect(outcome.state).toBe("passed");
    expect(asked.find((a) => a.action === "check")!.args).toMatchObject({ hold: true, arch: "arm64" });
    expect(outcome.output).toContain("built in the cell for linux/arm64");
    builds.platform = "linux/amd64";
  });

  it("starts a failed build's line with its reason, though the build's output came with its head cut (AFK-12688)", async () => {
    submitted.length = 0;
    // buildctl's error, its stderr's tail cut mid-line as the agent keeps it.
    builds.fail = [
      "buildctl build: ed 12 static pages",
      "#14 451.3 qemu: uncaught target signal 11 (Segmentation fault) - core dumped",
      '#14 ERROR: process "/bin/sh -c pnpm build" did not complete successfully: exit code: 139',
      'error: failed to solve: process "/bin/sh -c pnpm build" did not complete successfully: exit code: 139',
    ].join("\n");
    const [outcome] = await cellPlace.run(ctx, built(), built().checks);
    expect(outcome.state).toBe("error");
    const line = outcome.output.split("\n").find((l) => l.startsWith("[afk]"));
    expect(line).toBe("[afk] qemu: uncaught target signal 11 (Segmentation fault) - core dumped — the image check-sim-web (back/Dockerfile at trip aaaaaaaaaaaa) failed to build in the cell");
    expect(outcome.output).toContain("exit code: 139");
    expect(submitted).toEqual([]);

    // The cell's own refusal, one line, is its reason.
    builds.fail = "the check names arch: amd64, and this cell's BuildKit runs on arm64, so its images weren't built: they would build under emulation";
    const [refused] = await cellPlace.run(ctx, built(), built().checks);
    expect(refused.output.split("\n").find((l) => l.startsWith("[afk]"))).toBe(`[afk] ${builds.fail} — the image check-sim-web (back/Dockerfile at trip aaaaaaaaaaaa) failed to build in the cell`);
    builds.fail = null;
  });

  it("runs a Mac check again once where the line ends its held pod under the job, and fails it where only its stop did (AFK-12688)", async () => {
    asked.length = 0;
    cell.answer = "up";
    clock.job = { state: "failed", log: "connect ECONNREFUSED 127.0.0.1:55307" };
    // Its Spot node went under the first run's job; the second's pod was only removed by its stop.
    cell.ends = ["node_lost", "deleted"];
    const [outcome] = await cellPlace.run(ctx, file, file.checks);
    expect(asked.filter((a) => a.action === "check")).toHaveLength(2);
    expect(outcome.state).toBe("failed");
    expect(outcome.output).toContain("run again: its last run was lost to the line, as its services' pod was lost with its node");

    asked.length = 0;
    cell.ends = ["evicted", "preempted"];
    const [twice] = await cellPlace.run(ctx, file, file.checks);
    expect(asked.filter((a) => a.action === "check")).toHaveLength(2);
    expect(twice.state).toBe("interrupted");
    expect(twice.output).toContain("lost to the line a second time, so the landing fails: first its services' pod was evicted from its node; then its services' pod was preempted for another");
    clock.job = {};
    cell.ends = [];
  });

  it("records a Mac journey again once where the line ends its held pod under the job, on a pod of its own, and hands back no recording where it lost both (AFK-12777)", async () => {
    // A bundle of plain files as the Mac's agent writes one: each file's header line, then its bytes.
    const result = Buffer.from(JSON.stringify({ kind: "failed", failedStep: "1. Book", error: "connect ECONNREFUSED", steps: [] }));
    composed.bytes = Buffer.concat([Buffer.from(`${JSON.stringify({ path: "result.json", size: result.length })}\n`), result]);
    const record = (out: string) => cellPlace.record({ ...ctx, landingId: null, trigger: "schedule" }, file, file.checks[0], { kit: null, out, test: { file: "e2e/book.spec.ts", name: "books" } } as never);
    asked.length = 0;
    cell.answer = "up";
    // The job failed against a pod the line took, and its recording came back failed as the product's would.
    clock.job = { state: "failed", log: "connect ECONNREFUSED 127.0.0.1:55307", result: { composed: true } };
    cell.ends = ["evicted", "deleted"];
    const again = await record(mkdtempSync(path.join(root, "out-")));
    const pods = asked.filter((a) => a.action === "check").map((a) => a.args.name);
    expect(pods).toHaveLength(2);
    expect(pods[0]).not.toBe(pods[1]);
    expect(again.state).toBe("failed");
    expect(again.result).toMatchObject({ kind: "failed", failedStep: "1. Book" });
    expect(again.output).toContain("run again: its last run was lost to the line, as its services' pod was evicted from its node");

    asked.length = 0;
    cell.ends = ["node_lost", "preempted"];
    const twice = await record(mkdtempSync(path.join(root, "out-")));
    expect(asked.filter((a) => a.action === "check")).toHaveLength(2);
    expect(twice).toMatchObject({ state: "interrupted", result: null, lineLost: { last: true } });
    expect(twice.output).toContain("lost to the line a second time, so it isn't recorded: first its services' pod was lost with its node; then its services' pod was preempted for another");
    clock.job = {};
    cell.ends = [];
  });

  it("starts a Mac check's run where a Mac took its job, its wait in the line apart, with services or without (AFK-2484)", async () => {
    cell.answer = "up";
    clock.job = { createdAt: "2026-11-20T10:00:00.000Z", startedAt: "2026-11-20T10:04:00.000Z" };
    const lone = parseChecks(`checks:
  sim:
    where: mac
    mac: { kind: journey, scheme: Trip, project: Trip.xcodeproj, device: iPhone 17e }
    run: e2e/journeys.sh
`);
    for (const checks of [file, lone]) {
      clock.told.length = 0;
      const [outcome] = await cellPlace.run(ctx, checks, checks.checks);
      expect(outcome.state).toBe("passed");
      // Whatever the services' own admission wrote before, the run's wait is the job's in the line, and its run starts on the Mac.
      expect(clock.told.slice(-2)).toEqual(["room since 2026-11-20T10:00:00.000Z", "runs from 2026-11-20T10:04:00.000Z"]);
    }
    clock.job = {};
  });
});

describe("the architecture a check's built images share (AFK-12328)", () => {
  it("is the one platform they were built for, or none where the agent named none", () => {
    expect(builtArch(new Set(["linux/arm64"]))).toBe("arm64");
    expect(builtArch(new Set(["linux/amd64"]))).toBe("amd64");
    expect(builtArch(new Set())).toBeUndefined();
  });

  it("refuses images of two platforms, which no one node runs, and a platform no check's pod may name", () => {
    expect(() => builtArch(new Set(["linux/amd64", "linux/arm64"]))).toThrow("its images were built for linux/amd64 and linux/arm64, so no one node runs them all");
    expect(() => builtArch(new Set(["linux/riscv64"]))).toThrow("its images were built for linux/riscv64, no architecture a check's pod may name");
  });
});
