import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { readRun, RUN_CODE_DIR, runEntrypoint, scriptOutput, STAND_IN_CLI, standInCodeBackProvider, standInProvider, type DeviceCodeProvider } from "@/lib/click-op-device";

/*
 * AFK-10223, criterion 12: afk's entrypoint, run in a real shell as a run's
 * pod runs it, against the stand-in identity provider's device flow served
 * over HTTP by its own route. A person signed in on the stand-in enters the
 * run's code; the run signs in, the account check passes or stops it, and
 * the script, the tier seed's own, runs to its exit with the run's token.
 * And AFK-11666: the same against the stand-in's code-back sign-in, the
 * code its page shows written where the run's code Secret puts it.
 */
vi.stubEnv("AFK_TIER", "1");
const { GET, POST } = await import("./route");

let server: Server;
let origin = "";

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const page = (req.url ?? "").replace(/^\/stand-in\//, "").split("?")[0];
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const headers = new Headers(Object.entries(req.headers).flatMap(([k, v]) => (typeof v === "string" ? [[k, v]] : [])) as [string, string][]);
    const request = new Request(`${origin}${req.url}`, { method: req.method, headers, ...(req.method === "POST" ? { body: Buffer.concat(chunks) } : {}) });
    const answer = await (req.method === "POST" ? POST : GET)(request, { params: Promise.resolve({ page }) });
    res.writeHead(answer.status, Object.fromEntries(answer.headers.entries()));
    res.end(Buffer.from(await answer.arrayBuffer()));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  vi.stubEnv("AFK_BOARD_ORIGIN", origin);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await new Promise((r) => server.close(r));
});

/** The tier seed's script: turns nightly builds on with the run's own token. */
const NIGHTLY = [
  "#!/bin/sh",
  "set -eu",
  "token=$(node /afk-run/stand-in.mjs token)",
  'echo "Turning nightly builds on for $(node /afk-run/stand-in.mjs account) on the stand-in..."',
  'AFK_TOKEN="$token" node -e \'fetch(process.env.AFK_STAND_IN + "/stand-in/nightly", { method: "POST", headers: { authorization: "Bearer " + process.env.AFK_TOKEN, "content-type": "application/json" }, body: JSON.stringify({ on: true }) }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))\'',
  'echo "Nightly builds are on."',
  "",
].join("\n");

/** A person signed in on the stand-in as `login`, entering a code at its device page. */
async function enter(code: string, login: string): Promise<string> {
  const signed = await fetch(`${origin}/stand-in/session`, { method: "POST", body: new URLSearchParams({ login, password: "stand-in", next: "device" }), redirect: "manual" });
  const cookie = signed.headers.get("set-cookie")!.split(";")[0];
  return await (await fetch(`${origin}/stand-in/device`, { method: "POST", body: new URLSearchParams({ code }), headers: { cookie } })).text();
}

/** A person signed in on the stand-in as `login`, allowing a code-back sign-in at its link: the code its page shows. */
async function allow(link: string, login: string): Promise<string> {
  const state = new URL(link).searchParams.get("state")!;
  const signed = await fetch(`${origin}/stand-in/session`, { method: "POST", body: new URLSearchParams({ login, password: "stand-in", next: "authorize", state }), redirect: "manual" });
  expect(signed.headers.get("location")).toBe(`/stand-in/authorize?state=${encodeURIComponent(state)}`);
  const cookie = signed.headers.get("set-cookie")!.split(";")[0];
  expect(await (await fetch(link, { headers: { cookie } })).text()).toContain(`A run asks to sign in to Stand-in as <strong>${login}</strong>`);
  const page = await (await fetch(`${origin}/stand-in/authorize`, { method: "POST", body: new URLSearchParams({ state }), headers: { cookie } })).text();
  return /<code id="code"[^>]*>([^<]+)<\/code>/.exec(page)![1];
}

/**
 * The entrypoint in a shell, its files where the pod's ConfigMap puts them;
 * the code entered by `login` once it shows, or on a code-back sign-in, the
 * code `login` was shown written where the run's code Secret is mounted
 * (`given` in its place, where a test names one).
 */
