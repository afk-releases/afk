/**
 * afk's end-to-end test (AFK-1848): Playwright drives a production build of
 * this checkout, served by e2e/serve.sh on a board of its own, whose
 * sessions run on a scripted Claude account. `pnpm e2e` runs it.
 *
 * E2E_PORT picks the port (2899 by default); E2E_HOME the directory the
 * board and its home go in, a fresh one under the system's temp by default.
 * E2E_BASE_URL points the test at an afk already serving, seeded as
 * e2e/journeys-seed.ts seeds one, and starts no server: a replay of a
 * journey against a build being delivered sets it (.afk/journeys.yaml's
 * base_url:, AFK-3636), and reaches it through a pod's gateway where its
 * host isn't on loopback or in NO_PROXY (e2e/proxy.ts, AFK-5158).
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { defineConfig, devices } from "@playwright/test";
import { configProxy, pinnedLaunch } from "./proxy";

// Playwright loads this file as CommonJS, which has no import.meta.
const root = path.resolve(__dirname, "..");
const port = Number(process.env.E2E_PORT ?? 2899);
const given = process.env.E2E_BASE_URL?.trim() || null;
// Set once, in the runner's own process, so the server it starts and every
// worker read the same board.
process.env.E2E_HOME ??= mkdtempSync(path.join(tmpdir(), "afk-e2e-"));

export default defineConfig({
  testDir: ".",
  // A journey's steps wait on sessions, which take seconds each.
  timeout: 120_000,
  expect: { timeout: 30_000 },
  workers: 1,
  // A journey that passes on its retry lets a landing through, and its fix is filed (AFK-1852).
  retries: 1,
  // A relay to a pod's gateway, where the copy is reached through one (e2e/proxy.ts).
  globalSetup: path.join(__dirname, "proxy-relay.ts"),
  // The stills' images stay out of the JSON report, which a cell hands back gzipped up to 8 MiB (e2e/report-bodies.ts, AFK-8213).
  // What the server said while each failed test ran prints again past the list's summary (e2e/server-lines.ts, AFK-14330).
  // The build's own memory peak line goes last, past the list's summary (e2e/build-peak.ts, AFK-13041).
  reporter: [
    ["list"],
    [path.join(__dirname, "server-lines.ts")],
    [path.join(__dirname, "report-bodies.ts")],
    ["json", { outputFile: path.join(root, "test-results", "e2e.json") }],
    [path.join(__dirname, "build-peak.ts")],
  ],
  outputDir: path.join(root, "test-results", "e2e"),
  use: {
    baseURL: given ?? `http://127.0.0.1:${port}`,
    trace: "retain-on-failure",
    ...devices["Desktop Chrome"],
    proxy: configProxy(given),
    // The gateway's leaf and CA, pinned by the global setup where it re-signs the copy's host (e2e/proxy.ts, AFK-6584).
    ...pinnedLaunch(),
  },
  webServer: given ? undefined : {
    command: `sh e2e/serve.sh ${port}`,
    cwd: root,
    url: `http://127.0.0.1:${port}/api/version`,
    // A cold build in a lander's container takes minutes.
    timeout: 15 * 60_000,
    stdout: "pipe",
    stderr: "pipe",
    env: { E2E_HOME: process.env.E2E_HOME },
  },
});
