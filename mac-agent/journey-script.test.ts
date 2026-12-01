import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

/**
 * The journey script itself (AFK-1858), run by bash against a fake `xcrun`
 * and a fake companion that binds its socket: what the product's command is
 * told and isn't, that its exit is the run's, and that the device and the
 * companion go however it ends. pipeline.test.ts holds what the agent asks
 * of a place around it.
 */

const root = realpathSync(mkdtempSync(path.join(tmpdir(), "afk-journey-")));
process.env.AFK_HOME = path.join(root, "agent-home");
const { JOURNEY_SCRIPT, journeyEnv } = await import("./agent.mts");
afterAll(() => rmSync(root, { recursive: true, force: true }));

const bin = path.join(root, "bin");
const calls = path.join(root, "xcrun.log");
spawnSync("mkdir", ["-p", bin]);
writeFileSync(
  path.join(bin, "xcrun"),
  [
    "#!/bin/bash",
    `echo "$*" >> ${JSON.stringify(calls)}`,
    '[ "$4" = create ] && echo FAKE-UDID-1',
    // A recording (AFK-1864): started, then finished into its file on SIGINT, as simctl's is.
    'if [ "$4" = io ] && [ "$6" = recordVideo ]; then out="${@: -1}"; trap \'echo video > "$out"; exit 0\' INT; echo "Recording started" >&2; while :; do sleep 0.05; done; fi',
    '[ "$2" = --set ] && [ "$4" = list ] && echo \'{"devices":{}}\'',
    "exit 0",
    "",
  ].join("\n"),
);
chmodSync(path.join(bin, "xcrun"), 0o755);
const companion = path.join(root, "companion.mjs");
writeFileSync(
  companion,
  `#!/usr/bin/env node
import { createServer } from "node:net";
const at = process.argv[process.argv.indexOf("--grpc-domain-sock") + 1];
createServer().listen(at);
process.on("SIGTERM", () => process.exit(0));
`,
);
chmodSync(companion, 0o755);

function runJourney(run: string, sock: string, record?: { out: string; kit?: string }) {
  rmSync(calls, { force: true });
  const set = path.join(root, `sims-${path.basename(sock)}`);
  const kit = record?.kit ?? path.resolve(__dirname, "..", "plugin", "afk", "driving");
  const env = journeyEnv({ jobId: "job-script-1", run, device: "iPhone 17", set, app: "/fake/App.app", bundleId: "com.acme.app", companion, appium: null, record: record ? { kit, node: process.execPath, out: record.out } : null });
  const r = spawnSync("/bin/bash", ["-c", JOURNEY_SCRIPT], {
    cwd: root,
    env: { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: root, ...env, AFK_JOURNEY_SOCKET: sock, API_PORT: "54321" },
    encoding: "utf8",
    timeout: 60_000,
  });
  return { ...r, set, xcrun: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [] };
}