async function run(approved: string, login: string, provider: (origin: string) => DeviceCodeProvider = standInProvider, given?: string): Promise<{ log: string; status: number | null; dir: string; code: string | null }> {
  const dir = mkdtempSync(path.join(tmpdir(), "afk-device-run-"));
  const at = (s: string) => s.replaceAll("/afk-run/", `${dir}/run/`).replaceAll(`${RUN_CODE_DIR}/`, `${dir}/code/`);
  const { mkdirSync } = await import("node:fs");
  mkdirSync(path.join(dir, "run"));
  mkdirSync(path.join(dir, "home"));
  mkdirSync(path.join(dir, "code"));
  writeFileSync(path.join(dir, "run", "entrypoint.sh"), at(runEntrypoint(provider(origin))));
  writeFileSync(path.join(dir, "run", "stand-in.mjs"), STAND_IN_CLI);
  writeFileSync(path.join(dir, "run", "script"), at(NIGHTLY));
  chmodSync(path.join(dir, "run", "script"), 0o755);
  const child = spawn("sh", [path.join(dir, "run", "entrypoint.sh")], {
    cwd: dir,
    env: { NODE_ENV: "test", PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: path.join(dir, "home"), AFK_ACCOUNT: approved, AFK_STAND_IN: origin },
  });
  let log = "";
  let entered = false;
  let code: string | null = null;
  const onData = (d: Buffer) => {
    log += d.toString();
    const shown = readRun(log, provider(origin)).shown;
    if (shown && !entered) {
      entered = true;
      if (shown.code !== null) void enter(shown.code, login);
      else
        void allow(shown.link, login).then((c) => {
          code = c;
          writeFileSync(path.join(dir, "code", "code"), given ?? c);
        });
    }
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  const status = await new Promise<number | null>((r) => child.on("close", r));
  return { log, status, dir, code };
}

describe("a run signing in on the stand-in identity provider (AFK-10223, criterion 12)", () => {
  it("signs in once the code is entered, passes the account check, and runs the script to its exit with the run's own token", async () => {
    const { log, status, dir } = await run("fixture-admin", "fixture-admin");
    try {
      expect(status).toBe(0);
      const r = readRun(log, standInProvider(origin));
      expect(r).toMatchObject({ shown: { link: `${origin}/stand-in/device` }, signedIn: true, account: "fixture-admin", wrongAccount: false, exit: 0 });
      // The script acted as the run's account: nightly builds are on for fixture-admin.
      const signed = await fetch(`${origin}/stand-in/session`, { method: "POST", body: new URLSearchParams({ login: "fixture-admin", password: "stand-in" }), redirect: "manual" });
      const page = await (await fetch(`${origin}/stand-in/settings`, { headers: { cookie: signed.headers.get("set-cookie")!.split(";")[0] } })).text();
      expect(page).toContain("Nightly builds are <strong>on</strong>");
      // Nothing printed holds the token, and the script's own lines are its output (AFK-10227).
      expect(log).not.toMatch(/access_token|Bearer /);
      expect(scriptOutput(log)).toBe("Turning nightly builds on for fixture-admin on the stand-in...\nNightly builds are on.");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("stops before the script where the code was entered as another account", async () => {
    const { log, status, dir } = await run("fixture-admin", "fixture-other");
    try {
      expect(status).toBe(3);
      expect(readRun(log, standInProvider(origin))).toMatchObject({ signedIn: true, account: "fixture-other", wrongAccount: true, exit: null });
      expect(log).not.toContain("afk-run: script");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("a run signing in on the stand-in's code-back sign-in (AFK-11666)", () => {
  it("shows the stand-in's authorize link whole, signs in with the code its page showed, and never prints the code", async () => {
    const { log, status, dir, code } = await run("fixture-admin", "fixture-admin", standInCodeBackProvider);
    try {
      expect(status).toBe(0);
      const r = readRun(log, standInCodeBackProvider(origin));
      expect(r.shown?.code).toBeNull();
      expect(r.shown?.link).toMatch(new RegExp(`^${origin}/stand-in/authorize\\?.*client_id=afk-stand-in`));
      expect(r).toMatchObject({ signedIn: true, account: "fixture-admin", wrongAccount: false, exit: 0 });
      expect(code).toMatch(/^4\/0S/);
      expect(log).not.toContain(code!);
      expect(scriptOutput(log)).toBe("Turning nightly builds on for fixture-admin on the stand-in...\nNightly builds are on.");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("fails the sign-in where the pasted code isn't the one the page showed, and runs nothing", async () => {
    const { log, status, dir } = await run("fixture-admin", "fixture-admin", standInCodeBackProvider, `4/0S${"x".repeat(43)}`);
    try {
      expect(status).toBe(2);
      expect(readRun(log, standInCodeBackProvider(origin))).toMatchObject({ signedIn: false, signInFailed: true, exit: null });
      expect(log).not.toContain("afk-run: script");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