describe("the journey script (AFK-1858)", () => {
  it("boots and installs, runs the command told where the simulator and its companion are, and gives the device back", () => {
    const sock = path.join(root, "a.sock");
    const out = path.join(root, "seen.env");
    const r = runJourney(`env > ${JSON.stringify(out)}`, sock);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    const seen = Object.fromEntries(readFileSync(out, "utf8").trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    expect(seen).toMatchObject({ AFK_SIM_UDID: "FAKE-UDID-1", IDB_COMPANION: sock, AFK_SIM_SET: r.set, AFK_APP: "/fake/App.app", AFK_APP_BUNDLE_ID: "com.acme.app", APPIUM_URL: "", API_PORT: "54321" });
    // What afk told the script stays the script's.
    for (const k of ["AFK_JOURNEY_RUN", "AFK_JOURNEY_SOCKET", "AFK_IDB_COMPANION_BIN", "AFK_SIM_DEVICE"]) expect(seen).not.toHaveProperty(k);
    expect(r.xcrun).toEqual([
      `simctl --set ${r.set} create afk-journey iPhone 17`,
      `simctl --set ${r.set} boot FAKE-UDID-1`,
      `simctl --set ${r.set} bootstatus FAKE-UDID-1 -b`,
      `simctl --set ${r.set} install FAKE-UDID-1 /fake/App.app`,
      `simctl --set ${r.set} shutdown FAKE-UDID-1`,
      `simctl --set ${r.set} delete FAKE-UDID-1`,
    ]);
    expect(r.stdout).toContain("iPhone 17 (FAKE-UDID-1) booted, App.app installed");
    expect(existsSync(sock)).toBe(false);
  });

  it("exits as the command does, and still gives the device back", () => {
    const sock = path.join(root, "b.sock");
    const r = runJourney("echo journey failed; exit 3", sock);
    expect(r.status).toBe(3);
    expect(r.stdout).toContain("journey failed");
    expect(r.xcrun.slice(-2)).toEqual([`simctl --set ${r.set} shutdown FAKE-UDID-1`, `simctl --set ${r.set} delete FAKE-UDID-1`]);
    expect(existsSync(sock)).toBe(false);
  });

  it("records the simulator (AFK-1864): the recorder takes the companion's socket, the command runs with afk's preload, and the video is finished before the device goes", () => {
    const sock = path.join(root, "r.sock");
    const out = path.join(root, "rec-out");
    const seenAt = path.join(root, "seen-r.env");
    const r = runJourney(`env > ${JSON.stringify(seenAt)}; test -S "$IDB_COMPANION" && echo proxy-up`, sock, { out });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("recording iPhone 17, and its taps at");
    expect(r.stdout).toContain("proxy-up");
    const seen = Object.fromEntries(readFileSync(seenAt, "utf8").trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    const kit = path.resolve(__dirname, "..", "plugin", "afk", "driving");
    expect(seen).toMatchObject({ IDB_COMPANION: sock, AFK_KIT_OUT: out, PLAYWRIGHT_BLOB_OUTPUT_DIR: path.join(out, "blob"), NODE_OPTIONS: `--require "${kit}/preload.cjs"` });
    for (const k of ["AFK_RECORD_OUT", "AFK_RECORD_KIT", "AFK_RECORD_NODE"]) expect(seen).not.toHaveProperty(k);
    // The video was finished (SIGINT) before the device was shut down, and its start written, then when it was stopped (AFK-3885).
    expect(readFileSync(path.join(out, "sim.mp4"), "utf8").trim()).toBe("video");
    const start = JSON.parse(readFileSync(path.join(out, "sim.json"), "utf8"));
    expect(start.zero).toBeGreaterThan(Date.now() - 120_000);
    expect(start.stopped).toBeGreaterThanOrEqual(start.zero);
    expect(r.xcrun.findIndex((l) => l.includes("recordVideo"))).toBeLessThan(r.xcrun.findIndex((l) => l.includes("shutdown")));
    // The companion listened inside a directory of the job's own, gone with the proxy's socket.
    expect(existsSync(`${sock}.d`)).toBe(false);
    expect(existsSync(sock)).toBe(false);
  });

  it("records from a kit on a path with spaces, as a VM's read-only mount gives it, and node takes its preload (AFK-3514)", () => {
    const kit = path.join(root, "My Shared Files", "in", "afk-kit");
    cpSync(path.resolve(__dirname, "..", "plugin", "afk", "driving"), kit, { recursive: true });
    const sock = path.join(root, "v.sock");
    const out = path.join(root, "rec-out-vm");
    const r = runJourney(`node -e "process.stdout.write('node-ran')"`, sock, { out, kit });
    expect(r.stdout).toContain("recording iPhone 17, and its taps at");
    expect(r.stdout).toContain("node-ran");
    expect(r.status).toBe(0);
    expect(readFileSync(path.join(out, "sim.mp4"), "utf8").trim()).toBe("video");
  });

  it("fails before the command where the companion never binds its socket", () => {
    const sock = path.join(root, "c.sock");
    const set = path.join(root, "sims-c");
    const env = journeyEnv({ jobId: "job-script-2", run: "echo ran", device: "iPhone 17", set, app: "/fake/App.app", bundleId: null, companion: "/usr/bin/false", appium: null });
    const r = spawnSync("/bin/bash", ["-c", JOURNEY_SCRIPT], { cwd: root, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root, ...env, AFK_JOURNEY_SOCKET: sock }, encoding: "utf8", timeout: 60_000 });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("✗ idb's companion didn't start");
    expect(r.stdout).not.toContain("ran");
  });
});
